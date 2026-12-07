import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createSessionId,
  createTraceId,
  createTurnId,
  type ExecutionPort,
  type ModelRequest,
} from "@zcode/contracts";
import { InMemoryRuntimeTaskRegistry, type AgentRuntimeDeps } from "@zcode/core";
import { createRecordingSubagentSessionStore } from "../../core/tests/subagent-test-store.js";
import { createTestAgentRuntime } from "../../core/tests/test-agent-runtime.js";
import { createTestSessionEventStore } from "../../core/tests/test-event-store.js";
import {
  createTestModelFactory,
  type TestModelExecutionObservation,
} from "../../core/tests/test-runtime-model.js";
import { listSessionSubagents } from "../src/zcode-protocol/server-operations.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

// 回归 2026-11-24（ZCT-2124781830852980736）：后台 Agent 结束后，父会话 runtime 被常驻池回收又重建，进程没重启。
// 新实例的登记表是空的；background_task_* / subagent_* 事件不持久化，回收时被删除，重建后的父投影里没有这个
// 任务。目录查询原来按「启动早于本进程」判断遗留，这时不算遗留，用户停止的 Agent 被显示成 failed。
// 现在以登记表为准：没有它的任务记录就是遗留，终态读 metadata.json。
// 这里用真 runtime 走完整链路，锁住判据依赖的事实：Agent 工具用 part.metadata.agentId 这个 id 登记任务。

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const CALL_ID = "call_directory_rebuild_agent";

type Directory = Awaited<ReturnType<typeof listSessionSubagents>>;

/** 只带 listSessionSubagents 读的字段：会话记录在本进程里是 resident 的。 */
function directoryOf(
  sessionId: ReturnType<typeof createSessionId>,
  runtime: unknown,
  eventStore: unknown,
  sessionStore: unknown,
): Promise<Directory> {
  const context = {
    deps: { sessionStore },
    sessions: new Map([[sessionId, { stateRevision: 1, eventStore, app: { runtime } }]]),
  } as unknown as ZCodeProtocolAgentServerContext;
  return listSessionSubagents(context, { sessionId });
}

it.each([
  ["stopped", "cancelled"],
  ["completed", "success"],
] as const)(
  "reports a %s background Agent as %s after the parent runtime is rebuilt in this process",
  async (outcome, status) => {
    // metadata.json 的状态与结果同名：stopped / completed。
    const metadataStatus = outcome;
    const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-subagent-directory-rebuild-"));
    // 用例失败时也要清掉临时目录。
    onTestFinished(() => rm(outputRootDir, { recursive: true, force: true }));
    const sessionId = createSessionId(`runtime-directory-rebuild-${crypto.randomUUID()}`);
    const eventStore = createTestSessionEventStore();
    const sessionStore = createRecordingSubagentSessionStore();
    const childGate = Promise.withResolvers<void>();
    let parentCalls = 0;
    const modelFactory = createTestModelFactory({
      async generateText(request: ModelRequest, observation: TestModelExecutionObservation) {
        if (observation.invocationContext?.metadata?.querySource === "subagent") {
          // 子会话的模型请求：被停止时随中止信号结束（真实 adapter 的行为），否则等闸门。
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new Error("aborted"));
            request.abortSignal?.addEventListener("abort", onAbort, { once: true });
            childGate.promise.then(() => {
              request.abortSignal?.removeEventListener("abort", onAbort);
              resolve();
            });
          });
          return { finishReason: "stop", text: "child finished", usage };
        }
        parentCalls += 1;
        if (parentCalls > 1) return { finishReason: "stop", text: "parent done", usage };
        return {
          finishReason: "tool-calls",
          text: "",
          toolCalls: [
            {
              id: CALL_ID,
              name: "Agent",
              input: {
                description: "Review module",
                prompt: "Review the module.",
                subagent_type: "general-purpose",
                run_in_background: true,
              },
            },
          ],
          usage,
        };
      },
    });
    const config = {
      mode: "build" as const,
      workingDirectory: outputRootDir,
      subagents: { outputRootDir, alwaysBackground: false },
    };
    const lastAgentPart = async () => {
      // 测试 store 每次保存都追加一份，真实 store 按 part id 覆盖：取最后保存的那份。
      const parts = (await sessionStore.messages({ sessionID: sessionId })).flatMap(
        (message) => message.parts,
      );
      return parts.filter((part) => part.type === "tool" && part.callID === CALL_ID).at(-1) as
        | { metadata?: Record<string, unknown> }
        | undefined;
    };
    const running = createTestAgentRuntime(sessionId, config, {
      eventStore,
      sessionStore,
      modelFactory,
    });

    await running.executeTurn("Use an agent to review the module");
    const agentId = String((await lastAgentPart())?.metadata?.agentId);
    // 任务登记在 Agent part 记下的 agentId 下，目录查询按这个 id 读登记表。
    expect(running.hasRuntimeTask(agentId)).toBe(true);
    expect(await directoryOf(sessionId, running, eventStore, sessionStore)).toMatchObject({
      running: [expect.objectContaining({ agentId, status: "running" })],
    });

    if (outcome === "stopped") {
      await running.stopBackgroundTask(agentId, { initiator: "user", strict: true });
    } else {
      childGate.resolve();
    }
    await vi.waitFor(() => expect(running.hasRunningBackgroundTasks()).toBe(false));
    const outputFile = String((await lastAgentPart())?.metadata?.outputFile);
    const metadataPath = join(dirname(outputFile), "metadata.json");
    // 收尾先认领登记表终态、后写结果文件。
    await vi.waitFor(async () =>
      expect(JSON.parse(await readFile(metadataPath, "utf8"))).toMatchObject({
        status: metadataStatus,
      }),
    );
    await running.close();

    // 同进程重建：常驻池回收后重新打开。新实例、空登记表，事件库里没有旧实例的事件。
    const rebuiltEventStore = createTestSessionEventStore();
    const rebuilt = createTestAgentRuntime(sessionId, config, {
      eventStore: rebuiltEventStore,
      sessionStore,
      modelFactory,
      runtimeTaskRegistry: new InMemoryRuntimeTaskRegistry(),
    });

    expect(rebuilt.hasRuntimeTask(agentId)).toBe(false);
    expect((await rebuilt.getProjection()).backgroundTasks).toEqual([]);
    const directory = await directoryOf(sessionId, rebuilt, rebuiltEventStore, sessionStore);
    expect(directory.running).toEqual([]);
    expect(directory.ended.items).toEqual([expect.objectContaining({ agentId, status })]);

    await rebuilt.close();
  },
  20_000,
);

// 回归 2026-11-24（终审）：SendMessage 冷恢复失败后，runner 把按 metadata.json 重建的终态快照写回登记表
// （subagent/runner.ts 的 settleSubagentSetupFailure），之后的 SendMessage 还要读它。它不是本实例启动或恢复的
// 任务，本实例没有任何事件。目录原来只看「登记表里有没有记录」，把它当作有活事实：停在工具调用上的子代理
// 不去读 metadata.json，重新显示成 running。占位快照带 restoredFromRunMetadata 标记，
// hasRuntimeTask 不把它算作本实例的任务。
it("does not count the snapshot written back by a failed SendMessage cold restore as a task of this runtime", async () => {
  const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-subagent-directory-cold-restore-"));
  onTestFinished(() => rm(outputRootDir, { recursive: true, force: true }));
  const sessionId = createSessionId(`runtime-directory-cold-restore-${crypto.randomUUID()}`);
  const sessionStore = createRecordingSubagentSessionStore();
  const childGate = Promise.withResolvers<void>();
  let parentCalls = 0;
  let childCalls = 0;
  // 置位后「下一次创建 Model」失败：用来让冷恢复的子会话在启动阶段失败。
  let rejectNextModel = false;
  // 让 child 的 Bash 真正挂起：执行端口收到调用后报「工具已开始」，然后一直等到被中止。
  // 测试夹具默认不配执行端口，那样 Bash 会立即报 ExecutionPort is not configured，child 就不是
  // 「执行中被停止」的形态：停止只要晚一步落在 child 的下一次模型请求上，child 会带上错误、有了最后结果，
  // 新旧判据都显示 failed，用例既会变红，也分不出修复前后。
  const toolStarted = Promise.withResolvers<void>();
  const hangingBash: ExecutionPort = {
    async run(_request, options) {
      toolStarted.resolve();
      return new Promise((_, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    },
  };
  const scripted = createTestModelFactory({
    async generateText(request: ModelRequest, observation: TestModelExecutionObservation) {
      if (observation.invocationContext?.metadata?.querySource === "subagent") {
        childCalls += 1;
        // 包 A 的形态：子会话正在执行工具时被停止，最后一条 assistant 消息停在工具调用上，没有最后结果。
        if (childCalls === 1) {
          return {
            finishReason: "tool-calls",
            text: "",
            toolCalls: [
              {
                id: "call_wait",
                name: "Bash",
                input: { command: "sleep 30", description: "Wait" },
              },
            ],
            usage,
          };
        }
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          request.abortSignal?.addEventListener("abort", onAbort, { once: true });
          childGate.promise.then(() => {
            request.abortSignal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        return { finishReason: "stop", text: "child finished", usage };
      }
      parentCalls += 1;
      if (parentCalls > 1) return { finishReason: "stop", text: "parent done", usage };
      return {
        finishReason: "tool-calls",
        text: "",
        toolCalls: [
          {
            id: CALL_ID,
            name: "Agent",
            input: {
              description: "Review module",
              prompt: "Review the module.",
              subagent_type: "general-purpose",
              run_in_background: true,
            },
          },
        ],
        usage,
      };
    },
  });
  const modelFactory: NonNullable<AgentRuntimeDeps["modelFactory"]> = (input) => {
    if (rejectNextModel) {
      rejectNextModel = false;
      throw new Error("child model unavailable");
    }
    return scripted(input);
  };
  const config = {
    mode: "build" as const,
    workingDirectory: outputRootDir,
    subagents: { outputRootDir, alwaysBackground: false },
  };
  const eventStore = createTestSessionEventStore();
  const running = createTestAgentRuntime(sessionId, config, {
    eventStore,
    executionPort: hangingBash,
    sessionStore,
    modelFactory,
  });

  await running.executeTurn("Use an agent to review the module");
  const agentParts = (await sessionStore.messages({ sessionID: sessionId }))
    .flatMap((message) => message.parts)
    .filter((part) => part.type === "tool" && part.callID === CALL_ID);
  const agentPart = agentParts.at(-1) as { metadata?: Record<string, unknown> };
  const agentId = String(agentPart.metadata?.agentId);
  const childSessionId = `sess_subagent_${agentId}` as ReturnType<typeof createSessionId>;
  // 等工具调用真正开始再停止：停止发生在工具执行中，child 才没有最后结果。
  await toolStarted.promise;
  await running.stopBackgroundTask(agentId, { initiator: "user", strict: true });
  await vi.waitFor(() => expect(running.hasRunningBackgroundTasks()).toBe(false));
  // 用例依赖的形态：child 最后一条 assistant 消息停在工具调用上、不带错误，所以没有最后结果。
  const lastAssistant = (await sessionStore.messages({ sessionID: childSessionId }))
    .filter((message) => message.info.role === "assistant")
    .at(-1);
  expect((lastAssistant?.info as { error?: unknown } | undefined)?.error).toBeUndefined();
  expect(lastAssistant?.parts.some((part) => part.type === "tool")).toBe(true);
  const metadataPath = join(dirname(String(agentPart.metadata?.outputFile)), "metadata.json");
  await vi.waitFor(async () =>
    expect(JSON.parse(await readFile(metadataPath, "utf8"))).toMatchObject({ status: "stopped" }),
  );
  await running.close();

  // 同进程重建后冷恢复：新实例的登记表是空的，事件库里没有旧实例的事件，transcript 索引在 resume 时重建。
  const registry = new InMemoryRuntimeTaskRegistry();
  const rebuiltEventStore = createTestSessionEventStore();
  const rebuilt = createTestAgentRuntime(sessionId, config, {
    eventStore: rebuiltEventStore,
    sessionStore,
    modelFactory,
    runtimeTaskRegistry: registry,
  });
  await rebuilt.resumeFromStore();
  expect(await directoryOf(sessionId, rebuilt, rebuiltEventStore, sessionStore)).toMatchObject({
    running: [],
    ended: { items: [expect.objectContaining({ agentId, status: "cancelled" })] },
  });

  // 模型对这个 agentId 调 SendMessage：登记表里没有它，runner 按 metadata.json 重建快照再恢复；
  // 子会话在创建 Model 时失败，失败点在子会话就绪之前。
  const turnId = createTurnId("turn_send_after_rebuild");
  rejectNextModel = true;
  await expect(
    (
      rebuilt as unknown as { subagentPort: { sendMessage(request: unknown): Promise<unknown> } }
    ).subagentPort.sendMessage({
      to: agentId,
      message: "Continue the review.",
      parentToolCallId: "call_send_after_rebuild",
      sessionId,
      turnId,
      trace: { traceId: createTraceId(), sessionId, turnId },
      workingDirectory: outputRootDir,
      workspaceRoot: outputRootDir,
    }),
  ).rejects.toThrow("child model unavailable");
  // 回滚把重建的快照写回了登记表，之后的 SendMessage 仍要读它。
  expect(registry.get(agentId)).toMatchObject({
    status: "killed",
    restoredFromRunMetadata: true,
  });

  expect(rebuilt.hasRuntimeTask(agentId)).toBe(false);
  // 恢复准备先写 metadata.json = running、再启动子会话，启动失败后文件停在 running；child 停在工具调用上、
  // 没有最后结果，所以终态是 lost。
  const directory = await directoryOf(sessionId, rebuilt, rebuiltEventStore, sessionStore);
  expect(directory.running).toEqual([]);
  expect(directory.ended.items).toEqual([expect.objectContaining({ agentId, status: "lost" })]);

  await rebuilt.close();
}, 30_000);

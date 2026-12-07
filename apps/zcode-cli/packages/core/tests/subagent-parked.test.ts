// 子代理自己的后台工作（07-subagent.md「子代理自己的后台工作」）：前台启动的子代理最终回复时停止它的后台
// Bash；后台启动的子代理一轮结束时还有后台工作就 parked，给 main 发中间通知，后台 Bash 结束的通知进 child
// 自己的命令队列开始新的一轮，child 没有工作后才发终态通知。断言读 main 收到的模型请求、child 的模型请求、
// runner registry 与 metadata.json。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  modelMessageContentToText,
  SessionEventType,
  type BackgroundExecutionSnapshot,
  type ExecutionRequest,
  type TurnSteerRejectReason,
  type TurnSteerResult,
} from "@zcode/contracts";
import { AgentRuntime } from "../src/runtime.js";
import {
  InMemoryRuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../src/runtime-task/registry.js";
import { waitForChildRunEnd } from "../src/subagent/child-run-end.js";
import { createSubagentMessageSink } from "../src/subagent/message-steering.js";
import { createExploreSubagentPort } from "../src/subagent/runner.js";
import type { BashBackgroundLifecycleExecutionPort } from "../src/tool/handlers/bash-background-lifecycle.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const DESCRIPTION = "Run a background command";
const WAITING_SUMMARY = `<summary>Agent "${DESCRIPTION}" is waiting on its own background work</summary>`;
const FINISHED_SUMMARY = `<summary>Agent "${DESCRIPTION}" finished</summary>`;
const FAILED_SUMMARY = `<summary>Agent "${DESCRIPTION}" failed:`;
const INTERIM_NOTE =
  "<note>This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.</note>";
const FINAL_NOTE =
  "<note>A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.</note>";
/** 运行中的 agent 接不了消息时 SendMessage 的失败文案（07-subagent.md「SendMessage 当前范围」第 3 步）。 */
const notTaken = (agentId: string): string =>
  `${agentId} could not take the message right now. Nothing was queued; send it again in a moment. If it has finished by then, SendMessage resumes it with the message.`;

type ModelReply = Record<string, unknown>;
type Request = { messages: Array<{ role: string; content: unknown }>; tools?: { name: string }[] };

interface Scenario {
  /** Agent 工具的 run_in_background。 */
  background: boolean;
  /** child 第 n 次模型请求（从 1 开始）的回复；第 1 次固定启动后台 Bash。 */
  child: (call: number, request: Request) => ModelReply | Promise<ModelReply>;
  /** main 第 n 次模型请求的回复；第 1 次固定调用 Agent。 */
  parent?: (call: number, request: Request) => ModelReply | undefined;
  /**
   * child 第 n 轮（从 1 开始）的收尾：正在跑的一轮已清掉、命令队列还没清空。桌面端这里是异步 IPC
   * （browser turnEnded），用例在这里制造「一轮刚结束、还没 parked」的窗口。
   */
  childTurnEnded?: (turn: number) => Promise<void>;
  /**
   * 停止后台 Bash 时拿不到快照（进程已不在）：registry 记为 lost，不发通知。追踪器的等待不结束，直到用例
   * 调用 finishBash；它那时的通知已被封存。
   */
  lostOnCancel?: boolean;
}

const runtimes: AgentRuntime[] = [];
const outputRoots: string[] = [];
afterEach(async () => {
  // 原型上的 spy 一般在用例的 finally 里还原；用例超时时 finally 不执行，这里兜住，不留给后面的用例。
  vi.restoreAllMocks();
  // parked 的子代理随 main 关闭：close 停止它的后台 Bash。
  await Promise.allSettled(runtimes.splice(0).map((runtime) => runtime.close()));
  await Promise.allSettled(outputRoots.splice(0).map((dir) => rm(dir, { recursive: true })));
});

describe("subagent background work at the end of a run", () => {
  it("stops a foreground subagent's background Bash at its final response", async () => {
    const harness = await createHarness({
      background: false,
      child: () => text("child done"),
    });
    await harness.runtime.executeTurn("run the child");

    await waitFor(() => harness.cancelled.includes("exec_bg_1"));
    // 停止后的 Bash 通知被丢弃；等 main 没有工作后再看，迟到的通知那一轮也已跑完。
    await waitFor(() => !harness.runtime.hasActiveOrQueuedTurnWork());
    expect(harness.childRequests).toHaveLength(2);
    expect(harness.parentTexts.join("\n")).not.toContain("<task-notification>");
  });

  it("treats a foreground subagent moved to the background as foreground at the end", async () => {
    const harness = await createHarness({
      background: false,
      child: async () => {
        // 前台启动、Bash 已转后台之后再把子代理转到后台：仍按前台结束，不 parked。
        await (harness.runtime as any).subagentPort.backgroundTask(harness.agentTask()!.taskId);
        return text("child done");
      },
    });
    await harness.runtime.executeTurn("run the child");

    await waitFor(() => harness.parentTexts.some((value) => value.includes(FINISHED_SUMMARY)));
    expect(harness.cancelled).toContain("exec_bg_1");
    expect(harness.childRequests).toHaveLength(2);
    expect(harness.parentTexts.join("\n")).not.toContain(WAITING_SUMMARY);
  });

  it("parks a background subagent until its Bash ends, then reports again", async () => {
    let releaseWokenTurn!: () => void;
    const wokenTurnHeld = new Promise<void>((resolve) => (releaseWokenTurn = resolve));
    const harness = await createHarness({
      background: true,
      child: async (call) => {
        if (call === 2) return text("interim report");
        // Bash 结束后开始的那一轮：先停在这里，读 metadata.json 写回的 running。
        await wokenTurnHeld;
        return text("final report");
      },
    });
    await harness.runtime.executeTurn("run the child");

    await waitFor(() => harness.parentTexts.some((value) => value.includes(WAITING_SUMMARY)));
    const interim = harness.parentTexts.find((value) => value.includes(WAITING_SUMMARY))!;
    expect(interim).toContain(INTERIM_NOTE);
    // status 用 parked：崩溃后的对账靠它区分中间通知和终态通知。
    expect(interim).toContain("<status>parked</status>");
    expect(interim).toContain("<result>interim report</result>");
    expect(interim).toContain("<tool-use-id>call_bash_child</tool-use-id>");
    expect(harness.agentTask()).toMatchObject({ status: "running", parked: true });
    // 中间通知不占用终态通知。
    expect(harness.agentTask()?.notified).not.toBe(true);
    await waitForAsync(async () => (await harness.metadataStatus()) === "parked");
    expect(harness.childRequests).toHaveLength(2);
    // main 的后台任务投影也看到 parked。
    await waitForAsync(async () => (await harness.backgroundTaskInfo())?.parked === true);

    // 开始新的一轮时 runner 在去掉 parked 的同一次更新里重设 lastProgressAt：parked 期间没有进展，
    // 不重设的话无进展提醒一看到 parked 去掉就按 parked 之前的时间判为卡住。
    const parkedProgressAt = harness.agentTask()!.activity!.lastProgressAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    let unparkedProgressAt: number | undefined;
    const unsubscribe = harness.onAgentTaskChange((task) => {
      if (task.parked !== true) unparkedProgressAt ??= task.activity?.lastProgressAt;
    });
    harness.finishBash("exec_bg_1");
    await waitFor(() => harness.childRequests.length === 3);
    expect(harness.agentTask()?.parked).toBeUndefined();
    expect(unparkedProgressAt).toBeGreaterThan(parkedProgressAt);
    await waitForAsync(async () => (await harness.metadataStatus()) === "running");
    // 这一轮还在跑：main 的后台任务投影已经不是 parked（去掉 parked 时 runner 发事件，不等终态）。
    await waitForAsync(async () => (await harness.backgroundTaskInfo())?.parked === false);
    expect((await harness.backgroundTaskInfo())?.status).toBe("running");
    // 这一轮读到的是 child 自己的 Bash 通知。
    expect(lastUserText(harness.childRequests[2]!)).toContain("<task-notification>");
    releaseWokenTurn();

    await waitFor(() => harness.parentTexts.some((value) => value.includes(FINISHED_SUMMARY)));
    unsubscribe();
    const final = harness.parentTexts.find((value) => value.includes(FINISHED_SUMMARY))!;
    expect(final).toContain(FINAL_NOTE);
    expect(final).toContain("<result>final report</result>");
    expect(final).toContain("<tool-use-id>call_bash_child</tool-use-id>");
    // 用量：中间通知统计到 parked 为止（child 2 次请求），终态统计整次运行（3 次）。
    const tokens = (value: string) => /<subagent_tokens>(\d+)<\/subagent_tokens>/.exec(value)?.[1];
    expect([tokens(interim), tokens(final)]).toEqual(["4", "6"]);
    expect(harness.childRequests).toHaveLength(3);
    await waitFor(() => harness.agentTask()?.status === "completed");
    expect(harness.agentTask()?.parked).toBeUndefined();
    // main 的后台任务投影：终态事件显式带 parked: false，不留下运行中的值。
    await waitForAsync(async () => (await harness.backgroundTaskInfo())?.status === "completed");
    expect((await harness.backgroundTaskInfo())?.parked).toBe(false);
    await waitForAsync(async () => (await harness.metadataStatus()) === "completed");

    // main 消费通知的两轮：中间通知那一轮不带来源、不计入「消费了后台 Agent 结果」；终态那一轮计入。
    let turns: Awaited<ReturnType<typeof harness.backgroundTurns>> = [];
    await waitForAsync(async () => {
      turns = await harness.backgroundTurns();
      return turns.length === 2 && turns.every((turn) => turn.completed);
    });
    // 中间通知不是这次运行的终态，originMeta 不带 subagentResult。
    expect(turns).toEqual([
      {
        completed: true,
        interim: true,
        backgroundSource: undefined,
        consumed: undefined,
        subagentResult: undefined,
      },
      {
        completed: true,
        interim: false,
        backgroundSource: "subagent",
        consumed: true,
        subagentResult: { status: "completed" },
      },
    ]);
  });

  it("starts a new turn for a SendMessage sent to a parked subagent", async () => {
    let agentId: string | undefined;
    const harness = await createHarness({
      background: true,
      child: (call, request) => {
        if (call === 2) return text("interim report");
        expect(lastUserText(request)).toContain("Report your status now.");
        return text("status reply");
      },
      parent: (_call, request) => {
        agentId ??= /agentId: (\S+) \(internal ID/.exec(JSON.stringify(request.messages))?.[1];
        const last = lastUserText(request);
        if (last.includes(WAITING_SUMMARY) && last.includes("interim report")) {
          return {
            finishReason: "tool-calls",
            text: "",
            toolCalls: [
              {
                id: "call_send_status",
                name: "SendMessage",
                input: { to: agentId, message: "Report your status now." },
              },
            ],
            usage: USAGE,
          };
        }
        return undefined;
      },
    });
    await harness.runtime.executeTurn("run the child");

    await waitFor(() => harness.childRequests.length >= 3);
    // 消息开始新的一轮：这一轮结束后它一定会再通知一次，回执多一句。
    expect(toolResultText(harness.parentRequests, "call_send_status")).toContain(
      "at its next tool round. If it finishes first, it is resumed with the message and notifies again, so wait for that notification before resending.",
    );
    // Bash 仍在运行：这一轮结束后再次 parked，再发一条中间通知。
    await waitFor(() =>
      harness.parentTexts.some(
        (value) => value.includes(WAITING_SUMMARY) && value.includes("status reply"),
      ),
    );
    expect(harness.agentTask()).toMatchObject({ status: "running", parked: true });
  });

  it("starts a new turn for a SendMessage that arrives while the child turn is still closing", async () => {
    let delivery: Promise<unknown> | undefined;
    const harness = await createHarness({
      background: true,
      child: (call, request) => {
        if (call === 2) return text("interim report");
        return text(lastUserText(request).includes("PING_IN_TAIL") ? "ping reply" : "final report");
      },
      childTurnEnded: async (turn) => {
        if (turn !== 1) return;
        // 一轮刚结束、还没 parked 时到达：steer 得到 no_active_turn，重试时已 parked，作为新的一轮。
        delivery = harness.sendMessage("PING_IN_TAIL");
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
    });
    await harness.runtime.executeTurn("run the child");

    await waitFor(() =>
      harness.childRequests.some((request) => lastUserText(request).includes("PING_IN_TAIL")),
    );
    expect(await delivery).toMatchObject({ delivery: "queued" });
  });

  it("steers a second SendMessage into the turn the first one started", async () => {
    // 两条 SendMessage 同时到达 parked 的子代理：第一条开始新的一轮，并立即去掉 parked；第二条看到的不是
    // parked，steer 进这一轮，不再排成单独的一轮。
    let turnsEnded = 0;
    const harness = await createHarness({
      background: true,
      child: async (call, request) => {
        if (call === 2) return text("interim report");
        // 第一条开始的那一轮停一会：第二条到达时这一轮还在跑。
        if (lastUserText(request).includes("MSG_FIRST")) {
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return text(`reply ${call}`);
      },
      childTurnEnded: async () => {
        turnsEnded += 1;
      },
    });
    await harness.runtime.executeTurn("run the child");
    await waitFor(() => harness.agentTask()?.parked === true);

    const first = harness.sendMessage("MSG_FIRST");
    const second = harness.sendMessage("MSG_SECOND");
    expect(await first).toMatchObject({ delivery: "queued" });
    // 第一条入队后立即去掉 parked，不等 child 写下这一轮的第一个事件。
    expect(harness.agentTask()?.parked).toBeUndefined();
    expect(await second).toMatchObject({ delivery: "steered" });

    // Bash 仍在运行：这一轮结束后再次 parked。child 一共两轮：首轮、第一条开始的那一轮。
    await waitFor(() => turnsEnded === 2 && harness.agentTask()?.parked === true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(turnsEnded).toBe(2);
    expect(
      harness.childRequests.some((request) => lastUserText(request).includes("MSG_SECOND")),
    ).toBe(true);
  });

  it("does not start a turn for a SendMessage that arrives after the run ended", async () => {
    // 最后一个后台工作结束时没有给 child 发通知（停止 Bash 时拿不到快照，记为 lost）：等待随即结束，之后 runner
    // 才写入终态，这段时间里 registry 仍是 parked。SendMessage 读的是等待的状态：不能在已开始关闭的 child runtime
    // 上开始新的一轮（调用模型、执行工具，结果没有去处）。
    const harness = await createHarness({
      background: true,
      lostOnCancel: true,
      child: (call) => text(call === 2 ? "interim report" : `reply ${call}`),
    });
    const closeOriginal = AgentRuntime.prototype.close;
    const executeTurn = vi.spyOn(AgentRuntime.prototype, "executeTurn");
    const close = vi.spyOn(AgentRuntime.prototype, "close");
    try {
      let late: { parked?: boolean; delivery: Promise<unknown> } | undefined;
      close.mockImplementation(function (this: AgentRuntime) {
        const closing = closeOriginal.call(this);
        // 等待结束后 finally 开始关闭 child runtime，这时 runner 还没写入终态。
        // 在这里同步发出 SendMessage，它在 sink 里同步判断 parked。
        if (this !== harness.runtime && late === undefined) {
          late = {
            parked: harness.agentTask()?.parked,
            delivery: harness.sendMessage("LATE_MESSAGE"),
          };
        }
        return closing;
      });
      await harness.runtime.executeTurn("run the child");
      await waitFor(() => harness.agentTask()?.parked === true);
      const child = executeTurn.mock.contexts.find(
        (runtime) => runtime !== harness.runtime,
      ) as AgentRuntime;
      await child.stopBackgroundTask("exec_bg_1", { initiator: "user" });

      await waitFor(() => harness.agentTask()?.status === "completed");
      // 发出时等待已结束、终态还没写下：registry 仍是 parked。
      expect(late?.parked).toBe(true);
      const delivery = await late!.delivery;
      // 追踪器的等待结束后 child 关闭才走完；关闭期间入队的一轮仍会运行，这里给它时间。
      harness.finishBash("exec_bg_1");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(
        harness.childRequests.some((request) => lastUserText(request).includes("LATE_MESSAGE")),
      ).toBe(false);
      // 运行已结束、终态还没写下：steer 一直进不去，返回失败，不排队，模型稍后再发时按已结束的 agent 恢复。
      expect(delivery).toMatchObject({
        status: "failed",
        message: notTaken(harness.agentTask()!.taskId),
      });
      expect(harness.agentTask()).not.toHaveProperty("pendingMessages");
    } finally {
      executeTurn.mockRestore();
      close.mockRestore();
      // 追踪器的等待到这里才结束（通知已封存），main 关闭时不再等它。
      harness.finishBash("exec_bg_1");
    }
  });

  it("does not run a second SendMessage as its own turn after the first one's turn fails", async () => {
    const harness = await createHarness({
      background: true,
      child: (call, request) => {
        if (call === 2) return text("interim report");
        if (lastUserText(request).includes("MSG_FIRST")) {
          throw new Error("provider rejected the request");
        }
        return text(`reply ${call}`);
      },
    });
    await harness.runtime.executeTurn("run the child");
    await waitFor(() => harness.agentTask()?.parked === true);

    const deliveries = [harness.sendMessage("MSG_FIRST"), harness.sendMessage("MSG_SECOND")];
    await waitFor(() => harness.agentTask()?.status === "failed");
    await Promise.allSettled(deliveries);
    // 这次运行已按失败结束：第二条不能再作为单独的一轮调用模型，结果没有去处。
    expect(
      harness.childRequests.some((request) => lastUserText(request).includes("MSG_SECOND")),
    ).toBe(false);
  });

  it("fails at once when a turn after parking fails, and stops the remaining Bash", async () => {
    const harness = await createHarness({
      background: true,
      child: (call) => {
        if (call === 2) return bashCall("call_child_bg_2");
        if (call === 3) return bashCall("call_child_bg_3");
        if (call === 4) return text("interim report");
        if (call === 5) {
          // 这一轮失败前另一个 Bash 结束：它的通知已在命令队列里，失败后队列会直接开始下一轮。
          harness.finishBash("exec_bg_2");
          throw new Error("provider rejected the request");
        }
        if (call === 6) return bashCall("call_child_bg_4");
        return text("recovered report");
      },
    });
    await harness.runtime.executeTurn("run the child");
    await waitFor(() => harness.parentTexts.some((value) => value.includes(WAITING_SUMMARY)));

    harness.finishBash("exec_bg_1");
    // 不等队列里的下一轮和剩下的 Bash：立即按失败结束，close 停止剩下的 Bash。
    await waitFor(() => harness.cancelled.includes("exec_bg_3"));
    await waitFor(() => harness.parentTexts.some((value) => value.includes(FAILED_SUMMARY)));
    const failed = harness.parentTexts.find((value) => value.includes(FAILED_SUMMARY))!;
    // 失败原因取 TurnError 事件里的错误文字。
    expect(failed).toContain("provider rejected the request");
    expect(harness.agentTask()).toMatchObject({
      status: "failed",
      error: "provider rejected the request",
    });
    await waitFor(() => !harness.runtime.hasActiveOrQueuedTurnWork());
    // 队列里的下一轮执行不到工具：通知封存后被丢弃，或开始后随 close 取消。
    expect(harness.childRequests.length).toBeLessThanOrEqual(6);
    expect(harness.parentTexts.join("\n")).not.toContain(FINISHED_SUMMARY);
    expect(harness.parentTexts.filter((value) => value.includes(WAITING_SUMMARY))).toHaveLength(1);
  });

  it("keeps the run going when recording parked throws", async () => {
    const harness = await createHarness({
      background: true,
      child: (call) => text(call === 2 ? "interim report" : "final report"),
    });
    // registry 的订阅在更新里同步调用：这里抛出的异常会从 parked 的登记里抛出来。
    // 标 parked 和去掉 parked 的那两次更新各抛一次。
    const thrown: string[] = [];
    const unsubscribe = harness.onAgentTaskChange((task) => {
      const step = task.parked === true ? "parked" : "unparked";
      if (thrown.includes(step) || (step === "unparked" && !thrown.includes("parked"))) return;
      thrown.push(step);
      throw new Error(`registry listener failed at ${step}`);
    });
    await harness.runtime.executeTurn("run the child");
    await waitFor(() => thrown.includes("parked"));

    // 这次运行没有失败，也没有未捕获的异常：Bash 结束后照常开始新的一轮，发终态通知。
    expect(harness.agentTask()).toMatchObject({ status: "running", parked: true });
    harness.finishBash("exec_bg_1");
    await waitFor(() => thrown.includes("unparked"));
    unsubscribe();
    await waitFor(() => harness.parentTexts.some((value) => value.includes(FINISHED_SUMMARY)));
    const final = harness.parentTexts.find((value) => value.includes(FINISHED_SUMMARY))!;
    expect(final).toContain("<result>final report</result>");
    await waitFor(() => harness.agentTask()?.status === "completed");
  });

  it("shows parked in main's background task projection for a run resumed by SendMessage", async () => {
    // SendMessage 恢复的运行不经过 Agent 工具，没有每秒读快照的后台任务追踪器；parked 由 runner 自己发事件。
    const harness = await createHarness({
      background: true,
      child: (call) => {
        if (call === 2) return text("interim report");
        if (call === 3) return text("final report");
        if (call === 4) return bashCall("call_child_bg_resumed");
        if (call === 5) return text("resumed interim");
        return text("resumed final");
      },
    });
    await harness.runtime.executeTurn("run the child");
    await waitFor(() => harness.agentTask()?.parked === true);
    harness.finishBash("exec_bg_1");
    await waitFor(() => harness.agentTask()?.status === "completed");
    await waitForAsync(async () => (await harness.backgroundTaskInfo())?.status === "completed");
    // SendMessage 通常在运行结束一段时间后才到达。先等原 Agent 工具调用的追踪器（每秒读一次快照）看到终态并
    // 停止；紧接着恢复时它可能还没停，会继续读到恢复后的运行。
    await new Promise((resolve) => setTimeout(resolve, 1_200));

    await harness.sendMessage("Run it once more.");
    await waitFor(() => harness.agentTask()?.parked === true);
    await waitForAsync(async () => (await harness.backgroundTaskInfo())?.parked === true);
    expect(await harness.backgroundTaskInfo()).toMatchObject({ status: "running", parked: true });

    harness.finishBash("exec_bg_2");
    await waitFor(() => harness.agentTask()?.status === "completed");
    await waitForAsync(async () => (await harness.backgroundTaskInfo())?.status === "completed");
    expect((await harness.backgroundTaskInfo())?.parked).toBe(false);
  }, 15_000);

  it("stops the background Bash of a parked subagent when the main session closes", async () => {
    const harness = await createHarness({
      background: true,
      child: () => text("interim report"),
    });
    await harness.runtime.executeTurn("run the child");
    await waitFor(() => harness.agentTask()?.parked === true);

    await harness.runtime.close();
    expect(harness.cancelled).toContain("exec_bg_1");
    expect(harness.agentTask()?.status).toBe("killed");
  });

  it("stops the background Bash of a parked subagent that is stopped", async () => {
    const harness = await createHarness({
      background: true,
      child: () => text("interim report"),
    });
    await harness.runtime.executeTurn("run the child");
    await waitFor(() => harness.parentTexts.some((value) => value.includes(WAITING_SUMMARY)));
    // 先等 main 的后台任务投影里出现 parked，否则下面的断言看不到「从 parked 进入终态」。
    await waitForAsync(async () => (await harness.backgroundTaskInfo())?.parked === true);

    await (harness.runtime as any).subagentPort.stopTask(harness.agentTask()!.taskId, {
      initiator: "user",
    });

    await waitFor(() => harness.cancelled.includes("exec_bg_1"));
    expect(harness.agentTask()?.status).toBe("killed");
    // 终态快照不带 parked。
    expect(harness.agentTask()?.parked).toBeUndefined();
    // main 的后台任务投影与从 running 停止相同：不可取消，也不再是 parked。
    await waitForAsync(async () => (await harness.backgroundTaskInfo())?.status === "cancelled");
    expect(await harness.backgroundTaskInfo()).toMatchObject({ cancellable: false, parked: false });
    await waitFor(() =>
      harness.parentTexts.some((value) =>
        value.includes(`<summary>Agent "${DESCRIPTION}" was stopped by user</summary>`),
      ),
    );
  });

  it("stops the background Bash of a background subagent whose first turn fails", async () => {
    const harness = await createHarness({
      background: true,
      child: () => {
        throw new Error("provider returned 500");
      },
    });
    await harness.runtime.executeTurn("run the child");

    await waitFor(() => harness.cancelled.includes("exec_bg_1"));
    await waitFor(() => harness.parentTexts.some((value) => value.includes(FAILED_SUMMARY)));
    expect(harness.parentTexts.join("\n")).not.toContain(WAITING_SUMMARY);
  });
});

// 07-subagent.md「子代理自己的后台工作」：运行结束时端口开始关闭 child runtime，不等关闭完就返回，关闭记在
// agentId 名下。这里卡住 child runtime 的 close()。
describe("child runtime close at the end of a run", () => {
  it.each([
    {
      name: "a foreground subagent at its final response",
      background: false,
      child: () => text("child done"),
      status: "completed",
    },
    {
      name: "a background subagent whose first turn fails",
      background: true,
      child: (): ModelReply => {
        throw new Error("provider rejected the request");
      },
      status: "failed",
    },
  ])(
    "ends $name without waiting for its child runtime to close, and resumes only after the close",
    async ({ background, child, status }) => {
      // 07-subagent.md「子代理自己的后台工作」：执行结果和终态不等 child runtime 关闭；关闭记在 agentId 名下，
      // 关闭完之前 SendMessage 不恢复，旧 runtime 还在关闭时不在同一个 child session 上再开一个。
      const harness = await createHarness({ background, child });
      const closeOriginal = AgentRuntime.prototype.close;
      let childCloseStarted = false;
      let releaseChildClose!: () => void;
      const childCloseHeld = new Promise<void>((resolve) => (releaseChildClose = resolve));
      const close = vi
        .spyOn(AgentRuntime.prototype, "close")
        .mockImplementation(async function (this: AgentRuntime) {
          if (this !== harness.runtime && !childCloseStarted) {
            childCloseStarted = true;
            await childCloseHeld;
          }
          return closeOriginal.call(this);
        });
      try {
        void harness.runtime.executeTurn("run the child");
        await waitFor(() => childCloseStarted);
        await waitFor(() => harness.agentTask()?.status === status);
        // 等收尾写完 SubagentStopped：之后 agentId 名下只剩还在进行的关闭，下面的拒绝只能来自它。
        await waitForAsync(async () =>
          (await harness.parentEventTypes()).includes(SessionEventType.SubagentStopped),
        );

        expect(await harness.sendMessage("RESUME_WHILE_CLOSING")).toMatchObject({
          status: "failed",
          message: expect.stringContaining("its previous run is still stopping"),
        });

        releaseChildClose();
        expect(await sendUntilAccepted(harness, "RESUME_AFTER_CLOSE")).toMatchObject({
          status: "success",
          delivery: "resumed_background",
        });
        expect(harness.cancelled).toContain("exec_bg_1");
      } finally {
        releaseChildClose();
        close.mockRestore();
      }
    },
  );
});

/** 关闭刚结束时，登记的工作要到下一个微任务之后才移除：拒绝就稍后再发，最多等 5 秒（与 waitFor 相同）。 */
async function sendUntilAccepted(
  harness: Awaited<ReturnType<typeof createHarness>>,
  message: string,
): Promise<unknown> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const result = (await harness.sendMessage(message)) as { message?: string; status?: string };
    if (!String(result.message ?? "").includes("still stopping") || Date.now() > deadline)
      return result;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("SendMessage that a running subagent cannot take", () => {
  it("returns a failure and queues nothing when a turn end outlasts the steer retries", async () => {
    // 修复前：消息进入任务的待投递列表，回执说 queued，但列表之后没有人读，运行结束时丢弃。
    let delivery: Promise<unknown> | undefined;
    const harness = await createHarness({
      background: true,
      child: (call, request) => {
        if (lastUserText(request).includes("PING_SLOW_END")) return text("ping reply");
        return text(call === 2 ? "interim report" : `reply ${call}`);
      },
      childTurnEnded: async (turn) => {
        if (turn !== 1) return;
        // 首轮收尾一直等到 SendMessage 返回：整段 steer 重试期间没有正在跑的一轮，也还没 parked。
        delivery = harness.sendMessage("PING_SLOW_END");
        await delivery;
      },
    });
    await harness.runtime.executeTurn("run the child");
    await waitFor(() => delivery !== undefined);

    expect(await delivery).toMatchObject({
      status: "failed",
      message: notTaken(harness.agentTask()!.taskId),
    });
    expect(harness.agentTask()).not.toHaveProperty("pendingMessages");
    // 收尾完后照常 parked；Bash 结束后新的一轮跑完、运行结束，消息始终没有进入 child。
    await waitFor(() => harness.agentTask()?.parked === true);
    harness.finishBash("exec_bg_1");
    await waitFor(() => harness.agentTask()?.status === "completed");
    expect(
      harness.childRequests.some((request) => lastUserText(request).includes("PING_SLOW_END")),
    ).toBe(false);
  });

  it("returns a failure while the run has not registered its message sink", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    const release = Promise.withResolvers<void>();
    const port = createExploreSubagentPort({
      createAgentId: () => "agent_no_sink",
      emitParentEvent: async () => {},
      runtimeTaskRegistry: registry,
      // 不注册 sink：这次运行一直停在启动阶段。
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        await release.promise;
        return { events: [], response: "done", traceId: "trace_no_sink" };
      },
    });
    const sessionId = createSessionId("subagent-no-sink");
    const trace = { traceId: "trace_no_sink_parent", spanId: "span_no_sink_parent", sessionId };
    const run = port.run({
      agentType: "general-purpose",
      description: "No sink yet",
      parentToolCallId: "call_no_sink",
      prompt: "Wait",
      sessionId,
      trace,
      workingDirectory: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });
    try {
      await waitFor(() => registry.get("agent_no_sink")?.status === "running");

      const result = await port.sendMessage!({
        sessionId,
        parentToolCallId: "call_send_no_sink",
        to: "agent_no_sink",
        message: "hello",
        workingDirectory: "/workspace/project",
        workspaceRoot: "/workspace/project",
        trace,
      });
      expect(result).toMatchObject({ status: "failed", message: notTaken("agent_no_sink") });
      expect(registry.get("agent_no_sink")).not.toHaveProperty("pendingMessages");
    } finally {
      release.resolve();
      await run;
      await port.close?.();
    }
  });
});

describe("SendMessage sink", () => {
  const rejectingRuntime = (reason: TurnSteerRejectReason) => ({
    steerTurn: vi.fn(async (): Promise<TurnSteerResult> => ({ kind: "rejected", reason }) as never),
  });

  it("does not retry a turn that is writing its final response", async () => {
    const runtime = rejectingRuntime("turn_not_steerable");
    const sink = createSubagentMessageSink(runtime, { traceContext: {} as never });
    await expect(sink.send({ id: "msg_final", message: "hello" })).rejects.toThrow(
      "turn_not_steerable",
    );
    expect(runtime.steerTurn).toHaveBeenCalledTimes(1);
  });

  it("retries no_active_turn 20 more times, then gives up", async () => {
    const runtime = rejectingRuntime("no_active_turn");
    const sink = createSubagentMessageSink(runtime, { traceContext: {} as never });
    await expect(sink.send({ id: "msg_between", message: "hello" })).rejects.toThrow(
      "no_active_turn",
    );
    expect(runtime.steerTurn).toHaveBeenCalledTimes(21);
  });
});

describe("parked notifications in the runner", () => {
  it("parks silently while a background Agent is among the running background work", async () => {
    const sessionId = createSessionId("subagent-parked-silent");
    const notifications: string[] = [];
    let finishRun!: () => void;
    const outputRootDir = await mkdtemp(join(tmpdir(), "subagent-parked-"));
    outputRoots.push(outputRootDir);
    const port = createExploreSubagentPort({
      createAgentId: () => "agent_parked_silent",
      emitParentEvent: async () => {},
      enqueueParentTaskNotification: ({ text }) => {
        notifications.push(text);
      },
      outputRootDir,
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        // 以后放开嵌套时子代理会有后台 Agent：它的终态通知会让 child 开始新的一轮，不发中间通知。
        request.onParked?.({
          result: { response: "waiting on a child agent", events: [] },
          runningBackgroundTasks: [
            { taskId: "agent_nested", type: "local_agent" } as RuntimeTaskSnapshot,
            { taskId: "exec_bg", type: "local_bash" } as RuntimeTaskSnapshot,
          ],
        });
        await new Promise<void>((resolve) => (finishRun = resolve));
        return { response: "final report", events: [], traceId: "trace_parked_silent" as never };
      },
    });
    await port.start?.({
      agentType: "general-purpose",
      description: DESCRIPTION,
      parentToolCallId: "call_parked_silent",
      prompt: "Run a nested agent",
      sessionId,
      trace: { traceId: "trace_parked_silent", spanId: "span_parked_silent", sessionId },
      workingDirectory: "/workspace/project",
      workspaceRoot: "/workspace/project",
    } as never);

    await waitFor(() => finishRun !== undefined);
    expect(await port.getTask?.("agent_parked_silent")).toMatchObject({
      status: "running",
      parked: true,
    });
    expect(notifications).toEqual([]);
    finishRun();
    await waitFor(() => notifications.length === 1);
    expect(notifications[0]).toContain(FINISHED_SUMMARY);
  });
});

describe("waitForChildRunEnd", () => {
  const bash = { taskId: "exec_bg", type: "local_bash" } as RuntimeTaskSnapshot;

  function fakeRuntime() {
    const listeners = new Set<() => void>();
    const state = { busy: false, tasks: [bash] as RuntimeTaskSnapshot[] };
    return {
      state,
      notify: () => listeners.forEach((listener) => listener()),
      runtime: {
        runningBackgroundTasks: () => state.tasks,
        hasActiveOrQueuedTurnWork: () => state.busy,
        onResidencyWorkChanged: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    };
  }

  it("parks, unparks when a turn starts, and ends when there is no work left", async () => {
    const fake = fakeRuntime();
    const calls: string[] = [];
    const { done } = waitForChildRunEnd({
      runtime: fake.runtime,
      turnError: () => undefined,
      onParked: (tasks) => calls.push(`parked:${tasks.length}`),
      onUnparked: () => calls.push("unparked"),
      onCallbackError: () => {},
    });
    await Promise.resolve();
    expect(calls).toEqual(["parked:1"]);

    // Bash 结束与通知入队在同一段同步代码里：微任务里读到的是「队列里有一轮」，不是「没有工作」。
    fake.state.tasks = [];
    fake.notify();
    fake.state.busy = true;
    await Promise.resolve();
    expect(calls).toEqual(["parked:1", "unparked"]);

    fake.state.busy = false;
    fake.notify();
    await expect(done).resolves.toBeUndefined();
  });

  it("starts a turn and unparks at once when parked", async () => {
    // SendMessage 把消息作为新的一轮放进 child 命令队列：确认 parked、入队、立即检查在同一段同步代码里，
    // 当场去掉 parked，不等 child 写下这一轮的第一个事件。
    const fake = fakeRuntime();
    const calls: string[] = [];
    const wait = waitForChildRunEnd({
      runtime: fake.runtime,
      turnError: () => undefined,
      onParked: () => calls.push("parked"),
      onUnparked: () => calls.push("unparked"),
      onCallbackError: () => {},
    });
    // 还没 parked：不入队。
    expect(wait.startTurnIfParked(() => calls.push("enqueue"))).toBe(false);
    await Promise.resolve();
    expect(calls).toEqual(["parked"]);
    const started = wait.startTurnIfParked(() => {
      calls.push("enqueue");
      fake.state.busy = true;
    });
    expect(started).toBe(true);
    expect(calls).toEqual(["parked", "enqueue", "unparked"]);
    // 已去掉 parked：之后的消息 steer 进这一轮，不再入队。
    expect(wait.startTurnIfParked(() => calls.push("enqueue"))).toBe(false);
  });

  it("starts nothing once the wait has ended, even while it was parked", async () => {
    // parked 期间最后一个后台工作结束、没有给 child 发通知时，等待直接结束；之后（终态还没写下，registry 仍是
    // parked）不能再开始新的一轮。
    const fake = fakeRuntime();
    const enqueued: string[] = [];
    let parked = false;
    const wait = waitForChildRunEnd({
      runtime: fake.runtime,
      turnError: () => undefined,
      onParked: () => {
        parked = true;
      },
      onUnparked: () => {},
      onCallbackError: () => {},
    });
    await Promise.resolve();
    expect(parked).toBe(true);
    fake.state.tasks = [];
    fake.notify();
    await wait.done;
    expect(wait.startTurnIfParked(() => enqueued.push("late"))).toBe(false);
    expect(enqueued).toEqual([]);
  });

  it("rejects with the turn error before looking at a queued next turn", async () => {
    const fake = fakeRuntime();
    let error: Error | undefined;
    const { done } = waitForChildRunEnd({
      runtime: fake.runtime,
      turnError: () => error,
      onParked: () => {},
      onUnparked: () => {},
      onCallbackError: () => {},
    });
    await Promise.resolve();
    error = new Error("turn failed");
    fake.state.busy = true;
    fake.notify();
    await expect(done).rejects.toThrow("turn failed");
  });

  it("ends the wait with the error when reading the child state throws", async () => {
    // 检查在微任务里运行：漏出去的异常是进程级的未捕获异常，等待也永远不结束。
    const fake = fakeRuntime();
    const { done } = waitForChildRunEnd({
      runtime: {
        ...fake.runtime,
        hasActiveOrQueuedTurnWork: () => {
          throw new Error("state read failed");
        },
      },
      turnError: () => undefined,
      onParked: () => {},
      onUnparked: () => {},
      onCallbackError: () => {},
    });
    await expect(done).rejects.toThrow("state read failed");
  });

  it("hands a throwing parked callback to onCallbackError and keeps waiting", async () => {
    // 进入 parked 的登记失败不决定这次运行的结果：等待继续，后台工作结束后照常结束。
    const fake = fakeRuntime();
    const errors: string[] = [];
    const wait = waitForChildRunEnd({
      runtime: fake.runtime,
      turnError: () => undefined,
      onParked: () => {
        throw new Error("note failed");
      },
      onUnparked: () => {},
      onCallbackError: (step, error) => errors.push(`${step}:${(error as Error).message}`),
    });
    await Promise.resolve();
    expect(errors).toEqual(["parked:note failed"]);
    fake.state.tasks = [];
    fake.notify();
    await expect(wait.done).resolves.toBeUndefined();
  });

  it("rejects when the run is aborted", async () => {
    const fake = fakeRuntime();
    const controller = new AbortController();
    const { done } = waitForChildRunEnd({
      runtime: fake.runtime,
      signal: controller.signal,
      turnError: () => undefined,
      onParked: () => {},
      onUnparked: () => {},
      onCallbackError: () => {},
    });
    controller.abort(new Error("stopped"));
    await expect(done).rejects.toThrow("stopped");
  });
});

async function createHarness(scenario: Scenario) {
  const parentRequests: Request[] = [];
  const parentTexts: string[] = [];
  const childRequests: Request[] = [];
  const cancelled: string[] = [];
  const bashEnds = new Map<string, (snapshot: BackgroundExecutionSnapshot) => void>();
  const eventStore = createTestSessionEventStore();
  const startedAt = new Date();
  const outputRootDir = await mkdtemp(join(tmpdir(), "subagent-parked-"));
  outputRoots.push(outputRootDir);
  let taskIndex = 0;

  const ended = (
    taskId: string,
    status: "completed" | "cancelled",
  ): BackgroundExecutionSnapshot => ({
    taskId,
    status,
    startedAt,
    completedAt: new Date(),
    outputPath: `/tmp/${taskId}.output`,
    ...(status === "completed"
      ? {
          result: {
            status: "completed",
            exitCode: 0,
            stdout: { text: "done", bytes: 4, truncated: false },
            stderr: { text: "", bytes: 0, truncated: false },
            durationMs: 1,
            timedOut: false,
            cancelled: false,
            startedAt,
            completedAt: new Date(),
          },
        }
      : {}),
  });

  const executionPort: BashBackgroundLifecycleExecutionPort & {
    waitForBackgroundTask(taskId: string): Promise<BackgroundExecutionSnapshot | undefined>;
  } = {
    async run() {
      throw new Error("only background Bash runs in this test");
    },
    async runBashWithBackgroundLifecycle(_request: ExecutionRequest) {
      taskIndex += 1;
      return {
        kind: "backgrounded",
        task: {
          taskId: `exec_bg_${taskIndex}`,
          status: "running",
          startedAt,
          outputPath: `/tmp/exec_bg_${taskIndex}.output`,
        },
      };
    },
    async getBackgroundTask(taskId) {
      return { taskId, status: "running", startedAt, outputPath: `/tmp/${taskId}.output` };
    },
    waitForBackgroundTask(taskId) {
      return new Promise((resolve) => bashEnds.set(taskId, resolve));
    },
    async cancelBackgroundTask(taskId) {
      cancelled.push(taskId);
      if (scenario.lostOnCancel) return undefined;
      const snapshot = ended(taskId, "cancelled");
      bashEnds.get(taskId)?.(snapshot);
      return snapshot;
    },
  };

  const parentSessionId = createSessionId(`subagent-parked-${Math.random().toString(36).slice(2)}`);
  let childTurns = 0;
  const runtime = createTestAgentRuntime(
    parentSessionId,
    {
      mode: "yolo",
      workingDirectory: "/workspace/project",
      titleGeneration: { enabled: false },
      subagents: {
        // 用例按 run_in_background 区分前台与后台，关闭「Agent 总在后台」开关。
        alwaysBackground: false,
        outputRootDir,
        profiles: [
          {
            name: "bash-child",
            description: "Runs one background command.",
            source: "project",
            systemPrompt: "Run the requested command.",
            tools: ["Bash"],
          },
        ],
      },
    },
    {
      eventStore,
      executionPort,
      browserControlPort: {
        async turnEnded(input: { sessionId: string }) {
          if (input.sessionId === parentSessionId) return;
          childTurns += 1;
          await scenario.childTurnEnded?.(childTurns);
        },
      } as never,
      sessionStore: createRecordingSubagentSessionStore(),
      modelFactory: createTestModelFactory({
        async generateText(request: Request) {
          const toolNames = (request.tools ?? []).map((tool) => tool.name);
          if (toolNames.includes("Agent")) {
            parentRequests.push(request);
            parentTexts.push(lastUserText(request));
            const call = parentRequests.length;
            if (call === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  {
                    id: "call_bash_child",
                    name: "Agent",
                    input: {
                      description: DESCRIPTION,
                      prompt: "Start the command in the background.",
                      subagent_type: "bash-child",
                      run_in_background: scenario.background,
                    },
                  },
                ],
                usage: USAGE,
              };
            }
            return scenario.parent?.(call, request) ?? text("parent noted");
          }
          childRequests.push(request);
          const call = childRequests.length;
          if (call === 1) return bashCall("call_child_bg");
          return scenario.child(call, request);
        },
      } as never),
    },
  );
  runtimes.push(runtime);
  const registry = (
    runtime as unknown as {
      runtimeTaskRegistry: {
        all(): Record<string, RuntimeTaskSnapshot>;
        subscribe(listener: () => void): () => void;
      };
    }
  ).runtimeTaskRegistry;
  const agentTask = (): RuntimeTaskSnapshot | undefined =>
    Object.values(registry.all()).find((task) => task.type === "local_agent");

  return {
    runtime,
    parentRequests,
    parentTexts,
    childRequests,
    cancelled,
    finishBash: (taskId: string) => bashEnds.get(taskId)?.(ended(taskId, "completed")),
    agentTask,
    /** main 的后台任务投影（SessionProjection.backgroundTasks）里这个 Agent 的那一项。 */
    backgroundTaskInfo: async () => {
      const projection = await runtime.getProjection();
      return projection.backgroundTasks.find((task) => task.taskId === agentTask()?.taskId);
    },
    /** main 里已写下的事件类型（按顺序）。 */
    parentEventTypes: async (): Promise<string[]> =>
      (await eventStore.getEvents(parentSessionId)).map((event) => event.type),
    /** 这个 Agent 的 metadata.json 里的 status；文件还没写时为 undefined。 */
    metadataStatus: async (): Promise<string | undefined> => {
      const task = agentTask();
      if (!task?.outputFile) return undefined;
      const metadataFile = join(task.outputFile, "..", "metadata.json");
      const content = await readFile(metadataFile, "utf8").catch(() => undefined);
      return content ? (JSON.parse(content) as { status?: string }).status : undefined;
    },
    /** runner registry 每次更新后的 Agent 快照（同步回调，能看到每一次更新）。 */
    onAgentTaskChange: (listener: (task: RuntimeTaskSnapshot) => void) =>
      registry.subscribe(() => {
        const task = agentTask();
        if (task) listener(task);
      }),
    /** main 里由后台通知开始的那几轮（按开始顺序）：TurnStarted 的来源与 originMeta，TurnComplete 的埋点。 */
    backgroundTurns: async () => {
      const events = await eventStore.getEvents(parentSessionId);
      return events
        .filter(
          (event) =>
            event.type === SessionEventType.TurnStarted &&
            (event.payload as { inputSource?: string }).inputSource === "background_task",
        )
        .map((start) => {
          const payload = start.payload as {
            backgroundSource?: string;
            originMeta?: { subagentInterim?: unknown; subagentResult?: unknown };
          };
          const complete = events.find(
            (event) =>
              event.type === SessionEventType.TurnComplete && event.turnId === start.turnId,
          );
          return {
            completed: complete !== undefined,
            interim: payload.originMeta?.subagentInterim === true,
            backgroundSource: payload.backgroundSource,
            consumed: (complete?.payload as { backgroundSubagentResultConsumed?: boolean })
              ?.backgroundSubagentResultConsumed,
            subagentResult: payload.originMeta?.subagentResult,
          };
        });
    },
    /** 与 SendMessage 工具同一个入口：runner 的 sendMessage。 */
    sendMessage: (message: string): Promise<unknown> => {
      const task = agentTask()!;
      return (runtime as any).subagentPort.sendMessage({
        sessionId: parentSessionId,
        parentToolCallId: "call_send_direct",
        to: task.taskId,
        message,
        workingDirectory: "/workspace/project",
        workspaceRoot: "/workspace/project",
        trace: task.traceContext,
      });
    },
  };
}

function bashCall(id: string): ModelReply {
  return {
    finishReason: "tool-calls",
    text: "",
    toolCalls: [{ id, name: "Bash", input: { command: "sleep 30", run_in_background: true } }],
    usage: USAGE,
  };
}

function text(value: string): ModelReply {
  return { finishReason: "stop", text: value, usage: USAGE };
}

function lastUserText(request: Request): string {
  const message = request.messages.findLast((item) => item.role === "user");
  return message ? modelMessageContentToText(message.content as never) : "";
}

function toolResultText(requests: readonly Request[], toolCallId: string): string {
  for (const request of requests) {
    const message = request.messages.find(
      (item: any) => item.role === "tool" && item.toolCallId === toolCallId,
    );
    if (message) return modelMessageContentToText(message.content as never);
  }
  throw new Error(`${toolCallId} has no tool result`);
}

async function waitForAsync(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

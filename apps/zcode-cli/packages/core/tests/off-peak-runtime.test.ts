import { describe, expect, it, vi } from "vitest";
import { SessionEventType, createSessionId } from "@zcode/contracts";
import { AgentRuntime } from "../src/runtime.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestModelSelection } from "./test-model-selection.js";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.js";
import type { OffPeakLifecycleEvent } from "../src/runtime/off-peak/lifecycle.js";
import { getOffPeakExecution } from "../src/runtime/off-peak/runtime.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";

describe("闲时 Runtime 生命周期接入", () => {
  it.each([false, true])(
    "后台子轮保留启动模型，SendMessage 恢复与通知遵循当前归属（接管=%s）",
    async (takeover) => {
      const events: OffPeakLifecycleEvent[] = [];
      const registry = new InMemoryRuntimeTaskRegistry();
      const store = createRecordingSubagentSessionStore();
      const children: string[] = [];
      const main: string[] = [];
      let finishChild!: () => void;
      const childGate = new Promise<void>((resolve) => {
        finishChild = resolve;
      });
      const sessionId = createSessionId(`offpeak-child-${takeover}`);
      const eventStore = createTestSessionEventStore();
      const runtime = createTestAgentRuntime(
        sessionId,
        {
          modelSelection: createTestModelSelection("user/normal"),
          titleGeneration: { enabled: false },
          workingDirectory: "/workspace",
        },
        {
          runtimeTaskRegistry: registry,
          sessionStore: store,
          eventStore,
          onOffPeakLifecycleEvent: (event) => events.push(event),
          modelFactory: createTestModelFactory({
            async generateText(_request, observation) {
              const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
              if (observation.invocationContext?.metadata?.querySource === "subagent") {
                children.push(String(observation.model.providerId));
                if (children.length === 1) await childGate;
                return { text: "child done", finishReason: "stop", usage };
              }
              main.push(String(observation.model.providerId));
              if (main.length === 1)
                return {
                  text: "",
                  finishReason: "tool-calls",
                  usage,
                  toolCalls: [
                    {
                      id: "spawn",
                      name: "Agent",
                      input: {
                        description: "background helper",
                        prompt: "help",
                        subagent_type: "Explore",
                        run_in_background: true,
                      },
                    },
                  ],
                };
              if (main.length === 3) {
                // 后台收尾先认领终态、入队通知，再写结果文件和终态事件；收尾结束前 SendMessage 不恢复
                // （07-subagent.md「SendMessage 当前范围」）。mock 模型没有延迟，等第一次执行的 SubagentStopped
                // 写完再发。
                const agentId = Object.keys(registry.all())[0]!;
                const executionId = registry.get(agentId)?.executionId;
                await expect
                  .poll(async () =>
                    (await eventStore.getEvents(sessionId)).some(
                      (event) =>
                        event.type === SessionEventType.SubagentStopped &&
                        (event.payload as { executionId?: string }).executionId === executionId,
                    ),
                  )
                  .toBe(true);
                await new Promise((resolve) => setImmediate(resolve));
                return {
                  text: "",
                  finishReason: "tool-calls",
                  usage,
                  toolCalls: [
                    {
                      id: "resume",
                      name: "SendMessage",
                      input: {
                        to: agentId,
                        summary: "continue",
                        message: "one more task",
                      },
                    },
                  ],
                };
              }
              return { text: "main done", finishReason: "stop", usage };
            },
          }),
        },
      );
      try {
        await runtime.executeTurn("idle", undefined, {
          offPeakTaskId: "idle-task",
          intent: {
            sourceCommandId: "idle-input",
            kind: "sendText",
            modelSelection: createTestModelSelection("idle/model"),
          } as never,
          modelExecution: {
            selectionScope: "execution",
            offPeak: { executionId: "execution", ticketId: "one", providerErrorCode: "3102" },
            requestDependencies: {
              requestAuth: { source: { resolve: async () => ({ headers: { ticket: "one" } }) } },
            },
          },
        });
        expect(children).toEqual(["idle"]);
        expect(events.some((e) => e.type === "completed")).toBe(false);
        if (takeover)
          await runtime.enqueueDeferredInput({
            input: "take over",
            intent: {
              sourceCommandId: "user",
              kind: "sendText",
              admissionSeq: 2,
              modelSelection: createTestModelSelection("paid/new"),
            } as never,
          });
        finishChild();
        await expect.poll(() => children.length).toBe(2);
        if (takeover) await runtime.clearAllPendingInputs(runtime.rootTraceContext);
        await expect.poll(() => events.filter((e) => e.type === "completed").length).toBe(1);
        expect(children).toEqual(["idle", takeover ? "paid" : "idle"]);
        expect(main.slice(2).every((provider) => provider === (takeover ? "paid" : "idle"))).toBe(
          true,
        );
        const childId = Object.values(registry.all())[0]!.childSessionId!;
        const entries = await store.sessionEntries!({
          sessionID: childId,
          type: "runtime/model_selection",
        });
        expect(
          entries.some((entry) => (entry.data as { providerId?: string }).providerId === "idle"),
        ).toBe(false);
      } finally {
        finishChild();
      }
    },
  );

  it.each([
    { end: "正常结束", status: "completed" },
    { end: "被停止", status: "killed" },
  ] as const)(
    "后台子代理$end后 child runtime 还没关闭完时，闲时任务照常完成",
    async ({ end, status }) => {
      // 07-subagent.md「子代理自己的后台工作」：闲时模型绑定在开始关闭时释放，关闭卡住时闲时任务也能完成；
      // 释放到认领终态之间 registry 记录仍是 running，闲时任务不能提前完成。停止时 runner 先认领 killed，
      // child 收到中止后才开始关闭。
      const events: OffPeakLifecycleEvent[] = [];
      const registry = new InMemoryRuntimeTaskRegistry();
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      let mainCalls = 0;
      let openChild!: () => void;
      const parentTurnEnded = new Promise<void>((resolve) => (openChild = resolve));
      let childRequested!: () => void;
      const childStarted = new Promise<void>((resolve) => (childRequested = resolve));
      let releaseChildClose!: () => void;
      const childCloseHeld = new Promise<void>((resolve) => (releaseChildClose = resolve));
      let heldClose: Promise<void> | undefined;
      let childCloseFinished = false;
      let atChildClose: Record<string, unknown> | undefined;
      let atCompletion: Record<string, unknown> | undefined;
      const agentTask = () => Object.values(registry.all())[0];
      const runtime = createTestAgentRuntime(
        createSessionId(`offpeak-child-close-${status}`),
        {
          modelSelection: createTestModelSelection("user/normal"),
          titleGeneration: { enabled: false },
          workingDirectory: "/workspace",
        },
        {
          runtimeTaskRegistry: registry,
          sessionStore: createRecordingSubagentSessionStore(),
          eventStore: createTestSessionEventStore(),
          onOffPeakLifecycleEvent: (event) => {
            events.push(event);
            if (event.type === "completed")
              atCompletion = {
                mainCalls,
                childCloseStarted: heldClose !== undefined,
                childCloseFinished,
                task: agentTask(),
              };
          },
          modelFactory: createTestModelFactory({
            async generateText(request, observation) {
              if (observation.invocationContext?.metadata?.querySource === "subagent") {
                childRequested();
                // 父会话第一轮结束后 child 才结束：释放绑定时父会话已空闲，只剩 registry 记录挡住完成。
                await parentTurnEnded;
                if (end === "被停止")
                  await new Promise<never>((_resolve, reject) => {
                    const signal = request.abortSignal;
                    if (signal?.aborted) return reject(signal.reason);
                    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
                  });
                return { text: "child done", finishReason: "stop", usage };
              }
              if (++mainCalls > 1) return { text: "main done", finishReason: "stop", usage };
              return {
                text: "",
                finishReason: "tool-calls",
                usage,
                toolCalls: [
                  {
                    id: "spawn",
                    name: "Agent",
                    input: {
                      description: "background helper",
                      prompt: "help",
                      subagent_type: "Explore",
                      run_in_background: true,
                    },
                  },
                ],
              };
            },
          }),
        },
      );
      // 卡在 close() 里面的 closeOwnedWork：直接等 closeOwnedWork 和等 close() 的写法都会被挡住。
      const closeOwnedWorkOriginal = AgentRuntime.prototype.closeOwnedWork;
      const closeOwnedWork = vi
        .spyOn(AgentRuntime.prototype, "closeOwnedWork")
        .mockImplementation(function (this: AgentRuntime) {
          if (this.sessionId !== agentTask()?.childSessionId)
            return closeOwnedWorkOriginal.call(this);
          if (heldClose) return heldClose;
          atChildClose = {
            parentBusy: runtime.hasActiveOrQueuedTurnWork(),
            taskStatus: agentTask()?.status,
          };
          // 先开始真正的关闭，再卡住它的完成：模拟关闭开始之后卡住。
          heldClose = Promise.all([closeOwnedWorkOriginal.call(this), childCloseHeld]).then(() => {
            childCloseFinished = true;
          });
          return heldClose;
        });
      try {
        await runtime.executeTurn("idle", undefined, {
          offPeakTaskId: "idle-task",
          intent: {
            sourceCommandId: "idle-input",
            kind: "sendText",
            modelSelection: createTestModelSelection("idle/model"),
          } as never,
          modelExecution: {
            selectionScope: "execution",
            offPeak: { executionId: "execution", ticketId: "one", providerErrorCode: "3102" },
            requestDependencies: {
              requestAuth: { source: { resolve: async () => ({ apiKey: "test" }) } },
            },
          },
        });
        expect(mainCalls).toBe(2);
        await childStarted;
        openChild();
        if (end === "被停止") await runtime.stopBackgroundTask(agentTask()!.taskId, {});
        await expect.poll(() => events.filter((e) => e.type === "completed").length).toBe(1);
        // 开始关闭时的前提：完成时父会话已空闲、任务仍是 running；停止时 runner 已认领 killed。
        expect(atChildClose).toMatchObject(
          end === "正常结束"
            ? { parentBusy: false, taskStatus: "running" }
            : { taskStatus: status },
        );
        // 完成的那一刻：child 的关闭已开始、还没结束；通知那一轮（第 3 次 main 调用）已经跑过。
        expect(atCompletion).toMatchObject({
          mainCalls: 3,
          childCloseStarted: true,
          childCloseFinished: false,
          task: { status, notified: true },
        });
        expect(events.some((e) => e.type === "ticket_released" && e.ticketId === "one")).toBe(true);
      } finally {
        openChild();
        releaseChildClose();
        closeOwnedWork.mockRestore();
        await heldClose;
      }
    },
  );

  it("闲时整项完成后新用户选择正常持久化，后续普通后台唤起不再读取旧闲时上下文", async () => {
    const store = createRecordingSubagentSessionStore();
    const requests: string[] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("after-idle-complete"),
      {
        modelSelection: createTestModelSelection("user/old"),
        titleGeneration: { enabled: false },
        workingDirectory: "/workspace",
      },
      {
        sessionStore: store,
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            requests.push(String(observation.model.providerId));
            return {
              text: "done",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        }),
      },
    );
    await runtime.executeTurn("idle", undefined, {
      offPeakTaskId: "task",
      intent: {
        sourceCommandId: "idle",
        kind: "sendText",
        modelSelection: createTestModelSelection("idle/model"),
      } as never,
      modelExecution: {
        selectionScope: "execution",
        offPeak: { executionId: "execution", ticketId: "one", providerErrorCode: "3102" },
        requestDependencies: {
          requestAuth: { source: { resolve: async () => ({ apiKey: "test" }) } },
        },
      },
    });
    await expect
      .poll(
        () => getOffPeakExecution(runtime as unknown as AgentRuntimeInternal)?.lifecycle.terminal,
      )
      .toBe(true);
    await runtime.executeTurn("user", undefined, {
      intent: {
        sourceCommandId: "new-user",
        kind: "sendText",
        admissionSeq: 2,
        modelSelection: createTestModelSelection("paid/new"),
      } as never,
    });
    const entries = await store.sessionEntries!({
      sessionID: runtime.sessionId,
      type: "runtime/model_selection",
    });
    expect(entries.at(-1)?.data).toMatchObject({ providerId: "paid", modelId: "new" });
    runtime.enqueueBackgroundTaskNotification({
      taskId: "normal",
      text: "ordinary background done",
      traceContext: runtime.rootTraceContext,
    });
    await expect.poll(() => requests.length).toBe(3);
    expect(requests).toEqual(["idle", "paid", "paid"]);
  });

  it("等待新票时接受用户输入，当前主轮改用用户模型且迟到票据不再接管", async () => {
    const events: OffPeakLifecycleEvent[] = [];
    const requests: string[] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("offpeak-takeover-wait"),
      {
        modelSelection: createTestModelSelection("user/normal"),
        titleGeneration: { enabled: false },
        workingDirectory: "/workspace",
      },
      {
        eventStore: createTestSessionEventStore(),
        onOffPeakLifecycleEvent: (event) => events.push(event),
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            requests.push(String(observation.model.providerId));
            if (observation.model.providerId === "idle")
              throw Object.assign(new Error("expired"), {
                code: "invalid_model_request",
                context: { providerCode: "3102", providerId: "idle" },
              });
            return {
              text: "user continued",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        }),
      },
    );
    const pending = runtime.executeTurn("idle", undefined, {
      offPeakTaskId: "idle-task",
      intent: {
        sourceCommandId: "idle-input",
        kind: "sendText",
        modelSelection: createTestModelSelection("idle/model"),
      } as never,
      modelExecution: {
        selectionScope: "execution",
        offPeak: { executionId: "execution", ticketId: "one", providerErrorCode: "3102" },
        requestDependencies: {
          requestAuth: { source: { resolve: async () => ({ headers: { ticket: "one" } }) } },
        },
      },
    });
    await expect.poll(() => events.some((e) => e.type === "ticket_needed")).toBe(true);
    await runtime.enqueueDeferredInput({
      input: "take over",
      intent: {
        sourceCommandId: "user-input",
        kind: "sendText",
        admissionSeq: 2,
        modelSelection: createTestModelSelection("paid/new"),
      } as never,
    });
    expect((await pending).response).toBe("user continued");
    expect(requests).toEqual(["idle", "paid"]);
    const execution = getOffPeakExecution(runtime as unknown as AgentRuntimeInternal)!;
    expect(execution.replaceTicket("execution", 1, "late", { headers: { ticket: "late" } })).toBe(
      false,
    );
    expect(events.some((e) => e.type === "completed")).toBe(false);
    await runtime.clearAllPendingInputs(runtime.rootTraceContext);
    await expect.poll(() => events.filter((e) => e.type === "completed").length).toBe(1);
    expect(runtime.getSessionModelSelection()?.providerId).toBe("paid");
  });

  it("用户接管后续跑的请求按用户模型重建 Context Prefix 的 Harness 文案", async () => {
    const events: OffPeakLifecycleEvent[] = [];
    const requests: Array<{ providerId: string; messages: string }> = [];
    const runtime = createTestAgentRuntime(
      createSessionId("offpeak-takeover-harness"),
      {
        modelSelection: createTestModelSelection("user/normal"),
        titleGeneration: { enabled: false },
        workingDirectory: "/workspace",
      },
      {
        eventStore: createTestSessionEventStore(),
        onOffPeakLifecycleEvent: (event) => events.push(event),
        modelFactory: createTestModelFactory({
          // 闲时模型支持 mid-conversation system，用户模型不支持。
          properties: (input) => ({
            supportsMidConversationSystem: input.selection.providerId === "idle",
          }),
          async generateText(request, observation) {
            const providerId = String(observation.model.providerId);
            requests.push({ providerId, messages: JSON.stringify(request.messages) });
            if (providerId === "idle")
              throw Object.assign(new Error("expired"), {
                code: "invalid_model_request",
                context: { providerCode: "3102", providerId: "idle" },
              });
            return {
              text: "user continued",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        }),
      },
    );
    const pending = runtime.executeTurn("idle", undefined, {
      offPeakTaskId: "idle-task",
      intent: {
        sourceCommandId: "idle-input",
        kind: "sendText",
        modelSelection: createTestModelSelection("idle/model"),
      } as never,
      modelExecution: {
        selectionScope: "execution",
        offPeak: { executionId: "execution", ticketId: "one", providerErrorCode: "3102" },
        requestDependencies: {
          requestAuth: { source: { resolve: async () => ({ headers: { ticket: "one" } }) } },
        },
      },
    });
    await expect.poll(() => events.some((e) => e.type === "ticket_needed")).toBe(true);
    await runtime.enqueueDeferredInput({
      input: "take over",
      intent: {
        sourceCommandId: "user-input",
        kind: "sendText",
        admissionSeq: 2,
        modelSelection: createTestModelSelection("paid/new"),
      } as never,
    });
    expect((await pending).response).toBe("user continued");
    expect(requests.map((request) => request.providerId)).toEqual(["idle", "paid"]);
    expect(requests[0]?.messages).toContain("mid-conversation system turns");
    expect(requests[1]?.messages).toContain(
      "tags in messages and tool results are injected by the harness",
    );
    expect(requests[1]?.messages).not.toContain("mid-conversation system turns");
    await runtime.clearAllPendingInputs(runtime.rootTraceContext);
  });

  it.each([false, true])(
    "主轮结束后等待后台，任务取消后迟到通知不能唤起（取消=%s）",
    async (cancel) => {
      const events: OffPeakLifecycleEvent[] = [];
      const registry = new InMemoryRuntimeTaskRegistry();
      const requests: string[] = [];
      const runtime = createTestAgentRuntime(
        createSessionId("offpeak-runtime"),
        {
          modelSelection: createTestModelSelection("user/normal"),
          titleGeneration: { enabled: false },
          workingDirectory: "/workspace",
        },
        {
          runtimeTaskRegistry: registry,
          eventStore: createTestSessionEventStore(),
          onOffPeakLifecycleEvent: (event) => events.push(event),
          modelFactory: createTestModelFactory({
            async generateText(_request, observation) {
              requests.push(String(observation.model.providerId));
              if (requests.length === 1)
                registry.register({
                  taskId: "bash",
                  type: "local_bash",
                  status: "running",
                  isBackgrounded: true,
                  startedAt: new Date(),
                } as never);
              return {
                text: "done",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            },
          }),
        },
      );
      await runtime.executeTurn("idle", undefined, {
        offPeakTaskId: "idle-task",
        intent: {
          sourceCommandId: "idle-input",
          kind: "sendText",
          modelSelection: createTestModelSelection("idle/model"),
        } as never,
        modelExecution: {
          selectionScope: "execution",
          memoryExtraction: "skip",
          offPeak: { executionId: "execution", ticketId: "one", providerErrorCode: "3102" },
          requestDependencies: {
            requestAuth: { source: { resolve: async () => ({ headers: { ticket: "one" } }) } },
          },
        },
      });
      expect(runtime.getSessionModelSelection()?.providerId).toBe("idle");
      expect(events.some((e) => e.type === "completed")).toBe(false);
      if (cancel) await getOffPeakExecution(runtime as unknown as AgentRuntimeInternal)!.cancel();
      registry.update("bash", (task) => ({ ...task, status: "completed" }));
      await Promise.resolve();
      expect(events.some((e) => e.type === "completed")).toBe(cancel);
      runtime.enqueueBackgroundTaskNotification({
        taskId: "bash",
        text: "Bash finished",
        traceContext: runtime.rootTraceContext,
      });
      registry.update("bash", (task) => ({ ...task, notified: true }));
      await expect.poll(() => events.filter((e) => e.type === "completed").length).toBe(1);
      await expect.poll(() => runtime.hasActiveOrQueuedTurnWork()).toBe(false);
      expect(requests).toEqual(cancel ? ["idle"] : ["idle", "idle"]);
      expect(runtime.getSessionModelSelection()?.providerId).toBe("user");
    },
  );
});

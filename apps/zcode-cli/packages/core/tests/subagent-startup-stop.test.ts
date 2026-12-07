import { describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  CoreErrorType,
  SessionEventType,
  createInputPreemptionAbortReason,
  createModelId,
  createModelProviderId,
  createSessionEvent,
  createSessionId,
  createTurnId,
  type Logger,
  type SessionEvent,
  type SessionEventStorePort,
  type SessionId,
} from "@zcode/contracts";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.js";
import { createExploreSubagentPort, readSubagentRunMetadata } from "../src/subagent/runner.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

// 文件写入的控制点：默认不拦截。个别用例用它卡住一次写入，或让写入失败（模拟磁盘满、没有权限、文件被占用）。
const fileWrites = vi.hoisted(() => ({
  fail: undefined as ((path: string) => boolean) | undefined,
  hold: undefined as
    | { match: (path: string) => boolean; release: Promise<void>; started: () => void }
    | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const path = String(args[0]);
      if (fileWrites.fail?.(path)) {
        throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${path}'`), {
          code: "EISDIR",
        });
      }
      const hold = fileWrites.hold;
      if (hold?.match(path)) {
        fileWrites.hold = undefined;
        hold.started();
        await hold.release;
      }
      return actual.writeFile(...args);
    },
  };
});

// 前台 Agent 在 child 就绪前被停止：父会话的子代理事件必须成对，不能留下没有终态的运行中子代理。
// 规格见 apps/zcode-cli/docs/design/v2/tool/07-subagent.md 执行流程第 11 步。

const STOP_KINDS = [
  {
    label: "Stop",
    reason: () => new Error("v4 session stopped"),
    runtimeStop: { reason: "v4 session stopped" },
  },
  {
    label: "send-now",
    reason: () => createInputPreemptionAbortReason("v4 sendQueuedNow"),
    runtimeStop: { preserveQueueAutoDrainOnCancel: true, reason: "v4 sendQueuedNow" },
  },
] as const;

describe("foreground subagent stopped during startup", () => {
  for (const stopKind of STOP_KINDS) {
    it(`${stopKind.label} before SubagentSpawned writes no subagent events and stops the child`, async () => {
      const parent = new AbortController();
      const childStarted = createDeferred<void>();
      const childPersisted = createDeferred<void>();
      const readyResult = createDeferred<unknown>();
      const harness = createRunnerHarness({
        runExploreAgent: async (request) => {
          childStarted.resolve();
          await childPersisted.promise;
          // child 的持久化做完后仍会调用 onSessionReady；被停止后它应拒绝，让 child 收尾。
          await request.onSessionReady?.().then(
            () => readyResult.resolve("resolved"),
            (error: unknown) => readyResult.resolve(error),
          );
          return { events: [], response: "unreachable", traceId: "trace_child" };
        },
      });

      const run = harness.port.run(harness.request(), { signal: parent.signal });
      await childStarted.promise;
      parent.abort(stopKind.reason());

      await expect(run).rejects.toMatchObject({ type: CoreErrorType.ToolCancelled });
      childPersisted.resolve();
      expect(await readyResult.promise).toBeInstanceOf(Error);
      await harness.port.close?.();
      expect(harness.emitted).toEqual([]);
    });

    it(`${stopKind.label} while SubagentSpawned is written adds SubagentStopped after it`, async () => {
      const parent = new AbortController();
      const spawnedWriteStarted = createDeferred<void>();
      const spawnedWriteMayFinish = createDeferred<void>();
      const readyResult = createDeferred<unknown>();
      const harness = createRunnerHarness({
        emitParentEvent: async (event, log) => {
          log.push(`start:${event.type}`);
          if (event.type === SessionEventType.SubagentSpawned) {
            spawnedWriteStarted.resolve();
            await spawnedWriteMayFinish.promise;
          }
          log.push(`end:${event.type}`);
        },
        runExploreAgent: async (request) => {
          await request.onSessionReady?.().then(
            () => readyResult.resolve("resolved"),
            (error: unknown) => readyResult.resolve(error),
          );
          return { events: [], response: "unreachable", traceId: "trace_child" };
        },
      });

      const run = harness.port.run(harness.request(), { signal: parent.signal });
      await spawnedWriteStarted.promise;
      parent.abort(stopKind.reason());

      // 取消结果不等事件写入：SubagentSpawned 还没写完，Agent 已经返回取消。
      await expect(run).rejects.toMatchObject({ type: CoreErrorType.ToolCancelled });
      expect(harness.log).toEqual([`start:${SessionEventType.SubagentSpawned}`]);

      spawnedWriteMayFinish.resolve();
      // Spawned 写完后 onSessionReady 仍拒绝：child 收尾，不在已取消的任务里继续运行。
      expect(await readyResult.promise).toBeInstanceOf(Error);
      await harness.port.close?.();
      expect(harness.log).toEqual([
        `start:${SessionEventType.SubagentSpawned}`,
        `end:${SessionEventType.SubagentSpawned}`,
        `start:${SessionEventType.SubagentStopped}`,
        `end:${SessionEventType.SubagentStopped}`,
      ]);
      expect(harness.emitted.at(-1)?.payload).toMatchObject({
        agentId: harness.agentId,
        parentToolCallId: harness.parentToolCallId,
        status: "failed",
        error:
          "Agent was cancelled before the subagent returned findings or background launch completed",
      });
    });
  }

  it("adds no SubagentStopped when the SubagentSpawned write itself fails", async () => {
    const parent = new AbortController();
    const spawnedWriteStarted = createDeferred<void>();
    const spawnedWriteMayFail = createDeferred<void>();
    const harness = createRunnerHarness({
      emitParentEvent: async (event, log) => {
        log.push(`start:${event.type}`);
        if (event.type === SessionEventType.SubagentSpawned) {
          spawnedWriteStarted.resolve();
          await spawnedWriteMayFail.promise;
          throw new Error("event store unavailable");
        }
      },
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        return { events: [], response: "unreachable", traceId: "trace_child" };
      },
    });

    const run = harness.port.run(harness.request(), { signal: parent.signal });
    await spawnedWriteStarted.promise;
    parent.abort(new Error("v4 session stopped"));
    await expect(run).rejects.toMatchObject({ type: CoreErrorType.ToolCancelled });

    spawnedWriteMayFail.resolve();
    await harness.port.close?.();
    expect(harness.log).toEqual([`start:${SessionEventType.SubagentSpawned}`]);
  });

  it("a stop entry that commits first while SubagentSpawned is written leaves only its own terminal", async () => {
    const spawnedWriteStarted = createDeferred<void>();
    const spawnedWriteMayFinish = createDeferred<void>();
    const harness = createRunnerHarness({
      emitParentEvent: async (event) => {
        if (event.type === SessionEventType.SubagentSpawned) {
          spawnedWriteStarted.resolve();
          await spawnedWriteMayFinish.promise;
        }
      },
      enqueueParentTaskNotification: () => {},
      runExploreAgent: async (request, options) => {
        await request.onSessionReady?.();
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw options?.signal?.reason ?? new Error("child aborted");
      },
    });

    // 父级没有取消：owner close 经 stopTask 先把任务收口为 killed、写好终态，再取消 child。
    const run = harness.port.run(harness.request(), { signal: new AbortController().signal });
    await spawnedWriteStarted.promise;
    const closing = harness.port.close?.();
    await expect(run).rejects.toMatchObject({ type: CoreErrorType.ToolCancelled });
    spawnedWriteMayFinish.resolve();
    await closing;

    const stopped = harness.emitted.filter(
      (event) => event.type === SessionEventType.SubagentStopped,
    );
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.payload).toMatchObject({ agentId: harness.agentId, status: "stopped" });
  });

  it("a stop entry that commits before SubagentSpawned starts keeps Spawned from being written", async () => {
    const childStarted = createDeferred<void>();
    const childPersisted = createDeferred<void>();
    const readyResult = createDeferred<unknown>();
    const stoppedWriteStarted = createDeferred<void>();
    const stoppedWriteMayFinish = createDeferred<void>();
    const harness = createRunnerHarness({
      emitParentEvent: async (event, log) => {
        log.push(`start:${event.type}`);
        if (event.type === SessionEventType.SubagentStopped) {
          stoppedWriteStarted.resolve();
          await stoppedWriteMayFinish.promise;
        }
        log.push(`end:${event.type}`);
      },
      enqueueParentTaskNotification: () => {},
      runExploreAgent: async (request) => {
        childStarted.resolve();
        await childPersisted.promise;
        // 与生产 child 一样，onSessionReady 的拒绝直接冒泡结束 child，不多等任何微任务。
        try {
          await request.onSessionReady?.();
        } catch (error) {
          readyResult.resolve(error);
          throw error;
        }
        return { events: [], response: "unreachable", traceId: "trace_child" };
      },
    });

    // 父级没有取消：单项停止先把任务收口为 killed。前台任务要等 SubagentStopped(stopped) 写完才取消 child，
    // 这期间 child 就绪，不能再写出排在终态之后的 SubagentSpawned。
    const run = harness.port.run(harness.request(), { signal: new AbortController().signal });
    const outcome = run.then(
      () => undefined,
      (error: unknown) => error,
    );
    await childStarted.promise;
    const stopping = harness.port.stopTask?.(harness.agentId);
    await stoppedWriteStarted.promise;
    childPersisted.resolve();
    expect(await readyResult.promise).toBeInstanceOf(Error);
    // 结果由 registry 的 killed 决定，不看先到的是哪个错误：与就绪后的单项停止相同。
    expect(await outcome).toMatchObject({
      type: CoreErrorType.ToolCancelled,
      message: "Subagent was stopped by user",
    });

    stoppedWriteMayFinish.resolve();
    await stopping;
    await harness.port.close?.();
    expect(harness.log).toEqual([
      `start:${SessionEventType.SubagentStopped}`,
      `end:${SessionEventType.SubagentStopped}`,
    ]);
    expect(harness.emitted.at(-1)?.payload).toMatchObject({
      agentId: harness.agentId,
      status: "stopped",
    });
  });

  it("a parent stop and owner close in the same tick while SubagentSpawned is written still end with the stop terminal", async () => {
    const parent = new AbortController();
    const spawnedWriteStarted = createDeferred<void>();
    const spawnedWriteMayFinish = createDeferred<void>();
    const harness = createRunnerHarness({
      emitParentEvent: async (event) => {
        if (event.type === SessionEventType.SubagentSpawned) {
          spawnedWriteStarted.resolve();
          await spawnedWriteMayFinish.promise;
        }
      },
      enqueueParentTaskNotification: () => {},
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        return { events: [], response: "unreachable", traceId: "trace_child" };
      },
    });

    const run = harness.port.run(harness.request(), { signal: parent.signal });
    await spawnedWriteStarted.promise;
    // 与生产 closeOwnedWork 同一顺序：先停前台执行，再在同一段同步代码里 close subagent owner。
    parent.abort(new Error("session_closed"));
    const closing = harness.port.close?.();
    await expect(run).rejects.toMatchObject({ type: CoreErrorType.ToolCancelled });
    spawnedWriteMayFinish.resolve();
    await closing;

    expect(
      harness.emitted.map(
        (event) => `${event.type}:${(event.payload as { status?: string }).status}`,
      ),
    ).toEqual([
      `${SessionEventType.SubagentSpawned}:running`,
      `${SessionEventType.SubagentStopped}:stopped`,
    ]);
  });

  it("does not write SubagentSpawned or remove the record when the task belongs to another execution", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    const childStarted = createDeferred<void>();
    const childPersisted = createDeferred<void>();
    const harness = createRunnerHarness({
      registry,
      runExploreAgent: async (request) => {
        childStarted.resolve();
        await childPersisted.promise;
        await request.onSessionReady?.();
        return { events: [], response: "unreachable", traceId: "trace_child" };
      },
    });

    const run = harness.port.run(harness.request());
    await childStarted.promise;
    // 同一 agentId 的记录已属于另一次执行：本次执行不再拥有它，既不能写 Spawned，也不能把它移除。
    registry.update(harness.agentId, (task) => ({ ...task, executionId: "another-execution" }));
    childPersisted.resolve();
    await expect(run).rejects.toThrow();

    expect(harness.emitted).toEqual([]);
    expect(registry.get(harness.agentId)).toMatchObject({ executionId: "another-execution" });
    await harness.port.close?.();
  });

  it("writes no subagent events when the child fails before it is ready", async () => {
    const harness = createRunnerHarness({
      runExploreAgent: async () => {
        throw new Error("child session store unavailable");
      },
    });

    await expect(harness.port.run(harness.request())).rejects.toThrow(
      "child session store unavailable",
    );
    await harness.port.close?.();
    expect(harness.emitted).toEqual([]);
  });

  it("a stop after ready still writes exactly one SubagentStopped", async () => {
    const parent = new AbortController();
    const childReady = createDeferred<void>();
    const harness = createRunnerHarness({
      runExploreAgent: async (request, options) => {
        await request.onSessionReady?.();
        childReady.resolve();
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw options?.signal?.reason ?? new Error("child aborted");
      },
    });

    const run = harness.port.run(harness.request(), { signal: parent.signal });
    await childReady.promise;
    parent.abort(new Error("v4 session stopped"));
    await expect(run).rejects.toMatchObject({ type: CoreErrorType.ToolCancelled });
    await harness.port.close?.();

    expect(harness.emitted.map((event) => event.type)).toEqual([
      SessionEventType.SubagentSpawned,
      SessionEventType.SubagentStopped,
    ]);
  });

  for (const stopKind of STOP_KINDS) {
    it(`agent runtime: ${stopKind.label} during the SubagentSpawned write leaves no running subagent`, async () => {
      const harness = createRuntimeHarness();
      const pendingTurn = harness.runtime.executeTurn("Launch one foreground agent.");
      await harness.spawnedWriteStarted.promise;

      harness.runtime.stopActiveForegroundExecution(stopKind.runtimeStop);
      await expect(pendingTurn).rejects.toMatchObject({ type: CoreErrorType.TurnCancelled });

      harness.spawnedWriteMayFinish.resolve();
      await waitForCondition(async () =>
        (await harness.eventStore.getEvents(harness.sessionId)).some(
          (event) => event.type === SessionEventType.SubagentStopped,
        ),
      );
      await harness.runtime.executeTurn("next prompt");

      const events = await harness.eventStore.getEvents(harness.sessionId);
      const spawned = events.filter((event) => event.type === SessionEventType.SubagentSpawned);
      const stopped = events.filter((event) => event.type === SessionEventType.SubagentStopped);
      expect(spawned).toHaveLength(1);
      expect(stopped).toHaveLength(1);
      // 序号来自同一个 event store：桌面与冷恢复都先看到 Spawned，再看到 Stopped。
      expect(stopped[0]!.sequenceNumber).toBeGreaterThan(spawned[0]!.sequenceNumber);
      expect(stopped[0]!.payload).toMatchObject({
        agentId: (spawned[0]!.payload as { agentId: string }).agentId,
        status: "failed",
      });
      // child 在启动阶段被停止后不再运行：没有发出任何模型请求。
      expect(harness.childModelCalls()).toBe(0);
      await harness.runtime.close();
    });
  }
});

// 后台启动与 SendMessage 恢复用与前台启动同一份启动准备逻辑（07-subagent.md 执行流程第 11 步，2026-11-19）。
// 修复前这两个入口写 Spawned 前不读 registry，失败时不看 registry 就移除记录或放回旧快照。
const STOPPED_BEFORE_TAKEN = (agentId: string): string =>
  `${agentId} was stopped before it could take the message. The message was not delivered.`;
const STOP_EVENTS = [
  `${SessionEventType.BackgroundTaskCompleted}:cancelled`,
  `${SessionEventType.SubagentStopped}:stopped`,
];

describe("background start stopped during startup", () => {
  it("a stop before the child is ready writes no SubagentSpawned and ends the launch as stopped", async () => {
    const childStarted = createDeferred<void>();
    const childPersisted = createDeferred<void>();
    const readyResult = createDeferred<unknown>();
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        childStarted.resolve();
        await childPersisted.promise;
        try {
          await request.onSessionReady?.();
        } catch (error) {
          readyResult.resolve(error);
          throw error;
        }
        return { events: [], response: "unreachable", traceId: "trace_child" };
      },
    });

    const outcome = settle(harness.port.start(harness.request()));
    await childStarted.promise;
    await harness.port.stopTask?.(harness.agentId);
    childPersisted.resolve();

    expect(await readyResult.promise).toBeInstanceOf(Error);
    expect(await outcome).toMatchObject({
      type: CoreErrorType.ToolCancelled,
      message: "Subagent was stopped by user",
    });
    await harness.port.close?.();
    expect(harness.calls).toEqual(STOP_EVENTS);
    expect(harness.registry.get(harness.agentId)).toMatchObject({ status: "killed" });
  });

  it("a stop while the launch metadata is written never starts the child and keeps the stop", async () => {
    let childCalls = 0;
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        childCalls += 1;
        await request.onSessionReady?.();
        return { events: [], response: "unreachable", traceId: "trace_child" };
      },
    });

    const outcome = settle(harness.port.start(harness.request()));
    // start 同步登记任务后，第一次等待在写启动元数据处：这里同步停止，正落在写元数据期间。
    const stopping = harness.port.stopTask?.(harness.agentId);

    expect(await outcome).toMatchObject({ type: CoreErrorType.ToolCancelled });
    await stopping;
    await harness.port.close?.();
    expect(childCalls).toBe(0);
    expect(harness.calls).toEqual(STOP_EVENTS);
    expect(harness.registry.get(harness.agentId)).toMatchObject({ status: "killed" });
  });

  it("a stop while SubagentSpawned is written ends the launch as stopped after Spawned", async () => {
    const spawnedWriteStarted = createDeferred<void>();
    const spawnedWriteMayFinish = createDeferred<void>();
    const harness = await createBackgroundHarness({
      emitParentEvent: async (event) => {
        if (event.type === SessionEventType.SubagentSpawned) {
          spawnedWriteStarted.resolve();
          await spawnedWriteMayFinish.promise;
        }
      },
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        return { events: [], response: "unreachable", traceId: "trace_child" };
      },
    });

    const outcome = settle(harness.port.start(harness.request()));
    await spawnedWriteStarted.promise;
    const stopping = harness.port.stopTask?.(harness.agentId);
    spawnedWriteMayFinish.resolve();

    expect(await outcome).toMatchObject({ type: CoreErrorType.ToolCancelled });
    await stopping;
    await harness.port.close?.();
    expect(harness.calls).toEqual([`${SessionEventType.SubagentSpawned}:running`, ...STOP_EVENTS]);
  });
});

// 启动 child 前的判断（07-subagent.md 执行流程第 11 步）：记录已换成另一次执行时不启动。SendMessage 在上一次执行的
// 工作全部结束前不恢复，生产上走不到；这里直接改 registry 验证这道检查。
describe("subagent startup when the record belongs to another execution", () => {
  it("does not start the background child", async () => {
    let childCalls = 0;
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        childCalls += 1;
        await request.onSessionReady?.();
        return { events: [], response: "unreachable", traceId: "trace_child" };
      },
    });

    const outcome = settle(harness.port.start(harness.request()));
    // start 同步登记任务后在写启动元数据处等待：记录在这时换成另一次执行。
    harness.registry.update(harness.agentId, (task) => ({
      ...task,
      executionId: "another-execution",
    }));

    expect(await outcome).toBeInstanceOf(Error);
    expect(childCalls).toBe(0);
    expect(harness.calls).toEqual([]);
    expect(harness.registry.get(harness.agentId)).toMatchObject({
      executionId: "another-execution",
      status: "running",
    });
    await harness.port.close?.();
  });
});

describe("SendMessage resume stopped during startup", () => {
  it("a stop before the child is ready writes no SubagentSpawned and returns a failure", async () => {
    const childStarted = createDeferred<void>();
    const childPersisted = createDeferred<void>();
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        if (request.resumeFromStore) {
          childStarted.resolve();
          await childPersisted.promise;
        }
        await request.onSessionReady?.();
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    const firstExecutionId = await harness.finishFirstRun();

    const sending = harness.port.sendMessage!(harness.sendRequest());
    await childStarted.promise;
    await harness.port.stopTask?.(harness.agentId);
    childPersisted.resolve();

    expect(await sending).toMatchObject({
      status: "failed",
      message: STOPPED_BEFORE_TAKEN(harness.agentId),
    });
    await harness.port.close?.();
    expect(harness.callsAfterFirstRun()).toEqual(STOP_EVENTS);
    expect(harness.notifications.at(-1)).toBe("killed");
    // 停止入口提交的是恢复的这次执行：保留 killed，不放回恢复前的 completed 快照。
    const task = harness.registry.get(harness.agentId);
    expect(task).toMatchObject({ status: "killed" });
    expect(task?.executionId).not.toBe(firstExecutionId);
  });

  it("a stop while the resume metadata is written never starts the child and keeps the stop", async () => {
    let resumedChildCalls = 0;
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        if (request.resumeFromStore) resumedChildCalls += 1;
        await request.onSessionReady?.();
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    const firstExecutionId = await harness.finishFirstRun();

    const sending = harness.port.sendMessage!(harness.sendRequest());
    // registry 里有目标时，恢复同步登记新的执行，第一次等待在写元数据处：这里同步停止，正落在写元数据期间。
    const stopping = harness.port.stopTask?.(harness.agentId);

    expect(await sending).toMatchObject({
      status: "failed",
      message: STOPPED_BEFORE_TAKEN(harness.agentId),
    });
    await stopping;
    await harness.port.close?.();
    expect(resumedChildCalls).toBe(0);
    expect(harness.callsAfterFirstRun()).toEqual(STOP_EVENTS);
    const task = harness.registry.get(harness.agentId);
    expect(task).toMatchObject({ status: "killed" });
    expect(task?.executionId).not.toBe(firstExecutionId);
  });

  it("a stop while SubagentSpawned is written returns a failure after Spawned", async () => {
    const spawnedWriteStarted = createDeferred<void>();
    const spawnedWriteMayFinish = createDeferred<void>();
    const harness = await createBackgroundHarness({
      emitParentEvent: async (event) => {
        if (
          event.type === SessionEventType.SubagentSpawned &&
          (event.payload as { resumed?: boolean }).resumed === true
        ) {
          spawnedWriteStarted.resolve();
          await spawnedWriteMayFinish.promise;
        }
      },
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    await harness.finishFirstRun();

    const sending = harness.port.sendMessage!(harness.sendRequest());
    await spawnedWriteStarted.promise;
    const stopping = harness.port.stopTask?.(harness.agentId);
    spawnedWriteMayFinish.resolve();

    expect(await sending).toMatchObject({
      status: "failed",
      message: STOPPED_BEFORE_TAKEN(harness.agentId),
    });
    await stopping;
    await harness.port.close?.();
    expect(harness.callsAfterFirstRun()).toEqual([
      `${SessionEventType.SubagentSpawned}:running`,
      ...STOP_EVENTS,
    ]);
  });

  // 修复回归（2026-11-20，07-subagent.md「SendMessage 当前范围」）：恢复 E2 在写元数据期间被停止，停止入口还在
  // 写产物时另一次 SendMessage 原来就能登记 E3：E2 的终态事件不写，killed 通知标到 E3 上（E3 的完成通知被丢掉），
  // 停止的 metadata.json 写在 E3 之后，第一次 SendMessage 以内部错误结束。停止收尾完成前拒绝恢复。
  it("refuses another resume until a stop during resume setup has finished", async () => {
    const resumedExecutionIds: Array<string | undefined> = [];
    const e3MayFinish = createDeferred<void>();
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        if (request.resumeFromStore) resumedExecutionIds.push(request.executionId);
        await request.onSessionReady?.();
        if (request.resumeFromStore) await e3MayFinish.promise;
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    await harness.finishFirstRun();

    // 三步在同一段同步代码里发起：E2 登记后在写元数据处等待；停止提交 killed；第二次 SendMessage 读到停止还在收尾。
    const first = harness.port.sendMessage!(harness.sendRequest());
    const stopping = harness.port.stopTask?.(harness.agentId);
    const second = harness.port.sendMessage!(harness.sendRequest());

    expect(await second).toMatchObject({
      status: "failed",
      message: expect.stringContaining("its previous run is still stopping"),
    });
    expect(await first).toMatchObject({
      status: "failed",
      message: STOPPED_BEFORE_TAKEN(harness.agentId),
    });
    expect(await stopping).toMatchObject({ status: "killed" });
    expect(harness.callsAfterFirstRun()).toEqual(STOP_EVENTS);
    expect(harness.notifications).toEqual(["killed"]);
    expect((await harness.readMetadata())?.status).toBe("stopped");

    // 停完以后照常恢复：E3 的 metadata.json 写在停止之后，完成通知照常送达。
    expect(await harness.port.sendMessage!(harness.sendRequest())).toMatchObject({
      status: "success",
      delivery: "resumed_background",
    });
    const e3 = harness.registry.get(harness.agentId)?.executionId;
    expect((await harness.readMetadata())?.status).toBe("running");
    e3MayFinish.resolve();
    await harness.port.waitForTask?.(harness.agentId);
    await harness.port.close?.();
    expect(resumedExecutionIds).toEqual([e3]);
    expect(harness.notifications).toEqual(["killed", "completed"]);
    expect(harness.registry.get(harness.agentId)).toMatchObject({
      executionId: e3,
      status: "completed",
    });
  });

  // 回归（2026-11-21，07-subagent.md「SendMessage 当前范围」）：只记停止收尾时，写停止产物失败会让停止收尾比
  // 恢复准备先结束，另一次 SendMessage 在旧的准备结束前就登记新的执行。恢复的准备也记在 agentId 名下后，旧的准备
  // 有结果之前一律拒绝。
  it("refuses another resume while a stopped resume setup is still finishing after the stop artifact write failed", async () => {
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    await harness.finishFirstRun();
    // 按目录名和文件名匹配，不依赖路径分隔符（07-subagent.md：<父级>/<agentId>/metadata.json）。
    const isAgentFile = (path: string, name: string) =>
      basename(dirname(path)) === harness.agentId && basename(path) === name;
    const setupWriteStarted = createDeferred<void>();
    const setupWriteMayFinish = createDeferred<void>();
    // 卡住恢复准备写的 metadata.json(running)。
    fileWrites.hold = {
      match: (path) => isAgentFile(path, "metadata.json"),
      release: setupWriteMayFinish.promise,
      started: () => setupWriteStarted.resolve(),
    };
    try {
      const first = harness.port.sendMessage!(harness.sendRequest());
      await setupWriteStarted.promise;
      const e2 = harness.registry.get(harness.agentId)?.executionId;
      // 停止入口写 output.txt 失败：停止收尾跳过 metadata.json，不再排在恢复准备之后，先结束并报告写入错误。
      fileWrites.fail = (path) => isAgentFile(path, "output.txt");
      await expect(harness.port.stopTask!(harness.agentId)).rejects.toThrow("EISDIR");
      fileWrites.fail = undefined;

      const second = harness.port.sendMessage!(harness.sendRequest());
      // 同一段同步代码里读 registry：没有登记新的执行。
      expect(harness.registry.get(harness.agentId)).toMatchObject({
        executionId: e2,
        status: "killed",
      });
      setupWriteMayFinish.resolve();
      expect(await second).toMatchObject({
        status: "failed",
        message: expect.stringContaining("its previous run is still stopping"),
      });
      expect(await first).toMatchObject({
        status: "failed",
        message: STOPPED_BEFORE_TAKEN(harness.agentId),
      });
      expect(harness.callsAfterFirstRun()).toEqual(STOP_EVENTS);

      // 旧的准备结束后照常恢复，完成通知照常送达。
      expect(await harness.port.sendMessage!(harness.sendRequest())).toMatchObject({
        status: "success",
        delivery: "resumed_background",
      });
      await harness.port.waitForTask?.(harness.agentId);
      expect(harness.notifications).toEqual(["killed", "completed"]);
    } finally {
      fileWrites.hold = undefined;
      fileWrites.fail = undefined;
      setupWriteMayFinish.resolve();
      await harness.port.close?.();
    }
  });

  // 07-subagent.md「SendMessage 当前范围」：完成收尾期间（终态已提交、通知已入队，本例卡在写终态事件）同样拒绝，
  // 文案相同（2026-11-21）。原来 child 已结束、又不在停止收尾，SendMessage 会在上一次执行的终态事件写完前登记新的
  // 执行。
  it("refuses to resume while the previous background run is still writing its completion events", async () => {
    const completedWriteStarted = createDeferred<void>();
    const completedWriteMayFinish = createDeferred<void>();
    let gateCompletedWrite = true;
    const harness = await createBackgroundHarness({
      emitParentEvent: async (event) => {
        if (
          gateCompletedWrite &&
          event.type === SessionEventType.BackgroundTaskCompleted &&
          (event.payload as { status?: string }).status === "completed"
        ) {
          gateCompletedWrite = false;
          completedWriteStarted.resolve();
          await completedWriteMayFinish.promise;
        }
      },
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    await harness.port.start(harness.request());
    await completedWriteStarted.promise;
    expect(harness.registry.get(harness.agentId)).toMatchObject({ status: "completed" });

    const during = await harness.port.sendMessage!(harness.sendRequest());
    completedWriteMayFinish.resolve();
    await harness.port.waitForTask?.(harness.agentId);

    expect(during).toMatchObject({
      status: "failed",
      message: expect.stringContaining("its previous run is still stopping"),
    });
    expect(harness.notifications).toEqual(["completed"]);
    await harness.port.close?.();
  });

  // 07-subagent.md「SendMessage 当前范围」：前台转后台后的收尾也记在 agentId 名下，完成事件写完前同样拒绝。
  it("refuses to resume while a foreground run moved to background is still writing its completion events", async () => {
    const childMayFinish = createDeferred<void>();
    const completedWriteStarted = createDeferred<void>();
    const completedWriteMayFinish = createDeferred<void>();
    let gateCompletedWrite = true;
    const harness = await createBackgroundHarness({
      emitParentEvent: async (event) => {
        if (
          gateCompletedWrite &&
          event.type === SessionEventType.BackgroundTaskCompleted &&
          (event.payload as { status?: string }).status === "completed"
        ) {
          gateCompletedWrite = false;
          completedWriteStarted.resolve();
          await completedWriteMayFinish.promise;
        }
      },
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        if (!request.resumeFromStore) await childMayFinish.promise;
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    const running = harness.port.run(harness.request());
    await waitForCondition(() =>
      harness.calls.some((call) => call.startsWith(`${SessionEventType.SubagentSpawned}:`)),
    );
    await harness.port.backgroundTask?.(harness.agentId);
    expect(await running).toMatchObject({ status: "async_launched" });
    childMayFinish.resolve();
    await completedWriteStarted.promise;
    expect(harness.registry.get(harness.agentId)).toMatchObject({ status: "completed" });

    const during = await harness.port.sendMessage!(harness.sendRequest());
    completedWriteMayFinish.resolve();

    expect(during).toMatchObject({
      status: "failed",
      message: expect.stringContaining("its previous run is still stopping"),
    });
    expect(harness.notifications).toEqual(["completed"]);
    await harness.port.close?.();
  });

  // 07-subagent.md「SendMessage 当前范围」：恢复的后台运行与收尾也记在 agentId 名下，完成事件写完前同样拒绝。
  it("refuses to resume while a resumed run is still writing its completion events", async () => {
    const completedWriteStarted = createDeferred<void>();
    const completedWriteMayFinish = createDeferred<void>();
    let gateCompletedWrite = true;
    const harness = await createBackgroundHarness({
      emitParentEvent: async (event) => {
        if (
          gateCompletedWrite &&
          event.type === SessionEventType.BackgroundTaskCompleted &&
          (event.payload as { status?: string }).status === "completed"
        ) {
          gateCompletedWrite = false;
          completedWriteStarted.resolve();
          await completedWriteMayFinish.promise;
        }
      },
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    await harness.finishFirstRun();
    expect(await harness.port.sendMessage!(harness.sendRequest())).toMatchObject({
      status: "success",
      delivery: "resumed_background",
    });
    await completedWriteStarted.promise;
    expect(harness.registry.get(harness.agentId)).toMatchObject({ status: "completed" });

    const during = await harness.port.sendMessage!(harness.sendRequest());
    completedWriteMayFinish.resolve();

    expect(during).toMatchObject({
      status: "failed",
      message: expect.stringContaining("its previous run is still stopping"),
    });
    expect(harness.notifications).toEqual(["completed"]);
    await harness.port.close?.();
  });

  // 07-subagent.md「SendMessage 当前范围」：停止入口的收尾也记在 agentId 名下。child 和后台运行都已结束、停止入口
  // 还在写终态事件时，同样拒绝。
  it("refuses to resume while the stop entry is still writing its terminal events", async () => {
    let firstChildEnded = false;
    const stopEventStarted = createDeferred<void>();
    const stopEventMayFinish = createDeferred<void>();
    let gateStopEvent = true;
    const harness = await createBackgroundHarness({
      emitParentEvent: async (event) => {
        if (
          gateStopEvent &&
          event.type === SessionEventType.BackgroundTaskCompleted &&
          (event.payload as { status?: string }).status === "cancelled"
        ) {
          gateStopEvent = false;
          stopEventStarted.resolve();
          await stopEventMayFinish.promise;
        }
      },
      runExploreAgent: async (request, options) => {
        await request.onSessionReady?.();
        if (!request.resumeFromStore) {
          // 第一次运行一直跑到被停止；中止后马上结束。停止入口同步取消 child，可能早于这里挂上监听。
          await new Promise((_, reject) => {
            const end = () => {
              firstChildEnded = true;
              reject(options?.signal?.reason);
            };
            if (options?.signal?.aborted) return end();
            options?.signal?.addEventListener("abort", end, { once: true });
          });
        }
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    await harness.port.start(harness.request());
    const stopping = harness.port.stopTask!(harness.agentId);
    await stopEventStarted.promise;
    // 让 child 的中止和后台运行的收尾先走完：只剩停止入口的收尾还在写事件。
    await new Promise((resolve) => setImmediate(resolve));
    expect(firstChildEnded).toBe(true);

    const during = await harness.port.sendMessage!(harness.sendRequest());
    stopEventMayFinish.resolve();
    await stopping;

    expect(during).toMatchObject({
      status: "failed",
      message: expect.stringContaining("its previous run is still stopping"),
    });
    expect(await harness.port.sendMessage!(harness.sendRequest())).toMatchObject({
      status: "success",
      delivery: "resumed_background",
    });
    await harness.port.waitForTask?.(harness.agentId);
    expect(harness.notifications).toEqual(["killed", "completed"]);
    await harness.port.close?.();
  });

  // 修复回归（2026-11-20，07-subagent.md「SendMessage 当前范围」）：恢复准备期间后台任务表还是上一次运行的
  // completed，registry 里已是恢复的这次执行。停止目标原来两边有一边是终态就当作已结束：TaskStop 返回 not running，
  // 恢复的执行照常运行。
  it("TaskStop during resume setup stops the resumed run while the background task table still shows the previous result", async () => {
    const childStarted = createDeferred<void>();
    const childMayLoad = createDeferred<void>();
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        if (request.resumeFromStore) {
          childStarted.resolve();
          await childMayLoad.promise;
        }
        await request.onSessionReady?.();
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    await harness.finishFirstRun();
    // 上一次后台运行在后台任务表里留下的一项。harness 的父会话事件不进这个 event store，表一直是 completed。
    const eventStore = createTestSessionEventStore();
    const previousRun = {
      taskId: harness.agentId,
      taskKind: "subagent",
      toolCallId: "call_previous_run",
      toolName: "Agent",
    } as const;
    await eventStore.append(
      createSessionEvent(SessionEventType.BackgroundTaskStarted, harness.sessionId, {
        ...previousRun,
        cancellable: true,
        status: "running",
      }),
    );
    await eventStore.append(
      createSessionEvent(SessionEventType.BackgroundTaskCompleted, harness.sessionId, {
        ...previousRun,
        cancellable: false,
        status: "completed",
      }),
    );
    const runtime = createTestAgentRuntime(
      harness.sessionId,
      { mode: "build" },
      { eventStore, runtimeTaskRegistry: harness.registry, subagentPort: harness.port },
    );

    const sending = harness.port.sendMessage!(harness.sendRequest());
    await childStarted.promise;
    // TaskStop 走的同一个停止入口。
    const stopped = await runtime.stopBackgroundTask(harness.agentId, {
      initiator: "model",
      strict: true,
    });
    childMayLoad.resolve();

    expect(stopped).toMatchObject({ ok: true, status: "killed", taskId: harness.agentId });
    expect(await sending).toMatchObject({
      status: "failed",
      message: STOPPED_BEFORE_TAKEN(harness.agentId),
    });
    await harness.port.close?.();
    expect(harness.callsAfterFirstRun()).toEqual(STOP_EVENTS);
    expect(harness.notifications.at(-1)).toBe("killed");
    expect(harness.registry.get(harness.agentId)).toMatchObject({ status: "killed" });
    await runtime.close();
  });

  // 07-subagent.md 执行流程第 11 步：准备失败时记录已换成另一次执行，同样按被停止处理、不碰新的执行。SendMessage
  // 在上一次执行的工作全部结束前不恢复，生产上走不到；这里在写恢复元数据期间直接改 registry 验证这道检查。
  it("a resume whose record became another execution during setup returns the stopped failure", async () => {
    let resumedChildCalls = 0;
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        if (request.resumeFromStore) resumedChildCalls += 1;
        await request.onSessionReady?.();
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    await harness.finishFirstRun();

    const sending = harness.port.sendMessage!(harness.sendRequest());
    // 恢复同步登记新的执行后在写元数据处等待：记录在这时换成另一次执行。
    harness.registry.update(harness.agentId, (task) => ({
      ...task,
      executionId: "another-execution",
    }));

    expect(await sending).toMatchObject({
      status: "failed",
      message: STOPPED_BEFORE_TAKEN(harness.agentId),
    });
    // 这次执行不启动 child、不写事件、不碰新的执行。
    expect(resumedChildCalls).toBe(0);
    expect(harness.callsAfterFirstRun()).toEqual([]);
    expect(harness.registry.get(harness.agentId)).toMatchObject({
      executionId: "another-execution",
      status: "running",
    });
    await harness.port.close?.();
  });

  it("a startup failure that is not a stop puts the previous result back", async () => {
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request) => {
        if (request.resumeFromStore) throw new Error("child session store unavailable");
        await request.onSessionReady?.();
        return { events: [], response: "Done.", traceId: "trace_child" };
      },
    });
    const firstExecutionId = await harness.finishFirstRun();

    await expect(harness.port.sendMessage!(harness.sendRequest())).rejects.toThrow(
      "child session store unavailable",
    );
    await harness.port.close?.();
    expect(harness.callsAfterFirstRun()).toEqual([]);
    expect(harness.registry.get(harness.agentId)).toMatchObject({
      executionId: firstExecutionId,
      status: "completed",
    });
  });
});

// 07-subagent.md 后台流程第 7 步（2026-11-21）：收尾先认领终态，在同一段同步代码里把通知放进父队列，然后写结果
// 文件和终态事件。先认领的一方赢，没认领到的一方什么都不写；停止入口（后台任务）用同一个规则。
describe("subagent finalize commits the terminal state first", () => {
  const agentFileOf = (agentId: string, name: string) => (path: string) =>
    basename(dirname(path)) === agentId && basename(path) === name;
  // 停止入口在提交 killed 的同一段同步代码里取消 child：child 可能还没挂上监听就已被取消，先看 aborted。
  const waitForAbort = (signal: AbortSignal | undefined): Promise<never> =>
    new Promise((_, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });

  it.each(["completed", "failed", "killed"] as const)(
    "queues the %s notification in the same step that commits the terminal state",
    async (status) => {
      const harness = await createBackgroundHarness({
        runExploreAgent: async (request, options) => {
          await request.onSessionReady?.();
          if (status === "failed") throw new Error("provider overloaded");
          if (status === "killed") await waitForAbort(options?.signal);
          return { events: [], response: "Done.", traceId: "trace_child" };
        },
      });
      // registry 的订阅在更新里同步调用；下一个微任务里，提交终态的那段同步代码已经走完。
      let notificationsAtTerminal: string[] | undefined;
      let seen = false;
      const unsubscribe = harness.registry.subscribe(() => {
        if (seen || harness.registry.get(harness.agentId)?.status !== status) return;
        seen = true;
        queueMicrotask(() => (notificationsAtTerminal = [...harness.notifications]));
      });
      try {
        await harness.port.start(harness.request());
        if (status === "killed") await harness.port.stopTask!(harness.agentId);
        const stoppedStatus = status === "killed" ? "stopped" : status;
        await waitForCondition(() =>
          harness.calls.includes(`${SessionEventType.SubagentStopped}:${stoppedStatus}`),
        );
      } finally {
        unsubscribe();
        await harness.port.close?.();
      }
      expect(notificationsAtTerminal).toEqual([status]);
      expect(harness.notifications).toEqual([status]);
    },
  );

  it.each(["completed", "failed"] as const)(
    "a stop while the %s finalize writes its files finds the run ended and writes nothing",
    async (status) => {
      const harness = await createBackgroundHarness({
        runExploreAgent: async (request) => {
          await request.onSessionReady?.();
          if (status === "failed") throw new Error("provider overloaded");
          return { events: [], response: "Done.", traceId: "trace_child" };
        },
      });
      const writeStarted = createDeferred<void>();
      const writeMayFinish = createDeferred<void>();
      fileWrites.hold = {
        match: agentFileOf(harness.agentId, "output.txt"),
        release: writeMayFinish.promise,
        started: () => writeStarted.resolve(),
      };
      try {
        await harness.port.start(harness.request());
        await writeStarted.promise;
        // 收尾已认领终态：停止入口按已结束处理（TaskStop 得到 not running）。
        expect(await harness.port.stopTask!(harness.agentId)).toBeUndefined();
        writeMayFinish.resolve();
        await waitForCondition(() =>
          harness.calls.includes(`${SessionEventType.SubagentStopped}:${status}`),
        );
      } finally {
        fileWrites.hold = undefined;
        writeMayFinish.resolve();
        await harness.port.close?.();
      }
      expect(harness.notifications).toEqual([status]);
      expect(harness.registry.get(harness.agentId)).toMatchObject({ status });
      expect(harness.calls.filter((call) => call.includes(":stopped"))).toEqual([]);
      expect(await harness.readMetadata()).toMatchObject({ status });
    },
  );

  it("the stop entry has queued its notification before it writes the stop files", async () => {
    const harness = await createBackgroundHarness({
      runExploreAgent: async (request, options) => {
        await request.onSessionReady?.();
        return waitForAbort(options?.signal);
      },
    });
    const writeStarted = createDeferred<void>();
    const writeMayFinish = createDeferred<void>();
    fileWrites.hold = {
      match: agentFileOf(harness.agentId, "output.txt"),
      release: writeMayFinish.promise,
      started: () => writeStarted.resolve(),
    };
    try {
      await harness.port.start(harness.request());
      const stopping = harness.port.stopTask!(harness.agentId);
      await writeStarted.promise;
      // 写停止产物期间：killed 通知已入队，任务已 notified。按 registry 判断的读取方（后台任务追踪器、
      // TaskOutput）这时读到终态，不会再补一条完成事件。
      expect(harness.notifications).toEqual(["killed"]);
      expect(harness.registry.get(harness.agentId)).toMatchObject({
        notified: true,
        status: "killed",
      });
      writeMayFinish.resolve();
      // 原来这段时间里 TaskOutput(block) 先标 notified，停止入口随后入队落空，以 notification was not enqueued 报错。
      await expect(stopping).resolves.toMatchObject({ status: "killed" });
    } finally {
      fileWrites.hold = undefined;
      writeMayFinish.resolve();
      await harness.port.close?.();
    }
    expect(harness.notifications).toEqual(["killed"]);
    expect(harness.calls.slice(-2)).toEqual(STOP_EVENTS);
  });

  it.each([
    { name: "a background run", movedToBackground: false },
    { name: "a foreground run moved to background", movedToBackground: true },
  ])(
    "$name whose output files cannot be written still ends as completed",
    async ({ movedToBackground }) => {
      const childMayFinish = createDeferred<void>();
      const harness = await createBackgroundHarness({
        runExploreAgent: async (request) => {
          await request.onSessionReady?.();
          await childMayFinish.promise;
          return { events: [], response: "Done.", traceId: "trace_child" };
        },
      });
      fileWrites.fail = agentFileOf(harness.agentId, "output.txt");
      try {
        if (movedToBackground) {
          const running = harness.port.run(harness.request());
          await waitForCondition(() =>
            harness.calls.some((call) => call.startsWith(`${SessionEventType.SubagentSpawned}:`)),
          );
          await harness.port.backgroundTask?.(harness.agentId);
          expect(await running).toMatchObject({ status: "async_launched" });
        } else {
          await harness.port.start(harness.request());
        }
        childMayFinish.resolve();
        await waitForCondition(() =>
          harness.calls.includes(`${SessionEventType.SubagentStopped}:completed`),
        );
        // 写入错误最后照样抛出，留给 owner 关闭时报告（另行处理）。
        await expect(harness.port.close!()).rejects.toThrow("Subagent cleanup failed");
      } finally {
        fileWrites.fail = undefined;
        childMayFinish.resolve();
      }
      // 原来完成收尾的写入错误转进失败收尾：已经完成的运行被报成 failed。
      expect(harness.notifications).toEqual(["completed"]);
      expect(harness.registry.get(harness.agentId)).toMatchObject({ status: "completed" });
      expect(harness.calls.slice(-2)).toEqual([
        `${SessionEventType.BackgroundTaskCompleted}:completed`,
        `${SessionEventType.SubagentStopped}:completed`,
      ]);
      expect(harness.warnings).toContainEqual(
        expect.objectContaining({
          agentId: harness.agentId,
          background: true,
          event: "subagent.artifacts_failed",
          status: "completed",
        }),
      );
      // output.txt 写不成时 metadata.json 停在写入前的状态。
      expect(await harness.readMetadata()).toMatchObject({ status: "running" });
    },
  );
});

interface BackgroundHarnessOptions {
  emitParentEvent?: (event: SessionEvent) => Promise<void>;
  runExploreAgent: Parameters<typeof createExploreSubagentPort>[0]["runExploreAgent"];
}

async function createBackgroundHarness(options: BackgroundHarnessOptions) {
  harnessIndex += 1;
  const agentId = `agent_startup_stop_bg_${harnessIndex}`;
  const sessionId = createSessionId(`startup-stop-bg-${harnessIndex}`);
  const turnId = createTurnId(`startup-stop-bg-${harnessIndex}-turn`);
  const registry = new InMemoryRuntimeTaskRegistry();
  // 发起写入时记下：event store 按发起写入的先后分配序号。
  const calls: string[] = [];
  const notifications: string[] = [];
  // warn 日志的 context，供产物写不成的用例断言。
  const warnings: Record<string, unknown>[] = [];
  let firstRunCalls = 0;
  const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-subagent-startup-stop-"));
  const port = createExploreSubagentPort({
    createAgentId: () => agentId,
    emitParentEvent: async (event) => {
      calls.push(`${event.type}:${String((event.payload as { status?: string }).status)}`);
      await options.emitParentEvent?.(event);
    },
    enqueueParentTaskNotification: (notification) => {
      notifications.push(/<status>([^<]+)<\/status>/.exec(notification.text)?.[1] ?? "");
    },
    logger: {
      debug() {},
      info() {},
      warn(_message: string, context: Record<string, unknown>) {
        warnings.push(context);
      },
      error() {},
    } as unknown as Logger,
    outputRootDir,
    runtimeTaskRegistry: registry,
    runExploreAgent: options.runExploreAgent,
  });
  const base = {
    sessionId,
    trace: { traceId: "trace_startup_stop_bg", sessionId, turnId },
    turnId,
    workingDirectory: "/tmp/zcode-subagent-startup-stop",
    workspaceRoot: "/tmp/zcode-subagent-startup-stop",
  };
  const request = () => ({
    ...base,
    agentType: "general-purpose",
    description: "Startup stop test",
    parentToolCallId: `call_startup_stop_bg_${harnessIndex}`,
    prompt: "Run slowly",
  });
  const sendRequest = () => ({
    ...base,
    message: "Again.",
    parentToolCallId: `call_startup_stop_send_${harnessIndex}`,
    to: agentId,
  });
  // 先跑完一次前台运行，SendMessage 再按已结束的 agent 恢复它；返回那次运行的 executionId。
  const finishFirstRun = async (): Promise<string | undefined> => {
    await port.run(request());
    firstRunCalls = calls.length;
    return registry.get(agentId)?.executionId;
  };
  return {
    agentId,
    calls,
    callsAfterFirstRun: () => calls.slice(firstRunCalls),
    finishFirstRun,
    notifications,
    port,
    // runner 的目录布局：<outputRootDir>/<父会话>/<agentId>/metadata.json。
    readMetadata: () =>
      readSubagentRunMetadata({
        agentId,
        outputFile: join(outputRootDir, sessionId, agentId, "output.txt"),
      }),
    registry,
    request,
    sendRequest,
    sessionId,
    warnings,
  };
}

function settle<T>(promise: Promise<T>): Promise<T | unknown> {
  return promise.then(
    (value) => value,
    (error: unknown) => error,
  );
}

interface RunnerHarnessOptions {
  emitParentEvent?: (event: SessionEvent, log: string[]) => Promise<void>;
  enqueueParentTaskNotification?: Parameters<
    typeof createExploreSubagentPort
  >[0]["enqueueParentTaskNotification"];
  registry?: InMemoryRuntimeTaskRegistry;
  runExploreAgent: Parameters<typeof createExploreSubagentPort>[0]["runExploreAgent"];
}

let harnessIndex = 0;

function createRunnerHarness(options: RunnerHarnessOptions) {
  harnessIndex += 1;
  const agentId = `agent_startup_stop_${harnessIndex}`;
  const parentToolCallId = `call_startup_stop_${harnessIndex}`;
  const sessionId = createSessionId(`startup-stop-runner-${harnessIndex}`);
  const turnId = createTurnId(`startup-stop-runner-${harnessIndex}-turn`);
  const emitted: SessionEvent[] = [];
  const log: string[] = [];
  const port = createExploreSubagentPort({
    createAgentId: () => agentId,
    emitParentEvent: async (event) => {
      await options.emitParentEvent?.(event, log);
      emitted.push(event);
    },
    ...(options.enqueueParentTaskNotification
      ? { enqueueParentTaskNotification: options.enqueueParentTaskNotification }
      : {}),
    ...(options.registry ? { runtimeTaskRegistry: options.registry } : {}),
    runExploreAgent: options.runExploreAgent,
  });
  const request = () => ({
    agentType: "general-purpose",
    description: "Startup stop test",
    parentToolCallId,
    prompt: "Run slowly",
    sessionId,
    trace: {
      traceId: "trace_startup_stop_parent",
      spanId: "span_startup_stop_parent",
      sessionId,
      turnId,
    },
    turnId,
    workingDirectory: "/tmp/zcode-subagent-startup-stop",
    workspaceRoot: "/tmp/zcode-subagent-startup-stop",
  });
  return { agentId, emitted, log, parentToolCallId, port, request };
}

function createRuntimeHarness() {
  harnessIndex += 1;
  const sessionId: SessionId = createSessionId(`startup-stop-runtime-${harnessIndex}`);
  const spawnedWriteStarted = createDeferred<void>();
  const spawnedWriteMayFinish = createDeferred<void>();
  const eventStore = createTestSessionEventStore();
  let gated = false;
  // 只卡住父会话的 SubagentSpawned 写入，其余事件照常落库。
  const gatedEventStore = new Proxy(eventStore, {
    get(target, property, receiver) {
      if (property === "append") {
        return async (event: SessionEvent) => {
          if (!gated && event.type === SessionEventType.SubagentSpawned) {
            gated = true;
            spawnedWriteStarted.resolve();
            await spawnedWriteMayFinish.promise;
          }
          return target.append(event);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as SessionEventStorePort;
  let parentModelCalls = 0;
  let childModelCalls = 0;
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      mode: "yolo",
      modelSelection: {
        providerId: createModelProviderId("provider-test"),
        modelId: createModelId("parent-model"),
      },
      titleGeneration: { enabled: false },
      workingDirectory: "/workspace/project",
      // 这些用例按前台 Agent 写成，关闭「Agent 总在后台」开关（07-subagent.md「ZCode 当前实现」）。
      subagents: { alwaysBackground: false },
    },
    {
      eventStore: gatedEventStore,
      modelFactory: createTestModelFactory({
        async generateText(request: any) {
          const toolNames = (request.tools ?? []).map((tool: any) => tool.name);
          if (!toolNames.includes("Agent")) {
            childModelCalls += 1;
            return modelText("child result");
          }
          parentModelCalls += 1;
          if (parentModelCalls > 1) return modelText(`parent reply ${parentModelCalls}`);
          return {
            finishReason: "tool-calls",
            providerMetadata: undefined,
            text: "",
            toolCalls: [
              {
                id: "call_startup_stop_agent",
                name: "Agent",
                input: {
                  description: "Startup stop child",
                  prompt: "CHILD: do the work.",
                  subagent_type: "general-purpose",
                },
              },
            ],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      } as never),
    },
  );
  return {
    childModelCalls: () => childModelCalls,
    eventStore,
    runtime,
    sessionId,
    spawnedWriteMayFinish,
    spawnedWriteStarted,
  };
}

function modelText(text: string) {
  return {
    finishReason: "stop",
    providerMetadata: undefined,
    text,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 2000) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition");
}

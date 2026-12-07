import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, onTestFailed } from "vitest";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  createMessageId,
  createPartId,
  createSessionId,
  type MessageId,
  type SessionId,
  type ModelRequest,
  type ModelResult,
} from "@zcode/contracts";
import type { CliTrustedContext } from "@zcode/session-control/contracts";
import { createRegistryBackedTestApp } from "../helpers/registry-backed-test-app.js";
import { createCliSessionControlRuntime } from "../../src/cli-session-control/module.js";
import type {
  CliRootAppRequest,
  CliSessionControlRuntimeOptions,
} from "../../src/cli-session-control/contract.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const answer: ModelResult = {
  text: "done",
  finishReason: "stop",
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(
  generateText: (request: ModelRequest) => Promise<ModelResult>,
  limits?: CliSessionControlRuntimeOptions["limits"],
  provenance: "new-independent-root" | "unverified-history" = "unverified-history",
) {
  const cwd = await mkdtemp(join(tmpdir(), "zcode-cli-control-"));
  const store = await createSqliteSessionStore({ dbPath: join(cwd, "sessions.sqlite") });
  cleanup.push(async () => {
    store.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const events: Array<{ type: string; sessionId: string; turnId?: string; payload: unknown }> = [];
  onTestFailed(() => {
    process.stderr.write(JSON.stringify(events, null, 2) + "\n");
  });
  const createRootApp = vi.fn(async (input: CliRootAppRequest) => {
    const app = await createRegistryBackedTestApp({
      env: { ZCODE_STORAGE_DIR: cwd },
      skipUserConfig: true,
      sessionId: input.sessionId,
      sessionStore: store,
      traceContext: input.traceContext,
      resume: input.resume,
      modelExecutor: { generateText },
      eventSink: {
        onSessionEvent(event) {
          if (
            [
              "turn_started",
              "turn_complete",
              "turn_error",
              "turn_steer_queued",
              "turn_steer_drained",
              "turn_steer_discarded",
              "session_input_promoted",
            ].includes(event.type)
          )
            events.push({
              type: event.type,
              sessionId: event.sessionId,
              turnId: event.turnId,
              payload: event.payload,
            });
        },
      },
      configuredDefaultModelSelection: { providerId: "zai", modelId: "glm-4.6" },
      runtimeConfig: {
        workingDirectory: input.cwd,
        taskType: input.resume ? "fork" : "interactive",
      },
    });
    if (input.model) await app.setModel(input.model);
    return app;
  });
  const workspace = { kind: "cli" as const, workspacePath: cwd };
  const manager = createCliSessionControlRuntime({
    workspace,
    sessionStore: store,
    createRootApp,
    limits,
  });
  cleanup.push(() => manager.close());
  const caller = await createRootApp({
    sessionId: createSessionId(),
    cwd,
    resume: false,
  });
  // 当前调用者可为 yolo；新根必须使用自己的配置，不能继承此模式。
  await caller.setMode("yolo");
  manager.attachRoot(caller, provenance);
  cleanup.push(async () => {
    await manager.close();
    await caller.close?.();
  });
  const ctx: CliTrustedContext = {
    callerId: "test-caller",
    rootSession: { ...workspace, sessionId: caller.sessionId },
    allowedScopes: [workspace],
    traceId: caller.traceId,
  };
  return { manager, ctx, cwd, store, createRootApp, caller, events };
}

describe("CLI session control runtime", () => {
  it("creates an independent root, admits once and waits for the matching real execution", async () => {
    const entered = deferred<void>();
    const finish = deferred<ModelResult>();
    const f = await fixture(async () => {
      entered.resolve();
      return await finish.promise;
    });
    const input = { cwd: f.cwd, prompt: "first request", requestId: "create-one" };
    const created = await f.manager.control.createSession(f.ctx, input);
    expect(created).toMatchObject({
      creation: "created",
      firstInput: "accepted",
      delivery: "start_now",
    });
    await entered.promise;
    expect(await f.manager.control.createSession(f.ctx, input)).toEqual(created);
    expect(f.createRootApp).toHaveBeenCalledTimes(2);
    const session = await f.store.getSession(created.session!.sessionId as SessionId);
    expect(session).toMatchObject({ taskType: "interactive", directory: f.cwd });
    expect(session?.parentID).toBeUndefined();
    expect(f.createRootApp.mock.calls[1]![0]).not.toHaveProperty("mode");
    expect(
      await f.manager.control.waitSessions(f.ctx, {
        operations: [created.operation!],
        mode: "all",
        timeoutMs: 0,
      }),
    ).toMatchObject({ status: "timed_out", operations: [{ status: "running" }] });
    const waited = f.manager.control.waitSessions(f.ctx, {
      operations: [created.operation!],
      mode: "all",
    });
    finish.resolve(answer);
    expect(await waited).toMatchObject({
      status: "completed",
      operations: [{ status: "completed" }],
    });
    const read = await f.manager.control.readSession(f.ctx, {
      session: created.session!,
      view: "messages",
    });
    expect(read.view).toBe("messages");
    if (read.view === "messages")
      expect(read.messages.some((message) => message.text === "done")).toBe(true);
    await expect(
      f.manager.control.createSession(f.ctx, { ...input, prompt: "changed" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("uses the runtime FIFO and never completes queued input from the previous turn", async () => {
    const starts = [deferred<void>(), deferred<void>()];
    const finishes = [deferred<ModelResult>(), deferred<ModelResult>()];
    let turn = 0;
    const f = await fixture(async () => {
      const index = turn++;
      starts[index]!.resolve();
      return finishes[index]!.promise;
    });
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "one",
      requestId: "one",
    });
    await starts[0]!.promise;
    const sent = await f.manager.control.sendToSession(f.ctx, {
      session: created.session!,
      prompt: "two",
      requestId: "two",
    });
    expect(sent).toMatchObject({ admission: "accepted", delivery: "queued" });
    expect(
      await f.manager.control.sendToSession(f.ctx, {
        session: created.session!,
        prompt: "two",
        requestId: "two",
      }),
    ).toEqual(sent);
    finishes[0]!.resolve(answer);
    await starts[1]!.promise;
    const first = await f.manager.control.waitSessions(f.ctx, {
      operations: [created.operation!],
      mode: "all",
      timeoutMs: 0,
    });
    expect(first.operations[0]?.status).toBe("completed");
    expect(
      await f.manager.control.waitSessions(f.ctx, {
        operations: [sent.operation],
        mode: "all",
        timeoutMs: 0,
      }),
    ).toMatchObject({ status: "timed_out", operations: [{ status: "running" }] });
    finishes[1]!.resolve(answer);
    expect(
      await f.manager.control.waitSessions(f.ctx, { operations: [sent.operation], mode: "all" }),
    ).toMatchObject({ status: "completed", operations: [{ status: "completed" }] });
  });

  it("reads non-owned persisted history by ID but never restores or writes it", async () => {
    const f = await fixture(async () => answer);
    const external = await createRegistryBackedTestApp({
      sessionId: createSessionId(),
      sessionStore: f.store,
      skipUserConfig: true,
      env: { ZCODE_STORAGE_DIR: f.cwd },
      modelExecutor: { generateText: async () => answer },
      configuredDefaultModelSelection: { providerId: "zai", modelId: "glm-4.6" },
      runtimeConfig: { workingDirectory: f.cwd },
    });
    cleanup.push(async () => {
      await external.close?.();
    });
    await external.submitPrompt("external app or CLI owner");
    const ref = { ...f.ctx.rootSession, sessionId: external.sessionId };
    // 没有读范围的调用者只看到本进程托管的根。
    expect(
      (await f.manager.control.listSessions(f.ctx, {})).sessions.map(
        (item) => item.session.sessionId,
      ),
    ).not.toContain(external.sessionId);
    // 独立 CLI 装配声明可读本机会话库：其他进程的历史可列出、按 ID 读取正文，但只宣称可读。
    const reader = { ...f.ctx, readAnyLocalSession: true };
    const listed = (await f.manager.control.listSessions(reader, {})).sessions.find(
      (item) => item.session.sessionId === external.sessionId,
    );
    expect(listed).toMatchObject({ status: "unknown", availableActions: ["readSession"] });
    const read = await f.manager.control.readSession(reader, {
      sessionId: external.sessionId,
      view: "messages",
    });
    expect(read).toMatchObject({ view: "messages", session: { sessionId: external.sessionId } });
    expect(read.view === "messages" && read.messages.map((message) => message.text)).toContain(
      "external app or CLI owner",
    );
    for (const ctx of [f.ctx, reader])
      await expect(
        f.manager.control.sendToSession(ctx, {
          sessionId: external.sessionId,
          prompt: "do not restore",
          requestId: "external",
        }),
      ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      f.manager.control.sendToSession(reader, {
        session: ref,
        prompt: "do not restore",
        requestId: "external-ref",
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    // 读取不恢复 runtime，也不为目标创建 owner。
    expect(f.createRootApp).toHaveBeenCalledTimes(1);
  });

  it("projects the active branch and hides model-only reminders when reading", async () => {
    const f = await fixture(async () => answer);
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "visible question",
      requestId: "active-branch",
    });
    await f.manager.control.waitSessions(f.ctx, {
      operations: [created.operation!],
      mode: "all",
      timeoutMs: 10_000,
    });
    const sessionId = created.session!.sessionId as SessionId;
    const messages = await f.store.messages({ sessionID: sessionId });
    const user = messages.find((message) => message.info.role === "user")!;
    // 同一会话写入一条 model-only 提醒；读取方不能把它当成用户消息返回。
    const reminderId = createMessageId() as MessageId;
    await f.store.saveMessage({
      ...user.info,
      id: reminderId,
      visibility: "model-only",
      time: { created: Date.now() },
    } as never);
    await f.store.savePart({
      id: createPartId(),
      sessionID: sessionId,
      messageID: reminderId,
      type: "text",
      text: "internal reminder",
    } as never);
    const read = await f.manager.control.readSession(
      { ...f.ctx, readAnyLocalSession: true },
      { sessionId, view: "messages" },
    );
    expect(read.view === "messages" && read.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });

  it("guards interrupt by execution and saves the interrupted turn before shutdown closes roots", async () => {
    const started = deferred<void>();
    const f = await fixture(async (request) => {
      started.resolve();
      return await new Promise<ModelResult>((_resolve, reject) => {
        if (request.abortSignal?.aborted) reject(request.abortSignal.reason);
        else
          request.abortSignal?.addEventListener(
            "abort",
            () => reject(request.abortSignal?.reason),
            { once: true },
          );
      });
    });
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "long work",
      requestId: "long",
    });
    await started.promise;
    expect(
      await f.manager.control.interruptSession(f.ctx, {
        session: created.session!,
        expectedExecutionId: "stale",
        requestId: "stale-stop",
      }),
    ).toMatchObject({ status: "rejected" });
    await f.manager.close();
    expect((await f.store.getSession(created.session!.sessionId as SessionId))?.lastOutcome).toBe(
      "interrupted",
    );
    expect(
      (await f.store.messages({ sessionID: created.session!.sessionId as SessionId })).length,
    ).toBeGreaterThan(0);
    await expect(
      f.manager.control.createSession(f.ctx, { cwd: f.cwd, prompt: "late", requestId: "late" }),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
  it("renames and forks a stable completed message into an independent safe-mode root", async () => {
    const f = await fixture(async () => answer);
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "parent",
      requestId: "parent",
    });
    await f.manager.control.waitSessions(f.ctx, { operations: [created.operation!], mode: "all" });
    expect(
      await f.manager.control.renameSession(f.ctx, {
        session: created.session!,
        title: "Renamed",
        requestId: "rename",
      }),
    ).toEqual({ status: "applied" });
    expect((await f.store.getSession(created.session!.sessionId as SessionId))?.title).toBe(
      "Renamed",
    );
    const messages = await f.manager.control.readSession(f.ctx, {
      session: created.session!,
      view: "messages",
    });
    if (messages.view !== "messages") throw new Error("Expected messages");
    const target = messages.messages.findLast((message) => message.role === "assistant")!;
    const request = { session: created.session!, atMessage: target.id, requestId: "fork" };
    const fork = await f.manager.control.forkSession(f.ctx, request);
    expect(fork).toMatchObject({ status: "created" });
    expect(await f.manager.control.forkSession(f.ctx, request)).toEqual(fork);
    const forkApp = await f.createRootApp.mock.results.at(-1)!.value;
    expect(forkApp.getMode()).toBe("build");
    expect((await f.store.getSession(fork.session!.sessionId as SessionId))?.taskType).toBe("fork");
    const sent = await f.manager.control.sendToSession(f.ctx, {
      session: fork.session!,
      prompt: "continue fork",
      requestId: "fork-send",
    });
    expect(sent.admission).toBe("accepted");
    expect(
      await f.manager.control.waitSessions(f.ctx, { operations: [sent.operation], mode: "all" }),
    ).toMatchObject({ status: "completed", operations: [{ status: "completed" }] });
  });

  it("cancels only an observer and interrupts only the observed execution", async () => {
    const entered = deferred<void>();
    const f = await fixture(async (request) => {
      entered.resolve();
      return new Promise<ModelResult>((_resolve, reject) =>
        request.abortSignal?.addEventListener("abort", () => reject(request.abortSignal?.reason), {
          once: true,
        }),
      );
    });
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "blocked",
      requestId: "blocked",
    });
    await entered.promise;
    const cancel = new AbortController();
    const wait = f.manager.control.waitSessions(
      { ...f.ctx, signal: cancel.signal },
      { operations: [created.operation!], mode: "all" },
    );
    cancel.abort();
    expect(await wait).toMatchObject({ status: "cancelled" });
    const read = await f.manager.control.readSession(f.ctx, {
      session: created.session!,
      view: "summary",
    });
    if (read.view !== "summary") throw new Error("Expected summary");
    expect(read.summary.status).toBe("running");
    expect(
      await f.manager.control.interruptSession(f.ctx, {
        session: created.session!,
        expectedExecutionId: read.summary.executionId!,
        requestId: "stop",
      }),
    ).toEqual({ status: "applied" });
    expect(
      await f.manager.control.waitSessions(f.ctx, {
        operations: [created.operation!],
        mode: "all",
      }),
    ).toMatchObject({ status: "completed", operations: [{ status: "interrupted" }] });
  });

  it("refuses writes to the borrowed actor and rejects forged path and revoked scope", async () => {
    const f = await fixture(async () => answer);
    await expect(
      f.manager.control.sendToSession(f.ctx, {
        session: f.ctx.rootSession,
        prompt: "self",
        requestId: "self-send",
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      f.manager.control.createSession(
        { ...f.ctx, allowedScopes: [] },
        { cwd: f.cwd, prompt: "revoked", requestId: "revoked" },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      f.manager.control.readSession(f.ctx, {
        session: { ...f.ctx.rootSession, workspacePath: join(f.cwd, "other") },
        view: "summary",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(f.createRootApp).toHaveBeenCalledTimes(1);
  });

  it("returns the created reference on persistence failure and never allocates a retry root", async () => {
    const f = await fixture(async () => answer);
    const factory = f.createRootApp.getMockImplementation()!;
    f.createRootApp.mockImplementationOnce(async (request) => {
      const app = await factory(request);
      vi.spyOn(app.runtime, "ensureSessionPersistedForExternalActivity").mockRejectedValueOnce(
        new Error("storage failure"),
      );
      return app;
    });
    const input = { cwd: f.cwd, prompt: "persist", requestId: "persist" };
    const result = await f.manager.control.createSession(f.ctx, input);
    expect(result).toMatchObject({
      creation: "created",
      firstInput: "unknown",
      delivery: "unknown",
      session: { kind: "cli" },
    });
    expect(await f.manager.control.createSession(f.ctx, input)).toEqual(result);
    expect(f.createRootApp).toHaveBeenCalledTimes(2);
  });

  it("retains existing receipts at request capacity and rejects additional roots before allocation", async () => {
    const f = await fixture(async () => answer, { requests: 2, roots: 2 });
    const input = { cwd: f.cwd, prompt: "bounded", requestId: "bounded" };
    const created = await f.manager.control.createSession(f.ctx, input);
    await f.manager.control.waitSessions(f.ctx, { operations: [created.operation!], mode: "all" });
    await expect(
      f.manager.control.createSession(f.ctx, { ...input, requestId: "overflow-root" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(await f.manager.control.createSession(f.ctx, input)).toEqual(created);
    await expect(
      f.manager.control.sendToSession(f.ctx, {
        session: created.session!,
        prompt: "overflow",
        requestId: "overflow",
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(f.createRootApp).toHaveBeenCalledTimes(2);
  });

  it("preserves the committed fork reference when its runtime factory fails", async () => {
    const f = await fixture(async () => answer);
    const factory = f.createRootApp.getMockImplementation()!;
    f.createRootApp.mockImplementationOnce(async (request) => {
      const app = await factory(request);
      vi.spyOn(app, "sendInput");
      return app;
    });
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "fork source",
      requestId: "source",
    });
    await f.manager.control.waitSessions(f.ctx, { operations: [created.operation!], mode: "all" });
    const parent = await f.createRootApp.mock.results[1]!.value;
    const admission = await vi.mocked(parent.sendInput).mock.results[0]!.value;
    if (admission.kind !== "started_turn") throw new Error("Expected initial turn admission");
    // TurnComplete 先于 owner 清理；等待真实执行完成，避免 fork 的 idle 检查抢先拒绝故障用例。
    await admission.completion;
    const messages = await f.store.messages({ sessionID: created.session!.sessionId as SessionId });
    expect(parent.runtime.hasActiveOrQueuedTurnWork()).toBe(false);
    const target = messages.findLast((message) => message.info.role === "assistant")!;
    f.createRootApp.mockRejectedValueOnce(new Error("runtime unavailable"));
    const input = {
      session: created.session!,
      atMessage: String(target.info.id),
      requestId: "fork-failed",
    };
    const fork = await f.manager.control.forkSession(f.ctx, input);
    expect(fork).toMatchObject({ status: "created", reason: "runtime unavailable" });
    expect(await f.store.getSession(fork.session!.sessionId as SessionId)).not.toBeNull();
    expect(await f.manager.control.forkSession(f.ctx, input)).toEqual(fork);
    await expect(
      f.manager.control.sendToSession(f.ctx, {
        session: fork.session!,
        prompt: "do not restore",
        requestId: "retry-runtime",
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  it("closes a factory result that arrives after shutdown and preserves its request reference", async () => {
    const f = await fixture(async () => answer);
    const entered = deferred<void>();
    const release = deferred<void>();
    const factory = f.createRootApp.getMockImplementation()!;
    let closed = false;
    f.createRootApp.mockImplementationOnce(async (request) => {
      const app = await factory(request);
      const originalClose = app.close!.bind(app);
      app.close = async () => {
        await originalClose();
        closed = true;
      };
      entered.resolve();
      await release.promise;
      return app;
    });
    const creating = f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "late",
      requestId: "late",
    });
    await entered.promise;
    const closing = f.manager.close();
    release.resolve();
    expect(await creating).toMatchObject({
      creation: "created",
      firstInput: "unknown",
      delivery: "unknown",
    });
    await closing;
    expect(closed).toBe(true);
    expect(f.events.some((event) => event.type === "turn_started")).toBe(false);
  });

  it("atomically admits concurrent inputs in Core order without duplicate executions", async () => {
    const f = await fixture(async () => answer);
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "initial",
      requestId: "initial",
    });
    await f.manager.control.waitSessions(f.ctx, { operations: [created.operation!], mode: "all" });
    const results = await Promise.all(
      ["a", "b", "c"].map((prompt) =>
        f.manager.control.sendToSession(f.ctx, {
          session: created.session!,
          prompt,
          requestId: prompt,
        }),
      ),
    );
    expect(
      await f.manager.control.waitSessions(f.ctx, {
        operations: results.map((result) => result.operation),
        mode: "all",
      }),
    ).toMatchObject({ status: "completed" });
    const starts = f.events
      .filter((event) => event.type === "turn_started")
      .map((event) => (event.payload as { input: string }).input);
    expect(starts).toEqual(["initial", "a", "b", "c"]);
  });

  it("does not copy persisted session approvals through stable fork", async () => {
    const f = await fixture(async () => answer);
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "permission source",
      requestId: "permission-source",
    });
    await f.manager.control.waitSessions(f.ctx, { operations: [created.operation!], mode: "all" });
    const sessionId = created.session!.sessionId as SessionId;
    await f.store.updateSession({
      id: sessionId,
      permission: {
        scope: "session",
        version: 1,
        mode: "yolo",
        allow: [{ toolName: "Bash", ruleContent: "*" }],
      },
    });
    const messages = await f.store.messages({ sessionID: sessionId });
    const target = messages.findLast((message) => message.info.role === "assistant")!;
    const result = await f.manager.control.forkSession(f.ctx, {
      session: created.session!,
      atMessage: String(target.info.id),
      requestId: "no-grant-fork",
    });
    expect(result).toMatchObject({
      status: "rejected",
      reason: expect.stringContaining("permission"),
    });
    expect(f.createRootApp).toHaveBeenCalledTimes(2);
    expect(await f.store.listSessions({ directory: f.cwd })).toHaveLength(1);
  });
  it("allows a trusted fresh borrowed root to rename while retaining caller-owned shutdown", async () => {
    const f = await fixture(async () => answer, undefined, "new-independent-root");
    await f.caller.submitPrompt("fresh standalone root");
    const close = vi.spyOn(f.caller, "close");
    expect(
      await f.manager.control.renameSession(f.ctx, {
        session: f.ctx.rootSession,
        title: "Fresh root",
        requestId: "rename-root",
      }),
    ).toEqual({ status: "applied" });
    const listed = await f.manager.control.listSessions(f.ctx, {});
    expect(listed.sessions[0]?.availableActions).toContain("renameSession");
    await f.manager.close();
    expect(close).not.toHaveBeenCalled();
    expect((await f.store.getSession(f.caller.sessionId))?.title).toBe("Fresh root");
  });

  it("closes app resources even if background cancellation fails and reports that failure", async () => {
    const f = await fixture(async () => answer);
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "cleanup",
      requestId: "cleanup",
    });
    await f.manager.control.waitSessions(f.ctx, { operations: [created.operation!], mode: "all" });
    const app = await f.createRootApp.mock.results[1]!.value;
    vi.spyOn(app.runtime, "cancelRunningRuntimeBackgroundTasks").mockRejectedValueOnce(
      new Error("background cancellation failed"),
    );
    const closed = vi.spyOn(app, "close");
    const closing = f.manager.close();
    // 测试已断言这一终态失败，清理阶段复用同一已结算 close，不重复抛测试预期错误。
    vi.spyOn(f.manager, "close").mockImplementation(() => closing.catch(() => undefined));
    await expect(closing).rejects.toThrow("CLI roots could not close cleanly");
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("keeps an inconclusive first admission receipt without leaking a rejected preparation", async () => {
    const f = await fixture(async () => answer);
    const factory = f.createRootApp.getMockImplementation()!;
    f.createRootApp.mockImplementationOnce(async (request) => {
      const app = await factory(request);
      vi.spyOn(app, "sendInput").mockRejectedValueOnce(new Error("admission boundary failed"));
      return app;
    });
    const input = { cwd: f.cwd, prompt: "unknown admission", requestId: "unknown-admission" };
    const result = await f.manager.control.createSession(f.ctx, input);
    expect(result).toMatchObject({
      creation: "created",
      firstInput: "unknown",
      delivery: "unknown",
    });
    expect(await f.manager.control.createSession(f.ctx, input)).toEqual(result);
    expect(f.createRootApp).toHaveBeenCalledTimes(2);
    // CR-01：首发 admission 的不确定结果属于该请求，不是 root 生命周期失败。
    // 原先把任意异常写进 root.failure，会话因此永久不可写，用户再也发不出消息。
    const retried = await f.manager.control.sendToSession(f.ctx, {
      session: result.session!,
      prompt: "after an inconclusive first admission",
      requestId: "after-unknown-admission",
    });
    expect(retried).toMatchObject({ admission: "accepted" });
    // 原 requestId 仍返回同一回执，不因为后续成功而改写历史。
    expect(await f.manager.control.createSession(f.ctx, input)).toEqual(result);
    // summary 仍宣称可写动作，不退化成只读。
    const summary = await f.manager.control.readSession(f.ctx, {
      session: result.session!,
      view: "summary",
    });
    expect(summary.view === "summary" && summary.summary.availableActions).toContain(
      "sendToSession",
    );
  });

  it("rejects an App-control unsafe fork at the real owner without a child database row", async () => {
    const f = await fixture(async () => answer);
    const created = await f.manager.control.createSession(f.ctx, {
      cwd: f.cwd,
      prompt: "App fork source",
      requestId: "app-fork-source",
    });
    await f.manager.control.waitSessions(f.ctx, { operations: [created.operation!], mode: "all" });
    const parent = await f.createRootApp.mock.results[1]!.value;
    await f.store.updateSession({
      id: parent.sessionId,
      permission: {
        mode: "build",
        scope: "session",
        allow: [{ toolName: "Bash", ruleContent: "*" }],
      },
    });
    const messages = await f.store.messages({ sessionID: parent.sessionId });
    const boundary = messages.findLast((message) => message.info.role === "assistant")!;
    const start = messages.find((message) => message.info.role === "user")!;
    const childId = createSessionId();
    await expect(
      parent.runtime.forkStableConversationAtMessage({
        forkedSessionId: childId,
        goalBoundary: { kind: "none" },
        sourceCommandId: "app-control-real-unsafe-fork",
        target: {
          productTurnId: String(boundary.info.anchor!.turnId),
          transcriptTurnId: String(boundary.info.anchor!.turnId),
          orderedMessageIds: messages
            .slice(messages.indexOf(start), messages.indexOf(boundary) + 1)
            .map((message) => String(message.info.id)),
          boundaryMessageId: String(boundary.info.id),
        },
      }),
    ).rejects.toThrow("guard.appControlForkPermissionUnsafe");
    expect(await f.store.getSession(childId)).toBeNull();
    expect((await f.store.getSession(parent.sessionId))?.permission?.allow).toEqual([
      { toolName: "Bash", ruleContent: "*" },
    ]);
    const target = {
      productTurnId: String(boundary.info.anchor!.turnId),
      transcriptTurnId: String(boundary.info.anchor!.turnId),
      orderedMessageIds: messages
        .slice(messages.indexOf(start), messages.indexOf(boundary) + 1)
        .map((message) => String(message.info.id)),
      boundaryMessageId: String(boundary.info.id),
    };
    const ordinaryId = createSessionId();
    await parent.runtime.forkStableConversationAtMessage({
      forkedSessionId: ordinaryId,
      goalBoundary: { kind: "none" },
      sourceCommandId: "ui-real-fork",
      target,
    });
    expect((await f.store.getSession(ordinaryId))?.permission?.allow).toEqual([
      { toolName: "Bash", ruleContent: "*" },
    ]);
    await f.store.updateSession({ id: parent.sessionId, permission: { mode: "build" } });
    const safeId = createSessionId();
    await parent.runtime.forkStableConversationAtMessage({
      forkedSessionId: safeId,
      goalBoundary: { kind: "none" },
      sourceCommandId: "app-control-real-safe-fork",
      target,
    });
    expect((await f.store.getSession(safeId))?.permission).toEqual({ mode: "build" });
  });
});

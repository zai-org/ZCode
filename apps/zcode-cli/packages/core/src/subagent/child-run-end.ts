import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import type { RuntimeTaskSnapshot } from "../runtime-task/registry.js";

/** waitForChildRunEnd 读 child runtime 的这几项；变化由 onResidencyWorkChanged 通知。 */
export interface ChildRunEndRuntime {
  /** child registry 里后台且还在运行的任务（runningBackgroundRuntimeTasks）。 */
  runningBackgroundTasks(): readonly RuntimeTaskSnapshot[];
  /** child runtime 有一轮正在跑，或有一轮在命令队列里等着跑。 */
  hasActiveOrQueuedTurnWork(): boolean;
  onResidencyWorkChanged(notify: () => void): () => void;
}

/** waitForChildRunEnd 的结果：等待本身，与 SendMessage 开始新的一轮的入口。 */
export interface ChildRunEnd {
  done: Promise<void>;
  /**
   * 已 parked 且等待还没结束时：调用 enqueue（同步把一轮放进 child 命令队列），随即检查一次，当场去掉 parked，
   * 返回 true；否则什么也不做，返回 false。三步在同一段同步代码里：确认与入队之间等待不会结束，入队后到达的
   * SendMessage 不再看到 parked。
   */
  startTurnIfParked(enqueue: () => void): boolean;
}

/**
 * 后台启动的子代理首轮返回后调用（07-subagent.md「子代理自己的后台工作」）。child runtime 没有在跑或排队的
 * 一轮、也没有后台工作时 resolve；首轮之后写过 TurnError 时以它 reject；取消时以取消原因 reject。
 * 一轮结束时还有后台工作就调用 onParked，之后开始新的一轮时调用 onUnparked。
 *
 * 错误规则：读 child 状态时抛出的异常以它 reject（检查在微任务里运行，漏出去会成为进程级的未捕获异常）；
 * onParked / onUnparked 抛出的异常交给 onCallbackError，等待照常继续。
 *
 * 每次回调都推迟到下一个微任务再检查：后台 Bash 结束时，registry 改为终态与通知放进 child 命令队列在同一段
 * 同步代码里（tool/executor/background-tasks.ts），立即检查会同时看到「没有后台工作」和「队列为空」，误判为结束。
 * startTurnIfParked 入队后立即检查：这时队列里已有这一轮，没有这种误判。
 *
 * SendMessage 只经 startTurnIfParked 判断 parked，不读 registry 的 parked：registry 要到写入终态时才去掉
 * parked，等待结束到 runner 写入终态之间它仍是 true。
 */
export function waitForChildRunEnd(input: {
  runtime: ChildRunEndRuntime;
  signal?: AbortSignal;
  /** 首轮之后 child runtime 写出的第一个 TurnError。 */
  turnError(): Error | undefined;
  onParked(runningBackgroundTasks: readonly RuntimeTaskSnapshot[]): void;
  onUnparked(): void;
  onCallbackError(step: "parked" | "unparked", error: unknown): void;
}): ChildRunEnd {
  const { runtime, signal } = input;
  let parked = false;
  let scheduled = false;
  let settled = false;
  let unsubscribe: () => void = () => {};
  const done = Promise.withResolvers<void>();
  const settle = (): boolean => {
    if (settled) return false;
    settled = true;
    unsubscribe();
    signal?.removeEventListener("abort", onAbort);
    return true;
  };
  const end = (): void => {
    if (settle()) done.resolve();
  };
  const fail = (error: unknown): void => {
    if (settle()) done.reject(error);
  };
  const onAbort = (): void => fail(signal?.reason ?? new Error("Subagent run aborted"));
  const notify = (step: "parked" | "unparked", callback: () => void): void => {
    try {
      callback();
    } catch (error) {
      input.onCallbackError(step, error);
    }
  };
  const check = (): void => {
    if (settled) return;
    try {
      // 先看失败：失败的一轮之后，命令队列可能直接开始已排队的下一轮，不能让它盖过这次失败。
      const error = input.turnError();
      if (error) return fail(error);
      if (runtime.hasActiveOrQueuedTurnWork()) {
        if (parked) {
          parked = false;
          notify("unparked", () => input.onUnparked());
        }
        return;
      }
      const tasks = runtime.runningBackgroundTasks();
      if (tasks.length === 0) return end();
      if (!parked) {
        parked = true;
        notify("parked", () => input.onParked(tasks));
      }
    } catch (error) {
      fail(error);
    }
  };
  const schedule = (): void => {
    if (scheduled || settled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      check();
    });
  };
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
    unsubscribe = runtime.onResidencyWorkChanged(schedule);
    // 首轮的 executeTurn 返回时命令队列可能还没清空，同样推迟一个微任务再检查；队列清空时会再通知一次。
    schedule();
  }
  return {
    done: done.promise,
    startTurnIfParked(enqueue) {
      if (!parked || settled) return false;
      enqueue();
      check();
      return true;
    },
  };
}

/** 这次运行的结果要用到的 child 事件：模型用量（完成与已计费的失败请求）和每一轮的 TurnComplete。 */
export function isChildRunResultEvent(event: SessionEvent): boolean {
  return (
    event.type === SessionEventType.ModelComplete ||
    event.type === SessionEventType.TurnComplete ||
    (event.type === SessionEventType.ModelNetworkStatus &&
      readRecord(event.payload)?.type === "model_request_failed")
  );
}

/**
 * 这次运行到目前为止的结果。回复取最后一个 TurnComplete（取消的一轮不算）；为空时 runner 按「同步报告」的
 * 规则倒序取最近一段非空 step 正文。用量与工具调用数由 runner 按这些事件统计整次运行。
 */
export function childRunResult(
  firstTurn: { response: string },
  events: readonly SessionEvent[],
): { response: string; events: SessionEvent[] } {
  let response = firstTurn.response;
  for (const event of events) {
    if (event.type !== SessionEventType.TurnComplete) continue;
    const payload = readRecord(event.payload);
    if (payload?.resultType === "cancelled") continue;
    response = typeof payload?.response === "string" ? payload.response : "";
  }
  return { response, events: [...events] };
}

/** TurnError 事件里的错误文字（已压缩空白、最长 500 字符）。 */
export function errorFromTurnErrorEvent(event: SessionEvent): Error {
  const error = readRecord(readRecord(event.payload)?.error);
  const message = typeof error?.message === "string" ? error.message : "";
  return new Error(message.trim() || "Turn execution failed");
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

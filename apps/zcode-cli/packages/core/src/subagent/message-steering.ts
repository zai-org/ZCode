import type { TraceContext, TurnSteerInput, TurnSteerResult } from "@zcode/contracts";
import type { RuntimeTaskMessageSink } from "../runtime-task/registry.js";

interface SteerableRuntime {
  steerTurn(input: string | TurnSteerInput): Promise<TurnSteerResult>;
}

/**
 * 后台启动的子代理 parked 时（07-subagent.md「子代理自己的后台工作」）child runtime 没有正在跑的一轮，
 * steer 不进去；消息改为新的一轮放进 child 命令队列。
 */
export interface ParkedSubagentInput {
  /**
   * 这次运行 parked 且等待还没结束时，把消息作为新的一轮放进 child 命令队列（不等待这一轮结束），返回 true；
   * 否则什么也不做，返回 false（见 waitForChildRunEnd 的 startTurnIfParked）。
   */
  startTurnIfParked(input: string, traceContext: TraceContext): boolean;
}

export function createSubagentMessageSink(
  runtime: SteerableRuntime,
  request: { traceContext: TraceContext },
  parked?: ParkedSubagentInput,
): RuntimeTaskMessageSink {
  return {
    async send(message) {
      const result = await steerSubagentMessage(runtime, request, message, parked);
      if (result.kind === "new_turn") return "new_turn";
      if (result.kind === "rejected") {
        throw new Error(`Subagent message rejected: ${result.reason}`);
      }
      return "steered";
    },
  };
}

async function steerSubagentMessage(
  runtime: SteerableRuntime,
  request: { traceContext: TraceContext },
  message: { id: string; message: string; traceContext?: TraceContext },
  parked: ParkedSubagentInput | undefined,
): Promise<TurnSteerResult | { kind: "new_turn" }> {
  // 只交付 message，summary 只用于 UI 预览。
  // 修复原因：summary 拼在 message 前面时，子 agent 会多收到一行只为预览写的摘要。
  const input = message.message;
  const traceContext = message.traceContext ?? request.traceContext;
  // 没有正在跑的一轮（no_active_turn）时每 10ms 重试，最多再试 20 次。每次尝试前先看 parked：一轮刚结束、
  // 还没标 parked 的那几毫秒里到达的消息，重试时已是 parked，走新的一轮。
  for (let attempt = 0; ; attempt++) {
    if (parked?.startTurnIfParked(input, traceContext)) return { kind: "new_turn" };
    const result = await runtime.steerTurn({
      delivery: "guide",
      inputPresentation: "coordinator_steer",
      input,
      inputId: message.id,
      traceContext,
    });
    if (result.kind !== "rejected" || result.reason !== "no_active_turn" || attempt === 20) {
      return result;
    }
    await sleep(10);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

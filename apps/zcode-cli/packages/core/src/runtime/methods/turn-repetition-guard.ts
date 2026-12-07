import { SessionEventType, traceContextToLogContext } from "../deps.js";
import type { ModelAnomalyGuardMarker, ModelToolCall, TraceContext } from "../deps.js";
import {
  createModelRepetitionLoopError,
  createRepetitionLoopDetector,
  isModelRepetitionLoopError,
  stableJson,
  type RepetitionLoopDetection,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";

const DEFAULT_REPETITION_LOOP_MAX_RESENDS = 2;
const REASONING_STREAM_KEY = "reasoning";
const TEXT_STREAM_KEY = "text";

/** 一次模型请求的流式回调包装：检测到重复循环时抛出 ModelRepetitionLoopError，结束对上游流的读取。 */
export interface ModelStepRepetitionGuard {
  onReasoningDelta(text: string): void;
  onTextDelta(text: string): void;
  onToolInputDelta(toolCallId: string, delta: string): void;
  onToolCall(toolCall: ModelToolCall): void;
}

const INACTIVE_GUARD: ModelStepRepetitionGuard = {
  onReasoningDelta: () => undefined,
  onTextDelta: () => undefined,
  onToolInputDelta: () => undefined,
  onToolCall: () => undefined,
};

/**
 * docs/design/v2/loop/model-anomaly-fallbacks.md §5。重发预算用完（或配置为 0）时返回空实现：
 * 该请求按原样走完，必要时由 output-token continuation 接手，而不是一直截断重发。
 */
export function createModelStepRepetitionGuard(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): ModelStepRepetitionGuard {
  const maxResends =
    runtime.config.modelAnomalyGuard?.repetitionLoopMaxResends ??
    DEFAULT_REPETITION_LOOP_MAX_RESENDS;
  if (maxResends <= 0 || (state.repetitionLoopResendCount ?? 0) >= maxResends) {
    return INACTIVE_GUARD;
  }
  const detector = createRepetitionLoopDetector();
  const raise = (detection: RepetitionLoopDetection | undefined): void => {
    if (detection) throw createModelRepetitionLoopError(detection);
  };
  return {
    onReasoningDelta: (text) =>
      raise(detector.observeDelta("reasoning", REASONING_STREAM_KEY, text)),
    onTextDelta: (text) => raise(detector.observeDelta("text", TEXT_STREAM_KEY, text)),
    onToolInputDelta: (toolCallId, delta) =>
      raise(detector.observeDelta("tool_input", toolCallId, delta)),
    onToolCall: (toolCall) =>
      raise(detector.observeToolCall(toolCall.name, stableJson(toolCall.input))),
  };
}

/**
 * 模型请求失败时调用：是重复循环就发事件、记日志、占用一次重发预算，并为下一次（重发的）请求
 * 打上 header 标记；返回 true 表示调用方应把它交给 stream recovery。
 */
export async function recordRepetitionLoopFailure(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  error: unknown,
  traceContext: TraceContext,
): Promise<boolean> {
  if (!isModelRepetitionLoopError(error) || state.turnAbortSignal.aborted) return false;
  const { detection } = error;
  state.repetitionLoopResendCount = (state.repetitionLoopResendCount ?? 0) + 1;
  runtime.logger?.warn("Model output degenerated into a repetition loop; re-issuing the request", {
    ...traceContextToLogContext(traceContext),
    event: "model.anomaly.repetition_loop",
    module: "core.runtime",
    compressionRatio: detection.compressionRatio,
    detectionKind: detection.kind,
    generatedChars: detection.generatedChars,
    resendNumber: state.repetitionLoopResendCount,
    stream: detection.stream,
    toolName: detection.toolName,
    unitPreview: detection.unitPreview,
  });
  const warningEvent = runtime.createEvent(
    SessionEventType.ModelAnomalyWarning,
    {
      category: "repetition_loop",
      severity: "warning",
      observedCount: state.repetitionLoopResendCount,
      ...(detection.toolName ? { toolName: detection.toolName } : {}),
      warningInjected: false,
    },
    traceContext,
  );
  await runtime.appendEvent(warningEvent, traceContext);
  state.events.push(warningEvent);
  addPendingAnomalyGuardMarker(state, "repetition_loop_resend");
  return true;
}

/** 一次模型请求正常结束：重发预算按请求链计，清零。 */
export function completeRepetitionGuardStep(state: RegularTurnLoopState): void {
  state.repetitionLoopResendCount = 0;
}

/** 取走下一次模型请求要写入 `x-zcode-anomaly-guard` 的标记。 */
export function takePendingAnomalyGuardMarkers(
  state: RegularTurnLoopState,
): ModelAnomalyGuardMarker[] | undefined {
  const markers = state.pendingAnomalyGuardMarkers;
  state.pendingAnomalyGuardMarkers = undefined;
  return markers && markers.length > 0 ? markers : undefined;
}

export function addPendingAnomalyGuardMarker(
  state: RegularTurnLoopState,
  marker: ModelAnomalyGuardMarker,
): void {
  state.pendingAnomalyGuardMarkers = [
    ...new Set([...(state.pendingAnomalyGuardMarkers ?? []), marker]),
  ];
}

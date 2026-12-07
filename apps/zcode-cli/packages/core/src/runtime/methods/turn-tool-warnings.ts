import { SessionEventType } from "../deps.js";
import type { ModelToolCall, TraceContext } from "../deps.js";
import type { ToolExecutionResult } from "../../tool/types.js";
import {
  buildRepeatedToolCallReminderBody,
  buildRepeatedToolResultReminderBody,
  buildToolCallBudgetReminderBody,
  detectRepeatedToolCallWarnings,
  detectRepeatedToolResultWarnings,
  detectToolCallBudgetWarning,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { systemReminderAttachmentEntry, toModelToolCall } from "../../agent/message-history.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";
import { addPendingAnomalyGuardMarker } from "./turn-repetition-guard.js";

export async function handleToolCallAnomalyWarnings(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    modelTraceContext: TraceContext;
    toolCalls: ModelToolCall[];
    /** 本批已结算的结果；§4.3 的「相同调用拿到相同结果」需要它，缺省时跳过该规则。 */
    results?: readonly ToolExecutionResult[];
  },
): Promise<void> {
  const budgetWarning = detectToolCallBudgetWarning(
    state.toolCallCount,
    options.toolCalls.length,
    state,
    runtime.config.modelAnomalyGuard,
  );
  if (budgetWarning) {
    if (budgetWarning.warningInjected) {
      commitTurnRequestEntries(runtime, state.turnRequestState, [
        systemReminderAttachmentEntry(
          "model_anomaly",
          buildToolCallBudgetReminderBody(budgetWarning.observedCount),
        ),
      ]);
    }
    const warningEvent = runtime.createEvent(
      SessionEventType.ModelAnomalyWarning,
      {
        category: "tool_call_budget",
        severity: "warning",
        observedCount: budgetWarning.observedCount,
        threshold: budgetWarning.threshold,
        warningInjected: budgetWarning.warningInjected,
      },
      options.modelTraceContext,
    );
    await runtime.appendEvent(warningEvent, options.modelTraceContext);
    state.events.push(warningEvent);
  }

  const repeatedWarnings = detectRepeatedToolCallWarnings(
    options.toolCalls.map(toModelToolCall),
    state,
    runtime.config.modelAnomalyGuard,
  );
  for (const warning of repeatedWarnings) {
    if (warning.warningInjected) {
      commitTurnRequestEntries(runtime, state.turnRequestState, [
        systemReminderAttachmentEntry(
          "model_anomaly",
          buildRepeatedToolCallReminderBody(warning.toolName, warning.observedCount),
        ),
      ]);
    }
    const warningEvent = runtime.createEvent(
      SessionEventType.ModelAnomalyWarning,
      {
        category: "repeated_tool_call",
        severity: "warning",
        observedCount: warning.observedCount,
        threshold: warning.threshold,
        toolCallId: warning.toolCallId,
        toolName: warning.toolName,
        warningInjected: warning.warningInjected,
      },
      options.modelTraceContext,
    );
    await runtime.appendEvent(warningEvent, options.modelTraceContext);
    state.events.push(warningEvent);
  }

  await handleRepeatedToolResultWarnings(runtime, state, options);
}

async function handleRepeatedToolResultWarnings(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    modelTraceContext: TraceContext;
    toolCalls: ModelToolCall[];
    results?: readonly ToolExecutionResult[];
  },
): Promise<void> {
  if (!options.results || options.results.length === 0) return;
  const callById = new Map(options.toolCalls.map((toolCall) => [toolCall.id, toolCall]));
  const settled = options.results.flatMap((result) => {
    const toolCall = callById.get(result.toolCallId);
    if (!toolCall) return [];
    return [
      {
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        input: toolCall.input,
        resultContent: result.modelContent ?? result.output,
      },
    ];
  });
  const warnings = detectRepeatedToolResultWarnings(
    settled,
    state,
    runtime.config.modelAnomalyGuard,
  );
  for (const warning of warnings) {
    if (warning.warningInjected) {
      commitTurnRequestEntries(runtime, state.turnRequestState, [
        systemReminderAttachmentEntry(
          "model_anomaly",
          buildRepeatedToolResultReminderBody(warning.toolName),
        ),
      ]);
      // 线上统计按 header 识别「本次请求携带了该提醒」（model/README.md x-zcode-anomaly-guard）。
      addPendingAnomalyGuardMarker(state, "repeated_tool_result_reminder");
    }
    const warningEvent = runtime.createEvent(
      SessionEventType.ModelAnomalyWarning,
      {
        category: "repeated_tool_result",
        severity: "warning",
        observedCount: warning.observedCount,
        threshold: warning.threshold,
        toolCallId: warning.toolCallId,
        toolName: warning.toolName,
        warningInjected: warning.warningInjected,
      },
      options.modelTraceContext,
    );
    await runtime.appendEvent(warningEvent, options.modelTraceContext);
    state.events.push(warningEvent);
  }
}

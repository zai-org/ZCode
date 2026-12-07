import { createHash } from "node:crypto";
import { TASK_OUTPUT_ALIASES, TASK_OUTPUT_TOOL_NAME, TASK_STOP_TOOL_NAME } from "@zcode/contracts";
import type { ModelAnomalyGuardConfig, ModelToolCall, ToolCallId } from "../deps.js";

const DEFAULT_REPEATED_TOOL_RESULT_WARNING_THRESHOLD = 2;
/** §4.3 的窗口：最近 10 个已结算工具批次（含当前批次）。 */
const REPEATED_TOOL_RESULT_WINDOW_BATCHES = 10;
/**
 * 轮询、任务类工具：重复调用并拿到相同结果本来就是它们的用法（等后台任务、查待办），
 * 不参与「相同调用拿到相同结果」提醒。§4.1 的连续 streak 不受影响。
 */
const REPEATED_TOOL_RESULT_EXEMPT_TOOL_NAMES: ReadonlySet<string> = new Set([
  TASK_OUTPUT_TOOL_NAME,
  ...TASK_OUTPUT_ALIASES,
  TASK_STOP_TOOL_NAME,
  "TodoRead",
  "TodoWrite",
  "CronList",
  "OffPeakList",
  "GetWorkflowRun",
  "ListWorkflowRuns",
  "WaitForMcpServers",
]);

interface RepeatedToolCallWarningState {
  anomalyWarningsInjected: number;
  repeatedToolCallSignature?: string;
  repeatedToolCallStreakCount: number;
}

interface RepeatedToolCallWarningObservation {
  observedCount: number;
  threshold: number;
  toolCallId: ToolCallId;
  toolName: string;
  warningInjected: boolean;
}

interface RepeatedToolResultWarningState {
  anomalyWarningsInjected: number;
  repeatedToolResultHistory?: string[][];
  repeatedToolResultWarnedKeys?: string[];
}

export interface SettledToolCallForAnomaly {
  toolCallId: string;
  toolName: string;
  input: unknown;
  /** 模型可见的结果内容（modelContent 优先，否则 output）；只取摘要比较，不保留原文。 */
  resultContent: unknown;
}

interface RepeatedToolResultWarningObservation {
  observedCount: number;
  threshold: number;
  toolCallId: ToolCallId;
  toolName: string;
  warningInjected: boolean;
}

interface ToolCallBudgetWarningObservation {
  observedCount: number;
  threshold: number;
  warningInjected: boolean;
}

export function detectRepeatedToolCallWarnings(
  toolCalls: readonly ModelToolCall[],
  state: RepeatedToolCallWarningState,
  config: Partial<ModelAnomalyGuardConfig> | undefined,
): RepeatedToolCallWarningObservation[] {
  const threshold = config?.repeatedToolCallWarningThreshold ?? 3;
  const maxBudgetWarningsPerTurn = config?.maxBudgetWarningsPerTurn ?? 3;
  if (threshold <= 0) return [];

  const observations: RepeatedToolCallWarningObservation[] = [];

  for (const toolCall of toolCalls) {
    const signature = buildRepeatedToolCallSignature(toolCall.name, toolCall.input);
    if (state.repeatedToolCallSignature === signature) {
      state.repeatedToolCallStreakCount += 1;
    } else {
      state.repeatedToolCallSignature = signature;
      state.repeatedToolCallStreakCount = 1;
    }

    if (state.repeatedToolCallStreakCount !== threshold) {
      continue;
    }

    const warningInjected = state.anomalyWarningsInjected < maxBudgetWarningsPerTurn;
    if (warningInjected) {
      state.anomalyWarningsInjected += 1;
    }

    observations.push({
      observedCount: state.repeatedToolCallStreakCount,
      threshold,
      toolCallId: toolCall.id as ToolCallId,
      toolName: toolCall.name,
      warningInjected,
    });
  }

  return observations;
}

/**
 * §4.3：当前批次某个调用的「调用 + 结果」比较键在最近 10 个批次内累计出现次数首次达到阈值时提醒。
 * 必须在结果结算之后调用；每次调用把当前批次写入窗口。
 */
export function detectRepeatedToolResultWarnings(
  settled: readonly SettledToolCallForAnomaly[],
  state: RepeatedToolResultWarningState,
  config: Partial<ModelAnomalyGuardConfig> | undefined,
): RepeatedToolResultWarningObservation[] {
  const threshold =
    config?.repeatedToolResultWarningThreshold ?? DEFAULT_REPEATED_TOOL_RESULT_WARNING_THRESHOLD;
  const maxBudgetWarningsPerTurn = config?.maxBudgetWarningsPerTurn ?? 3;
  if (threshold <= 0 || settled.length === 0) return [];

  const batchKeys: string[] = [];
  const keyedCalls: { key: string; call: SettledToolCallForAnomaly }[] = [];
  for (const call of settled) {
    if (REPEATED_TOOL_RESULT_EXEMPT_TOOL_NAMES.has(call.toolName)) continue;
    const key = `${buildRepeatedToolCallSignature(call.toolName, call.input)}#${digest(stableJson(call.resultContent))}`;
    if (batchKeys.includes(key)) continue;
    batchKeys.push(key);
    keyedCalls.push({ key, call });
  }
  const history = [...(state.repeatedToolResultHistory ?? []), batchKeys].slice(
    -REPEATED_TOOL_RESULT_WINDOW_BATCHES,
  );
  state.repeatedToolResultHistory = history;
  const warnedKeys = state.repeatedToolResultWarnedKeys ?? [];

  const observations: RepeatedToolResultWarningObservation[] = [];
  for (const { key, call } of keyedCalls) {
    if (warnedKeys.includes(key)) continue;
    const observedCount = history.filter((keys) => keys.includes(key)).length;
    if (observedCount < threshold) continue;
    warnedKeys.push(key);
    const warningInjected = state.anomalyWarningsInjected < maxBudgetWarningsPerTurn;
    if (warningInjected) {
      state.anomalyWarningsInjected += 1;
    }
    observations.push({
      observedCount,
      threshold,
      toolCallId: call.toolCallId as ToolCallId,
      toolName: call.toolName,
      warningInjected,
    });
  }
  state.repeatedToolResultWarnedKeys = warnedKeys;
  return observations;
}

export function detectToolCallBudgetWarning(
  currentToolCallCount: number,
  newToolCallCount: number,
  state: RepeatedToolCallWarningState,
  config: Partial<ModelAnomalyGuardConfig> | undefined,
): ToolCallBudgetWarningObservation | undefined {
  const threshold = config?.toolCallWarningThreshold;
  if (threshold === undefined || threshold <= 0) {
    return undefined;
  }

  const previousToolCallCount = currentToolCallCount - newToolCallCount;
  if (previousToolCallCount >= threshold || currentToolCallCount < threshold) {
    return undefined;
  }

  const maxBudgetWarningsPerTurn = config?.maxBudgetWarningsPerTurn ?? 3;
  const warningInjected = state.anomalyWarningsInjected < maxBudgetWarningsPerTurn;
  if (warningInjected) {
    state.anomalyWarningsInjected += 1;
  }

  return {
    observedCount: currentToolCallCount,
    threshold,
    warningInjected,
  };
}

export function buildRepeatedToolCallReminderBody(toolName: string, observedCount: number): string {
  return [
    `You have called ${toolName} with the same input ${observedCount} times in a row.`,
    "Do not repeat the exact same tool call again unless the user explicitly asked you to retry it unchanged.",
    "Use the existing result to take a different next step, explain the blocker, or ask the user for guidance.",
  ].join("\n");
}

export function buildRepeatedToolResultReminderBody(toolName: string): string {
  return [
    `You just called ${toolName} with exactly the same input as an earlier call in this turn, and got exactly the same result.`,
    "Repeating it will not change the outcome. If you are deliberately waiting for something to change, that is fine; otherwise, use the existing result and take a different next step.",
  ].join("\n");
}

export function buildToolCallBudgetReminderBody(observedCount: number): string {
  return [
    `This turn has already made ${observedCount} tool calls.`,
    "Do not keep calling tools reflexively. Use the gathered results to choose a different next step, summarize the blocker, or ask the user for guidance if you are stuck.",
  ].join("\n");
}

/** `toolName + stableJson(input)`；§4.1、§4.3 与单轮重复调用检测（§5）共用同一口径。 */
export function buildRepeatedToolCallSignature(toolName: string, input: unknown): string {
  return `${JSON.stringify(toolName)}:${stableJson(input)}`;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

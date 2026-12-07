// ============================================================
// Event Reducer Helpers - focused projection transforms
// ============================================================

import type { CompactBoundaryPayload } from "../compact/index.js";
import { parseCompactBoundaryPayload } from "../compact/index.js";
import type {
  ActiveToolCall,
  CollaborationMode,
  PendingPermission,
  PendingSteerInputInfo,
  SessionProjection,
  SessionStatus,
} from "../interfaces/session.port.js";
import type {
  BackgroundTaskCompletedPayload,
  BackgroundTaskStartedPayload,
  BackgroundTaskUpdatedPayload,
} from "./session.events.js";
import type {
  StreamRecoveryAnchorPayload,
  StreamingToolLedgerPayload,
} from "./stream-recovery.events.js";

export const initialSessionProjection = {
  createdAt: new Date(),
  updatedAt: new Date(),
  mode: "build" as CollaborationMode,
  status: "idle" as SessionStatus,
  turnCount: 0,
  totalTokenCount: 0,
  contextUsed: 0,
  contextWindow: 200000,
  pendingPermissions: [] as PendingPermission[],
  pendingSteerInputs: [] as PendingSteerInputInfo[],
  activeToolCalls: [] as ActiveToolCall[],
  streamingToolLedger: [] as SessionProjection["streamingToolLedger"],
  backgroundTasks: [] as SessionProjection["backgroundTasks"],
  currentTurnId: undefined as string | undefined,
  lastError: undefined as SessionProjection["lastError"],
  lastCompact: undefined as SessionProjection["lastCompact"],
  lastCheckpoint: undefined as SessionProjection["lastCheckpoint"],
  lastStreamRecoveryAnchor: undefined as SessionProjection["lastStreamRecoveryAnchor"],
  lastRewind: undefined as SessionProjection["lastRewind"],
  target: undefined as SessionProjection["target"],
  targetCompletionVerifications: [] as SessionProjection["targetCompletionVerifications"],
  targetCompletionVerificationTimeline:
    [] as SessionProjection["targetCompletionVerificationTimeline"],
};

export function applyStreamingToolLedgerUpdate(
  projection: SessionProjection,
  payload: StreamingToolLedgerPayload,
  timestamp: Date,
): SessionProjection {
  const next = { ...payload, updatedAt: timestamp };
  const found = projection.streamingToolLedger.some(
    (item) => item.attemptId === payload.attemptId && item.toolCallId === payload.toolCallId,
  );
  return {
    ...projection,
    streamingToolLedger: found
      ? projection.streamingToolLedger.map((item) =>
          item.attemptId === payload.attemptId && item.toolCallId === payload.toolCallId
            ? { ...item, ...next }
            : item,
        )
      : [...projection.streamingToolLedger, next],
    updatedAt: timestamp,
  };
}

export function applyStreamRecoveryAnchorCreated(
  projection: SessionProjection,
  payload: StreamRecoveryAnchorPayload,
  timestamp: Date,
): SessionProjection {
  return {
    ...projection,
    lastStreamRecoveryAnchor: { ...payload, updatedAt: timestamp },
    updatedAt: timestamp,
  };
}

export function applyCompactBoundary(
  projection: SessionProjection,
  payload: unknown,
  timestamp: Date,
): SessionProjection {
  const compactBoundary = parseCompactBoundaryPayload(payload) as CompactBoundaryPayload;
  return {
    ...projection,
    contextUsed:
      compactBoundary.truePostCompactTokenCount ??
      compactBoundary.postCompactTokenCount ??
      projection.contextUsed,
    lastCompact: {
      boundaryId: compactBoundary.boundaryId,
      trigger: compactBoundary.trigger,
      phase: compactBoundary.phase,
      compactReason: compactBoundary.compactReason,
      compactedAt: timestamp,
      preCompactTokenCount: compactBoundary.preCompactTokenCount,
      postCompactTokenCount: compactBoundary.postCompactTokenCount,
      truePostCompactTokenCount: compactBoundary.truePostCompactTokenCount,
      summarizedMessageCount: compactBoundary.summarizedMessageCount,
      keptMessageCount: compactBoundary.keptMessageCount,
      willRetriggerNextTurn: compactBoundary.willRetriggerNextTurn,
    },
    updatedAt: timestamp,
  };
}

export function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const integer = Math.trunc(value);
  return integer > 0 ? integer : undefined;
}

export function applyBackgroundTaskStarted(
  projection: SessionProjection,
  payload: BackgroundTaskStartedPayload,
  timestamp: Date,
): SessionProjection {
  const existing = projection.backgroundTasks.filter((task) => task.taskId !== payload.taskId);
  return {
    ...projection,
    backgroundTasks: [
      ...existing,
      {
        taskId: payload.taskId,
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        taskKind: payload.taskKind,
        childSessionId: payload.childSessionId,
        blocked: payload.blocked,
        blockedReason: payload.blockedReason,
        parked: payload.parked,
        cancellable: payload.cancellable,
        cancelRequestedAt: payload.cancelRequestedAt,
        command: payload.command,
        description: payload.description,
        status: payload.status,
        pid: payload.pid,
        startedAt: payload.startedAt ?? timestamp,
        outputPath: payload.outputPath,
        stderrPersistedOutputPath: payload.stderrPersistedOutputPath,
        stdoutPersistedOutputPath: payload.stdoutPersistedOutputPath,
        outputBytes: payload.outputBytes,
        outputTruncated: payload.outputTruncated,
        outputTail: payload.outputTail,
        stderrBytes: payload.stderrBytes,
        stderrTail: payload.stderrTail,
        stdoutBytes: payload.stdoutBytes,
        stdoutTail: payload.stdoutTail,
        terminalId: payload.terminalId,
      },
    ],
    updatedAt: timestamp,
  };
}

/**
 * SendMessage 恢复已结束的后台子代理时只发 SubagentSpawned(background, resumed)，没有 Agent 工具追踪器的
 * BackgroundTaskStarted（07-subagent.md「SendMessage 当前范围」）。后台任务表把它当作这次运行的开始：原位换成
 * 运行中的一项，不带上一次运行的结束时间和输出；表里没有时追加。其他 Spawned（首次启动由追踪器写 Started）不改表。
 * 修复原因（2026-11-19）：冷恢复后表里没有这一项，parked 的 BackgroundTaskUpdated 只改已有项，旧版子代理查询和
 * V4 冷启动种子把运行中的恢复运行判为已结束；没有冷恢复时，恢复后到第一次 parked 之前显示上一次运行的已结束状态。
 */
export function applyResumedSubagentSpawned(
  projection: SessionProjection,
  payload: unknown,
  timestamp: Date,
): SessionProjection {
  const fields = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const text = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;
  const taskId = text(fields.taskId) ?? text(fields.agentId);
  if (fields.background !== true || fields.resumed !== true || !taskId) {
    return { ...projection, updatedAt: timestamp };
  }
  const next: SessionProjection["backgroundTasks"][number] = {
    taskId,
    toolCallId: text(fields.parentToolCallId),
    toolName: "Agent",
    taskKind: "subagent",
    childSessionId: text(fields.childSessionId),
    cancellable: true,
    description: text(fields.description),
    status: "running",
    startedAt: timestamp,
    outputPath: text(fields.outputFile),
    terminalId: taskId,
  };
  const found = projection.backgroundTasks.some((task) => task.taskId === taskId);
  return {
    ...projection,
    backgroundTasks: found
      ? projection.backgroundTasks.map((task) => (task.taskId === taskId ? next : task))
      : [...projection.backgroundTasks, next],
    updatedAt: timestamp,
  };
}

export function applyBackgroundTaskUpdated(
  projection: SessionProjection,
  payload: BackgroundTaskUpdatedPayload,
  timestamp: Date,
): SessionProjection {
  return {
    ...projection,
    backgroundTasks: projection.backgroundTasks.map((task) =>
      task.taskId === payload.taskId ? mergeBackgroundTask(task, payload) : task,
    ),
    updatedAt: timestamp,
  };
}

export function applyBackgroundTaskCompleted(
  projection: SessionProjection,
  payload: BackgroundTaskCompletedPayload,
  timestamp: Date,
): SessionProjection {
  const next = {
    taskId: payload.taskId,
    toolCallId: payload.toolCallId,
    toolName: payload.toolName,
    taskKind: payload.taskKind,
    childSessionId: payload.childSessionId,
    blocked: payload.blocked,
    blockedReason: payload.blockedReason,
    parked: payload.parked,
    cancellable: payload.cancellable,
    cancelRequestedAt: payload.cancelRequestedAt,
    command: payload.command,
    description: payload.description,
    status: payload.status,
    pid: payload.pid,
    startedAt: payload.startedAt,
    completedAt: payload.completedAt ?? timestamp,
    outputPath: payload.outputPath,
    stderrPersistedOutputPath: payload.stderrPersistedOutputPath,
    stdoutPersistedOutputPath: payload.stdoutPersistedOutputPath,
    outputBytes: payload.outputBytes,
    outputTruncated: payload.outputTruncated,
    outputTail: payload.outputTail,
    stderrBytes: payload.stderrBytes,
    stderrTail: payload.stderrTail,
    stdoutBytes: payload.stdoutBytes,
    stdoutTail: payload.stdoutTail,
    terminalId: payload.terminalId,
  } satisfies SessionProjection["backgroundTasks"][number];

  const found = projection.backgroundTasks.some((task) => task.taskId === payload.taskId);
  return {
    ...projection,
    backgroundTasks: found
      ? projection.backgroundTasks.map((task) =>
          task.taskId === payload.taskId ? mergeBackgroundTask(task, next) : task,
        )
      : [...projection.backgroundTasks, next],
    updatedAt: timestamp,
  };
}

function mergeBackgroundTask(
  current: SessionProjection["backgroundTasks"][number],
  next: Partial<SessionProjection["backgroundTasks"][number]>,
): SessionProjection["backgroundTasks"][number] {
  return {
    ...current,
    ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)),
  } as SessionProjection["backgroundTasks"][number];
}

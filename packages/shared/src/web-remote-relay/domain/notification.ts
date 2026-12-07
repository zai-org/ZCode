import type { MobilePushEvent } from "#src/web-remote-relay/contract.js";

/**
 * ZBot 把任务派到桌面 ZCode 时，建会话与续发命令的信封 clientId 固定使用此前缀（跨产品契约，ZBot 侧已确认）。
 * ZBot 在自己的对话里已报告进度，手机推送跳过这类执行（docs/web-remote-control/mobile-event-push.md §3.3）。
 */
export const ZBOT_DISPATCH_CLIENT_ID_PREFIX = "zworker-dispatch-";

export function isZBotDispatchClientId(clientId: string | null | undefined): boolean {
  return clientId?.startsWith(ZBOT_DISPATCH_CLIENT_ID_PREFIX) === true;
}

export interface MobilePushObservation {
  sessionId: string;
  title?: string;
  phase: string;
  lastActivityAt: number;
  pendingInteraction?: {
    interactionId: string;
    kind: "permission" | "userInput";
    toolName?: string;
    autoResolution?: { state: string };
  };
}
/** 只接受相邻实时投影；调用方在 snapshot/recovery 时只更新基线。 */
export function collectMobilePushEvents(
  workspaceId: string,
  previous: MobilePushObservation | undefined,
  next: MobilePushObservation,
): MobilePushEvent[] {
  if (!previous) return [];
  const events: MobilePushEvent[] = [];
  const interaction = (value: MobilePushObservation, state: "open" | "resolved") => {
    const pending = value.pendingInteraction;
    if (!pending || pending.autoResolution) return;
    const kind =
      pending.kind === "permission"
        ? "approval"
        : pending.toolName === "ExitPlanMode"
          ? "plan"
          : "question";
    events.push({
      version: 1,
      event_id: `${pending.interactionId}:${state}`,
      kind,
      workspace_id: workspaceId,
      session_id: next.sessionId,
      run_id: pending.interactionId,
      interaction_id: pending.interactionId,
      state,
      occurred_at: Math.floor(next.lastActivityAt / 1000),
    });
  };
  if (previous.pendingInteraction?.interactionId !== next.pendingInteraction?.interactionId) {
    interaction(previous, "resolved");
    interaction(next, "open");
  }
  if (
    previous.phase !== next.phase &&
    (previous.phase === "running" || previous.phase === "prewarming")
  ) {
    const kind =
      next.phase === "completedSuccess"
        ? "task_completed"
        : next.phase === "error"
          ? "task_failed"
          : null;
    if (kind)
      events.push({
        version: 1,
        event_id: `${next.sessionId}:${next.lastActivityAt}:${kind}`,
        kind,
        workspace_id: workspaceId,
        session_id: next.sessionId,
        run_id: String(next.lastActivityAt),
        state: "open",
        occurred_at: Math.floor(next.lastActivityAt / 1000),
      });
  }
  return events.map((event) => ({
    ...event,
    session_title: next.title ? Array.from(next.title).slice(0, 256).join("") : undefined,
  }));
}

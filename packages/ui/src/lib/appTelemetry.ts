import { useCallback, useContext, useLayoutEffect } from "react";
import { StoreContext } from "@/store/StoreProvider.js";
import type { InterfaceMode } from "@/lib/interfaceMode.js";
import {
  BIGMODEL_PROVIDER_ID,
  BUILTIN_MODEL_PROVIDER_IDS,
  ZAI_PROVIDER_ID,
  collectTelemetryRendererContext,
  isZaiCodingPlanProviderId,
  sanitizeTelemetryEventDetail,
  type BuiltinModelProviderId,
  type IPlatformService,
  type TelemetryUiMode,
} from "@zcode/shared";
import { logger } from "@/logger.js";

export function resolveProviderTelemetryLabel(providerId: string): string {
  if (providerId === ZAI_PROVIDER_ID || isZaiCodingPlanProviderId(providerId)) {
    return "z.ai";
  }

  if (
    providerId === BIGMODEL_PROVIDER_ID ||
    providerId === BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan ||
    providerId === BUILTIN_MODEL_PROVIDER_IDS.bigmodelTeamCodingPlan ||
    providerId === BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan
  ) {
    return "bigmodel";
  }

  return providerId;
}

export function resolvePresetModelProviderTelemetryLabel(presetId: BuiltinModelProviderId): string {
  return resolveProviderTelemetryLabel(presetId);
}

type ReportTelemetryPlatform = Pick<IPlatformService, "reportTelemetryEvent">;

export async function reportAppTelemetryEvent(
  platform: ReportTelemetryPlatform,
  payload: {
    elementName: string;
    eventRegion: string;
    eventType: string;
    eventText?: string;
    eventExtraDetail: Record<string, string>;
    userId?: string;
    talkId?: string;
    messageId?: string;
  },
  scope: string,
): Promise<void> {
  try {
    const reportPayload = {
      context: collectTelemetryRendererContext(),
      ...payload,
      eventExtraDetail: sanitizeTelemetryEventDetail(payload.elementName, payload.eventExtraDetail),
    };

    // 修复原因：只在 Core 清洗会让原文先经过 IPC/本地日志；此处只记录清洗后的副本。
    // step 与消息同量级，调试输出使用 debug，不产生 info 落盘副本。
    if (payload.elementName === "message_completion" || payload.elementName === "agent_step") {
      logger.debug(`[${scope}] ${payload.elementName} payload:`, reportPayload);
    }

    await platform.reportTelemetryEvent(reportPayload);
  } catch {
    // 最终失败由 Desktop Main 的 TelemetryCore 统一记录脱敏告警；UI 只维持业务隔离，
    // 避免同一失败重复记录，或把 IPC 原始错误带入生产日志。
  }
}

/**
 * `app_login_result`（2026-12-04）：一次 OAuth 登录尝试的结局。之前只有点击（app_login_ck）和成功
 * （app_login_success），新设备里约一成点了登录却没成功，看不出是过期、被拒还是用户放弃。
 * - result：success / failed / cancelled
 * - reason：failed 时的固定原因码（见 classifyOAuthLoginFailure），其余为空串；不带任何错误原文
 * - flow：polling / deep_link（成功或失败发生在哪条回调路径），启动失败和取消为空串
 * - wait_ms：距本窗口这次点击登录（startLogin）的毫秒数
 * 同一次尝试只报一次结局（成功后迟到的 deep link 失败、重复取消都不再报）；本窗口没有发起过登录
 * （例如启动时恢复会话、别的窗口发起的登录）时不报。
 */
export type OAuthLoginFailureReason =
  | "start_failed"
  | "expired"
  | "denied"
  | "invalid_response"
  | "callback_failed"
  | "setup_failed"
  | "other";

let oauthLoginAttemptStartedAt: number | null = null;

export function markOAuthLoginAttemptStarted(now = Date.now()): void {
  oauthLoginAttemptStartedAt = now;
}

/** services 抛出的 OAuth flow 错误只有中文 message，按固定文案归类；其它（含服务端原文）记 other。 */
export function classifyOAuthLoginFailure(
  error: unknown,
  phase: "polling" | "deep_link",
): OAuthLoginFailureReason {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (message.includes("OAuth flow 已过期")) return "expired";
  if (message.includes("OAuth flow 授权失败")) return "denied";
  if (message.includes("OAuth flow 查询响应无效")) return "invalid_response";
  return phase === "deep_link" ? "callback_failed" : "other";
}

export function reportOAuthLoginResult(
  platform: ReportTelemetryPlatform,
  input: {
    result: "success" | "failed" | "cancelled";
    reason?: OAuthLoginFailureReason;
    flow?: "polling" | "deep_link";
    loginProvider?: string;
  },
  scope: string,
  now = Date.now(),
): void {
  const startedAt = oauthLoginAttemptStartedAt;
  if (startedAt === null) return;
  // 结局只报一次：清掉起点后，同一尝试的迟到回调（重复 deep link、取消后到的失败）不会再算。
  oauthLoginAttemptStartedAt = null;
  void reportAppTelemetryEvent(
    platform,
    {
      elementName: "app_login_result",
      eventRegion: "app",
      eventType: "result",
      eventExtraDetail: {
        result: input.result,
        reason: input.result === "failed" ? (input.reason ?? "other") : "",
        flow: input.flow ?? "",
        login_provider: input.loginProvider ?? "",
        wait_ms: String(Math.max(0, now - startedAt)),
      },
    },
    scope,
  );
}

/** 只在埋点边界映射；没有交互来源时不假定默认编程模式。 */
export function toTelemetryUiMode(mode: InterfaceMode | undefined): TelemetryUiMode {
  return mode === "office" ? "work" : mode === "coding" ? "code" : "unknown";
}

/** 从唯一 store 同步现有宿主上下文；不创建业务事件或额外轮询。 */
export function useInterfaceModeTelemetry(platform: IPlatformService, enabled: boolean): void {
  const store = useContext(StoreContext);
  useLayoutEffect(() => {
    if (!enabled || !store || !platform.syncTelemetryContext) return;
    const sync = () => {
      try {
        platform.syncTelemetryContext?.({
          ...collectTelemetryRendererContext(),
          uiMode: toTelemetryUiMode(store.getState().interfaceMode),
        });
      } catch {
        // 埋点桥失败不能中断启动、模式切换或跨窗口广播。
      }
    };
    sync();
    return store.subscribe((state, previous) => {
      if (state.interfaceMode !== previous.interfaceMode) sync();
    });
  }, [enabled, platform, store]);
}

/** 用户入口显式调用；初始化、快捷键及广播仍使用原 store 命令。 */
export function useSetInterfaceModeWithTelemetry(
  platform: Pick<IPlatformService, "reportTelemetryEvent">,
  eventRegion: "app.profile" | "app.setting" | "app.onboarding",
): (mode: InterfaceMode) => void {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useSetInterfaceModeWithTelemetry 必须在 StoreProvider 内使用");
  return useCallback(
    (mode: InterfaceMode) => {
      // 操作时读取唯一 owner，连续切换及广播更新后也不会用旧 render 的值归因。
      const previousMode = store.getState().interfaceMode;
      store.getState().setInterfaceMode(mode);
      const currentMode = store.getState().interfaceMode;
      if (previousMode === currentMode) return;
      void reportAppTelemetryEvent(
        platform,
        {
          elementName: "ui_mode_switch",
          eventRegion,
          eventType: "ck",
          eventExtraDetail: {
            previous_ui_mode: toTelemetryUiMode(previousMode),
            ui_mode: toTelemetryUiMode(currentMode),
          },
        },
        "interfaceModeTelemetry",
      );
    },
    [store, platform, eventRegion],
  );
}

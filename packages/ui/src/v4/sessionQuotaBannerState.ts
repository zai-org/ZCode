import {
  BUILTIN_MODEL_PROVIDER_IDS,
  isStartPlanModelProviderId,
  isIndividualCodingPlanModelProviderId,
  type CodingPlanCreditsSnapshot,
  type UsageEntitlementSnapshot,
} from "@zcode/shared";
import type {
  GlmQuotaBannerBusinessCode,
  StartPlanConcurrentLimitBannerReason,
} from "@/lib/providerBusinessError.js";
import { findCodingPlanQuotaLimit } from "@/lib/codingPlanQuotaPresentation.js";
import type { McpUnavailableNotice } from "@/v4/mcpUnavailableBannerNotice.js";

import {
  allBucketsExhausted,
  bucketMatchesModel,
  bucketRemainingRatio,
  bucketReminderKey,
  getActiveModelBuckets,
} from "@/v4/startPlanQuotaBuckets.js";

export type SessionQuotaBannerKind =
  | "personal-low"
  | "personal-exhausted"
  | "personal-credits"
  | "model-very-low"
  | "model-exhausted"
  | "daily-exhausted"
  | "concurrent-limit"
  | "provider-limited"
  | "mcp-quota-exhausted"
  | "mcp-plan-required";

export interface SessionQuotaBannerState {
  visible: boolean;
  kind: SessionQuotaBannerKind | null;
  concurrentLimitBusinessCode: "3008" | "3009" | "3010" | null;
  concurrentLimitReason: StartPlanConcurrentLimitBannerReason | null;
  providerLimitedBusinessCode: GlmQuotaBannerBusinessCode | null;
  providerLimitedMessage: string | null;
  modelName: string | null;
  /** 官方 Server MCP 提示专用：出问题的 MCP server 名，用于文案点名。 */
  mcpServerName: string | null;
  /** 官方 Server MCP 提示专用：产生该事实的 tool row，参与去重键。 */
  mcpNoticeRowId: number | null;
  /** 仅低额度提醒携带稳定桶周期键；不影响其他业务错误关闭。 */
  reminderKey?: string;
  /** 个人额度提醒仅会话内去重，不复用 Start 的持久化提醒。 */
  personalPeriodKey?: string;
  showCreditsCopy?: boolean;
  reminderExpiresAt?: number;
  /** 与桶有效性一致的快照时间，不能换算为设备时钟。 */
  reminderReferenceTime?: number;
  quotaPeriod?: string;
  remainingTokens: number | null;
  remainingPercent: number | null;
  dismissible: boolean;
  blocksSubmit: boolean;
  priority: number;
}

export const HIDDEN_SESSION_QUOTA_BANNER_STATE: SessionQuotaBannerState = {
  visible: false,
  kind: null,
  concurrentLimitBusinessCode: null,
  concurrentLimitReason: null,
  providerLimitedBusinessCode: null,
  providerLimitedMessage: null,
  modelName: null,
  mcpServerName: null,
  mcpNoticeRowId: null,
  remainingTokens: null,
  remainingPercent: null,
  dismissible: false,
  blocksSubmit: false,
  priority: 0,
};

function isGlmQuotaBannerProviderId(providerId: string): boolean {
  return (
    providerId === BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan ||
    providerId === BUILTIN_MODEL_PROVIDER_IDS.zaiStartPlan ||
    providerId === BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan ||
    providerId === BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan
  );
}

export function normalizeProviderLimitedBannerMessage(
  message: string | null | undefined,
): string | null {
  const normalizedMessage = message?.trim();
  if (!normalizedMessage) return null;
  const bracketParts = [...normalizedMessage.matchAll(/\[([^\]]*)\]/gu)].map(
    (match) => match[1]?.trim() ?? "",
  );
  return bracketParts.length >= 3 && bracketParts[1] ? bracketParts[1] : normalizedMessage;
}

/**
 * 额度业务错误保持原优先级；Start Plan 低额度按桶提醒，耗尽按全部有效桶判断。
 */
export function buildSessionQuotaBannerState(params: {
  activeProviderId: string | null;
  snapshot: UsageEntitlementSnapshot | null;
  modelId: string | null;
  credits?: CodingPlanCreditsSnapshot | null;
  creditsRolloutEnabled?: boolean;
  creditsScope?: string;
  serverQuotaExhausted?: boolean;
  isReminderHidden?: (key: string, referenceTime: number) => boolean;
  serverConcurrentLimited?: boolean;
  personalConcurrentLimited?: boolean;
  serverConcurrentLimitBusinessCode?: "3008" | "3009" | "3010";
  serverConcurrentLimitReason?: StartPlanConcurrentLimitBannerReason;
  serverProviderLimitedBusinessCode?: GlmQuotaBannerBusinessCode;
  serverProviderLimitedMessage?: string | null;
  /** 官方 Server MCP 在本次会话内被判定不可用的事实（来自 tool row 的结构化标识）。 */
  mcpUnavailableNotice?: McpUnavailableNotice | null;
}): SessionQuotaBannerState {
  const personal = params.snapshot;
  const activePersonal = Boolean(
    params.activeProviderId &&
    isIndividualCodingPlanModelProviderId(params.activeProviderId) &&
    personal?.provider?.id === params.activeProviderId &&
    personal.authenticated &&
    !personal.unavailableReason &&
    personal.context?.scope !== "team" &&
    personal.subscription?.details.length,
  );
  const balance = params.creditsRolloutEnabled === true ? params.credits?.balance : null;
  const balanceKnown = Boolean(
    balance && (balance.packageCount === 0 || balance.remainingPercent !== null),
  );
  // 只在余额已知时接管模型额度错误。关停或余额未知时保留平台原文和重置时间。
  const personalQuotaError =
    activePersonal &&
    balanceKnown &&
    (params.serverProviderLimitedBusinessCode === "1308" ||
      params.serverProviderLimitedBusinessCode === "1310");
  if (
    params.serverConcurrentLimited === true &&
    params.activeProviderId &&
    isStartPlanModelProviderId(params.activeProviderId)
  ) {
    return {
      visible: true,
      kind: "concurrent-limit",
      concurrentLimitBusinessCode: params.serverConcurrentLimitBusinessCode ?? null,
      concurrentLimitReason: params.serverConcurrentLimitReason ?? "initial-busy",
      providerLimitedBusinessCode: null,
      providerLimitedMessage: null,
      modelName: params.modelId,
      mcpServerName: null,
      mcpNoticeRowId: null,
      remainingTokens: null,
      remainingPercent: null,
      dismissible: true,
      blocksSubmit: false,
      priority: 60,
    };
  }

  if (
    params.serverQuotaExhausted === true &&
    params.activeProviderId &&
    isStartPlanModelProviderId(params.activeProviderId)
  ) {
    return {
      visible: true,
      kind: "daily-exhausted",
      concurrentLimitBusinessCode: null,
      concurrentLimitReason: null,
      providerLimitedBusinessCode: null,
      providerLimitedMessage: null,
      modelName: null,
      mcpServerName: null,
      mcpNoticeRowId: null,
      remainingTokens: null,
      remainingPercent: 0,
      dismissible: false,
      blocksSubmit: false,
      priority: 50,
    };
  }

  if (
    params.serverProviderLimitedBusinessCode &&
    !personalQuotaError &&
    params.activeProviderId &&
    isGlmQuotaBannerProviderId(params.activeProviderId)
  ) {
    return {
      visible: true,
      kind: "provider-limited",
      concurrentLimitBusinessCode: null,
      concurrentLimitReason: null,
      providerLimitedBusinessCode: params.serverProviderLimitedBusinessCode,
      providerLimitedMessage: normalizeProviderLimitedBannerMessage(
        params.serverProviderLimitedMessage,
      ),
      modelName: params.modelId,
      mcpServerName: null,
      mcpNoticeRowId: null,
      remainingTokens: null,
      remainingPercent: null,
      dismissible: true,
      blocksSubmit: false,
      priority: 45,
    };
  }

  // 官方 Server MCP 不可用（额度耗尽 / 无 Coding Plan）。
  //
  // 位置要求：必须在上面几条服务端业务错误之后（模型侧问题更紧急，不能被 MCP 提示挡住），
  // 且必须在下面那道 Start-Plan-only 早退之前——Coding Plan 会话一定命中那道早退，
  // 放在其后这条分支永远不会生效。
  if (params.mcpUnavailableNotice && !personalQuotaError) {
    const mcpQuotaExhausted = params.mcpUnavailableNotice.code === "quota_exceeded";
    return {
      visible: true,
      kind: mcpQuotaExhausted ? "mcp-quota-exhausted" : "mcp-plan-required",
      concurrentLimitBusinessCode: null,
      concurrentLimitReason: null,
      providerLimitedBusinessCode: null,
      providerLimitedMessage: null,
      modelName: null,
      mcpServerName: params.mcpUnavailableNotice.serverName,
      mcpNoticeRowId: params.mcpUnavailableNotice.rowId,
      remainingTokens: null,
      remainingPercent: null,
      dismissible: true,
      // MCP 不可用不影响模型对话，绝不阻断输入。
      blocksSubmit: false,
      priority: mcpQuotaExhausted ? 6 : 8,
    };
  }

  // 并发上限只压住个人套餐的额度引导。之前提前返回会让 MCP 提示在关闭错误后也无法出现。
  if (activePersonal && personal && !params.personalConcurrentLimited) {
    const limits = [
      findCodingPlanQuotaLimit(personal.quota?.limits, "TOKENS_LIMIT", 3, 5),
      findCodingPlanQuotaLimit(personal.quota?.limits, "TOKENS_LIMIT", 6),
    ];
    const candidates = limits
      .flatMap((limit) => {
        if (!limit || !Number.isFinite(limit.percentage)) return [];
        const remaining = Math.max(0, Math.min(100, 100 - limit.percentage!));
        return remaining <= 10 ? [{ limit, remaining }] : [];
      })
      .sort((a, b) => a.remaining - b.remaining);
    const candidate = personalQuotaError
      ? {
          limit: params.serverProviderLimitedBusinessCode === "1308" ? limits[0] : limits[1],
          remaining: 0,
        }
      : candidates[0];
    if (candidate) {
      const hasCredits = Boolean(
        balance && balance.packageCount > 0 && (balance.remainingPercent ?? 0) > 0,
      );
      return {
        ...HIDDEN_SESSION_QUOTA_BANNER_STATE,
        visible: true,
        kind:
          candidate.remaining === 0
            ? hasCredits
              ? "personal-credits"
              : "personal-exhausted"
            : "personal-low",
        remainingPercent: candidate.remaining,
        showCreditsCopy: balanceKnown,
        dismissible: true,
        priority: 30,
        personalPeriodKey: JSON.stringify([
          params.creditsScope,
          candidate.limit?.unit,
          candidate.limit?.nextResetTime ?? "current",
          candidate.remaining === 0 ? (hasCredits ? "credits" : "empty") : "low",
        ]),
      };
    }
  }

  if (
    !params.activeProviderId ||
    !isStartPlanModelProviderId(params.activeProviderId) ||
    params.snapshot?.provider?.id !== params.activeProviderId
  ) {
    return HIDDEN_SESSION_QUOTA_BANNER_STATE;
  }

  const referenceTime = params.snapshot.serverTime ?? params.snapshot.generatedAt;
  const buckets = getActiveModelBuckets(params.snapshot);
  if (allBucketsExhausted(buckets)) {
    return {
      ...HIDDEN_SESSION_QUOTA_BANNER_STATE,
      visible: true,
      kind: "daily-exhausted",
      remainingTokens: 0,
      remainingPercent: 0,
      priority: 50,
    };
  }
  const modelId = params.modelId?.trim() ?? "";
  const modelBuckets = modelId
    ? buckets.filter((bucket) => bucketMatchesModel(bucket, modelId))
    : [];
  const modelName =
    modelBuckets.flatMap((bucket) => bucket.usageDetails).find((detail) => detail.displayName)
      ?.displayName ?? modelId;
  if (allBucketsExhausted(modelBuckets)) {
    return {
      ...HIDDEN_SESSION_QUOTA_BANNER_STATE,
      visible: true,
      kind: "model-exhausted",
      modelName,
      remainingTokens: 0,
      remainingPercent: 0,
      priority: 40,
    };
  }
  for (const bucket of modelBuckets) {
    const ratio = bucketRemainingRatio(bucket);
    const key = bucketReminderKey(bucket);
    if (
      ratio === null ||
      ratio <= 0 ||
      ratio > 0.1 ||
      !key ||
      params.isReminderHidden?.(key, referenceTime)
    )
      continue;
    return {
      ...HIDDEN_SESSION_QUOTA_BANNER_STATE,
      visible: true,
      kind: "model-very-low",
      modelName,
      remainingTokens: bucket.remaining ?? null,
      remainingPercent: ratio * 100,
      reminderKey: key,
      reminderReferenceTime: referenceTime,
      reminderExpiresAt: Math.min(bucket.periodEnd!, bucket.nextResetTime ?? Infinity),
      quotaPeriod: bucket.period,
      dismissible: true,
      priority: 30,
    };
  }
  return HIDDEN_SESSION_QUOTA_BANNER_STATE;
}

export function buildSessionQuotaBannerDismissKey(
  state: SessionQuotaBannerState,
  serverErrorKey?: string | null,
): string | null {
  if (!state.visible || !state.kind) return null;
  if (state.reminderKey) return state.reminderKey;
  if (state.personalPeriodKey) return state.personalPeriodKey;
  return [
    state.kind,
    state.concurrentLimitBusinessCode ?? "",
    state.concurrentLimitReason ?? "",
    state.providerLimitedBusinessCode ?? "",
    state.providerLimitedMessage ?? "",
    state.modelName ?? "",
    // MCP 提示按 server + 具体调用去重：关闭一次后同一次调用不再弹，
    // 之后再有新的失败调用（新 rowId）会重新弹。
    state.mcpServerName ?? "",
    state.mcpNoticeRowId ?? "",
    state.remainingTokens ?? "",
    state.remainingPercent ?? "",
    state.blocksSubmit ? "blocked" : "unblocked",
    serverErrorKey ?? "",
  ].join(":");
}

export function resolveQuotaBannerUpgradeProviderId(providerId: string | null): string | null {
  return providerId;
}

/**
 * 该提示是否应该带升级入口。
 *
 * `mcp-quota-exhausted` 明确不带：今日额度用完只能等自然日重置，升级按钮会让用户以为
 * 花钱就能立刻继续，是误导。权益缺失（`mcp-plan-required`）才是升级能解决的问题。
 */
export function shouldOfferQuotaBannerUpgrade(kind: SessionQuotaBannerKind | null): boolean {
  return kind !== "mcp-quota-exhausted";
}

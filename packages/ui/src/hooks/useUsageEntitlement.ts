/* eslint-disable max-lines -- entitlement hook 集中处理缓存、共享 in-flight、轮询和 Team Plan 上下文，后续拆分需保持刷新策略一致。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isIndividualCodingPlanModelProviderId,
  resolveModelProviderFamilyIdByProviderId,
} from "@zcode/shared";
import type {
  UsageEntitlementSnapshot,
  CodingPlanCreditsSnapshot,
  ZCodeAccountAccess,
  ZCodeProviderAccountAccess,
} from "@zcode/shared";
import type { IUsageStatsService } from "@zcode/services";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useStableAccountAccess } from "@/hooks/useStableAccountAccess.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import { logger } from "@/logger.js";
import {
  readCachedUsageEntitlementSnapshot,
  writeCachedUsageEntitlementSnapshot,
} from "@/lib/usageEntitlementCache.js";
import {
  hasSharedEntitlementFailure,
  buildEntitlementFreshnessKey,
  beginSharedEntitlementRequest,
  publishSharedEntitlementSnapshot,
  readSharedEntitlementSnapshot,
  recordSharedEntitlementAccess,
  recordSharedEntitlementFailure,
  shouldDeferSharedEntitlementRefresh,
  shouldDeferSharedEntitlementAccess,
  shouldUseSharedEntitlementSnapshot,
  subscribeSharedEntitlementSnapshot,
  USAGE_ENTITLEMENT_ACCESS_REFRESH_MS,
  type UsageEntitlementRefreshReason,
  type UsageEntitlementRequestOptions,
} from "@/lib/usageEntitlementRefreshPolicy.js";

interface UsageEntitlementState {
  snapshot: UsageEntitlementSnapshot | null;
  loading: boolean;
  error: string | null;
}

const INITIAL_STATE: UsageEntitlementState = {
  snapshot: null,
  loading: false,
  error: null,
};

export interface CreditsPurchaseEligibility {
  canPurchase: boolean;
  unavailableReason:
    | "purchaseUnavailable"
    | "limit"
    | "purchaseIneligible"
    | "purchaseNoProducts"
    | "purchaseUnsupportedVersion"
    | null;
}

function resolveCreditsPurchaseReason(
  purchase: CodingPlanCreditsSnapshot["purchase"] | undefined,
): CreditsPurchaseEligibility["unavailableReason"] {
  if (!purchase) return "purchaseUnavailable";
  // 优先保留明确的月限额提示，避免其他资格条件同时不满足时两处入口给出不同解释。
  if (purchase.maxPurchaseNum <= 0) return "limit";
  if (!purchase.purchasable) return "purchaseIneligible";
  if (!purchase.hasProducts) return "purchaseNoProducts";
  if (!["V1", "V2", "V3"].includes(purchase.subscriptionVersion ?? "")) {
    return "purchaseUnsupportedVersion";
  }
  return null;
}

/** 加油包独立于持久化权益快照；仅当前账号的内存请求可以更新卡片。 */
export function useCodingPlanCredits(options: {
  preferredProviderId: string;
  scopeKey?: string;
  accountAccess?: ZCodeProviderAccountAccess | ZCodeAccountAccess;
  enabled: boolean;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.usageStatsService;
  const clientConfigService = services?.clientConfigService;
  const accountAccess = useStableAccountAccess(options.accountAccess);
  const authScope = useZCodeStoreWithDefault(
    (store) => (store.user ? `${store.user.id}:${store.authSessionSeq}` : "signed-out"),
    "unscoped",
  );
  const family = isIndividualCodingPlanModelProviderId(options.preferredProviderId)
    ? resolveModelProviderFamilyIdByProviderId(options.preferredProviderId)
    : null;
  const rolloutScope = useMemo(
    () => ({ clientConfigService, family, authScope, accountAccess }),
    [clientConfigService, family, authScope, accountAccess],
  );
  const currentRollout = useRef<typeof rolloutScope | null>(rolloutScope);
  currentRollout.current = rolloutScope;
  const [rollout, setRollout] = useState<{ scope: typeof rolloutScope; enabled: boolean } | null>(
    null,
  );
  const refreshRollout = useCallback(async (): Promise<boolean> => {
    const { clientConfigService, family, authScope, accountAccess } = rolloutScope;
    if (!clientConfigService || !family || !accountAccess || authScope === "signed-out")
      return false;
    // 国内登录关联到 BigModel 订阅后，仍以套餐家族为准。读取失败不能沿用旧的开启值下单。
    const snapshot = await clientConfigService
      .getSnapshot({ forceRefresh: true })
      .catch(() => null);
    if (currentRollout.current !== rolloutScope) return false;
    const enabled = snapshot?.codingPlanBoosterPack?.[family] === true;
    setRollout({ scope: rolloutScope, enabled });
    return enabled;
  }, [rolloutScope]);
  useEffect(() => {
    currentRollout.current = rolloutScope;
    void refreshRollout();
    return () => {
      if (currentRollout.current === rolloutScope) currentRollout.current = null;
    };
  }, [refreshRollout, rolloutScope]);
  const rolloutEnabled = rollout?.scope === rolloutScope && rollout.enabled;
  const enabled =
    rolloutEnabled &&
    options.enabled &&
    Boolean(service && accountAccess) &&
    authScope !== "signed-out";
  const scope = useMemo(
    () => ({
      service,
      accountAccess,
      authScope,
      enabled,
      preferredProviderId: options.preferredProviderId,
      scopeKey: options.scopeKey,
    }),
    [service, accountAccess, authScope, enabled, options.preferredProviderId, options.scopeKey],
  );
  const currentScope = useRef<object | null>(scope);
  currentScope.current = scope;
  const [state, setState] = useState<{
    scope: object;
    snapshot: CodingPlanCreditsSnapshot | null;
    loading: boolean;
  } | null>(null);
  const inFlight = useRef<{ scope: object; promise: Promise<void> } | null>(null);
  const refresh = useCallback((): Promise<void> => {
    if (!enabled || !service || !accountAccess || currentScope.current !== scope)
      return Promise.resolve();
    if (inFlight.current?.scope === scope) return inFlight.current.promise;
    setState((previous) => ({
      scope,
      snapshot: previous?.scope === scope ? previous.snapshot : null,
      loading: true,
    }));
    const promise = service
      .getCodingPlanCredits({
        preferredProviderId: options.preferredProviderId,
        accountAccess,
      })
      .then((snapshot) => {
        if (currentScope.current === scope) setState({ scope, snapshot, loading: false });
      })
      .catch(() => {
        if (currentScope.current === scope) {
          // 查询失败不能沿用旧余额冒充当前状态，也不能退回 0% 已用。
          setState({ scope, snapshot: null, loading: false });
          logger.warn("[CodingPlanCredits] 读取加油包失败", {
            providerId: options.preferredProviderId,
          });
        }
      })
      .finally(() => {
        if (inFlight.current?.promise === promise) inFlight.current = null;
      });
    inFlight.current = { scope, promise };
    return promise;
  }, [enabled, service, accountAccess, scope, options.preferredProviderId]);
  useEffect(() => {
    currentScope.current = scope;
    if (enabled) void refresh();
    const onFocus = () => {
      void refreshRollout().then((open) => {
        if (open) void refresh();
      });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      if (currentScope.current === scope) currentScope.current = null;
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled, refresh, refreshRollout, scope]);
  const visible = enabled && state?.scope === scope ? state : null;
  const loading = enabled && (!visible || visible.loading);
  const unavailableReason = resolveCreditsPurchaseReason(visible?.snapshot?.purchase);
  const purchaseEligibility: CreditsPurchaseEligibility = {
    canPurchase: enabled && unavailableReason === null,
    unavailableReason: enabled && !loading ? unavailableReason : null,
  };
  return {
    snapshot: visible?.snapshot ?? null,
    loading,
    refresh,
    rolloutEnabled,
    canOpenPurchase: refreshRollout,
    purchaseEligibility,
  };
}

export const USAGE_ENTITLEMENT_REFRESH_TIMEOUT_MS = 20_000;

export interface UsageEntitlementRefreshOptions {
  silent?: boolean;
  force?: boolean;
  reason?: UsageEntitlementRefreshReason;
}

const entitlementInflightRequests = new WeakMap<
  IUsageStatsService,
  Map<string, Promise<UsageEntitlementSnapshot>>
>();

function getSharedEntitlementSnapshot(params: {
  usageStatsService: IUsageStatsService;
  options: UsageEntitlementRequestOptions;
  requestKey: string;
}): Promise<UsageEntitlementSnapshot> {
  let serviceRequests = entitlementInflightRequests.get(params.usageStatsService);
  if (!serviceRequests) {
    serviceRequests = new Map();
    entitlementInflightRequests.set(params.usageStatsService, serviceRequests);
  }

  const requestKey = params.requestKey;
  const inflight = serviceRequests.get(requestKey);
  if (inflight) {
    return inflight;
  }

  // 侧栏、工具栏、设置页和 Usage 页会在启动/打开设置时同时读取同一份
  // Coding Plan entitlement。生产日志里同一分钟出现 12 个相同 quota RPC，直接拖慢 renderer。
  // 这里按服务实例 + 请求参数合并 in-flight 请求，保留各组件自己的状态更新语义。
  const upstreamRequest = params.usageStatsService.getEntitlementSnapshot({
    ...(params.options.invalidateBalanceCache ? { invalidateBalanceCache: true } : {}),
    includeSubscription: params.options.includeSubscription,
    preferredProviderId: params.options.preferredProviderId,
    accountAccess: params.options.accountAccess,
    allowDisabledPreferredProvider: params.options.allowDisabledPreferredProvider,
    requirePreferredProvider: params.options.requirePreferredProvider,
    allowEnvApiKey: params.options.allowEnvApiKey,
  });
  const request = withUsageEntitlementTimeout(upstreamRequest).finally(() => {
    if (serviceRequests.get(requestKey) !== request) {
      return;
    }
    serviceRequests.delete(requestKey);
    if (serviceRequests.size === 0) {
      entitlementInflightRequests.delete(params.usageStatsService);
    }
  });
  serviceRequests.set(requestKey, request);
  return request;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || String(error);
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) {
      return message;
    }
  }
  return String(error);
}

function createUsageEntitlementTimeoutError(timeoutMs: number): Error {
  return new Error(`usage_entitlement_request_timeout:${timeoutMs}`);
}

export function withUsageEntitlementTimeout<T>(
  request: Promise<T>,
  timeoutMs = USAGE_ENTITLEMENT_REFRESH_TIMEOUT_MS,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(createUsageEntitlementTimeoutError(timeoutMs));
    }, timeoutMs);
  });

  return Promise.race([request, timeout]).finally(() => {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  });
}

export interface UseUsageEntitlementOptions {
  enabled?: boolean;
  includeSubscription?: boolean;
  preferredProviderId?: string;
  accountAccess?: ZCodeProviderAccountAccess | ZCodeAccountAccess;
  allowDisabledPreferredProvider?: boolean;
  requirePreferredProvider?: boolean;
  allowEnvApiKey?: boolean;
  cacheKey?: string;
  /** 仅内存请求身份；不会创建或更改持久缓存。 */
  requestScopeKey?: string;
  refreshOnMount?: boolean;
  mountRefreshReason?: "initial" | "access";
}

export function useUsageEntitlement(options: UseUsageEntitlementOptions = {}) {
  const services = useOptionalBaseWorkspaceServices();
  return useUsageEntitlementWithService(services?.usageStatsService, options);
}

export function useUsageEntitlementWithService(
  usageStatsService: IUsageStatsService | undefined,
  options: UseUsageEntitlementOptions = {},
) {
  const [state, setState] = useState<UsageEntitlementState>(INITIAL_STATE);
  const requestVersionRef = useRef(0);
  const activeFreshnessKeyRef = useRef<string | null>(null);
  const latestSnapshotRef = useRef<UsageEntitlementSnapshot | null>(null);
  // Web/SSR 场景可能只渲染侧栏或设置入口，没有挂载 ServiceProvider。
  // 这里降级为空快照，避免 Usage banner 因服务上下文缺失阻断整棵 UI。
  const includeSubscription = options.includeSubscription ?? false;
  const preferredProviderId = options.preferredProviderId;
  // Provider Settings schema 每次解析会产生等值新对象，不能因引用变化重启权益请求。
  const accountAccess = useStableAccountAccess(options.accountAccess);
  const allowDisabledPreferredProvider = options.allowDisabledPreferredProvider === true;
  const requirePreferredProvider = options.requirePreferredProvider === true;
  const allowEnvApiKey = options.allowEnvApiKey;
  const authScope = useZCodeStoreWithDefault(
    (store) => (store.user ? `${store.user.id}:${store.authSessionSeq}` : "signed-out"),
    "unscoped",
  );
  const enabled =
    (options.enabled ?? true) && Boolean(usageStatsService) && authScope !== "signed-out";
  const suppliedCacheKey = options.cacheKey?.trim() ?? "";
  const freshnessCacheKey = `${authScope === "unscoped" ? suppliedCacheKey : `${suppliedCacheKey}:auth:${authScope}`}${options.requestScopeKey ? `:scope:${options.requestScopeKey}` : ""}`;
  // 保留空 cacheKey 的不落盘合同；账号隔离仍适用于共享请求和快照。
  const cacheKey = suppliedCacheKey ? freshnessCacheKey : "";
  const refreshOnMount = options.refreshOnMount ?? false;
  const mountRefreshReason = options.mountRefreshReason ?? "initial";
  const requestOptions = useMemo(
    () =>
      ({
        includeSubscription,
        preferredProviderId,
        accountAccess,
        allowDisabledPreferredProvider,
        requirePreferredProvider,
        allowEnvApiKey,
      }) satisfies UsageEntitlementRequestOptions,
    [
      allowDisabledPreferredProvider,
      accountAccess,
      allowEnvApiKey,
      includeSubscription,
      preferredProviderId,
      requirePreferredProvider,
    ],
  );
  const freshnessKey = useMemo(
    () =>
      buildEntitlementFreshnessKey({
        cacheKey: freshnessCacheKey,
        options: requestOptions,
      }),
    [freshnessCacheKey, requestOptions],
  );

  // 原因：effect 清理之前也可能收到旧回包；请求归属必须跟随渲染时的服务、身份和 enabled。
  const requestScope = useMemo(
    () => ({ usageStatsService, enabled, freshnessKey }),
    [usageStatsService, enabled, freshnessKey],
  );
  const currentRequestScope = useRef<object | null>(requestScope);
  currentRequestScope.current = requestScope;
  useEffect(() => {
    currentRequestScope.current = requestScope;
    return () => {
      if (currentRequestScope.current === requestScope) currentRequestScope.current = null;
    };
  }, [requestScope]);

  const refresh = useCallback(
    async (refreshOptions: UsageEntitlementRefreshOptions = {}) => {
      if (!enabled || !usageStatsService || currentRequestScope.current !== requestScope) {
        return;
      }
      const reason = refreshOptions.reason ?? "manual";
      const sharedSnapshot =
        refreshOptions.force === true
          ? null
          : reason === "initial"
            ? shouldUseSharedEntitlementSnapshot({
                freshnessKey,
                intervalMs: Number.POSITIVE_INFINITY,
                now: Date.now(),
                usageStatsService,
              })
            : reason === "access"
              ? shouldUseSharedEntitlementSnapshot({
                  freshnessKey,
                  // Context hover、套餐卡和 Usage 页打开会在短时间内
                  // 读取同一份额度。访问刷新必须共享一分钟窗口，避免反复 hover 放大 quota RPC。
                  intervalMs: USAGE_ENTITLEMENT_ACCESS_REFRESH_MS,
                  now: Date.now(),
                  usageStatsService,
                })
              : null;
      if (sharedSnapshot) {
        setState({
          snapshot: sharedSnapshot,
          loading: false,
          error: null,
        });
        latestSnapshotRef.current = sharedSnapshot;
        return;
      }
      if (
        refreshOptions.force !== true &&
        reason === "access" &&
        shouldDeferSharedEntitlementAccess({
          freshnessKey,
          now: Date.now(),
          usageStatsService,
        })
      ) {
        setState((current) => ({ ...current, loading: false }));
        return;
      }
      if (
        refreshOptions.force !== true &&
        (reason === "initial" || reason === "access") &&
        shouldDeferSharedEntitlementRefresh({
          freshnessKey,
          now: Date.now(),
          usageStatsService,
        })
      ) {
        setState((current) => ({
          ...current,
          loading: false,
        }));
        return;
      }

      const sharedRequest = beginSharedEntitlementRequest({
        usageStatsService,
        freshnessKey,
        invalidate: reason === "purchase",
      });
      const requestVersion = requestVersionRef.current + 1;
      requestVersionRef.current = requestVersion;
      if (reason === "access") {
        recordSharedEntitlementAccess({
          freshnessKey,
          now: Date.now(),
          usageStatsService,
        });
      }
      logger.debug("[useUsageEntitlement] 开始读取权益信息", {
        reason,
        includeSubscription: requestOptions.includeSubscription,
        preferredProviderId: requestOptions.preferredProviderId,
        accountAccess: requestOptions.accountAccess,
        cacheKey,
        freshnessKey,
      });
      setState((current) => ({
        snapshot: current.snapshot,
        // Plan Card 已有短 TTL 缓存时，进入 provider 只需要后台校正权益。
        // 继续把 loading 置 true 会让卡片从缓存态跳回 checking，用户每次进入都像重新加载。
        loading: refreshOptions.silent && current.snapshot ? false : true,
        error: null,
      }));

      try {
        const snapshot = await getSharedEntitlementSnapshot({
          usageStatsService,
          requestKey: sharedRequest.requestKey,
          options:
            reason === "purchase"
              ? { ...requestOptions, invalidateBalanceCache: true }
              : requestOptions,
        });
        if (
          currentRequestScope.current !== requestScope ||
          requestVersionRef.current !== requestVersion ||
          !sharedRequest.isCurrent()
        ) {
          return;
        }
        publishSharedEntitlementSnapshot({
          usageStatsService,
          freshnessKey,
          snapshot,
        });
        logger.debug("[useUsageEntitlement] 权益信息已更新", {
          reason,
          providerId: snapshot.provider?.id ?? null,
          scope: snapshot.context?.scope ?? null,
          organizationId: snapshot.context?.organizationId ?? null,
          projectId: snapshot.context?.projectId ?? null,
          cacheKey,
          freshnessKey,
        });
        latestSnapshotRef.current = snapshot;
        setState({
          snapshot,
          loading: false,
          error: null,
        });
        writeCachedUsageEntitlementSnapshot({ cacheKey, snapshot });
      } catch (error) {
        if (
          currentRequestScope.current !== requestScope ||
          requestVersionRef.current !== requestVersion ||
          !sharedRequest.isCurrent()
        ) {
          return;
        }
        recordSharedEntitlementFailure({
          usageStatsService,
          freshnessKey,
        });
        const message = getErrorMessage(error);
        logger.warn("[useUsageEntitlement] 读取权益信息失败", {
          includeSubscription: requestOptions.includeSubscription,
          error: message,
        });
        if (
          !latestSnapshotRef.current?.subscription?.details.length &&
          !(refreshOptions.silent && latestSnapshotRef.current)
        ) {
          latestSnapshotRef.current = null;
        }
        setState((current) => {
          if (
            current.snapshot &&
            (refreshOptions.silent || current.snapshot.subscription?.details.length)
          ) {
            return {
              // 后台刷新或已确认订阅的手动刷新失败时，保留上次成功结果。
              // 否则网络抖动会把 Plan Card 从可用状态打回空态/错误态。
              snapshot: current.snapshot,
              loading: false,
              error: message,
            };
          }
          return {
            // 切换 BigModel/Z.AI 后如果新 provider 查询失败，继续保留旧 snapshot 会让 banner/浮窗显示上一家供应商。
            // 出错时清空快照，避免用过期品牌和额度误导用户。
            snapshot: null,
            loading: false,
            error: message,
          };
        });
      }
    },
    [cacheKey, enabled, freshnessKey, requestOptions, usageStatsService, requestScope],
  );

  useEffect(() => {
    if (!enabled || !usageStatsService) {
      return;
    }
    return subscribeSharedEntitlementSnapshot({
      usageStatsService,
      freshnessKey,
      listener: (snapshot, error) => {
        if (currentRequestScope.current !== requestScope) return;
        latestSnapshotRef.current = snapshot;
        setState({
          snapshot,
          loading: false,
          error: error ?? null,
        });
      },
    });
  }, [enabled, freshnessKey, usageStatsService, requestScope]);

  useEffect(() => {
    if (!enabled) {
      setState({
        // Coding Plan 缺少 API Key 或切换供应商时会临时禁用查询。
        // 保留上一轮 snapshot 会让 UI 继续显示旧账号的套餐状态，并诱发无 key 的入口被误判为可查。
        snapshot: null,
        loading: false,
        error: null,
      });
      activeFreshnessKeyRef.current = null;
      latestSnapshotRef.current = null;
      return;
    }

    const freshnessKeyChanged = activeFreshnessKeyRef.current !== freshnessKey;
    if (freshnessKeyChanged) {
      // Team Plan 切换团队项目后，旧团队 active snapshot 会让 initial refresh
      // 被 freshness 策略跳过，设置页继续显示上一个团队的用量。freshness key 变化时必须
      // 先废掉旧请求和旧快照，再用新团队的缓存/共享快照启动刷新。
      requestVersionRef.current += 1;
      activeFreshnessKeyRef.current = freshnessKey;
      latestSnapshotRef.current = null;
      setState(INITIAL_STATE);
    }

    const cachedSnapshot = readCachedUsageEntitlementSnapshot({ cacheKey });
    const sharedSnapshot = usageStatsService
      ? readSharedEntitlementSnapshot({ usageStatsService, freshnessKey })
      : null;
    const initialSnapshot = sharedSnapshot ?? cachedSnapshot;
    if (initialSnapshot) {
      // Coding Plan 状态打开设置页时不必等待 quota 接口返回才变绿。
      // 先用同 provider 指纹下的短 TTL 缓存回显，再由 refresh 后台校正真实权益。
      setState({
        snapshot: initialSnapshot,
        loading: false,
        error:
          usageStatsService && hasSharedEntitlementFailure({ usageStatsService, freshnessKey })
            ? "usage_entitlement_refresh_failed"
            : null,
      });
      latestSnapshotRef.current = initialSnapshot;
    }

    if (refreshOnMount) {
      void refresh({
        silent: Boolean(initialSnapshot),
        force: mountRefreshReason === "initial" && !initialSnapshot,
        reason: mountRefreshReason,
      });
    }
  }, [
    cacheKey,
    enabled,
    freshnessKey,
    refresh,
    refreshOnMount,
    mountRefreshReason,
    usageStatsService,
  ]);

  return {
    snapshot: enabled && activeFreshnessKeyRef.current === freshnessKey ? state.snapshot : null,
    loading: enabled && state.loading,
    error: enabled && activeFreshnessKeyRef.current === freshnessKey ? state.error : null,
    refresh,
  };
}

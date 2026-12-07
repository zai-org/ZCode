import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";

import { forgetWorkspaceConversation } from "@/v4/workspaceConnectionRegistry.js";
import type { IDisposable } from "@zcode/rpc";
import type {
  IWindowControllerService,
  IZCodeTaskService,
  WindowHostTasksRemovedSignal,
} from "@zcode/services";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import {
  openFileManagerSidePane,
  navigateFileManagerSidePane,
  type FileManagerTarget,
} from "@/lib/workspaceSidePane.js";
/* eslint-disable max-lines */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BROWSER_VIEW_DRAFT_SESSION_ID, createUuid } from "@zcode/shared";
import type { EmbeddedBrowserOpenUrlRequest, IPlatformService } from "@zcode/shared";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
// 保活：side pane terminal 跨 workspace 会话上移到模块级 registry。
// 关闭 terminal tab 时必须显式 release，杀掉 PTY，避免常驻 registry 造成孤儿进程。
import { sidePaneTerminalSessionRegistry } from "@/terminal/sidePaneTerminalSessionRegistry.js";
import {
  buildTaskSidePaneMemoryKey,
  getSidePaneCollapsedPreference,
  readTaskSidePaneMemoryState,
  saveTaskSidePaneCollapsedPreference,
  saveTaskSidePaneMemoryState,
} from "@/lib/taskSidePaneMemory.js";
import {
  ensureSidePaneTab,
  closeSidePaneTab,
  closeSidePaneTabForScope,
  closeSidePaneTabs,
  isSidePaneTabOwnedByTask,
  isSidePaneTabVisibleInScope,
  closeGitSidePane,
  closeCodeViewerSidePane,
  openWhiteboardSidePane,
  openModelTrajectorySidePane,
  openTerminalSidePane,
  openSubagentSessionSidePane,
  openSubagentDirectorySidePane,
  openSelectionSideChatPane,
  openPlanDetailSidePane,
  openWorkflowRunSidePane,
  replaceWorkflowRunSidePane,
  openWorkflowRunDirectorySidePane,
  openWorkflowActorSessionSidePane,
  openWorkflowWorkspaceSidePane,
  openWorkflowArtifactSidePane,
  openAttachmentPreviewSidePane,
  activateDeveloperToolsSidePane,
  activateExtensionViewSidePane,
  moveAppScopedExtensionViewTabs,
  activateExtensionLogsSidePane,
  activatePluginMarketSidePane,
  activateNewTabSidePane,
  openBrowserSidePane,
  openBrowserPermissionsSidePane,
  openOrActivateBrowserSidePaneByUrl,
  findBrowserSidePaneTabByUrl,
  applyBrowserUseSidePaneEvent,
  applyBrowserUseSidePaneVisibilityEvent,
  applyBrowserTabResidencyEvent,
  BROWSER_USE_OPERATION_INDICATOR_DURATION_MS,
  openCodeViewerSidePane,
  openCodeViewerSidePanes,
  markCodeViewerFocusRequestApplied,
  activateGitSidePane,
  getActiveSidePaneTab,
  getVisibleSidePaneTabs,
  sidePaneOwnerKey,
  markBrowserUseSidePaneTabOperation,
  reorderSidePaneTab,
  resolveSidePaneScopeState,
  adoptDraftSidePaneTabs,
  restoreSidePaneTab,
  setActiveSidePaneTab,
  syncSubagentSessionSidePaneTabs,
  toggleBrowserSidePane,
  toggleGitSidePane,
  shouldCloseGitSidePaneOnToggle,
  updateBrowserSidePaneTab,
  stampSidePaneTabsOwnership,
  type BrowserSidePaneMetadata,
  type TreemappingSidePaneTab,
  type OpenScopedSubagentSideTabRequest,
  type OpenBackgroundBashSideTabRequest,
  openBackgroundBashSidePane,
  type OpenScopedSubagentDirectorySideTabRequest,
  type OpenSelectionSideChatRequest,
  type OpenScopedPlanDetailSideTabRequest,
  type OpenScopedWorkflowRunSideTabRequest,
  type OpenScopedWorkflowRunDirectorySideTabRequest,
  type OpenScopedWorkflowActorSessionSideTabRequest,
  type OpenScopedWorkflowArtifactSideTabRequest,
  type OpenScopedAttachmentPreviewSideTabRequest,
  type OpenScopedWorkflowWorkspaceSideTabRequest,
  type WorkspaceSidePaneState,
  type WorkspaceSidePaneTab,
} from "@/lib/workspaceSidePane.js";
import {
  buildPluginUiSidePaneTabId,
  openPluginUiSidePane,
  usePluginUiPaneTarget,
} from "@/plugin-ui/index.js";
import type { OpenPluginUiSideTabRequest } from "@/plugin-ui/contract.js";
import type { ExtensionViewSidePaneTab } from "@/extension-slots/contract.js";
import { buildFileViewerTab, useFileViewerRouter } from "@/extension-slots/index.js";
import {
  matchOfficeViewerSurfaceRoute,
  queueOfficeViewerPendingOpen,
  resolveOfficeViewerDocumentPath,
} from "@/plugin-ui/officeViewerOpen.js";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { areWorkspaceFilePathsEqual } from "@/workspace-file-tree/model.js";
import { logger } from "@/logger.js";
import { getPathLeaf, joinFilePath, toFileUrl } from "@/lib/path.js";
import { shouldOpenWorkflowArtifactInBrowser } from "@/lib/workflowArtifactOpen.js";
import { useWhiteboardStore } from "@/store/whiteboardStore.js";
import { useModelTrajectoryOpenBridge } from "@/hooks/useModelTrajectoryOpenBridge.js";
import { useServices } from "@/hooks/useServices.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { clearSelectionSideChat } from "@/lib/selectionSideChatRuntime.js";
import { clearConversationSelectionReferenceScope } from "@/lib/conversationSelectionReference.js";
import {
  resolveWorkspaceServicesForTarget,
  useBaseWorkspaceServices,
} from "@/hooks/useWorkspaceServices.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";

/**
 * 任务归档或删除后的实时信号。桌面由 Window Host Controller 给出覆盖所有工作区的准确 taskIds；
 * Web 没有 Controller，退回当前工作区的 `task_archived` / `task_deleted` 事件。
 * 永久删除凭据会在监听注册后补发，不能依赖它与列表快照的先后顺序。
 */
function subscribeTasksRemoved(
  params: {
    windowControllerService?: IWindowControllerService;
    zcodeTaskService?: IZCodeTaskService;
    workspacePath: string;
    workspaceIdentity?: string;
  },
  listener: (signal: WindowHostTasksRemovedSignal) => void,
): IDisposable | undefined {
  if (params.windowControllerService) {
    return params.windowControllerService.onDynamicTasksRemovedSignal()(listener);
  }
  return params.zcodeTaskService?.onDynamicWorkspaceEvent({
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
  })((event) => {
    if (
      event.type !== "workspace_task_list_changed" ||
      (event.reason !== "task_archived" && event.reason !== "task_deleted") ||
      !event.taskId
    ) {
      return;
    }
    listener({
      workspacePath: event.workspacePath,
      ...(event.workspaceIdentity ? { workspaceIdentity: event.workspaceIdentity } : {}),
      taskIds: [event.taskId],
    });
  });
}

export interface BrowserNavigationRequest {
  id: string;
  targetTabId: string;
  url: string;
}

function isAgentOpenedBrowserPopup(payload: EmbeddedBrowserOpenUrlRequest): boolean {
  // human webview 的 owner 使用 unclaimed-iab；legacy-iab 与 iab:<uuid> 都是 Agent
  // 控制上下文。sourceTabId 还可避免把普通外链/终端链接误判为模型 popup。
  return Boolean(payload.sourceTabId && payload.browserId && payload.browserId !== "unclaimed-iab");
}

export interface RecentClosedSidePaneTab {
  tab: WorkspaceSidePaneTab;
  closedAt: number;
}

const RECENT_CLOSED_SIDE_PANE_TAB_LIMIT = 8;

function createTerminalSidePaneTitle(
  current: WorkspaceSidePaneState | null,
  workspaceAbsPath: string,
): string {
  const baseTitle = getPathLeaf(workspaceAbsPath) || "Terminal";
  const usedTitles = new Set(
    current?.tabs
      .filter((tab) => tab.type === "terminal")
      .map((tab) => tab.title.trim())
      .filter(Boolean) ?? [],
  );

  if (!usedTitles.has(baseTitle)) {
    return baseTitle;
  }

  for (let index = 2; ; index += 1) {
    const candidate = `${baseTitle} ${index}`;
    if (!usedTitles.has(candidate)) {
      return candidate;
    }
  }
}

export function useAppPanels(options: {
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string | null;
  activeTaskId: string | null;
  /** 草稿态与正式任务共用稳定 id，作为侧栏对话隔离边界。 */
  sidePaneOwnerId: string | null;
  isDesktop?: boolean;
  /**
   * 展示语义：视图当前是否呈现给用户（设置页覆盖时为 false）。
   * 本 hook 刻意不消费它——Browser View 事件是 main 侧权威转发，订阅不能受可见性影响，
   * 详见下方订阅 effect 的时序约束注释。
   * 入参保留的唯一理由是回归护栏：useAppPanelsBrowserViewLifecycle 的四条用例靠传 false 表达
   * “设置页覆盖中”，一旦有人把可见性重新写回订阅条件，这些用例会立即失败。删掉入参，
   * 那层保护也就跟着消失了。
   */
  isWorkspaceVisible?: boolean;
  supportsEmbeddedBrowser?: boolean;
  defaultWhiteboardNamePrefix: string;
  platform?: Pick<
    IPlatformService,
    | "onOpenBrowserUrl"
    | "onBrowserViewReady"
    | "onBrowserViewOperation"
    | "onBrowserViewVisibility"
    | "onBrowserViewCloseTab"
    | "onBrowserViewSuspend"
    | "onBrowserViewRestore"
    | "browserViewCloseTab"
    | "browserViewEnsureResident"
    | "browserViewPromoteDraftTabs"
  >;
}) {
  const {
    workspaceAbsPath,
    workspaceIdentity,
    workspaceRemoteSessionId,
    activeTaskId,
    sidePaneOwnerId,
    isDesktop,
    supportsEmbeddedBrowser: explicitSupportsEmbeddedBrowser,
    defaultWhiteboardNamePrefix,
    platform,
  } = options;
  const supportsEmbeddedBrowser = explicitSupportsEmbeddedBrowser ?? Boolean(isDesktop);
  const activeWorkspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
  const pluginUiTarget = usePluginUiPaneTarget({
    workspacePath: workspaceAbsPath,
    workspaceIdentity,
    remoteSessionId: workspaceRemoteSessionId ?? undefined,
    sessionId: activeTaskId,
  });
  const pluginUiWorkspaceKey =
    pluginUiTarget.workspaceIdentity?.trim() || pluginUiTarget.workspacePath;
  const pluginUiScopeRef = useRef({
    pluginUiSessionId: pluginUiTarget.sessionId,
    pluginUiWorkspaceKey,
  });
  pluginUiScopeRef.current = { pluginUiSessionId: pluginUiTarget.sessionId, pluginUiWorkspaceKey };
  const services = useServices();
  const { zcodeAgentService, zcodeSessionService } = services;
  // 插件声明的文件查看器（file.viewer）：只在调用时读静态表，不随贡献表增量重渲染。
  const routeFileViewer = useFileViewerRouter({
    workspacePath: workspaceAbsPath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  });
  const optionalPlatform = useOptionalPlatform();
  const { windowControllerService, zcodeTaskService } = useBaseWorkspaceServices();
  const isOfficeMode = useIsOfficeMode();
  const sidePaneMemoryKey = useMemo(
    () =>
      buildTaskSidePaneMemoryKey({
        workspacePath: workspaceAbsPath,
        workspaceIdentity,
        taskId: activeTaskId,
      }),
    [activeTaskId, workspaceAbsPath, workspaceIdentity],
  );
  const initialSidePaneMemoryState = readTaskSidePaneMemoryState(sidePaneMemoryKey);

  // 修复说明：之前终端区域被固定写死在 <main> 底部，页面一进入就会直接挂载 Terminal，
  // 不仅默认占用高度，还会立刻创建终端会话。这里改成显式开关，默认关闭，
  // 只有用户主动点击后才渲染 Terminal，这样就不会出现"terminal 不用默认打开"的问题。
  const [isTerminalOpen, setIsTerminalOpen] = useState(false);
  // 修复说明：右侧共享面板（browser / code-viewer）需要默认关闭。
  // 否则一进工作区就会先占住主会话空间，和"只在用户主动查看时再展开"的预期相反。
  const [sidePaneState, setSidePaneState] = useState<WorkspaceSidePaneState | null>(
    initialSidePaneMemoryState.sidePaneState,
  );
  const [isSidePaneCollapsed, setIsSidePaneCollapsedState] = useState(
    getSidePaneCollapsedPreference(initialSidePaneMemoryState, sidePaneOwnerId) ??
      initialSidePaneMemoryState.isSidePaneCollapsed,
  );
  // 交互说明：侧栏显隐按钮放在 App 外层，而不是 Sidebar 内部。
  // 这样即使侧栏被隐藏，入口也仍然留在左上角，不会出现"收起后没有地方再展开"的问题；
  // 同时这里统一处理 macOS 红绿灯安全区，避免按钮和系统窗口控件重叠。
  const [isSidebarVisible, setIsSidebarVisible] = useState(true);
  const [browserNavigationRequest, setBrowserNavigationRequest] =
    useState<BrowserNavigationRequest | null>(null);
  const [allRecentClosedSidePaneTabs, setAllRecentClosedSidePaneTabs] = useState<
    RecentClosedSidePaneTab[]
  >([]);
  const lastActiveSubagentTabByRootRef = useRef<Map<string, string>>(new Map());
  const sidePaneOwnerIdRef = useRef(sidePaneOwnerId);
  sidePaneOwnerIdRef.current = sidePaneOwnerId;
  const activeWorkspaceKeyRef = useRef(activeWorkspaceKey);
  activeWorkspaceKeyRef.current = activeWorkspaceKey;
  const activeTabByOwnerRef = useRef<Map<string, string>>(new Map());
  const pendingDraftPromotionRef = useRef<string | null>(null);
  const draftPromotionTransportRef = useRef({ platform, workspaceRemoteSessionId });
  draftPromotionTransportRef.current = { platform, workspaceRemoteSessionId };
  const hasSyncedSidePaneScopeRef = useRef(false);
  const previousSidePaneScopeRef = useRef({
    workspaceKey: activeWorkspaceKey,
    ownerTaskId: sidePaneOwnerId,
  });
  const activeSidePaneMemoryKeyRef = useRef<string | null>(sidePaneMemoryKey);
  const latestSidePaneMemoryRef = useRef({
    sidePaneState,
    isSidePaneCollapsed,
  });
  latestSidePaneMemoryRef.current = {
    sidePaneState,
    isSidePaneCollapsed,
  };

  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    // 关闭等异步操作可能晚于 App 重挂；同步撤销旧实例，避免旧快照覆盖新实例的标签和折叠态。
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 折叠态参与同一批事件的后续决策，统一同步 ref，避免 React 提交前读到旧值。
  const setIsSidePaneCollapsed = useCallback((value: boolean | ((current: boolean) => boolean)) => {
    if (!mountedRef.current) return;
    const next =
      typeof value === "function"
        ? value(latestSidePaneMemoryRef.current.isSidePaneCollapsed)
        : value;
    latestSidePaneMemoryRef.current.isSidePaneCollapsed = next;
    saveTaskSidePaneMemoryState(activeSidePaneMemoryKeyRef.current, {
      isSidePaneCollapsed: next,
    });
    setIsSidePaneCollapsedState(next);
  }, []);

  const currentSidePaneScope = useCallback(
    () => ({
      workspaceKey: activeWorkspaceKeyRef.current,
      ownerTaskId: sidePaneOwnerIdRef.current,
      ...pluginUiScopeRef.current,
    }),
    [],
  );

  const revealSidePaneForCurrentOwner = useCallback(() => {
    setIsSidePaneCollapsed(false);
    saveTaskSidePaneCollapsedPreference(
      activeSidePaneMemoryKeyRef.current,
      sidePaneOwnerIdRef.current,
      false,
    );
  }, []);

  const commitSidePaneState = useCallback(
    (updater: (current: WorkspaceSidePaneState | null) => WorkspaceSidePaneState | null) => {
      if (!mountedRef.current) return latestSidePaneMemoryRef.current.sidePaneState;
      const next = updater(latestSidePaneMemoryRef.current.sidePaneState);
      // 关闭末标签必须收敛到收起态；在此补建入口会让 Cmd/Ctrl+W 永远关闭不完。
      // 仅显式展开空面板时创建 new-tab，后台关闭也不能重新展开面板。
      if (getVisibleSidePaneTabs(next?.tabs ?? [], currentSidePaneScope()).length === 0) {
        setIsSidePaneCollapsed(true);
      }
      // 普通侧栏交互和 BrowserView IPC 可在同一 React batch 内相邻到达。
      // 若只有 BrowserView 更新同步 ref，后到的具体值会覆盖尚未提交的打开、激活或排序更新。
      // 所有侧栏写入口统一先提交 canonical ref，保证交互与 lifecycle 严格按接收顺序合并。
      latestSidePaneMemoryRef.current = {
        ...latestSidePaneMemoryRef.current,
        sidePaneState: next,
      };
      // bridge 换代时，新组件先 render，旧组件后 cleanup；等卸载才保存会让新实例读到旧标签，
      // 留下仍存活却失去入口的 PTY。状态提交时同步写入既有 memory，使重挂读取同一份已提交状态。
      saveTaskSidePaneMemoryState(
        activeSidePaneMemoryKeyRef.current,
        latestSidePaneMemoryRef.current,
      );
      setSidePaneState(next);
      return next;
    },
    [currentSidePaneScope],
  );

  const commitOpenedSidePaneState = useCallback(
    (updater: (current: WorkspaceSidePaneState | null) => WorkspaceSidePaneState | null) => {
      commitSidePaneState((current) => {
        const next = stampSidePaneTabsOwnership(updater(current), {
          ownerTaskId: sidePaneOwnerIdRef.current,
          workspaceKey: activeWorkspaceKeyRef.current,
          remoteSessionId: workspaceRemoteSessionId ?? null,
        });
        const launcher = getActiveSidePaneTab(current);
        const opened = getActiveSidePaneTab(next);
        const scope = currentSidePaneScope();
        // 新标签页被内容替换，保留原位置；后台或其他对话的打开事件不能消费当前入口。
        // 插件市场保留返回入口，不属于在新标签页内启动的工具。
        if (
          !next ||
          launcher?.type !== "new-tab" ||
          !opened ||
          opened.type === "new-tab" ||
          opened.type === "plugin-market" ||
          !isSidePaneTabVisibleInScope(launcher, scope) ||
          !isSidePaneTabVisibleInScope(opened, scope)
        )
          return next;
        const alreadyOpen = current?.tabs.some((tab) => tab.id === opened.id);
        return {
          ...next,
          tabs: alreadyOpen
            ? next.tabs.filter((tab) => tab.id !== launcher.id)
            : next.tabs.flatMap((tab) =>
                tab.id === launcher.id ? [opened] : tab.id === opened.id ? [] : [tab],
              ),
        };
      });
    },
    [commitSidePaneState, currentSidePaneScope, workspaceRemoteSessionId],
  );

  useEffect(() => {
    const previousKey = activeSidePaneMemoryKeyRef.current;
    if (previousKey === sidePaneMemoryKey) {
      return;
    }

    // tabs/折叠态已在提交时保存，切换只恢复目标 workspace，不再用旧组件快照覆盖 memory。
    // 同一 workspace 内切换 task 不应该影响 side pane，所以 key 已经不再按 task 维度切分。
    const restored = readTaskSidePaneMemoryState(sidePaneMemoryKey);
    // app 作用域的扩展视图标签（docs/plugins/extension-host.md §18.1 H5）跟着当前工作区走：
    // 从旧工作区的记录移走、接到新工作区，标签 id 不变，内容不卸载，实例不重建。
    const moved = moveAppScopedExtensionViewTabs(
      latestSidePaneMemoryRef.current.sidePaneState,
      restored.sidePaneState,
      activeWorkspaceKeyRef.current,
    );
    if (moved) {
      saveTaskSidePaneMemoryState(previousKey, { sidePaneState: moved.previous });
      logger.info(
        `[App] 右侧面板 app 视图标签随工作区移动 count=${(moved.next?.tabs.length ?? 0) - (restored.sidePaneState?.tabs.length ?? 0)}`,
      );
    }
    activeSidePaneMemoryKeyRef.current = sidePaneMemoryKey;
    const collapsed =
      getSidePaneCollapsedPreference(restored, sidePaneOwnerIdRef.current) ??
      restored.isSidePaneCollapsed;
    setIsSidePaneCollapsed(collapsed);
    commitSidePaneState(() => (moved ? moved.next : restored.sidePaneState));
  }, [commitSidePaneState, sidePaneMemoryKey]);

  const markSidePaneDraftPromotion = useCallback((sessionId: string) => {
    pendingDraftPromotionRef.current = sessionId;
  }, []);

  useEffect(() => {
    const previousScope = previousSidePaneScopeRef.current;
    previousSidePaneScopeRef.current = {
      workspaceKey: activeWorkspaceKey,
      ownerTaskId: sidePaneOwnerId,
    };
    // Bug 根因（MPS01）：草稿 runtime 的插件 session id 在草稿创建后约 1s 才到达，
    // 本 effect 因 pluginUiTarget 变化重跑时把它当成“重新进入草稿”，按默认规则收起了用户
    // 刚在草稿里打开的文件树。只有首次同步或 workspace/owner 变化才算进入 scope；
    // 草稿内仅插件 scope 变化时只重选活动 tab，展开/收起保持当前值。
    const enteredScope =
      !hasSyncedSidePaneScopeRef.current ||
      previousScope.ownerTaskId !== sidePaneOwnerId ||
      previousScope.workspaceKey !== activeWorkspaceKey;
    hasSyncedSidePaneScopeRef.current = true;
    const promotedSessionId = pendingDraftPromotionRef.current;
    if (previousScope.ownerTaskId !== sidePaneOwnerId) {
      pendingDraftPromotionRef.current = null;
    }
    // Bug 根因：草稿里打开的 tab 归属冻结为草稿，首发后 owner 切到新任务，这些 tab 不可见、
    // 侧栏随之收起，用户看到“发送就关掉浏览器”。只在草稿首发提交标记的那次 owner 变化里迁移。
    const adoptionSessionId =
      promotedSessionId !== null &&
      sidePaneOwnerId === promotedSessionId &&
      previousScope.ownerTaskId === null &&
      previousScope.workspaceKey === activeWorkspaceKey
        ? promotedSessionId
        : null;
    let adoptedTabs: WorkspaceSidePaneTab[] = [];
    const draftCollapsed = latestSidePaneMemoryRef.current.isSidePaneCollapsed;
    commitSidePaneState((current) => {
      let next = current;
      let draftPreferredTabId: string | undefined;
      if (adoptionSessionId) {
        const adopted = adoptDraftSidePaneTabs(current, {
          workspaceKey: activeWorkspaceKey,
          ownerTaskId: adoptionSessionId,
        });
        next = adopted.sidePaneState;
        adoptedTabs = adopted.adoptedTabs;
        draftPreferredTabId = activeTabByOwnerRef.current.get(`${activeWorkspaceKey}::__draft__`);
      }
      const scopeKey = `${activeWorkspaceKey}::${sidePaneOwnerId ?? "__draft__"}`;
      const preferredTabId =
        draftPreferredTabId ??
        activeTabByOwnerRef.current.get(scopeKey) ??
        (activeTaskId ? lastActiveSubagentTabByRootRef.current.get(activeTaskId) : undefined);
      // Bug 根因：首发迁移后固定写入“展开”偏好，新任务又没有自己的偏好，草稿里收起的 tab
      // 一发送就弹开。首发时新任务改为继承草稿当时的折叠态，有可见 tab 才写成新任务的偏好。
      const collapsedPreference = adoptionSessionId
        ? draftCollapsed
        : getSidePaneCollapsedPreference(
            readTaskSidePaneMemoryState(activeSidePaneMemoryKeyRef.current),
            sidePaneOwnerId,
          );
      const resolved = resolveSidePaneScopeState(
        next,
        {
          workspaceKey: activeWorkspaceKey,
          ownerTaskId: sidePaneOwnerId,
          ...pluginUiScopeRef.current,
        },
        preferredTabId,
        collapsedPreference,
      );
      if (adoptionSessionId && resolved.sidePaneState?.activeTabId) {
        saveTaskSidePaneCollapsedPreference(
          activeSidePaneMemoryKeyRef.current,
          sidePaneOwnerId,
          draftCollapsed,
        );
      }
      // 只豁免“草稿默认收起”这一条：其余情况（无可见 tab、插件面板、已有任务）仍按 resolved。
      const activeTab = getActiveSidePaneTab(resolved.sidePaneState);
      const keepDraftCollapsed =
        !enteredScope &&
        sidePaneOwnerId === null &&
        Boolean(resolved.sidePaneState?.activeTabId) &&
        activeTab?.type !== "plugin-ui";
      const isSidePaneCollapsed = keepDraftCollapsed
        ? latestSidePaneMemoryRef.current.isSidePaneCollapsed
        : resolved.isSidePaneCollapsed;
      setIsSidePaneCollapsed(isSidePaneCollapsed);
      logger.debug("[App] 同步对话右侧面板 scope", {
        activeTabId: resolved.sidePaneState?.activeTabId ?? null,
        activeTaskId,
        adoptedDraftTabIds: adoptedTabs.map((tab) => tab.id),
        enteredScope,
        isSidePaneCollapsed,
        ownerTaskId: sidePaneOwnerId,
        preferredTabId: preferredTabId ?? null,
        workspaceKey: activeWorkspaceKey,
      });
      return resolved.sidePaneState;
    });
    const transport = draftPromotionTransportRef.current;
    const promoteDraftTabs = transport.platform?.browserViewPromoteDraftTabs;
    if (!adoptionSessionId || !promoteDraftTabs) return;
    // main 的 human tab owner 在 attach 时冻结为 unscoped；必须在新 sessionId 的 attach/residency
    // 发出前升级，否则 session-mismatch 会让 tab 关不掉。同一 frame 的 IPC 按序处理。
    for (const tab of adoptedTabs) {
      if (tab.type !== "browser") continue;
      const remoteSessionId =
        tab.remoteSessionId ?? transport.workspaceRemoteSessionId ?? undefined;
      void promoteDraftTabs({
        tabIds: [tab.id],
        workspaceKey: tab.workspaceKey ?? activeWorkspaceKey,
        ...(remoteSessionId ? { remoteSessionId } : {}),
        sessionId: adoptionSessionId,
      }).catch((error: unknown) => {
        logger.warn("[App] 草稿浏览器标签升级 owner 失败", {
          error: error instanceof Error ? error.message : String(error),
          from: BROWSER_VIEW_DRAFT_SESSION_ID,
          sessionId: adoptionSessionId,
          tabId: tab.id,
        });
      });
    }
  }, [
    activeTaskId,
    activeWorkspaceKey,
    commitSidePaneState,
    sidePaneOwnerId,
    pluginUiTarget.sessionId,
    pluginUiWorkspaceKey,
  ]);

  const pendingFileManagerTarget = useOptionalTabStore((state) => state.pendingFileManagerTarget);
  const requestFileManager = useOptionalTabStore((state) => state.requestFileManager);
  const consumeFileManager = useOptionalTabStore((state) => state.consumeFileManager);
  const handleOpenFileManager = useCallback(
    (target?: FileManagerTarget) => {
      if (
        target &&
        !target.temporaryExternalDirectory &&
        (target.workspaceIdentity?.trim() || target.workspacePath) !== activeWorkspaceKeyRef.current
      ) {
        requestFileManager(target);
        return;
      }
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) =>
        openFileManagerSidePane(
          current,
          target ?? {
            workspacePath: workspaceAbsPath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
          },
        ),
      );
    },
    [
      requestFileManager,
      commitOpenedSidePaneState,
      revealSidePaneForCurrentOwner,
      workspaceAbsPath,
      workspaceIdentity,
      workspaceRemoteSessionId,
    ],
  );

  useEffect(() => {
    if (!pendingFileManagerTarget) return;
    const targetKey =
      pendingFileManagerTarget.workspaceIdentity?.trim() || pendingFileManagerTarget.workspacePath;
    if (targetKey !== activeWorkspaceKey) return;
    // 必须在本 hook 恢复目标 workspace 的 pane memory 和 owner 之后消费，不能由子 Shell effect 抢先写入旧桶。
    if (!consumeFileManager(pendingFileManagerTarget)) return;
    logger.debug("[FileManager] 在目标工作区打开目录", {
      workspaceKey: targetKey,
      ownerTaskId: sidePaneOwnerIdRef.current,
    });
    handleOpenFileManager(pendingFileManagerTarget);
  }, [pendingFileManagerTarget, activeWorkspaceKey, consumeFileManager, handleOpenFileManager]);

  // 扩展视图标签（docs/plugins/extension-host.md §8、§16.5）：启动页条目、能力 views.open 与
  // file.viewer 的 view 查看器共用这一个入口。
  const handleOpenExtensionView = useCallback(
    (tab: ExtensionViewSidePaneTab) => {
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => activateExtensionViewSidePane(current, tab));
      logger.info(`[App] 打开右侧面板 mode=extension-view view=${tab.viewId}`);
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  // 扩展日志标签（docs/plugins/extension-host.md §16.8）：启动页「扩展日志」一行与命令中心共用。
  const handleOpenExtensionLogs = useCallback(() => {
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState(activateExtensionLogsSidePane);
    logger.info("[App] 打开右侧面板 mode=extension-logs");
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner]);

  /**
   * `.xlsx` 分流：内置查看面板可用时改开 spreadsheets 面板 tab 并注入待开文档，
   * 能力门不过或后续失败时经 fallback 回到 Preview Pane 旧链路（docs/ui/office-file-preview.md 入口路由）。
   * 插件查看器（file.viewer，docs/plugins/extension-host.md §16.5）排在 `.xlsx` 常量之后、内置预览之前：
   * view 打开每个文件一个扩展视图标签；surface 沿用下面同一个面板流程（open_document）。
   * 返回 true 表示本次打开已被接管；同步门通过即接管，异步失败才调 fallback。
   */
  const routeOfficeViewerFile = useCallback(
    (source: CodeViewerSource, fallback: () => void): boolean => {
      if (source.type !== "file" || !source.path) return false;
      // 1. 内置 `.xlsx` 常量先查，行为不变；2. 再查插件声明。
      const officeRoute = matchOfficeViewerSurfaceRoute(source.path);
      const pluginRoute = officeRoute ? null : routeFileViewer(source.path);
      if (!officeRoute && !pluginRoute) return false;
      const sessionId = pluginUiTarget.sessionId;
      const bridge = services.pluginUiBridgeService;
      // source 自带归属优先：文件链接可指向其他 workspace，旧链路按 source 归属读取文件；
      // 面板与其 MCP server、pane session 都绑定当前工作区，source 属于其他 workspace
      // （哪怕本地）时无法正确寻址，必须回退旧链路，不能把外部路径映射进当前工作区。
      // 身份继承语义对齐旧链路（AnimatedSidePanePanel 的 code-viewer services 解析）：
      // source 显式带工作区根时身份不继承当前工作区——身份可选，缺失时以根路径为身份；
      // 否则身份缺失的跨工作区 source 会通过归属检查，把别的根下的同名文件映射进当前工作区。
      const sourceHasOwnWorkspace = source.workspacePath !== undefined;
      const sourceWorkspaceIdentity = sourceHasOwnWorkspace
        ? source.workspaceIdentity
        : (source.workspaceIdentity ?? workspaceIdentity);
      const sourceRemoteSessionId = source.workspaceRemoteSessionId ?? workspaceRemoteSessionId;
      const sourceWorkspaceKey =
        sourceWorkspaceIdentity?.trim() || (source.workspacePath ?? workspaceAbsPath);
      const shellWorkspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
      const sourceInLocalShellWorkspace =
        (!source.workspacePath ||
          areWorkspaceFilePathsEqual(source.workspacePath, workspaceAbsPath)) &&
        sourceWorkspaceKey === shellWorkspaceKey &&
        !sourceRemoteSessionId &&
        !workspaceRemoteSessionId &&
        !isRemoteWorkspaceIdentity(sourceWorkspaceIdentity ?? "");
      // 插件查看器只对本机工作区的文件生效（§16.5）；view 查看器不需要会话。
      if (!sourceInLocalShellWorkspace || !optionalPlatform?.pluginSandbox) return false;
      // 严格相对化：工作区外 / 越界路径返回 null 并回退，绝不退化成文件名
      //（open_document 以当前工作区为根解析，文件名会静默打开同名的另一份文件）。
      const relativePath = resolveOfficeViewerDocumentPath({
        workspacePath: source.workspacePath ?? workspaceAbsPath,
        filePath: source.path,
      });
      if (!relativePath) return false;
      if (pluginRoute?.target.kind === "view") {
        if (!pluginRoute.view) return false;
        logger.lifecycle.info("[extension-slots] file viewer routed", {
          itemId: pluginRoute.itemId,
          target: "view",
          path: relativePath,
        });
        handleOpenExtensionView(
          buildFileViewerTab(pluginRoute.view, {
            path: relativePath,
            workspace: {
              workspacePath: workspaceAbsPath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
            },
          }),
        );
        return true;
      }
      const route = officeRoute ?? {
        pluginId: pluginRoute!.pluginId,
        surfaceId: pluginRoute!.target.id,
      };
      if (!sessionId || !bridge) return false;
      if (pluginRoute) {
        logger.lifecycle.info("[extension-slots] file viewer routed", {
          itemId: pluginRoute.itemId,
          target: "surface",
          path: relativePath,
        });
      }
      void (async () => {
        try {
          const surfaces = await bridge.listSurfaces({
            workspacePath: workspaceAbsPath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
          });
          const surface =
            surfaces.find(
              (item) => item.pluginId === route.pluginId && item.id === route.surfaceId,
            ) ?? null;
          if (!surface) throw new Error(`office viewer surface not found: ${route.surfaceId}`);
          const request: OpenPluginUiSideTabRequest = {
            parentSessionId: sessionId,
            surfaceId: surface.id,
            serverName: surface.server,
            pluginId: surface.pluginId,
            resourceUri: surface.resourceUri,
            instanceId: `file:${relativePath}`,
            title: source.title || getPathLeaf(source.path),
            workspacePath: workspaceAbsPath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            remoteSessionId: workspaceRemoteSessionId ?? null,
          };
          // 每个文件一个实例 tab：不同文件并存互不覆盖，同一文件按确定的 tab id 去重聚焦。
          revealSidePaneForCurrentOwner();
          commitOpenedSidePaneState((current) =>
            openPluginUiSidePane(current, {
              ...request,
              workspaceKey: workspaceIdentity?.trim() || workspaceAbsPath,
            }),
          );
          logger.debug("[App] 打开 office 查看面板并加载文件", {
            surfaceId: surface.id,
            path: source.path,
            workspaceKey: workspaceIdentity?.trim() || workspaceAbsPath,
          });
          queueOfficeViewerPendingOpen({
            tabId: buildPluginUiSidePaneTabId(request),
            relativePath,
            source,
            onFallback: fallback,
          });
        } catch (error) {
          logger.warn("[office-viewer] 分流到查看面板失败，回退 Preview Pane 预览", {
            path: source.path,
            message: error instanceof Error ? error.message : String(error),
          });
          fallback();
        }
      })();
      return true;
    },
    [
      commitOpenedSidePaneState,
      handleOpenExtensionView,
      optionalPlatform,
      pluginUiTarget.sessionId,
      revealSidePaneForCurrentOwner,
      routeFileViewer,
      services,
      workspaceAbsPath,
      workspaceIdentity,
      workspaceRemoteSessionId,
    ],
  );

  const handleNavigateFileManager = useCallback(
    (tabId: string, source: CodeViewerSource) => {
      // 文件树在 file-manager tab 内点击 .xlsx 时改开查看面板 tab，本 tab 的预览区不动。
      const fallback = () =>
        commitSidePaneState((current) => navigateFileManagerSidePane(current, tabId, source));
      if (routeOfficeViewerFile(source, fallback)) return;
      fallback();
    },
    [commitSidePaneState, routeOfficeViewerFile],
  );

  // 文件链接定位执行后由预览回报，记到对应 tab 上；重新挂载、内容刷新不再重复定位（docs/ui/preview-pane.md）。
  const handleCodeViewerFocusRequestApplied = useCallback(
    (tabId: string, requestId: string) => {
      const current = latestSidePaneMemoryRef.current.sidePaneState;
      if (markCodeViewerFocusRequestApplied(current, tabId, requestId) === current) return;
      commitSidePaneState((state) => markCodeViewerFocusRequestApplied(state, tabId, requestId));
    },
    [commitSidePaneState],
  );

  const handleOpenCodeViewer = useCallback(
    (source: CodeViewerSource) => {
      const fallback = () => {
        revealSidePaneForCurrentOwner();
        commitOpenedSidePaneState((current) => {
          const next = openCodeViewerSidePane(current, source, sidePaneOwnerIdRef.current);
          const activeTab = getActiveSidePaneTab(next);
          const activePath =
            activeTab?.type === "code-viewer" ? (activeTab.source.path ?? "none") : "none";
          logger.info(
            `[App] 切换右侧面板 mode=code-viewer workspace=${workspaceAbsPath} title=${source.title} path=${activePath} tabs=${next.tabs.length}`,
          );
          return next;
        });
      };
      if (routeOfficeViewerFile(source, fallback)) return;
      fallback();
    },
    [
      commitOpenedSidePaneState,
      revealSidePaneForCurrentOwner,
      routeOfficeViewerFile,
      workspaceAbsPath,
    ],
  );

  const handleOpenCodeViewers = useCallback(
    (sources: readonly CodeViewerSource[]) => {
      if (sources.length === 0) return;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openCodeViewerSidePanes(current, sources, sidePaneOwnerIdRef.current, 0);
        logger.info(
          `[App] 批量打开右侧预览 workspace=${workspaceAbsPath} sources=${sources.length} tabs=${next.tabs.length}`,
        );
        return next;
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath],
  );

  const handleOpenBrowserUrl = useCallback(
    (request: string | EmbeddedBrowserOpenUrlRequest) => {
      const payload: EmbeddedBrowserOpenUrlRequest =
        typeof request === "string" ? { url: request, disposition: "foreground-tab" } : request;
      const sourceWorkspaceKey = payload.workspaceKey ?? activeWorkspaceKeyRef.current;
      const sourceSessionId = payload.sessionId ?? sidePaneOwnerIdRef.current;
      const sourceRemoteSessionId =
        payload.remoteSessionId ?? workspaceRemoteSessionId ?? undefined;
      const isCurrentOwner =
        sourceWorkspaceKey === activeWorkspaceKeyRef.current &&
        (sourceRemoteSessionId ?? "") === (workspaceRemoteSessionId ?? "") &&
        sourceSessionId === sidePaneOwnerIdRef.current;
      if (!supportsEmbeddedBrowser) {
        // Web 端没有内置浏览器面板，这里退回浏览器新标签，至少保证外链是可访问的。
        window.open(payload.url, "_blank", "noopener,noreferrer");
        return;
      }

      // 交互说明：消息区只负责抛出"打开这个 URL"的意图，
      // 真正的 webview 导航、地址校验和面板显隐仍统一收口在浏览器面板一侧处理。
      const isShareUrl = /^https?:\/\/[^/]+\/(?:cn\/)?share\/[^/]+$/u.test(payload.url);
      const targetTabId = `browser:${createUuid()}`;
      // Agent 控制的 guest 触发 popup 时，新的页面仍属于模型操作链路；不能把它
      // 当作人类新开的 Browser tab，继承 setting.json 中保存的自由尺寸/缩放偏好。
      const agentOpened = isAgentOpenedBrowserPopup(payload);
      // webview popup 事件原来只携带 URL，迟到的对话 1 事件会被当前对话 2
      // 的 owner 接管。保留来源 scope，并且只有来源仍是当前 owner 时才抢焦点。
      if (!isShareUrl && isCurrentOwner) {
        setBrowserNavigationRequest({
          id: createUuid(),
          targetTabId,
          url: payload.url,
        });
      }
      if (isCurrentOwner) revealSidePaneForCurrentOwner();
      logger.info(
        `[App] ${isCurrentOwner ? "切换" : "后台挂载"}右侧面板 mode=browser workspace=${sourceWorkspaceKey} sessionId=${sourceSessionId} url=${payload.url}`,
      );
      commitOpenedSidePaneState((current) =>
        isShareUrl
          ? openOrActivateBrowserSidePaneByUrl(current, {
              initialUrl: payload.url,
              ownerTaskId: sourceSessionId,
              workspaceKey: sourceWorkspaceKey,
              ...(sourceRemoteSessionId ? { remoteSessionId: sourceRemoteSessionId } : {}),
            })
          : openBrowserSidePane(current, {
              tabId: targetTabId,
              initialUrl: payload.url,
              ownerTaskId: sourceSessionId,
              workspaceKey: sourceWorkspaceKey,
              // 这两条路径已有 owner，remoteSessionId 不从当前 UI 借用；必须在创建时冻结。
              ...(sourceRemoteSessionId ? { remoteSessionId: sourceRemoteSessionId } : {}),
              activate: isCurrentOwner,
              agentOpened,
            }),
      );
    },
    [
      commitOpenedSidePaneState,
      revealSidePaneForCurrentOwner,
      supportsEmbeddedBrowser,
      workspaceAbsPath,
      workspaceRemoteSessionId,
    ],
  );

  const handleToggleBrowser = useCallback(() => {
    if (!supportsEmbeddedBrowser) {
      // 能力边界：Web/mobile 当前不支持 Electron webview，不创建 Browser side pane。
      logger.info(`[App] 当前壳层不支持内嵌浏览器，忽略切换请求 workspace=${workspaceAbsPath}`);
      return;
    }

    commitOpenedSidePaneState((current) => {
      const activeTab = getActiveSidePaneTab(current);
      const closingActiveBrowser =
        activeTab?.type === "browser" &&
        sidePaneOwnerKey(activeTab.ownerTaskId) === sidePaneOwnerKey(sidePaneOwnerIdRef.current);
      const next = toggleBrowserSidePane(
        current,
        sidePaneOwnerIdRef.current,
        workspaceRemoteSessionId,
      );
      if (!closingActiveBrowser) {
        revealSidePaneForCurrentOwner();
      }
      const nextActiveTab = getActiveSidePaneTab(next);
      logger.info(
        `[App] 切换右侧面板 mode=${nextActiveTab?.type ?? "none"} workspace=${workspaceAbsPath} tabs=${next?.tabs.length ?? 0}`,
      );
      return next;
    });
  }, [
    commitOpenedSidePaneState,
    revealSidePaneForCurrentOwner,
    supportsEmbeddedBrowser,
    workspaceAbsPath,
    workspaceRemoteSessionId,
  ]);

  const handleOpenBrowserTab = useCallback(() => {
    if (!supportsEmbeddedBrowser) {
      // 能力边界：Web/mobile 当前不支持 Electron webview，不创建 Browser side pane。
      logger.info(`[App] 当前壳层不支持内嵌浏览器，忽略新建请求 workspace=${workspaceAbsPath}`);
      return;
    }

    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = openBrowserSidePane(current);
      const activeTab = getActiveSidePaneTab(next);
      logger.info(
        `[App] 新建右侧浏览器 tab=${activeTab?.id ?? "none"} workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [
    commitOpenedSidePaneState,
    revealSidePaneForCurrentOwner,
    supportsEmbeddedBrowser,
    workspaceAbsPath,
  ]);

  const handleOpenBrowserPermissionSettings = useCallback(
    (origin: string) => {
      if (!supportsEmbeddedBrowser) return;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) =>
        openBrowserPermissionsSidePane(current, {
          origin,
          ownerTaskId: sidePaneOwnerIdRef.current,
          workspaceKey: activeWorkspaceKeyRef.current,
        }),
      );
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, supportsEmbeddedBrowser],
  );

  // 下面这组 Browser View 事件都是 main 侧的权威转发，
  // 不能用 isWorkspaceVisible（= !isSettingsTabActive）当订阅门槛。设置页是覆盖层，App 不
  // 卸载但该标志会变 false，effect cleanup 取消订阅后 main 发出的事件直接进黑洞：ready 丢了会让
  // waitForGuest 10 秒超时并把 tab closeTabDurably 删掉，用户退出设置页就看到侧边栏空空如也。
  // 可见性只表达“现在给不给用户看”，不能决定“要不要接收权威事件”；是否抢焦点仍由 shouldReveal
  // 的 scope 匹配决定，因此这里不再依赖 isWorkspaceVisible。
  useEffect(() => {
    if (!supportsEmbeddedBrowser || !isDesktop || !platform?.onOpenBrowserUrl) {
      return;
    }

    return platform.onOpenBrowserUrl((request) => {
      // webview 内 target=_blank/window.open 原来要么被 popup 策略吞掉，
      // 要么交给 Electron 默认创建 BrowserWindow。main 进程已拦截并校验 URL，
      // renderer 这里只把受控请求落到当前可见 workspace 的右侧 Browser tab。
      logger.info(
        `[App] webview 请求打开右侧浏览器 tab workspace=${workspaceAbsPath} url=${request.url} disposition=${request.disposition}`,
      );
      handleOpenBrowserUrl(request);
    });
  }, [handleOpenBrowserUrl, isDesktop, platform, supportsEmbeddedBrowser, workspaceAbsPath]);

  // Browser Use 事件携带创建时冻结的 workspace/session，迟到事件只后台挂载，不能抢当前对话焦点。
  const handleBrowserViewReady = useCallback(
    (
      payload: Parameters<NonNullable<IPlatformService["onBrowserViewReady"]>>[0] extends (
        value: infer Payload,
      ) => void
        ? Payload
        : never,
    ) => {
      if (!isDesktop) return;
      const activeScope = {
        workspaceKey: activeWorkspaceKeyRef.current,
        remoteSessionId: workspaceRemoteSessionId ?? undefined,
        ownerTaskId: sidePaneOwnerIdRef.current,
      };
      const result = applyBrowserUseSidePaneEvent(
        latestSidePaneMemoryRef.current.sidePaneState,
        payload,
        activeScope,
      );
      commitSidePaneState(() => result.state);
      if (result.shouldReveal) revealSidePaneForCurrentOwner();
      logger.info(
        `[App] ${result.shouldReveal ? "展开并激活" : "后台挂载"} browser-use tab workspace=${payload.workspaceKey} sessionId=${payload.sessionId} tabId=${payload.tabId}`,
      );
    },
    [commitSidePaneState, isDesktop, revealSidePaneForCurrentOwner, workspaceRemoteSessionId],
  );

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewReady) return;
    return platform.onBrowserViewReady(handleBrowserViewReady);
  }, [handleBrowserViewReady, isDesktop, platform]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewOperation) return;
    return platform.onBrowserViewOperation((payload) => {
      const operationUntil = Date.now() + BROWSER_USE_OPERATION_INDICATOR_DURATION_MS;
      commitSidePaneState((current) =>
        markBrowserUseSidePaneTabOperation(current, {
          ...payload,
          operationUntil,
        }),
      );
      // browser command 与消息流同数量级，生产环境不得落 info 日志。
      logger.debug("[App] browser-use operation", {
        operationUntil,
        sessionId: payload.sessionId,
        tabId: payload.tabId,
        workspaceKey: payload.workspaceKey,
      });
    });
  }, [commitSidePaneState, isDesktop, platform]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewVisibility) return;
    return platform.onBrowserViewVisibility((payload) => {
      if (payload.visible && payload.tabId) {
        const result = applyBrowserUseSidePaneVisibilityEvent(
          latestSidePaneMemoryRef.current.sidePaneState,
          { ...payload, tabId: payload.tabId },
          {
            workspaceKey: activeWorkspaceKeyRef.current,
            remoteSessionId: workspaceRemoteSessionId ?? undefined,
            ownerTaskId: sidePaneOwnerIdRef.current,
          },
        );
        if (result.didMatch) {
          activeTabByOwnerRef.current.set(
            `${payload.workspaceKey}::${payload.sessionId}`,
            `browser-use:${payload.tabId}`,
          );
        } else {
          // visibility 与 browser command 同数量级，忽略迟到事件只记开发日志，避免生产刷盘。
          logger.debug("[App] 忽略无现存 shell 的 browser-use visibility", {
            sessionId: payload.sessionId,
            tabId: payload.tabId,
            workspaceKey: payload.workspaceKey,
          });
        }
        commitSidePaneState(() => result.state);
        if (result.shouldReveal) revealSidePaneForCurrentOwner();
        return;
      }

      const active = getActiveSidePaneTab(latestSidePaneMemoryRef.current.sidePaneState);
      if (
        active?.type === "browser-use" &&
        active.workspaceKey === payload.workspaceKey &&
        (active.remoteSessionId ?? "") === (payload.remoteSessionId ?? "") &&
        active.sessionId === payload.sessionId &&
        active.browserId === payload.browserId &&
        active.browserGeneration === payload.browserGeneration &&
        (payload.tabId === undefined || active.tabId === payload.tabId)
      ) {
        setIsSidePaneCollapsed(true);
      }
    });
  }, [
    commitSidePaneState,
    isDesktop,
    platform,
    revealSidePaneForCurrentOwner,
    workspaceRemoteSessionId,
  ]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewCloseTab) return;
    return platform.onBrowserViewCloseTab((payload) => {
      const findTargetId = (state: WorkspaceSidePaneState | null) =>
        state?.tabs.find(
          (tab) =>
            (tab.type === "browser-use" && tab.tabId === payload.tabId) ||
            (tab.type === "browser" && tab.id === payload.tabId),
        )?.id ?? null;

      // side pane 状态按 workspace 分开存放，只在「当前活跃 workspace」里查找目标 tab 会漏。
      // Agent 关闭 tab 时用户可能已经切到别的 workspace，通知就被静默丢弃，原 workspace 的持久化状态
      // 仍留着这个 tab —— 切回来后它对应的 main 侧 logical tab 早已不存在，点 × 也关不掉，成为幽灵 tab。
      // 通知带上 owner scope 后，这里按 workspaceKey 路由到对应 workspace 的 memory 直接删除。
      // 只用 workspaceKey 做路由、不再按 session 过滤：main 已判定该 tab 关闭，renderer 侧的壳
      // 无论属于哪个 task 都应当收敛；tabId 本身全局唯一，不存在跨 workspace 误删。
      const targetWorkspaceKey = payload.workspaceKey;
      if (targetWorkspaceKey && targetWorkspaceKey !== activeSidePaneMemoryKeyRef.current) {
        const stored = readTaskSidePaneMemoryState(targetWorkspaceKey);
        const targetId = findTargetId(stored.sidePaneState);
        if (!targetId) return;
        const nextState = closeSidePaneTab(stored.sidePaneState, targetId);
        saveTaskSidePaneMemoryState(targetWorkspaceKey, {
          sidePaneState: nextState,
          isSidePaneCollapsed: stored.isSidePaneCollapsed,
        });
        return;
      }

      commitSidePaneState((current) => {
        const targetId = findTargetId(current);
        if (!targetId) return current;
        return closeSidePaneTabForScope(current, targetId, currentSidePaneScope());
      });
    });
  }, [commitSidePaneState, currentSidePaneScope, isDesktop, platform]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewSuspend) return;
    return platform.onBrowserViewSuspend((payload) => {
      commitSidePaneState((current) => {
        const target = current?.tabs.find(
          (tab) =>
            ((tab.type === "browser-use" && tab.tabId === payload.tabId) ||
              (tab.type === "browser" && tab.id === payload.tabId)) &&
            tab.workspaceKey === payload.workspaceKey &&
            (tab.remoteSessionId ?? "") === (payload.remoteSessionId ?? "") &&
            (tab.type === "browser-use"
              ? tab.sessionId === payload.sessionId
              : (tab.ownerTaskId ?? "unscoped") === payload.sessionId),
        );
        if (!target) return current;
        return applyBrowserTabResidencyEvent(current, payload);
      });
    });
  }, [commitSidePaneState, isDesktop, platform]);

  useEffect(() => {
    if (!isDesktop || !platform?.onBrowserViewRestore) return;
    return platform.onBrowserViewRestore((payload) => {
      commitSidePaneState((current) => applyBrowserTabResidencyEvent(current, payload));
    });
  }, [commitSidePaneState, isDesktop, platform]);

  const handleToggleGit = useCallback(() => {
    commitOpenedSidePaneState((current) => {
      if (isOfficeMode && !current?.tabs.some((tab) => tab.type === "git")) return current;
      // 原先重复判断排除了显式 Review：标签已关闭，却再次展开并写错 owner 偏好。
      // 和状态转换共用关闭判据，关闭路径不能执行 reveal。
      const closingActiveGit = shouldCloseGitSidePaneOnToggle(current);
      const next = toggleGitSidePane(current);
      if (!closingActiveGit) {
        revealSidePaneForCurrentOwner();
      }
      const activeTab = getActiveSidePaneTab(next);
      logger.info(
        `[App] 切换右侧面板 mode=${activeTab?.type ?? "none"} workspace=${workspaceAbsPath} tabs=${next?.tabs.length ?? 0}`,
      );
      return next;
    });
  }, [isOfficeMode, commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath]);

  const handleOpenGit = useCallback(() => {
    commitOpenedSidePaneState((current) => {
      if (isOfficeMode && !current?.tabs.some((tab) => tab.type === "git")) return current;
      const next = activateGitSidePane(current);
      // 文件变更查找只需要“确保 Git 面板打开”，不能复用 toggle。
      // 如果当前已经在 Git tab 上，toggle 会把它关掉，导致切到文件变更范围反而看不到内容。
      revealSidePaneForCurrentOwner();
      logger.info(
        `[App] 打开右侧面板 mode=git workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [isOfficeMode, commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath]);

  const handleOpenTreemapping = useCallback(
    (source?: TreemappingSidePaneTab["source"]) => {
      // Treemapping 功能当前需要从侧边栏隐藏。保留回调形状给消息链路兼容，
      // 但不再创建 side pane tab，避免 header 或旧入口绕过菜单隐藏。
      logger.debug(
        `[App] 已隐藏 treemapping 侧边栏入口 workspace=${workspaceAbsPath} source=${source?.kind ?? "current"}`,
      );
    },
    [workspaceAbsPath],
  );

  const handleOpenWhiteboard = useCallback(() => {
    const board = useWhiteboardStore.getState().createBoard({
      defaultNamePrefix: defaultWhiteboardNamePrefix,
      workspaceIdentity,
      workspacePath: workspaceAbsPath,
    });
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = openWhiteboardSidePane(current, {
        boardId: board.id,
        title: board.name,
      });
      logger.info(
        `[App] 打开右侧面板 mode=whiteboard workspace=${workspaceAbsPath} board=${board.id} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [
    commitOpenedSidePaneState,
    defaultWhiteboardNamePrefix,
    revealSidePaneForCurrentOwner,
    workspaceAbsPath,
    workspaceIdentity,
  ]);

  const handleOpenNewSidePaneTab = useCallback(() => {
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState(activateNewTabSidePane);
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner]);

  const handleOpenPluginMarket = useCallback(() => {
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState(activatePluginMarketSidePane);
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner]);

  const handleOpenDeveloperTools = useCallback(() => {
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const next = activateDeveloperToolsSidePane(current);
      logger.info(
        `[App] 打开右侧面板 mode=developer-tools workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath]);

  const handleOpenTerminalTab = useCallback(() => {
    if (isOfficeMode) return;
    revealSidePaneForCurrentOwner();
    commitOpenedSidePaneState((current) => {
      const title = createTerminalSidePaneTitle(current, workspaceAbsPath);
      const next = openTerminalSidePane(current, {
        title,
        cwd: workspaceAbsPath,
        remoteSessionId: workspaceRemoteSessionId,
      });
      logger.info(
        `[App] 新建右侧终端 tab=${title} workspace=${workspaceAbsPath} tabs=${next.tabs.length}`,
      );
      return next;
    });
  }, [
    isOfficeMode,
    commitOpenedSidePaneState,
    revealSidePaneForCurrentOwner,
    workspaceAbsPath,
    workspaceRemoteSessionId,
  ]);

  const handleOpenModelTrajectory = useCallback(
    (params: { taskId: string; title?: string | null }) => {
      if (!params.taskId) {
        return;
      }
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openModelTrajectorySidePane(current, params);
        logger.info(
          `[App] 打开右侧面板 mode=model-trajectory workspace=${workspaceAbsPath} taskId=${params.taskId} tabs=${next.tabs.length}`,
        );
        return next;
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner, workspaceAbsPath],
  );

  const handleOpenBackgroundBash = useCallback(
    (request: OpenBackgroundBashSideTabRequest) => {
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => openBackgroundBashSidePane(current, request));
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenSubagentSession = useCallback(
    (request: OpenScopedSubagentSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      const rootSessionId = request.rootSessionId ?? request.parentSessionId;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openSubagentSessionSidePane(current, {
          workspaceKey,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
          rootSessionId,
          parentSessionId: request.parentSessionId,
          childSessionId: request.childSessionId,
          subagentType: request.subagentType,
          title: request.title,
        });
        lastActiveSubagentTabByRootRef.current.set(rootSessionId, next.activeTabId);
        logger.debug(
          `[App] 打开子智能体右侧 tab parent=${request.parentSessionId} child=${request.childSessionId} workspace=${workspaceKey}`,
        );
        return next;
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenSubagentDirectory = useCallback(
    (request: OpenScopedSubagentDirectorySideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      const rootSessionId = request.rootSessionId ?? request.parentSessionId;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const next = openSubagentDirectorySidePane(current, {
          workspaceKey,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
          rootSessionId,
          parentSessionId: request.parentSessionId,
        });
        lastActiveSubagentTabByRootRef.current.set(rootSessionId, next.activeTabId);
        return next;
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleSyncSubagentSessionTabs = useCallback(
    (request: import("@/lib/workspaceSidePane.js").SyncSubagentSessionTabsRequest) => {
      // 分支 edit/retry 的失效 tab 属于投影清理，不进入“最近关闭”。
      commitSidePaneState((current) => syncSubagentSessionSidePaneTabs(current, request));
    },
    [commitSidePaneState],
  );

  const handleOpenSelectionSideChat = useCallback(
    (request: OpenSelectionSideChatRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) => {
        const staleTab = request.replacesChildSessionId
          ? current?.tabs.find(
              (tab) =>
                tab.type === "selection-side-chat" &&
                tab.workspaceKey === workspaceKey &&
                tab.parentSessionId === request.parentSessionId &&
                tab.childSessionId === request.replacesChildSessionId,
            )
          : undefined;
        const withoutStale = staleTab ? closeSidePaneTab(current, staleTab.id) : current;
        return openSelectionSideChatPane(withoutStale, {
          ...request,
          workspaceKey,
        });
      });
      logger.debug("[App] 打开框选副屏会话", {
        childSessionId: request.childSessionId,
        parentSessionId: request.parentSessionId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenPlanDetail = useCallback(
    (request: OpenScopedPlanDetailSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) =>
        openPlanDetailSidePane(current, {
          ...request,
          workspaceKey,
        }),
      );
      logger.debug("[App] 打开计划详情右侧 tab", {
        parentSessionId: request.parentSessionId,
        toolCallId: request.toolCallId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenPluginUi = useCallback(
    (request: OpenPluginUiSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) =>
        openPluginUiSidePane(current, { ...request, workspaceKey }),
      );
      logger.debug("[App] 打开插件 UI 右侧 tab", {
        parentSessionId: request.parentSessionId,
        toolCallId: request.toolCallId,
        pluginId: request.pluginId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenWorkflowRun = useCallback(
    (request: OpenScopedWorkflowRunSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      // 「配置」之后的原地替换不是一次打开：收起的侧栏保持收起。
      const replaceRunId = request.replaceRunId;
      if (replaceRunId === undefined) setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        replaceRunId === undefined
          ? openWorkflowRunSidePane(current, { ...request, workspaceKey })
          : replaceWorkflowRunSidePane(current, { ...request, workspaceKey, replaceRunId }),
      );
      logger.debug("[App] 打开工作流运行详情右侧 tab", {
        parentSessionId: request.parentSessionId,
        runId: request.runId,
        toolCallId: request.toolCallId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState],
  );

  const handleOpenWorkflowRunDirectory = useCallback(
    (request: OpenScopedWorkflowRunDirectorySideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        openWorkflowRunDirectorySidePane(current, {
          ...request,
          workspaceKey,
        }),
      );
      logger.debug("[App] 打开工作流运行目录右侧 tab", {
        parentSessionId: request.parentSessionId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState],
  );

  const handleOpenWorkflowActorSession = useCallback(
    (request: OpenScopedWorkflowActorSessionSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        openWorkflowActorSessionSidePane(current, {
          ...request,
          workspaceKey,
        }),
      );
      logger.debug("[App] 打开工作流 actor 会话右侧 tab", {
        actorSessionId: request.actorSessionId,
        parentSessionId: request.parentSessionId,
        runId: request.runId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState],
  );

  const handleOpenWorkflowWorkspace = useCallback(
    (request: OpenScopedWorkflowWorkspaceSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        openWorkflowWorkspaceSidePane(current, {
          ...request,
          workspaceKey,
        }),
      );
      logger.debug("[App] 打开工作流工作区右侧 tab", {
        parentSessionId: request.parentSessionId,
        phaseId: request.phaseId,
        runId: request.runId,
        workspaceKey,
      });
    },
    [commitOpenedSidePaneState],
  );

  /**
   * 按 URL 复用的 browser tab（html 产物直开的落点）。
   *
   * 与 `handleOpenBrowserUrl` 有三条区别：
   * ① 落点按 URL 认领而不是每次新开；② 命中已有 tab 时**仍然**发一次导航请求 —— webview
   * 停在旧字节上，`initialUrl` 又没变，挂载时那次导航不会再跑
   * （UnifiedBrowserView 的 `lastAppliedInitialUrlRef` 按 URL 去重），v2 就永远显示不出来；
   * ③ 归属由调用方给定，且**恒激活**——这条路径只由用户点击产物触发，没有
   * `isCurrentOwner` 那种后台挂载的情形（详见下面 ownerTaskId 处的注释）。
   */
  const openFileUrlInBrowserSidePane = useCallback(
    (params: { url: string; ownerTaskId: string; workspaceKey: string }) => {
      const state = latestSidePaneMemoryRef.current.sidePaneState;
      const existing = findBrowserSidePaneTabByUrl(state, {
        initialUrl: params.url,
        ownerTaskId: params.ownerTaskId,
        workspaceKey: params.workspaceKey,
      });
      const targetTabId = existing?.id ?? `browser:${createUuid()}`;
      setBrowserNavigationRequest({ id: createUuid(), targetTabId, url: params.url });
      // 与产物 tab 一样只置当前折叠态，不落盘偏好：归属写的是 params.ownerTaskId，
      // 而 revealSidePaneForCurrentOwner 会把 false 记在**当前** owner 名下——中枢那条
      // 路径上两者还不是同一个人。
      setIsSidePaneCollapsed(false);
      commitOpenedSidePaneState((current) =>
        openOrActivateBrowserSidePaneByUrl(current, {
          initialUrl: params.url,
          tabId: targetTabId,
          // 归属显式冻结，不靠 stampSidePaneTabsOwnership 盖当前 owner：中枢的产物 chip
          // 先 handleSelectTaskInChat 再 handleOpenWorkflowArtifact，同一个同步块里
          // sidePaneOwnerIdRef 还停在上一条会话上。browser tab 的可见性按 ownerTaskId 收窄
          // （isSidePaneTabVisibleInScope 的默认分支），盖错了这个 tab 切换落定后就再也看不见。
          // 产物 tab 不怕这一手，是因为它按 parentSessionId 收窄。
          ownerTaskId: params.ownerTaskId,
          workspaceKey: params.workspaceKey,
        }),
      );
      return targetTabId;
    },
    [commitOpenedSidePaneState],
  );

  /**
   * 产物点击的**唯一**落点裁决处：html 且开得起内嵌浏览器就直接开页面，其余一律开产物 tab。
   *
   * 直开缺的那一段是 `sourcePath`：run 侧板带得到（它已经合过 journal），药丸摘要刻意不带
   * （状态帧体积，见 `workflowRunArtifactSummarySchema`）。缺席时这里补查一次 journal。
   * 查询失败、老 CLI 没有这条查询、产物根本没有出处，全部退回产物 tab —— 点击绝不落空。
   */
  // 附件预览 tab（docs/ui/chat-file-attachments.md「附件预览落点」）：点击方只发出打开意图，
  // 读取由 tab 组件负责；同身份 tab 已打开时只激活。
  const handleOpenAttachmentPreview = useCallback(
    (request: OpenScopedAttachmentPreviewSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      revealSidePaneForCurrentOwner();
      commitOpenedSidePaneState((current) =>
        openAttachmentPreviewSidePane(current, { ...request, workspaceKey }),
      );
      logger.info(
        `[App] 打开附件预览右侧 tab kind=${request.source.kind} mediaType=${request.mediaType} workspace=${workspaceKey}`,
      );
    },
    [commitOpenedSidePaneState, revealSidePaneForCurrentOwner],
  );

  const handleOpenWorkflowArtifact = useCallback(
    (request: OpenScopedWorkflowArtifactSideTabRequest) => {
      const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
      const openArtifactTab = () => {
        setIsSidePaneCollapsed(false);
        commitOpenedSidePaneState((current) =>
          openWorkflowArtifactSidePane(current, {
            ...request,
            workspaceKey,
          }),
        );
        logger.debug("[App] 打开工作流产物右侧 tab", {
          artifactId: request.artifactId,
          parentSessionId: request.parentSessionId,
          runId: request.runId,
          workspaceKey,
        });
      };

      if (
        !shouldOpenWorkflowArtifactInBrowser({
          contentType: request.contentType,
          supportsEmbeddedBrowser,
          workspaceIdentity: request.workspaceIdentity,
          remoteSessionId: request.remoteSessionId,
        })
      ) {
        openArtifactTab();
        return;
      }

      const openInBrowser = (sourcePath: string) => {
        // 工作区相对的 sourcePath 拼上 workspacePath 才是本机真实位置；与产物卡上
        // 「在浏览器中打开」走同一条路径（WorkflowArtifactSidePane 的 localSourcePath）。
        const url = toFileUrl(joinFilePath(request.workspacePath, sourcePath));
        const tabId = openFileUrlInBrowserSidePane({
          url,
          ownerTaskId: request.parentSessionId,
          workspaceKey,
        });
        logger.debug("[App] html 产物直接打开浏览器 tab", {
          artifactId: request.artifactId,
          parentSessionId: request.parentSessionId,
          runId: request.runId,
          tabId,
          workspaceKey,
        });
      };

      const knownSourcePath = request.sourcePath?.trim();
      if (knownSourcePath) {
        openInBrowser(knownSourcePath);
        return;
      }

      void (async () => {
        try {
          // 判据已经保证是本地 workspace（无 workspaceIdentity / remoteSessionId），
          // 这里只带 workspacePath。
          const result = await zcodeAgentService.conversationWorkflowRunArtifactsV4({
            workspacePath: request.workspacePath,
            sessionId: request.parentSessionId,
            runId: request.runId,
          });
          const sourcePath = result.artifacts
            .find((artifact) => artifact.id === request.artifactId)
            ?.sourcePath?.trim();
          if (!sourcePath) {
            logger.debug("[App] html 产物没有工作区出处，退回产物 tab", {
              artifactId: request.artifactId,
              runId: request.runId,
            });
            openArtifactTab();
            return;
          }
          openInBrowser(sourcePath);
        } catch (error) {
          logger.warn("[App] 查产物出处失败，退回产物 tab", {
            artifactId: request.artifactId,
            error: error instanceof Error ? error.message : String(error),
            runId: request.runId,
          });
          openArtifactTab();
        }
      })();
    },
    [
      commitOpenedSidePaneState,
      openFileUrlInBrowserSidePane,
      supportsEmbeddedBrowser,
      zcodeAgentService,
    ],
  );

  const closeSelectionSideChatRuntime = useCallback(
    (
      tab: Extract<WorkspaceSidePaneTab, { type: "selection-side-chat" }>,
      sessionService = zcodeSessionService,
    ) => {
      clearSelectionSideChat(tab.childSessionId);
      clearConversationSelectionReferenceScope(tab.childSessionId, tab.workspaceKey);
      void sessionService
        .closeSession({
          workspacePath: tab.workspacePath,
          ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
          sessionId: tab.childSessionId,
        })
        .catch((error) => {
          if (String(error).includes("sessionNotFound")) return;
          logger.warn("[App] 关闭框选副屏 runtime 失败", {
            childSessionId: tab.childSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [zcodeSessionService],
  );

  useEffect(() => {
    const subscription = subscribeTasksRemoved(
      {
        windowControllerService,
        zcodeTaskService,
        workspacePath: workspaceAbsPath,
        workspaceIdentity,
      },
      (signal) => {
        if (signal.permanentlyDeleted) {
          logger.debug("[archive-management] 同步永久删除清理", {
            count: signal.taskIds.length,
            workspaceIdentity: signal.workspaceIdentity,
          });
          for (const taskId of signal.taskIds) {
            useZCodeSessionStore
              .getState()
              .removeTaskState(signal.workspacePath, taskId, signal.workspaceIdentity);
            forgetWorkspaceConversation(signal, taskId);
          }
        }
        // 归档 / 删除后任务离开列表，它名下的 tab 再没有 scope 能显示，残留后无法从 UI 关闭。
        // Browser / browser-use 由 main 关闭 guest 并经 BrowserViewCloseTab 移除壳，这里只关其余 tab。
        const workspaceKey = signal.workspaceIdentity?.trim() || signal.workspacePath;
        const isClosing = (tab: WorkspaceSidePaneTab) =>
          tab.type !== "browser" &&
          tab.type !== "browser-use" &&
          signal.taskIds.some((taskId) => isSidePaneTabOwnedByTask(tab, workspaceKey, taskId));
        // Bug 根因：信号覆盖窗口内所有工作区，当前 Provider 的 session service 属于正在显示的工作区；
        // 用它关闭其他工作区（可能在远端 Host）的侧边聊天子 session 会发错 Host，runtime 泄漏。按信号的工作区解析。
        const { baseServices, sessionsById } = useRemoteWorkspaceSessionStore.getState();
        const signalSessionService = resolveWorkspaceServicesForTarget({
          currentContextServices: services,
          resolvedRemoteSessionId: signal.remoteSessionId ?? null,
          baseServices,
          sessionsById,
          isRemoteTarget: Boolean(signal.remoteSessionId),
        }).zcodeSessionService;
        const releaseRuntimes = (tabs: WorkspaceSidePaneTab[]) => {
          for (const tab of tabs) {
            if (tab.type === "selection-side-chat") {
              closeSelectionSideChatRuntime(tab, signalSessionService);
            }
            if (tab.type === "terminal") sidePaneTerminalSessionRegistry.release(tab.id);
          }
        };
        for (const taskId of signal.taskIds) {
          clearConversationSelectionReferenceScope(taskId, workspaceKey);
        }

        if (workspaceKey !== activeSidePaneMemoryKeyRef.current) {
          const stored = readTaskSidePaneMemoryState(workspaceKey);
          const closingTabs = stored.sidePaneState?.tabs.filter(isClosing) ?? [];
          if (closingTabs.length === 0) return;
          releaseRuntimes(closingTabs);
          saveTaskSidePaneMemoryState(workspaceKey, {
            sidePaneState: closingTabs.reduce<WorkspaceSidePaneState | null>(
              (state, tab) => closeSidePaneTab(state, tab.id),
              stored.sidePaneState,
            ),
            isSidePaneCollapsed: stored.isSidePaneCollapsed,
          });
        } else {
          const closingTabs =
            latestSidePaneMemoryRef.current.sidePaneState?.tabs.filter(isClosing) ?? [];
          if (closingTabs.length === 0) return;
          releaseRuntimes(closingTabs);
          const closingIds = closingTabs.map((tab) => tab.id);
          commitSidePaneState((current) =>
            closeSidePaneTabs(current, closingIds, currentSidePaneScope()),
          );
        }
        logger.info("[App] 任务归档或删除，关闭其右侧面板标签", {
          taskIds: signal.taskIds,
          workspaceKey,
        });
      },
    );
    return () => subscription?.dispose();
  }, [
    closeSelectionSideChatRuntime,
    commitSidePaneState,
    currentSidePaneScope,
    services,
    windowControllerService,
    workspaceAbsPath,
    workspaceIdentity,
    zcodeTaskService,
  ]);

  // 订阅“打开模型调用轨迹”请求：菜单深处通过单例 store 发起，这里按 workspaceKey 匹配后消费。
  useModelTrajectoryOpenBridge(
    workspaceIdentity?.trim() || workspaceAbsPath,
    handleOpenModelTrajectory,
  );

  const handleToggleTerminal = useCallback(() => {
    setIsTerminalOpen((open) => {
      if (isOfficeMode && !open) return open;
      const nextOpen = !open;
      logger.info("[App] 切换底部终端面板", {
        open: nextOpen,
        workspace: workspaceAbsPath,
      });
      return nextOpen;
    });
  }, [isOfficeMode, workspaceAbsPath]);

  const handleToggleSidebar = useCallback(() => {
    setIsSidebarVisible((visible) => !visible);
  }, []);

  const handleToggleSidePaneCollapse = useCallback(() => {
    const nextCollapsed = !latestSidePaneMemoryRef.current.isSidePaneCollapsed;
    setIsSidePaneCollapsed(nextCollapsed);
    saveTaskSidePaneCollapsedPreference(
      activeSidePaneMemoryKeyRef.current,
      sidePaneOwnerIdRef.current,
      nextCollapsed,
    );
    // 与显隐在同一交互内提交，避免先显示特殊空态再由 effect 补建标签。
    if (!nextCollapsed)
      commitSidePaneState((current) => ensureSidePaneTab(current, currentSidePaneScope()));
    logger.info(
      `[App] ${nextCollapsed ? "收起" : "展开"}右侧面板 workspace=${workspaceAbsPath} tabs=${latestSidePaneMemoryRef.current.sidePaneState?.tabs.length ?? 0}`,
    );
  }, [commitSidePaneState, currentSidePaneScope, setIsSidePaneCollapsed, workspaceAbsPath]);

  const handleCloseCodeViewer = useCallback(() => {
    logger.info(`[App] 关闭右侧面板 mode=code-viewer workspace=${workspaceAbsPath}`);
    commitSidePaneState((current) => {
      const next = closeCodeViewerSidePane(current);
      return next;
    });
  }, [commitSidePaneState, currentSidePaneScope, setIsSidePaneCollapsed, workspaceAbsPath]);

  const handleCloseGit = useCallback(() => {
    logger.info(`[App] 关闭右侧面板 mode=git workspace=${workspaceAbsPath}`);
    commitSidePaneState((current) => {
      const next = closeGitSidePane(current);
      return next;
    });
  }, [commitSidePaneState, currentSidePaneScope, setIsSidePaneCollapsed, workspaceAbsPath]);

  const handleActivateSidePaneTab = useCallback(
    (tabId: string) => {
      const tab = latestSidePaneMemoryRef.current.sidePaneState?.tabs.find(
        (candidate) => candidate.id === tabId,
      );
      if (
        (tab?.type === "browser" || tab?.type === "browser-use") &&
        tab.residency === "suspended"
      ) {
        const logicalTabId = tab.type === "browser-use" ? tab.tabId : tab.id;
        // human tab 的 attach 侧用 `tab.remoteSessionId ?? workspaceRemoteSessionId` 兜底冻结 owner，
        // 这里必须同源，否则创建时没冻结该字段的存量 tab 会 scope 失配、点开永远恢复不了。
        // browser-use 的 attach 侧没有这层兜底，跟着加反而会造成反向失配，故按类型区分。
        const scopedRemoteSessionId =
          tab.type === "browser-use"
            ? tab.remoteSessionId
            : (tab.remoteSessionId ?? workspaceRemoteSessionId);
        void platform
          ?.browserViewEnsureResident?.({
            tabId: logicalTabId,
            workspaceKey: tab.workspaceKey ?? activeWorkspaceKeyRef.current,
            ...(scopedRemoteSessionId ? { remoteSessionId: scopedRemoteSessionId } : {}),
            sessionId: tab.type === "browser-use" ? tab.sessionId : (tab.ownerTaskId ?? "unscoped"),
          })
          .catch((error) => {
            logger.warn("[App] 激活 suspended Browser tab 失败", {
              error: error instanceof Error ? error.message : String(error),
              tabId: logicalTabId,
            });
          });
      }
      commitSidePaneState((current) => {
        const target = current?.tabs.find((candidate) => candidate.id === tabId);
        if (target?.type === "subagent-session" || target?.type === "subagent-directory") {
          lastActiveSubagentTabByRootRef.current.set(target.rootSessionId, target.id);
        }
        return setActiveSidePaneTab(current, tabId);
      });
    },
    [commitSidePaneState, platform, workspaceRemoteSessionId],
  );

  const handleReorderSidePaneTab = useCallback(
    (activeTabId: string, overTabId: string) => {
      commitSidePaneState((current) => reorderSidePaneTab(current, activeTabId, overTabId));
    },
    [commitSidePaneState],
  );

  const rememberClosedSidePaneTabs = useCallback((tabs: WorkspaceSidePaneTab[]) => {
    const restorableTabs = tabs.filter(
      (tab) =>
        tab.type !== "selection-side-chat" && tab.type !== "browser-use" && tab.type !== "new-tab",
    );
    if (restorableTabs.length === 0) {
      return;
    }

    const closedAt = Date.now();
    setAllRecentClosedSidePaneTabs((current) => {
      const closingIds = new Set(restorableTabs.map((tab) => tab.id));
      return [
        ...restorableTabs.map((tab) => ({ tab, closedAt })),
        ...current.filter((item) => !closingIds.has(item.tab.id)),
      ].slice(0, RECENT_CLOSED_SIDE_PANE_TAB_LIMIT);
    });
  }, []);

  const closeBrowserTabsWithAuthority = useCallback(
    async (tabs: readonly WorkspaceSidePaneTab[]): Promise<boolean> => {
      const browserTabs = tabs.filter(
        (tab) => tab.type === "browser" || tab.type === "browser-use",
      );
      if (browserTabs.length === 0) return true;
      if (!platform?.browserViewCloseTab) {
        // Desktop 必须由 main 先删除 logical tab/recovery snapshot；bridge 缺失时不能只删 UI 壳，
        // 否则重启后已关闭 tab 会复活。Web 端没有 guest authority，保持原本的本地关闭语义。
        if (isDesktop) {
          logger.warn("[App] 关闭 Browser tab 时缺少 main authority");
          return false;
        }
        return true;
      }
      try {
        await Promise.all(
          browserTabs.map((tab) => {
            // 与 attach 侧同源：human tab 兜底到 workspaceRemoteSessionId，browser-use 不兜底。
            // 不同源就会 scope 失配 → main 拒绝授权 → UI 壳永不移除 → tab 关不掉。
            const scopedRemoteSessionId =
              tab.type === "browser-use"
                ? tab.remoteSessionId
                : (tab.remoteSessionId ?? workspaceRemoteSessionId);
            return platform.browserViewCloseTab!({
              tabId: tab.type === "browser-use" ? tab.tabId : tab.id,
              workspaceKey: tab.workspaceKey ?? activeWorkspaceKeyRef.current,
              ...(scopedRemoteSessionId ? { remoteSessionId: scopedRemoteSessionId } : {}),
              sessionId:
                tab.type === "browser-use" ? tab.sessionId : (tab.ownerTaskId ?? "unscoped"),
            });
          }),
        );
        return true;
      } catch (error) {
        logger.warn("[App] 关闭 Browser tab 的 main authority 失败", {
          error: error instanceof Error ? error.message : String(error),
          tabIds: browserTabs.map((tab) => (tab.type === "browser-use" ? tab.tabId : tab.id)),
        });
        return false;
      }
    },
    [isDesktop, platform, workspaceRemoteSessionId],
  );

  const closeSelectedSidePaneTabs = useCallback(
    async (closingTabs: WorkspaceSidePaneTab[], preferredTabId?: string) => {
      if (closingTabs.length === 0) return;
      const scope = currentSidePaneScope();
      if (!(await closeBrowserTabsWithAuthority(closingTabs))) return;
      for (const tab of closingTabs) {
        if (tab.type === "selection-side-chat") closeSelectionSideChatRuntime(tab);
        if (tab.type === "terminal") sidePaneTerminalSessionRegistry.release(tab.id);
      }
      rememberClosedSidePaneTabs(closingTabs);
      const closingIds = closingTabs.map((tab) => tab.id);
      // Bug 原因：main 确认关闭期间可能切换对话/工作区或新建 tab。归属与关闭目标在点击时
      // 冻结，完成后写回原 registry；当前可见范围与活动标签则按完成时的 scope 解析。
      // 原实例卸载后 ref 不再代表当前标签；仍完成关闭，但只在最新 memory 中删除原选定标签。
      if (!mountedRef.current || scope.workspaceKey !== activeWorkspaceKeyRef.current) {
        const stored = readTaskSidePaneMemoryState(scope.workspaceKey);
        const next = closeSidePaneTabs(stored.sidePaneState, closingIds, scope, preferredTabId);
        saveTaskSidePaneMemoryState(scope.workspaceKey, {
          sidePaneState: next,
          isSidePaneCollapsed: stored.isSidePaneCollapsed,
        });
      } else {
        const liveScope = currentSidePaneScope();
        commitSidePaneState((current) =>
          closeSidePaneTabs(
            current,
            closingIds,
            liveScope,
            liveScope.ownerTaskId === scope.ownerTaskId
              ? (preferredTabId ??
                  (liveScope.ownerTaskId
                    ? lastActiveSubagentTabByRootRef.current.get(liveScope.ownerTaskId)
                    : null))
              : undefined,
          ),
        );
      }
      logger.info("[App] 关闭右侧面板标签", { tabIds: closingIds, ...scope });
    },
    [
      closeBrowserTabsWithAuthority,
      closeSelectionSideChatRuntime,
      commitSidePaneState,
      currentSidePaneScope,
      rememberClosedSidePaneTabs,
    ],
  );

  const visibleSidePaneTabs = useCallback(
    () =>
      getVisibleSidePaneTabs(
        latestSidePaneMemoryRef.current.sidePaneState?.tabs ?? [],
        currentSidePaneScope(),
      ),
    [currentSidePaneScope],
  );

  const handleCloseSidePaneTab = useCallback(
    (tabId: string) => {
      void closeSelectedSidePaneTabs(visibleSidePaneTabs().filter((tab) => tab.id === tabId));
    },
    [closeSelectedSidePaneTabs, visibleSidePaneTabs],
  );

  const handleCloseOtherSidePaneTabs = useCallback(
    (tabId: string) => {
      const tabs = visibleSidePaneTabs();
      if (!tabs.some((tab) => tab.id === tabId)) return;
      void closeSelectedSidePaneTabs(
        tabs.filter((tab) => tab.id !== tabId),
        tabId,
      );
    },
    [closeSelectedSidePaneTabs, visibleSidePaneTabs],
  );

  const handleCloseAllSidePaneTabs = useCallback(() => {
    void closeSelectedSidePaneTabs(visibleSidePaneTabs());
  }, [closeSelectedSidePaneTabs, visibleSidePaneTabs]);

  const handleReopenClosedSidePaneTab = useCallback(
    (tabId: string) => {
      const item = allRecentClosedSidePaneTabs.find((entry) => entry.tab.id === tabId);
      if (
        !item ||
        !isSidePaneTabVisibleInScope(item.tab, currentSidePaneScope()) ||
        (isOfficeMode && (item.tab.type === "terminal" || item.tab.type === "git"))
      )
        return;

      // 交互说明：最近关闭列表里的 tab 被点回打开时，需要同步展开右侧面板。
      // 否则 tab 状态已经恢复，但用户看到的还是折叠态，会误以为点击没有生效。
      revealSidePaneForCurrentOwner();
      commitSidePaneState((sidePaneCurrent) => {
        let restoredTab = item.tab;
        if (item.tab.type === "browser") {
          const {
            residency: _residency,
            residencyGeneration: _residencyGeneration,
            ...browserTab
          } = item.tab;
          restoredTab = { ...browserTab, id: `browser:${createUuid()}` };
        }
        const next = restoreSidePaneTab(sidePaneCurrent, restoredTab);
        if (restoredTab.type === "subagent-session" || restoredTab.type === "subagent-directory") {
          lastActiveSubagentTabByRootRef.current.set(restoredTab.rootSessionId, restoredTab.id);
        }
        return next;
      });
      setAllRecentClosedSidePaneTabs((current) =>
        current.filter((entry) => entry.tab.id !== tabId),
      );
      logger.info(`[App] 重新打开最近关闭右侧面板 tab=${tabId} workspace=${workspaceAbsPath}`);
    },
    [
      isOfficeMode,
      allRecentClosedSidePaneTabs,
      currentSidePaneScope,
      commitSidePaneState,
      revealSidePaneForCurrentOwner,
      workspaceAbsPath,
    ],
  );

  const handleBrowserNavigationRequestHandled = useCallback((requestId: string) => {
    setBrowserNavigationRequest((current) => (current?.id === requestId ? null : current));
  }, []);

  const handleBrowserPageMetadataChange = useCallback(
    (tabId: string, metadata: BrowserSidePaneMetadata) => {
      // 交互说明：Browser 的 title/favicon 来自 webview 事件，必须按 tab id 写回。
      // 多 Browser tab 共存时如果只存一份全局元数据，会导致后加载的页面覆盖其他 tab 标题。
      commitSidePaneState((current) => updateBrowserSidePaneTab(current, tabId, metadata));
    },
    [commitSidePaneState],
  );

  const recentClosedSidePaneTabs = useMemo(
    () =>
      allRecentClosedSidePaneTabs.filter(
        (item) =>
          isSidePaneTabVisibleInScope(item.tab, {
            workspaceKey: activeWorkspaceKey,
            ownerTaskId: sidePaneOwnerId,
          }) &&
          (!isOfficeMode || (item.tab.type !== "terminal" && item.tab.type !== "git")),
      ),
    [activeWorkspaceKey, sidePaneOwnerId, allRecentClosedSidePaneTabs, isOfficeMode],
  );

  return {
    // 办公模式只隐藏新建入口；过滤面板状态会让已打开的终端和审查在切换时消失。
    isTerminalOpen,
    markSidePaneDraftPromotion,
    setIsTerminalOpen,
    sidePaneState,
    recentClosedSidePaneTabs,
    isSidePaneCollapsed,
    setIsSidePaneCollapsed,
    isSidebarVisible,
    browserNavigationRequest,
    setBrowserNavigationRequest,
    handleOpenFileManager,
    handleNavigateFileManager,
    handleCodeViewerFocusRequestApplied,
    // 回调
    handleOpenCodeViewer,
    handleOpenCodeViewers,
    handleOpenBrowserUrl,
    handleToggleBrowser,
    handleOpenBrowserTab,
    handleOpenBrowserPermissionSettings,
    handleToggleGit,
    handleOpenGit,
    handleOpenTreemapping,
    handleOpenWhiteboard,
    handleOpenDeveloperTools,
    handleOpenExtensionView,
    handleOpenExtensionLogs,
    handleOpenPluginMarket,
    handleOpenNewSidePaneTab,
    handleOpenTerminalTab,
    handleOpenModelTrajectory,
    handleOpenSubagentSession,
    handleOpenBackgroundBash,
    handleOpenSubagentDirectory,
    handleSyncSubagentSessionTabs,
    handleOpenSelectionSideChat,
    handleOpenPlanDetail,
    handleOpenPluginUi,
    handleOpenWorkflowRun,
    handleOpenWorkflowRunDirectory,
    handleOpenWorkflowActorSession,
    handleOpenWorkflowWorkspace,
    handleOpenWorkflowArtifact,
    handleOpenAttachmentPreview,
    handleToggleTerminal,
    handleToggleSidebar,
    handleToggleSidePaneCollapse,
    handleCloseCodeViewer,
    handleCloseGit,
    handleActivateSidePaneTab,
    handleReorderSidePaneTab,
    handleCloseSidePaneTab,
    handleCloseOtherSidePaneTabs,
    handleCloseAllSidePaneTabs,
    handleReopenClosedSidePaneTab,
    handleBrowserNavigationRequestHandled,
    handleBrowserPageMetadataChange,
  };
}

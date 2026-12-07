// 侧栏项目下"正在创建 worktree"的任务行（docs/git/worktree.md §3.3）。
// 行集合只来自 Host 的创建记录（远程项目的记录经本机 router 汇总，§6.1）；点击后切到项目 workspace，
// 并在主区展示这条记录。
import { LoaderCircle, TriangleAlertIcon } from "lucide-react";
import { memo, useCallback } from "react";
import type { ManagedWorktreeCreation } from "@zcode/shared";
import { TID_WORKTREE_CREATING_ROW } from "@zcode/shared/test-ids";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { useManagedWorktreeCreations } from "./useManagedWorktreeCreations.js";

export const ManagedWorktreeCreatingRows = memo(function ManagedWorktreeCreatingRows({
  projectId,
  onOpenProjectDraft,
}: {
  projectId: string;
  /** 按项目"新建任务"的同一路径打开项目草稿（远程项目先连接设备），就绪后调用 onReady。 */
  onOpenProjectDraft(onReady: () => void): void;
}) {
  const creations = useManagedWorktreeCreations().filter(
    (creation) => creation.projectId === projectId,
  );
  if (creations.length === 0) return null;
  return (
    <>
      {creations.map((creation) => (
        <CreatingRow
          key={creation.id}
          creation={creation}
          onOpenProjectDraft={onOpenProjectDraft}
        />
      ))}
    </>
  );
});

function CreatingRow({
  creation,
  onOpenProjectDraft,
}: {
  creation: ManagedWorktreeCreation;
  onOpenProjectDraft(onReady: () => void): void;
}) {
  const { intl } = useZCodeIntl();
  const tabStore = useTabStoreApi();
  const viewWorktreeCreation = useZCodeSessionStore((state) => state.viewWorktreeCreation);
  const active = useZCodeSessionStore((state) => {
    const workspace = state.getWorkspaceState(creation.workspacePath, creation.workspaceIdentity);
    return workspace.activeTaskId === null && workspace.draftWorktreeCreationId === creation.id;
  });
  const open = useCallback(() => {
    const identity = creation.workspaceIdentity;
    const show = () => viewWorktreeCreation(creation.workspacePath, creation.id, identity);
    if (
      tabStore
        .getState()
        .activateTabByPath(
          creation.workspacePath,
          identity ? { workspaceIdentity: identity } : undefined,
        )
    ) {
      show();
      return;
    }
    // 项目 tab 已关闭，或记录来自连接同一远端设备的另一台桌面（§8.4）：远程项目不能按路径补开 tab，
    // 与项目菜单"新建任务"走同一条路径打开项目（先连接设备），草稿就绪后再展示记录。
    onOpenProjectDraft(show);
  }, [
    creation.id,
    creation.workspaceIdentity,
    creation.workspacePath,
    onOpenProjectDraft,
    tabStore,
    viewWorktreeCreation,
  ]);
  const failed = creation.phase === "failed";
  const title =
    creation.promptText?.trim() ||
    intl.formatMessage({ id: "git.managedWorktree.creation.forkTitle" });
  return (
    <div className="py-px">
      <button
        type="button"
        data-testid={TID_WORKTREE_CREATING_ROW}
        data-phase={creation.phase}
        onClick={open}
        className={cn(
          "flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-ui-base",
          active ? "bg-selected" : "hover:bg-surface-hover",
        )}
      >
        <span className="min-w-0 flex-1 truncate text-foreground">{title}</span>
        <span className="flex shrink-0 items-center gap-1 text-ui-sm text-foreground-subtle">
          {failed ? (
            <TriangleAlertIcon className="size-3.5 text-destructive" />
          ) : (
            <LoaderCircle className="size-3.5 animate-spin" />
          )}
          {intl.formatMessage({
            id: failed
              ? "git.managedWorktree.creation.failed"
              : "git.managedWorktree.creation.sidebarRow",
          })}
        </span>
      </button>
    </div>
  );
}

import type { GitRepositorySummary, GitBranchComparison } from "@zcode/shared";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { GitBranchSwitcher } from "@/GitBranchSwitcher.js";
import { GitActionMenu } from "@/GitActionMenu.js";
import { Button } from "@/components/ui/button.js";
import { Folder, FolderGit2, FileDiff } from "lucide-react";
import { getWorktreeId } from "@/managed-worktrees/index.js";
import { getPathLeaf } from "@/lib/path.js";
import { logger } from "@/logger.js";
import { useEffect, useState } from "react";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { formatWorkspaceContextPath } from "@/WorkspaceHeaderSections/workspaceContextPathFormat.js";

// 两个入口共用任务归属判断，避免附加普通仓库被误标为 worktree。
export function getDirectoryWorktreeId(path: string, worktreeRoot?: string): string | undefined {
  if (!worktreeRoot) return undefined;
  const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "");
  const root = normalize(worktreeRoot);
  const directory = normalize(path);
  return directory === root || directory.startsWith(root + "/")
    ? getWorktreeId(worktreeRoot)
    : undefined;
}

export function WorkspaceContextPath({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}) {
  const { systemService } = useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity);
  const [home, setHome] = useState<{ service: typeof systemService; path: string } | null>(null);
  useEffect(() => {
    let disposed = false;
    // 路径缩写必须使用当前 workspace 的主机信息，不能把本机 home 套到远程路径上。
    void systemService.info().then(
      (info) => {
        if (!disposed) setHome({ service: systemService, path: info.homedir });
      },
      () => {},
    );
    return () => {
      disposed = true;
    };
  }, [systemService]);
  return (
    <span
      data-workspace-context-path=""
      className="min-w-0 break-words text-ui-sm font-normal text-foreground-subtle [overflow-wrap:anywhere]"
    >
      {formatWorkspaceContextPath(
        workspacePath,
        home?.service === systemService ? home.path : undefined,
      )}
    </span>
  );
}

// 目录绑定由 Host 持久化；UI 不重算 worktree 映射，也不读取会话文件变更。
export function useWorkspaceGitDirectories({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  taskId,
  revision = 0,
  repositoriesOnly = false,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  taskId: string | null;
  revision?: number;
  repositoriesOnly?: boolean;
}) {
  const { projectService, gitService } = useWorkspaceServices(
    workspacePath,
    remoteSessionId,
    workspaceIdentity,
  );
  const [state, setState] = useState<{
    key: string;
    service: typeof projectService;
    paths: string[];
    failures?: { path: string; error: string }[];
    projectId: string | null;
    error?: string;
  } | null>(null);
  const key = JSON.stringify([
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    taskId,
    repositoriesOnly,
  ]);
  useEffect(() => {
    let disposed = false;
    void (async () => {
      try {
        if (taskId && !projectService) throw new Error("Project service unavailable");
        const binding = taskId
          ? await projectService!.resolveSessionDirectories({
              workspacePath,
              workspaceIdentity,
              taskId,
            })
          : { cwd: workspacePath, workspacePath, additionalDirectories: [], projectId: null };
        let paths = [
          ...new Set([binding.cwd ?? binding.workspacePath, ...binding.additionalDirectories]),
        ];
        const failures: { path: string; error: string }[] = [];
        if (repositoriesOnly) {
          // 多个目录可能属于同一仓库；以 Host 返回的 repoRoot 去重，不按路径前缀猜测。
          const summaries = await Promise.allSettled(
            paths.map((path) => gitService.getRepositorySummary({ workspacePath: path })),
          );
          paths = [
            ...new Set(
              summaries.flatMap((result, index) => {
                // 单目录失败不能清空其他仓库；错误保留目录归属，成功仓库仍按 repoRoot 去重。
                if (result.status === "rejected") {
                  logger.warn("[WorkspaceGitContext] 读取目录 Git 状态失败", {
                    path: paths[index],
                    error: result.reason,
                  });
                  failures.push({ path: paths[index]!, error: String(result.reason) });
                  return [];
                }
                return result.value.isRepository ? [result.value.repoRoot] : [];
              }),
            ),
          ];
        }
        if (!disposed)
          setState({ key, service: projectService, paths, failures, projectId: binding.projectId });
      } catch (error) {
        if (!disposed) {
          logger.warn("[WorkspaceGitContext] 读取目录绑定失败", { workspacePath, taskId, error });
          setState({
            key,
            service: projectService,
            paths: [],
            projectId: null,
            error: String(error),
          });
        }
      }
    })();
    return () => {
      disposed = true;
    };
  }, [
    projectService,
    gitService,
    key,
    workspacePath,
    workspaceIdentity,
    taskId,
    revision,
    repositoriesOnly,
  ]);
  return state?.key === key && state.service === projectService ? state : null;
}

function useDirectoryGit(path: string, revision: number) {
  const { gitService } = useServices();
  const [state, setState] = useState<{
    path: string;
    service: typeof gitService;
    summary?: GitRepositorySummary;
    comparison?: GitBranchComparison;
    comparisonError?: boolean;
    dirtyFileCount?: number;
    error?: string;
  } | null>(null);
  useEffect(() => {
    let disposed = false;
    // 刷新保留操作宿主，避免提交后刷新卸载仍在执行的推送/分支确认对话框。
    void (async () => {
      try {
        const directory = await gitService.getRepositorySummary({ workspacePath: path });
        // 服务会按 workspace 子目录过滤文件；仓库级 Changes 必须显式使用 repoRoot。
        const summary =
          directory.isRepository && directory.repoRoot !== path
            ? await gitService.getRepositorySummary({ workspacePath: directory.repoRoot })
            : directory;
        let comparison: GitBranchComparison | undefined;
        let comparisonError = false;
        // upstream 比较与本地分支/提交独立，比较失败不能卸载可用的操作入口。
        if (summary.isRepository) {
          try {
            comparison = await gitService.getBranchComparison({ workspacePath: summary.repoRoot });
          } catch (error) {
            comparisonError = true;
            logger.warn("[WorkspaceGitContext] 读取上游差异失败", { path, error });
          }
        }
        const dirty =
          summary.isRepository && summary.isDirty
            ? await Promise.all(
                ["staged", "unstaged"].map((sourceId) =>
                  gitService.getChanges({
                    workspacePath: summary.repoRoot,
                    sourceId: sourceId as "staged" | "unstaged",
                  }),
                ),
              )
            : [];
        const dirtyFileCount = new Set(dirty.flat().map((change) => change.path)).size;
        if (!disposed)
          setState({
            path,
            service: gitService,
            summary,
            comparison,
            comparisonError,
            dirtyFileCount,
          });
      } catch (error) {
        if (!disposed) {
          logger.warn("[WorkspaceGitContext] 读取 Git 状态失败", { path, error });
          setState({ path, service: gitService, error: String(error) });
        }
      }
    })();
    return () => {
      disposed = true;
    };
  }, [gitService, path, revision]);
  return state?.path === path && state.service === gitService ? state : null;
}

export function WorkspaceGitDirectoryGroup({
  path,
  worktreeId,
  workspaceIdentity,
  remoteSessionId,
  revision,
  onRefresh,
  onOpenReview,
  onOpenGitAction,
  variant = "directory",
}: {
  path: string;
  worktreeId?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  revision: number;
  onRefresh: () => void;
  onOpenReview?: (source: CodeViewerSource) => void;
  onOpenGitAction?: (summary: GitRepositorySummary) => void;
  variant?: "directory" | "capsule";
}) {
  const { intl, locale } = useZCodeIntl();
  const DirectoryIcon = worktreeId ? FolderGit2 : Folder;
  const state = useDirectoryGit(path, revision);
  const summary = state?.summary;
  // 截断时 changes 只是部分文件，行数用服务给出的真实总数；总数读取失败时不显示行数。
  const truncation = state?.comparison?.truncation;
  const stats = truncation
    ? truncation.total
    : state?.comparison?.changes.reduce(
        (total, change) => ({
          added: total.added + change.added,
          removed: total.removed + change.removed,
        }),
        { added: 0, removed: 0 },
      );
  const number = new Intl.NumberFormat(locale);
  const msg = (id: string) => intl.formatMessage({ id });
  return (
    <section
      data-testid="workspace-git-directory"
      data-directory-path={path}
      className="min-w-0 border-b border-border/50 py-2 first:pt-0 last:border-0 last:pb-0"
    >
      <div className="flex items-start gap-2 px-2 py-1 text-ui-base">
        <DirectoryIcon className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-all">
              {variant === "capsule" ? "Git · " : ""}
              {getPathLeaf(path)}
            </span>
            {worktreeId ? (
              <span
                data-worktree=""
                className="rounded-md bg-tag px-1 text-ui-xs text-foreground-subtle"
              >
                {worktreeId}
              </span>
            ) : null}
          </div>
          <WorkspaceContextPath
            workspacePath={path}
            workspaceIdentity={workspaceIdentity}
            remoteSessionId={remoteSessionId}
          />
        </div>
      </div>
      {!state ? (
        <div className="px-2 py-1 text-ui-sm text-foreground-subtle">{msg("common.loading")}</div>
      ) : state.error ? (
        <div role="alert" className="px-2 py-1 text-ui-sm text-destructive">
          {msg("git.error.title")}
        </div>
      ) : summary?.isRepository ? (
        <>
          <div data-testid="workspace-git-branch">
            <GitBranchSwitcher
              workspacePath={summary.repoRoot}
              gitSummary={summary}
              dirtyFileCount={state?.dirtyFileCount ?? 0}
              onRefreshGit={onRefresh}
              restoreFocusToTrigger
              popoverSide="bottom"
              className="w-full p-0"
              // 分支按钮默认是 28px / 4px 间距；目录菜单需与其他操作共用行高和文字起点。
              triggerClassName="h-8 w-full justify-start gap-2 rounded-md border-0 bg-transparent px-2 text-ui-base"
              // 浮层有完整行宽，不能沿用工具栏标签的 100px 上限而提前截断分支名。
              renderTriggerLabel={(label) => (
                <span className="min-w-0 flex-1 truncate text-left">{label}</span>
              )}
            />
          </div>
          {!summary.trackingBranchName ? (
            <div className="px-2 pb-1 pl-8 text-ui-xs text-foreground-subtle">
              {msg("workspace.context.noUpstream")}
            </div>
          ) : null}
          {/* 文件数决定显隐，二进制或重命名可能是 +0 -0；错误不能当成空列表隐藏。 */}
          {state.comparisonError || Boolean(state.comparison?.changes.length) ? (
            <Button
              data-testid="workspace-git-changes"
              data-has-upstream={Boolean(summary.trackingBranchName)}
              variant="ghost"
              className="h-8 w-full justify-start gap-2 border-0 px-2 text-ui-base"
              disabled={!state.comparison || !onOpenReview}
              onClick={() =>
                onOpenReview?.({
                  type: "repository-review",
                  title: msg("sidePane.review"),
                  workspacePath: summary.repoRoot,
                  workspaceIdentity,
                  workspaceRemoteSessionId: remoteSessionId,
                })
              }
            >
              <FileDiff className="size-4 text-foreground-subtle" />
              {/* 两个入口共用含未提交修改的仓库差异，避免与会话文件变更混淆。 */}
              <span>{msg("workspace.context.pendingSyncChanges")}</span>
              {/* 超过 Git 输出上限且总数也读不到时，不能把部分行数展示成确定值。 */}
              {truncation && !truncation.total ? (
                <span className="ml-auto min-w-0 whitespace-normal text-right text-ui-xs text-foreground-subtle">
                  {msg("git.branchComparison.truncatedShort")}
                </span>
              ) : stats ? (
                <span className="ml-auto flex gap-1 text-ui-sm tabular-nums">
                  <span className="text-diff-added">+{number.format(stats.added)}</span>
                  <span className="text-diff-removed">−{number.format(stats.removed)}</span>
                </span>
              ) : (
                <span className="ml-auto min-w-0 whitespace-normal text-right text-ui-xs text-foreground-subtle">
                  {msg(state.comparisonError ? "git.error.title" : "workspace.context.noUpstream")}
                </span>
              )}
            </Button>
          ) : null}
          <GitActionMenu
            workspacePath={summary.repoRoot}
            workspaceIdentity={workspaceIdentity}
            gitSummary={summary}
            onRefreshGit={onRefresh}
            triggerLayout="workspace-context"
            onOpenRequest={onOpenGitAction ? () => onOpenGitAction(summary) : undefined}
          />
        </>
      ) : null}
    </section>
  );
}

// 提交对话框不能挂在目录浮层内，否则关闭浮层会同时卸载对话框。
export function WorkspaceGitActionDialog({
  summary,
  revision,
  onRefresh,
  workspaceIdentity,
}: {
  summary: GitRepositorySummary;
  revision: number;
  onRefresh: () => void;
  workspaceIdentity?: string;
}) {
  const current = useDirectoryGit(summary.repoRoot, revision);
  return (
    <GitActionMenu
      dialogOnly
      workspacePath={summary.repoRoot}
      workspaceIdentity={workspaceIdentity}
      gitSummary={current?.summary ?? summary}
      onRefreshGit={onRefresh}
    />
  );
}

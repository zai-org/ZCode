// 设置页 Worktrees 的一行（docs/git/worktree.md §3.10）：主标题是任务名，路径只出现在提示与"复制路径"中。
// 打开方式按设备选择：本机用本机编辑器与文件管理器；远端设备按远程通用规则（SSH 用 VS Code Remote，
// WSL 可用资源管理器，Docker 只能复制路径）。
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, Ellipsis, GitBranch, Trash2 } from "lucide-react";
import {
  buildServerRemoteWorkspaceIdentity,
  createOpenInEditorRemoteTarget,
  type EditorInfo,
  type OpenInEditorRemoteTarget,
} from "@zcode/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Spinner } from "@/components/ui/spinner.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useFileContextActions } from "@/hooks/useFileContextActions.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useRemoteDevicePresentationInput } from "@/hooks/useSourceServerStatuses.js";
import { useRelativeTime, useZCodeIntl } from "@/i18n/IntlProvider.js";
import { readLastSelectedEditorId } from "@/lib/editorPreference.js";
import { getEditorDisplayName, isFileManagerOpenTarget } from "@/lib/openWithEditors.js";
import { resolveWorkspaceEditorSelection } from "@/lib/workspaceEditorSelection.js";
import { logger } from "@/logger.js";
import type { SettingsScopeDevice } from "@/settings-scope/index.js";
import { formatBytes } from "@/resource-manager/resourceUsageView.js";
import { getFileManagerLabel } from "@/workspace-file-tree/helpers.js";
import type {
  ManagedWorktreeError,
  ManagedWorktreeInventoryEntry,
  ManagedWorktreeInventoryTask,
  ManagedWorktreeUsage,
} from "@/managed-worktrees/contract.js";

type ZCodeIntl = ReturnType<typeof useZCodeIntl>["intl"];

/** 打开任务的目标；远端设备的 identity 由 renderer 按设备构造（§3.10）。 */
export interface WorktreeTaskTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

export interface WorktreeOpenActions {
  /** 在编辑器中打开；null = 这台设备没有可用编辑器。 */
  editor: EditorInfo | null;
  remoteTarget?: OpenInEditorRemoteTarget;
  /** 本机或 WSL：可以在文件管理器中显示。 */
  canReveal: boolean;
  /** 本机任务 workspacePath 直接打开；远端任务带该设备的 stable identity。 */
  toTaskTarget(task: ManagedWorktreeInventoryTask): WorktreeTaskTarget;
}

/** 本机与各远端设备的打开方式；远端连接参数只取自本机管理快照（已去除凭据）。 */
export function useWorktreeOpenActions(device: SettingsScopeDevice): WorktreeOpenActions {
  const platform = usePlatform();
  const sourceServerId = device.kind === "remote" ? device.sourceServerId : null;
  const presentation = useRemoteDevicePresentationInput(sourceServerId ?? undefined);
  const remoteTarget = useMemo(
    () => (presentation?.target ? createOpenInEditorRemoteTarget(presentation.target) : undefined),
    [presentation?.target],
  );
  const [installed, setInstalled] = useState<EditorInfo[]>([]);
  useEffect(() => {
    let disposed = false;
    platform
      .getInstalledEditors()
      .then((editors) => {
        if (!disposed) setInstalled(editors);
      })
      .catch((error: unknown) => {
        logger.warn("[managed-worktree] 获取已安装编辑器失败", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      disposed = true;
    };
  }, [platform]);
  return useMemo(() => {
    // 远端设备但快照里没有连接参数（例如旧格式线路）时不提供编辑器：本机编辑器打不开远端路径。
    const unknownRemote = device.kind === "remote" && !remoteTarget;
    const selection = resolveWorkspaceEditorSelection({
      installedEditors: unknownRemote ? [] : installed,
      selectedEditorId: readLastSelectedEditorId(),
      ...(remoteTarget ? { remoteTarget } : {}),
    });
    // 文件管理器单独成项，不作为编辑器候选。
    const editor =
      selection.availableEditors.find(
        (item) => item.id === selection.selectedEditor?.id && !isFileManagerOpenTarget(item),
      ) ??
      selection.availableEditors.find((item) => !isFileManagerOpenTarget(item)) ??
      null;
    return {
      editor,
      ...(remoteTarget ? { remoteTarget } : {}),
      canReveal: device.kind === "local" || remoteTarget?.kind === "wsl",
      toTaskTarget: (task) =>
        sourceServerId
          ? {
              workspacePath: task.workspacePath,
              workspaceIdentity: buildServerRemoteWorkspaceIdentity({
                serverId: sourceServerId,
                workspacePath: task.workspacePath,
              }),
              taskId: task.taskId,
            }
          : { workspacePath: task.workspacePath, taskId: task.taskId },
    };
  }, [device.kind, installed, remoteTarget, sourceServerId]);
}

/** 主标题：使用它的第一个任务的标题；没有任务时为 `<仓库名> · <bucket>`。 */
export function worktreeTitle(intl: ZCodeIntl, entry: ManagedWorktreeInventoryEntry): string {
  const [first] = entry.tasks;
  if (first)
    return first.title || intl.formatMessage({ id: "git.managedWorktree.manage.untitledTask" });
  return intl.formatMessage(
    { id: "git.managedWorktree.name" },
    { repo: entry.name, bucket: entry.bucket },
  );
}

/** 只按结构化 code（及 in-use 的 detail）选择文案，不解析 git 原始报错；通用失败附带诊断信息。 */
function describeError(
  intl: ZCodeIntl,
  error: ManagedWorktreeError,
): { message: string; detail?: string } {
  const msg = (id: string) => intl.formatMessage({ id: `git.managedWorktree.manage.${id}` });
  if (error.code === "worktree-dirty") return { message: msg("error.dirty") };
  if (error.code === "worktree-in-use" && error.detail === "running")
    return { message: msg("error.running") };
  if (error.code === "worktree-in-use" && error.detail === "terminal")
    return { message: msg("error.terminal") };
  if (error.code === "worktree-in-use" && error.detail === "creating")
    return { message: msg("error.creating") };
  if (error.code === "worktree-in-use" && error.detail === "tasks")
    return { message: msg("error.tasks") };
  if (error.code === "worktree-in-use" && error.detail === "removing")
    return { message: msg("error.removing") };
  if (error.code === "session-close-failed") return { message: msg("error.sessionClose") };
  return { message: msg("error.generic"), detail: error.detail || error.code };
}

function StatusBadge({
  tone,
  children,
  testId,
}: {
  tone: "neutral" | "warning" | "destructive";
  children: string;
  testId?: string;
}) {
  return (
    <Badge
      data-testid={testId}
      className={cn(
        "h-5 rounded-md px-1.5 text-ui-xs font-medium",
        tone === "warning" && "bg-warning-surface text-warning-surface-foreground",
        tone === "destructive" && "bg-destructive-surface text-destructive-surface-foreground",
        tone === "neutral" && "bg-tag text-foreground-subtle",
      )}
    >
      {children}
    </Badge>
  );
}

function TaskActions({
  tasks,
  onOpen,
}: {
  tasks: ManagedWorktreeInventoryTask[];
  onOpen(task: ManagedWorktreeInventoryTask): void;
}) {
  const { intl } = useZCodeIntl();
  const msg = (id: string) => intl.formatMessage({ id: `git.managedWorktree.manage.${id}` });
  const [task] = tasks;
  if (!task) return null;
  if (tasks.length === 1)
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="rounded-lg"
        data-testid="managed-worktree-open-task"
        onClick={() => onOpen(task)}
      >
        {msg("openTask")}
      </Button>
    );
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="rounded-lg"
          data-testid="managed-worktree-open-task"
        >
          {msg("openTask")}
          <ChevronDown data-icon="inline-end" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-80">
        {tasks.map((item) => (
          <DropdownMenuItem
            key={`${item.workspacePath}:${item.taskId}`}
            data-testid="managed-worktree-task-item"
            onSelect={() => onOpen(item)}
          >
            <span className="min-w-0 flex-1 break-words">{item.title || msg("untitledTask")}</span>
            {item.archived ? (
              <span className="shrink-0 text-ui-sm text-foreground-subtlest">
                {msg("archived")}
              </span>
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function WorktreeInventoryRow({
  entry,
  usage,
  measured,
  removingLocally,
  rowError,
  openActions,
  onOpenTask,
  onDelete,
  onPrune,
}: {
  entry: ManagedWorktreeInventoryEntry;
  usage: ManagedWorktreeUsage | null | undefined;
  /** 已经算过占用空间（结果可能为 null：目录读不到）。 */
  measured: boolean;
  /** 本页刚发起删除、Host 还没确认的条目，同样显示"删除中"。 */
  removingLocally: boolean;
  rowError?: ManagedWorktreeError;
  openActions: WorktreeOpenActions;
  onOpenTask?(target: WorktreeTaskTarget): void;
  onDelete(): void;
  onPrune(): Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const msg = (id: string, values?: Record<string, string>) =>
    intl.formatMessage({ id: `git.managedWorktree.manage.${id}` }, values);
  const relative = useRelativeTime();
  const platform = usePlatform();
  const { copyPath, revealInFileManager } = useFileContextActions({
    canOpenLocalFileManager: openActions.canReveal,
    isRemoteWorkspace: Boolean(openActions.remoteTarget),
    ...(openActions.remoteTarget ? { remoteTarget: openActions.remoteTarget } : {}),
  });
  const [pruning, setPruning] = useState(false);
  const [pruneError, setPruneError] = useState<string | null>(null);

  const removing = removingLocally || entry.removal?.status === "removing";
  const removeFailed = entry.removal?.status === "failed" ? entry.removal.error : null;
  const error = rowError ?? removeFailed;
  const described = error
    ? describeError(intl, error)
    : pruneError
      ? { message: msg("pruneFailed"), detail: pruneError }
      : null;
  const ok = entry.state === "ok";
  const title = worktreeTitle(intl, entry);
  const branch = entry.branchName
    ? entry.branchName
    : entry.head
      ? msg("detached", { sha: entry.head.slice(0, 7) })
      : null;
  const lastModifiedAt = usage?.lastModifiedAt ?? null;
  const times = [
    entry.createdAt !== null ? msg("created", { time: relative(entry.createdAt) }) : null,
    lastModifiedAt !== null ? msg("modified", { time: relative(lastModifiedAt) }) : null,
  ].filter((value): value is string => value !== null);
  // 源仓库不存在时无法检查改动，有任务使用就不能删除；普通脏目录由确认框告知丢弃风险。
  // 删除未完成（git 删到一半，§3.11）不在这里：里面没有可丢失的改动，总能再次删除。
  const deleteBlockedReason =
    entry.tasks.length === 0
      ? undefined
      : entry.state === "source-missing"
        ? msg("error.tasks")
        : entry.dirty && !entry.supportsConfirmedTaskRemoval
          ? msg("error.dirty")
          : undefined;

  const openInEditor = async () => {
    const editor = openActions.editor;
    if (!editor) return;
    const result = await platform.openInEditor(editor.id, entry.path, {
      pathKind: "directory",
      ...(openActions.remoteTarget ? { remoteTarget: openActions.remoteTarget } : {}),
    });
    if (result.success) return;
    logger.warn("[managed-worktree] 在编辑器中打开 worktree 失败", {
      path: entry.path,
      editor: editor.id,
      error: result.error ?? "unknown-error",
    });
    toast(msg("openInEditorFailed", { editor: getEditorDisplayName(editor, intl) }));
  };

  const prune = async () => {
    setPruning(true);
    setPruneError(null);
    try {
      await onPrune();
      logger.info("[managed-worktree] 已清理缺失 worktree 记录", { sourceRoot: entry.sourceRoot });
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[managed-worktree] 清理 worktree 记录失败", {
        sourceRoot: entry.sourceRoot,
        error: detail,
      });
      setPruneError(detail);
    } finally {
      setPruning(false);
    }
  };

  return (
    <div
      data-testid="managed-worktree-row"
      data-path={entry.path}
      data-state={entry.state}
      data-busy-rejection={
        error?.code === "worktree-in-use" && error.detail === "running" ? "true" : undefined
      }
      data-removing={removing ? "true" : undefined}
      className="flex min-w-0 flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-3"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <ControlHintTooltip title={entry.path} triggerClassName="min-w-0 max-w-full">
            <span className="block min-w-0 truncate text-ui-base font-medium text-foreground">
              {title}
            </span>
          </ControlHintTooltip>
          {entry.tasks.length === 0 ? (
            <StatusBadge tone="neutral">{msg("status.noTasks")}</StatusBadge>
          ) : null}
          {entry.dirty ? <StatusBadge tone="warning">{msg("status.dirty")}</StatusBadge> : null}
          {entry.state === "missing" ? (
            <StatusBadge tone="neutral">{msg("status.missing")}</StatusBadge>
          ) : null}
          {entry.state === "source-missing" ? (
            <StatusBadge tone="warning">{msg("status.sourceMissing")}</StatusBadge>
          ) : null}
          {entry.state === "removal-leftover" ? (
            <StatusBadge tone="warning">{msg("status.removalLeftover")}</StatusBadge>
          ) : null}
          {entry.creating ? (
            <StatusBadge tone="neutral">{msg("status.creating")}</StatusBadge>
          ) : null}
          {removing ? (
            <StatusBadge tone="neutral" testId="managed-worktree-status-removing">
              {msg("status.removing")}
            </StatusBadge>
          ) : removeFailed ? (
            <StatusBadge tone="destructive">{msg("status.removeFailed")}</StatusBadge>
          ) : null}
        </div>
        {branch ? (
          <div className="flex min-w-0 items-center gap-1.5 text-ui-sm text-foreground-subtle">
            <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
            {/* 分支名与提交说明都可能很长：两者都允许截断，窄屏下不溢出行。 */}
            <span className="min-w-0 truncate font-mono">{branch}</span>
            {entry.commitSubject ? (
              <>
                <span className="shrink-0" aria-hidden="true">
                  ·
                </span>
                <span className="min-w-0 flex-1 truncate">{entry.commitSubject}</span>
              </>
            ) : null}
          </div>
        ) : null}
        {times.length > 0 ? (
          <div className="text-ui-sm text-foreground-subtlest">{times.join(" · ")}</div>
        ) : null}
        {described ? (
          <p role="alert" className="break-words text-ui-sm text-destructive">
            {described.message}
            {described.detail ? (
              <span className="mt-0.5 block break-all font-mono text-foreground-subtle">
                {described.detail}
              </span>
            ) : null}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-row items-center justify-between gap-2 sm:flex-col sm:items-end">
        <ControlHintTooltip title={msg("sizeEstimate")}>
          <span
            data-testid="managed-worktree-size"
            data-bytes={usage ? String(usage.bytes) : undefined}
            className="text-ui-sm tabular-nums text-foreground-subtle"
          >
            {entry.state === "missing" || removing
              ? null
              : !measured
                ? msg("measuring")
                : usage
                  ? formatBytes(usage.bytes)
                  : null}
          </span>
        </ControlHintTooltip>
        <div className="flex items-center gap-1">
          {removing ? (
            <Spinner className="size-3.5 text-foreground-subtle" />
          ) : (
            <>
              {onOpenTask ? (
                <TaskActions
                  tasks={entry.tasks}
                  onOpen={(task) => onOpenTask(openActions.toTaskTarget(task))}
                />
              ) : null}
              {entry.state === "missing" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="rounded-lg"
                  data-testid="managed-worktree-prune"
                  disabled={pruning || !entry.sourceRoot}
                  onClick={() => void prune()}
                >
                  {pruning ? <Spinner className="size-3.5" /> : null}
                  {msg("prune")}
                </Button>
              ) : entry.creating ? null : (
                <ControlHintTooltip title={deleteBlockedReason ?? msg("delete")}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-md"
                    aria-label={msg("delete")}
                    aria-disabled={deleteBlockedReason ? true : undefined}
                    data-testid="managed-worktree-delete"
                    className={cn(
                      "text-foreground-subtle hover:text-destructive",
                      deleteBlockedReason &&
                        "cursor-not-allowed opacity-50 hover:bg-transparent hover:text-foreground-subtle",
                    )}
                    onClick={() => {
                      if (!deleteBlockedReason) onDelete();
                    }}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </ControlHintTooltip>
              )}
            </>
          )}
          <DropdownMenu modal={false}>
            <ControlHintTooltip title={msg("more")}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  aria-label={msg("more")}
                  data-testid="managed-worktree-more"
                  className="text-foreground-subtle hover:text-foreground"
                >
                  <Ellipsis className="size-3.5" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
            </ControlHintTooltip>
            <DropdownMenuContent align="end">
              {ok && openActions.editor ? (
                <DropdownMenuItem
                  data-testid="managed-worktree-open-editor"
                  onSelect={() => void openInEditor()}
                >
                  {intl.formatMessage(
                    { id: "appHeader.openInEditor" },
                    { editor: getEditorDisplayName(openActions.editor, intl) },
                  )}
                </DropdownMenuItem>
              ) : null}
              {entry.state !== "missing" && openActions.canReveal ? (
                <DropdownMenuItem
                  data-testid="managed-worktree-reveal"
                  onSelect={() => void revealInFileManager({ path: entry.path, kind: "directory" })}
                >
                  {getFileManagerLabel(intl)}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                data-testid="managed-worktree-copy-path"
                onSelect={() => void copyPath({ path: entry.path, kind: "directory" })}
              >
                {intl.formatMessage({ id: "appHeader.copyPath" })}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>
  );
}

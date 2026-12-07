// 设置 › Worktrees（docs/git/worktree.md §3.10、§3.11）：按设备列出全部受管 worktree。
// 设备选择与记忆页相同（只选设备，不选项目）；列表、删除状态只读所选设备 Host 的 inventory 服务。
import { useMemo, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import {
  GIT_BINARY_UNAVAILABLE_ERROR,
  MANAGED_WORKTREE_UNSUPPORTED_DEVICE_ERROR,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Spinner } from "@/components/ui/spinner.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { SettingsWorktreesTarget } from "@/lib/settingsNavigation.js";
import { formatBytes } from "@/resource-manager/resourceUsageView.js";
import {
  LOCAL_USER_SCOPE_KEY,
  SettingsScopeBlockedNotice,
  remoteUserScopeKey,
  resolveSettingsScopeBlock,
  useSettingsScope,
  type SettingsScopeDevice,
} from "@/settings-scope/index.js";
import { PluginScopeMenu } from "@/settings/PluginScopeMenu.js";
import type {
  IManagedWorktreeInventoryService,
  ManagedWorktreeInventoryEntry,
} from "@/managed-worktrees/contract.js";
import {
  WorktreeInventoryRow,
  useWorktreeOpenActions,
  worktreeTitle,
  type WorktreeTaskTarget,
} from "@/managed-worktrees/WorktreeInventoryRow.js";
import { useWorktreeInventory } from "@/managed-worktrees/useWorktreeInventory.js";

const ALL_PROJECTS = "__all__";
const UNASSIGNED = "__unassigned__";

export interface WorktreesSettingsSectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  /** 项目菜单 › Worktrees 的落点：预选设备与项目。 */
  initialTarget?: SettingsWorktreesTarget;
  onOpenTask?(target: WorktreeTaskTarget): void;
}

/** 设备选择与其他配置页同源；worktree 属于设备，不提供项目级 Scope。 */
export function WorktreesSettingsSection({
  workspacePath,
  workspaceIdentity,
  initialTarget,
  onOpenTask,
}: WorktreesSettingsSectionProps) {
  // 本机项目的落点按本机路径解析默认设备；远端项目直接选中该设备的「用户」。
  const scope = useSettingsScope({
    workspacePath: initialTarget ? initialTarget.workspacePath : workspacePath,
    workspaceIdentity: initialTarget ? null : workspaceIdentity,
    ...(initialTarget?.sourceServerId
      ? { initialScopeKey: remoteUserScopeKey(initialTarget.sourceServerId) }
      : {}),
  });
  const groups = useMemo(
    () =>
      scope.groups
        .map((group) => ({
          ...group,
          options: group.options.filter((option) => option.kind === "user"),
        }))
        .filter((group) => group.options.length > 0),
    [scope.groups],
  );
  const blocked = resolveSettingsScopeBlock(scope, true);
  const user = scope.user.status === "ready" ? scope.user : null;
  // 落点项目只属于它所在的设备；切到其他设备后不再按它过滤。
  const targetScopeKey = initialTarget?.sourceServerId
    ? remoteUserScopeKey(initialTarget.sourceServerId)
    : LOCAL_USER_SCOPE_KEY;
  const initialProject =
    initialTarget && scope.selectedScopeKey === targetScopeKey
      ? { id: initialTarget.projectId, name: initialTarget.projectName }
      : undefined;
  const deviceMenu = (
    <PluginScopeMenu
      groups={groups}
      selectedScopeKey={scope.selectedScopeKey}
      selectedDevice={scope.device}
      triggerTestId="settings-worktrees-device-trigger"
      onScopeKeyChange={scope.setSelectedScopeKey}
    />
  );
  const inventory = user?.unscopedServices.managedWorktreeInventoryService;

  return (
    <div className="space-y-6" data-testid="worktrees-settings-section">
      {blocked ? (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-3">{deviceMenu}</div>
          <SettingsScopeBlockedNotice state={blocked} device={scope.device} />
        </>
      ) : user && inventory ? (
        // 切换设备时卸载旧列表，防止旧设备的条目、占用空间与删除状态短暂显示在新设备下。
        <WorktreeDeviceList
          key={scope.selectedScopeKey}
          service={inventory}
          device={scope.device}
          deviceMenu={deviceMenu}
          {...(initialProject ? { initialProject } : {})}
          {...(onOpenTask ? { onOpenTask } : {})}
        />
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-3">{deviceMenu}</div>
          {user ? <UnsupportedDeviceNotice /> : null}
        </>
      )}
    </div>
  );
}

function UnsupportedDeviceNotice() {
  const { intl } = useZCodeIntl();
  return (
    <div
      data-testid="worktrees-device-unsupported"
      className="rounded-xl border border-dashed border-border px-4 py-3 text-ui-base text-foreground-subtle"
    >
      {intl.formatMessage({ id: "git.managedWorktree.manage.unsupportedDevice" })}
    </div>
  );
}

interface WorktreeGroup {
  key: string;
  name: string;
  entries: ManagedWorktreeInventoryEntry[];
}

/** 按项目分组，"未关联项目"在最后；组内按创建时间从新到旧。 */
function groupEntries(
  entries: readonly ManagedWorktreeInventoryEntry[],
  unassignedName: string,
): WorktreeGroup[] {
  const groups = new Map<string, WorktreeGroup>();
  for (const entry of entries) {
    const key = entry.project?.id ?? UNASSIGNED;
    const group = groups.get(key) ?? {
      key,
      name: entry.project?.name ?? unassignedName,
      entries: [],
    };
    group.entries.push(entry);
    groups.set(key, group);
  }
  for (const group of groups.values())
    group.entries.sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0));
  return [...groups.values()].sort((left, right) => {
    if (left.key === UNASSIGNED) return 1;
    if (right.key === UNASSIGNED) return -1;
    return left.name.localeCompare(right.name);
  });
}

/**
 * 合计只在可见条目都已算出占用空间后显示；目录缺失与删除中的条目不计算、不计入。
 * 返回 null 表示还在计算。
 */
function sumUsage(
  entries: readonly ManagedWorktreeInventoryEntry[],
  usage: ReadonlyMap<string, { bytes: number } | null>,
): number | null {
  let total = 0;
  for (const entry of entries) {
    if (entry.state === "missing" || entry.removal?.status === "removing") continue;
    if (!usage.has(entry.path)) return null;
    total += usage.get(entry.path)?.bytes ?? 0;
  }
  return total;
}

function WorktreeDeviceList({
  service,
  device,
  deviceMenu,
  initialProject,
  onOpenTask,
}: {
  service: IManagedWorktreeInventoryService;
  device: SettingsScopeDevice;
  deviceMenu: ReactNode;
  initialProject?: { id: string; name: string };
  onOpenTask?(target: WorktreeTaskTarget): void;
}) {
  const { intl } = useZCodeIntl();
  const msg = (id: string, values?: Record<string, string>) =>
    intl.formatMessage({ id: `git.managedWorktree.manage.${id}` }, values);
  const inventory = useWorktreeInventory(service);
  const openActions = useWorktreeOpenActions(device);
  const [projectFilter, setProjectFilter] = useState(initialProject?.id ?? ALL_PROJECTS);
  const [confirming, setConfirming] = useState<ManagedWorktreeInventoryEntry | null>(null);
  const unassignedName = msg("unassigned");

  const entries = useMemo(() => inventory.entries ?? [], [inventory.entries]);
  const allGroups = useMemo(() => groupEntries(entries, unassignedName), [entries, unassignedName]);
  const visibleGroups = allGroups.filter(
    (group) => projectFilter === ALL_PROJECTS || group.key === projectFilter,
  );
  const visibleEntries = visibleGroups.flatMap((group) => group.entries);
  const total = sumUsage(visibleEntries, inventory.usage);
  const filterKnown =
    projectFilter === ALL_PROJECTS || allGroups.some((g) => g.key === projectFilter);

  const formatCount = (count: number, bytes: number | null) => {
    const plural = count === 1 ? ".one" : "";
    return bytes === null
      ? msg(`summaryCount${plural}`, { count: String(count) })
      : msg(`summary${plural}`, { count: String(count), size: formatBytes(bytes) });
  };

  const confirmRemove = () => {
    const target = confirming;
    if (!target) return;
    setConfirming(null);
    // 只按本次确认框实际展示的丢弃警告发送 force，不把刷新后的状态当成用户确认。
    void inventory.remove(target, target.dirty === true);
  };

  // 远端设备的 Core 没有声明 managedWorktrees 能力（旧版本）：Host 返回"设备不支持"（§3.13）。
  if (inventory.error === MANAGED_WORKTREE_UNSUPPORTED_DEVICE_ERROR)
    return (
      <>
        <div className="flex min-w-0 flex-wrap items-center gap-3">{deviceMenu}</div>
        <UnsupportedDeviceNotice />
      </>
    );

  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        {deviceMenu}
        {allGroups.length > 0 || initialProject ? (
          <Select value={projectFilter} onValueChange={setProjectFilter}>
            <SelectTrigger
              data-testid="worktrees-project-filter"
              size="lg"
              className="w-full min-w-0 sm:w-48"
              aria-label={msg("projectFilter")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_PROJECTS} data-testid="worktrees-project-filter-all">
                {msg("allProjects")}
              </SelectItem>
              {allGroups.map((group) => (
                <SelectItem
                  key={group.key}
                  value={group.key}
                  data-testid={`worktrees-project-filter-${group.key === UNASSIGNED ? "unassigned" : group.key}`}
                >
                  {group.name}
                </SelectItem>
              ))}
              {/* 落点项目没有 worktree 时仍保留选中项，页面显示"这个项目没有 worktree"。 */}
              {!filterKnown && initialProject ? (
                <SelectItem value={initialProject.id}>{initialProject.name}</SelectItem>
              ) : null}
            </SelectContent>
          </Select>
        ) : null}
        {inventory.entries !== null ? (
          <span
            data-testid="worktrees-summary"
            className="text-ui-sm tabular-nums text-foreground-subtle"
          >
            {formatCount(visibleEntries.length, total)}
          </span>
        ) : null}
        <ControlHintTooltip title={msg("refresh")}>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            className="ml-auto"
            aria-label={msg("refresh")}
            data-testid="worktrees-refresh"
            disabled={inventory.loading}
            onClick={() => void inventory.refresh()}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
          </Button>
        </ControlHintTooltip>
      </div>

      {inventory.error ? (
        <div
          role="alert"
          data-testid="managed-worktrees-error"
          className="flex min-w-0 flex-wrap items-center gap-3 text-ui-base text-destructive"
        >
          <span>{msg("loadFailed")}</span>
          <span className="min-w-0 break-all font-mono text-ui-sm text-foreground-subtle">
            {inventory.error === GIT_BINARY_UNAVAILABLE_ERROR
              ? intl.formatMessage({ id: "git.empty.gitUnavailableDescription" })
              : inventory.error}
          </span>
          <Button variant="outline" onClick={() => void inventory.reload()}>
            {intl.formatMessage({ id: "common.retry" })}
          </Button>
        </div>
      ) : null}

      {inventory.entries === null ? (
        inventory.loading ? (
          <div className="flex items-center gap-2 py-6 text-ui-base text-foreground-subtle">
            <Spinner />
            {intl.formatMessage({ id: "common.loading" })}
          </div>
        ) : null
      ) : visibleGroups.length === 0 ? (
        <div
          data-testid="managed-worktrees-empty"
          className="rounded-xl border border-dashed border-border px-4 py-3 text-ui-base text-foreground-subtle"
        >
          {msg(projectFilter === ALL_PROJECTS ? "empty" : "emptyFiltered")}
        </div>
      ) : (
        visibleGroups.map((group) => {
          const groupTotal = sumUsage(group.entries, inventory.usage);
          return (
            <section
              key={group.key}
              data-testid="managed-worktree-group"
              data-project-id={group.key === UNASSIGNED ? "" : group.key}
              className="flex min-w-0 flex-col gap-2"
            >
              <div className="flex min-w-0 items-baseline justify-between gap-3 px-1">
                <h3 className="min-w-0 truncate text-ui-base font-medium text-foreground">
                  {group.name}
                </h3>
                <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtlest">
                  {formatCount(group.entries.length, groupTotal)}
                </span>
              </div>
              <ul className="overflow-hidden rounded-xl bg-surface">
                {group.entries.map((entry, index) => (
                  <li key={entry.path}>
                    {index > 0 ? <div className="h-px bg-border/50" aria-hidden="true" /> : null}
                    <WorktreeInventoryRow
                      entry={entry}
                      usage={inventory.usage.get(entry.path)}
                      measured={inventory.usage.has(entry.path)}
                      removingLocally={inventory.localRemovals.has(entry.path)}
                      rowError={inventory.rowErrors.get(entry.path)}
                      openActions={openActions}
                      {...(onOpenTask ? { onOpenTask } : {})}
                      onDelete={() => setConfirming(entry)}
                      onPrune={async () => {
                        if (!entry.sourceRoot) return;
                        await service.pruneWorktrees({ sourceRoot: entry.sourceRoot });
                      }}
                    />
                  </li>
                ))}
              </ul>
            </section>
          );
        })
      )}

      <AlertDialog open={Boolean(confirming)} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent data-testid="managed-worktree-delete-confirm">
          {confirming ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle className="break-words">
                  {msg("confirm.title", { name: worktreeTitle(intl, confirming) })}
                </AlertDialogTitle>
                <AlertDialogDescription asChild>
                  <ul className="list-disc space-y-1 pl-5">
                    <li>{msg("confirm.directory")}</li>
                    <li>{msg("confirm.ignored")}</li>
                    {confirming.state === "source-missing" ? (
                      <li className="text-destructive">{msg("confirm.sourceMissing")}</li>
                    ) : confirming.state === "removal-leftover" ? (
                      <li data-testid="managed-worktree-leftover-notice">
                        {msg("confirm.removalLeftover")}
                      </li>
                    ) : confirming.dirty ? (
                      <li
                        className="text-destructive"
                        data-testid="managed-worktree-discard-warning"
                      >
                        {msg("confirm.discardChanges")}
                      </li>
                    ) : null}
                    {confirming.tasks.length > 0 ? <li>{msg("confirm.tasks")}</li> : null}
                    <li>{msg("confirm.background")}</li>
                  </ul>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel data-testid="managed-worktree-delete-cancel">
                  {intl.formatMessage({ id: "common.cancel" })}
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  data-testid="managed-worktree-delete-confirm-action"
                  onClick={confirmRemove}
                >
                  {intl.formatMessage({ id: "common.delete" })}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          ) : null}
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

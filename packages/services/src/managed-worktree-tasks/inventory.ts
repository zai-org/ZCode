// 设备级 worktree 管理（docs/git/worktree.md §3.10、§3.11、§8.3）：列表、占用空间、异步删除与删除记录。
// 删除记录只在本服务内存中，是后台删除"删除中 / 删除失败"的唯一数据源；renderer 收到变化事件后重新读取。
import { realpath } from "node:fs/promises";
import { Emitter } from "@zcode/rpc";
import type {
  ManagedWorktreeInfo,
  ManagedWorktreeInventoryEntry,
  ManagedWorktreeRemoval,
  RemoveManagedWorktreeResult,
} from "@zcode/shared";
import { isPathInside, isSamePath } from "@zcode/shared/managed-worktree";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { ManagedWorktreeServicePorts } from "#src/managed-worktree-tasks/ports.js";
import {
  checkWorktreeRemoval,
  errorOf,
  type WorktreeRemovalTarget,
} from "#src/managed-worktree-tasks/removal.js";
import type { VirtualProject } from "#src/project-storage/contract.js";
import type { IManagedWorktreeInventoryService } from "./contract.js";

const log = createServiceLogger("managed-worktree");

interface WorktreeInventoryDeps {
  ports: ManagedWorktreeServicePorts;
  /** 创建记录占用的 worktree 根目录；创建中的条目不允许删除（§3.11）。 */
  creatingPaths(): readonly string[];
  /** 正在删除的 worktree 变化（阻止退出事项与远端运行中任务，§6.4）。 */
  onRemovingChanged(): void;
}

type ProjectWithRealRoots = VirtualProject & { realRoots: string[] };

/** 归属项目：使用它的任务的 project_id；没有任务时取 root 位于其源仓库内的项目（§3.10）。 */
function projectOf(
  info: ManagedWorktreeInfo,
  taskProjectIds: ReadonlyArray<string | null>,
  projects: readonly ProjectWithRealRoots[],
): ManagedWorktreeInventoryEntry["project"] {
  const project =
    taskProjectIds
      .map((id) => projects.find((item) => item.id === id))
      .find((item) => item !== undefined) ??
    (info.sourceRoot
      ? projects.find((item) => item.realRoots.some((root) => isPathInside(info.sourceRoot!, root)))
      : undefined);
  return project ? { id: project.id, name: project.name } : null;
}

export function createWorktreeInventory(deps: WorktreeInventoryDeps) {
  const { ports } = deps;
  /** worktree 根 → 后台删除状态。检查阶段不写入：检查结果只返回给发起删除的调用方。 */
  const removals = new Map<string, ManagedWorktreeRemoval>();
  /** 同一源仓库的删除按顺序执行。 */
  const queues = new Map<string, Promise<void>>();
  const changeEmitter = new Emitter<void>();

  function notifyChanged(): void {
    changeEmitter.fire();
  }

  function removalOf(path: string): ManagedWorktreeRemoval | null {
    for (const [root, removal] of removals) if (isSamePath(root, path)) return removal;
    return null;
  }

  function setRemoval(root: string, removal: ManagedWorktreeRemoval | null): void {
    if (removal) removals.set(root, removal);
    else removals.delete(root);
    deps.onRemovingChanged();
    notifyChanged();
  }

  async function resolveTarget(path: string): Promise<WorktreeRemovalTarget | null> {
    const managed = await ports.git.resolveManagedWorktree(path);
    if (managed)
      return {
        worktreeRoot: managed.worktreeRoot,
        queueKey: managed.sourceRoot,
        sourceMissing: false,
        leftover: false,
      };
    const orphan = await ports.git.resolveOrphanWorktree(path);
    return orphan
      ? {
          worktreeRoot: orphan.worktreeRoot,
          queueKey: orphan.worktreeRoot,
          sourceMissing: true,
          leftover: orphan.state === "removal-leftover",
        }
      : null;
  }

  /** 后台删除；不抛出，结果写入删除记录。 */
  async function execute(target: WorktreeRemovalTarget, force: boolean): Promise<void> {
    let result: RemoveManagedWorktreeResult;
    try {
      result = await ports.git.remove({
        path: target.worktreeRoot,
        expectedSourceMissing: target.sourceMissing,
        ...(force ? { force: true } : {}),
      });
    } catch (error) {
      result = { ok: false, error: errorOf("git-failed", String(error)) };
    } finally {
      ports.removalGate.release(target.worktreeRoot);
    }
    if (result.ok) {
      log.info(undefined, "worktree 已删除", { worktreeRoot: target.worktreeRoot });
      setRemoval(target.worktreeRoot, null);
      // 使用它的任务按"工作区目录失效"变为只读：可用性在项目变更事件到达时重新查询（§3.12）。
      await ports
        .afterChange?.()
        .catch((error: unknown) =>
          log.warn(undefined, "删除 worktree 后发布项目变更失败", { error: String(error) }),
        );
      return;
    }
    log.warn(undefined, "后台删除 worktree 失败", {
      worktreeRoot: target.worktreeRoot,
      code: result.error.code,
      detail: result.error.detail,
    });
    setRemoval(target.worktreeRoot, { status: "failed", error: result.error });
  }

  function enqueue(key: string, task: () => Promise<void>): void {
    const next = (queues.get(key) ?? Promise.resolve()).then(task);
    queues.set(key, next);
    void next.finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    });
  }

  const service: IManagedWorktreeInventoryService = {
    async listWorktrees() {
      const repository = await ports.repository();
      const projects = await Promise.all(
        repository
          .readTree({ includeTasks: false })
          .projects.filter((project) => !project.deleted)
          .map(async (project) => ({
            ...project,
            // git 返回的源仓库是真实路径；root 先取 realpath，软链与大小写差异不影响归属。
            realRoots: await Promise.all(
              project.roots.map((root) => realpath(root.rootPath).catch(() => root.rootPath)),
            ),
          })),
      );
      const infos = await ports.git.scan({
        sourcePaths: projects.flatMap((project) => project.roots.map((root) => root.rootPath)),
      });
      const creating = deps.creatingPaths();
      return infos.map((info) => {
        const tasks = repository.listTasksByWorktree({ worktreeRoot: info.path });
        return {
          ...info,
          supportsConfirmedTaskRemoval: true,
          project: projectOf(
            info,
            tasks.map((task) => task.projectId),
            projects,
          ),
          creating: creating.some((path) => isSamePath(path, info.path)),
          removal: removalOf(info.path),
          tasks: tasks.map(({ taskId, workspacePath, title, archived, createdAt }) => ({
            taskId,
            workspacePath,
            title,
            archived,
            createdAt,
          })),
        };
      });
    },

    async measureWorktree({ path }) {
      // 只测量受管布局内的目录，不接受任意路径。
      const target = await resolveTarget(path);
      return target ? await ports.runtime.measureDirectory(target.worktreeRoot) : null;
    },

    async removeWorktree(params) {
      const force = params.force === true;
      const target = await resolveTarget(params.path);
      if (!target) return { ok: false, error: errorOf("not-managed") };
      // 创建中的 worktree 由创建记录的"放弃"处理（§3.11）。
      if (deps.creatingPaths().some((path) => isSamePath(path, target.worktreeRoot)))
        return { ok: false, error: errorOf("worktree-in-use", "creating") };
      // 先同步取得租约（与上面的创建检查之间没有 await），再做所有检查（§8.3）：
      // 曾先读运行状态、再阻断会话命令，中间的 await 让新命令进入，删除与新 turn 并发。
      if (!ports.removalGate.acquire(target.worktreeRoot))
        return { ok: false, error: errorOf("worktree-in-use", "removing") };
      // 新的一次删除开始：上一次的失败记录作废。
      if (removals.delete(target.worktreeRoot)) notifyChanged();
      let check;
      try {
        check = await checkWorktreeRemoval(ports, target, force, params.confirmedTaskIds);
      } catch (error) {
        check = { ok: false as const, error: errorOf("git-failed", String(error)) };
      }
      if (!check.ok) {
        ports.removalGate.release(target.worktreeRoot);
        log.info(undefined, "删除 worktree 被拒绝", {
          worktreeRoot: target.worktreeRoot,
          code: check.error.code,
          detail: check.error.detail,
        });
        return { ok: false, error: check.error };
      }
      // 第 7 步已确认 CLI 中没有该 worktree 内的驻留会话；后台删除期间只拦截 cwd 在其中的操作，
      // 以及 CLI 刚卸载的会话（它们可能还没有任务行，cwd 未知）。
      ports.removalGate.relax(target.worktreeRoot, check.releasedSessionIds);
      log.info(undefined, "开始后台删除 worktree", {
        worktreeRoot: target.worktreeRoot,
        force,
        sourceMissing: target.sourceMissing,
        leftover: target.leftover,
      });
      setRemoval(target.worktreeRoot, { status: "removing" });
      enqueue(target.queueKey, () => execute(target, force));
      return { ok: true };
    },

    async pruneWorktrees({ sourceRoot }) {
      await ports.git.prune({ sourcePath: sourceRoot });
      notifyChanged();
    },

    onDidChangeWorktrees: changeEmitter.event,
  };

  return {
    service,
    notifyChanged,
    /** 正在后台删除的 worktree 根目录（阻止退出事项与远端运行中任务，§6.4）。 */
    removingPaths: () =>
      [...removals].filter(([, removal]) => removal.status === "removing").map(([root]) => root),
  };
}

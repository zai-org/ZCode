// 受管 worktree 的删除检查（docs/git/worktree.md §8.3 第 3–7 步）。由 inventory.ts 在取得删除租约后调用；
// 检查全部通过后才进入后台删除。
import type { ManagedWorktreeError, ManagedWorktreeErrorCode } from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { ManagedWorktreeServicePorts } from "#src/managed-worktree-tasks/ports.js";

const log = createServiceLogger("managed-worktree");

export function errorOf(code: ManagedWorktreeErrorCode, detail?: string): ManagedWorktreeError {
  return { code, ...(detail ? { detail } : {}) };
}

/** 删除目标：受管 worktree 走 git；源仓库不存在或删除未完成的受管目录只删除目录（§6.3）。 */
export interface WorktreeRemovalTarget {
  worktreeRoot: string;
  /** 同一源仓库的删除按顺序执行；按目录删除时为 worktree 根本身。 */
  queueKey: string;
  /** 按目录删除：源仓库不存在或删除未完成（没有 git 可用）。 */
  sourceMissing: boolean;
  /** 删除未完成：git 已删掉内容与登记，只剩目录（§3.11）。 */
  leftover: boolean;
}

/**
 * 检查结果。通过时带上 CLI 在第 7 步卸载的会话：它们可能还没有任务行（cwd 未知），后台删除期间
 * 由租约按会话 id 继续拒绝（§8.3）。
 */
export type WorktreeRemovalCheck =
  | { ok: true; releasedSessionIds: readonly string[] }
  | { ok: false; error: ManagedWorktreeError };

function rejectWith(error: ManagedWorktreeError): WorktreeRemovalCheck {
  return { ok: false, error };
}

/**
 * 删除前的检查，调用方已持有删除租约。
 * 强制删除只允许影响确认时已列出的任务；源仓库缺失则仍只允许清理无任务残留（§3.11）。
 * 删除未完成不检查任务：里面没有可丢失的改动，使用它的任务已是只读。修复原因：曾按源仓库缺失处理，
 * git 删到一半的目录有任务使用时永远删不掉（§3.11）。
 */
export async function checkWorktreeRemoval(
  ports: ManagedWorktreeServicePorts,
  target: WorktreeRemovalTarget,
  force: boolean,
  confirmedTaskIds: readonly string[] = [],
): Promise<WorktreeRemovalCheck> {
  const discardsChanges = force || target.sourceMissing;
  const confirmed = new Set(target.sourceMissing ? [] : confirmedTaskIds);
  const guardsTasks = discardsChanges && !target.leftover;
  // 租约之前已通过闸门的全部会话操作在这里结束：被 CLI 接受的输入会让下面的忙闲判断为忙，
  // 同目录 fork 产生的子会话也已进入 CLI 驻留表。任务列表在这之后读取（§8.3）。
  await ports.removalGate.settle();
  const tasks = (await ports.repository()).listTasksByWorktree({
    worktreeRoot: target.worktreeRoot,
  });
  if (guardsTasks && tasks.some((task) => !confirmed.has(task.taskId)))
    return rejectWith(errorOf("worktree-in-use", "tasks"));
  if (await ports.runtime.hasTerminalsUnder(target.worktreeRoot))
    return rejectWith(errorOf("worktree-in-use", "terminal"));
  // 有改动的判定先于卸载会话：被拒绝的删除不能留下"会话已被卸载"的副作用（§8.3 第 6 步）。
  // 不带 --force 的 git worktree remove 仍是最终保护。
  if (!target.sourceMissing) {
    const dirty = await ports.git.isDirty(target.worktreeRoot);
    if (dirty === null) return rejectWith(errorOf("git-failed"));
    if (dirty && !force) return rejectWith(errorOf("worktree-dirty"));
  }
  // 卸载哪些会话、是否忙，都由 CLI 按自己的驻留表判断（§8.3）。Bug 原因：曾按 tasks-index 镜像
  // 逐个关闭，镜像滞后时看不到同目录 fork 刚产生的子会话，目录在它驻留时被删除。
  let cli: { released: string[]; busy: string[] };
  try {
    cli = await ports.runtime.releaseSessionsUnder(target.worktreeRoot);
  } catch (error) {
    log.warn(undefined, "删除 worktree 前卸载会话失败，保留 worktree", {
      worktreeRoot: target.worktreeRoot,
      error: String(error),
    });
    return rejectWith(errorOf("session-close-failed", String(error)));
  }
  if (cli.busy.length > 0) return rejectWith(errorOf("worktree-in-use", "running"));
  // 修复原因：强制删除曾只看 tasks-index 镜像；刚分叉、尚未镜像的子会话不在镜像中，
  // 会被当作"无任务使用"而连同改动一起强制删除。CLI 驻留表是"谁在用"的权威事实（§8.3）。
  if (guardsTasks && cli.released.some((id) => !confirmed.has(id)))
    return rejectWith(errorOf("worktree-in-use", "tasks"));
  return { ok: true, releasedSessionIds: cli.released };
}

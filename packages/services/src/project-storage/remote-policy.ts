import { isAbsolute, relative } from "node:path";
import type { VirtualProject } from "#src/project-storage/contract.js";

/** 远端限制必须依据持库宿主，不能让请求中的 hostId 或 addMissingRoot 绕过。 */
export function assertRemoteProjectRoots(
  ownerHostId: string | undefined,
  roots: readonly string[],
  previous?: VirtualProject,
): void {
  if (!ownerHostId || ownerHostId === "local") return;
  if (roots.length !== 1) throw new Error("project.remote-single-root-required");
  if (previous && (previous.roots.length !== 1 || previous.roots[0]?.rootPath !== roots[0]))
    throw new Error("project.remote-root-immutable");
}

/**
 * 新建、移动和恢复共用约束；固定执行配置也不能给远端会话增加第二个目录。
 * cwd 只能是项目 root，或者该 root 映射到任务受管 worktree 后的路径（docs/git/worktree.md §6.6.1、§3.13）：
 * `<worktreeRoot>/<root 相对源仓库的路径>`。worktree 中的路径由 Host 在预留时写入，这里只核对它确实
 * 位于该任务的 worktree 根内，不接受其他目录。
 */
export function assertRemoteTaskDirectories(
  ownerHostId: string | undefined,
  project: VirtualProject | null | undefined,
  cwd: string,
  additionalDirectories: readonly string[] = [],
  worktreeRoot?: string | null,
): void {
  if (!ownerHostId || ownerHostId === "local") return;
  if (!project) throw new Error("project.remote-project-required");
  assertRemoteProjectRoots(
    ownerHostId,
    project.roots.map((root) => root.rootPath),
  );
  if (additionalDirectories.length) throw new Error("project.remote-single-root-required");
  if (project.roots[0]?.rootPath === cwd) return;
  // 与 project-repository 的 worktree 放置校验使用同一判定。
  const relativeCwd = worktreeRoot ? relative(worktreeRoot, cwd) : "..";
  if (!relativeCwd.startsWith("..") && !isAbsolute(relativeCwd)) return;
  throw new Error("project.cwd-not-in-roots");
}

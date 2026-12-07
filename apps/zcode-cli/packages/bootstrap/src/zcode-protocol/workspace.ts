import { resolveRemoteWorkspaceExecutionPath } from "@zcode/core";
import { resolve } from "node:path";
import { parseManagedWorktreePath } from "@zcode/shared/managed-worktree";
import { parseRemoteWorkspaceIdentity, type ZCodeWorkspaceRef } from "@zcode/shared";

const REMOTE_WORKSPACE_ID_PREFIX = "remote:";

export function buildWorkspaceRef(input: {
  workspaceIdentity?: string;
  workspacePath: string;
}): ZCodeWorkspaceRef {
  const workspaceIdentity = input.workspaceIdentity?.trim() || undefined;
  return {
    workspaceIdentity,
    workspaceKey: workspaceIdentity ?? input.workspacePath,
    workspacePath: input.workspacePath,
  };
}

/**
 * 将 V4 workspaceId 的本地路径/远程 identity 双形态统一还原为 workspace ref。
 */
export function resolveWorkspaceRefFromId(
  workspaceId: string,
  platform: NodeJS.Platform = process.platform,
): ZCodeWorkspaceRef {
  const parsedRemote = parseRemoteWorkspaceIdentity(workspaceId);
  if (!parsedRemote) {
    // 非法 remote identity 若继续按本地路径处理，会再次把 identity 写入
    // directory/path。remote 命名空间必须 fail-closed，本地路径仍保留原 fallback。
    if (workspaceId.startsWith(REMOTE_WORKSPACE_ID_PREFIX)) {
      throw new Error(`Invalid remote workspace identity: ${workspaceId}`);
    }
    return buildWorkspaceRef({ workspacePath: workspaceId });
  }

  // 带显式 user 的 WSL identity 以前解析失败后会落入本地路径分支，
  // 使完整 identity 被当成 workingDirectory。这里统一通过 shared parser 拆分身份与路径。
  return buildWorkspaceRef({
    workspaceIdentity: workspaceId,
    // 身份键强制以 / 开头；Windows 把 /C:/ 当作当前盘根相对路径，resolve 后会变成 C:\C:\。
    // 只在执行端解码盘符路径，保留跨端 identity 和 POSIX 路径原义。
    workspacePath: resolveRemoteWorkspaceExecutionPath(parsedRemote.workspacePath, platform),
  });
}

/** 旧 Windows 记录使用 identity 内的目录；只在当前执行端需要转换时附加精确旧值。 */
export function resolveStoredWorkspaceDirectories(workspaceId: string): string[] {
  const directory = resolveWorkspaceRefFromId(workspaceId).workspacePath;
  const remote = parseRemoteWorkspaceIdentity(workspaceId);
  return remote && directory !== remote.workspacePath
    ? [directory, remote.workspacePath]
    : [directory];
}

// ── 会话 cwd 与 workspace 分离（受管 worktree，docs/git/worktree.md §1.1 / §9.3 / §3.13）──
// worktree 任务的 workspace key 属于项目，cwd 是 worktree。这里只做纯解析与校验，不碰存储。
// 本地与远程 workspace 规则相同：CLI 运行在仓库所在的机器上，cwd 是这台机器上的路径。

/** workspace 身份（key 与远程 identity）不变，执行路径换成 cwd。 */
export function workspaceRefWithCwd(workspace: ZCodeWorkspaceRef, cwd: string): ZCodeWorkspaceRef {
  return { ...workspace, workspacePath: cwd };
}

/**
 * 冷恢复的 workspace：Host 请求携带的 workspace 提供身份（key 与远程 identity）。请求路径与持久化的
 * session 目录指向同一目录时沿用请求路径（保留当前 attachment 的路径表示，例如末尾 `/`）；
 * 指向不同目录时执行路径取持久化目录（cwd 创建后不变，I2）——worktree 任务的 Host workspace
 * 是项目主目录，沿用请求路径会让会话在主目录中恢复执行。
 * 远程 workspace 只在持久化目录位于受管 worktree 布局（managedRoots 下）时才换成它（§3.13）。
 * 原因：旧 Agent 曾把 Bash `cd` 之后的目录写成远程会话的目录，这些会话一直按请求路径恢复，
 * 并靠父链证明归属；把它们也换成存储目录会让归属校验失败（v4-cold-resume SAT30）。
 */
export function resolveResumeWorkspaceRef(
  requested: ZCodeWorkspaceRef | undefined,
  stored: { workspaceID?: string; path?: string; directory: string },
  options: { managedRoots?: readonly string[] } = {},
): ZCodeWorkspaceRef {
  const storedPath = stored.path ?? stored.directory;
  if (!requested) {
    return buildWorkspaceRef({
      ...(stored.workspaceID ? { workspaceIdentity: stored.workspaceID } : {}),
      workspacePath: storedPath,
    });
  }
  if (resolve(requested.workspacePath) === resolve(storedPath)) return requested;
  if (
    requested.workspaceIdentity?.trim() &&
    !(options.managedRoots ?? []).some((root) => parseManagedWorktreePath(root, storedPath))
  )
    return requested;
  return { ...requested, workspacePath: storedPath };
}

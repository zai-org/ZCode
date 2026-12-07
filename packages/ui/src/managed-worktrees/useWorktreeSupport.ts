// worktree 入口（composer 复选框、"在新 worktree 中分叉"）的可见性与可用性（docs/git/worktree.md §3.1）。
// 可见：Git 仓库；可用：worktree 所在设备的项目 CLI 在 runtime/capabilities 中声明 worktreeCwd。
// 本地与远程项目走同一条路径（§3.13）：仓库信息读当前 workspace 的 Git 服务，能力经 base router 问所在设备。
import { useEffect, useState } from "react";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface WorktreeSupport {
  visible: boolean;
  available: boolean;
}

const HIDDEN: WorktreeSupport = { visible: false, available: false };

export function useWorktreeSupport(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  enabled: boolean,
): WorktreeSupport {
  const { gitService } = useServices();
  // 远程 workspace 的服务集合不提供 managed-worktrees；router 只在桌面 base attachment 上（§6.1）。
  const managedWorktreeService = useOptionalBaseWorkspaceServices()?.managedWorktreeService;
  const identity = workspaceIdentity?.trim() || undefined;
  const key = identity ?? workspacePath;
  const [state, setState] = useState<{ key: string; support: WorktreeSupport } | null>(null);
  const active = enabled && Boolean(managedWorktreeService);
  useEffect(() => {
    if (!active || !managedWorktreeService) return;
    let disposed = false;
    void Promise.all([
      gitService.getWorkspaceRepositoryInfo({ workspacePath }),
      managedWorktreeService.supportsWorktreeCwd({
        workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
      }),
    ]).then(
      ([info, supported]) => {
        if (disposed) return;
        const visible = info.kind !== "not-repository";
        setState({ key, support: { visible, available: visible && supported } });
      },
      (error: unknown) => {
        // 查询失败按不可见处理：保留原有一键分叉，不阻断对话。
        logger.warn("[worktree] 读取 worktree 能力失败", { error });
        if (!disposed) setState({ key, support: HIDDEN });
      },
    );
    return () => {
      disposed = true;
    };
  }, [active, gitService, identity, key, managedWorktreeService, workspacePath]);
  return active && state?.key === key ? state.support : HIDDEN;
}

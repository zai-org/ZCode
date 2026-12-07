// 受管 worktree 服务的注入端口（docs/git/worktree.md §5、§6）：git、任务行、会话命令、终端查询、
// 删除租约都经这里注入，由 node.ts 装配。
import type { ManagedWorktreeActivity, ManagedWorktreeUsage } from "@zcode/shared";
import type { CommandAck, CommandEnvelope, CommandKey } from "@zcode/shared/zcode-protocol-v4";
import type { GitWorktreeRepo } from "#src/git/managed-worktree/contract.js";
import type { WorktreeRemovalGate } from "#src/managed-worktree-tasks/removal-gate.js";
import type { ProjectRepositoryContract } from "#src/project-storage/contract.js";
import type { ManagedWorktreeWorkspace } from "./contract.js";

export interface ManagedWorktreeCommand extends ManagedWorktreeWorkspace {
  projectId?: string | null;
  envelope: CommandEnvelope;
}

/**
 * worktree 所在设备的 Host（本机 Window Host 或远端 Source Server Core）装配同一组端口
 * （docs/git/worktree.md §3.13）：本地与远程没有分支。
 */
export interface ManagedWorktreeServicePorts {
  repository(): Promise<ProjectRepositoryContract>;
  git: GitWorktreeRepo;
  /** 删除租约与会话操作闸门；与 Agent 服务、终端服务共享同一个实例（§8.3）。 */
  removalGate: WorktreeRemovalGate;
  runtime: {
    hasTerminalsUnder(path: string): Promise<boolean>;
    /**
     * 请求本 Host 上全部存活的 CLI 进程卸载 cwd 位于 directory 内的驻留会话
     * （session/releaseUnderDirectory）。会话选择与忙闲只由 CLI 判断；任一进程报告忙即停止。
     * 不为卸载启动进程，也不按 workspace 选择进程（§8.3）。
     */
    releaseSessionsUnder(directory: string): Promise<{ released: string[]; busy: string[] }>;
    /** 目录占用空间（lstat 大小之和，不跟随符号链接）与文件的最大 mtime。 */
    measureDirectory(path: string): Promise<ManagedWorktreeUsage>;
  };
  agent: {
    supportsWorktreeCwd(target: ManagedWorktreeWorkspace): Promise<boolean>;
    /** 以 Host 可信身份发送命令（允许携带 cwd / worktreeCreation / targetCwd）。 */
    sendCommand(command: ManagedWorktreeCommand): Promise<CommandAck>;
    /** 按 commandId 查询 CLI 对命令的裁决（commands/query）；CLI 没有记录时为 "unknown"。 */
    queryCommandResult(
      target: ManagedWorktreeWorkspace & { key: CommandKey },
    ): Promise<CommandAck | "unknown">;
  };
  /**
   * 正在进行的 worktree 操作清单变化时上报（§6.4）：本机 Host 换算为阻止退出事项，远端 Core 列入
   * 运行中任务清单。清单内容不变时不上报。
   */
  reportActivity?(activities: readonly ManagedWorktreeActivity[]): void;
  afterChange?(): Promise<void>;
  now?(): number;
}

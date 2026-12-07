import type { Event } from "@zcode/rpc";
import type {
  ManagedWorktreeInventoryEntry,
  ManagedWorktreeUsage,
  RemoveManagedWorktreeResult,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "#src/descriptors.js";

/**
 * 设备级 worktree 管理（docs/git/worktree.md §3.10、§3.11）：设置页 Worktrees 分区使用。
 * 与 IManagedWorktreeService 由同一工厂创建，共享创建记录、删除记录与删除租约。
 */
export interface IManagedWorktreeInventoryService {
  /** 设备上的全部受管 worktree；每次读取，不缓存。 */
  listWorktrees(): Promise<ManagedWorktreeInventoryEntry[]>;
  /** 一个 worktree 的占用空间与最近修改时间；不是受管目录时返回 null。 */
  measureWorktree(params: { path: string }): Promise<ManagedWorktreeUsage | null>;
  /**
   * 检查通过后在后台删除：`ok` 表示已开始删除，结果写入删除记录（§3.11、§8.3）。
   * force 表示确认丢弃改动。confirmedTaskIds 是确认时看到的任务；缺省保持旧客户端仅清理无任务残留的边界。
   */
  removeWorktree(params: {
    path: string;
    force?: boolean;
    confirmedTaskIds?: readonly string[];
  }): Promise<RemoveManagedWorktreeResult>;
  /** 清理目录已被手动删除的登记。 */
  pruneWorktrees(params: { sourceRoot: string }): Promise<void>;
  /** 列表或删除状态可能变化；renderer 收到后重新读取，不在本地推算。 */
  onDidChangeWorktrees: Event<void>;
}

export const IManagedWorktreeInventoryService =
  createServiceDescriptor<IManagedWorktreeInventoryService>(
    ServiceChannels.ManagedWorktreeInventory,
  );

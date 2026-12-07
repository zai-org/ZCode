import type { IManagedWorktreeInventoryService } from "./contract.js";

// 示例：设置页读取设备上的受管 worktree，删除第一个没有任务使用的；删除在后台进行，
// 结果经 onDidChangeWorktrees 通知后重新读取列表得到。
export async function exampleCleanup(service: IManagedWorktreeInventoryService) {
  const worktrees = await service.listWorktrees();
  const first = worktrees.find((worktree) => worktree.tasks.length === 0 && !worktree.creating);
  return first ? await service.removeWorktree({ path: first.path }) : null;
}

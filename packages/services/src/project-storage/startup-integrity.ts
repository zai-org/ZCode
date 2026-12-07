import { open, stat } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";

const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
const MAX_INTEGRITY_ERRORS = 64;

// 仅登记已发布任务库中明确可重建的普通索引，不包括唯一索引或 sqlite_autoindex。
const rebuildableIndexes = new Map([
  ["idx_automation_runs_by_automation", "automation_runs"],
  ["idx_automations_due", "automations"],
  ["idx_automations_retry", "automations"],
  ["idx_automations_target_task", "automations"],
  ["idx_automations_workspace", "automations"],
  ["idx_off_peak_pick", "off_peak_tasks"],
  ["idx_off_peak_ws", "off_peak_tasks"],
  ["idx_task_group_members_group_order", "task_group_members"],
  ["idx_task_group_view_node_orders_order", "task_group_view_node_orders"],
  ["idx_tasks_cron_automation", "tasks"],
  ["idx_tasks_host_worktree", "tasks"],
  ["idx_tasks_off_peak_task", "tasks"],
  ["idx_tasks_project", "tasks"],
  ["idx_tasks_workspace_archived_updated", "tasks"],
  ["idx_tasks_workspace_pinned_updated", "tasks"],
]);

export async function hasTasksIndexWalFrames(path: string): Promise<boolean> {
  const wal = await open(`${path}-wal`, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!wal) return false;
  try {
    // 即使 WAL 只有头部，没有对应主库也不能走初始化；否则会把断开的配套文件接到空库。
    const main = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      throw Object.assign(new Error("Task storage WAL has no main database", { cause: error }), {
        kind: "open_failed",
      });
    });
    if (!main.isFile() || !main.size)
      throw corrupt("Task storage WAL has an invalid main database");
    const { size } = await wal.stat();
    if (size <= WAL_HEADER_BYTES) return false;
    const header = Buffer.alloc(12);
    if ((await wal.read(header, 0, header.length, 0)).bytesRead !== header.length) return false;
    const pageSize = header.readUInt32BE(8);
    if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
      // 异常头部且后面还有数据，不能判定只是空 WAL。交由 SQLite 恢复并检查主库。
      return true;
    }
    return size >= WAL_HEADER_BYTES + WAL_FRAME_HEADER_BYTES + pageSize;
  } finally {
    await wal.close();
  }
}

export function isNativeTasksStorageCorruption(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error) && seen.size < 12) {
    seen.add(error);
    const { errcode, cause } = error as { errcode?: unknown; cause?: unknown };
    if (typeof errcode === "number" && ((errcode & 0xff) === 11 || (errcode & 0xff) === 26))
      return true;
    error = cause;
  }
  return false;
}

function corrupt(message: string) {
  return Object.assign(new Error(message), { kind: "corrupt" as const });
}

function integrityDiagnostics(db: DatabaseSync): unknown[] {
  return db
    .prepare(`PRAGMA main.integrity_check(${MAX_INTEGRITY_ERRORS})`)
    .all()
    .map((row) => row.integrity_check);
}

/** 调用方持有写事务；完整检查、有限重建和复查之间不允许其他写者。 */
export function checkTasksIndexIntegrity(db: DatabaseSync): string[] {
  if (!db.prepare("PRAGMA main.page_count").get()?.page_count)
    throw corrupt("Task storage integrity check cannot verify an empty database");
  const diagnostics = integrityDiagnostics(db);
  if (diagnostics.length === 1 && diagnostics[0] === "ok") return [];
  // SQLite 截断了诊断时不能证明没有未展示的主表或文件损坏。
  if (diagnostics.length === 0 || diagnostics.length >= MAX_INTEGRITY_ERRORS)
    throw corrupt("Task storage integrity diagnostics are incomplete");
  const indexes = new Set<string>();
  const wrongCounts = new Set<string>();
  for (const diagnostic of diagnostics) {
    const match =
      typeof diagnostic === "string"
        ? /^(row [0-9]+ missing from index|wrong # of entries in index) ([a-z0-9_]+)$/.exec(
            diagnostic,
          )
        : undefined;
    if (!match?.[2] || !rebuildableIndexes.has(match[2]))
      throw corrupt("Task storage has damage outside known secondary index entries");
    if (match[1] === "wrong # of entries in index") wrongCounts.add(match[2]);
    else indexes.add(match[2]);
  }
  // 数量不符也可能是额外的索引项；单凭计数不能确认是缺项，不能启动修复。
  if (!indexes.size || [...wrongCounts].some((name) => !indexes.has(name)))
    throw corrupt("Task storage index counts do not establish missing entries");
  const indexInfo = db.prepare(`SELECT 1 FROM pragma_index_list(?, 'main') AS i
    JOIN main.sqlite_schema AS s ON s.name = i.name AND s.tbl_name = ?
    WHERE i.name = ? AND i.origin = 'c' AND i."unique" = 0
      AND s.type = 'index' AND s.sql IS NOT NULL AND s.rootpage > 1`);
  for (const name of indexes) {
    const table = rebuildableIndexes.get(name);
    if (!table || !indexInfo.get(table, table, name))
      throw corrupt("Task storage index is not an explicit non-unique index on its known table");
  }
  const verifyForeignKeys = () => {
    if (db.prepare("PRAGMA main.foreign_key_check").get())
      throw corrupt("Task storage contains inconsistent table references");
  };
  verifyForeignKeys();
  // REINDEX 只写派生索引。检查 SQLite 的变更计数，防止这个边界被误加业务表写入。
  const totalChanges = db.prepare("SELECT total_changes() AS count");
  const before = totalChanges.get()?.count;
  for (const name of indexes) db.exec(`REINDEX main."${name}"`);
  if (totalChanges.get()?.count !== before)
    throw corrupt("Task storage repair changed authoritative records");
  const verified = integrityDiagnostics(db);
  if (verified.length !== 1 || verified[0] !== "ok")
    throw corrupt("Task storage index repair failed its integrity recheck");
  verifyForeignKeys();
  return [...indexes];
}

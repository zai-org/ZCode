import type { AppSettings, DatabaseMigrationFacts } from "@zcode/shared";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
// 与既有 Repo 一致：避免构建器把 node:sqlite 改写成不存在的 npm sqlite 包。
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  checkTasksIndexIntegrity,
  isNativeTasksStorageCorruption,
} from "#src/project-storage/startup-integrity.js";
import { AutomationRepo } from "#src/session/automationRepo.js";
import { OffPeakTaskRepo } from "#src/session/offPeakTaskRepo.js";
import {
  runTasksDatabaseMigrations,
  inspectTasksMigrationKind,
} from "#src/session/tasksDatabase/migrations.js";
import {
  markTasksStorageMigrated,
  markTasksStoragePrepared,
} from "#src/session/tasksDatabase/prepared.js";

export type TasksStoragePhase =
  | "checking"
  | "waiting_for_lock"
  | "migrating"
  | "maintaining"
  | "committing"
  | "ready";
const LOCK_WAIT_MS = 60 * 60_000;
const log = createServiceLogger("tasks-storage-startup");
type StorageProgress = (phase: TasksStoragePhase, migration?: DatabaseMigrationFacts) => void;
type ProjectMigrationSettings = Pick<
  AppSettings,
  "lastWorkspaceSession" | "recentProjects" | "sourceServers" | "connectionProfiles"
>;

function waitForTasksStorageLock(db: InstanceType<typeof DatabaseSync>, onWaiting: () => void) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  return async (operation: string | (() => void)) => {
    let waiting = false;
    for (;;) {
      try {
        if (typeof operation === "string") db.exec(operation);
        else operation();
        return;
      } catch (error) {
        const code = (error as { errcode?: number }).errcode;
        if (typeof code !== "number" || (code & 0xff) !== 5) throw error;
        if (Date.now() >= deadline)
          throw Object.assign(new Error("Task storage lock wait expired", { cause: error }), {
            kind: "lock_timeout",
          });
        if (!waiting) {
          waiting = true;
          onWaiting();
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
    }
  };
}

export async function verifyTasksIndexStorageIntegrity(
  path: string,
  report: StorageProgress,
  { waitForLock = true }: { waitForLock?: boolean } = {},
): Promise<boolean> {
  report("checking");
  // 证据只授权核验已有主库。即使主库此时消失，也不允许 SQLite 隐式新建空库。
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", "rw");
  const db = new DatabaseSync(uri.href);
  let repaired: string[];
  let closeFailure: unknown;
  try {
    db.exec("PRAGMA busy_timeout = 25; PRAGMA trusted_schema = OFF");
    if (waitForLock) {
      const acquire = waitForTasksStorageLock(db, () => report("waiting_for_lock"));
      await acquire("BEGIN IMMEDIATE");
      report("checking");
    } else {
      // 选中迁移凭据校验持有设置锁，不在锁内排队等待其他数据库写者。
      db.exec("BEGIN IMMEDIATE");
    }
    // SQLite 获取写事务时先处理 WAL；不自行删 sidecar，也不备份或替换主库。
    repaired = checkTasksIndexIntegrity(db);
    db.exec("COMMIT");
  } finally {
    // 关闭未提交事务会回滚 REINDEX；close 失败不覆盖首次校验错误。
    try {
      db.close();
    } catch (error) {
      closeFailure = error;
    }
  }
  if (closeFailure) throw closeFailure;
  if (repaired.length)
    log.info("Rebuilt verified task storage secondary indexes", { indexes: repaired });
  return repaired.length > 0;
}

/** Host Worker 先核验异常证据，再走原有迁移和维护路径。 */
export async function prepareTasksIndexStorage(
  path: string,
  onProgress: StorageProgress,
  settings?: ProjectMigrationSettings,
  integrity: "unchecked" | "wal" | "checked" = "unchecked",
): Promise<void> {
  if (integrity === "wal") await verifyTasksIndexStorageIntegrity(path, onProgress);
  let migration: DatabaseMigrationFacts | undefined;
  let maintenanceStarted = false;
  const report: StorageProgress = (phase, facts) => {
    if (phase === "maintaining") maintenanceStarted = true;
    // 回调拿到的是当时事实，不共享后续执行会继续递增的内部对象。
    if (facts) migration = { ...facts };
    onProgress(phase, facts ? { ...facts } : undefined);
  };
  try {
    await prepareTasksIndex(path, report, settings);
  } catch (error) {
    // 原生损坏错误也是证据。进入维护后可能已有写入，不能只看迁移账本便重放启动。
    if (
      integrity !== "unchecked" ||
      maintenanceStarted ||
      migration?.executedCount ||
      !isNativeTasksStorageCorruption(error)
    )
      throw error;
    if (!(await verifyTasksIndexStorageIntegrity(path, (phase) => report(phase, migration))))
      throw error;
    await prepareTasksIndex(path, report, settings);
  }
}

async function prepareTasksIndex(
  path: string,
  report: StorageProgress,
  settings?: ProjectMigrationSettings,
): Promise<void> {
  report("checking");
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  let failure: unknown;
  let migration: DatabaseMigrationFacts | undefined;
  try {
    db.exec("PRAGMA busy_timeout = 25");
    db.exec("PRAGMA foreign_keys = ON");
    // 预检前后可分别遇锁；确认迁移后的等待需要重新发布可见状态。
    const acquire = waitForTasksStorageLock(db, () => report("waiting_for_lock", migration));
    await acquire("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    await acquire(() => {
      migration = { kind: inspectTasksMigrationKind(db), executedCount: 0, committedCount: 0 };
    });
    report("checking", migration);
    await acquire("BEGIN IMMEDIATE");
    await runTasksDatabaseMigrations(db, { transactionOpen: true, migration, onProgress: report });
    // COMMIT 已成功，先发布事实；后续 close 失败不能把已提交误报为未提交。
    report("maintaining", migration);
  } catch (error) {
    failure = error;
    // 失败事实随原异常交给 Worker，不倒退发布 checking/migrating，也不覆盖首因。
    if (migration && error && typeof error === "object") {
      try {
        Object.assign(error, { startupMigration: { ...migration } });
      } catch {
        /* 不可扩展异常仍保留原错误。 */
      }
    }
    throw error;
  } finally {
    try {
      db.close();
    } catch (error) {
      if (!failure) throw error;
    }
  }
  markTasksStorageMigrated(path);
  const repos = [
    new TaskIndexRepo(settings, undefined, path, LOCK_WAIT_MS),
    new AutomationRepo(path, LOCK_WAIT_MS),
    new OffPeakTaskRepo(path, LOCK_WAIT_MS),
  ];
  let preparationFailure: unknown;
  try {
    // 这些是原本就在初始化时执行的修复，不创建新的迁移或改变已有事务边界。
    for (const repo of repos) await repo.ensureReady();
  } catch (error) {
    preparationFailure = error;
    throw error;
  } finally {
    let closeFailure: unknown;
    for (const repo of repos) {
      try {
        repo.close({ throwOnError: true });
      } catch (error) {
        closeFailure ??= error;
      }
    }
    if (!preparationFailure && closeFailure) throw closeFailure;
  }
  markTasksStoragePrepared(path);
  report("ready", migration);
}

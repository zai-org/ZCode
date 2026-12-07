import { parentPort, workerData } from "node:worker_threads";
import { realpath } from "node:fs/promises";
import { tasksStorageWorkerDataSchema } from "./contract.js";
import {
  prepareTasksIndexStorage,
  createSettingService,
  hasTasksIndexWalFrames,
  verifyTasksIndexStorageIntegrity,
  verifyConfiguredDataDirectoryMigrationOnStartup,
} from "@zcode/services/storage-startup";
import {
  classifyDatabaseStartupError,
  databaseStartupErrorDetails,
  databaseMigrationFactsSchema,
} from "@zcode/shared";

const data = tasksStorageWorkerDataSchema.parse(workerData);
try {
  const onProgress: Parameters<typeof prepareTasksIndexStorage>[1] = (phase, migration) =>
    parentPort?.postMessage({ type: "progress", phase, migration });
  // 校验迁移记录也会开库；必须更早读取 WAL 证据，避免 SQLite 先恢复并回收它。
  const hasWalFrames = await hasTasksIndexWalFrames(data.path);
  let checked = false;
  // 记录可能落后于启动路径；只在迁移验证方确认选中目录和主库身份后修复。
  await verifyConfiguredDataDirectoryMigrationOnStartup(
    () => onProgress("checking"),
    async (path) => {
      const [selectedPath, workerPath] = await Promise.all([realpath(path), realpath(data.path)]);
      const matches =
        process.platform === "win32"
          ? selectedPath.toLowerCase() === workerPath.toLowerCase()
          : selectedPath === workerPath;
      if (!matches) {
        throw Object.assign(new Error("Verified task storage does not match the worker database"), {
          kind: "open_failed",
        });
      }
      await verifyTasksIndexStorageIntegrity(path, onProgress, { waitForLock: false });
      checked = true;
    },
  );
  // Worker 必须携带旧设置完成项目迁移，否则后续 Host 只能看到已记账的空项目种子。
  const settings = await createSettingService().get();
  await prepareTasksIndexStorage(
    data.path,
    onProgress,
    settings,
    checked ? "checked" : hasWalFrames ? "wal" : "unchecked",
  );
  parentPort?.postMessage({ type: "done" });
} catch (error) {
  const migration = databaseMigrationFactsSchema.safeParse(
    error && typeof error === "object"
      ? (error as { startupMigration?: unknown }).startupMigration
      : undefined,
  );
  parentPort?.postMessage({
    type: "failed",
    migration: migration.success ? migration.data : undefined,
    errorCode: classifyDatabaseStartupError(error),
    ...databaseStartupErrorDetails(error),
  });
} finally {
  parentPort?.close();
}

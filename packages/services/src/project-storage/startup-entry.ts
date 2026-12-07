export {
  prepareTasksIndexStorage,
  verifyTasksIndexStorageIntegrity,
} from "#src/project-storage/startup.js";
export { hasTasksIndexWalFrames } from "#src/project-storage/startup-integrity.js";
export { markTasksStoragePrepared } from "#src/session/tasksDatabase/prepared.js";
export { getTasksIndexDatabasePath } from "#src/paths.js";
export { resolveDefaultZCodeAgentCommand } from "#src/zcode-agent/zcodeAgentProcessManager.js";
export { resolveZCodeAgentSpawnCwd } from "#src/zcode-agent/zcodeAgentSpawnCwd.js";

export {
  createSettingService,
  verifyConfiguredDataDirectoryMigrationOnStartup,
} from "#src/setting/settingService.js";

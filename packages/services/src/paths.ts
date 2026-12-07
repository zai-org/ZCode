/* path 规则集中维护：旧 task 快照与 provider 配置路径仍在这里收口。 */
import { copyFile, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { readAssignedCredentialsFile } from "@zcode/shared/credential-security";
import {
  DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
  ZCODE_AGENT_RUNTIME,
  ZCODE_FILE_LOCK_TIMEOUT_ERROR_CODE,
  classifyDatabaseStartupError,
} from "@zcode/shared";
import {
  atomicWriteJson,
  readJsonObjectFileForUpdate,
  withAtomicFileLock,
  type AtomicWriteTextOptions,
} from "#src/fs/atomicFileUtils.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

import {
  copyVerifiedMigrationFile,
  rejectMigrationSymlink,
  walkMigrationSource,
  type MigrationSourceVisitor,
} from "#src/project-storage/migration-source-walk.js";
import {
  CorruptDataDirectoryTarget,
  assertReceiptDatabaseIdentity,
  assertTaskDatabasePathIdentity,
  TASKS_INDEX_FILE,
  TASKS_INDEX_SIDECARS,
  checkSidecars,
  commitTaskDatabaseSnapshot,
  fingerprint,
  identity,
  inspect,
  inspectFile,
  isMissing,
  loadSqlite,
  openWritableTaskDatabase,
  readTaskDatabaseDataVersion,
  reconcileRecoveryGroup,
  recoveryGroupSchema,
  statStamp,
  verificationError,
  verifyTaskDatabase,
  verifyMigrationTarget,
  type RecoveryGroup,
} from "#src/project-storage/task-index-file-recovery.js";

export { CorruptDataDirectoryTarget };

let _dataBaseDir: string | null = null;
export const ZCODE_WINDOWS_APP_INSTALL_DIR_ENV = "ZCODE_WINDOWS_APP_INSTALL_DIR";
const envDataBaseDir = process.env.ZCODE_DATA_BASE_DIR?.trim() || null;
const defaultDataBaseDir = process.env.HOME?.trim() || homedir();

export interface DataBaseDirTargetValidationOptions {
  platform?: NodeJS.Platform | string;
  env?: Record<string, string | undefined>;
  appInstallDir?: string | null;
}

export type DataBaseDirTargetValidationResult =
  | { ok: true }
  | {
      ok: false;
      code: typeof DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE;
      forbiddenDir: string;
    };

/** Set the base directory for app data (replaces homedir() prefix). */
export function setDataBaseDir(dir: string | null): void {
  _dataBaseDir = dir?.trim() || null;
}

/** Get the current base directory. Priority: setDataBaseDir() > env ZCODE_DATA_BASE_DIR > homedir(). */
export function getDataBaseDir(): string {
  if (_dataBaseDir) return _dataBaseDir;
  if (envDataBaseDir) return envDataBaseDir;
  // 服务实例会启动后台刷新任务；若每次调用都动态读取 HOME，
  // 测试或宿主切换环境变量后，旧实例可能把数据写到新实例目录。
  return defaultDataBaseDir;
}

/** {dataBaseDir}/.zcode */
export function getZCodeDataRootDir(): string {
  return join(getDataBaseDir(), ".zcode");
}

/** 非项目对话共享的真实工作目录；默认 ~/.zcode/workspace/default。 */
export function getConversationWorkspaceDir(): string {
  return join(getZCodeDataRootDir(), "workspace", "default");
}

/** {dataBaseDir}/.zcode/v2 */
export function getAppConfigDir(): string {
  return join(getZCodeDataRootDir(), "v2");
}

/**
 * 本进程读写的凭据文件，所有凭据读写方的唯一解析入口。
 * 进程装配的 ZCODE_CREDENTIALS_FILE 优先（只有使用自有凭据库的 Source Server Core 设置，
 * 其 Agent 继承）；否则为 {appConfigDir}/credentials.json。调用时读取，不在模块加载时缓存。
 */
export function getCredentialsFilePath(): string {
  return readAssignedCredentialsFile(process.env) ?? join(getAppConfigDir(), "credentials.json");
}

/**
 * Agent 侧用户级默认指令（个性化）文件的 home 解析。
 * 必须与 CLI adapter（apps/zcode-cli/packages/adapters/src/context/index.ts 的
 * resolveUserHomeDir）保持完全一致：只认 HOME/USERPROFILE。不能改用
 * ZCODE_DATA_BASE_DIR（CLI 读该文件时忽略它）或 ZCODE_DESKTOP_HOME_DIR
 * （agent 子进程不认），否则 App 写的文件和 Agent 读的文件会分叉。
 */
export function resolveAgentUserInstructionsHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim();
  return envHome && envHome.length > 0 ? envHome : homedir();
}

/** `{home}/.zcode/AGENTS.md`：用户自定义指令（个性化）的唯一事实源文件。 */
export function getAgentUserInstructionsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveAgentUserInstructionsHomeDir(env), ".zcode", "AGENTS.md");
}

function readEnvValue(env: Record<string, string | undefined>, key: string): string | undefined {
  const direct = env[key]?.trim();
  if (direct) {
    return direct;
  }

  const lowerKey = key.toLowerCase();
  for (const [candidateKey, value] of Object.entries(env)) {
    if (candidateKey.toLowerCase() !== lowerKey) {
      continue;
    }
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }

  return undefined;
}

function normalizeWindowsComparablePath(pathValue: string): string | null {
  const trimmed = pathValue.trim();
  if (!trimmed) {
    return null;
  }

  const normalized = win32.normalize(trimmed).replace(/[\\/]+$/, "");
  if (!normalized) {
    return null;
  }

  return win32
    .resolve(normalized)
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

function isWindowsPathEqualOrInside(pathValue: string, rootValue: string): boolean {
  const normalizedPath = normalizeWindowsComparablePath(pathValue);
  const normalizedRoot = normalizeWindowsComparablePath(rootValue);
  if (!normalizedPath || !normalizedRoot) {
    return false;
  }

  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}\\`);
}

function collectWindowsForbiddenAppInstallDirs(
  options: Required<Pick<DataBaseDirTargetValidationOptions, "env">> &
    Pick<DataBaseDirTargetValidationOptions, "appInstallDir">,
): string[] {
  const env = options.env;
  const programFiles = readEnvValue(env, "ProgramFiles");
  const programFilesX86 = readEnvValue(env, "ProgramFiles(x86)");
  const programW6432 = readEnvValue(env, "ProgramW6432");
  const localAppData = readEnvValue(env, "LOCALAPPDATA");
  const candidates = [
    options.appInstallDir,
    readEnvValue(env, ZCODE_WINDOWS_APP_INSTALL_DIR_ENV),
    programFiles ? win32.join(programFiles, "ZCode") : null,
    programFilesX86 ? win32.join(programFilesX86, "ZCode") : null,
    programW6432 ? win32.join(programW6432, "ZCode") : null,
    localAppData ? win32.join(localAppData, "Programs", "ZCode") : null,
  ];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const candidate of candidates) {
    const normalized =
      typeof candidate === "string" ? normalizeWindowsComparablePath(candidate) : null;
    if (!candidate || !normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(candidate);
  }

  return result;
}

export function validateDataBaseDirTarget(
  targetBaseDir: string,
  options: DataBaseDirTargetValidationOptions = {},
): DataBaseDirTargetValidationResult {
  if ((options.platform ?? process.platform) !== "win32") {
    return { ok: true };
  }

  for (const forbiddenDir of collectWindowsForbiddenAppInstallDirs({
    env: options.env ?? process.env,
    appInstallDir: options.appInstallDir ?? null,
  })) {
    if (isWindowsPathEqualOrInside(targetBaseDir, forbiddenDir)) {
      return {
        ok: false,
        code: DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
        forbiddenDir,
      };
    }
  }

  return { ok: true };
}

export function getExportLogStageDir(): string {
  return join(getZCodeDataRootDir(), "export-log-stage");
}

export function getExportLogDir(): string {
  return join(getZCodeDataRootDir(), "export-log");
}

export function getFeedbackRootDir(): string {
  return join(getZCodeDataRootDir(), "feedback");
}

export function getFeedbackAttachmentDir(): string {
  return join(getFeedbackRootDir(), "attachments");
}

export function getFeedbackLogArchiveDir(): string {
  return join(getFeedbackRootDir(), "logs");
}

export function getGitCheckpointIndexRootDir(): string {
  return join(getZCodeDataRootDir(), "git-checkpoint-index");
}

/** ~/.zcode/v2/tasks-index.sqlite */
export function getTasksIndexDatabasePath(): string {
  return join(getAppConfigDir(), TASKS_INDEX_FILE);
}

/** workspace 级身份键：远程优先使用 workspaceIdentity，本地回退 workspacePath。 */
function getWorkspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  return workspaceIdentity?.trim() || workspacePath;
}

/** 与 ZCode session 持久化一致：使用 workspaceKey 的 SHA-256 前 12 位 */
export function getWorkspaceHash(workspacePath: string, workspaceIdentity?: string): string {
  return createHash("sha256")
    .update(getWorkspaceKey(workspacePath, workspaceIdentity))
    .digest("hex")
    .slice(0, 12);
}

/** ~/.zcode/v2/sessions/{workspaceHash} */
function getTaskSessionDir(workspacePath: string, workspaceIdentity?: string): string {
  return join(getAppConfigDir(), "sessions", getWorkspaceHash(workspacePath, workspaceIdentity));
}

/** ~/.zcode/v2/sessions/{workspaceHash}/{taskId}.json */
export function getLegacyTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.json`);
}

/** ~/.zcode/v2/sessions/{workspaceHash}/{taskId}.deleted.json */
export function getLegacyDeletedTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.deleted.json`);
}

/**
 * GLM（唯一 agent provider）的配置目录：~/.zcode/cli。
 * Bugfix：GLM 配置改为直接读写新版 zcode-cli 的全局配置目录，不做 workspace 隔离，
 * 避免同机不同工作区配置漂移。
 */
export function getProviderWorkspaceConfigDir(): string {
  return ZCODE_AGENT_RUNTIME.nativeConfigDir
    ? join(getDataBaseDir(), ZCODE_AGENT_RUNTIME.nativeConfigDir)
    : join(getDataBaseDir(), ".zcode", "cli");
}

const MIGRATION_RECEIPT = ".data-directory-migration.jsonl";
const selectionIdSchema = z.uuid();
const migrationLog = createServiceLogger("dataDirectoryMigration");
const relativeFile = z
  .string()
  .refine((path) =>
    path
      .split("/")
      .every(
        (part) =>
          part &&
          part !== "." &&
          part !== ".." &&
          (process.platform !== "win32" || !/[\\:]|[ .]$/.test(part)),
      ),
  );
const migrationEventSchema = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("begin"),
    id: z.uuid(),
    source: z.string(),
    target: z.string(),
    bootstrap: z.string(),
  }),
  z.object({ event: z.literal("recover"), files: recoveryGroupSchema }).strict(),
  z.object({ event: z.literal("create"), path: relativeFile }),
  z.object({ event: z.literal("own"), identity: z.string() }),
  z.object({ event: z.literal("seal"), fingerprint: z.string() }),
  z.object({
    event: z.literal("complete"),
    existing: z.array(relativeFile),
    database: z.string().nullable(),
    previousSelectionId: selectionIdSchema.optional(),
  }),
]);
type MigrationEvent = z.infer<typeof migrationEventSchema>;
type MigrationHeader = Extract<MigrationEvent, { event: "begin" }>;
type MigrationCompletion = Extract<MigrationEvent, { event: "complete" }>;
interface MigrationArtifact {
  path: string;
  identity?: string;
  fingerprint?: string;
}

function samePath(a: string, b: string): boolean {
  return relative(a, b) === "";
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonicalPath(parent), basename(path));
  }
}

function appConfigPath(base: string): Promise<string> {
  return canonicalPath(resolve(base, ".zcode", "v2"));
}

async function readDataDirectorySelection(bootstrap: string) {
  const raw = await readJsonObjectFileForUpdate(bootstrap);
  const base = raw.dataBaseDir;
  if (base !== undefined && (typeof base !== "string" || !base.trim())) {
    throw verificationError("Invalid data directory pointer");
  }
  const selectionId = selectionIdSchema.safeParse(raw.dataDirectorySelectionId);
  return { raw, base: base ?? bootstrapDefaultBase(bootstrap), selectionId: selectionId.data };
}

function bootstrapDefaultBase(bootstrap: string): string {
  return dirname(dirname(dirname(bootstrap)));
}

function isInside(path: string, parent: string): boolean {
  const suffix = relative(parent, path);
  return suffix !== "" && suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

async function readMigrationReceipt(target: string, bootstrap: string) {
  const path = join(target, MIGRATION_RECEIPT);
  const file = await inspectFile(path);
  if (!file) return null;
  const raw = await readFile(path, "utf8");
  if (statStamp(file) !== statStamp(await inspectFile(path))) {
    throw verificationError("Data directory migration receipt changed during verification");
  }
  const artifacts: MigrationArtifact[] = [];
  const seen = new Set<string>();
  let header: MigrationHeader | undefined;
  let complete: MigrationCompletion | undefined;
  let recovery: RecoveryGroup | undefined;
  try {
    // 追加记录总在下一项文件操作之前；尾部被截断时不猜测是否执行了该操作。
    if (!raw.endsWith("\n")) throw new Error("Unterminated migration receipt");
    for (const line of raw.slice(0, -1).split("\n")) {
      const entry = migrationEventSchema.parse(JSON.parse(line));
      const last = artifacts.at(-1);
      if (complete) throw new Error("Unexpected event after completion");
      if (!header) {
        if (
          entry.event !== "begin" ||
          !samePath(entry.target, target) ||
          !samePath(entry.bootstrap, bootstrap) ||
          samePath(entry.source, target)
        ) {
          throw new Error("Invalid migration roots");
        }
        header = entry;
        continue;
      }
      switch (entry.event) {
        case "recover":
          if (recovery || last) throw new Error("Misplaced database recovery intent");
          recovery = entry.files;
          break;
        case "create": {
          const key = process.platform === "win32" ? entry.path.toLowerCase() : entry.path;
          if (
            seen.has(key) ||
            (last && last.fingerprint === undefined) ||
            isExcludedMigrationFile(entry.path, true)
          )
            throw new Error("Invalid migration artifact");
          seen.add(key);
          artifacts.push({ path: entry.path });
          break;
        }
        case "own":
          if (!last || last.identity !== undefined) throw new Error("Missing artifact intent");
          last.identity = entry.identity;
          break;
        case "seal":
          if (!last?.identity || last.fingerprint !== undefined)
            throw new Error("Missing artifact ownership");
          last.fingerprint = entry.fingerprint;
          break;
        case "complete":
          if (last && last.fingerprint === undefined)
            throw new Error("Incomplete migration artifact");
          if (entry.previousSelectionId === header.id)
            throw new Error("Invalid migration selection generation");
          complete = entry;
          break;
        default:
          throw new Error("Unexpected migration header");
      }
    }
  } catch (error) {
    throw verificationError(
      "Cannot verify the data directory migration receipt",
      "open_failed",
      error,
    );
  }
  if (!header) throw verificationError("Missing data directory migration header");
  return { path, file, header, artifacts, complete, recovery };
}

type MigrationReceipt = NonNullable<Awaited<ReturnType<typeof readMigrationReceipt>>>;

async function removeReceipt(path: string, expected: BigIntStats): Promise<void> {
  const file = await inspectFile(path);
  if (!file) return;
  if (identity(file) !== identity(expected) || file.ino === 0n || file.nlink !== 1n) {
    throw verificationError("Cannot establish migration receipt ownership");
  }
  await unlink(path);
}

function recoveryDirectory(target: string, id: string): string {
  return join(target, `${MIGRATION_RECEIPT}.recovery-${id}`);
}

function isExcludedMigrationFile(path: string, includeDatabase = false): boolean {
  const name = process.platform === "win32" ? path.toLowerCase() : path;
  const file = name.split("/").at(-1)!;
  // 内置模型缓存刷新会在扫描后释放锁或替换临时文件；它们不是可迁移的业务数据。
  const providerWriteArtifact =
    name.startsWith("runtime/provider/") &&
    /^\.?zcode-builtin(?:-refresh)?\.json\.(?:lock|.+\.tmp)$/.test(file);
  return (
    providerWriteArtifact ||
    file === "setting.json" ||
    file.startsWith("setting.json.") ||
    name === MIGRATION_RECEIPT ||
    name.startsWith(`${MIGRATION_RECEIPT}.`) ||
    (!includeDatabase && name === TASKS_INDEX_FILE) ||
    TASKS_INDEX_SIDECARS.some((suffix) => name === `${TASKS_INDEX_FILE}${suffix}`)
  );
}

async function artifactPath(root: string, path: string): Promise<string> {
  const parts = path.split("/");
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const info = await inspect(parent);
    if (info && !info.isDirectory())
      throw verificationError(`Invalid migration directory: ${parent}`);
  }
  return join(parent, parts.at(-1)!);
}

async function verifyReceiptDatabase(
  receipt: MigrationReceipt,
  target: string,
  onCorruptSelected?: (path: string) => Promise<void>,
) {
  const path = join(target, TASKS_INDEX_FILE);
  const file = await inspectFile(path);
  const expected = assertReceiptDatabaseIdentity(receipt.complete?.database, file);
  let actual: string | null;
  try {
    actual = await verifyTaskDatabase(path);
  } catch (error) {
    if (
      !onCorruptSelected ||
      !expected ||
      file?.nlink !== 1n ||
      classifyDatabaseStartupError(error) !== "corrupt"
    ) {
      throw error;
    }
    // 先证明仍是完成凭据所指的原库；替换文件即使也坏了，也不能进入原库修复流程。
    const current = await inspectFile(path);
    if (current?.nlink !== 1n || statStamp(file) !== statStamp(current)) {
      throw verificationError("Selected task database changed during verification");
    }
    await onCorruptSelected(path);
    actual = await verifyTaskDatabase(path);
  }
  if (expected !== actual) {
    throw verificationError("Selected task database does not match its migration receipt");
  }
}

async function cleanInactiveMigration(receipt: MigrationReceipt, target: string): Promise<void> {
  const owned: { path: string; artifact: MigrationArtifact }[] = [];
  for (const artifact of receipt.artifacts) {
    const path = await artifactPath(target, artifact.path);
    const file = await inspectFile(path);
    if (artifact.path === TASKS_INDEX_FILE && (await checkSidecars(path))) {
      throw verificationError("Cannot establish ownership of target SQLite sidecars");
    }
    if (!file) continue;
    if (
      file.ino === 0n ||
      file.nlink !== 1n ||
      artifact.identity !== identity(file) ||
      (artifact.fingerprint !== undefined && artifact.fingerprint !== fingerprint(file))
    ) {
      throw verificationError(`Cannot establish ownership of migration artifact: ${path}`);
    }
    if (artifact.path === TASKS_INDEX_FILE && artifact.fingerprint !== undefined)
      await verifyTaskDatabase(path);
    owned.push({ path, artifact });
  }
  // 确认所有产物后才清理。调用者持有启动设置锁，且已证明凭据从未生效。
  for (const { path, artifact } of owned) {
    const file = await inspectFile(path);
    if (!file) continue;
    if (
      file.nlink !== 1n ||
      artifact.identity !== identity(file) ||
      (artifact.fingerprint !== undefined && artifact.fingerprint !== fingerprint(file))
    ) {
      throw verificationError(`Migration artifact changed: ${path}`);
    }
    await unlink(path);
  }
  await removeReceipt(receipt.path, receipt.file);
}

async function archiveCompletedReceipt(receipt: MigrationReceipt): Promise<void> {
  // 指针现在指回源，不证明已完成的旧目标从未使用过。保留凭据与旧产物，不走半成品清理。
  const archive = `${receipt.path}.${receipt.header.id}-${randomUUID()}.record`;
  await copyFile(receipt.path, archive, constants.COPYFILE_EXCL);
  const file = await open(archive, "r+");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
  if (statStamp(await inspectFile(receipt.path)) !== statStamp(receipt.file)) {
    throw verificationError("Completed migration receipt changed while archiving");
  }
  await removeReceipt(receipt.path, receipt.file);
}

export async function verifyDataDirectoryMigrationOnStartup(
  activeBaseDir: string,
  bootstrapSettingsFile: string,
  onCheck?: () => void,
  onCorruptSelected?: (path: string) => Promise<void>,
): Promise<void> {
  try {
    const target = await appConfigPath(activeBaseDir);
    if (!(await inspect(join(target, MIGRATION_RECEIPT)))) return;
    onCheck?.();
    const bootstrap = resolve(bootstrapSettingsFile);
    await withAtomicFileLock(bootstrap, async () => {
      const receipt = await readMigrationReceipt(target, bootstrap);
      if (!receipt) return;
      const { base, selectionId } = await readDataDirectorySelection(bootstrap);
      if (!samePath(await appConfigPath(base), target))
        throw verificationError("Migration target does not match the bootstrap settings");
      if (receipt.complete?.previousSelectionId && selectionId !== receipt.header.id)
        throw verificationError("Migration receipt does not match the bootstrap selection");
      await verifyReceiptDatabase(receipt, target, onCorruptSelected);
      // 指针和数据库都已验证；仅清理失败不能把已提交的迁移降级成打不开。
      await removeReceipt(receipt.path, receipt.file).catch((error) => {
        migrationLog.warn("Unable to clear verified data directory migration receipt", {
          kind: classifyDatabaseStartupError(error),
        });
      });
    });
  } catch (error) {
    const kind = classifyDatabaseStartupError(error);
    migrationLog.warn("Unable to verify selected data directory migration", { kind });
    if (kind !== "sql_failed") throw error;
    const native = error as { code?: string; errcode?: number } | undefined;
    const locked =
      native?.code === ZCODE_FILE_LOCK_TIMEOUT_ERROR_CODE ||
      (typeof native?.errcode === "number" && (native.errcode & 0xff) === 6);
    throw verificationError(
      "Unable to verify selected data directory migration",
      locked ? "lock_timeout" : "open_failed",
      error,
    );
  }
}

interface DataDirectoryMigrationOptions {
  bootstrapSettingsFile: string;
  prepareCommit: () => Promise<void>;
  commit: (
    selectionId: string | undefined,
    runRename?: AtomicWriteTextOptions["runRename"],
  ) => Promise<void>;
  confirmedTarget?: CorruptDataDirectoryTarget;
}

/** 调用者持有启动设置锁；唯一提交点是设置文件的原子替换。 */
export async function copyDataDirectory(
  oldBaseDir: string,
  newBaseDir: string,
  options: DataDirectoryMigrationOptions,
): Promise<void> {
  const source = await appConfigPath(oldBaseDir);
  const target = await appConfigPath(newBaseDir);
  const bootstrap = resolve(options.bootstrapSettingsFile);
  const selection = await readDataDirectorySelection(bootstrap);
  if (!samePath(await appConfigPath(selection.base), source)) {
    throw verificationError("A data directory change is already pending restart");
  }
  if (samePath(source, target)) {
    if (options.confirmedTarget)
      throw verificationError("Confirmed target now refers to the source");
    await options.prepareCommit();
    await options.commit(selection.selectionId);
    return;
  }
  if (isInside(target, source) || isInside(source, target))
    throw verificationError("Migration data directories must not overlap");
  const walkSource = (visit?: MigrationSourceVisitor) =>
    walkMigrationSource(
      source,
      (path) => isExcludedMigrationFile(path, !visit),
      (path) => relativeFile.safeParse(path).success,
      visit,
    );
  await walkSource();

  const sourceDb = join(source, TASKS_INDEX_FILE);
  const targetDb = join(target, TASKS_INDEX_FILE);
  const receiptPath = join(target, MIGRATION_RECEIPT);
  let prior = await readMigrationReceipt(target, bootstrap);
  // 当前路径即使又指回源，也不能证明旧目标从未启动；只有未变化的已落盘代数才是新凭据的证据。
  if (
    prior &&
    (!prior.complete ||
      (prior.complete.previousSelectionId &&
        prior.complete.previousSelectionId === selection.selectionId))
  ) {
    if (!samePath(prior.header.source, source))
      throw verificationError("Previous migration source has changed");
    if (prior.complete || prior.artifacts.length > 0) {
      if (options.confirmedTarget)
        throw verificationError("Target migration changed while awaiting confirmation");
      // 先验证旧库整组已归档，再清理由未完成迁移独占创建的文件。若删除凭据后中断，原件仍完整。
      if (prior.recovery)
        await reconcileRecoveryGroup(
          target,
          recoveryDirectory(target, prior.header.id),
          prior.recovery,
          true,
        );
      await cleanInactiveMigration(prior, target);
      prior = null;
    }
  }
  const resumed = prior?.recovery && !prior.complete ? prior : null;
  if (resumed && options.confirmedTarget)
    throw verificationError("Target already has a different recovery intent");
  // 探测先于目标写入；确认请求沿异常退出设置写队列，再从同一保存重入核对。
  const verifiedTarget = resumed
    ? { database: null, recovery: resumed.recovery }
    : await verifyMigrationTarget(
        source,
        target,
        { stamp: statStamp(prior?.file ?? null), database: prior?.complete?.database },
        options.confirmedTarget,
      );
  let database = verifiedTarget.database;
  const recovery = verifiedTarget.recovery;
  const sourceFile = await inspectFile(sourceDb);
  const sourceSidecars = await checkSidecars(sourceDb);
  if (!sourceFile && sourceSidecars)
    throw verificationError("Source task database sidecar has no main file");
  let snapshotSource: import("node:sqlite").DatabaseSync | undefined;
  let runRename: AtomicWriteTextOptions["runRename"];
  let journal: Awaited<ReturnType<typeof open>> | undefined;
  let committed = false;
  let failed = false;
  const onCleanupError = (error: unknown) => {
    if (!committed && !failed) throw error;
    migrationLog.warn("Data directory migration resource release failed", {
      kind: classifyDatabaseStartupError(error),
    });
  };
  try {
    if (
      recovery &&
      (!sourceFile ||
        !sourceFile.ino ||
        (await verifyTaskDatabase(sourceDb)) !== identity(sourceFile))
    ) {
      throw verificationError("No verified source task database for the selected recovery");
    }
    // 缺少代数不能作为证据（旧版本可能丢弃新字段）；先持设置锁落盘，路径保持不变。
    const previousSelectionId = selection.selectionId ?? randomUUID();
    if (!selection.selectionId) {
      await atomicWriteJson(
        bootstrap,
        { ...selection.raw, dataDirectorySelectionId: previousSelectionId },
        { useFileLock: false },
      );
    }
    await mkdir(target, { recursive: true });
    if (prior?.complete) await archiveCompletedReceipt(prior);
    else if (prior && !resumed) await removeReceipt(prior.path, prior.file);
    const header: MigrationHeader = resumed?.header ?? {
      event: "begin",
      id: randomUUID(),
      source,
      target,
      bootstrap,
    };
    const receipt = (journal = await open(
      receiptPath,
      resumed ? constants.O_WRONLY | constants.O_APPEND : "wx",
      0o600,
    ));
    const receiptFile = await receipt.stat({ bigint: true });
    const record = (event: MigrationEvent) => receipt.writeFile(`${JSON.stringify(event)}\n`);
    if (resumed) {
      if (statStamp(receiptFile) !== statStamp(resumed.file)) {
        throw verificationError("Recovery receipt changed before resuming");
      }
    } else {
      await record(header);
      if (recovery) await record({ event: "recover", files: recovery });
      await receipt.sync();
    }
    if (recovery)
      await reconcileRecoveryGroup(target, recoveryDirectory(target, header.id), recovery);
    const createOwned = async (
      path: string,
      relativePath: string,
      mode: number,
      write: (file: Awaited<ReturnType<typeof open>>) => Promise<void>,
    ) => {
      await record({ event: "create", path: relativePath });
      const file = await open(path, "wx", mode);
      let owner: string;
      try {
        owner = identity(await file.stat({ bigint: true }));
        await record({ event: "own", identity: owner });
        await write(file);
      } finally {
        await file.close();
      }
      const finished = await inspectFile(path);
      if (!finished || identity(finished) !== owner)
        throw verificationError(`Migration artifact was replaced: ${path}`);
      await record({ event: "seal", fingerprint: fingerprint(finished) });
    };
    const existing = database ? [TASKS_INDEX_FILE] : [];
    await walkSource(async (path, directory) => {
      const from = join(source, path);
      const to = join(target, path);
      const targetInfo = await inspect(to);
      if (targetInfo && !(directory && targetInfo.isDirectory())) {
        existing.push(path);
        return false;
      }
      if (directory) {
        if (!targetInfo) await mkdir(to);
        return;
      }
      const sourceInfo = await inspect(from);
      if (sourceInfo?.isSymbolicLink()) rejectMigrationSymlink();
      if (!sourceInfo?.isFile())
        throw verificationError(`Source file changed while copying: ${from}`);
      await createOwned(to, path, Number(sourceInfo.mode & 0o777n), (file) =>
        copyVerifiedMigrationFile(from, to, sourceInfo, file),
      );
    });
    await options.prepareCommit();
    if (!database && sourceFile) {
      const { backup } = loadSqlite();
      await createOwned(targetDb, TASKS_INDEX_FILE, 0o600, async () => {
        assertTaskDatabasePathIdentity(sourceDb, sourceFile);
        const db = (snapshotSource = openWritableTaskDatabase(sourceDb));
        db.exec("PRAGMA busy_timeout = 0");
        assertTaskDatabasePathIdentity(sourceDb, sourceFile);
        if (db.prepare("PRAGMA page_count").get()?.page_count === 0)
          throw verificationError("Source task database has not been initialized");
        // data_version 只能在同一连接上比较；连接在备份期间保持空闲，不持有写事务。
        const version = readTaskDatabaseDataVersion(db);
        await backup(db, targetDb);
        // 已提交 WAL 包含在唯一的快照中；SQLite 负责收口日志，不手动复制 sidecar。
        const snapshot = openWritableTaskDatabase(targetDb);
        try {
          snapshot.exec("PRAGMA journal_mode = DELETE");
        } finally {
          snapshot.close();
        }
        runRename = (_rename, renameOnceSync) =>
          commitTaskDatabaseSnapshot(db, sourceDb, sourceFile, version, renameOnceSync);
      });
      database = await verifyTaskDatabase(targetDb);
      if (!database) throw verificationError("SQLite backup did not create a task database");
    }
    const currentSource = await inspectFile(sourceDb);
    if (
      sourceFile
        ? !currentSource || identity(sourceFile) !== identity(currentSource)
        : currentSource || (await checkSidecars(sourceDb))
    ) {
      throw verificationError("Source task database changed during migration");
    }
    const currentTarget = await inspectFile(targetDb);
    if (database !== (currentTarget ? identity(currentTarget) : null)) {
      throw verificationError("Target task database changed during migration");
    }
    await record({ event: "complete", existing, database, previousSelectionId });
    await receipt.sync();
    await receipt.close();
    journal = undefined;
    await options.commit(header.id, runRename);
    committed = true;
    // 已提交后清理失败不能回滚。下次启动只核验指针实际选中的目标和完成凭据。
    await removeReceipt(receiptPath, receiptFile).catch((error) => {
      migrationLog.warn("Committed migration receipt will be verified on next startup", {
        kind: classifyDatabaseStartupError(error),
      });
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await journal?.close().catch(onCleanupError);
    } finally {
      try {
        snapshotSource?.close();
      } catch (error) {
        onCleanupError(error);
      }
    }
  }
}

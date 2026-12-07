import { lstat, link, mkdir, unlink } from "node:fs/promises";
import { createReadStream, lstatSync, type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { classifyDatabaseStartupError, type DatabaseStartupErrorCode } from "@zcode/shared";

export const TASKS_INDEX_FILE = "tasks-index.sqlite";

export const TASKS_INDEX_SIDECARS = ["-wal", "-shm", "-journal"];
const TASKS_INDEX_GROUP = [
  TASKS_INDEX_FILE,
  `${TASKS_INDEX_FILE}-wal`,
  `${TASKS_INDEX_FILE}-shm`,
  `${TASKS_INDEX_FILE}-journal`,
] as const;
const recoveryFileSchema = z
  .object({ identity: z.string(), digest: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
const recoverySidecarSchema = recoveryFileSchema.nullable();
export const recoveryGroupSchema = z.tuple([
  recoveryFileSchema,
  recoverySidecarSchema,
  recoverySidecarSchema,
  recoverySidecarSchema,
]);
type RecoveryFile = z.infer<typeof recoveryFileSchema>;
export type RecoveryGroup = z.infer<typeof recoveryGroupSchema>;

export function verificationError(
  message: string,
  kind: DatabaseStartupErrorCode = "open_failed",
  cause?: unknown,
) {
  return Object.assign(new Error(message, { cause }), { kind });
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export async function inspect(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function inspectFile(path: string): Promise<BigIntStats | null> {
  const file = await inspect(path);
  if (file && !file.isFile()) throw verificationError(`Not a regular migration file: ${path}`);
  return file;
}

export function identity(file: BigIntStats): string {
  return `${file.dev}:${file.ino}:${file.birthtimeNs}`;
}

export function fingerprint(file: BigIntStats): string {
  return `${file.size}:${file.mtimeNs}`;
}

export async function checkSidecars(main: string): Promise<boolean> {
  let present = false;
  for (const suffix of TASKS_INDEX_SIDECARS) {
    if (await inspectFile(`${main}${suffix}`)) present = true;
  }
  return present;
}

// 与任务库 Repo 一样，在 Node 环境中延迟解析 SQLite，避免构建器改写 node:sqlite。
export function loadSqlite(): typeof import("node:sqlite") {
  return createRequire(import.meta.url)("node:sqlite");
}

export function openWritableTaskDatabase(path: string): import("node:sqlite").DatabaseSync {
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", "rw");
  return new (loadSqlite().DatabaseSync)(uri.href);
}

export function assertTaskDatabasePathIdentity(path: string, expected: BigIntStats): void {
  // 最终提交与同 Host 的 DatabaseSync 业务写入共用事件循环；持锁时不能 await 异步 stat。
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file?.isFile() || file.ino === 0n || identity(file) !== identity(expected)) {
    throw verificationError(`Task database was replaced during migration: ${path}`);
  }
}

export function readTaskDatabaseDataVersion(db: import("node:sqlite").DatabaseSync): number {
  const version = db.prepare("PRAGMA data_version").get()?.data_version;
  if (typeof version !== "number") throw verificationError("Missing SQLite data version");
  return version;
}

export function commitTaskDatabaseSnapshot(
  db: import("node:sqlite").DatabaseSync,
  path: string,
  expected: BigIntStats,
  version: number,
  renameOnceSync: () => void,
): void {
  // 设置临时文件、密钥和完成凭据都已准备好。与同 Host 的 DatabaseSync 写者共用
  // 事件循环，拿锁到释放锁必须在同一轮同步完成；不能等待 I/O 或重试 rename。
  db.exec("BEGIN IMMEDIATE");
  try {
    assertTaskDatabasePathIdentity(path, expected);
    if (readTaskDatabaseDataVersion(db) !== version) {
      throw verificationError("Source task database committed after snapshot started");
    }
    renameOnceSync();
  } finally {
    db.exec("ROLLBACK"); // 只用作写入屏障，不修改源库。
  }
}

export async function verifyTaskDatabase(path: string, preserveTargetSidecars = false) {
  const file = await inspectFile(path);
  const [wal, shm, journal] = await Promise.all(
    TASKS_INDEX_SIDECARS.map((suffix) => inspectFile(`${path}${suffix}`)),
  );
  if (!file) {
    if (wal || shm || journal)
      throw verificationError(`Task database sidecar has no main file: ${path}`);
    return null;
  }
  const { DatabaseSync } = loadSqlite();
  const uri = pathToFileURL(path);
  if (preserveTargetSidecars) {
    // 只读 SQLite 遇到 WAL 仍可能创建 SHM。只有没有 WAL/回滚日志才可静态读取，
    // 否则使用现场配套文件；缺 SHM 时不创建新原件，也不能把未核验的库当坏库。
    if (!wal && !journal) uri.searchParams.set("immutable", "1");
    else if (wal && !shm) throw verificationError("Cannot verify target WAL without its SHM");
  }
  const db = new DatabaseSync(uri.href, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA integrity_check(1)").all();
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
      throw verificationError(`SQLite integrity check failed: ${path}`, "corrupt");
    }
    // SQLite 把零页文件当作尚未初始化的新库。这样的占位文件不能当作迁移产物或已有任务库。
    if (db.prepare("PRAGMA page_count").get()?.page_count === 0) {
      throw verificationError(`Task database has not been initialized: ${path}`);
    }
    return identity(file);
  } finally {
    db.close();
  }
}

export function statStamp(file: BigIntStats | null): string | null {
  return file && `${identity(file)}:${fingerprint(file)}:${file.ctimeNs}:${file.nlink}`;
}

function readDatabaseGroup(root: string) {
  return Promise.all(TASKS_INDEX_GROUP.map((name) => inspectFile(join(root, name))));
}

async function proveRecoveryFile(path: string, file: BigIntStats): Promise<RecoveryFile> {
  if (file.ino === 0n) throw verificationError(`Cannot establish recovery file identity: ${path}`);
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  if (statStamp(await inspectFile(path)) !== statStamp(file)) {
    throw verificationError(`Task database recovery file changed during verification: ${path}`);
  }
  return { identity: identity(file), digest: digest.digest("hex") };
}

async function proveRecoveryGroup(
  target: string,
  before: (BigIntStats | null)[],
): Promise<RecoveryGroup> {
  const after = await readDatabaseGroup(target);
  const [main, wal, shm, journal] = await Promise.all(
    TASKS_INDEX_GROUP.map(async (name, index) => {
      const file = after[index] ?? null;
      if (statStamp(file) !== statStamp(before[index] ?? null) || (file && file.nlink !== 1n)) {
        throw verificationError("Target task database group changed during SQLite verification");
      }
      return file ? proveRecoveryFile(join(target, name), file) : null;
    }),
  );
  if (!main) throw verificationError("Target task database disappeared during verification");
  return [main, wal ?? null, shm ?? null, journal ?? null];
}

function recoveryMatches(actual: RecoveryFile, expected: RecoveryFile): boolean {
  return actual.identity === expected.identity && actual.digest === expected.digest;
}

export async function reconcileRecoveryGroup(
  targetRoot: string,
  dir: string,
  files: RecoveryGroup,
  archivedOnly = false,
): Promise<void> {
  const target = await inspect(targetRoot);
  if (!archivedOnly) {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const recoveryDir = await inspect(dir);
  if (!target?.isDirectory() || !recoveryDir?.isDirectory() || recoveryDir.dev !== target.dev) {
    throw verificationError("Cannot establish the same-volume recovery directory");
  }
  const inspectPair = async (name: string, expected: RecoveryFile | null, verifyDigest = false) => {
    const from = join(targetRoot, name);
    const to = join(dir, name);
    const original = archivedOnly ? null : await inspectFile(from);
    const archived = await inspectFile(to);
    const file = original ?? archived;
    const aliases = original && archived ? 2n : 1n;
    if (Boolean(expected) !== Boolean(file)) {
      throw verificationError(`Unexpected task database recovery file: ${name}`);
    }
    if (expected && file) {
      if (
        [original, archived].some(
          (entry) => entry && (entry.nlink !== aliases || identity(entry) !== expected.identity),
        ) ||
        (verifyDigest &&
          !recoveryMatches(await proveRecoveryFile(original ? from : to, file), expected))
      ) {
        throw verificationError(`Cannot establish recovery ownership: ${name}`);
      }
    }
    return { from, to, original, archived };
  };
  // 先核对整组再动任何文件。硬链接不会覆盖其他文件，也不复制整库；若中断留下两个名字，
  // 只在两边仍指向同一已确认文件时补做 unlink。换盘、不支持硬链接或身份不明时保留原件。
  const verified = await Promise.all(
    TASKS_INDEX_GROUP.map((name, index) => inspectPair(name, files[index] ?? null, true)),
  );
  if (archivedOnly) return;
  for (const [index, name] of TASKS_INDEX_GROUP.entries()) {
    const expected = files[index] ?? null;
    const { from, to, original, archived } = await inspectPair(name, expected);
    const checked = verified[index];
    const currentDir = await inspect(dir);
    if (
      !checked ||
      statStamp(original) !== statStamp(checked.original) ||
      statStamp(archived) !== statStamp(checked.archived) ||
      !currentDir ||
      identity(currentDir) !== identity(recoveryDir)
    ) {
      throw verificationError(`Recovery directory or database file changed: ${name}`);
    }
    if (!original) continue;
    if (!archived) await link(from, to);
    const linked = await inspectPair(name, expected);
    if (
      !linked.original ||
      !linked.archived ||
      fingerprint(original) !== fingerprint(linked.original)
    ) {
      throw verificationError(`Database file changed during recovery: ${name}`);
    }
    await unlink(from);
  }
  if ((await readDatabaseGroup(targetRoot)).some(Boolean)) {
    throw verificationError("New task database files appeared during recovery");
  }
}

/** 仅由 SQLite 验实损坏且文件归属明确的目标库产生；同一次保存持有该证据。 */
export class CorruptDataDirectoryTarget extends Error {
  constructor(
    readonly source: string,
    readonly target: string,
    readonly receiptStamp: string | null,
    readonly files: RecoveryGroup,
  ) {
    super("The selected target task database failed SQLite verification");
  }
}

export function assertReceiptDatabaseIdentity(
  expected: string | null | undefined,
  file: BigIntStats | null,
) {
  if (expected === undefined)
    throw verificationError("Selected data directory migration is incomplete");
  if (expected !== (file ? identity(file) : null) || (file && file.ino === 0n)) {
    throw verificationError("Selected task database does not match its migration receipt");
  }
  return expected;
}

export async function verifyMigrationTarget(
  source: string,
  target: string,
  receipt: { stamp: string | null; database?: string | null },
  confirmed?: CorruptDataDirectoryTarget,
): Promise<{ database: string | null; recovery?: RecoveryGroup }> {
  const { stamp } = receipt;
  if (
    confirmed &&
    (relative(source, confirmed.source) !== "" ||
      relative(target, confirmed.target) !== "" ||
      stamp !== confirmed.receiptStamp)
  ) {
    throw verificationError("Target data directory changed while awaiting confirmation");
  }
  const before = await readDatabaseGroup(target);
  if (receipt.database !== undefined)
    assertReceiptDatabaseIdentity(receipt.database, before[0] ?? null);
  let database: string | null;
  try {
    database = await verifyTaskDatabase(join(target, TASKS_INDEX_FILE), true);
  } catch (error) {
    if (classifyDatabaseStartupError(error) !== "corrupt") throw error;
    const files = await proveRecoveryGroup(target, before);
    if (!confirmed) throw new CorruptDataDirectoryTarget(source, target, stamp, files);
    if (
      files.some((file, index) => {
        const original = confirmed.files[index];
        return file ? !original || !recoveryMatches(file, original) : Boolean(original);
      })
    ) {
      throw verificationError("Target task database group changed while awaiting confirmation");
    }
    return { database: null, recovery: files };
  }
  if (confirmed)
    throw verificationError("Target task database is no longer the confirmed corrupt database");
  if (database !== (before[0] ? identity(before[0]) : null)) {
    throw verificationError("Target task database changed during verification");
  }
  return { database };
}

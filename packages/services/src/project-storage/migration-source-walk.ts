import { createHash } from "node:crypto";
import { createReadStream, type BigIntStats } from "node:fs";
import { open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { DATA_BASE_DIR_MIGRATION_SYMLINK_ERROR_CODE } from "@zcode/shared";
import {
  identity,
  inspect,
  isMissing,
  verificationError,
} from "#src/project-storage/task-index-file-recovery.js";

export type MigrationSourceVisitor = (path: string, directory: boolean) => Promise<false | void>;

export function rejectMigrationSymlink(): never {
  const code = DATA_BASE_DIR_MIGRATION_SYMLINK_ERROR_CODE;
  throw Object.assign(new Error(`${code}: Source data contains a symbolic link`), { code });
}

export async function walkMigrationSource(
  source: string,
  excluded: (path: string) => boolean,
  valid: (path: string) => boolean,
  visit?: MigrationSourceVisitor,
): Promise<void> {
  const walk = async (subdir: string): Promise<void> => {
    const dir = join(source, subdir);
    if ((await inspect(dir))?.isSymbolicLink()) rejectMigrationSymlink();
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (!subdir && isMissing(error)) return [];
      throw error;
    });
    for (const entry of entries) {
      const path = subdir ? `${subdir}/${entry.name}` : entry.name;
      if (excluded(path)) continue;
      // 旧遍历把链接当非普通文件跳过，即使缺数据也能提交。预检和复制都拒绝链接。
      if (entry.isSymbolicLink()) rejectMigrationSymlink();
      const directory = entry.isDirectory();
      if (!directory && !entry.isFile()) continue;
      if (!valid(path)) throw verificationError(`Unsupported migration filename: ${path}`);
      if ((await visit?.(path, directory)) !== false && directory) await walk(path);
    }
  };
  await walk("");
}

export async function copyVerifiedMigrationFile(
  from: string,
  to: string,
  sourceInfo: BigIntStats,
  file: FileHandle,
): Promise<void> {
  const reader = await open(from);
  const transferred = createHash("sha256");
  try {
    // 目录扫描后若文件被替换，不读取替代文件（包括指向其他数据的链接）。
    if (identity(await reader.stat({ bigint: true })) !== identity(sourceInfo))
      throw verificationError(`Source file was replaced while opening: ${from}`);
    for await (const chunk of reader.createReadStream({ autoClose: false })) {
      const bytes = chunk as Buffer;
      transferred.update(bytes);
      await file.writeFile(bytes);
    }
  } finally {
    await reader.close();
  }
  const written = createHash("sha256");
  for await (const chunk of createReadStream(to)) written.update(chunk);
  if (!transferred.digest().equals(written.digest()))
    throw verificationError(`Copied file does not match the source stream: ${to}`);
}

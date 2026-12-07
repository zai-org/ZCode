// 受管 worktree 的 Git 操作（docs/git/worktree.md §3.4、§6.3、§6.5）。
// 唯一事实源是受管根目录扫描 + `git worktree list --porcelain` + 受管目录布局；本模块不缓存、不持久化任何副本。
// gitCliRepo 已超出行数上限，worktree 能力独立成模块，只复用同一个 GitCommandProvider。
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  CreateManagedWorktreeRequest,
  CreateManagedWorktreeResult,
  ManagedWorktreeErrorCode,
  ManagedWorktreeInfo,
  ManagedWorktreeStartRefs,
  PruneWorktreesRequest,
  RemoveManagedWorktreeRequest,
  RemoveManagedWorktreeResult,
} from "@zcode/shared";
import {
  MANAGED_WORKTREE_SPOTLIGHT_MARKER,
  isManagedWorktreeBucket,
  isSamePath,
  managedWorktreeDirectoryName,
  parseManagedWorktreePath,
  resolveManagedWorktreeRoot,
} from "@zcode/shared/managed-worktree";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  DEFAULT_GIT_COMMAND_TIMEOUT_MS,
  DEFAULT_GIT_OUTPUT_BYTES,
  normalizeGitPath,
} from "../config.js";
import type {
  GitCommandExecutionResult,
  GitCommandProvider,
} from "../providers/gitCommandProvider.js";
import type { GitWorktreeCreateOptions, GitWorktreeRepo } from "./contract.js";
import {
  errnoCode,
  existence,
  mapWithLimit,
  parseWorktreeListPorcelain,
  pathExists,
  realpathOr,
  type PorcelainWorktree,
} from "./worktreeSupport.js";

const log = createServiceLogger("git-worktree");

/** `git worktree add` 是一次完整 checkout，大仓库可能需要几十秒；普通 15s 超时会误判失败。 */
const WORKTREE_ADD_TIMEOUT_MS = 10 * 60_000;
/** `git worktree remove` 需要删除整棵目录树（含被忽略的依赖目录）。 */
const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;
/** bucket 冲突时的最大重试次数；4 位 hex 共 65536 个，正常远小于这个次数就能命中空位。 */
const MAX_BUCKET_ATTEMPTS = 64;
const BUCKET_BYTES = 2;
const STDERR_DETAIL_LIMIT = 2_000;
const GIT_DIRNAME = ".git";
const HEAD_REF = "HEAD";
/** 源仓库根目录中声明"新 worktree 需要拷贝哪些被忽略文件"的清单（§3.4）。 */
export const WORKTREE_INCLUDE_FILE = ".worktreeinclude";
/** 清单可能展开到很多文件；列举命令单独放宽输出与超时，避免默认 512KB 截断。 */
const FILE_LIST_OUTPUT_BYTES = 32 * 1024 * 1024;
const FILE_LIST_TIMEOUT_MS = 2 * 60_000;
/** check-ignore 按参数批量传入候选路径，控制单条命令行长度（Windows 命令行上限约 32K）。 */
const CHECK_IGNORE_BATCH = 100;
const COPY_CONCURRENCY = 16;
/** 写时复制优先（APFS / btrfs / xfs），不支持时由 Node 退回普通拷贝；EXCL 保证不覆盖已有文件。 */
const COPY_MODE = fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE;
/** fork 带入改动时的临时补丁文件，写在 bucket 中（worktree 之外），应用后删除。 */
const CARRY_STAGED_PATCH = ".zcode-carry-staged.patch";
const CARRY_UNSTAGED_PATCH = ".zcode-carry-unstaged.patch";
/** 设备扫描时同时检查的 worktree 数；每个 worktree 要跑 git status 与 git log。 */
const SCAN_CONCURRENCY = 4;
const GITDIR_POINTER = /^gitdir:\s*(.+)$/m;

class WorktreeCopyError extends Error {
  constructor(
    readonly relativePath: string,
    cause: unknown,
  ) {
    super(`${relativePath}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

interface SourceRepository {
  /** sourcePath 所在 checkout 的 toplevel（执行 worktree add 的位置）。 */
  checkoutRoot: string;
  /** 主仓库 toplevel（common dir 的父目录）。 */
  sourceRoot: string;
  /** sourcePath 相对 checkoutRoot 的路径，用于计算 worktree 中的任务 cwd。 */
  relativeCwd: string;
}

interface ManagedDirectory {
  path: string;
  bucket: string;
  name: string;
}

/** 受管目录的源仓库状态（§6.3）；null = 无法确定，不列出也不允许删除。 */
type ManagedDirectoryKind =
  | { state: "ok"; source: SourceRepository; createdAt: number | null }
  | { state: "source-missing"; createdAt: number | null }
  | { state: "removal-leftover" }
  | null;

function failure(code: ManagedWorktreeErrorCode, detail?: string) {
  return { ok: false as const, error: { code, ...(detail ? { detail } : {}) } };
}

function stderrDetail(result: GitCommandExecutionResult): string {
  return (result.stderr || result.stdout).trim().slice(0, STDERR_DETAIL_LIMIT);
}

export function createGitWorktreeRepo(options: {
  commandProvider: GitCommandProvider;
  /** 数据根目录（与 CLI 一致：ZCODE_DATA_BASE_DIR 优先，否则 homedir）。 */
  dataBaseDir: () => string;
  platform?: NodeJS.Platform;
}): GitWorktreeRepo {
  const { commandProvider } = options;
  const platform = options.platform ?? process.platform;

  function run(
    cwd: string,
    args: string[],
    timeoutMs = DEFAULT_GIT_COMMAND_TIMEOUT_MS,
    extra: { maxOutputBytes?: number; onOutput?: (text: string) => void } = {},
  ) {
    return commandProvider.run({
      cwd,
      args,
      timeoutMs,
      maxOutputBytes: extra.maxOutputBytes ?? DEFAULT_GIT_OUTPUT_BYTES,
      ...(extra.onOutput ? { onOutput: ({ text }) => extra.onOutput?.(text) } : {}),
    });
  }

  /**
   * 计算需要拷贝的相对路径：被 .worktreeinclude 匹配、未跟踪，并且被仓库标准规则忽略。
   * 先用清单取候选（通常很少），再用 check-ignore 过滤，不列举仓库里全部被忽略的文件。
   */
  async function listIncludedIgnoredFiles(sourceRoot: string): Promise<string[]> {
    if (!(await pathExists(join(sourceRoot, WORKTREE_INCLUDE_FILE)))) return [];
    const candidates = await run(
      sourceRoot,
      ["ls-files", "--others", "--ignored", `--exclude-from=${WORKTREE_INCLUDE_FILE}`, "-z"],
      FILE_LIST_TIMEOUT_MS,
      { maxOutputBytes: FILE_LIST_OUTPUT_BYTES },
    );
    if (candidates.exitCode !== 0 || candidates.outputTruncated)
      throw new WorktreeCopyError(WORKTREE_INCLUDE_FILE, stderrDetail(candidates));
    const paths = candidates.stdout.split("\0").filter(Boolean);
    const ignored: string[] = [];
    for (let index = 0; index < paths.length; index += CHECK_IGNORE_BATCH) {
      const batch = paths.slice(index, index + CHECK_IGNORE_BATCH);
      const checked = await run(sourceRoot, ["check-ignore", "-z", "--", ...batch]);
      // exit 1 = 这一批都没有被忽略；其他非 0 是真实错误。
      if (checked.exitCode === 1) continue;
      if (checked.exitCode !== 0)
        throw new WorktreeCopyError(WORKTREE_INCLUDE_FILE, stderrDetail(checked));
      ignored.push(...checked.stdout.split("\0").filter(Boolean));
    }
    return ignored;
  }

  /** 目标路径的任一父目录是符号链接时拒绝，防止写到 worktree 之外。 */
  async function assertNoSymlinkParent(worktreeRoot: string, relativePath: string): Promise<void> {
    let current = worktreeRoot;
    for (const segment of dirname(relativePath)
      .split(/[\\/]/)
      .filter((part) => part && part !== ".")) {
      current = join(current, segment);
      const info = await lstat(current).catch(() => null);
      if (!info) return;
      if (info.isSymbolicLink()) throw new Error("path passes through a symbolic link");
    }
  }

  async function copyOne(sourceRoot: string, worktreeRoot: string, relativePath: string) {
    const from = join(sourceRoot, relativePath);
    // lstat：符号链接本身不跟随，直接跳过；只拷贝普通文件。
    const info = await lstat(from).catch(() => null);
    if (!info?.isFile()) return false;
    try {
      await assertNoSymlinkParent(worktreeRoot, relativePath);
      const to = join(worktreeRoot, relativePath);
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to, COPY_MODE);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw new WorktreeCopyError(relativePath, error);
    }
  }

  async function copyIncludedFiles(sourceRoot: string, worktreeRoot: string): Promise<number> {
    const paths = await listIncludedIgnoredFiles(sourceRoot);
    let copied = 0;
    let next = 0;
    const worker = async () => {
      while (next < paths.length) {
        const relativePath = paths[next++]!;
        if (await copyOne(sourceRoot, worktreeRoot, relativePath)) copied += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(COPY_CONCURRENCY, paths.length) }, worker));
    return copied;
  }

  /**
   * 读取 fork 要带入的改动（§3.6）。只执行只读命令，不改动父目录；以 commit 为基准，
   * 保证在以同一 commit 检出的 worktree 中应用时不会冲突。
   */
  async function readCarriedChanges(checkoutRoot: string, commit: string) {
    const read = async (args: string[]) => {
      const result = await run(checkoutRoot, args, FILE_LIST_TIMEOUT_MS, {
        maxOutputBytes: FILE_LIST_OUTPUT_BYTES,
      });
      if (result.exitCode !== 0 || result.outputTruncated)
        throw new Error(`git ${args[0]} failed: ${stderrDetail(result) || "output too large"}`);
      return result.stdout;
    };
    // 补丁必须能应用到原始文件：external diff 与 textconv 由 GitCommandProvider 统一禁用。
    const staged = await read(["diff", "--cached", "--binary", commit]);
    const unstaged = await read(["diff", "--binary"]);
    const changed = new Set([
      ...(await read(["diff", "--cached", "--name-only", "-z", commit])).split("\0"),
      ...(await read(["diff", "--name-only", "-z"])).split("\0"),
    ]);
    const untracked = (await read(["ls-files", "--others", "--exclude-standard", "-z"]))
      .split("\0")
      .filter(Boolean);
    for (const path of untracked) changed.add(path);
    changed.delete("");
    return { staged, unstaged, untracked, count: changed.size };
  }

  /** 在新 worktree 中按暂存区划分应用补丁，并复制未跟踪文件；补丁文件放在 bucket 中、worktree 之外。 */
  async function applyCarriedChanges(
    checkoutRoot: string,
    bucketDir: string,
    worktreeRoot: string,
    changes: Awaited<ReturnType<typeof readCarriedChanges>>,
  ) {
    const apply = async (name: string, patch: string, args: string[]) => {
      if (!patch) return;
      const file = join(bucketDir, name);
      await writeFile(file, patch);
      try {
        const applied = await run(worktreeRoot, ["apply", ...args, "--binary", file]);
        if (applied.exitCode !== 0)
          throw new Error(`git apply failed: ${stderrDetail(applied) || applied.exitCode}`);
      } finally {
        await rm(file, { force: true });
      }
    };
    await apply(CARRY_STAGED_PATCH, changes.staged, ["--index"]);
    await apply(CARRY_UNSTAGED_PATCH, changes.unstaged, []);
    for (const path of changes.untracked) await copyOne(checkoutRoot, worktreeRoot, path);
  }

  /** 回滚本次创建：登记过的 worktree 强制移除，再删 bucket 并 prune 半成品登记。 */
  async function rollback(sourceRoot: string, bucketDir: string, worktreeRoot: string) {
    await run(
      sourceRoot,
      ["worktree", "remove", "--force", worktreeRoot],
      WORKTREE_REMOVE_TIMEOUT_MS,
    );
    await rm(bucketDir, { recursive: true, force: true });
    await run(sourceRoot, ["worktree", "prune"]);
  }

  function managedRoot(): string {
    return resolveManagedWorktreeRoot(options.dataBaseDir());
  }

  async function resolveSourceRepository(sourcePath: string): Promise<SourceRepository | null> {
    const realSource = await realpathOr(sourcePath);
    const result = await run(realSource, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ]);
    if (result.exitCode !== 0) return null;
    const [toplevel, commonDir] = result.stdout.split(/\r?\n/).filter(Boolean);
    if (!toplevel || !commonDir) return null;
    const checkoutRoot = await realpathOr(toplevel);
    const realCommon = await realpathOr(commonDir);
    // 只支持普通仓库（common dir = <toplevel>/.git）；bare 仓库没有可作为源的工作区。
    if (basename(realCommon) !== GIT_DIRNAME) return null;
    return {
      checkoutRoot,
      sourceRoot: dirname(realCommon),
      relativeCwd: relative(checkoutRoot, realSource),
    };
  }

  async function listPorcelain(sourceRoot: string): Promise<PorcelainWorktree[] | null> {
    const result = await run(sourceRoot, ["worktree", "list", "--porcelain", "-z"]);
    if (result.exitCode !== 0) return null;
    return parseWorktreeListPorcelain(result.stdout);
  }

  /** 与删除预检同一判定：有修改或未跟踪文件即为 dirty；读取失败按 null（未知）处理。 */
  async function isDirty(worktreeRoot: string): Promise<boolean | null> {
    const status = await run(worktreeRoot, [
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=normal",
    ]);
    return status.exitCode === 0 ? status.stdout.length > 0 : null;
  }

  async function commitSubject(worktreeRoot: string): Promise<string | null> {
    const result = await run(worktreeRoot, ["log", "-1", "--format=%s", "HEAD"]);
    return result.exitCode === 0 ? result.stdout.trim() || null : null;
  }

  /** 受管根目录下的 `<bucket>/<name>` 目录；不跟随符号链接，bucket 名不合规的目录忽略。 */
  async function listManagedDirectories(realManagedRoot: string): Promise<ManagedDirectory[]> {
    const directories: ManagedDirectory[] = [];
    const buckets = await readdir(realManagedRoot, { withFileTypes: true }).catch(() => []);
    for (const bucket of buckets) {
      if (!bucket.isDirectory() || !isManagedWorktreeBucket(bucket.name)) continue;
      const bucketDir = join(realManagedRoot, bucket.name);
      const entries = await readdir(bucketDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries)
        if (entry.isDirectory())
          directories.push({
            path: join(bucketDir, entry.name),
            bucket: bucket.name,
            name: entry.name,
          });
    }
    return directories;
  }

  /**
   * 受管目录的源仓库状态（§6.3）。`.git` 不存在是 removal-leftover：受管目录由 `git worktree add` 先写入 `.git`，
   * 没有它说明 git 删到一半（§3.11）。`.git` 指针指向的登记目录不存在是 source-missing。其他情况（`.git` 是目录、
   * 指针无法解析、git 校验失败、权限错误）返回 null：不能把仍有源仓库的 worktree 当作残留目录整体删除。
   * 修复原因：`.git` 不存在曾也判为 source-missing；git worktree remove 删不掉目录本身时（Windows 上目录被占用）
   * 已删掉内容与登记，条目变成"源仓库不存在 + 有任务使用"，删除被拒绝，记录卡死、目录残留。
   */
  async function classifyManagedDirectory(path: string): Promise<ManagedDirectoryKind> {
    const dotGitPath = join(path, GIT_DIRNAME);
    let dotGit;
    try {
      dotGit = await lstat(dotGitPath);
    } catch (error) {
      return errnoCode(error) === "ENOENT" ? { state: "removal-leftover" } : null;
    }
    if (!dotGit.isFile()) return null;
    const createdAt = dotGit.mtimeMs;
    const pointer = GITDIR_POINTER.exec(await readFile(dotGitPath, "utf8").catch(() => ""))?.[1];
    if (!pointer?.trim()) return null;
    const adminDir = isAbsolute(pointer.trim()) ? pointer.trim() : resolve(path, pointer.trim());
    const admin = await existence(adminDir);
    if (admin === "missing") return { state: "source-missing", createdAt };
    if (admin === "unknown") return null;
    const source = await resolveSourceRepository(path);
    if (!source || !isSamePath(source.checkoutRoot, path)) return null;
    return { state: "ok", source, createdAt };
  }

  /**
   * 设备扫描（docs/git/worktree.md §3.10、§6.3）：受管根目录下的全部 `<bucket>/<name>`，
   * 加上各源仓库登记中目录已缺失（prunable）的受管条目。源仓库 = 目录指向的仓库 ∪ sourcePaths 所在仓库。
   */
  async function scan(request: { sourcePaths: readonly string[] }): Promise<ManagedWorktreeInfo[]> {
    const realManagedRoot = await realpathOr(managedRoot());
    const directories = await listManagedDirectories(realManagedRoot);
    const kinds = await mapWithLimit(directories, SCAN_CONCURRENCY, (directory) =>
      classifyManagedDirectory(directory.path),
    );
    const sourceRoots = new Set<string>();
    for (const kind of kinds) if (kind?.state === "ok") sourceRoots.add(kind.source.sourceRoot);
    const extraSources = await mapWithLimit(request.sourcePaths, SCAN_CONCURRENCY, async (path) =>
      (await pathExists(path)) ? await resolveSourceRepository(path) : null,
    );
    for (const source of extraSources) if (source) sourceRoots.add(source.sourceRoot);
    // 每个源仓库的登记只读一次：提供 HEAD 与分支，并发现目录已缺失的条目。
    const registrations = new Map<string, Array<PorcelainWorktree & { realPath: string }>>();
    for (const sourceRoot of sourceRoots) {
      const records = (await listPorcelain(sourceRoot)) ?? [];
      registrations.set(
        sourceRoot,
        await Promise.all(
          records.map(async (record) => ({ ...record, realPath: await realpathOr(record.path) })),
        ),
      );
    }

    const entries = await mapWithLimit(
      directories,
      SCAN_CONCURRENCY,
      async (directory, index): Promise<ManagedWorktreeInfo | null> => {
        const kind = kinds[index];
        if (!kind) return null;
        const base = { path: directory.path, bucket: directory.bucket, name: directory.name };
        if (kind.state !== "ok")
          return {
            ...base,
            sourceRoot: null,
            state: kind.state,
            head: null,
            branchName: null,
            commitSubject: null,
            dirty: null,
            createdAt: kind.state === "source-missing" ? kind.createdAt : null,
          };
        const record = registrations
          .get(kind.source.sourceRoot)
          ?.find((item) => isSamePath(item.realPath, directory.path));
        if (!record) return null;
        const [dirty, subject] = await Promise.all([
          isDirty(directory.path),
          commitSubject(directory.path),
        ]);
        return {
          ...base,
          sourceRoot: kind.source.sourceRoot,
          state: "ok",
          head: record.head,
          branchName: record.branchName,
          commitSubject: subject,
          dirty,
          createdAt: kind.createdAt,
        };
      },
    );
    const worktrees = entries.filter((entry): entry is ManagedWorktreeInfo => entry !== null);
    for (const [sourceRoot, records] of registrations) {
      for (const record of records) {
        if (record.bare || !record.prunable) continue;
        // 只认 <root>/<bucket>/<name> 根本身；用户自建 worktree 或更深的路径都不是受管条目。
        const parts = parseManagedWorktreePath(realManagedRoot, record.realPath);
        if (!parts || parts.relativePath !== "") continue;
        if (worktrees.some((entry) => isSamePath(entry.path, parts.worktreeRoot))) continue;
        worktrees.push({
          path: parts.worktreeRoot,
          bucket: parts.bucket,
          name: parts.name,
          sourceRoot,
          state: "missing",
          head: null,
          branchName: null,
          commitSubject: null,
          dirty: null,
          createdAt: null,
        });
      }
    }
    return worktrees;
  }

  async function ensureManagedRoot(): Promise<string> {
    const root = managedRoot();
    await mkdir(root, { recursive: true });
    if (platform === "darwin") {
      const marker = join(root, MANAGED_WORKTREE_SPOTLIGHT_MARKER);
      if (!(await pathExists(marker))) await writeFile(marker, "");
    }
    return await realpath(root);
  }

  /** 非递归 mkdir 原子占用 bucket；EEXIST 时重新随机，保证并发创建得到不同目录。 */
  async function allocateBucket(realManagedRoot: string): Promise<string | null> {
    for (let attempt = 0; attempt < MAX_BUCKET_ATTEMPTS; attempt += 1) {
      const bucketDir = join(realManagedRoot, randomBytes(BUCKET_BYTES).toString("hex"));
      try {
        await mkdir(bucketDir);
        return bucketDir;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    return null;
  }

  async function create(
    request: CreateManagedWorktreeRequest,
    createOptions: GitWorktreeCreateOptions = {},
  ): Promise<CreateManagedWorktreeResult> {
    const emit = (text: string) => createOptions.onOutput?.(text);
    emit("[info] Starting worktree creation\n");
    const source = await resolveSourceRepository(request.sourcePath);
    if (!source) return failure("not-repository");

    if (request.carryChanges && request.startRef?.trim()) return failure("invalid-start-ref");
    const startRef = request.startRef?.trim() || HEAD_REF;
    const resolved = await run(source.checkoutRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${startRef}^{commit}`,
    ]);
    let commit = resolved.stdout.trim();
    if (resolved.exitCode !== 0 || !commit) {
      if (startRef !== HEAD_REF || source.relativeCwd)
        return failure("invalid-start-ref", startRef);
      const branch = (
        await run(source.checkoutRoot, ["symbolic-ref", "--quiet", HEAD_REF])
      ).stdout.trim();
      const refs = await run(source.checkoutRoot, [
        "for-each-ref",
        "--count=1",
        "--format=%(refname)",
      ]);
      if (!branch.startsWith("refs/heads/") || refs.exitCode !== 0 || refs.stdout.trim())
        return failure("invalid-start-ref", startRef);
      if (request.initializeBranch !== branch)
        return { ok: false, error: { code: "unborn-head", unbornBranch: branch } };
      // Build an empty root tree without touching the index. Compare-and-set the named
      // ref: a concurrent first commit must never be overwritten or gain an empty child.
      const tree = await run(source.checkoutRoot, ["mktree"]);
      if (tree.exitCode !== 0) return failure("git-failed", stderrDetail(tree));
      // Keep explicitly supplied identities (config or environment), not a guess based on
      // the OS account. Only this one child process gets a fallback, independently per role.
      const configuredOnly = ["-c", "user.useConfigOnly=true"];
      const env: NodeJS.ProcessEnv = {};
      for (const role of ["AUTHOR", "COMMITTER"] as const) {
        const ident = await run(source.checkoutRoot, [
          ...configuredOnly,
          "var",
          `GIT_${role}_IDENT`,
        ]);
        if (ident.exitCode === 0) continue;
        if (ident.exitCode !== 128 || ident.timedOut)
          return failure("git-failed", stderrDetail(ident));
        env[`GIT_${role}_NAME`] = "ZCode";
        env[`GIT_${role}_EMAIL`] = "zcode@users.invalid";
      }
      const root = await commandProvider.run({
        cwd: source.checkoutRoot,
        args: [...configuredOnly, "commit-tree", tree.stdout.trim(), "-m", "Initial commit"],
        env,
      });
      if (root.exitCode !== 0) return failure("git-failed", stderrDetail(root));
      commit = root.stdout.trim();
      const update = await run(source.checkoutRoot, [
        "update-ref",
        "-m",
        "Initial commit",
        branch,
        commit,
        "",
      ]);
      if (update.exitCode !== 0) return failure("git-failed", stderrDetail(update));
      emit("[info] Created empty initial commit\n");
    }

    if (source.relativeCwd) {
      // 项目主目录是仓库子目录时，起点 commit 中必须存在该子目录，否则任务 cwd 无从建立。
      const treePath = `${commit}:${normalizeGitPath(source.relativeCwd.split(sep).join("/"))}`;
      const kind = await run(source.checkoutRoot, ["cat-file", "-t", treePath]);
      if (kind.exitCode !== 0 || kind.stdout.trim() !== "tree") {
        return failure("start-ref-missing-subdir", source.relativeCwd);
      }
    }

    // 带入改动的快照在检出前读取：之后父任务的改动不带入（§3.6）。
    let carried: Awaited<ReturnType<typeof readCarriedChanges>> | null = null;
    if (request.carryChanges) {
      try {
        carried = await readCarriedChanges(source.checkoutRoot, commit);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        emit(`[error] Failed to read uncommitted changes: ${detail}\n`);
        return failure("carry-failed", detail);
      }
    }

    const realManagedRoot = await ensureManagedRoot();
    const bucketDir = await allocateBucket(realManagedRoot);
    if (!bucketDir) return failure("bucket-exhausted");
    const worktreeRoot = join(bucketDir, managedWorktreeDirectoryName(source.sourceRoot));
    createOptions.onPathAllocated?.(worktreeRoot);

    const added = await run(
      source.checkoutRoot,
      ["worktree", "add", "--detach", worktreeRoot, commit],
      WORKTREE_ADD_TIMEOUT_MS,
      { onOutput: emit },
    );
    if (added.exitCode !== 0 || added.timedOut) {
      // 回滚只针对本次占用的 bucket；随后 prune 清掉 git 里可能残留的半成品登记。
      await rm(bucketDir, { recursive: true, force: true });
      await run(source.sourceRoot, ["worktree", "prune"]);
      log.warn(
        undefined,
        `worktree add failed source=${source.sourceRoot} bucket=${basename(bucketDir)}`,
      );
      return failure("git-failed", stderrDetail(added));
    }

    const realWorktreeRoot = await realpath(worktreeRoot);
    emit(`Worktree created at ${realWorktreeRoot}\n`);
    if (carried) {
      try {
        await applyCarriedChanges(source.checkoutRoot, bucketDir, realWorktreeRoot, carried);
        emit(
          `Carried ${carried.count} changed file${carried.count === 1 ? "" : "s"} from ${source.checkoutRoot}\n`,
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        emit(`[error] Failed to carry uncommitted changes: ${detail}\n`);
        await rollback(source.sourceRoot, bucketDir, realWorktreeRoot);
        return failure("carry-failed", detail);
      }
    }
    try {
      // 拷贝来源始终是源仓库主 checkout（fork 时父任务可能在另一个 worktree 中）。
      const copied = await copyIncludedFiles(source.sourceRoot, realWorktreeRoot);
      if (copied > 0)
        emit(`Copied ${copied} file${copied === 1 ? "" : "s"} from ${WORKTREE_INCLUDE_FILE}\n`);
    } catch (error) {
      // 任一文件拷贝失败即整个创建失败：缺文件的 worktree 往往跑不起来，用户修复后可重试。
      const detail = error instanceof Error ? error.message : String(error);
      emit(`[error] Failed to copy ${detail}\n`);
      await rollback(source.sourceRoot, bucketDir, realWorktreeRoot);
      return failure("copy-failed", detail);
    }
    log.info(
      undefined,
      `managed worktree created source=${source.sourceRoot} path=${realWorktreeRoot}`,
    );
    return {
      ok: true,
      worktree: {
        path: realWorktreeRoot,
        bucket: basename(bucketDir),
        sourceRoot: source.sourceRoot,
        head: commit,
      },
      cwd: source.relativeCwd ? join(realWorktreeRoot, source.relativeCwd) : realWorktreeRoot,
    };
  }

  async function resolveManagedWorktree(
    path: string,
  ): Promise<{ worktreeRoot: string; sourceRoot: string } | null> {
    const root = managedRoot();
    if (!(await pathExists(root))) return null;
    const parts = parseManagedWorktreePath(await realpathOr(root), await realpathOr(path));
    if (!parts || !(await pathExists(parts.worktreeRoot))) return null;
    const source = await resolveSourceRepository(parts.worktreeRoot);
    if (!source || !isSamePath(source.checkoutRoot, parts.worktreeRoot)) return null;
    const records = (await listPorcelain(source.sourceRoot)) ?? [];
    const registered = await Promise.all(records.map((record) => realpathOr(record.path)));
    if (!registered.some((registeredPath) => isSamePath(registeredPath, parts.worktreeRoot))) {
      return null;
    }
    return { worktreeRoot: parts.worktreeRoot, sourceRoot: source.sourceRoot };
  }

  /**
   * 只能按目录删除的受管目录（源仓库不存在或删除未完成，§3.11、§6.3）：路径本身不是符号链接，realpath 后仍是
   * 受管根目录下的 `<bucket>/<name>`，且重新分类仍是这两种之一。删除前调用，不信任之前的扫描结果。
   */
  async function resolveOrphanWorktree(
    path: string,
  ): Promise<{ worktreeRoot: string; state: "source-missing" | "removal-leftover" } | null> {
    const info = await lstat(path).catch(() => null);
    if (!info?.isDirectory()) return null;
    const parts = parseManagedWorktreePath(await realpathOr(managedRoot()), await realpathOr(path));
    if (!parts || parts.relativePath !== "") return null;
    const kind = await classifyManagedDirectory(parts.worktreeRoot);
    return kind && kind.state !== "ok"
      ? { worktreeRoot: parts.worktreeRoot, state: kind.state }
      : null;
  }

  async function removeOrphan(
    request: RemoveManagedWorktreeRequest,
  ): Promise<RemoveManagedWorktreeResult> {
    const target = await resolveOrphanWorktree(request.path);
    if (!target) return failure("not-managed");
    try {
      await rm(target.worktreeRoot, { recursive: true, force: true });
    } catch (error) {
      return failure("remove-failed", error instanceof Error ? error.message : String(error));
    }
    await rmdir(dirname(target.worktreeRoot)).catch(() => undefined);
    log.info(undefined, `${target.state} managed worktree removed path=${target.worktreeRoot}`);
    return { ok: true };
  }

  async function remove(
    request: RemoveManagedWorktreeRequest,
  ): Promise<RemoveManagedWorktreeResult> {
    const managed = await resolveManagedWorktree(request.path);
    // 源仓库不存在或删除未完成时没有 git 可用：只删除确认仍是受管布局的目录（任务检查在编排层，§8.3）。
    if (!managed)
      return request.expectedSourceMissing === false
        ? failure("not-managed")
        : await removeOrphan(request);
    if (request.expectedSourceMissing === true) return failure("not-managed");
    if (!isSamePath(managed.worktreeRoot, await realpathOr(request.path))) {
      return failure("not-managed");
    }
    if (!request.force) {
      // 预检只为给出结构化原因；真正的保护仍是不带 --force 的 git worktree remove。
      const status = await run(managed.worktreeRoot, [
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=normal",
      ]);
      if (status.exitCode !== 0) return failure("git-failed", stderrDetail(status));
      if (status.stdout.length > 0) return failure("worktree-dirty");
    }

    // force 经编排层检查用户的丢弃确认、关联任务与实际占用（§3.11）。
    const removed = await run(
      managed.sourceRoot,
      ["worktree", "remove", ...(request.force ? ["--force"] : []), managed.worktreeRoot],
      WORKTREE_REMOVE_TIMEOUT_MS,
    );
    if (removed.exitCode !== 0 || removed.timedOut) {
      return failure("git-failed", stderrDetail(removed));
    }
    // bucket 只放一个 worktree；为空才删除，非空（例如 Windows 上删除未完成）保留现场。
    await rmdir(dirname(managed.worktreeRoot)).catch(() => undefined);
    log.info(
      undefined,
      `managed worktree removed source=${managed.sourceRoot} path=${managed.worktreeRoot}`,
    );
    return { ok: true };
  }

  async function prune(request: PruneWorktreesRequest): Promise<void> {
    const source = await resolveSourceRepository(request.sourcePath);
    if (!source) return;
    await run(source.sourceRoot, ["worktree", "prune"]);
  }

  async function listStartRefs(request: {
    sourcePath: string;
  }): Promise<ManagedWorktreeStartRefs | null> {
    const source = await resolveSourceRepository(request.sourcePath);
    if (!source) return null;
    // 起点从 sourcePath 所在 checkout 解析，与 create 使用的 checkoutRoot 保持一致。
    const [headResult, branchResult, refsResult] = await Promise.all([
      run(source.checkoutRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]),
      run(source.checkoutRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      run(source.checkoutRoot, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/heads",
        "refs/remotes",
      ]),
    ]);
    const sha = headResult.exitCode === 0 ? headResult.stdout.trim() : "";
    const localBranches: string[] = [];
    const remoteBranches: string[] = [];
    for (const ref of refsResult.stdout.split(/\r?\n/).filter(Boolean)) {
      if (ref.startsWith("refs/heads/")) localBranches.push(ref.slice("refs/heads/".length));
      // <remote>/HEAD 是符号引用，不是可选的起点分支。
      else if (ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD"))
        remoteBranches.push(ref.slice("refs/remotes/".length));
    }
    return {
      head: sha
        ? {
            sha,
            branchName: branchResult.exitCode === 0 ? branchResult.stdout.trim() || null : null,
          }
        : null,
      localBranches,
      remoteBranches,
    };
  }

  return {
    scan,
    create,
    remove,
    prune,
    resolveManagedWorktree,
    resolveOrphanWorktree,
    listStartRefs,
    isDirty,
  };
}

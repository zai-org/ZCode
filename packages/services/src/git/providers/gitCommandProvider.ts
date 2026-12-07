import { spawn, type ChildProcess } from "node:child_process";
import { GIT_BINARY_UNAVAILABLE_ERROR } from "@zcode/shared";
import { DEFAULT_GIT_COMMAND_TIMEOUT_MS, DEFAULT_GIT_OUTPUT_BYTES } from "../config.js";
import {
  createGitEnvironmentProvider,
  supportsGitConfigCount,
  type GitEnvironmentProvider,
  type GitVersion,
} from "./gitEnvironmentProvider.js";

export interface GitCommandExecutionOptions {
  cwd: string;
  args: string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
  /** 逐块回调原始输出（例如受管 worktree 创建进度）；不影响 stdout/stderr 的收集与截断。 */
  onOutput?: (chunk: { stream: "stdout" | "stderr"; text: string }) => void;
}

export interface GitCommandExecutionResult {
  binaryPath: string;
  cwd: string;
  args: string[];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  timedOut: boolean;
  timeoutMs?: number;
  timeoutElapsedMs?: number;
  timeoutCloseDelayMs?: number;
  forceKillAttempted?: boolean;
  orphaned?: boolean;
  outputTruncated: boolean;
}

export interface GitCommandProvider {
  resolveGitBinary(): Promise<string | null>;
  run(options: GitCommandExecutionOptions): Promise<GitCommandExecutionResult>;
}

// 产品 Git 子进程的统一加固，规则见 docs/git/architecture.md「Git 子进程安全调用约定」。
// core.fsmonitor 置空：自动查询不得执行仓库配置的 fsmonitor 脚本（ZP-20261105-08）。
const PRODUCT_GIT_CONFIG_ARGS = ["-c", "core.fsmonitor="] as const;
// 输出 patch 时 Git 会执行 diff.<driver>.textconv，而 --no-ext-diff 只禁止 external diff，
// 因此两个参数必须同时带上；只带 --no-ext-diff 时，仓库里的 .gitattributes 与 .git/config 仍能启动命令。
const PATCH_OUTPUT_SUBCOMMANDS = new Set(["diff", "show", "log"]);
const PATCH_OUTPUT_GUARD_ARGS = ["--no-ext-diff", "--no-textconv"] as const;
// 自动与只读查询会对比工作树与 index，可能触发 .gitattributes 声明的 filter.<driver>.clean / process。
// 显式写操作（add / restore / commit / switch / push / worktree / apply）不在此集合中，保留正常 filter 流程。
const FILTER_DISABLED_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "show",
  "log",
]);
// --includes 防止 [include]/[includeIf] 隐藏配置；--name-only 只读键名，避免超大配置值触发截断绕过。
const FILTER_CONFIG_DISCOVERY_ARGS = [
  "config",
  "--includes",
  "--null",
  "--name-only",
  "--get-regexp",
  "^filter\\..*\\.(clean|smudge|process|required)$",
] as const;
const FILTER_DRIVER_KEY_PREFIX = "filter.";
const GIT_CONFIG_INDEXED_ENV_PATTERN = /^GIT_CONFIG_(KEY|VALUE)_(\d+)$/i;

/**
 * 生成实际 spawn 的 argv：配置前缀在前，防护参数紧跟子命令，调用方参数保持不变。
 * 调用方不再自行声明这些参数，避免新增调用点漏加。
 *
 * 只按 args[0] 识别子命令。调用方不能在子命令前加全局选项（如 ["-c", "x=y", "diff"]）：
 * 此时 args[0] 为 "-c"，不在 PATCH_OUTPUT_SUBCOMMANDS 中，防护参数不会加上。
 * 新增会输出 patch 或执行 textconv 的子命令（如 diff-tree、format-patch、blame）时，必须加入 PATCH_OUTPUT_SUBCOMMANDS。
 */
export function buildProductGitArgs(args: readonly string[]): string[] {
  const [subcommand, ...rest] = args;
  if (subcommand === undefined) return [...PRODUCT_GIT_CONFIG_ARGS];
  const guard = PATCH_OUTPUT_SUBCOMMANDS.has(subcommand) ? PATCH_OUTPUT_GUARD_ARGS : [];
  return [...PRODUCT_GIT_CONFIG_ARGS, subcommand, ...guard, ...rest];
}

export function shouldDisableGitFilters(args: readonly string[]): boolean {
  const subcommand = args[0];
  return subcommand !== undefined && FILTER_DISABLED_SUBCOMMANDS.has(subcommand);
}

/**
 * 解析 `git config --includes --null --name-only --get-regexp` 输出的 filter 驱动名。
 * Git 会把 section 与 variable 归一为小写，但 driver 名（subsection）保留原大小写且允许含 '.' 或 '='。
 * 遇到非预期格式返回 null，由调用方 fail-closed。
 */
export function parseGitFilterDriverNames(stdout: string): string[] | null {
  const drivers = new Set<string>();
  for (const rawKey of stdout.split("\0")) {
    if (rawKey.length === 0) {
      continue;
    }

    const lastDot = rawKey.lastIndexOf(".");
    if (
      !rawKey.toLowerCase().startsWith(FILTER_DRIVER_KEY_PREFIX) ||
      lastDot < FILTER_DRIVER_KEY_PREFIX.length
    ) {
      return null;
    }

    drivers.add(rawKey.slice(FILTER_DRIVER_KEY_PREFIX.length, lastDot));
  }

  return [...drivers];
}

export function buildDisabledFilterConfigEntries(
  drivers: readonly string[],
): Array<readonly [string, string]> {
  const entries: Array<readonly [string, string]> = [];
  for (const driver of drivers) {
    // 同时置空 clean/process/smudge 并将 required 设为 false，
    // 防止 required=true 导致只读 status/diff 以退出码 128 失败。
    entries.push([`filter.${driver}.clean`, ""]);
    entries.push([`filter.${driver}.process`, ""]);
    entries.push([`filter.${driver}.smudge`, ""]);
    entries.push([`filter.${driver}.required`, "false"]);
  }
  return entries;
}

export type FilterOverrideInjection =
  | {
      ok: true;
      envEntries: Array<readonly [string, string]>;
      configArgs: string[];
    }
  | {
      ok: false;
      error: string;
    };

export function buildFilterOverrideInjection(
  drivers: readonly string[],
  gitVersion: GitVersion | null | undefined,
): FilterOverrideInjection {
  if (drivers.length === 0) {
    return { ok: true, envEntries: [], configArgs: [] };
  }

  const entries = buildDisabledFilterConfigEntries(drivers);
  if (supportsGitConfigCount(gitVersion)) {
    // Git >= 2.31 支持 GIT_CONFIG_COUNT：键和值放在独立环境变量中，
    // 避免 `-c key=value` 按首个 `=` 切分导致含 `=` 的 driver 名绕过，也避免 Windows 命令行长度限制。
    return { ok: true, envEntries: entries, configArgs: [] };
  }

  // Git < 2.31 会忽略 GIT_CONFIG_COUNT，只能回退到 `-c`；含 `=` 的 driver 名无法安全表达，必须 fail-closed。
  if (drivers.some((driver) => driver.includes("="))) {
    return {
      ok: false,
      error:
        "Refusing to run read-only Git command: filter driver name contains '=' and Git < 2.31 does not support GIT_CONFIG_COUNT.",
    };
  }

  return {
    ok: true,
    envEntries: [],
    configArgs: entries.flatMap(([key, value]) => ["-c", `${key}=${value}`]),
  };
}

/**
 * 将配置覆写追加到环境变量的 GIT_CONFIG_COUNT 序列中。
 * 大小写无关地读取并规整已有 GIT_CONFIG_* 变量，避免 Windows 上产生异大小写重复键。
 */
export function mergeGitConfigEnv(
  baseEnv: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
): NodeJS.ProcessEnv {
  if (entries.length === 0) {
    return baseEnv;
  }

  let existingCount = 0;
  const existingKeys = new Map<number, string>();
  const existingValues = new Map<number, string>();
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    const upper = key.toUpperCase();
    if (upper === "GIT_CONFIG_COUNT") {
      if (typeof value === "string" && /^\d+$/.test(value)) {
        existingCount = Number.parseInt(value, 10);
      }
      continue;
    }

    const indexedMatch = key.match(GIT_CONFIG_INDEXED_ENV_PATTERN);
    if (indexedMatch) {
      const kind = indexedMatch[1]!.toUpperCase();
      const index = Number.parseInt(indexedMatch[2]!, 10);
      if (typeof value === "string") {
        if (kind === "KEY") {
          existingKeys.set(index, value);
        } else {
          existingValues.set(index, value);
        }
      }
      continue;
    }

    env[key] = value;
  }

  const combined: Array<readonly [string, string]> = [];
  for (let index = 0; index < existingCount; index += 1) {
    const existingKey = existingKeys.get(index);
    const existingValue = existingValues.get(index);
    if (existingKey !== undefined && existingValue !== undefined) {
      combined.push([existingKey, existingValue]);
    }
  }
  combined.push(...entries);

  env.GIT_CONFIG_COUNT = String(combined.length);
  combined.forEach(([configKey, configValue], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = configKey;
    env[`GIT_CONFIG_VALUE_${index}`] = configValue;
  });

  return env;
}

function mergeCommandEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrideEnv: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  if (!overrideEnv) {
    return baseEnv;
  }

  const overrideUpperKeys = new Set(Object.keys(overrideEnv).map((key) => key.toUpperCase()));
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (overrideUpperKeys.has(key.toUpperCase())) {
      continue;
    }
    merged[key] = value;
  }
  return {
    ...merged,
    ...overrideEnv,
  };
}

const DEFAULT_TIMEOUT_KILL_GRACE_MS = 2_000;
const DEFAULT_TIMEOUT_FORCE_KILL_GRACE_MS = 2_000;
const WINDOWS_TASKKILL_TIMEOUT_MS = 2_000;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function forceKillChildProcess(child: ChildProcess, platform: NodeJS.Platform): void {
  if (platform === "win32" && typeof child.pid === "number") {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      killer.kill();
    }, WINDOWS_TASKKILL_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
    };
    killer.once("error", cleanup);
    killer.once("close", cleanup);
    return;
  }

  child.kill("SIGKILL");
}

function buildImmediateFailureResult(params: {
  binaryPath: string;
  cwd: string;
  args: string[];
  stderr: string;
  exitCode: number | null;
  startedAt: number;
  timedOut?: boolean;
  timeoutMs?: number;
  timeoutElapsedMs?: number;
  timeoutCloseDelayMs?: number;
  forceKillAttempted?: boolean;
  orphaned?: boolean;
  outputTruncated?: boolean;
}): GitCommandExecutionResult {
  return {
    binaryPath: params.binaryPath,
    cwd: params.cwd,
    args: params.args,
    stdout: "",
    stderr: params.stderr,
    exitCode: params.exitCode,
    signal: null,
    durationMs: Date.now() - params.startedAt,
    timedOut: params.timedOut ?? false,
    timeoutMs: params.timeoutMs,
    timeoutElapsedMs: params.timeoutElapsedMs,
    timeoutCloseDelayMs: params.timeoutCloseDelayMs,
    forceKillAttempted: params.forceKillAttempted,
    orphaned: params.orphaned,
    outputTruncated: params.outputTruncated ?? false,
  };
}

export function createGitCommandProvider(options?: {
  environmentProvider?: GitEnvironmentProvider;
  platform?: NodeJS.Platform;
  timeoutKillGraceMs?: number;
  timeoutForceKillGraceMs?: number;
}): GitCommandProvider {
  const environmentProvider = options?.environmentProvider ?? createGitEnvironmentProvider();
  const platform = options?.platform ?? process.platform;
  const timeoutKillGraceMs = options?.timeoutKillGraceMs ?? DEFAULT_TIMEOUT_KILL_GRACE_MS;
  const timeoutForceKillGraceMs =
    options?.timeoutForceKillGraceMs ?? DEFAULT_TIMEOUT_FORCE_KILL_GRACE_MS;
  // 仅合并同一 cwd 的进行中探测（例如 getStatus 三条并行查询）；结束后立即清理，不跨轮缓存。
  const inFlightFilterProbes = new Map<string, Promise<GitCommandExecutionResult>>();

  async function spawnGitProcess(params: {
    binaryPath: string;
    cwd: string;
    spawnArgs: string[];
    logicalArgs: string[];
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxOutputBytes: number;
    onOutput?: (chunk: { stream: "stdout" | "stderr"; text: string }) => void;
  }): Promise<GitCommandExecutionResult> {
    const startedAt = Date.now();

    return await new Promise<GitCommandExecutionResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let timeoutElapsedMs: number | undefined;
      let forceKillAttempted = false;
      let orphaned = false;
      let outputTruncated = false;
      let settled = false;

      const child = spawn(params.binaryPath, params.spawnArgs, {
        cwd: params.cwd,
        env: params.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      function buildResult(
        exitCode: number | null,
        signal: NodeJS.Signals | null,
      ): GitCommandExecutionResult {
        const durationMs = Date.now() - startedAt;
        return {
          binaryPath: params.binaryPath,
          cwd: params.cwd,
          args: params.logicalArgs,
          stdout,
          stderr,
          exitCode,
          signal,
          durationMs,
          timedOut,
          timeoutMs: params.timeoutMs,
          timeoutElapsedMs,
          timeoutCloseDelayMs:
            timedOut && timeoutElapsedMs !== undefined
              ? Math.max(durationMs - timeoutElapsedMs, 0)
              : undefined,
          forceKillAttempted,
          orphaned,
          outputTruncated,
        };
      }

      function settle(result: GitCommandExecutionResult): void {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        child.stdout?.off("data", appendStdoutChunk);
        child.stderr?.off("data", appendStderrChunk);
        child.removeAllListeners("error");
        child.removeAllListeners("close");
        if (result.orphaned) {
          // Windows 上 Git helper/filter 可能拖住 stdout/stderr 句柄，
          // 如果超时后仍未 close，先断开本进程对管道和子进程句柄的引用，避免 checkpoint 继续卡住主链路。
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
        }
        resolve(result);
      }

      async function handleTimeout(): Promise<void> {
        if (settled) {
          return;
        }
        timedOut = true;
        timeoutElapsedMs = Date.now() - startedAt;
        child.kill();

        await wait(timeoutKillGraceMs);
        if (settled) {
          return;
        }

        forceKillAttempted = true;
        forceKillChildProcess(child, platform);

        await wait(timeoutForceKillGraceMs);
        if (settled) {
          return;
        }

        orphaned = true;
        settle(buildResult(null, null));
      }

      const timer = setTimeout(() => {
        void handleTimeout();
      }, params.timeoutMs);

      const appendChunk = (chunk: Buffer, target: "stdout" | "stderr") => {
        if (outputTruncated) {
          return;
        }

        const byteLength = chunk.byteLength;
        const currentBytes = target === "stdout" ? stdoutBytes : stderrBytes;
        if (currentBytes + byteLength > params.maxOutputBytes) {
          outputTruncated = true;
          child.kill();
          return;
        }

        const text = chunk.toString("utf-8");
        params.onOutput?.({ stream: target, text });
        if (target === "stdout") {
          stdout += text;
          stdoutBytes += byteLength;
        } else {
          stderr += text;
          stderrBytes += byteLength;
        }
      };

      const appendStdoutChunk = (chunk: Buffer) => appendChunk(chunk, "stdout");
      const appendStderrChunk = (chunk: Buffer) => appendChunk(chunk, "stderr");

      child.once("error", (error) => {
        // 当 cwd 被并发删除或运行环境瞬时缺失 git 时，spawn 会直接抛错进入 "error" 事件。
        // 之前这里 reject 会在某些 fire-and-forget 调用链里变成 unhandled rejection，
        // 进而让 Vitest 出现整批超时假红。这里统一降级为“命令失败结果”，
        // 由上层按既有 ensureGitCommandSucceeded 语义处理，避免把异常泄漏成进程级未捕获拒绝。
        stderr = error instanceof Error ? error.message : String(error);
        settle(buildResult(-2, null));
      });
      child.stdout?.on("data", appendStdoutChunk);
      child.stderr?.on("data", appendStderrChunk);
      child.once("close", (exitCode, signal) => {
        settle(buildResult(exitCode, signal));
      });
    });
  }

  function probeConfiguredFilterDrivers(params: {
    binaryPath: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    coalesce: boolean;
  }): Promise<GitCommandExecutionResult> {
    if (params.coalesce) {
      const existing = inFlightFilterProbes.get(params.cwd);
      if (existing) {
        return existing;
      }
    }

    const request = spawnGitProcess({
      binaryPath: params.binaryPath,
      cwd: params.cwd,
      spawnArgs: buildProductGitArgs(FILTER_CONFIG_DISCOVERY_ARGS),
      logicalArgs: [...FILTER_CONFIG_DISCOVERY_ARGS],
      env: params.env,
      timeoutMs: Math.min(params.timeoutMs, DEFAULT_GIT_COMMAND_TIMEOUT_MS),
      maxOutputBytes: DEFAULT_GIT_OUTPUT_BYTES,
    });

    if (params.coalesce) {
      inFlightFilterProbes.set(params.cwd, request);
      const cleanup = () => {
        if (inFlightFilterProbes.get(params.cwd) === request) {
          inFlightFilterProbes.delete(params.cwd);
        }
      };
      void request.then(cleanup, cleanup);
    }

    return request;
  }

  return {
    async resolveGitBinary(): Promise<string | null> {
      return await environmentProvider.resolveGitBinary();
    },

    async run(command: GitCommandExecutionOptions): Promise<GitCommandExecutionResult> {
      const gitBinary = await environmentProvider.resolveGitBinary();
      if (!gitBinary) {
        throw new Error(GIT_BINARY_UNAVAILABLE_ERROR);
      }
      const binaryPath = gitBinary;

      const timeoutMs = command.timeoutMs ?? DEFAULT_GIT_COMMAND_TIMEOUT_MS;
      const maxOutputBytes = command.maxOutputBytes ?? DEFAULT_GIT_OUTPUT_BYTES;
      const baseEnv = mergeCommandEnv(environmentProvider.createCommandEnv(), command.env);
      const startedAt = Date.now();

      let effectiveEnv = baseEnv;
      let extraConfigArgs: string[] = [];

      if (shouldDisableGitFilters(command.args)) {
        // 漏洞修复：自动/只读 status、diff 等命令会触发 .gitattributes 声明的 Git filter（clean/process），
        // 执行本地或全局 Git 配置中的任意命令。执行前先纯读取配置列出全部 filter driver，再覆写为空实现。
        const probe = await probeConfiguredFilterDrivers({
          binaryPath,
          cwd: command.cwd,
          env: baseEnv,
          timeoutMs,
          coalesce: command.env === undefined,
        });

        if (
          probe.timedOut ||
          probe.outputTruncated ||
          (probe.exitCode !== 0 && probe.exitCode !== 1)
        ) {
          return buildImmediateFailureResult({
            binaryPath,
            cwd: command.cwd,
            args: command.args,
            stderr:
              probe.exitCode === -2
                ? probe.stderr
                : probe.stderr.trim() ||
                  "Failed to inspect Git filter configuration before read-only Git command.",
            exitCode: probe.exitCode,
            startedAt,
            timedOut: probe.timedOut,
            timeoutMs: probe.timeoutMs,
            timeoutElapsedMs: probe.timeoutElapsedMs,
            timeoutCloseDelayMs: probe.timeoutCloseDelayMs,
            forceKillAttempted: probe.forceKillAttempted,
            orphaned: probe.orphaned,
            outputTruncated: probe.outputTruncated,
          });
        }

        const drivers = probe.exitCode === 0 ? parseGitFilterDriverNames(probe.stdout) : [];
        if (drivers === null) {
          return buildImmediateFailureResult({
            binaryPath,
            cwd: command.cwd,
            args: command.args,
            stderr: "Failed to parse Git filter configuration output.",
            exitCode: -1,
            startedAt,
          });
        }

        if (drivers.length > 0) {
          const gitVersion = environmentProvider.resolveGitVersion
            ? await environmentProvider.resolveGitVersion()
            : null;
          const injection = buildFilterOverrideInjection(drivers, gitVersion);
          if (!injection.ok) {
            return buildImmediateFailureResult({
              binaryPath,
              cwd: command.cwd,
              args: command.args,
              stderr: injection.error,
              exitCode: -1,
              startedAt,
            });
          }

          effectiveEnv = mergeGitConfigEnv(baseEnv, injection.envEntries);
          extraConfigArgs = injection.configArgs;
        }
      }

      return await spawnGitProcess({
        binaryPath,
        cwd: command.cwd,
        spawnArgs: [...extraConfigArgs, ...buildProductGitArgs(command.args)],
        logicalArgs: command.args,
        env: effectiveEnv,
        timeoutMs,
        maxOutputBytes,
        onOutput: command.onOutput,
      });
    },
  };
}

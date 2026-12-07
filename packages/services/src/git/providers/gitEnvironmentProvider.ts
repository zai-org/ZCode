import { spawn } from "node:child_process";
import {
  DEFAULT_GIT_DISCOVERY_TIMEOUT_MS,
  getGitBinaryCandidates,
  getGitCommandEnv,
} from "../config.js";

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
}

export interface GitEnvironmentProvider {
  resolveGitBinary(): Promise<string | null>;
  resolveGitVersion?(): Promise<GitVersion | null>;
  createCommandEnv(): NodeJS.ProcessEnv;
}

const MAX_GIT_VERSION_OUTPUT_BYTES = 4_096;

export function parseGitVersion(output: string): GitVersion | null {
  const match = output.match(/git version (\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!match) {
    return null;
  }

  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }

  return { major, minor, patch };
}

export function supportsGitConfigCount(version: GitVersion | null | undefined): boolean {
  if (!version) {
    return false;
  }

  return version.major > 2 || (version.major === 2 && version.minor >= 31);
}

async function probeGitCandidate(
  candidate: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; version: GitVersion | null }> {
  return await new Promise<{ ok: boolean; version: GitVersion | null }>((resolve) => {
    let stdout = "";
    let stdoutBytes = 0;
    let settled = false;

    const child = spawn(candidate, ["--version"], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });

    const settle = (result: { ok: boolean; version: GitVersion | null }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners("data");
      child.removeAllListeners("error");
      child.removeAllListeners("close");
      resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill();
      settle({ ok: false, version: null });
    }, DEFAULT_GIT_DISCOVERY_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_GIT_VERSION_OUTPUT_BYTES) {
        return;
      }
      const remaining = MAX_GIT_VERSION_OUTPUT_BYTES - stdoutBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stdout += slice.toString("utf-8");
      stdoutBytes += slice.byteLength;
    });

    child.once("error", () => {
      settle({ ok: false, version: null });
    });
    child.once("close", (code) => {
      settle({
        ok: code === 0,
        version: code === 0 ? parseGitVersion(stdout) : null,
      });
    });
  });
}

export function createGitEnvironmentProvider(): GitEnvironmentProvider {
  let cachedGitResolutionPromise: Promise<{
    binary: string | null;
    version: GitVersion | null;
  }> | null = null;

  function resolveGitInstallation(): Promise<{
    binary: string | null;
    version: GitVersion | null;
  }> {
    if (cachedGitResolutionPromise) {
      return cachedGitResolutionPromise;
    }

    const env = getGitCommandEnv();
    // Git binary 与版本号在一次会话里不会频繁变化，
    // 复用同一轮 `git --version` 探测结果，避免每个 Git RPC 重复启动探测进程。
    cachedGitResolutionPromise = (async () => {
      for (const candidate of getGitBinaryCandidates()) {
        const probe = await probeGitCandidate(candidate, env);
        if (probe.ok) {
          return { binary: candidate, version: probe.version };
        }
      }
      return { binary: null, version: null };
    })().then(
      (result) => {
        // Share an in-flight probe, but don't pin a missing installation across retries.
        if (!result.binary) cachedGitResolutionPromise = null;
        return result;
      },
      (error: unknown) => {
        cachedGitResolutionPromise = null;
        throw error;
      },
    );

    return cachedGitResolutionPromise;
  }

  return {
    async resolveGitBinary(): Promise<string | null> {
      return (await resolveGitInstallation()).binary;
    },

    async resolveGitVersion(): Promise<GitVersion | null> {
      return (await resolveGitInstallation()).version;
    },

    createCommandEnv(): NodeJS.ProcessEnv {
      return getGitCommandEnv();
    },
  };
}

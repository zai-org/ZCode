import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// cdn-preload.sh 是纯 bash 脚本，Windows 上没有原生 bash 环境（或行为不一致），跳过整个测试套件。
const isWindows = process.platform === "win32";

const tempDirs: string[] = [];
const TEST_FILE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_FILE_DIR, "../../..");

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string) {
  writeFileSync(filePath, content, { encoding: "utf-8", mode: 0o755 });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface PreloadRun {
  /** 提交与监控两个阶段的合并输出 */
  output: string;
  submitOutput: string;
  aliyunCalls: string[];
  tasks: string;
  result: Record<string, unknown>;
}

// 提交与监控是两个阶段：提交阶段写出任务清单，monitor 阶段读取清单并轮询。这里串行执行并返回各阶段产物。
function runPreload(workspaceDir: string, env: NodeJS.ProcessEnv): PreloadRun {
  const options = {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ...env,
      CDN_PRELOAD_TASKS_FILE: join(workspaceDir, "cdn-preload-tasks.txt"),
      CDN_PRELOAD_RESULT_FILE: join(workspaceDir, "cdn-preload-result.json"),
    },
    timeout: 25_000,
    stdio: "pipe" as const,
    encoding: "utf-8" as const,
  };
  const submitOutput = execFileSync("bash", ["scripts/cdn-preload.sh"], options);
  const monitorOutput = execFileSync("bash", ["scripts/cdn-preload.sh", "monitor"], options);
  const aliyunLog = join(workspaceDir, "aliyun.log");
  return {
    output: submitOutput + monitorOutput,
    submitOutput,
    aliyunCalls: readFileSync(aliyunLog, "utf-8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0),
    tasks: readFileSync(join(workspaceDir, "cdn-preload-tasks.txt"), "utf-8"),
    result: JSON.parse(readFileSync(join(workspaceDir, "cdn-preload-result.json"), "utf-8")),
  };
}

// 脚本通过 jq 解析阿里云 CLI 的 JSON 输出；测试用 Node 替身实现同样的过滤表达式。
function writeJqMock(binDir: string) {
  writeExecutable(
    join(binDir, "jq"),
    `#!/usr/bin/env node
const fs = require("fs");
const input = fs.readFileSync(0, "utf8");
const payload = JSON.parse(input || "{}");
const filter = process.argv.at(-1) || "";
if (filter.includes("PushTaskId")) process.stdout.write(payload.PushTaskId || "");
else if (filter.includes("Tasks[]?.Status")) {
  const statuses = [...new Set((payload.Tasks ?? []).map((task) => task.Status))];
  process.stdout.write(statuses.length > 0 ? statuses.join(",") : "Unknown");
} else if (filter.includes("Tasks[0].Process")) process.stdout.write(payload.Tasks?.[0]?.Process || "0%");
else process.stdout.write("\\n");
`,
  );
}

describe.skipIf(isWindows)("cdn-preload.sh", () => {
  it("默认预热 upload 阶段写出的所有有效文件大小记录", () => {
    const workspaceDir = makeTempDir("cdn-preload-workspace-");
    const binDir = join(workspaceDir, "bin");
    const aliyunLogPath = join(workspaceDir, "aliyun.log");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");

    mkdirSync(binDir, { recursive: true });

    writeFileSync(
      cdnUrlsIn,
      [
        "https://cdn-zcode.z.ai/zcode/electron/releases/1.3.0/ZCode-1.3.0-mac-arm64.dmg\t3145728",
        "https://cdn-zcode.z.ai/zcode/electron/releases/update/mac/arm64/latest-mac.yml\t128",
        "https://cdn-zcode.z.ai/zcode/electron/releases/1.3.0/ZCode-1.3.0-mac-arm64.zip",
        "",
      ].join("\n"),
      "utf-8",
    );

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${aliyunLogPath}"

if [[ "$2" == "PushObjectCache" ]]; then
  printf '%s\n' '{"PushTaskId":"task-123"}'
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output } = runPreload(workspaceDir, {
      CDN_DOMAIN: "",
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      POLL_INTERVAL: "0",
    });

    expect(output).toContain("no minimum file size threshold is applied");
    expect(output).toContain("Filtered URLs: 2, Skipped URLs: 1");
    expect(output).toContain(
      "skip preload (missing/invalid recorded size): https://cdn-zcode.z.ai/zcode/electron/releases/1.3.0/ZCode-1.3.0-mac-arm64.zip",
    );

    const aliyunCalls = readFileSync(aliyunLogPath, "utf-8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);

    // 同一 profile 的 URL 合并成一批：一次提交一个任务，一次查询覆盖整批。
    expect(aliyunCalls).toHaveLength(2);
    const pushCalls = aliyunCalls.filter((line) => line.includes("PushObjectCache"));
    const describeCalls = aliyunCalls.filter((line) => line.includes("DescribeRefreshTaskById"));
    expect(pushCalls).toHaveLength(1);
    expect(pushCalls[0]).toContain("latest-mac.yml");
    expect(pushCalls[0]).toContain("ZCode-1.3.0-mac-arm64.dmg");
    expect(pushCalls.every((line) => !line.includes("--Area"))).toBe(true);
    expect(output).not.toContain("--Area");
    expect(describeCalls).toHaveLength(1);
    expect(describeCalls[0]).toContain("task-123");
  }, 30_000);

  it("多 CDN 账号预热时应按 URL 域名选择 aliyun profile 并用同一 profile 轮询", () => {
    const workspaceDir = makeTempDir("cdn-preload-profile-");
    const binDir = join(workspaceDir, "bin");
    const aliyunLogPath = join(workspaceDir, "aliyun.log");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");

    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      cdnUrlsIn,
      [
        "https://cdn-zcode.z.ai/zcode/electron/releases/1.3.0/ZCode-1.3.0-linux-arm64.AppImage\t3145728",
        "https://cdn.zcode-ai.com/zcode/electron/releases/1.3.0/ZCode-1.3.0-linux-arm64.AppImage\t3145728",
      ].join("\n"),
      "utf-8",
    );

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${aliyunLogPath}"

profile=""
for ((i = 1; i <= $#; i++)); do
  if [[ "\${!i}" == "--profile" ]]; then
    next_index=$((i + 1))
    profile="\${!next_index}"
    break
  fi
done

if [[ "$2" == "PushObjectCache" ]]; then
  if [[ "$profile" == "z-ai-account" ]]; then
    printf '%s\\n' '{"PushTaskId":"task-z-ai"}'
  elif [[ "$profile" == "zcode-ai-account" ]]; then
    printf '%s\\n' '{"PushTaskId":"task-zcode-ai"}'
  else
    echo "unexpected profile: $profile" >&2
    exit 1
  fi
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  printf '%s\\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      CDN_DOMAIN: "cdn-zcode.z.ai,cdn.zcode-ai.com",
      CDN_PRELOAD_PROFILE: "z-ai-account,zcode-ai-account",
      POLL_INTERVAL: "0",
    });

    expect(output).toContain("SUCCESS: All CDN tasks are Complete.");

    const aliyunCalls = readFileSync(aliyunLogPath, "utf-8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);

    const pushCalls = aliyunCalls.filter((line) => line.includes("PushObjectCache"));
    const describeCalls = aliyunCalls.filter((line) => line.includes("DescribeRefreshTaskById"));
    expect(pushCalls).toHaveLength(2);
    expect(describeCalls).toHaveLength(2);
    expect(
      pushCalls.some(
        (line) => line.includes("cdn-zcode.z.ai") && line.includes("--profile z-ai-account"),
      ),
    ).toBe(true);
    expect(
      pushCalls.some(
        (line) => line.includes("cdn.zcode-ai.com") && line.includes("--profile zcode-ai-account"),
      ),
    ).toBe(true);
    expect(pushCalls.every((line) => !line.includes("--region"))).toBe(true);
    expect(pushCalls.every((line) => !line.includes("--Area"))).toBe(true);
    expect(
      describeCalls.some(
        (line) => line.includes("task-z-ai") && line.includes("--profile z-ai-account"),
      ),
    ).toBe(true);
    expect(
      describeCalls.some(
        (line) => line.includes("task-zcode-ai") && line.includes("--profile zcode-ai-account"),
      ),
    ).toBe(true);
    expect(describeCalls.every((line) => !line.includes("--region"))).toBe(true);
  }, 30_000);

  it("显式配置 PRELOAD_MIN_BYTES 时仍可按文件大小筛选预热对象", () => {
    const workspaceDir = makeTempDir("cdn-preload-threshold-");
    const binDir = join(workspaceDir, "bin");
    const aliyunLogPath = join(workspaceDir, "aliyun.log");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");

    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      cdnUrlsIn,
      [
        "https://cdn.codegeex.cn/zcode/electron/releases/1.3.0/ZCode-1.3.0-mac-arm64.dmg\t3145728",
        "https://cdn.codegeex.cn/zcode/electron/releases/update/mac/arm64/latest-mac.yml\t128",
      ].join("\n"),
      "utf-8",
    );

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${aliyunLogPath}"

if [[ "$2" == "PushObjectCache" ]]; then
  printf '%s\n' '{"PushTaskId":"task-threshold"}'
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      POLL_INTERVAL: "0",
      PRELOAD_MIN_BYTES: "2097152",
    });

    expect(output).toContain("Filtered URLs: 1, Skipped URLs: 1");
    expect(output).toContain("skip preload (128 bytes < 2097152)");

    const aliyunCalls = readFileSync(aliyunLogPath, "utf-8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);

    expect(aliyunCalls).toHaveLength(2);
    expect(aliyunCalls[0]).toContain("PushObjectCache");
    expect(aliyunCalls[0]).toContain("ZCode-1.3.0-mac-arm64.dmg");
    expect(aliyunCalls[1]).toContain("DescribeRefreshTaskById");
  }, 30_000);

  it("提交 CDN 预热遇到 EOF 后会重试并继续轮询", () => {
    const workspaceDir = makeTempDir("cdn-preload-retry-");
    const binDir = join(workspaceDir, "bin");
    const aliyunLogPath = join(workspaceDir, "aliyun.log");
    const attemptPath = join(workspaceDir, "push-attempts.txt");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");

    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      cdnUrlsIn,
      "https://cdn.codegeex.cn/zcode/electron/releases/1.6.0/ZCode-1.6.0-mac-arm64.dmg\t3145728\n",
      "utf-8",
    );

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${aliyunLogPath}"

if [[ "$2" == "PushObjectCache" ]]; then
  attempts="0"
  [[ -f "${attemptPath}" ]] && attempts="$(cat "${attemptPath}")"
  attempts="$((attempts + 1))"
  printf '%s' "$attempts" > "${attemptPath}"
  if [[ "$attempts" == "1" ]]; then
    echo 'ERROR: Post "https://cdn.example.invalid/": EOF' >&2
    exit 1
  fi
  printf '%s\n' '{"PushTaskId":"task-retry"}'
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      POLL_INTERVAL: "0",
      CDN_PRELOAD_RETRY_SLEEP: "0",
    });

    expect(output).toContain("SUCCESS: All CDN tasks are Complete.");

    const aliyunCalls = readFileSync(aliyunLogPath, "utf-8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);

    expect(aliyunCalls.filter((line) => line.includes("PushObjectCache"))).toHaveLength(2);
    expect(aliyunCalls.filter((line) => line.includes("DescribeRefreshTaskById"))).toHaveLength(1);
  }, 30_000);

  it("提交 CDN 预热遇到 SignatureNonceUsed 时按已触达服务端处理", () => {
    const workspaceDir = makeTempDir("cdn-preload-nonce-used-");
    const binDir = join(workspaceDir, "bin");
    const aliyunLogPath = join(workspaceDir, "aliyun.log");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");

    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      cdnUrlsIn,
      "https://cdn.codegeex.cn/zcode/electron/releases/1.6.0/ZCode-1.6.0-mac-arm64.dmg\t3145728\n",
      "utf-8",
    );

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${aliyunLogPath}"

if [[ "$2" == "PushObjectCache" ]]; then
  cat >&2 <<'JSON'
{"RequestId":"43BEE5F4-664A-3F6C-AD1C-846C2730779B","Message":"Specified signature nonce was used already.","Code":"SignatureNonceUsed"}
JSON
  exit 1
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      POLL_INTERVAL: "0",
      CDN_PRELOAD_RETRY_SLEEP: "0",
    });

    expect(output).toContain(
      "No task IDs returned; 1 CDN preload request(s) may already be submitted.",
    );

    const aliyunCalls = readFileSync(aliyunLogPath, "utf-8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);

    expect(aliyunCalls.filter((line) => line.includes("PushObjectCache"))).toHaveLength(1);
    expect(aliyunCalls.some((line) => line.includes("DescribeRefreshTaskById"))).toBe(false);
  }, 30_000);

  it("提交 CDN 预热重试耗尽后不阻塞后续流程", () => {
    const workspaceDir = makeTempDir("cdn-preload-soft-fail-");
    const binDir = join(workspaceDir, "bin");
    const aliyunLogPath = join(workspaceDir, "aliyun.log");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");

    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      cdnUrlsIn,
      "https://cdn.codegeex.cn/zcode/electron/releases/1.6.0/ZCode-1.6.0-mac-arm64.dmg\t3145728\n",
      "utf-8",
    );

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${aliyunLogPath}"

if [[ "$2" == "PushObjectCache" ]]; then
  echo 'ERROR: Post "https://cdn.example.invalid/": EOF' >&2
  exit 1
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      CDN_PRELOAD_MAX_ATTEMPTS: "2",
      CDN_PRELOAD_RETRY_SLEEP: "0",
    });

    expect(output).toContain(
      "No tasks submitted. CDN preload is best-effort; continue release flow.",
    );

    const aliyunCalls = readFileSync(aliyunLogPath, "utf-8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);

    expect(aliyunCalls.filter((line) => line.includes("PushObjectCache"))).toHaveLength(2);
    expect(aliyunCalls.some((line) => line.includes("DescribeRefreshTaskById"))).toBe(false);
  }, 30_000);
  it("提交阶段只写任务清单不轮询；提交失败和状态未知都进入清单", () => {
    const workspaceDir = makeTempDir("cdn-preload-manifest-");
    const binDir = join(workspaceDir, "bin");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");
    const urls = {
      failed: "https://cdn.codegeex.cn/zcode/electron/releases/1.6.0/ZCode-1.6.0-darwin-arm64.dmg",
      unknown: "https://cdn.codegeex.cn/zcode/electron/releases/1.6.0/ZCode-1.6.0-darwin-arm64.zip",
      task: "https://cdn.codegeex.cn/zcode/electron/releases/update/mac/arm64/latest-mac.yml",
    };

    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      cdnUrlsIn,
      Object.values(urls)
        .map((url) => `${url}\t3145728`)
        .join("\n"),
      "utf-8",
    );

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${workspaceDir}/aliyun.log"

if [[ "$2" == "PushObjectCache" ]]; then
  if [[ "$*" == *".dmg"* ]]; then
    echo 'ERROR: Post "https://cdn.example.invalid/": EOF' >&2
    exit 1
  fi
  if [[ "$*" == *".zip"* ]]; then
    echo '{"Code":"SignatureNonceUsed"}' >&2
    exit 1
  fi
  printf '%s\n' '{"PushTaskId":"task-ok"}'
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { submitOutput, aliyunCalls, tasks, result } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      CDN_PRELOAD_MAX_ATTEMPTS: "1",
      CDN_PRELOAD_RETRY_SLEEP: "0",
      POLL_INTERVAL: "0",
    });

    // 提交阶段的唯一职责是拿到任务清单，查询状态属于 monitor 阶段。
    expect(submitOutput).not.toContain("DescribeRefreshTaskById");
    expect(tasks).toBe(
      [
        `submit-failed\t0\t-\t${urls.failed}`,
        `maybe-submitted\t0\t-\t${urls.unknown}`,
        `task\t0\ttask-ok\t${urls.task}`,
      ].join("\n") + "\n",
    );
    expect(aliyunCalls.filter((line) => line.includes("DescribeRefreshTaskById"))).toHaveLength(1);
    expect(result).toEqual({
      operation: "preload",
      total: 3,
      complete: 1,
      failed: 0,
      unfinished: 0,
      failedSubmits: 1,
      maybeSubmitted: 1,
      failedQueries: 0,
      problemUrls: [urls.failed, urls.unknown],
    });
  }, 30_000);

  it("监控阶段按间隔持续轮询直到任务完成", () => {
    const workspaceDir = makeTempDir("cdn-preload-monitor-");
    const binDir = join(workspaceDir, "bin");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");
    const url =
      "https://cdn.codegeex.cn/zcode/electron/releases/1.6.0/ZCode-1.6.0-darwin-arm64.dmg";

    mkdirSync(binDir, { recursive: true });
    writeFileSync(cdnUrlsIn, `${url}\t3145728\n`, "utf-8");

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${workspaceDir}/aliyun.log"

if [[ "$2" == "PushObjectCache" ]]; then
  printf '%s\n' '{"PushTaskId":"task-slow"}'
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  queries="$(( $(wc -l < "${workspaceDir}/aliyun.log") - 1 ))"
  if (( queries <= 1 )); then
    printf '%s\n' '{"Tasks":[{"Status":"Running","Process":"40%"}]}'
  else
    printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  fi
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output, aliyunCalls, result } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      POLL_INTERVAL: "0",
    });

    expect(aliyunCalls.filter((line) => line.includes("DescribeRefreshTaskById"))).toHaveLength(2);
    expect(output).toContain("Result: Task task-slow is Running (40%).");
    expect(output).toContain("SUCCESS: All CDN tasks are Complete.");
    expect(result).toMatchObject({ total: 1, complete: 1, unfinished: 0, problemUrls: [] });
  }, 30_000);

  it("监控到任务失败或查询失败时记为异常并带出对应 URL", () => {
    const workspaceDir = makeTempDir("cdn-preload-monitor-failed-");
    const binDir = join(workspaceDir, "bin");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");
    const urls = {
      failed: "https://cdn-zcode.z.ai/zcode/electron/releases/1.6.0/ZCode-1.6.0-darwin-arm64.dmg",
      untracked: "https://cdn.zcode-ai.com/zcode/electron/releases/1.6.0/ZCode-1.6.0-win-arm64.exe",
    };

    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      cdnUrlsIn,
      Object.values(urls)
        .map((url) => `${url}\t3145728`)
        .join("\n"),
      "utf-8",
    );

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${workspaceDir}/aliyun.log"

profile=""
for ((i = 1; i <= $#; i++)); do
  if [[ "\${!i}" == "--profile" ]]; then
    next_index=$((i + 1))
    profile="\${!next_index}"
    break
  fi
done

if [[ "$2" == "PushObjectCache" ]]; then
  if [[ "$profile" == "z-ai-account" ]]; then
    printf '%s\n' '{"PushTaskId":"task-failed"}'
  elif [[ "$profile" == "zcode-ai-account" ]]; then
    printf '%s\n' '{"PushTaskId":"task-untracked"}'
  else
    echo "unexpected profile: $profile" >&2
    exit 1
  fi
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  if [[ "$*" == *"task-failed"* ]]; then
    printf '%s\n' '{"Tasks":[{"Status":"Failed","Process":"0%"}]}'
    exit 0
  fi
  echo 'ERROR: service unavailable' >&2
  exit 1
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output, result } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      CDN_DOMAIN: "cdn-zcode.z.ai,cdn.zcode-ai.com",
      CDN_PRELOAD_PROFILE: "z-ai-account,zcode-ai-account",
      CDN_PRELOAD_MAX_ATTEMPTS: "2",
      CDN_PRELOAD_RETRY_SLEEP: "0",
      POLL_INTERVAL: "0",
    });

    expect(output).toContain(
      "finished best-effort: failed_submits=0, failed_queries=1, failed_tasks=1, unfinished_tasks=0",
    );
    expect(result).toMatchObject({
      total: 2,
      complete: 0,
      failed: 1,
      unfinished: 0,
      failedQueries: 1,
      problemUrls: [urls.failed, urls.untracked],
    });
  }, 30_000);

  it("不同账号返回相同任务 ID 时按账号分别轮询，不合并 URL", () => {
    const workspaceDir = makeTempDir("cdn-preload-same-task-id-");
    const binDir = join(workspaceDir, "bin");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");
    const urls = {
      complete: "https://cdn-zcode.z.ai/zcode/electron/releases/1.6.0/ZCode-1.6.0-darwin-arm64.dmg",
      failed: "https://cdn.zcode-ai.com/zcode/electron/releases/1.6.0/ZCode-1.6.0-win-arm64.exe",
    };

    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      cdnUrlsIn,
      Object.values(urls)
        .map((url) => `${url}\t3145728`)
        .join("\n"),
      "utf-8",
    );

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${workspaceDir}/aliyun.log"

profile=""
for ((i = 1; i <= $#; i++)); do
  if [[ "\${!i}" == "--profile" ]]; then
    next_index=$((i + 1))
    profile="\${!next_index}"
    break
  fi
done

if [[ "$2" == "PushObjectCache" ]]; then
  printf '%s\n' '{"PushTaskId":"same-task"}'
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  if [[ "$profile" == "account-a" ]]; then
    printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  else
    printf '%s\n' '{"Tasks":[{"Status":"Failed","Process":"0%"}]}'
  fi
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { aliyunCalls, result } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      CDN_DOMAIN: "cdn-zcode.z.ai,cdn.zcode-ai.com",
      CDN_PRELOAD_PROFILE: "account-a,account-b",
      POLL_INTERVAL: "0",
    });

    const queries = aliyunCalls.filter((line) => line.includes("DescribeRefreshTaskById"));
    expect(queries).toHaveLength(2);
    expect(queries.some((line) => line.includes("--profile account-a"))).toBe(true);
    expect(queries.some((line) => line.includes("--profile account-b"))).toBe(true);
    expect(result).toMatchObject({
      total: 2,
      complete: 1,
      failed: 1,
      unfinished: 0,
      problemUrls: [urls.failed],
    });
  }, 30_000);

  it("同一批任务的多行状态聚合判断；部分行 Failed 时整批 URL 记为失败", () => {
    const workspaceDir = makeTempDir("cdn-preload-batch-");
    const binDir = join(workspaceDir, "bin");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");
    const urls = [
      "https://cdn.codegeex.cn/zcode/electron/releases/1.6.0/ZCode-1.6.0-darwin-arm64.dmg",
      "https://cdn.codegeex.cn/zcode/electron/releases/update/mac/arm64/latest-mac.yml",
    ];

    mkdirSync(binDir, { recursive: true });
    writeFileSync(cdnUrlsIn, urls.map((url) => `${url}\t3145728`).join("\n"), "utf-8");

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${workspaceDir}/aliyun.log"

if [[ "$2" == "PushObjectCache" ]]; then
  printf '%s\n' '{"PushTaskId":"task-batch"}'
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"},{"Status":"Failed","Process":"0%"}]}'
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output, aliyunCalls, tasks, result } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      POLL_INTERVAL: "0",
    });

    expect(aliyunCalls.filter((line) => line.includes("PushObjectCache"))).toHaveLength(1);
    expect(aliyunCalls.filter((line) => line.includes("DescribeRefreshTaskById"))).toHaveLength(1);
    // 聚合后只要存在 Failed 行，整批按失败处理（FAILED 告警走 stderr，用汇总行断言）。
    expect(output).toContain(
      "finished best-effort: failed_submits=0, failed_queries=0, failed_tasks=1, unfinished_tasks=0",
    );
    expect(tasks).toBe(urls.map((url) => `task\t0\ttask-batch\t${url}`).join("\n") + "\n");
    expect(result).toEqual({
      operation: "preload",
      total: 2,
      complete: 0,
      // 任务聚合判定失败时，failed 按该任务的 URL 数计。
      failed: 2,
      unfinished: 0,
      failedSubmits: 0,
      maybeSubmitted: 0,
      failedQueries: 0,
      problemUrls: urls,
    });
  }, 30_000);

  it("整批提交重试耗尽后降级为逐条提交，单条失败不再阻塞", () => {
    const workspaceDir = makeTempDir("cdn-preload-batch-fallback-");
    const binDir = join(workspaceDir, "bin");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");
    const urls = {
      ok: "https://cdn.codegeex.cn/zcode/electron/releases/1.6.0/ZCode-1.6.0-darwin-arm64.dmg",
      failed: "https://cdn.codegeex.cn/zcode/electron/releases/update/mac/arm64/latest-mac.yml",
    };

    mkdirSync(binDir, { recursive: true });
    writeFileSync(cdnUrlsIn, `${urls.ok}\t3145728\n${urls.failed}\t3145728\n`, "utf-8");

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> "${workspaceDir}/aliyun.log"

if [[ "$2" == "PushObjectCache" ]]; then
  if [[ "$*" == *"${urls.ok}"* ]] && [[ "$*" == *"${urls.failed}"* ]]; then
    echo 'ERROR: batch submit rejected' >&2
    exit 1
  fi
  if [[ "$*" == *"${urls.ok}"* ]]; then
    printf '%s\n' '{"PushTaskId":"task-single"}'
    exit 0
  fi
  echo 'ERROR: single submit rejected' >&2
  exit 1
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { aliyunCalls, tasks, result } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      CDN_PRELOAD_MAX_ATTEMPTS: "1",
      CDN_PRELOAD_RETRY_SLEEP: "0",
      POLL_INTERVAL: "0",
    });

    // 整批 1 次 + 降级逐条 2 次；成功的单条再轮询 1 次。
    expect(aliyunCalls.filter((line) => line.includes("PushObjectCache"))).toHaveLength(3);
    expect(aliyunCalls.filter((line) => line.includes("DescribeRefreshTaskById"))).toHaveLength(1);
    expect(tasks).toBe(
      [`task\t0\ttask-single\t${urls.ok}`, `submit-failed\t0\t-\t${urls.failed}`].join("\n") + "\n",
    );
    expect(result).toEqual({
      operation: "preload",
      total: 2,
      complete: 1,
      failed: 0,
      unfinished: 0,
      failedSubmits: 1,
      maybeSubmitted: 0,
      failedQueries: 0,
      problemUrls: [urls.failed],
    });
  }, 30_000);

  it("批量任务全部完成时计数按 URL 统计", () => {
    const workspaceDir = makeTempDir("cdn-preload-batch-complete-");
    const binDir = join(workspaceDir, "bin");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");
    const urls = [
      "https://cdn-zcode.z.ai/zcode/electron/releases/1.6.0/ZCode-1.6.0-darwin-arm64.dmg",
      "https://cdn-zcode.z.ai/zcode/electron/releases/update/mac/arm64/latest-mac.yml",
    ];

    mkdirSync(binDir, { recursive: true });
    writeFileSync(cdnUrlsIn, urls.map((url) => `${url}\t3145728`).join("\n"), "utf-8");

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
echo "$2" >> "${workspaceDir}/aliyun.log"

if [[ "$2" == "PushObjectCache" ]]; then
  printf '%s\n' '{"PushTaskId":"task-batch"}'
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { result } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      POLL_INTERVAL: "0",
    });

    // CR-01：批量任务 1 个 ID 对应 2 个 URL，total/complete 必须是 URL 数而不是任务数。
    expect(result).toEqual({
      operation: "preload",
      total: 2,
      complete: 2,
      failed: 0,
      unfinished: 0,
      failedSubmits: 0,
      maybeSubmitted: 0,
      failedQueries: 0,
      problemUrls: [],
    });
  }, 30_000);

  it("监控运行中的批量任务按 URL 数计入未完成", () => {
    const workspaceDir = makeTempDir("cdn-preload-batch-running-");
    const binDir = join(workspaceDir, "bin");
    const cdnUrlsIn = join(workspaceDir, "cdn-urls.txt");
    const urls = [
      "https://cdn-zcode.z.ai/zcode/electron/releases/1.6.0/ZCode-1.6.0-darwin-arm64.dmg",
      "https://cdn-zcode.z.ai/zcode/electron/releases/update/mac/arm64/latest-mac.yml",
    ];

    mkdirSync(binDir, { recursive: true });
    writeFileSync(cdnUrlsIn, urls.map((url) => `${url}\t3145728`).join("\n"), "utf-8");

    writeExecutable(
      join(binDir, "aliyun"),
      `#!/bin/bash
set -euo pipefail
echo "$2" >> "${workspaceDir}/aliyun.log"

if [[ "$2" == "PushObjectCache" ]]; then
  printf '%s\n' '{"PushTaskId":"task-batch"}'
  exit 0
fi

if [[ "$2" == "DescribeRefreshTaskById" ]]; then
  if [[ -f "${workspaceDir}/running-snapshot.json" ]]; then
    printf '%s\n' '{"Tasks":[{"Status":"Complete","Process":"100%"}]}'
  else
    # 第一轮查询时复制当时的结果快照，供测试断言运行中口径。
    cp "$CDN_PRELOAD_RESULT_FILE" "${workspaceDir}/running-snapshot.json"
    printf '%s\n' '{"Tasks":[{"Status":"Running","Process":"40%"}]}'
  fi
  exit 0
fi

echo "unexpected CDN command: $*" >&2
exit 1
`,
    );

    writeJqMock(binDir);

    const { output, result } = runPreload(workspaceDir, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      CDN_URLS_IN: cdnUrlsIn,
      POLL_INTERVAL: "0",
    });

    expect(output).toContain("Result: Task task-batch is Running (40%).");
    const runningSnapshot = JSON.parse(
      readFileSync(join(workspaceDir, "running-snapshot.json"), "utf-8"),
    );
    expect(runningSnapshot).toMatchObject({ total: 2, complete: 0, unfinished: 2 });
    expect(result).toMatchObject({ total: 2, complete: 2, unfinished: 0 });
  }, 30_000);

  it("monitor 阶段缺少任务清单时直接失败", () => {
    const workspaceDir = makeTempDir("cdn-preload-monitor-missing-");
    const manifest = join(workspaceDir, "missing.txt");

    expect(() =>
      execFileSync("bash", ["scripts/cdn-preload.sh", "monitor"], {
        cwd: REPO_ROOT,
        env: { ...process.env, CDN_PRELOAD_TASKS_FILE: manifest },
        stdio: "pipe",
        encoding: "utf-8",
      }),
    ).toThrow(/No preload task manifest found at .*missing\.txt/);
  }, 30_000);
});

import { execFile } from "node:child_process";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { TID_WORKTREE_TOGGLE } from "@zcode/shared/test-ids";
import { DEFAULT_WORKSPACE, clearAppData, waitForWorkspaceApp } from "#e2e/helpers/desktop-app";
import { waitForSuccessfulToolCallByToolCallId } from "#e2e/helpers/conversation-session-tool";
import {
  getUpstreamRequestToolNames,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { startDraftFromProject } from "#e2e/helpers/project-sidebar";
import {
  approveV4Permission,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

/**
 * 守 docs/git/worktree.md §1.1：worktree 只是会话 cwd，workspace key 属于原项目。
 *
 * Bug 根因（工单 ZCT-2125643883361116160）：CLI 的 browser broker 把 workspaceKey 算成
 * `workspaceIdentity ?? workspacePath`，worktree 任务下得到 worktree 目录；Host 的 routeClientMessage
 * 对顶层 workspaceKey/workspacePath 参数（interaction/browserList、browserExecute）也只认 path，
 * 与 clientSessions 登记的项目 key 不一致，返回 -32602 "Request workspace is not owned by this CLI"，
 * Agent 接管内置浏览器每次都失败。普通任务 key 与 path 相同，不受影响。
 *
 * 判据：worktree 任务里 node_repl 的 Browser Use 调用（list + 新建 tab + 导航）成功完成，
 * fixture 页面服务端收到请求；失败时 waitForSuccessfulToolCallByToolCallId 会抛出该报错。
 */
const execGit = promisify(execFile);
const MARKER = "E2E_WORKTREE_BROWSER_USE";
const TOOL_NAME = "mcp__node_repl__js";
const OPEN_TOOL_CALL_ID = "toolu_e2e_worktree_browser_use_open";
const CASE_TIMEOUT_MS = 300_000;
const MAX_WARMUP_TURNS = 5;
const MANAGED_ROOT = join(dirname(DEFAULT_WORKSPACE), ".zcode", "worktrees");
const BASELINE_FILE = join(".zcode-e2e", "browser-use-worktree", "baseline.md");

let fixtureServer: Server | null = null;
let fixtureUrl = "";
let fixtureHits = 0;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execGit("git", args, { cwd });
  return stdout.trim();
}

async function prepareSourceRepository(): Promise<void> {
  await mkdir(dirname(join(DEFAULT_WORKSPACE, BASELINE_FILE)), { recursive: true });
  await git(DEFAULT_WORKSPACE, "init", "-q", "-b", "main");
  await git(DEFAULT_WORKSPACE, "config", "user.email", "zcode-e2e@example.invalid");
  await git(DEFAULT_WORKSPACE, "config", "user.name", "ZCode E2E");
  await writeFile(join(DEFAULT_WORKSPACE, BASELINE_FILE), "baseline\n", "utf8");
  await git(DEFAULT_WORKSPACE, "add", BASELINE_FILE);
  await git(DEFAULT_WORKSPACE, "commit", "-qm", "test: browser use worktree baseline");
}

/** 受管根目录下出现的 worktree 检出（`.git` 文件存在才算 `git worktree add` 完成）。 */
async function listCheckedOutWorktrees(): Promise<string[]> {
  const buckets = await readdir(MANAGED_ROOT, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of buckets) {
    if (!entry.isDirectory()) continue;
    const root = join(MANAGED_ROOT, entry.name, basename(DEFAULT_WORKSPACE));
    if ((await stat(join(root, ".git")).catch(() => null))?.isFile()) found.push(root);
  }
  return found;
}

describe("worktree 任务里 Agent 接管内置浏览器", () => {
  before(async () => {
    fixtureServer = createServer((_request, response) => {
      fixtureHits += 1;
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(
        "<!doctype html><html><head><title>Worktree browser</title></head><body>ok</body></html>",
      );
    });
    await new Promise<void>((resolve, reject) => {
      fixtureServer?.once("error", reject);
      fixtureServer?.listen(0, "127.0.0.1", () => resolve());
    });
    fixtureUrl = `http://127.0.0.1:${(fixtureServer.address() as AddressInfo).port}/worktree-browser`;
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30_000);
    await prepareSourceRepository();
    await prepareV4ConversationE2E();
  });

  after(async () => {
    await new Promise<void>((resolve) =>
      fixtureServer ? fixtureServer.close(() => resolve()) : resolve(),
    );
    fixtureServer = null;
    await browser.electron.restoreAllMocks();
    await rm(MANAGED_ROOT, { recursive: true, force: true });
    await clearAppData();
  });

  it("WBU-01: worktree 任务中 Agent 可 list、新建并导航内置浏览器 tab，不报 workspace 不属于本 CLI", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    // 先在同一项目的普通任务里预热：Node REPL 的 MCP 按 workspace 共享，预热后 worktree 任务的
    // 首轮请求就已暴露工具。不在 worktree 任务里预热，因为 worktree 任务首轮后会话立即进入只读态，
    // 无法再发第二轮（与本 bug 无关，且 worktree 本身的可用性由 git/worktrees 用例覆盖）。
    await startDraftFromProject(DEFAULT_WORKSPACE);
    await warmUpUntilBrowserUseToolExposed();

    await startDraftFromProject(DEFAULT_WORKSPACE);
    const toggle = $(`[data-testid="${TID_WORKTREE_TOGGLE}"]`);
    await toggle.waitForDisplayed({ timeout: 30_000, timeoutMsg: "worktree 复选框没有出现" });
    await browser.waitUntil(async () => (await toggle.getAttribute("disabled")) === null, {
      timeout: 30_000,
      timeoutMsg: "worktree 复选框一直禁用（CLI 未声明 worktreeCwd）",
    });
    await toggle.click();
    await browser.waitUntil(async () => (await toggle.getAttribute("data-state")) === "checked", {
      timeout: 10_000,
      timeoutMsg: "worktree 复选框没有勾选",
    });

    await sendV4Prompt(`${MARKER}_TURN: open one tab. E2E_BROWSER_FIXTURE_URL:${fixtureUrl}`);
    await waitForV4UserMessageContaining(`${MARKER}_TURN`);
    // 任务 cwd 是 worktree、workspace 仍是项目：这正是触发 bug 的前置条件。
    const worktrees = await waitForCheckedOutWorktrees();
    expect(worktrees.length).toBe(1);
    expect(await git(worktrees[0]!, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    await approveV4Permission();
    await waitForSuccessfulToolCallByToolCallId(OPEN_TOOL_CALL_ID, [`${MARKER}_OPEN_OK`], 90_000);
    await waitForV4AssistantMessageContaining(`${MARKER}_DONE`);
    await browser.waitUntil(() => fixtureHits > 0, {
      timeout: 30_000,
      timeoutMsg: "worktree 任务里 Agent 新建的 tab 没有加载 fixture 页面",
    });
  });
});

async function waitForCheckedOutWorktrees(): Promise<string[]> {
  let found: string[] = [];
  await browser.waitUntil(
    async () => {
      found = await listCheckedOutWorktrees();
      return found.length > 0;
    },
    { timeout: 60_000, interval: 250, timeoutMsg: "受管根目录下没有出现 worktree" },
  );
  return found;
}

/**
 * 首轮请求发出时 session 的 MCP 可能尚未连上，工具快照里没有 Browser Use。
 * 以可观测事实为准：直到某一轮预热请求已暴露 Node REPL 工具，下一轮才发真正的命令。
 */
async function warmUpUntilBrowserUseToolExposed(): Promise<void> {
  for (let turn = 1; turn <= MAX_WARMUP_TURNS; turn += 1) {
    const marker = `${MARKER}_WARMUP_${turn}`;
    await sendV4Prompt(`${marker}: reply with the warmup marker.`);
    const query = {
      lastUserMessageIncludes: [marker],
      excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
    };
    await waitForUpstreamRequest(query, `预热轮 ${turn} 没有发出请求`, 60_000);
    // 首轮发送后 Host 才创建 worktree，创建视图结束前 composer 不可输入；
    // 必须等预热回复落到时间线，下一轮才能发送。
    await waitForV4AssistantMessageContaining(`${MARKER}_WARMUP_DONE`, 90_000);
    await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.taskId) && snapshot.state === "idle",
      `预热轮 ${turn} 没有结束`,
      90_000,
    );
    if ((await getUpstreamRequestToolNames(query)).includes(TOOL_NAME)) return;
  }
  throw new Error(`${MAX_WARMUP_TURNS} 轮预热后请求仍没有暴露 ${TOOL_NAME}`);
}

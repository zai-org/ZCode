// 受管 worktree 远程项目（docs/git/worktree.md §3.13，§12 WT-47 / WT-48 / WT-49）manual-review E2E。
// 远端是本机进程中的 Source Server Core（fixtures/managed-worktree/remote-core.ts，隔离 HOME，经 Direct URL
// 连接）。它与 SSH / WSL / Docker 设备上运行的 Core 是同一个实现：用例覆盖 router → Core → 远端 CLI 的主链，
// 不覆盖 SSH 传输。Direct URL 设备不在设置页的设备选择中（设备来自远程设备管理快照），WT-49 经平台入口
// 申请设置页使用的同一种 source-settings attachment，直接调用 inventory 频道；设备选择菜单与离线提示没有 E2E。
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { ManagedWorktreeInventoryEntry, ManagedWorktreeUsage } from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import {
  TID_TASK_ITEM,
  TID_TASK_ROW_WORKTREE_ICON,
  TID_V4_FORK,
  TID_V4_FORK_TO_WORKTREE,
  TID_V4_SESSION_PANE,
  TID_V4_TIMELINE,
  TID_WORKSPACE_PATH,
  TID_WORKTREE_CREATED_MARKER,
  TID_WORKTREE_TOGGLE,
  testId,
} from "@zcode/shared/test-ids";
import { DEFAULT_WORKSPACE, clearAppData, waitForWorkspaceApp } from "#e2e/helpers/desktop-app";
import { E2E_REPLY_TOKEN } from "#e2e/helpers/conversation-session";
import {
  callHandoffHost,
  installHandoffRpcProbe,
  restoreHandoffProbes,
} from "#e2e/helpers/remote-project-handoff-probe";
import {
  attachSourceSettingsRpcProbe,
  callSourceSettings,
} from "#e2e/helpers/source-settings-rpc-probe";
import {
  loginWithApiKey,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const execGit = promisify(execFile);
const TEST_TIMEOUT_MS = 240_000;
const PROJECT_NAME = "E2E_WT_REMOTE";
const MAIN_PANE = testId(TID_V4_SESSION_PANE, "workspace-main");

interface CoreReady {
  port: number;
  serverId: string;
  hostId: string;
  projectId: string;
  root: string;
}

interface RemoteTaskRow {
  task_id: string;
  root_path: string;
  worktree_root: string | null;
  workspace_identity: string | null;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execGit("git", args, { cwd });
  return stdout.trim();
}

/** Radix DropdownMenu 只响应 pointerdown 手势；element.click() 不会打开 portal 菜单。 */
async function openRadixMenu(selector: string, timeoutMsg: string): Promise<void> {
  await browser.waitUntil(
    () =>
      browser.execute((target) => {
        const element = document.querySelector<HTMLElement>(target);
        if (!element || element.getAttribute("aria-disabled") === "true") return false;
        const init = { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" } as const;
        element.dispatchEvent(new PointerEvent("pointerdown", init));
        element.dispatchEvent(new PointerEvent("pointerup", init));
        return true;
      }, selector),
    { timeout: 15_000, interval: 200, timeoutMsg },
  );
}

/** 主 pane 中 assistant 行的数量与文本；用于等待"新的一轮"回复，而不是历史中已有的回复。 */
async function readAssistantRows(): Promise<string[]> {
  return await browser.execute(
    (paneId, timelineId) =>
      Array.from(
        document
          .querySelector(`[data-testid="${paneId}"] [data-testid="${timelineId}"]`)
          ?.querySelectorAll<HTMLElement>("[data-row-id]") ?? [],
      )
        .filter((row) => row.classList.contains("group/assistant-row"))
        .map((row) => row.innerText),
    MAIN_PANE,
    TID_V4_TIMELINE,
  );
}

/** 发送一条提示并等到新增一条带回复 token 的 assistant 行、会话停止运行。 */
async function sendAndWaitNewReply(marker: string): Promise<void> {
  const before = (await readAssistantRows()).length;
  await sendV4Prompt(`${marker}: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`);
  await waitForV4TimelineContaining(marker);
  await browser.waitUntil(
    async () => {
      const rows = await readAssistantRows();
      return rows.length > before && rows.at(-1)!.includes(E2E_REPLY_TOKEN);
    },
    { timeout: 90_000, interval: 250, timeoutMsg: `${marker} 没有收到新的回复` },
  );
  await waitForV4Pane(
    (snapshot) =>
      !snapshot.canStop && Boolean(snapshot.sessionId) && snapshot.sessionId !== "draft",
    `${marker} 的 v4 会话没有完成`,
    90_000,
  );
}

describe("受管 worktree 远程项目 manual-review E2E", () => {
  let child: ChildProcessWithoutNullStreams | undefined;
  let output = "";
  let ready: CoreReady;
  let serverHome = "";
  let firstWorktree = "";
  let forkWorktree = "";
  let firstTaskId = "";
  let forkTaskId = "";

  const managedRoot = () => join(serverHome, ".zcode", "worktrees");
  const projectRow = () => $(`[data-project-name="${PROJECT_NAME}"]`);
  const artifact = (name: string) => join(process.env.ZCODE_E2E_ARTIFACT_DIR!, name);

  /** 远端受管根目录下检出完成的 worktree（`.git` 文件在 `git worktree add` 结束后才出现）。 */
  async function listRemoteWorktrees(): Promise<string[]> {
    const buckets = await readdir(managedRoot(), { withFileTypes: true }).catch(() => []);
    const worktrees: string[] = [];
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue;
      const path = join(managedRoot(), bucket.name, basename(ready.root));
      if ((await stat(join(path, ".git")).catch(() => null))?.isFile()) worktrees.push(path);
    }
    return worktrees;
  }

  async function waitForNewWorktree(known: readonly string[]): Promise<string> {
    let created: string | undefined;
    await browser.waitUntil(
      async () => {
        created = (await listRemoteWorktrees()).find((path) => !known.includes(path));
        return Boolean(created);
      },
      { timeout: 60_000, interval: 250, timeoutMsg: "远端受管根目录下没有出现新的 worktree" },
    );
    return created!;
  }

  /** 远端 Core 的 tasks-index（任务事实属于远端设备）。 */
  function readRemoteTasks(): RemoteTaskRow[] {
    const db = new DatabaseSync(join(serverHome, ".zcode", "v2", "tasks-index.sqlite"), {
      readOnly: true,
    });
    try {
      return db
        .prepare(
          "SELECT task_id,root_path,worktree_root,workspace_identity FROM tasks WHERE project_id=?",
        )
        .all(ready.projectId) as unknown as RemoteTaskRow[];
    } finally {
      db.close();
    }
  }

  function readCliSessionDirectory(taskId: string): string | undefined {
    const db = new DatabaseSync(join(serverHome, ".zcode", "cli", "db", "db.sqlite"), {
      readOnly: true,
    });
    try {
      const row = db.prepare("SELECT directory FROM session WHERE id=?").get(taskId);
      return row ? String(row.directory) : undefined;
    } finally {
      db.close();
    }
  }

  async function waitForRemoteTask(worktree: string): Promise<RemoteTaskRow> {
    let task: RemoteTaskRow | undefined;
    await browser.waitUntil(
      () => {
        task = readRemoteTasks().find((row) => row.worktree_root === worktree);
        return Boolean(task);
      },
      { timeout: 30_000, interval: 250, timeoutMsg: `远端 tasks-index 没有 ${worktree} 的任务行` },
    );
    return task!;
  }

  /**
   * 头部：工作区仍是项目主目录，入口显示 worktree 图标与设备名，可访问名称保留 `<仓库名> · <bucket>`；
   * 浮层目录组按任务的实际执行目录列出，远程任务的目录来自所在设备的 tasks-index（§3.7、§3.13）。
   */
  async function waitForHeaderWorktree(worktreeRoot: string): Promise<void> {
    const bucket = basename(dirname(worktreeRoot));
    let last = "";
    await browser
      .waitUntil(
        async () => {
          const badge = $(`[data-testid="${TID_WORKSPACE_PATH}"]`);
          if (!(await badge.isExisting())) return false;
          const path = await badge.getAttribute("data-workspace-abs-path");
          const label = (await badge.getAttribute("aria-label")) ?? "";
          last = `path=${path} label=${label}`;
          return path === ready.root && label.includes(`· ${bucket}`);
        },
        { timeout: 30_000, interval: 250 },
      )
      .catch(() => {
        throw new Error(`头部没有显示 worktree ${bucket}（最后一次：${last}）`);
      });
    const trigger = $(`[data-testid="${TID_WORKSPACE_PATH}"]`);
    expect(await trigger.$("svg.lucide-folder-git-2").isExisting()).toBe(true);
    expect(await trigger.$("[data-worktree]").isExisting()).toBe(false);
    // Escape 关闭后鼠标仍停在入口；先移出，再真实移入才能触发下一次 hover。
    await browser.action("pointer").move({ x: 600, y: 400, origin: "viewport" }).perform();
    await trigger.moveTo();
    const context = $('[data-testid="workspace-git-context"]');
    await context.waitForDisplayed();
    await context.$("[data-worktree]").waitForDisplayed({
      timeout: 30_000,
      timeoutMsg: `头部浮层没有列出远程 worktree ${bucket}`,
    });
    expect(await context.$("[data-worktree]").getText()).toBe(bucket);
    await browser.keys("Escape");
    await context.waitForExist({ reverse: true });
  }

  async function openTask(taskId: string): Promise<void> {
    const row = projectRow().$(`[data-testid="${testId(TID_TASK_ITEM, taskId)}"]`);
    await row.waitForDisplayed({ timeout: 30_000, timeoutMsg: `侧栏没有任务 ${taskId}` });
    await row.click();
    await waitForV4Pane(
      (snapshot) => snapshot.sessionId === taskId,
      `没有打开任务 ${taskId}`,
      60_000,
    );
  }

  before(async function () {
    this.timeout(TEST_TIMEOUT_MS);
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30_000);
    await prepareV4ConversationE2E();
    const testHome = process.env.ZCODE_E2E_HOME_DIR;
    if (
      !testHome ||
      ![".e2e-home-", "zcode-virtual-project-e2e-"].some((prefix) =>
        basename(testHome).startsWith(prefix),
      )
    )
      throw new Error("isolated E2E HOME required");
    serverHome = join(testHome, "worktree-core");
    await mkdir(join(serverHome, ".zcode", "v2"), { recursive: true });
    const core = spawn(
      process.execPath,
      ["--import", "tsx", "test/e2e/fixtures/managed-worktree/remote-core.ts"],
      {
        cwd: resolve(process.cwd()),
        env: {
          ...process.env,
          HOME: serverHome,
          USERPROFILE: serverHome,
          ZCODE_DATA_BASE_DIR: serverHome,
          ZCODE_DESKTOP_HOME_DIR: serverHome,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    child = core;
    core.stderr.on("data", (data) => {
      output += data.toString();
    });
    ready = await new Promise<CoreReady>((resolveReady, reject) => {
      const deadline = setTimeout(
        () => reject(new Error(`worktree Core did not start: ${output.slice(-4000)}`)),
        60_000,
      );
      core.once("error", (error) => {
        clearTimeout(deadline);
        reject(error);
      });
      core.once("exit", (code) => {
        clearTimeout(deadline);
        reject(new Error(`worktree Core exited ${code}: ${output.slice(-4000)}`));
      });
      core.stdout.on("data", (data) => {
        output += data.toString();
        const match = output.match(/E2E_WT_CORE_READY ([^\n]+)\n/);
        if (match) {
          clearTimeout(deadline);
          resolveReady(JSON.parse(match[1]!) as CoreReady);
        }
      });
    });

    // 本机只登记设备入口；项目与任务的事实都在远端 Core。
    const db = new DatabaseSync(join(testHome, ".zcode", "v2", "tasks-index.sqlite"));
    try {
      db.prepare("INSERT INTO hosts(host_id,kind,target_json,membership_id) VALUES(?,?,?,?)").run(
        ready.hostId,
        "server",
        JSON.stringify({
          kind: "server",
          url: `http://127.0.0.1:${ready.port}`,
          serverId: ready.serverId,
          name: "E2E_WT_CORE",
        }),
        "e2e-wt-member",
      );
    } finally {
      db.close();
    }
    await browser.refresh();
    const login = $('[data-testid="login-use-api-key-button"]');
    await browser.waitUntil(
      async () =>
        (await login.isDisplayed()) || (await $('[data-testid="project-section"]').isDisplayed()),
      { timeout: 45_000 },
    );
    if (await login.isDisplayed()) await loginWithApiKey();
    await $('[data-testid="project-section"]').waitForDisplayed({ timeout: 30_000 });
    await installHandoffRpcProbe();
    const connected = await callHandoffHost<{ connectionStatus: string }>(
      ServiceChannels.RemoteProjects,
      "connectHost",
      [ready.hostId],
    );
    expect(connected.connectionStatus).toBe("online");
    await callHandoffHost(ServiceChannels.RemoteProjects, "addEntry", [
      {
        hostId: ready.hostId,
        expectedMembershipId: "e2e-wt-member",
        project: {
          projectId: ready.projectId,
          name: PROJECT_NAME,
          roots: [{ rootPath: ready.root, position: 0, isPrimary: true }],
        },
      },
    ]);
    await projectRow().waitForDisplayed({ timeout: 30_000, timeoutMsg: "远程项目没有出现在侧栏" });
  });

  after(async function () {
    this.timeout(60_000);
    try {
      await browser.saveScreenshot(artifact("WT-remote-final.png"));
      await restoreHandoffProbes();
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        await once(child, "exit");
      }
      await writeFile(artifact("WT-remote-core.log"), output);
      if (serverHome && ready)
        await writeFile(
          artifact("WT-remote-tasks.json"),
          JSON.stringify(readRemoteTasks(), null, 2),
        ).catch(() => undefined);
      await clearAppData();
    }
  });

  it("WT-47: 远程项目中勾选 worktree 发送，worktree 在远端的受管根目录中", async function () {
    this.timeout(TEST_TIMEOUT_MS);
    await projectRow().moveTo();
    await projectRow().$('[data-testid="virtual-project-create-task"]').click();
    await waitForWorkspaceApp(ready.root, 60_000);
    const toggle = $(`[data-testid="${TID_WORKTREE_TOGGLE}"]`);
    await toggle.waitForDisplayed({ timeout: 60_000, timeoutMsg: "远程项目没有 worktree 复选框" });
    await browser.waitUntil(async () => (await toggle.getAttribute("disabled")) === null, {
      timeout: 60_000,
      timeoutMsg: "worktree 复选框一直禁用（router 没有转发到远端，或远端 CLI 未声明 worktreeCwd）",
    });
    await toggle.click();
    await browser.waitUntil(async () => (await toggle.getAttribute("data-state")) === "checked", {
      timeout: 10_000,
      timeoutMsg: "worktree 复选框没有勾选",
    });
    // 选择阶段不创建任何东西（§3.2）。
    expect(await listRemoteWorktrees()).toEqual([]);

    await sendAndWaitNewReply(`E2E_MANAGED_WORKTREE_REMOTE_CREATE_${Date.now()}`);
    firstWorktree = await waitForNewWorktree([]);
    expect(await git(firstWorktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(await git(ready.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");

    // 任务事实在远端：workspace 是项目（identity 不变），cwd 是 worktree。
    const task = await waitForRemoteTask(firstWorktree);
    firstTaskId = task.task_id;
    expect(task.root_path).toBe(firstWorktree);
    expect(String(task.workspace_identity)).toContain("remote:");
    expect(readCliSessionDirectory(firstTaskId)).toBe(firstWorktree);

    await $(`[data-testid="${TID_WORKTREE_CREATED_MARKER}"]`).waitForExist({
      timeout: 30_000,
      timeoutMsg: '远程任务历史中没有"已创建 worktree"',
    });
    await projectRow()
      .$(`[data-testid="${TID_TASK_ROW_WORKTREE_ICON}"]`)
      .waitForExist({ timeout: 30_000, timeoutMsg: "远程任务行没有显示 worktree 图标" });
    await waitForHeaderWorktree(firstWorktree);
    await browser.saveScreenshot(artifact("WT-47-remote-created.png"));
  });

  it("WT-47: 在远程 worktree 任务中在新 worktree 中分叉", async function () {
    this.timeout(TEST_TIMEOUT_MS);
    if (!firstWorktree) throw new Error("前置用例没有产出远端 worktree");
    const forkTrigger = await browser.execute((prefix) => {
      const triggers = document.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}-"]`);
      return triggers.length > 0
        ? triggers[triggers.length - 1]!.getAttribute("data-testid")
        : null;
    }, TID_V4_FORK);
    if (!forkTrigger) throw new Error("没有可分叉的 assistant 行");
    await openRadixMenu(`[data-testid="${forkTrigger}"]`, "分叉目的地菜单没有打开");
    const item = $(
      `[data-testid="${TID_V4_FORK_TO_WORKTREE}-${forkTrigger.slice(`${TID_V4_FORK}-`.length)}"]`,
    );
    await item.waitForDisplayed({ timeout: 15_000, timeoutMsg: "没有在新 worktree 中分叉的选项" });
    await browser.waitUntil(async () => (await item.getAttribute("data-disabled")) === null, {
      timeout: 30_000,
      timeoutMsg: "在新 worktree 中分叉一直禁用",
    });
    await item.click();

    forkWorktree = await waitForNewWorktree([firstWorktree]);
    const task = await waitForRemoteTask(forkWorktree);
    forkTaskId = task.task_id;
    expect(forkTaskId).not.toBe(firstTaskId);
    await waitForV4Pane(
      (snapshot) => snapshot.sessionId === forkTaskId,
      "没有打开分叉出的子任务",
      60_000,
    );
    await $(`[data-testid="${TID_WORKTREE_CREATED_MARKER}"]`).waitForExist({
      timeout: 30_000,
      timeoutMsg: '子任务历史中没有"已创建 worktree"',
    });
    await waitForHeaderWorktree(forkWorktree);
    expect(readCliSessionDirectory(forkTaskId)).toBe(forkWorktree);
  });

  it("WT-48: 远端 CLI runtime 卸载后打开 worktree 任务，冷恢复在 worktree 中继续发送", async function () {
    this.timeout(TEST_TIMEOUT_MS);
    if (!firstTaskId) throw new Error("前置用例没有产出远端 worktree 任务");
    const runtimes = () =>
      Array.from(output.matchAll(/E2E_WT_RUNTIME ([^\n]+)\n/g))
        .map((match) => JSON.parse(match[1]!) as { state: string; identity: string })
        .filter((event) => event.state === "available")
        .map((event) => event.identity);
    const before = runtimes().at(-1);
    expect(before).toBeTruthy();
    // 先离开任务，再卸载 runtime：之后打开任务走冷恢复。
    await $('[data-testid="task-new-button"]').click();
    child!.stdin.write("dispose-runtime\n");
    await browser.waitUntil(() => output.includes("E2E_WT_DISPOSED"), {
      timeout: 30_000,
      timeoutMsg: "远端 Core 没有卸载 CLI runtime",
    });

    await openTask(firstTaskId);
    await waitForHeaderWorktree(firstWorktree);
    await sendAndWaitNewReply(`E2E_MANAGED_WORKTREE_REMOTE_COLD_${Date.now()}`);
    expect(runtimes().at(-1)).toBeTruthy();
    expect(runtimes().at(-1)).not.toBe(before);
    // 冷恢复后仍在 worktree 中执行，归属仍是项目。
    expect(readCliSessionDirectory(firstTaskId)).toBe(firstWorktree);
    const task = readRemoteTasks().find((row) => row.task_id === firstTaskId);
    expect(task?.worktree_root).toBe(firstWorktree);
    expect(task?.root_path).toBe(firstWorktree);
  });

  it("WT-49: 经远端设备的 source-settings attachment 列出、计算并删除远端 worktree，删除后任务只读", async function () {
    this.timeout(TEST_TIMEOUT_MS);
    if (!firstWorktree || !forkWorktree) throw new Error("前置用例没有产出远端 worktree");
    await attachSourceSettingsRpcProbe(ready.serverId);
    const entries = await callSourceSettings<ManagedWorktreeInventoryEntry[]>(
      ServiceChannels.ManagedWorktreeInventory,
      "listWorktrees",
    );
    await writeFile(artifact("WT-49-inventory.json"), JSON.stringify(entries, null, 2));
    const first = entries.find((entry) => entry.path === firstWorktree);
    const fork = entries.find((entry) => entry.path === forkWorktree);
    expect(first?.project?.id).toBe(ready.projectId);
    expect(fork?.project?.id).toBe(ready.projectId);
    expect(first?.tasks.map((task) => task.taskId)).toContain(firstTaskId);
    expect(fork?.tasks.map((task) => task.taskId)).toContain(forkTaskId);
    expect(first?.commitSubject).toBe("test: remote worktree baseline");
    // inventory 不返回 workspace identity（远端的 canonical key 不外泄，§9.2）。
    expect(JSON.stringify(entries)).not.toContain("remote:");
    const usage = await callSourceSettings<ManagedWorktreeUsage | null>(
      ServiceChannels.ManagedWorktreeInventory,
      "measureWorktree",
      [{ path: firstWorktree }],
    );
    expect(usage?.bytes ?? 0).toBeGreaterThan(0);

    // 删除干净的分叉 worktree：检查通过后立即返回，后台删除（§3.11）。
    const removed = await callSourceSettings<{ ok: boolean }>(
      ServiceChannels.ManagedWorktreeInventory,
      "removeWorktree",
      [{ path: forkWorktree }],
    );
    expect(removed).toEqual({ ok: true });
    await browser.waitUntil(
      async () =>
        await stat(forkWorktree).then(
          () => false,
          () => true,
        ),
      { timeout: 60_000, interval: 250, timeoutMsg: "远端 worktree 目录没有被删除" },
    );
    const after = await callSourceSettings<ManagedWorktreeInventoryEntry[]>(
      ServiceChannels.ManagedWorktreeInventory,
      "listWorktrees",
    );
    expect(after.some((entry) => entry.path === forkWorktree)).toBe(false);

    // 删除后使用它的任务只读（§3.12）。
    await openTask(forkTaskId);
    await $('[data-testid="v4-workspace-readonly-notice"]').waitForDisplayed({
      timeout: 30_000,
      timeoutMsg: "worktree 删除后子任务没有变为只读",
    });
    await browser.saveScreenshot(artifact("WT-49-remote-readonly.png"));
  });
});

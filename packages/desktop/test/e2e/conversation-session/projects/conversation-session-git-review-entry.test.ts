import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { waitForControlledReplay, releaseControlledReplay } from "#e2e/helpers/controlled-replay";
import { mkdir, mkdtemp, open, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_GIT_PANE,
  TID_TASK_ITEM,
  TID_VIRTUAL_PROJECT_ADD,
  testId,
} from "@zcode/shared/test-ids";
import type { ChainablePromiseElement } from "webdriverio";
import {
  DEFAULT_WORKSPACE,
  clearAppData,
  waitForTestIdByDom,
  waitForWorkspaceApp,
} from "#e2e/helpers/desktop-app";
import { PROVIDER_READINESS_HISTORY_SESSION_ID } from "#e2e/helpers/provider-readiness-history-fixture";
import {
  selectNativeProjectDirectories,
  startDraftFromProject,
} from "#e2e/helpers/project-sidebar";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4TimelineContaining,
  waitForV4Pane,
  selectV4TaskById,
} from "#e2e/helpers/v4-conversation";

const CASE_TIMEOUT_MS = 120_000;
const FILE_NAME = "status-panel-review.txt";
const UNSTAGED_LABELS = ["Unstaged", "未暂存"];
const BRANCH_LABELS = ["All branch changes", "全部分支更改"];

describe("SP13：Git 入口的仓库操作与变更审阅", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("Git 入口支持分支切换、图谱和工作区变更", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 45_000);
    await waitForTestIdByDom(testId(TID_TASK_ITEM, PROVIDER_READINESS_HISTORY_SESSION_ID), {
      timeout: 30_000,
      timeoutMsg: "SP13 预置的只读历史 session 没有出现在任务列表",
    });
    await selectV4TaskById(PROVIDER_READINESS_HISTORY_SESSION_ID);
    await waitForExpandedStatusPanel();

    // 分支入口复用真实服务；嵌套弹层关闭后仍能继续访问 Git 操作区。
    const branchTrigger = await $('[data-testid="git-current-branch"] button');
    await branchTrigger.waitForDisplayed();
    expect(await branchTrigger.getText()).toBeTruthy();
    await branchTrigger.click();
    await $("[cmdk-input]").waitForDisplayed();
    await browser.keys("Escape");
    await $("[cmdk-input]").waitForExist({ reverse: true });
    // 嵌套菜单关闭后焦点应返回分支按钮，不能迟到地跳回输入框并关闭下一次菜单。
    await browser.waitUntil(
      () =>
        browser.execute(
          () =>
            document.activeElement ===
            document.querySelector('[data-testid="git-current-branch"] button'),
        ),
      { timeout: 5000 },
    );
    await openGitPane();

    await $('[data-testid="git-current-branch"] button').click();
    await $("[cmdk-input]").waitForDisplayed();
    const createAction = await findButtonByLabels(
      $('[data-slot="popover-content"]:has([cmdk-input])'),
      ["Create and switch to new branch...", "创建并检出新分支..."],
    );
    if (!createAction) throw new Error("分支菜单缺少新建分支入口");
    await createAction.click();
    await $('[role="dialog"]').waitForDisplayed();
    await $("#git-branch-switcher-create-input").setValue("e2e-git-action-host");
    // 中文实际文案为“创建并切换”；使用所属表单的 submit 语义，避免语言差异误报缺失。
    const createSubmit = $(
      '[role="dialog"] form:has(#git-branch-switcher-create-input) button[type="submit"]',
    );
    await createSubmit.waitForEnabled();
    await createSubmit.click();
    await $('[role="dialog"]').waitForExist({ reverse: true });
    await openGitPane();
    await browser.waitUntil(
      async () =>
        (await $('[data-testid="git-current-branch"] button').getText()) === "e2e-git-action-host",
      { timeout: 10000 },
    );
    await $('[data-testid="git-current-branch"] button').click();
    await $("[cmdk-input]").waitForDisplayed();
    const graphAction = await findButtonByLabels(
      $('[data-slot="popover-content"]:has([cmdk-input])'),
      ["Git graph", "Git Graph", "Git 图谱"],
    );
    if (!graphAction) throw new Error("分支菜单缺少 Git 图谱入口");
    await graphAction.click();
    await $('[role="dialog"]').waitForDisplayed();
    await $("[cmdk-input]").waitForExist({ reverse: true });
    await browser.keys("Escape");
    await $('[role="dialog"]').waitForExist({ reverse: true });
    await openGitPane();

    expect(await isGitPaneMounted()).toBe(true);
    const review = await waitForGitReview();

    expect(UNSTAGED_LABELS).toContain(review.sourceLabel);
    expect(review.text).toContain(FILE_NAME);
    expect(review.rowCount).toBeGreaterThan(0);
  });

  it("顶部目录浮层未关联远端仍展示本地待同步修改", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await selectV4TaskById(PROVIDER_READINESS_HISTORY_SESSION_ID);
    const trigger = $('[data-testid="workspace-path"]');
    await trigger.waitForClickable();
    await trigger.moveTo();
    const panel = $('[data-testid="workspace-git-context"]');
    await panel.waitForDisplayed();
    // 逐点跨越按钮边缘与面板间距；直接 moveTo 面板会跳过真实用户遇到的关闭边界。
    const start = await trigger.getLocation();
    const size = await trigger.getSize();
    const target = await panel.getLocation();
    const from = { x: start.x + size.width / 2, y: start.y + size.height / 2 };
    const to = { x: from.x + 60, y: target.y + 28 };
    // 同一 pointer source 连续移动；每步新建 source 会从默认坐标插值，制造不真实的离开。
    await browser.performActions([
      {
        type: "pointer",
        id: "header-hover-path",
        parameters: { pointerType: "mouse" },
        actions: [
          {
            type: "pointerMove",
            origin: "viewport",
            x: Math.round(from.x),
            y: Math.round(from.y),
            duration: 0,
          },
        ],
      },
    ]);
    try {
      for (let step = 1; step <= 24; step++) {
        await browser.performActions([
          {
            type: "pointer",
            id: "header-hover-path",
            parameters: { pointerType: "mouse" },
            actions: [
              {
                type: "pointerMove",
                origin: "viewport",
                x: Math.round(from.x + ((to.x - from.x) * step) / 24),
                y: Math.round(from.y + ((to.y - from.y) * step) / 24),
                duration: 16,
              },
            ],
          },
        ]);
        expect(await panel.isDisplayed()).toBe(true);
      }
    } finally {
      await browser.releaseActions();
    }

    await panel.$('[data-testid="workspace-git-branch"] button').waitForClickable();
    const spacing = await browser.execute(() => {
      const panel = document.querySelector('[data-testid="workspace-git-context"]')!;
      const group = panel.querySelector('[data-testid="workspace-git-directory"]')!;
      const footer = panel.querySelector("[data-workspace-last-activity]")!.parentElement!;
      return {
        firstTop: getComputedStyle(group).paddingTop,
        footerBottom: getComputedStyle(footer).paddingBottom,
        separator: group.classList.contains("border-border/50"),
      };
    });
    expect(spacing).toEqual({ firstTop: "0px", footerBottom: "4px", separator: true });

    const changes = panel.$('[data-testid="workspace-git-changes"]');
    await changes.waitForDisplayed();
    expect(await changes.getAttribute("data-has-upstream")).toBe("false");
    expect(await changes.getText()).not.toContain("+0");
    await panel.$('[data-testid="git-action-trigger"]').waitForDisplayed();
    await panel.$('[data-testid="workspace-git-branch"] button').click();
    await $("[cmdk-input]").waitForDisplayed();
    await browser.keys("Escape");
    expect(await panel.isDisplayed()).toBe(true);
    await panel.$('[data-testid="git-action-trigger"]').click();
    await $('[data-testid="git-commit-dialog"]').waitForDisplayed();
    await panel.waitForExist({ reverse: true });
    await browser.keys("Escape");
    await $('[data-testid="git-commit-dialog"]').waitForExist({ reverse: true });
    await panel.waitForExist({ reverse: true });
    await $('[data-testid="task-new-button"]').click();
    // 等新草稿实际完成导航，再验证返回任务；避免两次异步导航重叠覆盖验收目标。
    await waitForV4Pane((snapshot) => snapshot.sessionId === "draft", "新任务没有进入草稿");
    await selectV4TaskById(PROVIDER_READINESS_HISTORY_SESSION_ID);
    expect(await $('[data-testid="git-commit-dialog"]').isExisting()).toBe(false);
    expect(await panel.isExisting()).toBe(false);
  });

  it("整轮成功完成后不等 watcher 防抖就刷新 Git 文件", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E();
    await browser.execute(() =>
      document
        .querySelector('[data-testid="v4-composer-input"]')
        ?.setAttribute("data-git-scope-retained", "yes"),
    );
    await sendV4Prompt("E2E_GIT_TURN_REFRESH 等待受控完成");
    await waitForControlledReplay("git-turn-refresh");
    expect(
      await $('[data-testid="v4-composer-input"]').getAttribute("data-git-scope-retained"),
    ).toBe("yes");
    const name = "turn-completion-refresh.txt";
    try {
      await writeFile(join(DEFAULT_WORKSPACE, name), "completed turn refresh\n", "utf8");
      await releaseControlledReplay("git-turn-refresh");
      await waitForV4TimelineContaining("E2E_GIT_TURN_DONE", 15000);
      await openGitPane();
      await browser.waitUntil(
        async () => (await $('[data-testid="git-pane"]').getText()).includes(name),
        {
          timeout: 15000,
          timeoutMsg: "整轮完成后 Git 列表未及时刷新",
        },
      );
    } finally {
      await rm(join(DEFAULT_WORKSPACE, name), { force: true });
    }
  });

  it("Git 自动刷新跳过超限行数统计且 Host 内存有界", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 45_000);
    await browser.execute(() =>
      document
        .querySelector("[data-v4-timeline-scroll]")
        ?.setAttribute("data-git-task-retained", "yes"),
    );
    await selectV4TaskById(PROVIDER_READINESS_HISTORY_SESSION_ID);
    expect(await $("[data-v4-timeline-scroll]").getAttribute("data-git-task-retained")).toBe("yes");
    await waitForExpandedStatusPanel();
    // 通过真实文件 watcher 刷新；无需打开 Git pane，也不创建会话或调用模型。
    const caseRoot = join(DEFAULT_WORKSPACE, ".zcode-e2e/conversation-session-git-review-entry");
    const largeText = "large-untracked.txt";
    await browser.electron.execute((electron) => {
      const state = globalThis as typeof globalThis & {
        gitMemoryProbe?: { baseline: number; peak: number; timer: ReturnType<typeof setInterval> };
      };
      const readHostKb = () =>
        electron.app
          .getAppMetrics()
          .filter((metric) => metric.name?.startsWith("zcode-host"))
          .reduce((total, metric) => total + metric.memory.workingSetSize, 0);
      const baseline = readHostKb();
      if (!baseline) throw new Error("没有找到待采样的真实 Host 进程");
      const probe = {
        baseline,
        peak: baseline,
        timer: setInterval(() => {
          probe.peak = Math.max(probe.peak, readHostKb());
        }, 25),
      };
      state.gitMemoryProbe = probe;
    });
    try {
      await writeFile(join(caseRoot, largeText), "line\n".repeat(300_000));
      for (let index = 0; index < 8; index++) {
        const file = await open(join(caseRoot, `large-${index}.bin`), "w");
        try {
          await file.truncate(32 * 1024 * 1024);
        } finally {
          await file.close();
        }
      }
      await writeFile(join(caseRoot, FILE_NAME), "one\ntwo\nthree\nfour\n");
      // Linux 只监听 Git 元数据；触发同一自动刷新入口，避免依赖递归文件监听。
      const changedAt = new Date();
      await utimes(join(DEFAULT_WORKSPACE, ".git", "HEAD"), changedAt, changedAt);
      await browser.waitUntil(
        async () => {
          const text = await $('[data-testid="git-pane"]').getText();
          return text.includes("+4");
        },
        // 产品的 watcher 防抖为 60 秒；等到新快照后才判断内存。
        {
          timeout: 90_000,
          interval: 500,
          timeoutMsg: "自动刷新应更新小文件为 +4，大文本不应计入行数",
        },
      );
    } finally {
      const memory = await browser.electron.execute(() => {
        const state = globalThis as typeof globalThis & {
          gitMemoryProbe?: {
            baseline: number;
            peak: number;
            timer: ReturnType<typeof setInterval>;
          };
        };
        const probe = state.gitMemoryProbe;
        if (!probe) throw new Error("Host 内存探针不存在");
        clearInterval(probe.timer);
        delete state.gitMemoryProbe;
        return {
          baselineKb: probe.baseline,
          peakKb: probe.peak,
          deltaKb: probe.peak - probe.baseline,
        };
      });
      console.log("[git-untracked-memory]", JSON.stringify(memory));
      // 256 MiB 文件应在读取前跳过；为真实 Electron 噪声留出 96 MiB 余量。
      expect(memory.deltaKb).toBeLessThan(96 * 1024);
    }
  });
  it("顶部 Changes 和 Review 包含已提交、已暂存、未暂存与未跟踪修改", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    const git = async (...args: string[]) =>
      promisify(execFile)("git", args, { cwd: DEFAULT_WORKSPACE });
    const remote = await mkdtemp(join(tmpdir(), "header-git-e2e-"));
    const name = "unpushed-header-review.txt";
    try {
      await git("init", "--bare", remote);
      await git("remote", "add", "header-e2e", remote);
      // 隔离仓库可以尚无首个提交；先建立空基线，不能把 unborn HEAD 当成可推送引用。
      await git(
        "-c",
        "user.name=E2E",
        "-c",
        "user.email=e2e@example.com",
        "commit",
        "--allow-empty",
        "--only",
        "-m",
        "test: header baseline",
      );
      await git("push", "--set-upstream", "header-e2e", "HEAD:main");
      await writeFile(join(DEFAULT_WORKSPACE, name), "unpushed line one\nunpushed line two\n");
      await git("add", "--", name);
      await git(
        "-c",
        "user.name=E2E",
        "-c",
        "user.email=e2e@example.com",
        "commit",
        "-m",
        "test: unpushed header fixture",
        "--",
        name,
      );
      // 已提交两行后，再暂存第三行并在工作目录加入第四行；最终只能计四行。
      await writeFile(
        join(DEFAULT_WORKSPACE, name),
        "unpushed line one\nunpushed line two\nstaged line\n",
      );
      await git("add", "--", name);
      await writeFile(
        join(DEFAULT_WORKSPACE, name),
        "unpushed line one\nunpushed line two\nstaged line\nworking line\n",
      );
      await selectV4TaskById(PROVIDER_READINESS_HISTORY_SESSION_ID);
      await $('[data-testid="workspace-path"]').click();
      const changes = $(
        '[data-testid="workspace-git-context"] [data-testid="workspace-git-changes"]',
      );
      await changes.waitForClickable();
      expect(await changes.getText()).toMatch(/Pending sync|待同步/u);
      expect(await changes.getAttribute("data-has-upstream")).toBe("true");
      const totals = /\+(\d+)\s*[−-](\d+)/u.exec(await changes.getText());
      // 已提交文件最终四行，加上至少一行未跟踪夹具；浮层不能仍只统计提交的两行。
      expect(Number(totals?.[1])).toBeGreaterThanOrEqual(5);
      expect(Number(totals?.[2])).toBe(0);
      await changes.click();
      // Review 多标签会保留非激活面板，必须读取当前标签，不能命中旧的隐藏工作区 Review。
      const pane = $('[role="tabpanel"][data-state="active"] [data-testid="git-pane"]');
      await browser.waitUntil(async () => (await pane.getText()).includes(name), {
        timeout: 15000,
      });
      expect(await $("[data-side-pane-tab-id][data-active]").getText()).toMatch(
        /Git changes ·|Git 变更 ·/u,
      );
      expect(await pane.getText()).toContain(FILE_NAME);
      const fileRow = pane.$(`button[aria-expanded]*=${name}`);
      await fileRow.waitForClickable();
      expect(await fileRow.getText()).toContain("+4");
      await fileRow.click();
      await browser.waitUntil(
        () =>
          browser.execute(() => {
            const readText = (root: Element | ShadowRoot): string =>
              (root.textContent ?? "") +
              Array.from(root.querySelectorAll("*"))
                .map((node) => (node.shadowRoot ? readText(node.shadowRoot) : ""))
                .join("");
            const activePane = document.querySelector(
              '[role="tabpanel"][data-state="active"] [data-testid="git-pane"]',
            );
            return activePane ? readText(activePane).includes("working line") : false;
          }),
        { timeout: 15000, timeoutMsg: "Review 必须展示工作目录中的未提交内容" },
      );
      expect(await pane.getText()).toMatch(
        /All branch changes|分支全部变更|分支.*更改|分支.*变更/u,
      );
    } finally {
      await git("remote", "remove", "header-e2e");
      await rm(remote, { recursive: true, force: true });
    }
  });

  it("分支对比失败只影响分支来源，没有共同历史时说明原因", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    const git = async (...args: string[]) =>
      promisify(execFile)("git", args, { cwd: DEFAULT_WORKSPACE });
    const remote = await mkdtemp(join(tmpdir(), "branch-isolation-e2e-"));
    const unrelated = await mkdtemp(join(tmpdir(), "branch-isolation-src-"));
    const name = "branch-isolation-unstaged.txt";
    try {
      // 无共同祖先的上游让 merge-base 真实失败；原来这会让整个 Review 显示“无法加载 Git 改动”。
      const other = async (...args: string[]) =>
        promisify(execFile)("git", args, { cwd: unrelated });
      await other("init", "-q");
      await other(
        "-c",
        "user.name=E2E",
        "-c",
        "user.email=e2e@example.com",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "test: unrelated history",
      );
      await git("init", "--bare", "-q", remote);
      await other("push", "-q", remote, "HEAD:main");
      await git("remote", "add", "isolation-e2e", remote);
      await git("fetch", "-q", "isolation-e2e");
      await git("branch", "--set-upstream-to=isolation-e2e/main");
      await writeFile(join(DEFAULT_WORKSPACE, name), "isolated unstaged line\n");

      await selectV4TaskById(PROVIDER_READINESS_HISTORY_SESSION_ID);
      await openGitPane();
      const pane = $('[role="tabpanel"][data-state="active"] [data-testid="git-pane"]');
      // 面板可能已由前面的用例打开；手动刷新，不等 Git 元数据 watcher 的防抖。
      const refresh = await findButtonByLabels(pane, ["Refresh", "刷新"]);
      if (!refresh) throw new Error("Review 缺少刷新按钮");
      await refresh.click();
      await selectGitSource(pane, BRANCH_LABELS);
      // 分支来源只显示分支对比自己的错误；没有共同历史要说清原因，不能只给 "exitCode=1"。
      const noHistory = /no common commit history|没有共同的提交历史/u;
      await browser.waitUntil(async () => noHistory.test(await pane.getText()), {
        timeout: 15000,
        timeoutMsg: "分支来源应说明与上游没有共同历史",
      });
      expect(await pane.getText()).toContain("isolation-e2e/main");
      expect(await pane.getText()).not.toContain("exitCode");
      await pane.$('[data-testid="git-branch-comparison-no-common-history-help"]').click();
      const help = $('[data-testid="git-branch-comparison-no-common-history-help-content"]');
      await help.waitForDisplayed({ timeout: 5000, timeoutMsg: "? 按钮应展开原因说明" });
      // 英文文案是 "force-pushed"，中文是 "force push"；两种界面语言都要命中。
      expect(await help.getText()).toMatch(/force[ -]push/u);
      await browser.keys("Escape");
      await help.waitForExist({ reverse: true });
      await selectGitSource(pane, UNSTAGED_LABELS);
      await browser.waitUntil(async () => (await pane.getText()).includes(name), {
        timeout: 15000,
        timeoutMsg: "分支对比失败后，未暂存来源仍应显示文件",
      });
      expect(noHistory.test(await pane.getText())).toBe(false);
    } finally {
      await git("branch", "--unset-upstream").catch(() => undefined);
      await git("remote", "remove", "isolation-e2e").catch(() => undefined);
      await rm(join(DEFAULT_WORKSPACE, name), { force: true });
      await rm(remote, { recursive: true, force: true });
      await rm(unrelated, { recursive: true, force: true });
    }
  });

  it("分支差异超过输出上限时显示部分文件、真实总数和原因说明", async function () {
    this.timeout(CASE_TIMEOUT_MS * 2);
    const git = async (...args: string[]) =>
      promisify(execFile)("git", args, { cwd: DEFAULT_WORKSPACE, maxBuffer: 64 * 1024 * 1024 });
    const remote = await mkdtemp(join(tmpdir(), "branch-truncated-e2e-"));
    const dirName = "branch-truncated-fixture";
    const dir = join(DEFAULT_WORKSPACE, dirName);
    // 基点里有两行，之后删除并以一行重新创建为未跟踪文件。文件名排在噪音目录之后，落在截断点后面。
    const restoredName = "zz-truncated-restored.txt";
    const restoredPath = join(DEFAULT_WORKSPACE, restoredName);
    let baselineCommitted = false;
    let committed = false;
    try {
      await git("init", "--bare", "-q", remote);
      await git("remote", "add", "truncated-e2e", remote);
      await writeFile(restoredPath, "keep\nold\n");
      await git("add", "--", restoredName);
      await git(
        "-c",
        "user.name=E2E",
        "-c",
        "user.email=e2e@example.com",
        "commit",
        "-q",
        "-m",
        "test: truncated baseline",
        "--",
        restoredName,
      );
      baselineCommitted = true;
      await git("push", "-q", "--set-upstream", "truncated-e2e", "HEAD:main");
      // 每条 numstat 记录约 110 字节；6000 个文件约 660 KB，超过 512 KB 的 Git 输出上限。
      await mkdir(dir, { recursive: true });
      const padding = "x".repeat(72);
      for (let start = 0; start < 6000; start += 500) {
        await Promise.all(
          Array.from({ length: 500 }, (_, offset) =>
            writeFile(
              join(dir, `${padding}-${String(start + offset).padStart(5, "0")}.txt`),
              "x\n",
            ),
          ),
        );
      }
      await git("add", "--", dirName);
      // 必须连工作区一起删：`git commit -- <paths>` 按工作区内容提交列出的路径，
      // 只用 `rm --cached` 会被它抵消，文件仍是已跟踪状态，造不出“删除后重建”。
      await git("rm", "-q", "--", restoredName);
      await git(
        "-c",
        "user.name=E2E",
        "-c",
        "user.email=e2e@example.com",
        "commit",
        "-q",
        "-m",
        "test: truncated fixture",
        "--",
        dirName,
        restoredName,
      );
      committed = true;
      await writeFile(restoredPath, "keep\n");

      await selectV4TaskById(PROVIDER_READINESS_HISTORY_SESSION_ID);
      await $('[data-testid="workspace-path"]').click();
      const changes = $(
        '[data-testid="workspace-git-context"] [data-testid="workspace-git-changes"]',
      );
      await changes.waitForClickable({ timeout: 30000 });
      // 截断时顶部显示 shortstat 的真实总行数（6000 个提交文件各一行，另有未跟踪夹具），不是部分行数。
      const readCount = (text: string | undefined) => Number((text ?? "0").replace(/\D/gu, ""));
      await browser.waitUntil(
        async () => readCount(/\+([\d,.\s]+)/u.exec(await changes.getText())?.[1]) >= 6000,
        { timeout: 30000, timeoutMsg: "顶部 Changes 应显示真实总行数" },
      );
      // 本用例里只有重建文件有删除行：基点 2 行 → 现在 1 行，应为 −1。
      // 原来把它算成“删除 2 行的文件 + 新增 1 行的未跟踪文件”，显示 −2 且文件数多 1。
      expect(readCount(/[−-]([\d,.\s]+)/u.exec(await changes.getText())?.[1])).toBe(1);
      await changes.click();
      const pane = $('[role="tabpanel"][data-state="active"] [data-testid="git-pane"]');
      const notice = pane.$('[data-testid="git-branch-comparison-truncated"]');
      await notice.waitForDisplayed({ timeout: 30000, timeoutMsg: "Review 应提示部分文件未显示" });
      expect(await pane.getText()).not.toMatch(/exceeded limit/u);
      expect(await pane.$$("[data-git-pane-change-virtual-row]").length).toBeGreaterThan(0);
      // ? 浮层说明上限，并给出已显示 / 总数。
      await notice.$('[data-testid="git-branch-comparison-truncated-help"]').click();
      const help = $('[data-testid="git-branch-comparison-truncated-help-content"]');
      await help.waitForDisplayed({ timeout: 5000, timeoutMsg: "? 按钮应展开截断说明" });
      const helpText = await help.getText();
      expect(helpText).toContain("512 KB");
      const counts = /([\d,.]+)\s*\/\s*([\d,.]+)/u.exec(helpText);
      expect(readCount(counts?.[1])).toBeGreaterThan(0);
      expect(readCount(counts?.[1])).toBeLessThan(readCount(counts?.[2]));
      expect(readCount(counts?.[2])).toBeGreaterThanOrEqual(6000);
      await browser.keys("Escape");
    } finally {
      const resetDepth = (baselineCommitted ? 1 : 0) + (committed ? 1 : 0);
      if (resetDepth > 0) await git("reset", "-q", "--mixed", `HEAD~${resetDepth}`);
      await rm(dir, { recursive: true, force: true });
      await rm(restoredPath, { force: true });
      await git("branch", "--unset-upstream").catch(() => undefined);
      await git("remote", "remove", "truncated-e2e").catch(() => undefined);
      await rm(remote, { recursive: true, force: true });
    }
  });

  it("Review 中多个文件可以同时展开，收起一个不影响其他文件", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    const names = ["multi-expand-a.txt", "multi-expand-b.txt"];
    try {
      await Promise.all(
        names.map((name) => writeFile(join(DEFAULT_WORKSPACE, name), `${name} line\n`)),
      );
      await selectV4TaskById(PROVIDER_READINESS_HISTORY_SESSION_ID);
      await openGitPane();
      const pane = $('[role="tabpanel"][data-state="active"] [data-testid="git-pane"]');
      const refresh = await findButtonByLabels(pane, ["Refresh", "刷新"]);
      if (!refresh) throw new Error("Review 缺少刷新按钮");
      await refresh.click();
      await selectGitSource(pane, UNSTAGED_LABELS);
      const rowA = pane.$(`button[aria-expanded]*=${names[0]}`);
      const rowB = pane.$(`button[aria-expanded]*=${names[1]}`);
      await rowA.waitForClickable({ timeout: 15000 });
      await rowB.waitForClickable({ timeout: 15000 });
      const expanded = async () => [
        await rowA.getAttribute("aria-expanded"),
        await rowB.getAttribute("aria-expanded"),
      ];
      // 两个文件都可能被前面的用例展开过；先收起到初始状态。
      for (const row of [rowA, rowB]) {
        if ((await row.getAttribute("aria-expanded")) === "true") await row.click();
      }
      await browser.waitUntil(async () => (await expanded()).join() === "false,false", {
        timeout: 5000,
      });
      const readLayout = () =>
        browser.execute((fileNames: string[]) => {
          const rows = Array.from(
            document.querySelectorAll<HTMLElement>(
              '[role="tabpanel"][data-state="active"] [data-git-pane-change-virtual-row]',
            ),
          );
          const find = (fileName: string) =>
            rows.find((row) =>
              row.querySelector("button[aria-expanded]")?.textContent?.includes(fileName),
            );
          const a = find(fileNames[0]!)?.getBoundingClientRect();
          const b = find(fileNames[1]!)?.getBoundingClientRect();
          return a && b ? { aTop: a.top, aBottom: a.bottom, aHeight: a.height, bTop: b.top } : null;
        }, names);
      const collapsedHeight = (await readLayout())?.aHeight ?? 0;
      await rowA.click();
      // 等 A 的 diff 渲染完成且高度稳定，再展开 B。用户场景是 f 早已展开好，之后才点 g；
      // 若 A 仍在加载，A 的高度还会变化，ResizeObserver 会把错误掩盖掉。
      let previousHeight = -1;
      await browser.waitUntil(
        async () => {
          const height = (await readLayout())?.aHeight ?? 0;
          const stable = height > collapsedHeight + 10 && height === previousHeight;
          previousHeight = height;
          return stable;
        },
        { timeout: 10000, interval: 500, timeoutMsg: "A 的 diff 应渲染完成" },
      );
      await rowB.click();
      // 原来只记录一个展开路径，展开 B 会把 A 收起。
      await browser.waitUntil(async () => (await expanded()).join() === "true,true", {
        timeout: 5000,
        timeoutMsg: `展开 B 后 A 应保持展开: ${JSON.stringify(await expanded())}`,
      });
      // 两个文件都展开时，B 必须排在 A 的 diff 下方，不能叠在 A 的 diff 上。
      let layout: Awaited<ReturnType<typeof readLayout>> = null;
      await browser
        .waitUntil(
          async () => {
            layout = await readLayout();
            return Boolean(layout && layout.bTop >= layout.aBottom - 1);
          },
          { timeout: 3000 },
        )
        .catch(() => {
          throw new Error(`B 叠在 A 的 diff 上: ${JSON.stringify(layout)}`);
        });
      await rowA.click();
      await browser.waitUntil(async () => (await expanded()).join() === "false,true", {
        timeout: 5000,
        timeoutMsg: `收起 A 不应影响 B: ${JSON.stringify(await expanded())}`,
      });
    } finally {
      await Promise.all(names.map((name) => rm(join(DEFAULT_WORKSPACE, name), { force: true })));
    }
  });

  it("冲突文件按 HEAD 到工作目录显示标准 diff 与行数", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    const run = promisify(execFile);
    const git = async (...args: string[]) =>
      run("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@example.com", ...args], {
        cwd: DEFAULT_WORKSPACE,
      });
    const name = "conflict-review.txt";
    const writeBlob = async (content: string) => {
      const blobFile = join(await mkdtemp(join(tmpdir(), "conflict-blob-")), "blob");
      await writeFile(blobFile, content);
      return (await git("hash-object", "-w", blobFile)).stdout.trim();
    };
    let committed = false;
    try {
      await writeFile(join(DEFAULT_WORKSPACE, name), "a\nB1\nc\n");
      await git("add", "--", name);
      await git("commit", "-q", "-m", "test: conflict ours", "--", name);
      committed = true;
      // 直接写入 1/2/3 三个 stage：工作区已有其他暂存改动时 git merge 会拒绝执行。
      const [base, ours, theirs] = await Promise.all([
        writeBlob("a\nb\nc\n"),
        writeBlob("a\nB1\nc\n"),
        writeBlob("a\nB2\nc\n"),
      ]);
      const child = execFile("git", ["update-index", "--index-info"], { cwd: DEFAULT_WORKSPACE });
      const done = new Promise<void>((resolve, reject) =>
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`)))),
      );
      child.stdin?.end(
        `0 ${"0".repeat(40)}\t${name}\n100644 ${base} 1\t${name}\n100644 ${ours} 2\t${name}\n100644 ${theirs} 3\t${name}\n`,
      );
      await done;
      // 已手动解决冲突标记，但还没有 git add：status 仍是 UU。
      await writeFile(join(DEFAULT_WORKSPACE, name), "a\nB1\nB2\nc\n");
      expect((await git("status", "--porcelain", "--", name)).stdout).toMatch(/^UU /u);

      await selectV4TaskById(PROVIDER_READINESS_HISTORY_SESSION_ID);
      await openGitPane();
      const pane = $('[role="tabpanel"][data-state="active"] [data-testid="git-pane"]');
      const refresh = await findButtonByLabels(pane, ["Refresh", "刷新"]);
      if (!refresh) throw new Error("Review 缺少刷新按钮");
      await refresh.click();
      await selectGitSource(pane, UNSTAGED_LABELS);
      const fileRow = pane.$(`button[aria-expanded]*=${name}`);
      await fileRow.waitForClickable({ timeout: 15000 });
      // 原来冲突文件固定显示 +0 -0。
      await browser.waitUntil(async () => (await fileRow.getText()).includes("+1"), {
        timeout: 15000,
        timeoutMsg: "冲突文件行数应按 HEAD 到工作目录统计",
      });
      await fileRow.click();
      let previewText = "";
      await browser.waitUntil(
        async () => {
          previewText = await browser.execute(() => {
            const readText = (root: Element | ShadowRoot): string =>
              (root.textContent ?? "") +
              Array.from(root.querySelectorAll("*"))
                .map((node) => (node.shadowRoot ? readText(node.shadowRoot) : ""))
                .join("");
            const activePane = document.querySelector(
              '[role="tabpanel"][data-state="active"] [data-testid="git-pane"]',
            );
            return activePane ? readText(activePane) : "";
          });
          return previewText.includes("B2");
        },
        { timeout: 15000, timeoutMsg: "冲突文件展开后应显示工作目录内容" },
      );
      // 原来 `diff --cc` 合并格式被当作元信息原样显示。
      expect(previewText).not.toContain("diff --cc");
      expect(previewText).not.toContain("@@@");
    } finally {
      await git("rm", "-q", "--cached", "-f", "--ignore-unmatch", "--", name).catch(
        () => undefined,
      );
      if (committed) await git("reset", "-q", "--soft", "HEAD~1");
      await rm(join(DEFAULT_WORKSPACE, name), { force: true });
    }
  });

  it("仓库子目录 workspace 的分支对比不被仓库其他目录的改动挤掉", async function () {
    this.timeout(CASE_TIMEOUT_MS * 2);
    // 目录名按字典序排列：仓库根目录的噪音排在前面，子目录 workspace 的改动排在截断点之后。
    // 原来先对整个仓库读 numstat 再按子目录过滤：输出被根目录噪音占满，子目录文件丢失。
    await expectSubdirBranchScope({
      noiseName: "aa-scope-noise",
      workspaceName: "zz-scope-workspace",
      remoteName: "scope-e2e",
    });
  });

  it("目录名含通配符的子目录 workspace 不匹配同级目录", async function () {
    if (process.platform === "win32") {
      // 跳过原因：Windows 文件名不允许 `*`、`?`，这个越界场景在 Windows 上不存在。
      // `[` 在 Windows 上允许，但 Git 用 `[1]` 匹配时要求后续路径一致，不会越界到同级目录。
      this.skip();
    }
    this.timeout(CASE_TIMEOUT_MS * 2);
    // Git pathspec 默认按通配解释：`zz-glob-ws*` 会匹配同级的 `zz-glob-wsx/`，
    // 同级目录的记录占满输出预算并计入总数，界面错误地提示截断。
    await expectSubdirBranchScope({
      noiseName: "zz-glob-wsx",
      workspaceName: "zz-glob-ws*",
      remoteName: "glob-e2e",
    });
  });
});

/**
 * 在默认仓库里提交一个大噪音目录（6000 个文件，numstat 约 660 KB，超过 512 KB 上限）和一个
 * 子目录 workspace（1 个文件），把子目录建成项目后检查 Review 的“全部分支更改”只包含子目录。
 */
async function expectSubdirBranchScope(options: {
  noiseName: string;
  workspaceName: string;
  remoteName: string;
}) {
  const git = async (...args: string[]) =>
    promisify(execFile)(
      "git",
      ["-c", "user.name=E2E", "-c", "user.email=e2e@example.com", ...args],
      {
        cwd: DEFAULT_WORKSPACE,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  const remote = await mkdtemp(join(tmpdir(), `branch-${options.remoteName}-`));
  const noiseDir = join(DEFAULT_WORKSPACE, options.noiseName);
  const workspaceDir = join(DEFAULT_WORKSPACE, options.workspaceName);
  const target = "scope-target.txt";
  // git 命令用字面 pathspec，避免夹具自身也被 `*` 通配误伤。
  const literal = (name: string) => `:(top,literal)${name}`;
  let committed = false;
  try {
    await git("init", "--bare", "-q", remote);
    await git("remote", "add", options.remoteName, remote);
    await git("commit", "--allow-empty", "--only", "-q", "-m", "test: scope baseline");
    await git("push", "-q", "--set-upstream", options.remoteName, "HEAD:main");
    await mkdir(noiseDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    const padding = "x".repeat(72);
    for (let start = 0; start < 6000; start += 500) {
      await Promise.all(
        Array.from({ length: 500 }, (_, offset) =>
          writeFile(
            join(noiseDir, `${padding}-${String(start + offset).padStart(5, "0")}.txt`),
            "x\n",
          ),
        ),
      );
    }
    await writeFile(join(workspaceDir, target), "scoped line\n");
    const fixturePaths = [literal(options.noiseName), literal(options.workspaceName)];
    await git("add", "--", ...fixturePaths);
    await git("commit", "-q", "-m", "test: scope fixture", "--", ...fixturePaths);
    committed = true;

    // 把仓库子目录建成独立项目；只替换系统选目录弹窗，其余走真实链路。
    await $('[data-testid="project-section"]').moveTo();
    await $(`[data-testid="${TID_VIRTUAL_PROJECT_ADD}"]`).click();
    // 侧栏按目录名定位项目行，项目名需与子目录名一致。
    await $('[data-testid="virtual-project-name"]').setValue(options.workspaceName);
    await selectNativeProjectDirectories([workspaceDir]);
    await $('[data-testid="virtual-project-save"]').click();
    const trust = $('[data-testid="project-folder-trust-confirm"]');
    await browser.waitUntil(
      async () =>
        (await trust.isDisplayed()) ||
        !(await $('[data-testid="virtual-project-save"]').isExisting()),
      { timeout: 10000, timeoutMsg: "保存项目后应关闭弹窗或要求信任目录" },
    );
    if (await trust.isDisplayed()) await trust.click();
    await $('[data-testid="virtual-project-save"]').waitForExist({ reverse: true });
    await startDraftFromProject(workspaceDir);

    await openGitPane();
    const pane = $('[role="tabpanel"][data-state="active"] [data-testid="git-pane"]');
    const refresh = await findButtonByLabels(pane, ["Refresh", "刷新"]);
    if (!refresh) throw new Error("Review 缺少刷新按钮");
    await refresh.click();
    await selectGitSource(pane, BRANCH_LABELS);
    const noticeSelector = '[data-testid="git-branch-comparison-truncated"]';
    const readScopeState = async () => ({
      rows: (await pane.$$("[data-git-pane-change-virtual-row]")).length,
      notice: (await pane.$(noticeSelector).isExisting())
        ? await pane.$(noticeSelector).getText()
        : null,
      hasNoise: (await pane.getText()).includes(options.noiseName),
    });
    await browser
      .waitUntil(async () => (await pane.getText()).includes(target), { timeout: 30000 })
      .catch(async () => {
        // 区分两种失败：面板绑在子目录（rows=0 且提示截断）或绑错了仓库根（rows>0、有噪音文件）。
        throw new Error(`子目录文件缺失: ${JSON.stringify(await readScopeState())}`);
      });
    // 输出预算只花在子目录上：不出现噪音文件，也不触发截断提示。
    const state = await readScopeState();
    expect({ hasNoise: state.hasNoise, notice: state.notice }).toEqual({
      hasNoise: false,
      notice: null,
    });
  } finally {
    if (committed) await git("reset", "-q", "--mixed", "HEAD~1");
    await rm(noiseDir, { recursive: true, force: true });
    // 不删除 workspace 目录本身：它已是项目目录，Agent 进程以它为 cwd 常驻，
    // Windows 上删除进程 cwd 会 EBUSY（MR 的 Windows E2E 曾因此失败）。只清掉本用例写入的文件；
    // 空目录不会出现在 git status 里，E2E home 每轮整体重建。
    await rm(join(workspaceDir, target), { force: true });
    await git("branch", "--unset-upstream").catch(() => undefined);
    await git("remote", "remove", options.remoteName).catch(() => undefined);
    await rm(remote, { recursive: true, force: true });
  }
}

async function openGitPane() {
  if (await $('[data-testid="git-pane"]').isDisplayed()) return;
  const hasVisibleTrigger = await browser.execute(() =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-side-pane-add-tab-trigger]")).some(
      (node) =>
        node.checkVisibility({
          visibilityProperty: true,
          opacityProperty: true,
          contentVisibilityAuto: true,
        }),
    ),
  );
  if (!hasVisibleTrigger) {
    // 只点处于收起状态的开关。切到新项目的草稿时右侧面板会带动画展开，动画开始时
    // 新建标签按钮 opacity 为 0，上面的可见性判断为 false；原来不看 aria-expanded 直接点开关，
    // 会把正在展开的面板关掉，之后一直等不到按钮（mac E2E rmx70dews1kj 的失败录像可见）。
    for (const toggle of await $$('[data-testid="side-pane-toggle"][aria-expanded="false"]')) {
      if (await toggle.isDisplayed()) {
        await toggle.click();
        break;
      }
    }
    await $("[data-side-pane-add-tab-trigger]").waitForDisplayed({ timeout: 15000 });
  }
  const existingGitTab = $('[data-side-pane-tab-id="git"]');
  if (await existingGitTab.isDisplayed()) {
    await existingGitTab.click();
    await $('[data-testid="git-pane"]').waitForDisplayed();
    return;
  }
  for (const trigger of await $$("[data-side-pane-add-tab-trigger]")) {
    if (await trigger.isDisplayed()) {
      await trigger.click();
      break;
    }
  }
  // 旧 New tab 保留在 DOM 中；只能点击当前可见的 launcher，不能命中隐藏首项。
  await browser.waitUntil(
    async () => {
      if (await $('[data-testid="git-pane"]').isDisplayed()) return true;
      for (const review of await $$('[data-side-pane-open-tab-item="review"]')) {
        if (await review.isClickable()) {
          await review.click();
          return true;
        }
      }
      return false;
    },
    { timeout: 30000, timeoutMsg: "没有可点击的 Git launcher" },
  );
  await $('[data-testid="git-pane"]').waitForDisplayed();
}

async function selectGitSource(pane: ChainablePromiseElement, labels: readonly string[]) {
  await pane.$('[data-slot="select-trigger"]').click();
  const option = await browser.waitUntil(
    async () => {
      for (const candidate of await $$('[role="option"]')) {
        if (labels.includes((await candidate.getText()).trim())) return candidate;
      }
      return false;
    },
    { timeout: 5000, timeoutMsg: `来源菜单缺少选项 ${labels.join("/")}` },
  );
  await option.click();
}

async function waitForExpandedStatusPanel() {
  await openGitPane();
}

async function findButtonByLabels(root: ChainablePromiseElement, labels: readonly string[]) {
  const buttons = await root.$$("button");
  for (const button of buttons) {
    if (!(await button.isDisplayed())) continue;
    const text = (await button.getText()).trim();
    const firstLine = text.split(/\r?\n/u, 1)[0] ?? "";
    const ariaLabel = (await button.getAttribute("aria-label"))?.trim() ?? "";
    if (labels.includes(ariaLabel || firstLine)) {
      return button;
    }
  }
  return null;
}

function isGitPaneMounted() {
  return browser.execute(
    (gitPaneTestId) => Boolean(document.querySelector(`[data-testid="${gitPaneTestId}"]`)),
    TID_GIT_PANE,
  );
}

interface GitReviewSnapshot {
  rowCount: number;
  sourceLabel: string;
  text: string;
}

async function waitForGitReview() {
  let latest: GitReviewSnapshot | null = null;
  try {
    await browser.waitUntil(
      async () => {
        latest = await readGitReviewSnapshot();
        return (
          UNSTAGED_LABELS.includes(latest.sourceLabel) &&
          latest.text.includes(FILE_NAME) &&
          latest.rowCount > 0
        );
      },
      {
        timeout: 30_000,
        timeoutMsg: "SP13 Git review 没有显示 unstaged 目标文件",
      },
    );
  } catch (error) {
    latest = await readGitReviewSnapshot().catch(() => latest);
    const navigation = await browser.execute(() => {
      const bridge = window as Window & {
        __gitReviewClickTrace?: string[];
        __zcodeTabStoreE2E?: {
          getState(): { tabs: unknown[]; activeWorkspacePath: string | null };
        };
      };
      return {
        clickTrace: bridge.__gitReviewClickTrace,
        navigation: bridge.__zcodeTabStoreE2E?.getState().tabs,
        activePath: bridge.__zcodeTabStoreE2E?.getState().activeWorkspacePath,
        interfaceMode: localStorage.getItem("zcode-interface-mode"),
        sidePaneTabs: [...document.querySelectorAll("[data-side-pane-tab-id]")].map((el) => ({
          id: el.getAttribute("data-side-pane-tab-id"),
          state: el.getAttribute("data-state"),
          text: el.textContent,
        })),
      };
    });
    throw new Error(`SP13 Git review 断言失败: ${JSON.stringify({ ...latest, navigation })}`, {
      cause: error,
    });
  }
  return readGitReviewSnapshot();
}

function readGitReviewSnapshot(): Promise<GitReviewSnapshot> {
  return browser.execute((gitPaneTestId) => {
    const pane = document.querySelector<HTMLElement>(`[data-testid="${gitPaneTestId}"]`);
    const sourceTrigger = pane?.querySelector<HTMLElement>('[data-slot="select-trigger"]');
    return {
      rowCount: pane?.querySelectorAll("[data-git-pane-change-virtual-row]").length ?? 0,
      sourceLabel: sourceTrigger?.textContent?.trim() ?? "",
      text: pane?.innerText ?? "",
    };
  }, TID_GIT_PANE);
}

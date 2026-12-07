import { startDraftFromProject } from "#e2e/helpers/project-sidebar";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ServiceChannels } from "@zcode/shared";
import {
  installHandoffRpcProbe,
  callHandoffHost,
  restoreHandoffProbes,
} from "#e2e/helpers/remote-project-handoff-probe";
import { waitForControlledReplay, releaseControlledReplay } from "#e2e/helpers/controlled-replay";
// O16/ATC：运行中替换最近修改轮，空轮保留；完整重启后从持久 checkpoint 恢复。
// 子 session、版本隔离与部分失败另由 CLI 回归覆盖；手机 replayable 由 inline-layout E2E 覆盖。
import { mkdir, writeFile, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  setCurrentElectronRendererContentSize,
  restoreElectronRendererContentSize,
  clearAppData,
  pinE2ELocale,
  DEFAULT_WORKSPACE,
} from "#e2e/helpers/desktop-app";
import {
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  selectV4TaskById,
  sendV4Prompt,
  switchV4Mode,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const CASE_ROOT = join(DEFAULT_WORKSPACE, "file-summary-cold-start-e2e");
const RELATIVE_PATH = "file-summary-cold-start-e2e/summary.txt";
const FILE_PATH = join(DEFAULT_WORKSPACE, RELATIVE_PATH);
const REQUEST_MARKER = "E2E_FILE_SUMMARY_COLD_START";
const FINAL_MARKER = "E2E_FILE_SUMMARY_COLD_START_OK";

interface FileSummarySnapshot {
  expanded: boolean;
  headerText: string;
  pathVisible: boolean;
  paths: string[];
}

describe("O16 cold start 文件变更摘要", () => {
  afterEach(async () => {
    await rm(CASE_ROOT, { force: true, recursive: true });
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("运行中替换、空轮保留，完整冷启动恢复摘要并可展开文件", async function () {
    this.timeout(240000);
    await rm(CASE_ROOT, { force: true, recursive: true });
    await prepareV4ConversationE2E();
    await pinE2ELocale("zh-CN");
    // CI 默认目录位于被忽略的 E2E HOME；缺少独立仓库时会继承外层干净 detached
    // 源码仓库，提交按钮正确禁用。本地源码脏文件曾掩盖该夹具缺失。
    await promisify(execFile)("git", ["init", "-b", "main", DEFAULT_WORKSPACE]);
    await switchV4Mode("yolo");
    await mkdir(CASE_ROOT, { recursive: true });
    await writeFile(join(CASE_ROOT, "external.txt"), "external change\n");

    const prompt = `${REQUEST_MARKER}: create ${RELATIVE_PATH} with the requested fixture content.`;
    await sendV4Prompt(prompt);
    await waitForControlledReplay("file-summary-cold-start-final");
    await browser.$('[data-status-capsule="git"]').waitForDisplayed();
    expect((await getV4PaneSnapshot()).canStop).toBe(true);
    // checkpoint 已落盘且胶囊可见，但当前轮仍运行，消息内摘要必须等待终态。
    expect(await readFileSummary()).toBeNull();
    await releaseControlledReplay("file-summary-cold-start-final");
    await waitForV4TimelineContaining(FINAL_MARKER, 90000);
    await waitForFileContent("cold-summary-line-1\ncold-summary-line-2\n");
    await waitForV4Pane(
      (snapshot) => !snapshot.canStop,
      "文件摘要 cold-start case 完成后没有回到 idle",
      60000,
    );

    const liveSummary = await waitForFileSummary();
    expect(liveSummary.headerText).toMatch(/1 (file changed|个文件已更改)/);
    expect(liveSummary.headerText).toContain("+2");
    expect(liveSummary.headerText).toContain("-0");

    const readChanges = () =>
      browser.execute(
        () => document.querySelector('[data-status-capsule="git"]')?.textContent ?? null,
      );
    await browser.waitUntil(async () => Boolean(await readChanges()), { timeout: 30000 });
    await sendV4Prompt("E2E_ATC_NEXT: create next.txt.");
    await waitForControlledReplay("atc-next-final");
    await browser.$('[data-status-capsule="git"]').click();
    const files = await browser.$('[data-testid="status-git-files"]');
    await browser.waitUntil(async () => (await files.getText()).includes("next.txt"), {
      timeout: 30000,
    });
    expect(await files.getText()).not.toContain("summary.txt");
    expect(await files.getText()).not.toContain("external.txt");
    // 新轮运行不能隐藏上一轮已完成的摘要，也不能提前新增当前轮摘要。
    expect(await readFileSummary()).toEqual(liveSummary);
    await releaseControlledReplay("atc-next-final");
    await waitForV4TimelineContaining("E2E_ATC_NEXT_OK", 60000);
    await browser.$('[data-status-capsule="git"]').click();
    await waitForV4Pane((s) => !s.canStop, "新修改轮未完成", 60000);
    const liveChanges = await readChanges();
    await sendV4Prompt("E2E_ATC_NO_CHANGES: explain only, do not modify files.");
    await waitForV4TimelineContaining("E2E_ATC_NO_CHANGES_OK", 60000);
    expect(await readChanges()).toBe(liveChanges);
    const sessionId = (await getV4PaneSnapshot()).sessionId;
    if (!sessionId || sessionId === "draft") {
      throw new Error(`文件摘要 case 没有真实 sessionId: ${sessionId ?? "null"}`);
    }

    // 修复原因：renderer reload 仍可能复用 CLI 内存事件，无法复现本 bug；reloadSession
    // 会同时重启 Electron、Host 与 CLI，强制摘要只从 transcript + workspace checkpoint 恢复。
    await reloadAppAndRestoreV4Session(sessionId);
    await waitForV4TimelineContaining(FINAL_MARKER, 60000);

    await browser.waitUntil(async () => (await readChanges()) === liveChanges, { timeout: 30000 });
    const capsule = await browser.$('[data-status-capsule="git"]');
    await capsule.click();
    const heading = browser.$('[data-testid="status-git-heading"]');
    expect(await heading.$('[data-testid="status-git-view-all"]').isExisting()).toBe(true);
    expect(await browser.$('[data-testid="status-git-repository-trigger"]').isExisting()).toBe(
      false,
    );
    const git = browser.$('[data-testid="status-git-repositories"]');
    await git.$('[data-testid="workspace-git-branch"] button').waitForClickable();
    await git.$('[data-testid="workspace-git-branch"] button').click();
    await browser.$("[cmdk-input]").waitForDisplayed();
    await browser.keys("Escape");
    expect(await git.isDisplayed()).toBe(true);
    const repositoryRoot = await promisify(execFile)("git", ["rev-parse", "--show-toplevel"], {
      cwd: DEFAULT_WORKSPACE,
    });
    expect(await realpath(repositoryRoot.stdout.trim())).toBe(await realpath(DEFAULT_WORKSPACE));
    const commitTrigger = git.$('[data-testid="git-action-trigger"]');
    await commitTrigger.waitForClickable();
    await commitTrigger.click();
    await browser.$('[data-testid="git-commit-dialog"]').waitForDisplayed();
    await browser.$('[data-status-capsule-content="git"]').waitForExist({ reverse: true });
    await browser.keys("Escape");
    await browser.$('[data-testid="git-commit-dialog"]').waitForExist({ reverse: true });
    expect(await browser.$('[data-status-capsule-content="git"]').isExisting()).toBe(false);
    expect(await readChanges()).toBe(liveChanges);
    await capsule.click();
    await browser.$('[data-testid="status-git-view-all"]').click();
    const review = await browser.$('[data-testid="git-pane"][data-review-source="agent-turn"]');
    await review.waitForDisplayed();
    expect(await browser.$("[data-side-pane-tab-id][data-active]").getText()).toMatch(
      /Git changes|Git 变更/u,
    );
    expect(await review.getText()).not.toContain("external.txt");
    expect(await review.$('[role="combobox"]').getText()).toMatch(/Last turn|上一轮/);
    const reviewTabId = await $("[data-side-pane-tab-id][data-active]").getAttribute(
      "data-side-pane-tab-id",
    );
    await capsule.click();
    await browser.$('[data-testid="status-git-view-all"]').click();
    expect(
      await $("[data-side-pane-tab-id][data-active]").getAttribute("data-side-pane-tab-id"),
    ).toBe(reviewTabId);
    // 普通来源下拉也必须读到同一份轮次数据，不能只有 View all 入口注入后才能展示。
    await browser.$('[data-testid="git-pane"] [role="combobox"]').click();
    await browser.$('[role="option"][data-state="unchecked"]').click();
    await browser.$('[data-testid="git-pane"] [role="combobox"]').click();
    const selectedLastTurn = await browser.execute(() => {
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (node) => /Last turn|上一轮/u.test(node.textContent ?? ""),
      );
      option?.click();
      return Boolean(option);
    });
    expect(selectedLastTurn).toBe(true);
    await review.$("[data-git-pane-change-virtual-row]").waitForExist();
    await browser.execute(() => {
      const pane = document.querySelector('[data-testid="git-pane"]');
      const refresh = Array.from(pane?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
        (button) => /^(Refresh|刷新)$/u.test(button.textContent?.trim() ?? ""),
      );
      if (!refresh) throw new Error("Review 刷新入口缺失");
      refresh.click();
    });
    await review.$("[data-git-pane-change-virtual-row]").waitForExist();
    const file = await review.$("[data-git-pane-change-virtual-row] button");
    await file.click();
    await browser.waitUntil(async () => (await review.getText()).includes("next-line"), {
      timeout: 30000,
      timeoutMsg: "轮次 Review 未展示保存的 Diff",
    });
    const coldSummary = await waitForFileSummary();
    expect(coldSummary.headerText).toBe(liveSummary.headerText);
    expect(coldSummary.expanded).toBe(false);

    await expandFileSummary();
    const expandedSummary = await waitForFileSummary(true);
    expect(expandedSummary.pathVisible).toBe(true);
    expect(expandedSummary.headerText).toBe(liveSummary.headerText);
    expect((await getV4PaneSnapshot()).sessionId).toBe(sessionId);
    await verifyLastTurnSessionIsolation(sessionId);
    await verifyRepositoryHoverRoundTrip(sessionId!);
  });
});

async function waitForFileContent(expected: string) {
  await browser.waitUntil(
    async () => (await readFile(FILE_PATH, "utf8").catch(() => "")) === expected,
    {
      timeout: 60000,
      timeoutMsg: `${FILE_PATH} 没有收敛到期望内容`,
    },
  );
}

async function waitForFileSummary(expectExpanded = false): Promise<FileSummarySnapshot> {
  let latest: FileSummarySnapshot | null = null;
  await browser
    .waitUntil(
      async () => {
        latest = await readFileSummary();
        return Boolean(
          latest && latest.expanded === expectExpanded && (!expectExpanded || latest.pathVisible),
        );
      },
      {
        timeout: 30000,
        timeoutMsg: expectExpanded
          ? `文件摘要展开后没有显示 ${RELATIVE_PATH}`
          : "没有找到已完成轮次的文件变更摘要卡片",
      },
    )
    .catch((error: unknown) => {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; snapshot=${JSON.stringify(latest)}`,
      );
    });
  if (!latest) throw new Error("文件变更摘要快照为空");
  return latest;
}

function readFileSummary(): Promise<FileSummarySnapshot | null> {
  return browser.execute((relativePath) => {
    const expandLabels = new Set(["Expand changed files", "展开已更改文件"]);
    const collapseLabels = new Set(["Collapse changed files", "收起已更改文件"]);
    const header = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => {
        const label = button.getAttribute("aria-label") ?? "";
        return expandLabels.has(label) || collapseLabels.has(label);
      },
    );
    if (!header) return null;
    const card = header.parentElement?.parentElement;
    const label = header.getAttribute("aria-label") ?? "";
    const paths = card
      ? Array.from(card.querySelectorAll<HTMLElement>("[title]")).map(
          (element) => element.getAttribute("title") ?? "",
        )
      : [];
    return {
      expanded: collapseLabels.has(label),
      headerText: (header.innerText ?? "").replace(/\u00a0/g, " ").trim(),
      // FileDisplayInline 会把目录与文件名拆成两个文本节点，不能用连续 innerText
      // 匹配相对路径；详情行的 title 保留完整路径，正好能证明明细查询已返回目标文件。
      // Windows title 保留原始反斜杠；直接匹配 POSIX fixture 会把已恢复明细误判为缺失。
      pathVisible: paths.some((path) => path.replaceAll("\\", "/").endsWith(relativePath)),
      paths,
    };
  }, RELATIVE_PATH);
}

async function expandFileSummary() {
  const clicked = await browser.execute(() => {
    const labels = new Set(["Expand changed files", "展开已更改文件"]);
    const header = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => labels.has(button.getAttribute("aria-label") ?? ""),
    );
    header?.click();
    return Boolean(header);
  });
  expect(clicked).toBe(true);
}

async function reloadAppAndRestoreV4Session(sessionId: string) {
  await browser.reloadSession();
  await waitForRendererAfterReloadSession();
  // reloadSession 后 Electron service bridge 可能晚于 renderer DOM 恢复；这里的产品证据
  // 只依赖 renderer → Host → CLI 链路，直接等待任务项可点击可避免 bridge 重连假失败。
  await selectV4TaskById(sessionId);
  await waitForV4Pane(
    (snapshot) => snapshot.sessionId === sessionId,
    `CLI cold restart 后没有恢复 session ${sessionId}`,
    60000,
  );
}

async function waitForRendererAfterReloadSession() {
  await browser.waitUntil(
    async () => {
      try {
        const puppeteer = await browser.getPuppeteer();
        const rendererTarget = puppeteer
          .targets()
          .filter((target) => isRendererUrl(target.url()))
          .at(-1);
        const targetId = rendererTarget
          ? ((rendererTarget as unknown as { _targetId?: string })._targetId ?? null)
          : null;
        if (!targetId) return false;
        await browser.switchToWindow(targetId);
        return true;
      } catch {
        // reloadSession 后旧 CDP websocket 会短暂断开，等待新 renderer target 即可。
        return false;
      }
    },
    {
      timeout: 30000,
      interval: 250,
      timeoutMsg: "CLI cold restart 后没有找到 renderer target",
    },
  );
}

function isRendererUrl(url: string) {
  try {
    return new URL(url).pathname.endsWith("/renderer/index.html");
  } catch {
    return false;
  }
}

async function verifyRepositoryHoverRoundTrip(sessionId: string) {
  const beta = join(CASE_ROOT, "workspace-beta");
  await mkdir(beta, { recursive: true });
  await promisify(execFile)("git", ["init", beta]);
  await installHandoffRpcProbe();
  try {
    const project = await callHandoffHost<{ id: string }>(ServiceChannels.Project, "saveProject", [
      { name: "E2E_HOVER_ALPHA_BETA", roots: [DEFAULT_WORKSPACE, beta] },
    ]);
    await callHandoffHost(ServiceChannels.Project, "moveTask", [
      { task: { workspacePath: DEFAULT_WORKSPACE, taskId: sessionId }, projectId: project.id },
    ]);
  } finally {
    await restoreHandoffProbes();
  }
  // 重新选择任务从真实 Host 读取新目录；不注入 renderer 的目录或菜单状态。
  await browser.refresh();
  await selectV4TaskById(sessionId);
  const appearance = await browser.execute(() =>
    (window as Window & { __testActions?: { getTheme(): string } }).__testActions!.getTheme(),
  );
  const windowSize = await setCurrentElectronRendererContentSize(1400, 900);
  const minimum = await browser.electron.execute((electron, id) => {
    const win = electron.BrowserWindow.fromId(id)!;
    const original = win.getMinimumSize();
    win.setMinimumSize(320, 400);
    return original;
  }, windowSize.windowId);
  try {
    for (const theme of ["zai-light", "zai-dark"]) {
      for (const width of [1400, 1000, 600]) {
        await setCurrentElectronRendererContentSize(width, 900);
        await browser.execute(
          (value) =>
            (
              window as Window & { __testActions?: { setTheme(value: string): void } }
            ).__testActions!.setTheme(value),
          theme,
        );
        await browser.$('[data-status-capsule="git"]').click();
        await browser.waitUntil(
          async () =>
            (await browser.$$('[data-testid="status-git-repository-trigger"]').length) === 2,
          { timeout: 15000, timeoutMsg: "多仓库目录查询没有完成" },
        );
        // 文件详情与入场动画会改变浮层高度；在真实布局就绪后再取鼠标轨迹坐标。
        await browser.$('[data-testid="status-git-files"] button').waitForDisplayed();
        await browser.waitUntil(() =>
          browser.execute(() =>
            document
              .querySelector('[data-status-capsule-content="git"]')!
              .getAnimations()
              .every((animation) => animation.playState !== "running"),
          ),
        );
        if (width === 600) {
          for (const index of [0, 1, 0]) {
            const row = (await browser.$$('[data-testid="status-git-repository-trigger"]'))[index]!;
            const path = await row.getAttribute("title");
            await row.moveTo();
            expect(await browser.$('[data-testid="status-git-repository-menu"]').isExisting()).toBe(
              false,
            );
            await row.click();
            const inline = browser.$('[data-testid="status-git-repository-inline"]');
            await inline.waitForDisplayed();
            expect(
              await inline
                .$('[data-testid="workspace-git-directory"]')
                .getAttribute("data-directory-path"),
            ).toBe(path);
            expect(
              await browser.$('[data-testid="status-git-repository-trigger"]').isExisting(),
            ).toBe(false);
            expect(await browser.$('[data-testid="status-git-heading"]').isExisting()).toBe(false);
            await inline.moveTo();
            expect(
              await inline
                .$('[data-testid="workspace-git-directory"]')
                .getAttribute("data-directory-path"),
            ).toBe(path);
            await browser.saveScreenshot(
              join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `CG05-inline-${theme}-${index}.png`),
            );
            await browser.$('[data-testid="status-git-repository-back"]').click();
            await browser.$('[data-testid="status-git-heading"]').waitForDisplayed();
            expect(await browser.execute(() => document.activeElement?.getAttribute("title"))).toBe(
              path,
            );
          }
          await closeGitCapsuleWithEscape();
          continue;
        }
        const rows = await browser.$$('[data-testid="status-git-repository-trigger"]');
        expect(rows.length).toBe(2);
        let previous: { x: number; y: number } | undefined;
        for (const index of [0, 1, 0, 1, 0]) {
          const row = rows[index]!;
          const location = await row.getLocation();
          const size = await row.getSize();
          const target = { x: location.x + size.width / 2, y: location.y + size.height / 2 };
          for (let step = 1; step <= 20; step++) {
            const from = previous ?? target;
            await browser.performActions([
              {
                type: "pointer",
                id: "repository-hover-path",
                parameters: { pointerType: "mouse" },
                actions: [
                  {
                    type: "pointerMove",
                    origin: "viewport",
                    x: Math.round(
                      from.x +
                        ((target.x - from.x) * step) / 20 +
                        Math.sin((Math.PI * step) / 20) * 12,
                    ),
                    y: Math.round(from.y + ((target.y - from.y) * step) / 20),
                    duration: previous ? 16 : 0,
                  },
                ],
              },
            ]);
          }
          try {
            await browser.waitUntil(async () => (await row.getAttribute("data-state")) === "open", {
              timeout: 3000,
              timeoutMsg: `hover 往返没有切到仓库 ${index}`,
            });
          } catch (error) {
            await browser.saveScreenshot(
              join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `CG05-failure-${width}-${index}.png`),
            );
            const state = await browser.execute(
              ({ x, y }) => ({
                hit: document.elementFromPoint(x, y)?.outerHTML.slice(0, 400),
                elements: Array.from(
                  document.querySelectorAll(
                    '[data-testid="status-git-repository-trigger"],[data-testid="status-git-repository-menu"]',
                  ),
                ).map((e) => ({
                  state: e.getAttribute("data-state"),
                  side: e.getAttribute("data-side"),
                  rect: e.getBoundingClientRect().toJSON(),
                })),
              }),
              target,
            );
            throw new Error(`${String(error)}: ${JSON.stringify(state)}`);
          }
          expect(await browser.$$('[data-testid="status-git-repository-menu"]').length).toBe(1);
          previous = target;
        }
        await browser
          .$('[data-testid="status-git-repository-menu"] [data-testid="workspace-git-branch"]')
          .waitForDisplayed({ timeout: 15000 });
        await assertRepositoryMenuLayout();
        await browser.saveScreenshot(
          join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `CG05-hover-${theme}-${width}.png`),
        );
        // 与进入保持同一条逐点轨迹；瞬移会把远处坐标当成 pointerleave 的通道起点。
        for (let step = 1; step <= 20; step++) {
          await browser.performActions([
            {
              type: "pointer",
              id: "repository-hover-path",
              parameters: { pointerType: "mouse" },
              actions: [
                {
                  type: "pointerMove",
                  origin: "viewport",
                  x: Math.round(previous!.x + ((50 - previous!.x) * step) / 20),
                  y: Math.round(previous!.y + ((400 - previous!.y) * step) / 20),
                  duration: 16,
                },
              ],
            },
          ]);
        }
        await browser
          .$('[data-testid="status-git-repository-menu"]')
          .waitForExist({ reverse: true });

        if (width === 1000) {
          const row = (await browser.$$('[data-testid="status-git-repository-trigger"]'))[0]!;
          const path = await row.getAttribute("title");
          await row.click();
          await browser.$('[data-testid="status-git-repository-menu"]').waitForDisplayed();
          await setCurrentElectronRendererContentSize(600, 900);
          const inline = browser.$('[data-testid="status-git-repository-inline"]');
          await inline.waitForDisplayed();
          expect(
            await inline
              .$('[data-testid="workspace-git-directory"]')
              .getAttribute("data-directory-path"),
          ).toBe(path);
          expect(await browser.$('[data-testid="status-git-repository-menu"]').isExisting()).toBe(
            false,
          );
          await browser.$('[data-testid="status-git-repository-back"]').click();
          await browser.$('[data-testid="status-git-heading"]').waitForDisplayed();
        }
        await closeGitCapsuleWithEscape();
      }
    }
  } finally {
    await browser.electron.execute(
      (electron, id, min) => electron.BrowserWindow.fromId(id)?.setMinimumSize(min[0]!, min[1]!),
      windowSize.windowId,
      minimum,
    );
    await restoreElectronRendererContentSize(windowSize);
    await browser.releaseActions();
    await browser.execute(
      (value) =>
        (
          window as Window & { __testActions?: { setTheme(value: string): void } }
        ).__testActions!.setTheme(value),
      appearance,
    );
  }
}

async function assertRepositoryMenuLayout() {
  const layout = await browser.execute(() => {
    const parent = document.querySelector<HTMLElement>('[data-status-capsule-content="git"]')!;
    const menu = document.querySelector<HTMLElement>('[data-testid="status-git-repository-menu"]')!;
    const row = parent.querySelector<HTMLElement>('[data-testid="status-git-repository-trigger"]')!;
    const file = parent.querySelector<HTMLElement>('[data-testid="status-git-files"] button img')!;
    const group = parent.querySelector<HTMLElement>('[data-testid="status-git-repositories"]')!;
    const p = parent.getBoundingClientRect(),
      m = menu.getBoundingClientRect();
    const side = menu.dataset.side;
    return {
      side,
      gap:
        side === "right"
          ? m.left - p.right
          : side === "left"
            ? p.left - m.right
            : side === "top"
              ? p.top - m.bottom
              : m.top - p.bottom,
      inside:
        m.left >= 11 && m.right <= innerWidth - 11 && m.top >= 11 && m.bottom <= innerHeight - 11,
      textDelta:
        file.nextElementSibling!.getBoundingClientRect().left -
        row.querySelector("span")!.getBoundingClientRect().left,
      separatorGap: row.getBoundingClientRect().top - group.getBoundingClientRect().top,
      arrowRightDelta:
        parent.querySelector('[data-testid="status-git-view-all"] svg')!.getBoundingClientRect()
          .right - row.querySelector("svg:last-child")!.getBoundingClientRect().right,
      groupBottom: getComputedStyle(menu.querySelector('[data-testid="workspace-git-directory"]')!)
        .paddingBottom,
      arrowWidth: parent
        .querySelector('[data-testid="status-git-view-all"] svg')!
        .getBoundingClientRect().width,
      viewAllPadding: parseFloat(
        getComputedStyle(parent.querySelector('[data-testid="status-git-view-all"]')!).paddingLeft,
      ),
    };
  });
  expect(layout.gap).toBeGreaterThanOrEqual(3);
  expect(layout.inside).toBe(true);
  expect(Math.abs(layout.textDelta)).toBeLessThanOrEqual(1);
  expect(layout.separatorGap).toBeGreaterThanOrEqual(8);
  expect(layout.viewAllPadding).toBe(8);
  expect(layout.arrowWidth).toBe(16);
  expect(layout.groupBottom).toBe("0px");
  expect(Math.abs(layout.arrowRightDelta)).toBeLessThanOrEqual(1);
}

async function verifyLastTurnSessionIsolation(sessionA: string) {
  // 必须通过普通 Git launcher 创建工作区标签；View all 的显式会话来源不能覆盖此缺陷。
  const tab = browser.$('[data-side-pane-tab-id="git"]');
  if (await tab.isExisting()) await tab.$("button").click();
  // CI 中文界面的按钮文案不同，展开状态必须读 aria-expanded。
  // 关闭最后一个标签后会补建 New tab；等待实际入口，不能在过渡帧盲点开关将侧栏收起。
  await browser.waitUntil(
    () =>
      browser.execute(() => {
        const visible = (selector: string) =>
          Array.from(document.querySelectorAll<HTMLElement>(selector)).find((node) =>
            node.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
          );
        if (visible('[data-side-pane-open-tab-item="review"]')) return true;
        const expand = visible('[data-testid="side-pane-toggle"][aria-expanded="false"]');
        if (expand) expand.click();
        else visible("[data-side-pane-add-tab-trigger]")?.click();
        return false;
      }),
    { timeout: 15000, timeoutMsg: "没有可见的 Git launcher" },
  );
  await browser.waitUntil(
    async () => {
      for (const entry of await browser.$$('[data-side-pane-open-tab-item="review"]')) {
        if (await entry.isClickable()) {
          await entry.click();
          return true;
        }
      }
      return false;
    },
    { timeout: 15000, timeoutMsg: "没有可点击的 Git launcher" },
  );
  const pane = browser.$('[data-testid="git-pane"]');
  await pane.waitForDisplayed();
  await pane.$('[role="combobox"]').click();
  // 下拉项按可见文案选择，保留真实入口，不向面板注入 reviewSource。
  await browser.execute(() => {
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (node) => /Last turn|上一轮/u.test(node.textContent ?? ""),
    );
    if (!option) throw new Error("Last turn option missing");
    option.click();
  });
  await expectLastTurnFile("next.txt", "other.txt", "next-line");
  await startDraftFromProject(DEFAULT_WORKSPACE);
  await waitForV4Pane((state) => state.sessionId === "draft", "项目新任务未进入草稿");
  await switchV4Mode("yolo");
  await sendV4Prompt("E2E_ATC_OTHER: create other.txt in this session.");
  await waitForV4TimelineContaining("E2E_ATC_OTHER_OK", 60000);
  await waitForV4Pane((state) => !state.canStop, "第二会话未完成");
  const sessionB = (await getV4PaneSnapshot()).sessionId!;
  expect(sessionB).not.toBe(sessionA);

  await expectLastTurnFile("other.txt", "next.txt", "other-line");
  await selectV4TaskById(sessionA);
  await expectLastTurnFile("next.txt", "other.txt", "next-line");
  await selectV4TaskById(sessionB);
  await expectLastTurnFile("other.txt", "next.txt", "other-line");
  await selectV4TaskById(sessionA);
}

async function expectLastTurnFile(file: string, excluded: string, patch: string) {
  const readPane = async () => {
    // 会话切换会重挂面板，不能缓存句柄；WebDriver 可读取 DiffViewer 的 Shadow DOM 文本。
    for (const pane of await browser.$$('[data-testid="git-pane"]')) {
      if (await pane.isDisplayed()) return pane.getText();
    }
    // 新建会话会收起侧栏；通过真实展开入口恢复后再断言该会话的 Last turn。
    await browser.execute(() => {
      const expand = Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="side-pane-toggle"][aria-expanded="false"]',
        ),
      ).find((node) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
      expand?.click();
    });
    return "";
  };
  await browser.waitUntil(async () => (await readPane()).includes(file), {
    timeout: 15000,
    timeoutMsg: `Last turn 未切换到 ${file}`,
  });
  expect(await readPane()).not.toContain(excluded);
  await browser.execute(() => {
    const pane = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="git-pane"]'),
    ).find((node) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
    pane
      ?.querySelector<HTMLElement>(
        '[data-git-pane-change-virtual-row] button[aria-expanded="false"]',
      )
      ?.click();
  });
  await browser.waitUntil(async () => (await readPane()).includes(patch), {
    timeout: 15000,
    timeoutMsg: `Last turn 未显示 ${file} 保存的 patch`,
  });
}

async function closeGitCapsuleWithEscape() {
  // 真实回放中复制按钮的 tooltip 可位于最上层；Escape 先关闭它，再关闭胶囊。
  // 按已观察到的层级断言，不盲目重复按键或延长浮层等待。
  const tooltip = browser.$('[role="tooltip"]');
  if (await tooltip.isExisting()) {
    await browser.keys("Escape");
    await tooltip.waitForExist({ reverse: true });
  }
  await browser.keys("Escape");
  await browser.$('[data-status-capsule-content="git"]').waitForExist({ reverse: true });
}

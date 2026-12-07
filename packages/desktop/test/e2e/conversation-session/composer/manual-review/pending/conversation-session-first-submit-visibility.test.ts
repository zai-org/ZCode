import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import {
  TID_COMPOSER_WORKSPACE_TRIGGER,
  TID_V4_SESSION_PANE,
  testId,
} from "@zcode/shared/test-ids";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  startNewV4Draft,
  V4_MAIN_PANE_ID,
  waitForV4UserMessageContaining,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

describe("草稿首发列表与详情同步", () => {
  let prepared = false;
  for (const scope of ["global", "project"] as const) {
    it(`FSV05：${scope} 首次详情帧已有同一个选中的侧栏任务`, async function () {
      this.timeout(150_000);
      if (scope === "global") {
        await prepareV4ConversationE2E();
        prepared = true;
        // 通用准备固定在 fixture 项目；FSV05 的全局分支必须实际点击全局新建。
        await startNewV4Draft();
      }
      // 展开所属项目；折叠偏好不是本用例要改变的创建语义。
      const project = $('[data-project-name="ZCodeProject"]');
      let expectedProjectId: string | null = null;
      if (scope === "project") {
        await project.waitForDisplayed();
        expectedProjectId = await project.getAttribute("data-project-id");
        const trigger = project.$('[data-testid="virtual-project-toggle"]');
        if ((await trigger.getAttribute("aria-expanded")) === "false") await trigger.click();
        await trigger.moveTo();
        await project.$('[data-testid="virtual-project-create-task"]').click();
        await browser.waitUntil(
          async () =>
            (await $(
              `[data-testid="${testId(TID_V4_SESSION_PANE, V4_MAIN_PANE_ID)}"]`,
            ).getAttribute("data-session-id")) === "draft",
        );
      }
      const paneId = testId(TID_V4_SESSION_PANE, V4_MAIN_PANE_ID);
      await browser.execute((id) => {
        const before = new Set(
          [...document.querySelectorAll('[data-testid^="task-item-"]')].map((row) =>
            row.getAttribute("data-testid"),
          ),
        );
        const state = {
          done: false,
          frames: [] as Array<{
            sessionId: string;
            row: boolean;
            selected: boolean;
            newRows: number;
          }>,
        };
        (window as typeof window & { __firstSubmitEvidence?: typeof state }).__firstSubmitEvidence =
          state;
        const sample = () => {
          const sessionId =
            document.querySelector(`[data-testid="${id}"]`)?.getAttribute("data-session-id") ??
            "draft";
          const row = document.querySelector<HTMLElement>(`[data-testid="task-item-${sessionId}"]`);
          state.frames.push({
            sessionId,
            row: Boolean(row && row.getBoundingClientRect().height > 0),
            newRows: [...document.querySelectorAll('[data-testid^="task-item-"]')].filter(
              (item) => !before.has(item.getAttribute("data-testid")),
            ).length,
            selected: Boolean(row?.classList.contains("bg-selected")),
          });
          if (sessionId !== "draft" && sessionId) state.done = true;
          else requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }, paneId);
      const marker = `E2E_FIRST_SUBMIT_VISIBILITY_${scope}`;
      await sendV4Prompt(`${marker}: Reply with exactly "deepseek-e2e-ok".`);
      await browser.waitUntil(
        () =>
          browser.execute(() =>
            Boolean(
              (window as typeof window & { __firstSubmitEvidence?: { done: boolean } })
                .__firstSubmitEvidence?.done,
            ),
          ),
        { timeout: 30_000 },
      );
      const evidence = await browser.execute(
        () =>
          (
            window as typeof window & {
              __firstSubmitEvidence?: {
                frames: Array<{
                  sessionId: string;
                  row: boolean;
                  selected: boolean;
                  newRows: number;
                }>;
              };
            }
          ).__firstSubmitEvidence!,
      );
      await writeFile(
        join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `FSV05-${scope}-frames.json`),
        JSON.stringify(evidence, null, 2),
      );
      const firstDetail = evidence.frames.find(
        (frame) => frame.sessionId !== "draft" && frame.sessionId,
      );
      expect(firstDetail).toMatchObject({ row: true, selected: true });
      expect(
        evidence.frames
          .filter((frame) => frame.sessionId === "draft")
          .every((frame) => frame.newRows === 0),
      ).toBe(true);
      const db = new DatabaseSync(
        join(process.env.ZCODE_E2E_HOME_DIR!, ".zcode/v2/tasks-index.sqlite"),
        { readOnly: true },
      );
      try {
        const fact = db
          .prepare("SELECT project_id,cli_created_at,cli_title FROM tasks WHERE task_id=?")
          .get(firstDetail!.sessionId);
        expect(fact?.project_id).toBe(expectedProjectId);
        expect(Number(fact?.cli_created_at)).toBeGreaterThan(0);
        expect(
          String(fact?.cli_title).includes(marker) || fact?.cli_title === "First submit visibility",
        ).toBe(true);
      } finally {
        db.close();
      }
      await browser.saveScreenshot(
        join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `FSV05-${scope}-first-detail.png`),
      );
      await waitForV4UserMessageContaining(marker);
      await waitForV4AssistantMessageContaining("deepseek-e2e-ok");
      await waitForV4ConversationState((state) => state.state === "idle", "首发未完成", 60_000);
    });
  }
  it("FSV06：全局新建后定位折叠项目及新会话", async function () {
    this.timeout(240_000);
    if (!prepared) {
      await prepareV4ConversationE2E();
      prepared = true;
    }
    const section = $('[data-purpose-section-drag-trigger="projects"]');
    if ((await section.getAttribute("aria-expanded")) === "false") await section.click();
    const project = $('[data-project-name="ZCodeProject"]');
    const trigger = project.$('[data-testid="virtual-project-toggle"]');
    await trigger.waitForDisplayed();
    if ((await trigger.getAttribute("aria-expanded")) === "true") await trigger.click();
    // 用真实项目创建入口把目标推到视口之外，避免只证明 DOM 存在而没有实际滚动。
    const targetBelowViewport = () =>
      browser.execute(() => {
        const header = document.querySelector(
          '[data-project-name="ZCodeProject"] [data-testid="virtual-project-toggle"]',
        );
        const viewport = header?.closest("[data-scroll-mask]");
        return Boolean(
          header &&
          viewport &&
          header.getBoundingClientRect().top >= viewport.getBoundingClientRect().bottom,
        );
      });
    let otherProject = "";
    for (let i = 0; i < 30 && !(await targetBelowViewport()); i++) {
      otherProject = `E2E_FSV06_FILLER_${i}`;
      await section.moveTo();
      await $('[data-testid="virtual-project-add"]').click();
      await $('[data-testid="virtual-project-name"]').setValue(otherProject);
      await $('[data-testid="virtual-project-save"]').click();
      await $(`[data-project-name="${otherProject}"]`).waitForExist();
    }
    expect(await targetBelowViewport()).toBe(true);
    await section.click();
    await startNewV4Draft();
    const menuTrigger = $(`[data-testid="${TID_COMPOSER_WORKSPACE_TRIGGER}"]`);
    if (otherProject) {
      await menuTrigger.click();
      await $(
        `[data-testid="composer-project-menu"] [data-project-name="${otherProject}"]`,
      ).click();
      await browser.waitUntil(async () => (await menuTrigger.getText()).includes(otherProject));
    }
    await menuTrigger.click();
    await $('[data-testid="composer-project-menu"] [data-project-name="ZCodeProject"]').click();
    await browser.waitUntil(async () => (await menuTrigger.getText()).includes("ZCodeProject"));
    expect(await section.getAttribute("aria-expanded")).toBe("false");
    await sendV4Prompt('E2E_FIRST_SUBMIT_VISIBILITY_reveal: Reply with exactly "deepseek-e2e-ok".');
    const pane = $(`[data-testid="${testId(TID_V4_SESSION_PANE, V4_MAIN_PANE_ID)}"]`);
    await browser.waitUntil(
      async () => {
        const id = await pane.getAttribute("data-session-id");
        if (!id || id === "draft") return false;
        return browser.execute((sessionId) => {
          const project = document.querySelector('[data-project-name="ZCodeProject"]');
          const header = project?.querySelector('[data-testid="virtual-project-toggle"]');
          const row = project?.querySelector(`[data-testid="task-item-${sessionId}"]`);
          const viewport = project?.closest("[data-scroll-mask]");
          if (!header || !row || !viewport || !row.classList.contains("bg-selected")) return false;
          const bounds = viewport.getBoundingClientRect();
          const visible = (element: Element) => {
            const rect = element.getBoundingClientRect();
            return (
              rect.height > 0 && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1
            );
          };
          return (
            header.getAttribute("aria-expanded") === "true" &&
            visible(header) &&
            visible(row) &&
            viewport.scrollTop > 0
          );
        }, id);
      },
      { timeout: 30_000, timeoutMsg: "新会话及所属项目没有自动展开并定位到侧栏视口" },
    );
    expect(await section.getAttribute("aria-expanded")).toBe("true");
    await browser.saveScreenshot(join(process.env.ZCODE_E2E_ARTIFACT_DIR!, "FSV06-reveal.png"));
    await trigger.click();
    await waitForV4AssistantMessageContaining("deepseek-e2e-ok");
    await waitForV4ConversationState((state) => state.state === "idle", "首发未完成", 60_000);
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");
  });
  it("FSV07：分组视图首发定位到实际所属分组", async function () {
    this.timeout(120_000);
    if (!prepared) await prepareV4ConversationE2E();
    await $('[data-testid="sidebar-view-menu"]').click();
    await $('[data-testid="sidebar-view-grouped"]').click();
    await $('[data-testid="task-group-add"]').click();
    const input = $('[data-testid="task-group-title-input"]');
    await input.waitForDisplayed();
    await input.click();
    await browser.keys([process.platform === "darwin" ? "Meta" : "Control", "a"]);
    await input.addValue("E2E_FSV07_GROUP");
    await browser.keys("Enter");
    await browser.keys("Escape");
    const group = $('[data-task-group-title="E2E_FSV07_GROUP"]');
    await group.waitForDisplayed();
    await group.$('[data-testid="task-group-new-task"]').click();
    await group.$("[data-grouped-group-header-id]").click();
    expect(await group.getAttribute("data-group-collapsed")).toBe("true");
    await sendV4Prompt('E2E_FIRST_SUBMIT_VISIBILITY_group: Reply with exactly "deepseek-e2e-ok".');
    const pane = $(`[data-testid="${testId(TID_V4_SESSION_PANE, V4_MAIN_PANE_ID)}"]`);
    await browser.waitUntil(
      async () => {
        const id = await pane.getAttribute("data-session-id");
        if (!id || id === "draft") return false;
        return browser.execute((sessionId) => {
          const group = document.querySelector('[data-task-group-title="E2E_FSV07_GROUP"]');
          const row = group?.querySelector(`[data-testid="task-item-${sessionId}"]`);
          const header = group?.querySelector("[data-grouped-group-header-id]");
          const viewport = group?.closest("[data-scroll-mask]");
          if (!row || !header || !viewport || !row.classList.contains("bg-selected")) return false;
          const { top, bottom } = viewport.getBoundingClientRect();
          return (
            group?.getAttribute("data-group-collapsed") === "false" &&
            header.getBoundingClientRect().top >= top - 1 &&
            row.getBoundingClientRect().bottom <= bottom + 1
          );
        }, id);
      },
      { timeout: 30_000, timeoutMsg: "首发任务未定位到真实所属分组" },
    );
    await waitForV4AssistantMessageContaining("deepseek-e2e-ok");
    await waitForV4ConversationState((state) => state.state === "idle", "首发未完成", 60_000);
  });
});

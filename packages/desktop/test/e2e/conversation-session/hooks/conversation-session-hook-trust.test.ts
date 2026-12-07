import { openWorkspaceDraftFromSidebar } from "#e2e/helpers/workspace-agent-warmup";
import { chromium, type Browser, type Page } from "playwright-core";
import { join } from "node:path";
import { openMobilePairingPage, seedMobileFixtureLogin } from "#e2e/helpers/mobile-pairing";
import { obtainUnreadPairingUrl, showMobileTaskHome } from "#e2e/helpers/web-remote-unread";
/**
 * 正式 E2E —— Workspace Hook Trust 软门禁与逐条持久信任（HK05–HK07、HK18–HK19、HK21）。
 * 已通过人工 review 并由 e2e:promote 从 manual-review/pending 晋级，
 * 随默认 spec 发现进入常规回归门禁；fixture 走 case-local provider replay。
 *
 * 证据分层：
 * - UI/交互：composer Hook 图标浮层、Settings 钩子行内“信任”按钮、锁定 Switch
 * - Runtime：`.hook-trust-e2e/executions.jsonl` 执行证据（未信任零执行、不补跑、
 *   信任后自然事件执行）
 * - 持久化：`<E2E_HOME>/.zcode/security/workspace-hook-trust-v1.json` 精确落盘
 *
 * fixture 由 wdio.conf.ts 在 beforeSession 阶段（resetE2EHome 内）落盘，
 * 首个 agent 进程冷启动即加载 workspace hooks；spec 内不重复安装。
 */
import {
  TID_CHAT_MODE_SELECT_TRIGGER,
  TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER,
  TID_V4_WORKSPACE_HOOK_PENDING_UNREAD,
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  TID_TASK_ITEM,
  TID_V4_WORKSPACE_HOOK_PENDING_POPOVER,
  TID_V4_WORKSPACE_HOOK_PENDING_DISMISS,
  TID_V4_WORKSPACE_HOOK_PENDING_REVIEW,
  testId,
} from "@zcode/shared/test-ids";
import {
  DEFAULT_WORKSPACE,
  clearAppData,
  clickTestIdByDom,
  waitForWorkspaceApp,
} from "#e2e/helpers/desktop-app";
import { sel } from "#e2e/helpers/selectors";
import {
  E2E_HOOK_TRUST_LABELS,
  E2E_HOOK_TRUST_SCRIPT_MISSING_LABEL,
  readHookTrustExecutions,
  readHookTrustStore,
  waitForHookTrustExecution,
  waitForHookTrustStoreRecords,
} from "#e2e/helpers/hook-trust-fixture";
import {
  getV4ConversationState,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4Pane,
} from "#e2e/helpers/v4-conversation";

const HOOKS_SECTION_SELECTOR = '[data-testid="hooks-settings-section"]';
const HOOK_ROW_SELECTOR = '//div[@data-testid="configured-hook-row"]';
// 信任按钮通过 ShieldCheck 图标定位（lucide class），不依赖 locale 文案。
const TRUST_BUTTON_IN_ROW = './/button[.//*[contains(@class, "lucide-shield-check")]]';
const UNBOUND_NOTICE_IN_ROW = './/*[@data-testid="workspace-hook-unbound-notice"]';

describe("Workspace Hook Trust (HK05–HK07, HK18–HK19, HK21)", () => {
  before(async function () {
    this.timeout(120000);
    await prepareV4ConversationE2E();
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("HK05: 未信任 Hook 被软门禁跳过，图标浮层引导进设置，行内只提供信任与锁定开关", async function () {
    this.timeout(180000);

    expect(await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER)).isExisting()).toBe(false);
    await sendV4Prompt("E2E_HOOK_TRUST: reply with ok");
    await waitForIdle("Soft-gated turn did not return to idle");

    // 软门禁不阻塞对话，且未信任 Hook 零执行。
    const trigger = $(sel(TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER));
    await trigger.waitForDisplayed({ timeout: 30000 });
    expect(await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_UNREAD)).isDisplayed()).toBe(true);
    expect(await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_POPOVER)).isExisting()).toBe(false);
    expect(await $('[data-testid="v4-workspace-hook-pending-banner"]').isExisting()).toBe(false);
    const adjacent = await browser.execute(
      (modeId, hookId) => {
        const mode = document.querySelector(`[data-testid="${modeId}"]`)!;
        const hook = document.querySelector(`[data-testid="${hookId}"]`)!;
        const a = mode.getBoundingClientRect();
        const b = hook.getBoundingClientRect();
        return b.left >= a.right && b.left - a.right <= 12 && Math.abs(a.top - b.top) <= 2;
      },
      TID_CHAT_MODE_SELECT_TRIGGER,
      TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER,
    );
    expect(adjacent).toBe(true);
    await trigger.click();
    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_POPOVER)).waitForDisplayed();
    expect(await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_UNREAD)).isExisting()).toBe(false);
    await browser.keys("Escape");
    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_POPOVER)).waitForDisplayed({ reverse: true });
    expect(await trigger.isFocused()).toBe(true);
    await browser.keys("Enter");
    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_POPOVER)).waitForDisplayed();
    expect(await readHookTrustExecutions()).toHaveLength(0);

    // 从 composer Hook 图标浮层 进入 设置 → 钩子。
    await clickTestIdByDom(TID_V4_WORKSPACE_HOOK_PENDING_REVIEW, {
      timeout: 15000,
    });
    await $(sel(TID_SETTINGS_PAGE)).waitForDisplayed({ timeout: 15000 });
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "hooks"), {
      timeout: 15000,
    });
    await $(HOOKS_SECTION_SELECTOR).waitForDisplayed({ timeout: 15000 });

    // 三条可审核的 workspace Hook 声明全部未信任：只有“信任”按钮 + 锁定关闭的开关，
    // 没有其他审核动作（Allow once / Trust all / Keep blocked 均不存在）。
    // 第四行是 HK18 的入口脚本缺失声明，单独断言。
    await waitForHookTrustRowCount(4);
    for (const label of Object.values(E2E_HOOK_TRUST_LABELS)) {
      await assertUntrustedHookRow(label);
    }

    // 忽略图标 是 renderer 本地行为，不产生 Trust mutation。
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, {
      timeout: 15000,
    });
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30000);
    expect(await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_UNREAD)).isExisting()).toBe(false);
    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER)).click();
    await clickTestIdByDom(TID_V4_WORKSPACE_HOOK_PENDING_DISMISS, {
      timeout: 15000,
    });
    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_POPOVER)).waitForDisplayed({
      timeout: 15000,
      reverse: true,
    });
    expect(await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER)).isExisting()).toBe(false);
    expect(await readHookTrustStore()).toBeNull();
  });

  it("HK06: 行内信任单条声明，只对该条精确持久落盘，其余行保持可审核", async function () {
    this.timeout(180000);

    await openHooksSettings();

    const trustButton = await findTrustButton(E2E_HOOK_TRUST_LABELS.sessionStartA);
    await trustButton.waitForDisplayed({ timeout: 15000 });
    await trustButton.click();

    const records = await waitForHookTrustStoreRecords(
      (items) => items.length === 1,
      "Trusting session-start-a did not persist exactly one store record",
    );
    expect(records[0]!.decision).toBe("trusted");
    expect(records[0]!.eventAtGrant).toBe("SessionStart");

    // 被信任的行按钮消失；其余两条仍显示“信任”。
    await assertNoTrustButton(E2E_HOOK_TRUST_LABELS.sessionStartA);
    for (const label of [E2E_HOOK_TRUST_LABELS.sessionStartB, E2E_HOOK_TRUST_LABELS.promptSubmit]) {
      await (await findTrustButton(label)).waitForDisplayed({ timeout: 15000 });
    }

    await closeHooksSettings();
  });

  it("HK07: 信任不补跑已跳过的 SessionStart，只作用于未来自然事件", async function () {
    this.timeout(240000);

    // 第一段（同 task）：信任 UserPromptSubmit 后再发一条 prompt，
    // 出现 prompt-submit 记录 = 信任只作用于未来自然事件；
    // 全程无 SessionStart 记录 = 已信任的 session-start-a 不补跑。
    await openHooksSettings();
    await clickTrustButton(E2E_HOOK_TRUST_LABELS.promptSubmit);
    await waitForHookTrustStoreRecords(
      (items) => items.length === 2,
      "Trusting prompt-submit did not persist a second store record",
    );
    await closeHooksSettings();

    await sendV4Prompt("E2E_HOOK_TRUST second prompt: reply with ok");
    await waitForHookTrustExecution(
      E2E_HOOK_TRUST_LABELS.promptSubmit,
      "Trusted UserPromptSubmit hook did not run on next natural prompt",
    );
    await waitForIdle("Second turn did not return to idle");

    const inTaskExecutions = await readHookTrustExecutions();
    expect(inTaskExecutions.filter((item) => item.event === "SessionStart")).toHaveLength(0);
    expect(inTaskExecutions.some((item) => item.label === E2E_HOOK_TRUST_LABELS.promptSubmit)).toBe(
      true,
    );

    // 第二段（新 task）：catalog HK07 字面语义——新 task 的自然 SessionStart
    // 按 Trust 执行。该路径与 UserPromptSubmit 不同：覆盖新 session 冷启动时
    // 的配置发现、trust store 读取与 admission 评估全链路，不以"语义等价"省略。
    // 全局新建会分配虚拟目录；Hook、Skill 与会话候选必须继续使用夹具所属项目。
    await openWorkspaceDraftFromSidebar(DEFAULT_WORKSPACE);
    await sendV4Prompt("E2E_HOOK_TRUST new task: reply with ok");
    await waitForHookTrustExecution(
      E2E_HOOK_TRUST_LABELS.sessionStartA,
      "Trusted SessionStart hook did not run on the next natural session start",
    );
    await waitForIdle("New-task turn did not return to idle");

    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_UNREAD)).waitForDisplayed();
    const executions = await readHookTrustExecutions();
    // 已信任的 a 在新 task 自然 SessionStart 执行且仅执行一次；
    // 未信任的 b 仍被软门禁跳过。
    expect(
      executions.filter((item) => item.label === E2E_HOOK_TRUST_LABELS.sessionStartA),
    ).toHaveLength(1);
    expect(executions.some((item) => item.label === E2E_HOOK_TRUST_LABELS.sessionStartB)).toBe(
      false,
    );
    // 响应式验收放在项目导航之后，避免窄视口影响后续侧栏操作。
    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER)).click();
    await verifyHookReminderLayouts();
    await browser.keys("Escape");
    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_POPOVER)).waitForDisplayed({ reverse: true });
  });

  // 放在最后：窄视口验收会改变侧栏状态，影响 HK07 的项目导航。
  it("HK18: 入口脚本不存在的声明不提供信任，开关锁定，各视口与主题下原因可见", async function () {
    this.timeout(180000);

    // 新 task 的设置页默认是用户作用域；与 HK05 相同，经 Hook 图标浮层进入工作区作用域。
    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER)).click();
    await clickTestIdByDom(TID_V4_WORKSPACE_HOOK_PENDING_REVIEW, { timeout: 15000 });
    await $(sel(TID_SETTINGS_PAGE)).waitForDisplayed({ timeout: 15000 });
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "hooks"), { timeout: 15000 });
    await $(HOOKS_SECTION_SELECTOR).waitForDisplayed({ timeout: 15000 });
    const row = await $(hookRowSelector(E2E_HOOK_TRUST_SCRIPT_MISSING_LABEL));
    await row.waitForDisplayed({ timeout: 15000 });
    // 没有可审核的内容：只有锁定关闭的 Switch，没有“信任”按钮。
    expect(await row.$$("button")).toHaveLength(1);
    expect(await (await row.$(TRUST_BUTTON_IN_ROW)).isExisting()).toBe(false);
    const switchControl = await row.$('button[role="switch"]');
    expect(await switchControl.getAttribute("aria-checked")).toBe("false");
    expect(await switchControl.getAttribute("disabled")).not.toBeNull();
    await verifyScriptUnavailableRowLayouts();
    await closeHooksSettings();
    expect(
      (await readHookTrustExecutions()).some(
        (item) => item.label === E2E_HOOK_TRUST_SCRIPT_MISSING_LABEL,
      ),
    ).toBe(false);
    // HK06/HK07 已信任其他行；入口缺失的 Stop 声明不得出现在 store 中。
    expect((await readHookTrustStore())?.some((record) => record.eventAtGrant === "Stop")).toBe(
      false,
    );
  });

  // ZP-20261110-06 复测：识别不到入口脚本的声明（fixture 用绝对路径的 node 直接执行 recorder）信任只覆盖声明文本，
  // 设置页在该行命令下方提示，信任前后都显示；有入口的声明（HK18 的入口缺失行）不显示。
  it("HK21: 未绑定脚本内容的 Hook 在信任前后都显示提示，有入口的声明不显示", async function () {
    this.timeout(180000);

    await $(sel(TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER)).click();
    await clickTestIdByDom(TID_V4_WORKSPACE_HOOK_PENDING_REVIEW, { timeout: 15000 });
    await $(sel(TID_SETTINGS_PAGE)).waitForDisplayed({ timeout: 15000 });
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "hooks"), { timeout: 15000 });
    await $(HOOKS_SECTION_SELECTOR).waitForDisplayed({ timeout: 15000 });

    // HK06/HK07 已信任 session-start-a 与 prompt-submit，session-start-b 仍待审核。
    await assertNoTrustButton(E2E_HOOK_TRUST_LABELS.sessionStartA);
    await (await findTrustButton(E2E_HOOK_TRUST_LABELS.sessionStartB)).waitForDisplayed();
    for (const label of Object.values(E2E_HOOK_TRUST_LABELS)) {
      const row = await $(hookRowSelector(label));
      await (await row.$(UNBOUND_NOTICE_IN_ROW)).waitForDisplayed({ timeout: 15000 });
    }
    // 提示是说明文字，不增加行内 button：待审核行仍是“信任”+ Switch。
    await assertUntrustedHookRow(E2E_HOOK_TRUST_LABELS.sessionStartB);
    const boundRow = await $(hookRowSelector(E2E_HOOK_TRUST_SCRIPT_MISSING_LABEL));
    expect(await (await boundRow.$(UNBOUND_NOTICE_IN_ROW)).isExisting()).toBe(false);

    await verifyUnboundNoticeLayouts();
    await closeHooksSettings();
  });

  // 手机 Web 远控与桌面共用同一 Host 设置数据：入口脚本缺失的行同样只显示原因，开关锁定，无信任按钮。
  it("HK19: 手机 Web 远控设置页对入口脚本缺失的 Hook 显示原因、锁定开关、无信任按钮", async function () {
    this.timeout(180000);
    const artifactDir = process.env.ZCODE_E2E_ARTIFACT_DIR ?? ".e2e-artifacts";
    const { taskId } = await getV4ConversationState();
    expect(taskId).toBeTruthy();
    // 前序用例的窄视口验收会让侧栏折叠；配对入口在侧栏底部，先展开。
    if (await sidebarCollapsed()) {
      await browser.execute(() => {
        document
          .querySelector<HTMLButtonElement>(
            'button[aria-label="切换侧边栏"], button[aria-label="Toggle sidebar"]',
          )
          ?.click();
      });
      await browser.waitUntil(async () => !(await sidebarCollapsed()), {
        timeout: 15000,
        timeoutMsg: "HK19 could not expand the sidebar before pairing",
      });
    }
    // 远控 fixture（web-remote-control-auth-gate-fixture 登记本 spec）提供本地 relay 与测试登录态，
    // 否则桌面端的远控弹窗会停在登录门禁，拿不到配对链接。
    const endpoint = process.env.ZCODE_WEB_REMOTE_CONTROL_URL;
    if (!endpoint) throw new Error("HK19 requires the web remote control fixture");
    const pairingUrl = await obtainUnreadPairingUrl(new URL(endpoint).origin);
    const executablePath =
      process.env.ZCODE_E2E_MOBILE_BROWSER_EXECUTABLE || process.env.R3_MOBILE_CHROME;
    let chrome: Browser | undefined;
    let page: Page | undefined;
    try {
      chrome = await chromium.launch({
        ...(executablePath ? { executablePath } : { channel: "chrome" }),
        headless: true,
      });
      const context = await chrome.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        locale: "zh-CN",
      });
      await seedMobileFixtureLogin(context);
      page = await context.newPage();
      await openMobilePairingPage(page, pairingUrl, {
        artifactDir,
        caseMarker: "HK19",
        phase: "mobile",
        readySelector: '[data-testid="sidebar"], [data-mobile-page="chat"]',
      });
      await showMobileTaskHome(page);
      await page.getByTestId(testId(TID_TASK_ITEM, taskId!)).click();
      await page.getByTestId(TID_V4_WORKSPACE_HOOK_PENDING_TRIGGER).click();
      await page.getByTestId(TID_V4_WORKSPACE_HOOK_PENDING_REVIEW).click();
      await page.getByTestId(TID_SETTINGS_PAGE).waitFor({ state: "visible" });
      const hooksNav = page.getByTestId(testId(TID_SETTINGS_SECTION_NAV, "hooks"));
      if (await hooksNav.isVisible()) await hooksNav.click();
      const row = page
        .locator('[data-testid="configured-hook-row"]')
        .filter({ hasText: E2E_HOOK_TRUST_SCRIPT_MISSING_LABEL });
      await row.waitFor({ state: "visible" });
      await row.scrollIntoViewIfNeeded();
      // 修复原因：手机页跟随 Host 的语言设置，而不是浏览器 context 的 locale。测试池机器系统语言是英文，
      // 前序布局矩阵结束时恢复成英文，原来写死的中文文案在那里必然失败（本机系统中文才通过）。
      // 按页面实际语言（IntlProvider 写入 <html lang>）取期望文案。
      const mobileLocale = await page.evaluate(() => document.documentElement.lang);
      const scriptUnavailableText = SCRIPT_UNAVAILABLE_TEXT[mobileLocale];
      const unboundNoticeText = UNBOUND_NOTICE_TEXT[mobileLocale];
      if (!scriptUnavailableText || !unboundNoticeText) {
        throw new Error(`HK19 has no expected text for mobile locale ${mobileLocale}`);
      }
      expect(await row.innerText()).toContain(scriptUnavailableText);
      expect(await row.locator("button").count()).toBe(1);
      expect(await row.locator(".lucide-shield-check").count()).toBe(0);
      const switchControl = row.locator('button[role="switch"]');
      expect(await switchControl.getAttribute("aria-checked")).toBe("false");
      expect(await switchControl.isDisabled()).toBe(true);
      const box = await row.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      // HK21 手机路径：未绑定脚本内容的行同样显示提示，且不溢出视口。
      const unboundRow = page
        .locator('[data-testid="configured-hook-row"]')
        .filter({ hasText: E2E_HOOK_TRUST_LABELS.sessionStartB });
      await unboundRow.scrollIntoViewIfNeeded();
      expect(await unboundRow.innerText()).toContain(unboundNoticeText);
      const unboundBox = await unboundRow.boundingBox();
      expect(unboundBox).not.toBeNull();
      expect(unboundBox!.x + unboundBox!.width).toBeLessThanOrEqual(390);
      expect(await row.locator('[data-testid="workspace-hook-unbound-notice"]').count()).toBe(0);
      for (const theme of ["zai-light", "zai-dark"]) {
        await page.evaluate((value) => {
          (
            window as typeof window & { __testActions: { setTheme(value: string): void } }
          ).__testActions.setTheme(value);
        }, theme);
        await page.screenshot({
          path: join(artifactDir, `hook-script-unavailable-mobile-${theme}.png`),
        });
      }
    } catch (error) {
      if (page && !page.isClosed()) {
        await page.screenshot({ path: join(artifactDir, "HK19-mobile-failure.png") });
      }
      throw error;
    } finally {
      await chrome?.close();
    }
  });
});

async function sidebarCollapsed(): Promise<boolean> {
  return browser.execute(
    () =>
      (document.querySelector('[data-testid="sidebar"]')?.getBoundingClientRect().width ?? 0) < 100,
  );
}

const SCRIPT_UNAVAILABLE_TEXT: Record<string, string> = {
  "zh-CN": "入口脚本不存在或无法读取",
  "en-US": "Script missing or unreadable",
};

// 断言指引那半句：未绑定的 process Hook（fixture 即是）照“改用 process”改不出效果，指引须按可识别的写法给（MR 评审 SG-01）。
const UNBOUND_NOTICE_TEXT: Record<string, string> = {
  "zh-CN": "改成按相对路径直接调用工作区脚本可绑定脚本内容",
  "en-US": "Call the workspace script directly by its relative path to bind its content",
};

/** HK21 视觉验收：1200/390 × 深浅主题 × 中英文，已信任与待审核行的提示都可见、不溢出行。 */
async function verifyUnboundNoticeLayouts(): Promise<void> {
  await withLayoutMatrix(async ({ width, theme, locale }) => {
    for (const label of [
      E2E_HOOK_TRUST_LABELS.sessionStartA,
      E2E_HOOK_TRUST_LABELS.sessionStartB,
    ]) {
      const row = $(hookRowSelector(label));
      await row.scrollIntoView({ block: "center" });
      await expect(row).toHaveText(expect.stringContaining(UNBOUND_NOTICE_TEXT[locale]!));
      expect(await hookRowContentFits(label)).toBe(true);
    }
    await browser.saveScreenshot(
      `.e2e-artifacts/hook-script-unbound-${width}-${theme}-${locale}.png`,
    );
  });
}

/** 行内所有可见子元素都在行的左右边界内。 */
async function hookRowContentFits(label: string): Promise<boolean> {
  return browser.execute((label: string) => {
    const element = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="configured-hook-row"]'),
    ).find((candidate) => candidate.innerText.includes(label))!;
    const rowRect = element.getBoundingClientRect();
    return Array.from(element.querySelectorAll("*")).every((child) => {
      const rect = child.getBoundingClientRect();
      return rect.width === 0 || (rect.left >= rowRect.left - 1 && rect.right <= rowRect.right + 1);
    });
  }, label);
}

/** HK18 视觉验收：1200/390 × 深浅主题 × 中英文，原因标签可见、不溢出行。 */
async function verifyScriptUnavailableRowLayouts(): Promise<void> {
  await withLayoutMatrix(async ({ width, theme, locale }) => {
    const row = $(hookRowSelector(E2E_HOOK_TRUST_SCRIPT_MISSING_LABEL));
    await row.scrollIntoView({ block: "center" });
    await expect(row).toHaveText(expect.stringContaining(SCRIPT_UNAVAILABLE_TEXT[locale]!));
    expect(await hookRowContentFits(E2E_HOOK_TRUST_SCRIPT_MISSING_LABEL)).toBe(true);
    await browser.saveScreenshot(
      `.e2e-artifacts/hook-script-unavailable-${width}-${theme}-${locale}.png`,
    );
  });
}

async function verifyHookReminderLayouts(): Promise<void> {
  await withLayoutMatrix(async ({ width, theme, locale }) => {
    const popover = $(sel(TID_V4_WORKSPACE_HOOK_PENDING_POPOVER));
    await expect(popover).toHaveText(
      expect.stringContaining(
        locale === "zh-CN" ? "工作区 Hook 待审核" : "workspace hook(s) pending review",
      ),
    );
    await browser.waitUntil(() =>
      browser.execute((id) => {
        const rect = document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
        return (
          rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
        );
      }, TID_V4_WORKSPACE_HOOK_PENDING_POPOVER),
    );
    await browser.saveScreenshot(`.e2e-artifacts/hook-reminder-${width}-${theme}-${locale}.png`);
  });
}

/** 1200/390 视口 × Zai 深浅主题 × 中英文逐一回调；结束后恢复视口、主题与语言。 */
async function withLayoutMatrix(
  check: (layout: { width: number; theme: string; locale: string }) => Promise<void>,
): Promise<void> {
  const original = await browser.execute(() => {
    const actions = (
      window as typeof window & {
        __testActions: { getTheme(): string; getLocale(): string };
      }
    ).__testActions;
    return { theme: actions.getTheme(), locale: actions.getLocale() };
  });
  try {
    for (const width of [1200, 390]) {
      await browser.electron.execute(async (electron, width) => {
        const target = electron.BrowserWindow.getAllWindows().find(
          (w) => w.isVisible() && !w.isDestroyed(),
        )!;
        if (!target.webContents.debugger.isAttached()) target.webContents.debugger.attach("1.3");
        await target.webContents.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
          width,
          height: 844,
          deviceScaleFactor: 1,
          mobile: false,
        });
      }, width);
      for (const theme of ["zai-light", "zai-dark"]) {
        for (const locale of ["zh-CN", "en-US"]) {
          await browser.execute(
            ({ theme, locale }) => {
              const actions = (
                window as typeof window & {
                  __testActions: { setTheme(value: string): void; setLocale(value: string): void };
                }
              ).__testActions;
              actions.setTheme(theme);
              actions.setLocale(locale);
            },
            { theme, locale },
          );
          await check({ width, theme, locale });
        }
      }
    }
  } finally {
    await browser.electron.execute(async (electron) => {
      const target = electron.BrowserWindow.getAllWindows().find(
        (w) => w.isVisible() && !w.isDestroyed(),
      )!;
      await target.webContents.debugger.sendCommand("Emulation.clearDeviceMetricsOverride");
    });
    await browser.execute(({ theme, locale }) => {
      const actions = (
        window as typeof window & {
          __testActions: { setTheme(value: string): void; setLocale(value: string): void };
        }
      ).__testActions;
      actions.setTheme(theme);
      actions.setLocale(locale);
    }, original);
  }
}

async function waitForIdle(timeoutMsg: string): Promise<void> {
  await waitForV4Pane(
    (snapshot) =>
      snapshot.sessionId !== null && snapshot.sessionId !== "draft" && !snapshot.canStop,
    timeoutMsg,
    60000,
  );
}

async function openHooksSettings(): Promise<void> {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
    timeout: 15000,
    timeoutMsg: "Hook trust E2E could not open Settings",
  });
  await $(sel(TID_SETTINGS_PAGE)).waitForDisplayed({ timeout: 15000 });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "hooks"), {
    timeout: 15000,
  });
  await $(HOOKS_SECTION_SELECTOR).waitForDisplayed({ timeout: 15000 });
}

async function closeHooksSettings(): Promise<void> {
  await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, {
    timeout: 15000,
    timeoutMsg: "Hook trust E2E could not leave Settings",
  });
  await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30000);
}

async function waitForHookTrustRowCount(count: number): Promise<void> {
  await browser.waitUntil(
    () =>
      browser.execute(
        (expected: number) =>
          Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid="configured-hook-row"]'),
          ).filter((row) => row.innerText.includes("hook-trust-")).length === expected,
        count,
      ),
    {
      timeout: 15000,
      timeoutMsg: `Hooks settings did not render ${count} workspace hook rows`,
    },
  );
}

function hookRowSelector(label: string): string {
  return `${HOOK_ROW_SELECTOR}[contains(., "${label}")]`;
}

async function findTrustButton(label: string) {
  const row = await $(hookRowSelector(label));
  await row.waitForDisplayed({ timeout: 15000 });
  return await row.$(TRUST_BUTTON_IN_ROW);
}

async function clickTrustButton(label: string): Promise<void> {
  await (await findTrustButton(label)).click();
}

async function assertNoTrustButton(label: string): Promise<void> {
  const row = await $(hookRowSelector(label));
  await row.waitForDisplayed({ timeout: 15000 });
  await (
    await row.$(TRUST_BUTTON_IN_ROW)
  ).waitForExist({
    timeout: 15000,
    reverse: true,
  });
}

async function assertUntrustedHookRow(label: string): Promise<void> {
  const row = await $(hookRowSelector(label));
  await row.waitForDisplayed({ timeout: 15000 });

  const buttons = await row.$$("button");
  // 行内动作只有“信任”按钮和 Switch 两个 button；不存在任何额外审核动作或徽章入口。
  expect(buttons).toHaveLength(2);

  const trustButton = await row.$(TRUST_BUTTON_IN_ROW);
  await trustButton.waitForDisplayed({ timeout: 15000 });
  expect(await trustButton.isEnabled()).toBe(true);

  // 未信任行 Switch 强制关闭并锁定。
  const switchControl = await row.$('button[role="switch"]');
  await switchControl.waitForDisplayed({ timeout: 15000 });
  expect(await switchControl.getAttribute("aria-checked")).toBe("false");
  expect(await switchControl.getAttribute("disabled")).not.toBeNull();
}

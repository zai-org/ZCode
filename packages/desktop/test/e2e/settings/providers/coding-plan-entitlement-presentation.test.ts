import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BUILTIN_MODEL_PROVIDER_IDS } from "@zcode/shared";
import {
  TID_CHAT_ERROR_BANNER,
  TID_MODEL_PROVIDER_ADD_MODEL_BUTTON,
  TID_MODEL_PROVIDER_NAV_ITEM,
  TID_SETTINGS_SECTION_NAV,
  TID_SETTINGS_BACK_BUTTON,
  TID_TASK_SETTINGS_BUTTON,
  TID_VIRTUAL_PROJECT_CREATE_TASK,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  DEFAULT_WORKSPACE,
  clickTestIdByDom,
  getE2EAppDataPaths,
  pinE2ELocale,
  quitElectronAppGracefully,
  waitForWorkspaceApp,
} from "#e2e/helpers/desktop-app";
import { skipOccupationOnboardingIfPresent } from "#e2e/helpers/occupation-onboarding";
import { clickProjectAction } from "#e2e/helpers/project-sidebar";
import type { EntitlementPresentation } from "#e2e/fixtures/entitlement-presentation";

import {
  sendV4Prompt,
  startNewV4Draft,
  switchV4Model,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

const paths = getE2EAppDataPaths();
const base = () => {
  const value = process.env.ZCODE_CODING_PLAN_TEAM_MOCK_BASE_URL;
  if (!value) throw new Error("missing business mock");
  return value;
};
const empty: EntitlementPresentation = {
  personal: "none",
  team: "none",
  start: "none",
};
async function scenario(presentation: EntitlementPresentation) {
  const response = await fetch(`${base()}/__e2e/coding-plan/scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scenario: "both", presentation }),
  });
  if (!response.ok) throw new Error(`scenario failed: ${response.status}`);
}
async function prepare(
  state: EntitlementPresentation,
  selection: "personal" | "team" | "start",
  connected = true,
) {
  await browser.execute(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("zcode:usage-entitlement:")) localStorage.removeItem(key);
    }
  });
  await quitElectronAppGracefully();
  await scenario(state);
  await writeFile(
    paths.credentialsFile,
    JSON.stringify({
      "oauth:active_provider": connected ? "bigmodel" : "",
      "oauth:bigmodel:access_token": connected ? "e2e-bigmodel-oauth-token" : "",
      "oauth:bigmodel:user_info": connected
        ? JSON.stringify({
            id: "bigmodel-e2e-user",
            displayName: "BigModel E2E",
            username: "bigmodel-e2e-user",
          })
        : "",
      zcodejwttoken: connected ? "e2e-zcode-jwt" : "",
    }),
  );
  const file = join(paths.appDataDir, "setting.json");
  const settings = JSON.parse(await readFile(file, "utf8"));
  await writeFile(
    file,
    JSON.stringify({
      ...settings,
      locale: "en-US",
      localePreference: "en-US",
      providerFamilyDomain: "bigmodel",
      providerFamilyDomainMigrated: true,
      providerFamilyConnectionSelections: {
        bigmodel:
          selection === "team"
            ? {
                kind: "team-coding-plan",
                // 模拟保存的商品与当前订阅不同，但团队组织/项目未变的启动恢复。
                productId: "product-team-previous",
                organizationId: "org-team-a",
                projectId: "proj-team-a",
              }
            : {
                kind: selection === "start" ? "start-plan" : "individual-coding-plan",
              },
      },
      lastWorkspaceSession: [
        {
          kind: "local",
          workspacePath: DEFAULT_WORKSPACE,
          workspacePurpose: "project",
        },
      ],
      lastActiveTabIndex: 0,
    }),
  );
  await browser.reloadSession();
  await skipOccupationOnboardingIfPresent();
  await waitForWorkspaceApp(DEFAULT_WORKSPACE, 60000);
  await browser.keys("Escape");
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "modelProvider"));
  const key = `${selection === "start" ? "coding-plan" : "preset"}:${BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan}`;
  await clickTestIdByDom(testId(TID_MODEL_PROVIDER_NAV_ITEM, key));
}
async function textVisible(text: string, present = true) {
  await browser.waitUntil(
    async () =>
      browser.execute(
        (expected, wanted) => {
          const nodes = Array.from(document.querySelectorAll("body *"));
          const found = nodes.some(
            (node) =>
              Array.from(node.childNodes)
                .filter((child) => child.nodeType === Node.TEXT_NODE)
                .map((child) => child.textContent)
                .join(" ")
                .includes(expected) && node.getBoundingClientRect().width > 0,
          );
          return Boolean(found) === wanted;
        },
        text,
        present,
      ),
    { timeout: 20000, timeoutMsg: `${present ? "缺少" : "不应显示"}: ${text}` },
  );
}
// 加油包页必须铺满窗口；渲染在带 transform 的输入区里时，fixed 会只铺满输入区。
async function surfaceCoversWindow() {
  await browser.waitUntil(
    async () =>
      browser.execute(() => {
        const rect = document
          .querySelector('[data-testid="coding-plan-upgrade-surface"]')
          ?.getBoundingClientRect();
        return Boolean(
          rect &&
          rect.left === 0 &&
          rect.top === 0 &&
          rect.width === window.innerWidth &&
          rect.height === window.innerHeight,
        );
      }),
    { timeout: 20000, timeoutMsg: "加油包页没有铺满窗口" },
  );
}
async function models(present: boolean) {
  await browser.waitUntil(
    async () =>
      browser.execute(
        (wanted, id) => {
          const button = document.querySelector(`[data-testid="${id}"]`);
          return Boolean(button && button.getBoundingClientRect().width > 0) === wanted;
        },
        present,
        TID_MODEL_PROVIDER_ADD_MODEL_BUTTON,
      ),
    { timeout: 20000, timeoutMsg: `模型列表显隐错误: ${present}` },
  );
  await textVisible("Model list", present);
}
async function banners(present: boolean) {
  // 描述只属于购买横幅，避免和连接方式菜单里的同名选项混淆。
  await textVisible("dedicated Coding Plan quota", present);
  await textVisible("centralized billing", present);
  await textVisible("E2E_TRIAL_PROMO", false);
}
async function requests() {
  return (await (await fetch(`${base()}/__e2e/coding-plan/requests`)).json()).requests as Array<{
    path: string;
    headers: Record<string, string>;
  }>;
}

describe("套餐权益展示与购买入口", () => {
  afterEach(async function () {
    if (this.currentTest?.state === "failed") {
      console.log("[entitlement-presentation] visible page:", await $("body").getText());
      if (process.env.ZCODE_E2E_ARTIFACT_DIR)
        await browser.saveScreenshot(
          join(
            process.env.ZCODE_E2E_ARTIFACT_DIR,
            `${this.currentTest.title.replace(/[^a-zA-Z0-9-]/g, "_")}.png`,
          ),
        );
    }
  });
  after(async () => {
    await clearAppData();
  });

  it("CTP-CREDITS-ROLLOUT: 购买前核对当前地区开关", async function () {
    this.timeout(180000);
    const personal = {
      ...empty,
      personal: "active",
      personalRemaining: 10,
      credits: "unused",
    } as const;
    await prepare(personal, "personal");
    const buy = $('[data-testid="credits-buy"]');
    const webview = $('[data-testid="coding-plan-embedded-webview"]');
    await buy.waitForEnabled();
    await scenario({ ...personal, creditsRollout: { bigmodel: false, zai: true, zai_cn: true } });
    await buy.click();
    await $('[data-testid="coding-plan-credits-card"]').waitForDisplayed({ reverse: true });
    expect(await webview.isExisting()).toBe(false);

    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    await clickProjectAction(DEFAULT_WORKSPACE, TID_VIRTUAL_PROJECT_CREATE_TASK);
    await switchV4Model(BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan, "GLM-5.3", "low");
    const banner = $('[data-testid="v4-session-quota-banner"]');
    await banner.waitForDisplayed({ timeout: 20000 });
    expect(await banner.getText()).toContain("Plan quota: 10% left.");
    expect(await banner.getText()).not.toContain("Packs are used automatically");
    const conversationBuy = $('[data-testid="conversation-credits-buy"]');
    expect(await conversationBuy.isExisting()).toBe(false);
    expect(await $('[data-testid="conversation-credits-history"]').isExisting()).toBe(false);

    await scenario({ ...personal, creditsRollout: { bigmodel: true } });
    await browser.execute(() => window.dispatchEvent(new Event("focus")));
    await conversationBuy.waitForClickable();
    expect(await banner.getText()).toContain("Packs are used automatically when exhausted.");
    await conversationBuy.click();
    await webview.waitForExist();
    await scenario({ ...personal, creditsRollout: { bigmodel: false, zai: true } });
    await browser.execute(() => window.dispatchEvent(new Event("focus")));
    await conversationBuy.waitForExist({ reverse: true });
    expect(await webview.getAttribute("src")).toContain("tab=purchase");
    // 关闭 WebView 本身会刷新权益，先切换夹具，让这次刷新拿到当前额度。
    await scenario({ ...personal, personalRemaining: 0, credits: "error" });
    await $('[data-testid="coding-plan-upgrade-surface"] button[aria-label="Close"]').click();
    await webview.waitForExist({ reverse: true });

    await browser.execute(() => window.dispatchEvent(new Event("focus")));
    await $('[data-testid="conversation-credits-history"]').waitForDisplayed();
    await textVisible("Plan quota exhausted.");
    expect(await banner.getText()).not.toContain("Add credits");

    for (const rolloutEnabled of [true, false]) {
      for (const code of ["1308", "1310"] as const) {
        await scenario({
          ...personal,
          credits: rolloutEnabled ? "error" : "unused",
          creditsRollout: { bigmodel: rolloutEnabled, zai: true },
          modelLimitError: code,
        });
        await browser.execute(() => window.dispatchEvent(new Event("focus")));
        await sendV4Prompt(`E2E_CREDITS_QUOTA_${code}`);
        await browser.waitUntil(
          async () =>
            (await banner.isDisplayed()) &&
            (await banner.getText()).includes(`Quota ${code} resets at 09:30.`),
          {
            timeout: 30000,
            timeoutMsg: `Missing provider quota message for ${code}, rollout=${rolloutEnabled}`,
          },
        );
        expect(await conversationBuy.isExisting()).toBe(false);
        await waitForV4ConversationState(
          (state) => state.state === "idle",
          "Quota error turn did not finish",
        );
      }
    }

    await scenario({ ...personal, modelLimitError: "3009" });
    await clickProjectAction(DEFAULT_WORKSPACE, TID_VIRTUAL_PROJECT_CREATE_TASK);
    await switchV4Model(BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan, "GLM-5.3", "low");
    await conversationBuy.waitForClickable();
    await sendV4Prompt("E2E_CREDITS_QUOTA_3009");
    const modelError = $(`[data-testid="${TID_CHAT_ERROR_BANNER}"][data-error-code="3009"]`);
    await modelError.waitForDisplayed();
    expect(await banner.isDisplayed()).toBe(false);
    await modelError.$('button[aria-label="Dismiss error"]').click();
    await modelError.waitForExist({ reverse: true });
    await waitForV4ConversationState(
      (state) => state.state === "idle",
      "Concurrency error turn did not finish",
    );
    expect(await banner.isDisplayed()).toBe(false);
  });

  it("CTP-CREDITS-ELIGIBILITY: 设置和对话显示同一购买限制", async function () {
    this.timeout(180000);
    const personal = { ...empty, personal: "active", personalRemaining: 10 } as const;
    const restrictions = [
      ["ineligible", "Your plan is not eligible to buy credits packs."],
      ["no-products", "No credits packs are currently available for purchase."],
      ["unsupported-version", "This plan version does not support buying credits packs."],
      ["limit", "Monthly purchase limit reached"],
      ["products-error", "Purchase eligibility is unavailable"],
    ] as const;
    await prepare({ ...personal, credits: "unused" }, "personal");
    const card = $('[data-testid="coding-plan-credits-card"]');
    const buy = card.$('[data-testid="credits-buy"]');
    await buy.waitForEnabled();
    for (const [credits, reason] of restrictions) {
      await scenario({ ...personal, credits });
      await card.$('[data-testid="credits-refresh"]').click();
      await expect(card).toHaveText(expect.stringContaining(reason));
      expect(await buy.isEnabled()).toBe(false);
      expect(await card.$('[role="progressbar"]').getAttribute("aria-valuenow")).toBe("32");
      await card.$('[data-testid="credits-history"]').waitForClickable();
    }

    await scenario({ ...personal, credits: "unused" });
    await card.$('[data-testid="credits-refresh"]').click();
    await buy.waitForEnabled();
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    await clickProjectAction(DEFAULT_WORKSPACE, TID_VIRTUAL_PROJECT_CREATE_TASK);
    await switchV4Model(BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan, "GLM-5.3", "low");
    const banner = $('[data-testid="v4-session-quota-banner"]');
    const conversationBuy = banner.$('[data-testid="conversation-credits-buy"]');
    await conversationBuy.waitForDisplayed({ timeout: 20000 });
    for (const [credits, reason] of restrictions) {
      await scenario({ ...personal, credits });
      await browser.execute(() => window.dispatchEvent(new Event("focus")));
      await expect(banner).toHaveText(expect.stringContaining(reason));
      expect(await conversationBuy.isExisting()).toBe(false);
      await banner.$('[data-testid="conversation-credits-history"]').waitForClickable();
    }
    await scenario({ ...personal, credits: "unused" });
    await browser.execute(() => window.dispatchEvent(new Event("focus")));
    await conversationBuy.waitForDisplayed({ timeout: 20000 });
    await textVisible("Purchase eligibility is unavailable", false);
  });

  it("CTP-CREDITS: 加油包已用比例、提示、空态和失败态", async function () {
    this.timeout(180000);
    await prepare({ ...empty, personal: "active", credits: "unused" }, "personal");
    const card = () => $('[data-testid="coding-plan-credits-card"]');
    await card().waitForDisplayed({ timeout: 20000 });
    expect(await card().$('[role="progressbar"]').getAttribute("aria-valuenow")).toBe("0");
    expect(await card().getText()).toContain("2027-01-30 16:13:24");
    await card().$('[data-testid="credits-info"]').click();
    await textVisible("Packs expiring first are used first");
    expect(await $('[data-testid="credits-rules"]').isDisplayed()).toBe(true);
    await browser.keys("Escape");
    await $('[data-testid="credits-rules"]').waitForDisplayed({ reverse: true });
    for (const [credits, expected] of [
      ["tiny", "1"],
      ["used", "32"],
    ] as const) {
      await scenario({ ...empty, personal: "active", credits });
      await card().$('[data-testid="credits-refresh"]').click();
      await browser.waitUntil(
        async () =>
          (await card().$('[role="progressbar"]').getAttribute("aria-valuenow")) === expected,
      );
    }
    for (const credits of ["empty", "error", "limit"] as const) {
      await scenario({ ...empty, personal: "active", credits });
      await card().$('[data-testid="credits-refresh"]').click();
      await textVisible(
        credits === "empty"
          ? "No active credits packs"
          : credits === "error"
            ? "Unable to load credits balance"
            : "Monthly purchase limit reached",
      );
      if (credits !== "limit")
        expect(await card().$('[role="progressbar"]').isExisting()).toBe(false);
      if (credits === "limit")
        expect(await card().$('[data-testid="credits-buy"]').isEnabled()).toBe(false);
    }
    const seen = (await requests()).filter((r) => r.path.startsWith("/api/biz/boosterPack/"));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.headers.authorization === "e2e-bigmodel-oauth-token")).toBe(true);
    expect(seen.every((r) => !r.path.endsWith("preview") && !r.path.endsWith("buy"))).toBe(true);
    await scenario({ ...empty, personal: "active", credits: "products-error" });
    await card().$('[data-testid="credits-refresh"]').click();
    await textVisible("Purchase eligibility is unavailable");
    expect(await card().$('[role="progressbar"]').getAttribute("aria-valuenow")).toBe("32");
    expect(await card().$('[data-testid="credits-buy"]').isEnabled()).toBe(false);

    await scenario({ ...empty, personal: "active", credits: "unused" });
    await card().$('[data-testid="credits-refresh"]').click();
    await card().$('[data-testid="credits-buy"]').waitForEnabled();
    for (const entry of ["history", "purchase"] as const) {
      await card()
        .$(`[data-testid="${entry === "history" ? "credits-history" : "credits-buy"}"]`)
        .click();
      const webview = $('[data-testid="coding-plan-embedded-webview"]');
      await webview.waitForExist();
      const src = await webview.getAttribute("src");
      if (!src) throw new Error("missing credits webview source");
      const target = new URL(src);
      expect(target.pathname).toBe("/coding-plan/credits");
      expect(target.searchParams.get("tab")).toBe(entry);
      expect(target.searchParams.get("embedded")).toBe("app");
      await surfaceCoversWindow();
      await $('[data-testid="coding-plan-upgrade-surface"] button[aria-label="Close"]').click();
      await webview.waitForExist({ reverse: true });
    }
    for (const [locale, theme, width] of [
      ["en-US", "zai-light", 1440],
      ["zh-CN", "zai-dark", 780],
    ] as const) {
      await pinE2ELocale(locale);
      await browser.execute((value) => {
        (
          window as Window & { __testActions?: { setTheme(value: string): void } }
        ).__testActions!.setTheme(value);
      }, theme);
      await browser.electron.execute((electron, size) => {
        electron.BrowserWindow.getAllWindows()
          .find((window) => !window.isDestroyed())
          ?.setSize(size, 960);
      }, width);
      await card().$('[data-testid="credits-info"]').click();
      await $('[data-testid="credits-rules"]').waitForDisplayed();
      const overflow = await browser.execute(() => {
        const card = document.querySelector('[data-testid="coding-plan-credits-card"]')!;
        const tooltip = document
          .querySelector('[data-testid="credits-rules"]')!
          .closest('[data-slot="tooltip-content"]')!;
        const bounds = tooltip.getBoundingClientRect();
        return (
          card.scrollWidth > card.clientWidth + 1 || bounds.left < 0 || bounds.right > innerWidth
        );
      });
      expect(overflow).toBe(false);
      if (process.env.ZCODE_E2E_ARTIFACT_DIR)
        await browser.saveScreenshot(
          join(process.env.ZCODE_E2E_ARTIFACT_DIR, `credits-${theme}-${width}.png`),
        );
      await browser.keys("Escape");
    }
  });
  it("CTP-14: 未连接只显示个人和团队购买入口", async function () {
    this.timeout(120000);
    await prepare(empty, "personal", false);
    await textVisible("Not connected");
    await textVisible("Connect to BigModel");
    await models(false);
    await banners(true);
  });
  it("CTP-15: 历史团队订阅不隐藏无权益账号的团队 banner", async function () {
    this.timeout(120000);
    await prepare({ ...empty, team: "expired" }, "personal");
    await textVisible("Not subscribed, enabled after subscription");
    await models(false);
    await banners(true);
    const subscriptions = (await requests()).filter((r) => r.path === "/api/biz/subscription/list");
    expect(subscriptions.length).toBeGreaterThan(0);
    // 账号 Provider 已使用短期项目 Token；旧长期 Key 不会再进入订阅请求。
    const tokens = subscriptions.map((request) =>
      request.headers.authorization?.replace(/^Bearer\s+/i, "").split("."),
    );
    expect(
      tokens.some((parts) => {
        if (parts?.length !== 3) return false;
        const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
        return claims.token_use === "project_access" && claims.api_key === "e2e-key";
      }),
    ).toBe(true);
  });
  for (const team of ["expired", "unassigned", "failure"] as const) {
    it(`CTP-16: 团队 ${team} 不误判为未登录`, async function () {
      this.timeout(120000);
      await prepare({ ...empty, team }, "team");
      await textVisible(
        team === "expired"
          ? "Team plan expired"
          : team === "unassigned"
            ? "Team plan not assigned"
            : "Fetch failed",
      );
      // 权益查询失败/检查中都不能把托管套餐渲染成可手动配置的模型区，
      // 只有重试后确认 purchased 才恢复模型列表。
      await models(false);
      await textVisible("Connect to BigModel", false);
      await textVisible("The selected connection is unavailable", false);
      const detail = (await requests()).filter((r) => r.path.endsWith("querySubscribeDetail"));
      expect(detail.length).toBeGreaterThan(0);
      expect(
        detail.some(
          (r) =>
            r.headers.authorization?.includes("e2e-bigmodel-oauth-token") &&
            r.headers["bigmodel-organization"] === "org-team-a" &&
            r.headers["bigmodel-project"] === "proj-team-a",
        ),
      ).toBe(true);
      if (team === "failure") {
        await scenario({ ...empty, team: "active" });
        await $("button=Retry").click();
        await models(true);
        await textVisible("Fetch failed", false);
        await textVisible("The selected connection is unavailable", false);
      }
    });
  }
  it("CTP-17: HTTP Date 判定过期，不展示旧余额与模型", async function () {
    this.timeout(120000);
    await prepare({ ...empty, start: "expired" }, "start");
    await textVisible("Start Plan expired");
    await textVisible("Today's balance", false);
    await textVisible("E2E_EXPIRED_BALANCE", false);
    await models(false);
    await banners(true);
  });
  it("CTP-18: 同时存在过期和有效 Start，仅显示有效计划", async function () {
    this.timeout(120000);
    await prepare({ ...empty, start: "mixed" }, "start");
    await textVisible("ZCode V3 Start Plan");
    await textVisible("Today's balance");
    await textVisible("E2E_EXPIRED_PLAN", false);
    await textVisible("E2E_EXPIRED_BALANCE", false);
    await models(true);
    await textVisible("Upgrade");
    await textVisible("150%");
  });
  it("CTP-20: Start 待生效只展示套餐卡，不展示模型列表", async function () {
    this.timeout(120000);
    // 待生效时账号权益 pending/entitled=false，但余额快照仍带套餐详情，
    // 不能因为 status=purchased 就渲染“没有配置模型、可添加模型”的配置区。
    await prepare({ ...empty, start: "pending" }, "start");
    await textVisible("ZCode V3 Start Plan");
    await textVisible("Pending");
    await textVisible("Today's balance", false);
    await models(false);
  });
  for (const paid of ["personal", "team"] as const) {
    it(`CTP-19: 有效 ${paid} 权益隐藏 Start 购买及升级入口`, async function () {
      this.timeout(120000);
      await prepare({ ...empty, start: "active", [paid]: "active" }, paid);
      // Start 是独立导航页；打开详情不改写 BigModel 已选的个人/团队连接身份。
      // 先确认付费连接可用，再切换详情，不能把未选定团队伪装成已确认的有效权益。
      await models(true);
      await clickTestIdByDom(
        testId(
          TID_MODEL_PROVIDER_NAV_ITEM,
          `coding-plan:${BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan}`,
        ),
      );
      await textVisible("ZCode V3 Start Plan");
      await models(true);
      await banners(false);
      await textVisible("Upgrade", false);
      await textVisible("150%", false);
      await prepare({ ...empty, start: "expired", [paid]: "active" }, paid);
      await models(true);
      await clickTestIdByDom(
        testId(
          TID_MODEL_PROVIDER_NAV_ITEM,
          `coding-plan:${BUILTIN_MODEL_PROVIDER_IDS.bigmodelStartPlan}`,
        ),
      );
      await textVisible("Start Plan expired");
      await models(false);
      await banners(false);
    });
  }
  it("CTP-CREDITS-CONVERSATION: 低额度购买、耗尽自动使用与返回", async function () {
    this.timeout(180000);
    await prepare(
      { ...empty, personal: "active", personalRemaining: 10, credits: "empty" },
      "personal",
    );
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    await startNewV4Draft();
    await switchV4Model(BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan, "GLM-5.3", "low");
    const banner = () => $('[data-testid="v4-session-quota-banner"]');
    await banner().waitForDisplayed({ timeout: 20000 });
    expect(await banner().getText()).toContain("10%");
    for (const [locale, theme, width] of [
      ["en-US", "zai-light", 1440],
      ["zh-CN", "zai-dark", 780],
      // 窗口最小宽度：横幅按钮换行最多，关闭按钮最容易被挤出或盖住。
      ["zh-CN", "zai-light", 480],
    ] as const) {
      await pinE2ELocale(locale);
      await browser.execute(
        (value) =>
          (
            window as Window & { __testActions?: { setTheme(value: string): void } }
          ).__testActions!.setTheme(value),
        theme,
      );
      await browser.electron.execute(
        (electron, width) =>
          electron.BrowserWindow.getAllWindows()
            .find((w) => !w.isDestroyed())
            ?.setSize(width, 960),
        width,
      );
      await browser.waitUntil(
        async () =>
          browser.execute(() => {
            const node = document.querySelector<HTMLElement>(
              '[data-testid="v4-session-quota-banner"]',
            );
            return Boolean(
              node && node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1,
            );
          }),
        {
          timeout: 20000,
          timeoutMsg: "Quota banner is missing or overflows after changing appearance",
        },
      );
      // 关闭按钮中心点的最上层元素必须是它自己，才能保证不被其他控件盖住。
      expect(
        await browser.execute(() => {
          const close = document.querySelector<HTMLElement>(
            '[data-testid="v4-session-quota-banner"] button[aria-label="Close"], [data-testid="v4-session-quota-banner"] button[aria-label="关闭"]',
          );
          const rect = close?.getBoundingClientRect();
          if (!close || !rect || rect.width === 0) return "missing";
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          return close.contains(hit) ? "ok" : (hit?.outerHTML.slice(0, 160) ?? "none");
        }),
      ).toBe("ok");
      if (process.env.ZCODE_E2E_ARTIFACT_DIR)
        await browser.saveScreenshot(
          join(process.env.ZCODE_E2E_ARTIFACT_DIR, `credits-conversation-${theme}-${width}.png`),
        );
    }
    if (process.env.ZCODE_E2E_ARTIFACT_DIR)
      await browser.saveScreenshot(
        join(process.env.ZCODE_E2E_ARTIFACT_DIR, "credits-conversation-low.png"),
      );
    const buyCredits = $('[data-testid="conversation-credits-buy"]');
    await buyCredits.waitForClickable({ timeout: 20000 });
    await buyCredits.click();
    const webview = $('[data-testid="coding-plan-embedded-webview"]');
    await webview.waitForExist();
    expect(await webview.getAttribute("src")).toContain("tab=purchase");
    await surfaceCoversWindow();
    await scenario({ ...empty, personal: "active", personalRemaining: 80, credits: "unused" });
    let contentsId = 0;
    await browser.waitUntil(
      async () => {
        contentsId = await browser.execute(() => {
          try {
            return (
              document.querySelector('[data-testid="coding-plan-embedded-webview"]') as unknown as {
                getWebContentsId(): number;
              }
            ).getWebContentsId();
          } catch {
            return 0;
          }
        });
        if (!contentsId) return false;
        return browser.electron.execute(async (electron, id) => {
          const guest = electron.webContents.fromId(id);
          if (
            !guest ||
            !(await guest.executeJavaScript(
              'typeof window.zcodeBridge?.notifyPurchaseComplete === "function"',
            ))
          )
            return false;
          await guest.executeJavaScript(
            'setTimeout(() => window.zcodeBridge.notifyPurchaseComplete({ provider: "bigmodel" }), 0); true',
          );
          return true;
        }, contentsId);
      },
      { timeout: 15000, timeoutMsg: "Credits bridge is unavailable" },
    );
    await banner().waitForExist({ reverse: true });
    expect(await webview.isExisting()).toBe(true);
    // 关闭支付页会立即刷新权益。先切换夹具，避免后续聚焦复用仍在飞的旧额度请求。
    await scenario({ ...empty, personal: "active", personalRemaining: 0, credits: "used" });
    await browser.electron.execute(async (electron, id) => {
      await electron.webContents
        .fromId(id)
        ?.executeJavaScript("setTimeout(() => window.zcodeBridge.close(), 0); true");
    }, contentsId);
    await webview.waitForExist({ reverse: true });
    await browser.waitUntil(
      async () => /earliest expiry|优先使用即将到期/.test(await banner().getText()),
      {
        timeout: 20000,
      },
    );
    if (process.env.ZCODE_E2E_ARTIFACT_DIR)
      await browser.saveScreenshot(
        join(process.env.ZCODE_E2E_ARTIFACT_DIR, "credits-conversation-using.png"),
      );
    await banner().$('[data-testid="conversation-credits-history"]').click();
    await webview.waitForExist();
    expect(await webview.getAttribute("src")).toContain("tab=history");
    await surfaceCoversWindow();
    await $(
      '[data-testid="coding-plan-upgrade-surface"] button[aria-label="Close"], [data-testid="coding-plan-upgrade-surface"] button[aria-label="关闭"]',
    ).click();
    await banner().$('button[aria-label="Close"], button[aria-label="关闭"]').click();
    await banner().waitForDisplayed({ reverse: true });
  });
});

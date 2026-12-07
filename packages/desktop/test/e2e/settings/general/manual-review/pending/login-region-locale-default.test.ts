// LRD：登录页默认区域只看操作系统语言，与 ZCode 界面语言无关（WelcomeScreen.resolveLoginRegionForSystemLanguage）。
// LRD-01：系统语言简体中文默认国内；英文、俄文、繁体中文默认海外；界面语言不影响结果。
// LRD-02：点区域切换按钮只切区域，<html lang>（界面语言）保持不变。
// 证据层 L3：真实登录面板里的区域切换按钮。按钮显示「切换到中国」= 当前是海外；该文案在所有语言里都故意保留中文。
// 系统语言用 browser.electron.mock 替换 app.getPreferredSystemLanguages / getLocale，写法同 settings-language-system-default。
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_LOGIN_MENU_ITEM,
  TID_LOGIN_REGION_SWITCH,
  TID_LOGIN_TRIGGER,
  TID_OAUTH_LOGIN_BUTTON,
} from "@zcode/shared/test-ids";
import type { Locale } from "@zcode/shared";
import {
  DEFAULT_WORKSPACE,
  clearAppData,
  clickTestIdByDom,
  getE2EAppDataPaths,
  pinE2ELocale,
  waitForDefaultWorkspaceReady,
  waitForTestIdByDom,
  waitForWorkspaceApp,
} from "#e2e/helpers/desktop-app";
import { skipOccupationOnboardingIfPresent } from "#e2e/helpers/occupation-onboarding";

const SWITCH_TO_DOMESTIC = "切换到中国";
type Region = "domestic" | "global";
/** [系统首选语言, 界面语言, 期望默认区域] */
const CASES: ReadonlyArray<readonly [string, Locale, Region]> = [
  ["zh-Hans-CN", "en-US", "domestic"],
  ["zh-CN", "ru-RU", "domestic"],
  ["en-US", "zh-CN", "global"],
  ["ru-RU", "ru-RU", "global"],
  ["zh-Hant-TW", "zh-CN", "global"],
  ["zh-HK", "en-US", "global"],
];
const artifactDir =
  process.env.ZCODE_E2E_ARTIFACT_DIR ??
  join(getE2EAppDataPaths().homeDir, "login-region-locale-default");

async function openLoginPanel(): Promise<void> {
  // 刷新后头像菜单要等工作区稳定才响应；菜单项没出现就重新点一次。头像菜单依赖真实 pointerdown。
  await browser.waitUntil(
    async () => {
      if (await browser.$(`[data-testid="${TID_OAUTH_LOGIN_BUTTON}"]`).isExisting()) return true;
      const item = await browser.$(`[data-testid="${TID_LOGIN_MENU_ITEM}"]`);
      if (await item.isDisplayed().catch(() => false)) {
        await clickTestIdByDom(TID_LOGIN_MENU_ITEM);
        return false;
      }
      await browser.keys("Escape");
      for (const trigger of await browser.$$(`[data-testid="${TID_LOGIN_TRIGGER}"]`)) {
        if (await trigger.isDisplayed()) {
          await trigger.click();
          break;
        }
      }
      return false;
    },
    { timeout: 30_000, interval: 500, timeoutMsg: "没有打开登录页" },
  );
  await waitForTestIdByDom(TID_LOGIN_REGION_SWITCH);
}

async function readRegionSwitchText(): Promise<string> {
  return (await browser.$(`[data-testid="${TID_LOGIN_REGION_SWITCH}"]`).getText()).trim();
}

async function readHtmlLang(): Promise<string> {
  return browser.execute(() => document.documentElement.lang);
}

async function mockSystemLanguage(tag: string): Promise<() => Promise<void>> {
  const preferred = await browser.electron.mock("app", "getPreferredSystemLanguages");
  const locale = await browser.electron.mock("app", "getLocale");
  await preferred.mockReturnValue([tag]);
  await locale.mockReturnValue(tag);
  return async () => {
    await preferred.mockRestore();
    await locale.mockRestore();
  };
}

describe("LRD：登录页默认区域只看系统语言", () => {
  before(async () => {
    await mkdir(artifactDir, { recursive: true });
  });

  after(async () => {
    await clearAppData();
  });

  it("LRD-01：简体中文系统默认国内，其他系统语言默认海外，界面语言不影响", async function () {
    this.timeout(300_000);
    await skipOccupationOnboardingIfPresent();
    await waitForDefaultWorkspaceReady(30_000);

    for (const [systemTag, locale, expected] of CASES) {
      // 登录页打开时工作区（和 __testActions）被卸载：每轮在工作区先切语言，再打开登录页，读完刷新回到工作区。
      await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30_000);
      const restore = await mockSystemLanguage(systemTag);
      try {
        await pinE2ELocale(locale);
        await openLoginPanel();
        let text = "";
        await browser.waitUntil(
          async () => {
            text = await readRegionSwitchText();
            return expected === "global"
              ? text === SWITCH_TO_DOMESTIC
              : text.length > 0 && text !== SWITCH_TO_DOMESTIC;
          },
          {
            timeout: 10_000,
            timeoutMsg: `系统 ${systemTag}、界面 ${locale} 下应默认${expected === "global" ? "海外" : "国内"}`,
          },
        );
        await browser.saveScreenshot(join(artifactDir, `LRD-01-${systemTag}-${locale}.png`));
      } finally {
        await restore();
      }
      await browser.refresh();
    }
  });

  it("LRD-02：点区域切换按钮只切区域，不改界面语言", async function () {
    this.timeout(120_000);
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 30_000);
    const restore = await mockSystemLanguage("en-US");
    try {
      await pinE2ELocale("ru-RU");
      await openLoginPanel();
      await browser.waitUntil(async () => (await readRegionSwitchText()) === SWITCH_TO_DOMESTIC, {
        timeout: 10_000,
        timeoutMsg: "英文系统下应默认海外",
      });

      // 切到国内：界面语言仍是俄语（旧行为会改成 zh-CN）。
      await clickTestIdByDom(TID_LOGIN_REGION_SWITCH);
      await browser.waitUntil(async () => (await readRegionSwitchText()) !== SWITCH_TO_DOMESTIC, {
        timeout: 10_000,
        timeoutMsg: "点切换后区域没有变成国内",
      });
      expect(await readHtmlLang()).toBe("ru-RU");
      await browser.saveScreenshot(join(artifactDir, "LRD-02-ru-domestic.png"));

      // 切回海外：界面语言仍是俄语（旧行为会改成 en-US）。
      await clickTestIdByDom(TID_LOGIN_REGION_SWITCH);
      await browser.waitUntil(async () => (await readRegionSwitchText()) === SWITCH_TO_DOMESTIC, {
        timeout: 10_000,
        timeoutMsg: "再次点切换后区域没有回到海外",
      });
      expect(await readHtmlLang()).toBe("ru-RU");
      await browser.saveScreenshot(join(artifactDir, "LRD-02-ru-global.png"));
    } finally {
      await restore();
    }
  });
});

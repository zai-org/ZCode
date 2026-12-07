import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_CHAT_MODEL_SELECT_TRIGGER,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_SUBAGENT_BUILT_IN_MODEL_TRIGGER,
  TID_SUBAGENT_ROW,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom, waitForTestIdByDom } from "#e2e/helpers/desktop-app";
import { resolveE2EStorageRoot } from "#e2e/helpers/e2e-runtime-paths";
import { sel } from "#e2e/helpers/selectors";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

/**
 * SE-REV：内置模型默认值修订的一次性重置（docs/subagents-built-in-model-overrides.md「内置模型默认值修订」）。
 * wdio.conf.ts 在启动前为本 spec 写入带旧内置覆盖、没有 builtInModelDefaultsRevision 的 agents-state.json。
 * 启动后设置页应显示「默认」，文件已清空内置覆盖并写入修订标记，插件覆盖与禁用列表保留。
 */
const CASE_TIMEOUT_MS = 240_000;
const DEFAULT_LABEL = "Default";
const STATE_FILE = join(resolveE2EStorageRoot(), "v2", "agents-state.json");
const PLUGIN_AGENT_ID = "plugin:e2e-defaults-revision@e2e-fixture:reviewer";

describe("Settings 内置模型默认值修订 E2E", () => {
  before(async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E();
    await setRendererLocale("en-US");
  });

  after(async () => {
    await clearAppData();
  });

  it("SE-REV: 旧覆盖且无修订标记的 state 启动后重置为「默认」并写入标记", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
      timeout: 15_000,
      timeoutMsg: "没有找到设置入口按钮",
    });
    await waitForTestIdByDom(TID_SETTINGS_PAGE, { timeout: 15_000, timeoutMsg: "设置页没有渲染" });
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "subagents"), {
      timeout: 15_000,
      timeoutMsg: "设置页没有出现 subagents 分区入口",
    });

    for (const name of ["general-purpose", "Explore"]) {
      const row = $(sel(testId(TID_SUBAGENT_ROW, name)));
      await row.waitForDisplayed({ timeout: 15_000 });
      await browser.waitUntil(
        async () =>
          (await row
            .$(sel(testId(TID_SUBAGENT_BUILT_IN_MODEL_TRIGGER, name)))
            .getAttribute("data-model-current-value")) === "inherit" &&
          (await row.$(sel(TID_CHAT_MODEL_SELECT_TRIGGER)).getText()).trim() === DEFAULT_LABEL,
        { timeout: 15_000, timeoutMsg: `${name} 的旧覆盖没有被重置为「默认」` },
      );
    }

    const state = JSON.parse(await readFile(STATE_FILE, "utf8")) as Record<string, unknown>;
    expect(state.builtInModelDefaultsRevision).toBe(1);
    expect(state.builtInModelSelectionOverrides).toEqual({});
    // 只清内置覆盖，插件覆盖与禁用列表不动。
    expect(Object.keys(state.pluginAgentModelSelectionOverrides as object)).toEqual([
      PLUGIN_AGENT_ID,
    ]);
    expect(state.disabledAgentIds).toEqual(["user:user:e2e-defaults-revision"]);
  });
});

async function setRendererLocale(locale: "en-US") {
  const changed = await browser.execute((nextLocale) => {
    const actions = (window as typeof window & { __testActions?: Record<string, unknown> })
      .__testActions;
    const setLocale = actions?.setLocale;
    if (typeof setLocale !== "function") return false;
    (setLocale as (value: string) => void)(nextLocale);
    return true;
  }, locale);
  if (!changed) throw new Error(`缺少 renderer locale test action: ${locale}`);
}

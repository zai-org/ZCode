import { encodeCustomModelValue } from "@zcode/shared";
import {
  TID_CHAT_MODEL_SELECT_GROUP,
  TID_CHAT_MODEL_SELECT_ITEM,
  TID_CHAT_MODEL_SELECT_TRIGGER,
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_SUBAGENT_BUILT_IN_MODEL_TRIGGER,
  TID_SUBAGENT_ROW,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  readAgentsState,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import { UPSTREAM_MODEL, UPSTREAM_PROVIDER_ID } from "#e2e/helpers/upstream-provider";
import { sel } from "#e2e/helpers/selectors";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

/**
 * SE-INH：设置页内置子智能体的「跟随主模型」（docs/subagents-built-in-model-overrides.md「UI 语义」）。
 * 三种状态「默认 / 跟随主模型 / 具体模型」互斥，保存是一次 service 调用，
 * 关闭设置再打开后仍显示已保存的状态，agents-state.json 里字段与互斥关系正确。
 */
const CASE_TIMEOUT_MS = 240_000;
const AGENT_NAMES = ["general-purpose", "Explore"] as const;
const PRIMARY_MODEL = encodeCustomModelValue(UPSTREAM_PROVIDER_ID, UPSTREAM_MODEL);
// 触发器只显示状态名，不随会话模型变化；规则说明只在悬停「默认」选项时的气泡里。
const DEFAULT_LABEL = "Default";
const FOLLOW_MAIN_LABEL = "Follow main model";
const FOOTER_DEFAULT = "subagent-model:built-in-default";
const FOOTER_FOLLOW_MAIN = "subagent-model:follow-main";

describe("Settings 内置子智能体「跟随主模型」E2E", () => {
  before(async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E();
    await setRendererLocale("en-US");
    await openSubagentSettings();
  });

  after(async () => {
    await clearAppData();
  });

  for (const name of AGENT_NAMES) {
    it(`SE-INH-${name}: 默认 → 跟随主模型 → 重开仍显示 → 默认，字段互斥落盘`, async function () {
      this.timeout(CASE_TIMEOUT_MS);

      // 初始为「默认」。
      await expectTrigger(name, "inherit", DEFAULT_LABEL);

      await chooseFooterAction(name, FOOTER_FOLLOW_MAIN);
      await waitForState(
        (state) => inheritList(state).includes(name) && !hasOverride(state, name),
        `${name} 选「跟随主模型」后 agents-state.json 没有写入 builtInModelInheritParent`,
      );
      await expectTrigger(name, "follow-main", FOLLOW_MAIN_LABEL);

      // 关掉设置再打开：展示来自已落盘状态，不是组件本地草稿。
      await reopenSubagentSettings();
      await expectTrigger(name, "follow-main", FOLLOW_MAIN_LABEL);

      // 具体模型与「跟随主模型」互斥：选具体模型后从列表移除并写入覆盖。
      await selectModel(name, PRIMARY_MODEL);
      await waitForState(
        (state) => hasOverride(state, name) && !inheritList(state).includes(name),
        `${name} 选具体模型后没有移除 builtInModelInheritParent`,
      );

      // 回到「跟随主模型」：删覆盖并加入列表。
      await chooseFooterAction(name, FOOTER_FOLLOW_MAIN);
      await waitForState(
        (state) => inheritList(state).includes(name) && !hasOverride(state, name),
        `${name} 从具体模型改回「跟随主模型」后覆盖没有删除`,
      );

      // 「默认」：两处都清。
      await chooseFooterAction(name, FOOTER_DEFAULT);
      await waitForState(
        (state) => !inheritList(state).includes(name) && !hasOverride(state, name),
        `${name} 选「默认」后 agents-state.json 没有清空`,
      );
      await expectTrigger(name, "inherit", DEFAULT_LABEL);
      await reopenSubagentSettings();
      await expectTrigger(name, "inherit", DEFAULT_LABEL);
    });
  }
});

function rowScope(name: string) {
  return sel(testId(TID_SUBAGENT_ROW, name));
}

async function expectTrigger(name: string, value: string, label: string) {
  const marker = $(rowScope(name)).$(sel(testId(TID_SUBAGENT_BUILT_IN_MODEL_TRIGGER, name)));
  await browser.waitUntil(
    async () =>
      (await marker.getAttribute("data-model-current-value")) === value &&
      // 整段相等：只判断包含的话，旧的长文案「Default (Coding Plan uses …)」也能通过。
      (await $(rowScope(name)).$(sel(TID_CHAT_MODEL_SELECT_TRIGGER)).getText()).trim() === label,
    { timeout: 15_000, timeoutMsg: `${name} 的模型控件没有显示 ${value} / ${label}` },
  );
}

async function openTrigger(name: string) {
  const trigger = $(rowScope(name)).$(sel(TID_CHAT_MODEL_SELECT_TRIGGER));
  await trigger.waitForClickable({ timeout: 15_000 });
  await trigger.click();
}

async function chooseFooterAction(name: string, action: string) {
  await openTrigger(name);
  const item = $(`[data-model-footer-action="${action}"]`);
  await item.waitForClickable({ timeout: 15_000, timeoutMsg: `没有出现下拉项 ${action}` });
  await item.click();
}

async function selectModel(name: string, model: string) {
  await openTrigger(name);
  const itemTestId = testId(TID_CHAT_MODEL_SELECT_ITEM, model);
  const groupTestId = testId(
    TID_CHAT_MODEL_SELECT_GROUP,
    `registry-provider:${UPSTREAM_PROVIDER_ID}`,
  );
  await browser.waitUntil(
    () =>
      browser.execute(
        (item, group) =>
          Boolean(
            document.querySelector(`[data-testid="${item}"]`) ||
            document.querySelector(`[data-testid="${group}"]`),
          ),
        itemTestId,
        groupTestId,
      ),
    { timeout: 15_000, timeoutMsg: `模型菜单没有出现 ${model}` },
  );
  // 分组默认折叠时，先展开分组再点模型。
  await browser.execute(
    (item, group) => {
      if (document.querySelector(`[data-testid="${item}"]`)) return;
      document.querySelector<HTMLElement>(`[data-testid="${group}"]`)?.click();
    },
    itemTestId,
    groupTestId,
  );
  await browser.waitUntil(
    () =>
      browser.execute(
        (item) => Boolean(document.querySelector(`[data-testid="${item}"]`)),
        itemTestId,
      ),
    { timeout: 15_000, timeoutMsg: `模型菜单没有出现 ${model}` },
  );
  await browser.execute((item) => {
    document.querySelector<HTMLElement>(`[data-testid="${item}"]`)?.click();
  }, itemTestId);
  await browser.waitUntil(
    async () =>
      (await $(rowScope(name))
        .$(sel(testId(TID_SUBAGENT_BUILT_IN_MODEL_TRIGGER, name)))
        .getAttribute("data-model-current-value")) === model,
    { timeout: 15_000, timeoutMsg: `${name} 的模型控件没有切换到 ${model}` },
  );
}

function inheritList(state: Record<string, unknown>): string[] {
  const value = state.builtInModelInheritParent;
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function hasOverride(state: Record<string, unknown>, name: string): boolean {
  const map = state.builtInModelSelectionOverrides;
  return Boolean(map && typeof map === "object" && (map as Record<string, unknown>)[name]);
}

async function waitForState(
  predicate: (state: Record<string, unknown>) => boolean,
  timeoutMsg: string,
) {
  await browser.waitUntil(async () => predicate(await readAgentsState()), {
    timeout: 15_000,
    timeoutMsg,
  });
}

async function openSubagentSettings() {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "没有找到设置入口按钮",
  });
  await waitForTestIdByDom(TID_SETTINGS_PAGE, { timeout: 15_000, timeoutMsg: "设置页没有渲染" });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "subagents"), {
    timeout: 15_000,
    timeoutMsg: "设置页没有出现 subagents 分区入口",
  });
  await waitForTestIdByDom(testId(TID_SUBAGENT_ROW, "general-purpose"));
  await waitForTestIdByDom(testId(TID_SUBAGENT_ROW, "Explore"));
}

async function reopenSubagentSettings() {
  await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "设置页没有返回按钮",
  });
  await openSubagentSettings();
}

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

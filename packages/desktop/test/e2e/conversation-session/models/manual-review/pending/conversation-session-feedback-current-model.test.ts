// FB-MODEL-01–10：从客户端提交的反馈单必须带上提交时所在会话正在用的模型。
//
// 回归背景：3.12.1 的供应商重构把模型选择从 workspace configOptions 挪到了各会话自己的配置里，
// 反馈表单仍在旧位置找，于是每张人写的反馈单「当前模型型号」都是「未上报」。
// 这里走真实链路：真实应用 → 反馈入口 → Host feedbackService → HTTP；
// 只把反馈接口基址改到本机替身（见 helpers/feedback-api-mock-server.ts），断言替身实际收到的请求体，
// 不向线上反馈平台创建工单。
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_FEEDBACK_LOGS_OPT_IN,
  TID_SETTINGS_PAGE,
  TID_TASK_ITEM,
  TID_TASK_SETTINGS_BUTTON,
  TID_WORKSPACE_HELP_MENU_TRIGGER,
} from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { openAutomationsPage } from "#e2e/helpers/dynamic-workflow-gray";
import {
  readFeedbackApiMockState,
  type FeedbackApiMockTicketRequest,
} from "#e2e/helpers/feedback-api-mock-server";
import {
  UPSTREAM_MODEL,
  UPSTREAM_PROVIDER_ID,
  UPSTREAM_SECONDARY_MODEL,
  ensureUpstreamModelForE2E,
  selectUpstreamModelById,
} from "#e2e/helpers/upstream-provider";
import {
  getV4ModelConfig,
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  selectV4TaskById,
  sendV4Prompt,
  startNewV4Draft,
  switchV4Model,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const CASE_TIMEOUT_MS = 180000;
const SESSION_MODEL_SOURCE = "当前会话正在使用的模型";

interface ExpectedModel {
  provider: string;
  model: string;
  thought: string;
  source: string;
  marker: string;
}

async function openHelpMenuItem(label: string) {
  // 设置页打开时工作区的帮助按钮仍在 DOM 里但被盖住；点当前真正可点的那一个。
  const helpTriggers = $$(`[data-testid="${TID_WORKSPACE_HELP_MENU_TRIGGER}"]`);
  let helpTrigger: WebdriverIO.Element | undefined;
  await browser.waitUntil(
    async () => {
      for await (const candidate of helpTriggers) {
        if (await candidate.isClickable()) {
          helpTrigger = candidate;
          return true;
        }
      }
      return false;
    },
    { timeout: 15000, timeoutMsg: "没有可点击的帮助菜单按钮" },
  );
  await helpTrigger!.click();
  await $(`//*[@role="menuitem" and contains(.,"${label}")]`).click();
}

async function openTaskFeedbackFromSidebar(sessionId: string) {
  const row = $(`[data-testid="${TID_TASK_ITEM}-${sessionId}"]`);
  await row.waitForDisplayed({ timeout: 15000 });
  await row.click({ button: "right" });
  const item = $('//*[@role="menuitem" and normalize-space(.)="反馈问题"]');
  await item.waitForDisplayed({ timeout: 15000 });
  await item.click();
}

async function waitForNewTicket(before: number): Promise<FeedbackApiMockTicketRequest> {
  await browser.waitUntil(async () => (await readFeedbackApiMockState()).tickets.length > before, {
    timeout: 30000,
    timeoutMsg: "反馈接口替身没有收到创建工单请求",
  });
  const state = await readFeedbackApiMockState();
  expect(state.unexpectedRequests).toEqual([]);
  return state.tickets.at(-1)!;
}

async function closeFeedbackDialogs() {
  // 不带附件时提交成功后弹窗会留在「我的反馈」；主动关掉，避免遮住下一步操作。
  await browser.waitUntil(
    async () => {
      const dialogs = await $$('[role="dialog"]').filter((dialog) => dialog.isDisplayed());
      if (dialogs.length === 0) return true;
      await browser.keys("Escape");
      return false;
    },
    { timeout: 15000, interval: 500, timeoutMsg: "反馈弹窗没有关闭" },
  );
}

/** 填写并提交已经打开的问题上报表单，返回替身收到的创建工单请求。 */
async function submitOpenedFeedbackForm(
  description: string,
): Promise<FeedbackApiMockTicketRequest> {
  const before = (await readFeedbackApiMockState()).tickets.length;
  const submit = $("button=提交反馈");
  await submit.waitForDisplayed({ timeout: 10000 });
  // 关掉默认勾选的诊断日志：本例只验证工单正文和环境字段，替身不实现附件上传。
  const logs = $(`[data-testid="${TID_FEEDBACK_LOGS_OPT_IN}"]`);
  await logs.waitForDisplayed({ timeout: 10000 });
  if ((await logs.getAttribute("aria-checked")) === "true") await logs.click();
  await expect(logs).toHaveAttribute("aria-checked", "false");
  const dialog = submit.$('./ancestor::*[@role="dialog"]');
  await dialog.$("textarea").setValue(description);
  await submit.click();
  const ticket = await waitForNewTicket(before);
  await closeFeedbackDialogs();
  return ticket;
}

async function submitFeedbackFromHelpMenu(
  description: string,
): Promise<FeedbackApiMockTicketRequest> {
  await openHelpMenuItem("问题上报");
  return submitOpenedFeedbackForm(description);
}

function expectTicketCarriesModel(ticket: FeedbackApiMockTicketRequest, expected: ExpectedModel) {
  const description = ticket.content?.description ?? "";
  expect(description).toContain(expected.marker);
  expect(ticket.environment).toMatchObject({
    agent_model: `${expected.provider}/${expected.model}`,
    agent_model_display: expected.model,
  });
  expect(description).toContain(`当前模型型号: ${expected.model}`);
  expect(description).toContain(`模型标识: ${expected.provider}/${expected.model}`);
  expect(description).toContain(`推理档位: ${expected.thought || "无"}`);
  expect(description).toContain(`模型来源: ${expected.source}`);
  // 有模型的工单里不能出现占位词。
  expect(description).not.toContain("未上报");
}

async function waitForEstablishedSession(): Promise<string> {
  await waitForV4Pane(
    (snapshot) => snapshot.sessionId !== "draft" && snapshot.sessionId !== null,
    "会话没有建立",
    45000,
  );
  return (await getV4PaneSnapshot()).sessionId!;
}

describe("反馈单带当前模型（manual review）", () => {
  // 会话 A：主模型，首轮建立后把档位调到 max；会话 B：从新任务草稿改选第二个模型后建立。
  let sessionA = "";
  let sessionB = "";
  let sessionBThought = "";

  before(async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E();
    // 第二条会话要用另一个模型，才能分清工单取的是哪条会话。
    await ensureUpstreamModelForE2E(UPSTREAM_SECONDARY_MODEL);
    // 帮助菜单与提交按钮按文案定位，固定界面语言。
    await pinE2ELocale("zh-CN");
  });

  after(async () => {
    // 留下替身实际收到的请求体，供人工复核工单里到底写了什么。
    const state = await readFeedbackApiMockState();
    const evidenceDirectory = join(process.cwd(), ".e2e-artifacts", "feedback-current-model");
    await mkdir(evidenceDirectory, { recursive: true });
    await writeFile(
      join(evidenceDirectory, `received-tickets-${process.platform}.json`),
      JSON.stringify(state, null, 2),
      "utf8",
    );
    // 测试池只回传日志；把每张工单的模型字段打一行摘要，跨平台复核时不用下载现场。
    for (const ticket of state.tickets) {
      const modelLines = (ticket.content?.description ?? "")
        .split("\n")
        .filter((line) => /^(当前模型型号|推理档位|模型来源|输入框已改选)/.test(line));
      console.log(
        `[feedback-current-model] platform=${process.platform} title=${ticket.title} agent_model=${String(ticket.environment?.agent_model)} ${modelLines.join(" | ")}`,
      );
    }
    await browser.keys("Escape");
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("FB-MODEL-01: 会话内提交，工单带上会话正在用的模型和推理档位", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await sendV4Prompt("E2E_FEEDBACK_CURRENT_MODEL_SEED 建立会话");
    await waitForV4TimelineContaining("FEEDBACK_CURRENT_MODEL_SEED_OK", 45000);
    sessionA = await waitForEstablishedSession();
    const config = await getV4ModelConfig();
    expect(config.provider).toBe(UPSTREAM_PROVIDER_ID);
    expect(config.model).toBe(UPSTREAM_MODEL);

    const ticket = await submitFeedbackFromHelpMenu("FEEDBACK_TEXT_IN_SESSION");
    expectTicketCarriesModel(ticket, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      thought: config.thought ?? "",
      source: SESSION_MODEL_SOURCE,
      marker: "FEEDBACK_TEXT_IN_SESSION",
    });
  });

  it("FB-MODEL-02: 会话内调档后提交，工单跟随会话当前配置而不是旧值", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await switchV4Model(UPSTREAM_PROVIDER_ID, UPSTREAM_MODEL, "max");
    await browser.waitUntil(async () => (await getV4ModelConfig()).thought === "max", {
      timeout: 30000,
      timeoutMsg: "会话模型配置没有更新为 max 档位",
    });

    const ticket = await submitFeedbackFromHelpMenu("FEEDBACK_TEXT_AFTER_SWITCH");
    expectTicketCarriesModel(ticket, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      thought: "max",
      source: SESSION_MODEL_SOURCE,
      marker: "FEEDBACK_TEXT_AFTER_SWITCH",
    });
  });

  it("FB-MODEL-03: 设置页里提交，工单带上最近所在会话的模型并标明不在会话页", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
      timeout: 15000,
      timeoutMsg: "没有找到设置入口按钮",
    });
    const settingsPage = $(`[data-testid="${TID_SETTINGS_PAGE}"]`);
    await settingsPage.waitForDisplayed({ timeout: 15000 });

    const ticket = await submitFeedbackFromHelpMenu("FEEDBACK_TEXT_IN_SETTINGS");
    expectTicketCarriesModel(ticket, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      thought: "max",
      source: `${SESSION_MODEL_SOURCE}；提交时不在会话页，取最近所在的会话`,
      marker: "FEEDBACK_TEXT_IN_SETTINGS",
    });

    await $('[data-testid="settings-back-button"]').click();
    await settingsPage.waitForDisplayed({ reverse: true, timeout: 15000 });
  });

  it("FB-MODEL-04: 新任务草稿里提交，工单带上输入框所选模型并标明来源", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await startNewV4Draft();
    await selectUpstreamModelById(UPSTREAM_SECONDARY_MODEL, {
      includePlainModelFallback: false,
      providerId: UPSTREAM_PROVIDER_ID,
    });
    await browser.waitUntil(
      async () => (await getV4ModelConfig()).model === UPSTREAM_SECONDARY_MODEL,
      { timeout: 30000, timeoutMsg: "新任务草稿没有切到第二个模型" },
    );
    const config = await getV4ModelConfig();
    expect(UPSTREAM_SECONDARY_MODEL).not.toBe(UPSTREAM_MODEL);

    const ticket = await submitFeedbackFromHelpMenu("FEEDBACK_TEXT_IN_DRAFT");
    expectTicketCarriesModel(ticket, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_SECONDARY_MODEL,
      thought: config.thought ?? "",
      source: "新任务草稿输入框所选模型（尚未发送）",
      marker: "FEEDBACK_TEXT_IN_DRAFT",
    });
  });

  it("FB-MODEL-05: 在两条会话之间切换，工单跟随当前打开的那一条", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await sendV4Prompt("E2E_FEEDBACK_CURRENT_MODEL_SECOND 建立第二条会话");
    await waitForV4TimelineContaining("FEEDBACK_CURRENT_MODEL_SECOND_OK", 45000);
    sessionB = await waitForEstablishedSession();
    expect(sessionB).not.toBe(sessionA);
    const configB = await getV4ModelConfig();
    expect(configB.model).toBe(UPSTREAM_SECONDARY_MODEL);
    sessionBThought = configB.thought ?? "";

    const ticketB = await submitFeedbackFromHelpMenu("FEEDBACK_TEXT_SESSION_B");
    expectTicketCarriesModel(ticketB, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_SECONDARY_MODEL,
      thought: sessionBThought,
      source: SESSION_MODEL_SOURCE,
      marker: "FEEDBACK_TEXT_SESSION_B",
    });

    await selectV4TaskById(sessionA);
    await browser.waitUntil(
      async () => {
        const config = await getV4ModelConfig();
        return config.model === UPSTREAM_MODEL && config.thought === "max";
      },
      { timeout: 30000, timeoutMsg: "切回会话 A 后输入框没有恢复主模型和 max 档位" },
    );
    const ticketA = await submitFeedbackFromHelpMenu("FEEDBACK_TEXT_BACK_TO_SESSION_A");
    expectTicketCarriesModel(ticketA, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      thought: "max",
      source: SESSION_MODEL_SOURCE,
      marker: "FEEDBACK_TEXT_BACK_TO_SESSION_A",
    });
  });

  it("FB-MODEL-06: 任务右键反馈只认所指的会话，未打开时写明读不到", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    // 当前打开的是会话 A；对未打开的会话 B 右键反馈，不能拿 A 的模型顶替。
    await openTaskFeedbackFromSidebar(sessionB);
    const ticketB = await submitOpenedFeedbackForm("FEEDBACK_TEXT_TASK_NOT_OPEN");
    const descriptionB = ticketB.content?.description ?? "";
    expect(descriptionB).toContain("FEEDBACK_TEXT_TASK_NOT_OPEN");
    // 型号一行沿用下游认识的占位词，原因另起一行。
    expect(descriptionB).toContain("当前模型型号: 未上报\n");
    expect(descriptionB).toContain("未上报原因: 反馈所指的任务未打开，读不到它的模型");
    expect(descriptionB).not.toContain("模型标识:");
    expect(ticketB.environment).not.toHaveProperty("agent_model");
    expect(ticketB.environment).not.toHaveProperty("agent_model_display");

    // 对当前打开的会话 A 右键反馈，带上 A 的模型。
    await openTaskFeedbackFromSidebar(sessionA);
    const ticketA = await submitOpenedFeedbackForm("FEEDBACK_TEXT_TASK_OPEN");
    expectTicketCarriesModel(ticketA, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      thought: "max",
      source: SESSION_MODEL_SOURCE,
      marker: "FEEDBACK_TEXT_TASK_OPEN",
    });
  });

  it("FB-MODEL-07: 给产品提需求同样带上当前会话的模型", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    const before = (await readFeedbackApiMockState()).tickets.length;
    await openHelpMenuItem("给产品提需求");
    const submit = $("button=提交需求");
    await submit.waitForDisplayed({ timeout: 10000 });
    const dialog = submit.$('./ancestor::*[@role="dialog"]');
    const fields = await dialog.$$("textarea");
    expect(fields.length).toBe(2);
    await fields[0]!.setValue("FEEDBACK_TEXT_FEATURE_REQUEST");
    await fields[1]!.setValue("FEEDBACK_TEXT_FEATURE_SOLUTION");
    await submit.click();
    const ticket = await waitForNewTicket(before);
    await closeFeedbackDialogs();

    expect(ticket.content?.category).toBe("feature");
    expectTicketCarriesModel(ticket, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      thought: "max",
      source: SESSION_MODEL_SOURCE,
      marker: "FEEDBACK_TEXT_FEATURE_REQUEST",
    });
  });

  it("FB-MODEL-08: 刷新窗口后重新打开历史会话，工单仍带上该会话的模型", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await browser.refresh();
    await pinE2ELocale("zh-CN");
    await selectV4TaskById(sessionA, 60000);
    await browser.waitUntil(
      async () => {
        const config = await getV4ModelConfig();
        return config.model === UPSTREAM_MODEL && config.thought === "max";
      },
      { timeout: 60000, timeoutMsg: "刷新后会话 A 的模型配置没有恢复" },
    );

    const ticket = await submitFeedbackFromHelpMenu("FEEDBACK_TEXT_AFTER_RELOAD");
    expectTicketCarriesModel(ticket, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      thought: "max",
      source: SESSION_MODEL_SOURCE,
      marker: "FEEDBACK_TEXT_AFTER_RELOAD",
    });
  });

  it("FB-MODEL-09: 自动化页替换掉会话区后提交，工单仍带上刚才所在会话的模型", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    // 自动化页会卸载会话窗格；此前这种情况会被当成「没有打开的会话」。
    await openAutomationsPage();

    const ticket = await submitFeedbackFromHelpMenu("FEEDBACK_TEXT_IN_AUTOMATIONS");
    expectTicketCarriesModel(ticket, {
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      thought: "max",
      source: `${SESSION_MODEL_SOURCE}；提交时不在会话页，取最近所在的会话`,
      marker: "FEEDBACK_TEXT_IN_AUTOMATIONS",
    });
  });

  it("FB-MODEL-10: 会话窗格已卸载时对该会话右键反馈，不读它关闭前留下的记录", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    // 接上一条：仍在自动化页，会话 A 的窗格已卸载。没有指明会话的反馈可以取最近所在的会话，
    // 指明了会话 A 的反馈则必须如实写「未打开」，不能带上可能已过期的模型。
    await openTaskFeedbackFromSidebar(sessionA);
    const ticket = await submitOpenedFeedbackForm("FEEDBACK_TEXT_TASK_DETACHED");
    const description = ticket.content?.description ?? "";
    expect(description).toContain("FEEDBACK_TEXT_TASK_DETACHED");
    expect(description).toContain("当前模型型号: 未上报\n");
    expect(description).toContain("未上报原因: 反馈所指的任务未打开，读不到它的模型");
    expect(description).not.toContain("模型标识:");
    expect(ticket.environment).not.toHaveProperty("agent_model");
    expect(ticket.environment).not.toHaveProperty("agent_model_display");
  });
});

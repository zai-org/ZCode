import {
  SLASH_WORKFLOW_OPTION_ID,
  closeSlashPanel,
  expectDeferredWorkflowToolSurface,
  openAgentBehaviorSettings,
  openSlashPanelWithCatalogReady,
  readDynamicWorkflowGrayMockStatus,
  selectDynamicWorkflowMode,
} from "#e2e/helpers/dynamic-workflow-gray";
import { clearAppData, pinE2ELocale, readSettings } from "#e2e/helpers/desktop-app";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  startNewV4Draft,
  waitForV4AssistantMessageContaining,
  waitForV4Pane,
} from "#e2e/helpers/v4-conversation";

// DWG-25（docs/dynamic-workflow/launch.md「When it takes effect」）：服务端下发 alwaysOn（文件名命中
// always-on 档）。草稿在改设置前就已打开，它的预热会话已按 alwaysOn 建好工具面；用户在设置里选「关闭」
// 再回到这个草稿发第一条消息，模型请求里不能有工作流工具。
// 旧实现不作废草稿，预热会话沿用旧工具面，这条消息照样带十个工作流工具，`/workflow` 也能起工作流。
//
// case-local 回放只决定模型回答；预热、作废重建、CLI 策略重发与工具面注册都走产品链路，
// 断言读的是真实发出的模型请求（工具面断言与 DWG-24 / DWO 共用）。
const ASK_MARKER = "E2E_DWG25_ASK";
const REPLY_MARKER = "E2E_DWG25_OK";

describe("动态工作流用户选择 · 改设置前已打开的草稿", () => {
  before(async () => {
    await prepareV4ConversationE2E();
    // 断言中文文案：固定界面语言，不跟随宿主系统语言（容器里默认英文）。
    await pinE2ELocale("zh-CN");
  });
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("DWG-25 选关闭后回到已打开的草稿，首条消息不带工作流工具", async function () {
    this.timeout(240_000);

    const status = await readDynamicWorkflowGrayMockStatus();
    expect(status.scenario).toBe("alwaysOn");
    await browser.waitUntil(
      async () => (await readDynamicWorkflowGrayMockStatus()).configRequests > 0,
      { timeout: 60_000, timeoutMsg: "Host 没有向 case-local 配置网关请求 /client/configs" },
    );

    // 1) 打开草稿：目录送达且列出 `workflow`，预热会话随草稿打开即按 alwaysOn 建立。
    await startNewV4Draft();
    expect(await openSlashPanelWithCatalogReady()).toContain(SLASH_WORKFLOW_OPTION_ID);
    await closeSlashPanel();

    // 2) 设置里选「关闭」，写进设置文件。
    await openAgentBehaviorSettings();
    await selectDynamicWorkflowMode("disabled");
    await browser.waitUntil(async () => (await readSettings()).dynamicWorkflowMode === "disabled", {
      timeout: 15_000,
      timeoutMsg: "选择「关闭」没有写进设置文件",
    });

    // 3) 回到同一个草稿（草稿到草稿的「新任务」不清目录、不换草稿）：目录已重读，不再列出 `workflow`。
    // 先等目录作为「草稿已按新模式重建」的屏障，再发消息。
    await startNewV4Draft();
    expect(await openSlashPanelWithCatalogReady()).not.toContain(SLASH_WORKFLOW_OPTION_ID);
    await closeSlashPanel();

    // 4) 发第一条消息：请求带工具面（有 Agent），但没有十个工作流工具，Agent/Task 描述无 CreateWorkflow 行。
    await sendV4Prompt(`${ASK_MARKER} 请简单回复一句。`);
    await waitForV4AssistantMessageContaining(REPLY_MARKER, 60_000);
    await waitForV4Pane((pane) => !pane.canStop, "DWG-25: 轮次没有结束", 60_000);
    await expectDeferredWorkflowToolSurface(ASK_MARKER);
  });
});

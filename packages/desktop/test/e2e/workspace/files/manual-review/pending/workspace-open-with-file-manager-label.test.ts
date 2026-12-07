import { PlatformChannels } from "@zcode/shared";
import { clearAppData, pinE2ELocale } from "#e2e/helpers/desktop-app";
import {
  E2E_REPLY_TOKEN,
  buildReadonlyToolPrompt,
  ensureReadonlyToolFixtureFile,
} from "#e2e/helpers/conversation-session";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

// 1x1 透明 PNG，只用来让菜单项渲染图标，不参与断言。
const ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/**
 * 工作区标题栏「选择打开方式」菜单里系统文件管理器的显示名跟随界面语言。
 *
 * 缺陷：main 侧 Windows 条目 `{ id: "explorer", name: "资源管理器" }` 写死中文，
 * 英文界面下菜单仍显示「资源管理器」。Linux 容器里 main 不会返回 explorer 条目，
 * 所以这里替换 GetInstalledEditors 的 main handler，按修复前的 main 返回值（中文 name）
 * 注入 explorer 条目，验证 UI 按 editor id 取当前语言文案，不再直接显示 main 下发的 name。
 * 每个 spec 文件独占一次应用启动，handler 替换不会影响其他用例。
 */
describe("工作区打开方式：系统文件管理器名称 i18n", () => {
  after(async () => {
    await clearAppData();
  });

  it("WS-OPEN-WITH-01: 英文界面显示 File Explorer，中文界面显示资源管理器，其它编辑器名不变", async function () {
    this.timeout(180_000);

    // 标题栏按钮只在有活动任务时挂载，挂载时查询一次已安装编辑器；先替换 handler 再建任务。
    await browser.electron.execute(
      (electron, channel, icon) => {
        electron.ipcMain.removeHandler(channel);
        electron.ipcMain.handle(channel, () => [
          { id: "explorer", name: "资源管理器", iconDataUrl: icon },
          { id: "vscode", name: "VS Code", iconDataUrl: icon },
        ]);
      },
      PlatformChannels.GetInstalledEditors,
      ICON,
    );

    await ensureReadonlyToolFixtureFile();
    await prepareV4ConversationE2E();
    const marker = `E2E_OPEN_WITH_FILE_MANAGER_LABEL_${Date.now()}`;
    await sendV4Prompt(buildReadonlyToolPrompt(marker));
    await waitForV4TimelineContaining(E2E_REPLY_TOKEN, 90_000);
    await waitForV4Pane(
      (snapshot) =>
        !snapshot.canStop && Boolean(snapshot.sessionId) && snapshot.sessionId !== "draft",
      "前置任务没有完成",
      90_000,
    );

    await pinE2ELocale("en-US");
    expect(await readOpenWithMenuLabels()).toEqual(["File Explorer", "VS Code"]);

    // 不重新查询直接切换语言：显示名在渲染时按当前语言取，已加载的列表也要跟着变。
    await pinE2ELocale("zh-CN");
    expect(await readOpenWithMenuLabels()).toEqual(["资源管理器", "VS Code"]);
  });
});

async function readOpenWithMenuLabels(): Promise<string[]> {
  const trigger = await browser.$(
    'button[aria-label="Choose app"], button[aria-label="选择打开方式"]',
  );
  await trigger.waitForClickable({ timeout: 30_000 });
  await trigger.click();
  const menu = await browser.$('[data-slot="dropdown-menu-content"][data-state="open"]');
  await menu.waitForDisplayed({ timeout: 10_000 });
  const labels = await menu
    .$$('[role="menuitemradio"]')
    .map(async (item) => (await item.getText()).trim());
  await browser.keys("Escape");
  await menu.waitForDisplayed({ reverse: true, timeout: 10_000 });
  return labels;
}

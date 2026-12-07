// PV4-11：stable compact 覆盖 latest user query 后，edit 仍在原 session 做 branch cut。
// compact summary 与旧回复退出 active branch，模型只收到编辑后的 intent，不创建 child，
// 不注入 rewind reminder；UI 与 cold transcript 都以 branch cut 为第一层权威。
import { TID_V4_COMPOSER_INPUT, TID_V4_SESSION_PANE } from "@zcode/shared/test-ids";
import { clearAppData, setInputValueByTestIdDom } from "#e2e/helpers/desktop-app";
import {
  clickV4Send,
  beginFirstV4UserQueryEdit,
  v4EditWorkspaceCheckbox,
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4CompactMarker,
  waitForV4Edit,
  waitForV4Pane,
  waitForV4TimelineContaining,
  waitForV4ComposerText,
} from "#e2e/helpers/v4-conversation";
import { waitForV4ComposerEditClosed } from "#e2e/helpers/v4-composer-edit";

describe("PV4-11 compact-covered editUserQuery", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("compact 后 edit → 原 session branch cut，无旧分支和 reminder", async () => {
    await prepareV4ConversationE2E();

    await sendV4Prompt("E2E_V4_EDIT_ORIGINAL 原始问题");
    await waitForV4TimelineContaining("V4_EDIT_ORIGINAL_REPLY", 60000);
    const original = await waitForV4Pane(
      (s) => s.sessionId !== "draft" && s.sessionId !== null,
      "首发后没有绑定 session",
    );
    const originalSessionId = original.sessionId;

    await setInputValueByTestIdDom(TID_V4_COMPOSER_INPUT, "/compact", {
      timeout: 15000,
      timeoutMsg: "composer 输入框没有出现",
    });
    await clickV4Send();
    await waitForV4CompactMarker({ origin: "manual", status: "success" }, 90000);

    // UI history 不被 compact scope 截断；latest real-user row 仍可编辑。
    await waitForV4Edit();

    const rowId = await beginFirstV4UserQueryEdit("E2E_V4_EDIT_NEWTEXT 编辑后的问题");
    const checkbox = v4EditWorkspaceCheckbox(rowId);
    await expect(checkbox).toBeDisabled();
    await expect(checkbox).toHaveAttribute("aria-checked", "false");
    await clickV4Send();

    // 编辑后：该轮被 newText 替换并重跑 → 新回复出现，原回复消失。
    await waitForV4TimelineContaining("V4_EDIT_NEW_REPLY", 60000);
    const finalSnapshot = await getV4PaneSnapshot();
    expect(finalSnapshot.sessionId).toBe(originalSessionId);
    expect(finalSnapshot.timelineText).toContain("V4_EDIT_NEW_REPLY");
    expect(finalSnapshot.timelineText).not.toContain("V4_EDIT_ORIGINAL_REPLY");
    expect(finalSnapshot.timelineText).not.toContain("E2E_V4_EDIT_ORIGINAL");
    expect(finalSnapshot.timelineText).not.toContain("Conversation rewind applied");
  });

  it("编辑最后一轮为 /compact：压缩保留前缀，编辑态退出，可继续发送", async () => {
    await prepareV4ConversationE2E();
    await sendV4Prompt("E2E_V4_EDIT_ORIGINAL keep prefix");
    await waitForV4TimelineContaining("V4_EDIT_ORIGINAL_REPLY", 60000);
    await waitForV4Pane((s) => !s.canStop, "first turn must finish", 60000);
    await sendV4Prompt("E2E_V4_EDIT_NEWTEXT will be removed");
    await waitForV4TimelineContaining("V4_EDIT_NEW_REPLY", 60000);
    await waitForV4Pane((s) => !s.canStop, "second turn must finish", 60000);
    const sessionId = (await getV4PaneSnapshot()).sessionId;
    await beginFirstV4UserQueryEdit("/compact");
    await clickV4Send();
    await waitForV4CompactMarker({ origin: "manual", status: "success" }, 90000);
    await waitForV4ComposerEditClosed("edit-to-compact did not settle", 30000);
    await waitForV4ComposerText("", "edit-to-compact left composer stuck");
    const compacted = await getV4PaneSnapshot();
    expect(compacted.sessionId).toBe(sessionId);
    expect(compacted.timelineText).toContain("V4_EDIT_ORIGINAL_REPLY");
    expect(compacted.timelineText).not.toContain("will be removed");
    expect(compacted.timelineText).not.toContain("V4_EDIT_NEW_REPLY");
    await sendV4Prompt("E2E_V4_EDIT_NEWTEXT next after compact");
    await waitForV4TimelineContaining("V4_EDIT_NEW_REPLY", 60000);
    expect((await getV4PaneSnapshot()).sessionId).toBe(sessionId);
  });

  it("编辑首轮为 /compress：无历史可压缩，skipped 仍结束提交", async () => {
    await prepareV4ConversationE2E();
    await sendV4Prompt("E2E_V4_EDIT_ORIGINAL empty-prefix case");
    await waitForV4TimelineContaining("V4_EDIT_ORIGINAL_REPLY", 60000);
    await waitForV4Pane((s) => !s.canStop, "first turn must finish", 60000);
    await beginFirstV4UserQueryEdit("/compress");
    await clickV4Send();
    await waitForV4CompactMarker({ origin: "manual", status: "noop" }, 90000);
    await waitForV4ComposerEditClosed("skipped compact did not settle", 30000);
    expect((await getV4PaneSnapshot()).timelineText).not.toContain("empty-prefix case");
    await sendV4Prompt("E2E_V4_EDIT_NEWTEXT next after skipped");
    await waitForV4TimelineContaining("V4_EDIT_NEW_REPLY", 60000);
  });

  it("编辑为 /side：父分支回退，副会话从保留前缀接收新输入", async () => {
    await prepareV4ConversationE2E();
    await sendV4Prompt("E2E_V4_EDIT_ORIGINAL side prefix");
    await waitForV4TimelineContaining("V4_EDIT_ORIGINAL_REPLY", 60000);
    await waitForV4Pane((s) => !s.canStop, "first turn must finish", 60000);
    await sendV4Prompt("E2E_V4_EDIT_NEWTEXT side removed turn");
    await waitForV4TimelineContaining("V4_EDIT_NEW_REPLY", 60000);
    await waitForV4Pane((s) => !s.canStop, "second turn must finish", 60000);
    const parent = (await getV4PaneSnapshot()).sessionId;
    await beginFirstV4UserQueryEdit("/side E2E_V4_EDIT_SIDE_QUESTION");
    await clickV4Send();
    await browser.waitUntil(
      async () =>
        browser.execute((prefix) => {
          const tab = document.querySelector<HTMLElement>(
            '[data-side-pane-tab-id^="selection-side-chat:"]',
          );
          const pane = tab?.dataset.sidePaneTabId
            ? document.querySelector<HTMLElement>(
                `[data-testid="${prefix}-${tab.dataset.sidePaneTabId}"]`,
              )
            : null;
          return !!pane?.dataset.sessionId && pane.innerText.includes("V4_EDIT_SIDE_REPLY");
        }, TID_V4_SESSION_PANE),
      { timeout: 60000, timeoutMsg: "replacement side did not receive input" },
    );
    const actual = await getV4PaneSnapshot();
    expect(actual.sessionId).toBe(parent);
    expect(actual.timelineText).toContain("side prefix");
    expect(actual.timelineText).not.toContain("side removed turn");
    expect(actual.timelineText).not.toContain("E2E_V4_EDIT_SIDE_QUESTION");
  });
});

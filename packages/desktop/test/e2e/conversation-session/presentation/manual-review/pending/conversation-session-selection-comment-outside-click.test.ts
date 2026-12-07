import { join } from "node:path";
import { TID_V4_SESSION_PANE, TID_V4_TIMELINE, testId } from "@zcode/shared/test-ids";
import { clearAppData, pinE2ELocale } from "#e2e/helpers/desktop-app";
import {
  clickSelectionAction,
  dragSelectMainTimelineText,
  typeSelectionComment,
} from "#e2e/helpers/conversation-selection-comment";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

const artifacts = () => process.env.ZCODE_E2E_ARTIFACT_DIR!;
const ANSWER_ONE = "E2E_SCM_ANSWER_ONE";
/** 第一轮回答里表格之前的正文，作为“浮层外的对话正文”点击目标。 */
const OUTSIDE_TEXT = "下面是结果";
const COMMENT = "E2E_SCM_OUTSIDE_KEEP";
const EDITOR = "[data-conversation-selection-comment-editor]";
const INPUT = "[data-conversation-selection-comment-input]";

/**
 * 用真实鼠标点一下主时间线里 text 所在的位置。点之前确认该点不在注释浮层内，
 * 否则点击会落进浮层，测不到“点浮层外”的行为。
 */
async function clickMainTimelineTextOutsideEditor(text: string): Promise<void> {
  const point = await browser.execute(
    (paneTestId, timelineTestId, target, editorSelector) => {
      const timeline = document
        .querySelector<HTMLElement>(`[data-testid="${paneTestId}"]`)
        ?.querySelector<HTMLElement>(`[data-testid="${timelineTestId}"]`);
      if (!timeline) return null;
      const walker = document.createTreeWalker(timeline, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const index = node.textContent?.indexOf(target) ?? -1;
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + target.length);
        const rect = range.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        const hit = document.elementFromPoint(x, y);
        return { x, y, insideEditor: hit?.closest(editorSelector) != null, hit: hit?.tagName };
      }
      return null;
    },
    testId(TID_V4_SESSION_PANE, "workspace-main"),
    TID_V4_TIMELINE,
    text,
    EDITOR,
  );
  if (!point) throw new Error(`主时间线里没有找到点击目标文字: ${text}`);
  if (point.insideEditor) {
    throw new Error(`点击目标被注释浮层遮住，无法验证点浮层外: ${JSON.stringify(point)}`);
  }
  await browser.performActions([
    {
      type: "pointer",
      id: "selection-comment-outside-click",
      parameters: { pointerType: "mouse" },
      actions: [
        { type: "pointerMove", x: point.x, y: point.y, duration: 0 },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ],
    },
  ]);
  await browser.releaseActions();
}

describe("选区注释点浮层外 manual review", () => {
  after(async () => {
    await clearAppData();
  });

  it("SCM15: 注释浮层已有输入时点对话正文保留浮层与输入，输入为空时点外部关闭，Esc 仍放弃输入", async function () {
    this.timeout(180000);
    await prepareV4ConversationE2E();
    await pinE2ELocale("zh-CN");

    await sendV4Prompt("E2E_SCM_SEED_ONE: answer with a markdown table");
    await waitForV4AssistantMessageContaining(ANSWER_ONE, 60000);
    await waitForV4ConversationState(
      (state) => state.state === "idle" && state.activeInputId === null,
      "第一轮回答没有完成",
      60000,
    );

    // 写了评论后点对话正文：浮层不关，输入保留。
    await dragSelectMainTimelineText(ANSWER_ONE);
    await clickSelectionAction("comment");
    await typeSelectionComment(COMMENT);
    await clickMainTimelineTextOutsideEditor(OUTSIDE_TEXT);
    // 关闭是同步触发的；稍等一帧以上再断言，避免在 React 提交之前读到旧 DOM。
    await browser.pause(500);
    const editor = await $(EDITOR);
    expect(await editor.isDisplayed()).toBe(true);
    expect(await $(INPUT).getValue()).toBe(COMMENT);
    await browser.saveScreenshot(join(artifacts(), "scm15-kept-after-outside-click.png"));

    // 清空输入后再点对话正文：浮层照旧关闭。
    await $(INPUT).click();
    await browser.keys("End");
    await browser.keys(Array.from({ length: COMMENT.length }, () => "Backspace"));
    await browser.waitUntil(async () => (await $(INPUT).getValue()) === "", {
      timeout: 5000,
      timeoutMsg: "注释输入没有被清空",
    });
    await clickMainTimelineTextOutsideEditor(OUTSIDE_TEXT);
    await $(EDITOR).waitForDisplayed({ reverse: true, timeout: 5000 });

    // 重新输入后按 Esc：浮层关闭，不受“有输入不关闭”影响。
    await dragSelectMainTimelineText(ANSWER_ONE);
    await clickSelectionAction("comment");
    await typeSelectionComment(COMMENT);
    await browser.keys("Escape");
    await $(EDITOR).waitForDisplayed({ reverse: true, timeout: 5000 });
    // Esc 放弃输入：再次打开是空白输入框。
    await dragSelectMainTimelineText(ANSWER_ONE);
    await clickSelectionAction("comment");
    await $(INPUT).waitForDisplayed({ timeout: 5000 });
    expect(await $(INPUT).getValue()).toBe("");
    await browser.keys("Escape");
    await $(EDITOR).waitForDisplayed({ reverse: true, timeout: 5000 });
  });
});

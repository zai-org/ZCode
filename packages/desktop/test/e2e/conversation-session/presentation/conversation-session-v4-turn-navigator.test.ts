import { mkdir, rm, writeFile } from "node:fs/promises";
import {
  clearAppData,
  restoreElectronRendererContentSize,
  setCurrentElectronRendererContentSize,
} from "#e2e/helpers/desktop-app";
import { startConversationModelProviderReplayServer } from "#e2e/helpers/model-provider-replay";
import { resolveE2ERuntimePath } from "#e2e/helpers/e2e-runtime-paths";
import {
  clickV4TurnNavigatorItemByIndex,
  focusV4TurnNavigatorItemByIndex,
  getV4TimelineScrollState,
  getV4TurnNavigatorState,
  hoverV4TurnNavigatorItemByIndex,
  prepareV4ConversationE2E,
  sendV4Prompt,
  selectV4TaskById,
  scrollV4TimelineToTop,
  waitForV4Pane,
  waitForV4TimelineContaining,
  waitForV4TurnNavigator,
  waitForV4TurnNavigatorTooltip,
} from "#e2e/helpers/v4-conversation";

import {
  NAV_HISTORY_SESSION,
  NAV_HISTORY_COUNT,
  navHistoryPrompt,
} from "#e2e/helpers/turn-navigator-history-fixture";

const CASE_NAME = "conversation-session-v4-turn-navigator";
const CASE_RUNTIME_ROOT = resolveE2ERuntimePath(CASE_NAME);
const TOOL_SECRET_FILE_PATH = resolveE2ERuntimePath(CASE_NAME, "tool-secret.txt");
const TOOL_SECRET_CONTENT = "TN_TOOL_SECRET_CONTENT";

let modelProviderReplayServer: Awaited<
  ReturnType<typeof startConversationModelProviderReplayServer>
> | null = null;

async function getVisiblePromptTexts() {
  return browser.execute(() => {
    const timeline = document.querySelector<HTMLElement>('[data-v4-timeline-scroll="true"]')!;
    const viewport = timeline.getBoundingClientRect();
    return Array.from(timeline.querySelectorAll("[data-v4-user-input-bubble]"))
      .filter((bubble) => {
        const bounds = bubble.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      })
      .map((bubble) => bubble.textContent.trim());
  });
}

describe("v4 Conversation Turn Navigator", () => {
  before(async function () {
    this.timeout(240000);
    await mkdir(CASE_RUNTIME_ROOT, { recursive: true });
    await writeFile(TOOL_SECRET_FILE_PATH, `${TOOL_SECRET_CONTENT}\n`, "utf-8");
    modelProviderReplayServer = await startConversationModelProviderReplayServer(CASE_NAME);
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
    await rm(CASE_RUNTIME_ROOT, { force: true, recursive: true });
    await modelProviderReplayServer?.stop();
    modelProviderReplayServer = null;
  });

  it("TN01-TN03: shows a wide-screen query map, previews user queries, and jumps by bar", async function () {
    this.timeout(260000);
    await prepareV4ConversationE2E();
    const originalContentSize = await setCurrentElectronRendererContentSize(1280);

    try {
      await sendV4Prompt(
        "E2E_V4_TURN_NAV_1 TN_TOOL_BACKED_PROMPT: read the fixture, then summarize.",
      );
      await waitForV4TimelineContaining("TN_ASSISTANT_1_EXCERPT", 60000);
      await waitForV4Pane((snapshot) => !snapshot.canStop, "turn1 没有回到空闲态", 45000);
      await waitForV4TurnNavigator(
        (state) => !state.exists || !state.visible || state.itemCount < 2,
        "只有 1 个可导航 turn 时 navigator 不应显示",
      );

      await sendV4Prompt("E2E_V4_TURN_NAV_2: make the navigator visible.");
      await waitForV4TimelineContaining("TN_ASSISTANT_2_EXCERPT", 60000);
      await waitForV4Pane((snapshot) => !snapshot.canStop, "turn2 没有回到空闲态", 45000);
      await waitForV4TurnNavigator(
        (state) => state.visible && state.itemCount === 2,
        "2 个可导航 turn 且宽屏时 navigator 没有显示",
      );

      await sendV4Prompt("E2E_V4_TURN_NAV_3: add a scroll target.");
      await waitForV4TimelineContaining("TN_ASSISTANT_3_EXCERPT", 60000);
      await waitForV4Pane((snapshot) => !snapshot.canStop, "turn3 没有回到空闲态", 45000);
      await sendV4Prompt("E2E_V4_TURN_NAV_4: finish at the bottom.");
      await waitForV4TimelineContaining("TN_ASSISTANT_4_EXCERPT", 60000);
      await waitForV4Pane((snapshot) => !snapshot.canStop, "turn4 没有回到空闲态", 45000);
      const navigator = await waitForV4TurnNavigator(
        (state) => state.visible && state.itemCount >= 4,
        "4 个可导航 turn 后 navigator item 数量不足",
      );
      expect(navigator.items).toHaveLength(4);
      // 导航恢复左侧间距，同时保留 24px 命中区；不能只检查宽度而漏掉贴边回归。
      const rail = await browser.execute(() => {
        const pane = document.querySelector<HTMLElement>(
          '[data-testid="v4-session-pane-workspace-main"]',
        )!;
        const nav = pane.querySelector<HTMLElement>('[data-testid="v4-turn-navigator"]')!;
        const bounds = nav.getBoundingClientRect();
        return {
          width: bounds.width,
          inset: bounds.left - pane.getBoundingClientRect().left,
        };
      });
      expect(rail.width).toBe(24);
      expect(Math.abs(rail.inset - 12)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(navigator.centerOffsetPx)).toBeLessThanOrEqual(24);
      const itemTopGaps = navigator.items
        .slice(1)
        .map((item, index) => item.top - navigator.items[index]!.top);
      expect(Math.min(...itemTopGaps)).toBeGreaterThanOrEqual(10);
      expect(Math.max(...itemTopGaps)).toBeLessThanOrEqual(12);
      for (let index = 1; index < navigator.items.length; index += 1) {
        const previous = navigator.items[index - 1]!;
        const current = navigator.items[index]!;
        expect(Math.abs(current.top - (previous.top + previous.height))).toBeLessThanOrEqual(1);
      }
      expect(
        navigator.items.every((item) => item.visualTone === "idle" && item.visualScale === 1),
      ).toBe(true);

      await focusV4TurnNavigatorItemByIndex(0);
      await hoverV4TurnNavigatorItemByIndex(0);
      await waitForV4TurnNavigator(
        (state) =>
          state.items[0]?.visualTone === "peak" &&
          state.items[0]?.visualColorTone === "focus" &&
          state.items[1]?.visualTone === "near" &&
          state.items[1]?.visualColorTone === "muted" &&
          state.items[2]?.visualTone === "mid" &&
          state.items[2]?.visualColorTone === "muted" &&
          Number(state.items[0]?.visualScale ?? 0) > Number(state.items[1]?.visualScale ?? 0) &&
          Number(state.items[1]?.visualScale ?? 0) > Number(state.items[2]?.visualScale ?? 0),
        "hover/focus 后 navigator 没有形成中心到邻近条递减的山峰效果",
        15000,
      );
      await browser.waitUntil(
        async () =>
          browser.execute(() => {
            const buttons = [
              ...document.querySelectorAll<HTMLElement>(
                '[data-testid="v4-turn-navigator"] button[data-item-index]',
              ),
            ];
            return (
              buttons.length >= 4 &&
              buttons.every((button) => {
                const bar = button.querySelector<HTMLElement>("span span")!.getBoundingClientRect();
                const hit = button.getBoundingClientRect();
                return Math.abs(bar.left - hit.left) <= 0.5 && bar.right <= hit.right + 0.5;
              })
            );
          }),
        { timeout: 5000, timeoutMsg: "导航横线应左对齐且不越出命中区" },
      );
      const tooltip = await waitForV4TurnNavigatorTooltip(
        (text) =>
          text.includes("E2E_V4_TURN_NAV_1") &&
          text.includes("TN_ASSISTANT_1_EXCERPT") &&
          !text.includes(TOOL_SECRET_CONTENT),
        "query navigator tooltip 没有展示 user+assistant 摘要，或泄露了工具正文",
      );
      expect(tooltip).not.toContain(TOOL_SECRET_CONTENT);

      const beforeClick = await getV4TurnNavigatorState();
      const targetUnitIndex = beforeClick.items[1]?.unitIndex;
      expect(typeof targetUnitIndex).toBe("number");
      await clickV4TurnNavigatorItemByIndex(1);
      await waitForV4TimelineContaining("TN_ASSISTANT_2_EXCERPT", 15000);
      await waitForV4TurnNavigator(
        (state) => state.items[1]?.active === true,
        "点击第二个 navigator bar 后 active highlight 没有更新",
        15000,
      );
      const scrolled = await getV4TimelineScrollState();
      expect(scrolled.following).toBe("false");

      // 根据实测 pane 与窗口的宽度差调整，避免把窗口宽度误当作导航断点。
      const chromeWidth = (await browser.execute(() => innerWidth)) - navigator.paneWidthPx;
      await setCurrentElectronRendererContentSize(Math.round(chromeWidth + 799));
      await waitForV4TurnNavigator(
        (state) => state.paneWidthPx < 800 && (!state.exists || !state.visible),
        "pane 低于 800px 后导航应隐藏",
      );
      await setCurrentElectronRendererContentSize(Math.round(chromeWidth + 801));
      await waitForV4TurnNavigator(
        (state) =>
          state.visible &&
          state.itemCount === 4 &&
          state.paneWidthPx >= 800 &&
          state.paneWidthPx < 864,
        "pane 达到 800px 后导航应恢复",
      );
      // 窄窗恢复后仍以明确的会话 pane 为坐标基准，不依赖 nav 的 DOM 父子层级。
      expect(
        await browser.execute(() => {
          const pane = document.querySelector<HTMLElement>(
            '[data-testid="v4-session-pane-workspace-main"]',
          )!;
          const nav = pane.querySelector<HTMLElement>('[data-testid="v4-turn-navigator"]')!;
          return Math.abs(
            nav.getBoundingClientRect().left - pane.getBoundingClientRect().left - 12,
          );
        }),
      ).toBeLessThanOrEqual(0.5);
    } finally {
      await restoreElectronRendererContentSize(originalContentSize);
    }
  });

  it("TN03: jumps to the last turn in a persisted long history in both themes", async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    const originalContentSize = await setCurrentElectronRendererContentSize(1280, 640);
    try {
      // 离线预置完整历史，避免将每轮发送与等待空闲的时间累加到布局验收中。
      await selectV4TaskById(NAV_HISTORY_SESSION);
      const total = NAV_HISTORY_COUNT;
      await expect($('[data-testid="v4-turn-navigator"]')).toHaveAttribute(
        "data-item-count",
        String(total),
      );
      const lastPrompt = navHistoryPrompt(total);
      for (const theme of ["zai-light", "zai-dark"]) {
        await browser.execute((value) => {
          const actions = (window as Window & { __testActions?: { setTheme(theme: string): void } })
            .__testActions;
          if (!actions) throw new Error("theme actions missing");
          actions.setTheme(value);
        }, theme);
        await scrollV4TimelineToTop();
        // 测试池中首轮可见时滚动偏移仍可能为 40px，按消息与视口的交集确认起点。
        await browser.waitUntil(
          async () => {
            const visible = await getVisiblePromptTexts();
            return (
              visible.some((text) => text.includes(navHistoryPrompt(1))) &&
              !visible.some((text) => text.includes(lastPrompt))
            );
          },
          { timeoutMsg: "跳转前应看到首轮，且末轮应在视口外" },
        );
        const hit = await browser.execute(() => {
          const rail = document.querySelector<HTMLElement>(
            '[data-testid="v4-turn-navigator"] > div',
          )!;
          rail.scrollTop = rail.scrollHeight;
          return rail.scrollHeight > rail.clientHeight;
        });
        expect(hit).toBe(true);
        const button = await $(
          `[data-testid="v4-turn-navigator"] button[data-item-index="${total - 1}"]`,
        );
        await button.waitForDisplayed();
        const isTarget = await browser.execute((index) => {
          const button = document.querySelector(
            `[data-testid="v4-turn-navigator"] button[data-item-index="${index}"]`,
          )!;
          const r = button.getBoundingClientRect();
          return button.contains(
            document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2),
          );
        }, total - 1);
        expect(isTarget).toBe(true);
        await button.click();
        await browser.waitUntil(
          async () => (await getVisiblePromptTexts()).some((text) => text.includes(lastPrompt)),
          { timeoutMsg: "点击导航末项后没有跳回末轮" },
        );
      }
    } finally {
      await restoreElectronRendererContentSize(originalContentSize);
    }
  });
});

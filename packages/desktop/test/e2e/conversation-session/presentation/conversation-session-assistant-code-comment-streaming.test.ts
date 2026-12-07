import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { TID_CHAT_ERROR_BANNER } from "@zcode/shared/test-ids";
import { releaseControlledReplay, waitForControlledReplay } from "#e2e/helpers/controlled-replay";
import { getUpstreamRequestEvidence } from "#e2e/helpers/conversation-session-network";
import { clearAppData, DEFAULT_WORKSPACE } from "#e2e/helpers/desktop-app";
import {
  clickV4Stop,
  prepareV4ConversationE2E,
  sendV4Prompt,
  startNewV4Draft,
  waitForV4AssistantMessageContaining,
  waitForV4Pane,
} from "#e2e/helpers/v4-conversation";

const MARKER = "E2E_ACC04_CODE_COMMENT_STREAM";
const COMPLETE_FIXTURE = "acc04-code-comment-stream-complete";
const INTERRUPT_FIXTURE = "acc04-code-comment-stream-interrupt";
const BROKEN_QUOTE_FIXTURE = "acc04-code-comment-stream-broken-quote";
const FAILED_FIXTURE = "acc04-code-comment-stream-failed";
// 与 fixture 中流内 error 事件的 message 保持一致。
const FAILED_ERROR_MESSAGE = "ACC04 synthetic non-retryable failure";
const CASE_RELATIVE_ROOT = "code-comment-e2e";
const TARGET_RELATIVE_PATH = `${CASE_RELATIVE_ROOT}/src/stream.ts`;
const TARGET_PATH = join(DEFAULT_WORKSPACE, TARGET_RELATIVE_PATH);
// 协议原文的最短可辨识片段：半截 directive、三冒号名称前缀和完整 directive 都包含它。
// 单冒号名称前缀 `:c`…`:code` 按设计短暂可见（阈值见 assistant-code-comment-cards.md），本探针不覆盖该窗口。
const RAW_SYNTAX_FRAGMENT = "code-com";
const FLASH_PROBE_KEY = "__acc04RawSyntaxFlashProbe";

interface StreamSnapshot {
  cardRows: string[];
  cardsVisible: boolean;
  flashed: string[];
}

/**
 * 只轮询会漏掉两次采样之间的瞬时闪现，因此在发送前挂 MutationObserver，
 * 记录任何 assistant 正文中出现过的协议原文片段（卡片区域除外）。
 */
async function installRawSyntaxFlashProbe() {
  await browser.execute(
    (fragment, key) => {
      const target = window as unknown as Record<string, unknown>;
      (target[key] as MutationObserver | undefined)?.disconnect();
      const seen: string[] = [];
      target[`${key}Seen`] = seen;
      const scan = () => {
        for (const row of document.querySelectorAll<HTMLElement>(
          ".group\\/assistant-row[data-row-id]",
        )) {
          const bodyOnly = row.cloneNode(true) as HTMLElement;
          bodyOnly.querySelector('[data-testid="assistant-code-comment-cards"]')?.remove();
          const text = bodyOnly.textContent ?? "";
          const index = text.indexOf(fragment);
          if (index >= 0) seen.push(text.slice(Math.max(0, index - 20), index + 40));
        }
      };
      const observer = new MutationObserver(scan);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      target[key] = observer;
    },
    RAW_SYNTAX_FRAGMENT,
    FLASH_PROBE_KEY,
  );
}

function readStreamSnapshot(rowMarker: string): Promise<StreamSnapshot> {
  return browser.execute(
    (marker, key) => {
      const row = Array.from(
        document.querySelectorAll<HTMLElement>(".group\\/assistant-row[data-row-id]"),
      ).find((node) => node.innerText.includes(marker));
      const cards = row?.querySelector('[data-testid="assistant-code-comment-cards"]');
      return {
        cardsVisible: cards != null,
        cardRows: Array.from(
          row?.querySelectorAll<HTMLElement>("[data-code-comment-path]") ?? [],
        ).map((node) =>
          Array.from(node.querySelectorAll("span"))
            .map((span) => span.textContent?.trim() ?? "")
            .join(" "),
        ),
        flashed: [
          ...(((window as unknown as Record<string, unknown>)[`${key}Seen`] as string[]) ?? []),
        ],
      };
    },
    rowMarker,
    FLASH_PROBE_KEY,
  );
}

async function expandCodeCommentCards(rowMarker: string, expectedRows: number) {
  const header = await browser.$(
    '[data-testid="assistant-code-comment-header"] button[aria-expanded="false"]',
  );
  await header.waitForClickable({ timeout: 30_000 });
  await header.click();
  await browser.waitUntil(
    async () => (await readStreamSnapshot(rowMarker)).cardRows.length === expectedRows,
    { timeout: 15_000, timeoutMsg: `展开后未出现 ${expectedRows} 条审查卡片` },
  );
}

describe("Assistant code-comment 流式投影与终态出卡", () => {
  before(async () => {
    await mkdir(dirname(TARGET_PATH), { recursive: true });
    await writeFile(TARGET_PATH, "export const first = 1;\nexport const second = 2;\n", "utf8");
  });

  after(async () => {
    await rm(join(DEFAULT_WORKSPACE, CASE_RELATIVE_ROOT), { recursive: true, force: true });
    await clearAppData();
  });

  it("ACC04-complete: 单冒号半截与三冒号前缀在流式中不闪现，complete 后才出卡", async () => {
    await prepareV4ConversationE2E();
    await installRawSyntaxFlashProbe();
    await sendV4Prompt(`${MARKER}_COMPLETE: Stream tolerant code comments.`);

    // 关卡 1：前文与单冒号半截 directive 同属一个 delta，前文可见即半截已进入投影。
    await waitForControlledReplay(COMPLETE_FIXTURE);
    await waitForV4AssistantMessageContaining("ACC04 前文", 30_000);
    let snapshot = await readStreamSnapshot("ACC04 前文");
    expect(snapshot.flashed).toEqual([]);
    expect(snapshot.cardsVisible).toBe(false);

    // 关卡 2：单冒号已闭合但仍在 streaming，正文隐藏它且不提前出卡；尾部是三冒号名称前缀。
    await releaseControlledReplay(COMPLETE_FIXTURE);
    await waitForControlledReplay(COMPLETE_FIXTURE);
    await waitForV4AssistantMessageContaining("ACC04 中段", 30_000);
    snapshot = await readStreamSnapshot("ACC04 中段");
    expect(snapshot.flashed).toEqual([]);
    expect(snapshot.cardsVisible).toBe(false);

    await releaseControlledReplay(COMPLETE_FIXTURE);
    await waitForV4Pane(
      (pane) => !pane.canStop && pane.timelineText.includes(`${MARKER}_COMPLETE_DONE`),
      "ACC04 complete 流未结束",
      60_000,
    );
    await expandCodeCommentCards("ACC04 中段", 2);
    snapshot = await readStreamSnapshot("ACC04 中段");
    expect(snapshot.cardRows).toEqual([
      `P1 流式单冒号 ${TARGET_RELATIVE_PATH}:1`,
      `P2 流式三冒号 ${TARGET_RELATIVE_PATH}:2`,
    ]);
    expect(snapshot.flashed).toEqual([]);
  }).timeout(180_000);

  it("ACC04-interrupted: 弯引号 directive 闭合后 Stop，interrupted 终态出卡且正文无原文", async () => {
    await startNewV4Draft();
    await installRawSyntaxFlashProbe();
    await sendV4Prompt(`${MARKER}_INTERRUPT: Stream then stop.`);

    await waitForControlledReplay(INTERRUPT_FIXTURE);
    await waitForV4AssistantMessageContaining("ACC04 中断标记", 30_000);
    let snapshot = await readStreamSnapshot("ACC04 中断标记");
    expect(snapshot.cardsVisible).toBe(false);

    // Stop 会关闭被扣住的上游连接；不释放关卡，后续正文不应出现。
    await clickV4Stop();
    await waitForV4Pane((pane) => !pane.canStop, "ACC04 Stop 后仍在运行", 30_000);
    await expandCodeCommentCards("ACC04 中断标记", 1);
    snapshot = await readStreamSnapshot("ACC04 中断标记");
    expect(snapshot.cardRows).toEqual([`P1 中断弯引号 ${TARGET_RELATIVE_PATH}:1`]);
    expect(snapshot.flashed).toEqual([]);
  }).timeout(180_000);

  it("ACC04-broken-quote: 错位弯引号跨行即判未闭合，流式中不隐藏其后正文，终态保留原文不出卡", async () => {
    await startNewV4Draft();
    await sendV4Prompt(`${MARKER}_BROKEN: Stream a broken smart quote.`);

    // 关卡：错位弯引号 directive 与其后正文已到达，turn 仍在 streaming。
    // 修复前引号态吞掉换行，后文被当作参数前缀从正文隐藏，这里会等不到。
    await waitForControlledReplay(BROKEN_QUOTE_FIXTURE);
    await waitForV4AssistantMessageContaining("ACC04 断引号后文", 30_000);
    await waitForV4Pane((pane) => pane.canStop, "ACC04 broken-quote 应仍在 streaming", 10_000);

    await releaseControlledReplay(BROKEN_QUOTE_FIXTURE);
    await waitForV4Pane(
      (pane) => !pane.canStop && pane.timelineText.includes(`${MARKER}_BROKEN_DONE`),
      "ACC04 broken-quote 流未结束",
      60_000,
    );
    const snapshot = await readStreamSnapshot("ACC04 断引号后文");
    expect(snapshot.cardsVisible).toBe(false);
    await waitForV4AssistantMessageContaining("断引号评论", 10_000);
  }).timeout(180_000);

  it("ACC04-failed: 合法 directive 已输出后上游返回不可重试错误，turn failed 时照常出卡且正文无原文", async () => {
    await startNewV4Draft();
    await installRawSyntaxFlashProbe();
    await sendV4Prompt(`${MARKER}_FAILED: Stream then fail.`);

    // 关卡：合法 directive 与正文已到达、error 尚未发出。正文必须先提交，否则失败后无行可验。
    await waitForControlledReplay(FAILED_FIXTURE);
    await waitForV4AssistantMessageContaining("ACC04 失败标记", 60_000);
    let snapshot = await readStreamSnapshot("ACC04 失败标记");
    expect(snapshot.cardsVisible).toBe(false);

    await releaseControlledReplay(FAILED_FIXTURE);
    await waitForV4Pane((pane) => !pane.canStop, "ACC04 failed 错误后仍在运行", 60_000);
    // !canStop 在 complete / interrupted 时同样成立，请求证据也只说明上游返回了 error。
    // turn failed 的直接可观测点是错误横幅：它带出 fixture 的错误消息，钉住本用例覆盖的终态分支。
    await browser.waitUntil(
      () =>
        browser.execute(
          (bannerTestId, expected) =>
            Array.from(
              document.querySelectorAll<HTMLElement>(`[data-testid="${bannerTestId}"]`),
            ).some((node) => (node.innerText ?? "").includes(expected)),
          TID_CHAT_ERROR_BANNER,
          FAILED_ERROR_MESSAGE,
        ),
      { timeout: 30_000, timeoutMsg: "ACC04 failed 后没有显示带错误消息的错误横幅" },
    );
    // 断连类故障会触发自动重连并新开 assistant 行，不能作为终态触发：核对只发出一次请求且命中错误 fixture。
    const attempts = await getUpstreamRequestEvidence({
      lastUserMessageIncludes: [`${MARKER}_FAILED`],
      excludes: ["Generate a concise title"],
    });
    expect(attempts.map(({ fixtureId }) => fixtureId)).toEqual([FAILED_FIXTURE]);

    // turn failed 时 Agent 把 text row 收口为 interrupted：已输出的合法评论照常出卡，
    // 评论不丢失，协议原文也不回到正文（契约见 assistant-code-comment-cards.md）。
    await expandCodeCommentCards("ACC04 失败标记", 1);
    snapshot = await readStreamSnapshot("ACC04 失败标记");
    expect(snapshot.cardRows).toEqual([`P1 失败弯引号 ${TARGET_RELATIVE_PATH}:1`]);
    expect(snapshot.flashed).toEqual([]);
  }).timeout(180_000);
});

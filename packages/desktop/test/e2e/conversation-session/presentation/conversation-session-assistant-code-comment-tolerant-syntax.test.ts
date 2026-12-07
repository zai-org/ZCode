import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { TID_PREVIEW_PANE } from "@zcode/shared/test-ids";
import { clearAppData, DEFAULT_WORKSPACE } from "#e2e/helpers/desktop-app";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
} from "#e2e/helpers/v4-conversation";

const MARKER = "E2E_ACC08_CODE_COMMENT_TOLERANT";
const DONE_MARKER = `${MARKER}_DONE`;
const CASE_RELATIVE_ROOT = "code-comment-e2e";
const TARGET_RELATIVE_PATH = `${CASE_RELATIVE_ROOT}/src/tolerant.ts`;
const TARGET_PATH = join(DEFAULT_WORKSPACE, TARGET_RELATIVE_PATH);
const SINGLE_COLON_BODY = "ACC08_SINGLE_BODY";
const TARGET_SOURCE = [
  "export function first() {",
  "  return 1;",
  "}",
  "",
  "export const second = 2;",
  "",
].join("\n");

interface RenderedCodeComments {
  bodyText: string;
  rows: string[];
}

function readRenderedCodeComments(): Promise<RenderedCodeComments> {
  return browser.execute((doneMarker) => {
    const row = Array.from(
      document.querySelectorAll<HTMLElement>(".group\\/assistant-row[data-row-id]"),
    ).find((node) => node.innerText.includes(doneMarker));
    if (!row) return { bodyText: "", rows: [] };
    // 卡片标题与正文同在 assistant row 内；正文断言只看去掉卡片后的可见 Markdown。
    const bodyOnly = row.cloneNode(true) as HTMLElement;
    bodyOnly.querySelector('[data-testid="assistant-code-comment-cards"]')?.remove();
    return {
      bodyText: (bodyOnly.textContent ?? "").replace(/\u00a0/g, " "),
      rows: Array.from(row.querySelectorAll<HTMLElement>("[data-code-comment-path]")).map((node) =>
        Array.from(node.querySelectorAll("span"))
          .map((span) => span.textContent?.trim() ?? "")
          .join(" "),
      ),
    };
  }, DONE_MARKER);
}

describe("Assistant code-comment 兼容语法", () => {
  after(async () => {
    await rm(join(DEFAULT_WORKSPACE, CASE_RELATIVE_ROOT), { recursive: true, force: true });
    await clearAppData();
  });

  it("ACC08: 单冒号、三冒号与弯引号 directive 生成卡片，四冒号与错位弯引号保留原文", async () => {
    await prepareV4ConversationE2E();
    // 卡片只在点击后读取 workspace 文件；目标文件无需 Git 变更。
    await mkdir(dirname(TARGET_PATH), { recursive: true });
    await writeFile(TARGET_PATH, TARGET_SOURCE, "utf8");

    await sendV4Prompt(`${MARKER}: Review the tolerant code comment directives.`);
    await waitForV4AssistantMessageContaining(DONE_MARKER, 60_000);

    const header = await browser.$(
      '[data-testid="assistant-code-comment-header"] button[aria-expanded]',
    );
    await header.waitForClickable({ timeout: 30_000 });
    expect(await header.getAttribute("aria-expanded")).toBe("false");
    await header.click();
    await browser.waitUntil(async () => (await readRenderedCodeComments()).rows.length === 4, {
      timeout: 15_000,
      timeoutMsg: "展开后未出现 4 条审查卡片",
    });

    const rendered = await readRenderedCodeComments();
    // 错位弯引号那条不能与下一条合并成一张卡片（title 里不得出现协议原文），下一条单独出卡。
    expect(rendered.rows).toEqual([
      `P1 单冒号评论 ${TARGET_RELATIVE_PATH}:2–3`,
      `P2 三冒号评论 ${TARGET_RELATIVE_PATH}:5`,
      `P3 弯引号评论 ${TARGET_RELATIVE_PATH}`,
      `P2 错位后一条 ${TARGET_RELATIVE_PATH}:1`,
    ]);
    // 三种兼容写法的原文都不进正文；四冒号、错位弯引号、撇号提前闭合都按语法错误原样保留，避免误吞正文。
    expect(rendered.bodyText).toContain("审查前文");
    expect(rendered.bodyText).toContain("审查后文");
    expect(rendered.bodyText).not.toContain("单冒号评论");
    expect(rendered.bodyText).not.toContain("三冒号评论");
    expect(rendered.bodyText).not.toContain("弯引号评论");
    expect(rendered.bodyText).not.toContain("错位后一条");
    expect(rendered.bodyText).toContain('::::code-comment{title="四冒号保留"');
    expect(rendered.bodyText).toContain("错位引号评论");
    expect(rendered.bodyText).toContain("ACC08_APOSTROPHE_BODY");

    let singleColonRow: WebdriverIO.Element | undefined;
    for (const row of await browser.$$(`[data-code-comment-path="${TARGET_RELATIVE_PATH}"]`)) {
      if ((await row.getText()).includes("单冒号评论")) {
        singleColonRow = row;
        break;
      }
    }
    if (!singleColonRow) throw new Error("未找到单冒号审查卡片");
    await singleColonRow.click();
    const previewPane = await browser.$(`[data-testid="${TID_PREVIEW_PANE}"]`);
    await previewPane.waitForDisplayed({ timeout: 30_000 });
    await browser.waitUntil(
      async () =>
        browser.execute(
          (body) =>
            Array.from(document.querySelectorAll<HTMLElement>("[data-code-comment-id]")).some(
              (node) => node.textContent?.includes(body),
            ),
          SINGLE_COLON_BODY,
        ),
      { timeout: 30_000, timeoutMsg: "点击单冒号卡片后 code-review 未展示其只读评论 body" },
    );
  }).timeout(180_000);
});

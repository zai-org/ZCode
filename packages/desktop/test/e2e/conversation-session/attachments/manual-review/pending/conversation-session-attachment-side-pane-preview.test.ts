// ASP01：除图片外，附件点开都在右侧面板新开 tab，tab 直接复用文件预览组件 PreviewPane
// （docs/ui/chat-file-attachments.md「附件预览落点」）。
// 证据层 L3：
// 1) 输入框与已发送消息里的 md/json/html/pdf/mp4/docx/xlsx/pptx 都在右侧面板各开一个 tab；
// 2) tab 图标按扩展名取（与预览顶部文件图标相同，不是回形针）；顶部有本机路径时显示路径，
//    粘贴的附件只显示文件名；
// 3) 工具栏是文件预览原有的视图菜单：md 默认「源码」（原文、可换行），可切到「预览」渲染标题；
// 4) 同一附件再点只激活已有 tab；图片仍走单图大图预览；
// 5) 用文件选择器从磁盘加入的 md/html 在输入框与已发送消息里显示真实内容（不空白）；
//    读不到的本机文件显示「附件已无法预览」。
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  TID_ATTACHMENT_PREVIEW_PANE,
  TID_V4_ATTACHMENT,
  TID_V4_ROW_ATTACHMENTS,
} from "@zcode/shared/test-ids";
import { DEFAULT_WORKSPACE, clearAppData } from "#e2e/helpers/desktop-app";
import {
  clickV4Send,
  pasteV4ComposerFileAttachment,
  pasteV4ComposerImageAttachment,
  pickV4ComposerFiles,
  prepareV4ConversationE2E,
  setV4ComposerText,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const FIRST_SEND_MARKER = "E2E_ATTACHMENT_SIDE_PANE_SEND";
const FIRST_REPLY_MARKER = "E2E_ATTACHMENT_SIDE_PANE_OK";
const SECOND_SEND_MARKER = "E2E_ATTACHMENT_SIDE_PANE_DISK_SEND";
const SECOND_REPLY_MARKER = "E2E_ATTACHMENT_SIDE_PANE_DISK_OK";
const MD_FILENAME = "e2e-side-pane-note.md";
const MD_CONTENT = "# E2E_SIDE_PANE_MD_HEADING\n\n- item **E2E_SIDE_PANE_MD_BOLD**\n";
const JSON_FILENAME = "e2e-side-pane-data.json";
const JSON_CONTENT = '{"marker":"E2E_SIDE_PANE_JSON_MARKER"}\n';
const HTML_FILENAME = "e2e-side-pane-page.html";
const HTML_CONTENT = "<!doctype html>\n<h1>E2E_SIDE_PANE_HTML_MARKER</h1>\n";
const PDF_FILENAME = "e2e-side-pane-doc.pdf";
// 最小合法 PDF（单页空白），pdf.js 可以解析并渲染出一页画布。
const MINIMAL_PDF = `%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`;
const VIDEO_FILENAME = "e2e-side-pane-clip.mp4";
const IMAGE_FILENAME = "e2e-side-pane-image.png";
const DOCX_FILENAME = "e2e-side-pane-report.docx";
const XLSX_FILENAME = "e2e-side-pane-sheet.xlsx";
const PPTX_FILENAME = "e2e-side-pane-deck.pptx";
const DISK_MD_FILENAME = "e2e-side-pane-disk-note.md";
const DISK_MD_CONTENT = "# E2E_SIDE_PANE_DISK_MD_MARKER\n";
const DISK_HTML_FILENAME = "e2e-side-pane-disk-page.html";
const DISK_HTML_CONTENT = "<p>E2E_SIDE_PANE_DISK_HTML_MARKER</p>\n";
const MISSING_MD_FILENAME = "e2e-side-pane-missing.md";
const CASE_DIR_NAME = "conversation-session-attachment-side-pane";
const CASE_ROOT = join(DEFAULT_WORKSPACE, ".zcode-e2e", CASE_DIR_NAME);
const VIDEO_SOURCE_PATH = fileURLToPath(
  new URL("../../../../fixtures/media/sample-video.mp4", import.meta.url),
);
const OFFICE_FIXTURE_DIR = fileURLToPath(
  new URL(
    "../../../../fixtures/fs/conversation-session/conversation-session-attachment-side-pane-preview/",
    import.meta.url,
  ),
);

type Renderer = "text" | "pdf" | "video" | "docx" | "excel" | "pptx";

type PreviewPaneState = {
  filename: string;
  kind: string | null;
  header: string;
  headerIconSrc: string;
  headerButtons: number;
  tabIconSrc: string;
  tabHasLucideIcon: boolean;
  hasHeading: boolean;
  text: string;
  ready: boolean;
};

describe("ASP01 附件预览在右侧面板复用文件预览打开", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
    await rm(CASE_ROOT, { recursive: true, force: true });
  });

  it("输入框与已发送消息的各类附件开 tab、去重；图标、路径、工具栏与文件预览一致；磁盘文件显示真实内容", async function () {
    this.timeout(600_000);
    await prepareV4ConversationE2E();
    await mkdir(CASE_ROOT, { recursive: true });
    const docxPath = join(CASE_ROOT, DOCX_FILENAME);
    const xlsxPath = join(CASE_ROOT, XLSX_FILENAME);
    const pptxPath = join(CASE_ROOT, PPTX_FILENAME);
    const diskMdPath = join(CASE_ROOT, DISK_MD_FILENAME);
    const diskHtmlPath = join(CASE_ROOT, DISK_HTML_FILENAME);
    await copyFile(join(OFFICE_FIXTURE_DIR, "sample.docx"), docxPath);
    await copyFile(join(OFFICE_FIXTURE_DIR, "sample.xlsx"), xlsxPath);
    await copyFile(join(OFFICE_FIXTURE_DIR, "sample.pptx"), pptxPath);
    await writeFile(diskMdPath, DISK_MD_CONTENT);
    await writeFile(diskHtmlPath, DISK_HTML_CONTENT);
    const missingMdPath = join(CASE_ROOT, MISSING_MD_FILENAME);
    await writeFile(missingMdPath, "# E2E_SIDE_PANE_MISSING\n");

    // ── 第一条消息：粘贴 md/json/html/pdf/mp4/png，文件选择器加入 docx/xlsx ──
    // 逐个加入并等上一个进入列表，避免连续派发的粘贴事件被同一帧合并丢失。
    await pasteTextFile(MD_FILENAME, MD_CONTENT, "text/markdown");
    await waitForComposerAttachmentsReady(1);
    await pasteTextFile(JSON_FILENAME, JSON_CONTENT, "application/json");
    await waitForComposerAttachmentsReady(2);
    await pasteTextFile(HTML_FILENAME, HTML_CONTENT, "text/html");
    await waitForComposerAttachmentsReady(3);
    await pasteV4ComposerFileAttachment(PDF_FILENAME, {
      base64: Buffer.from(MINIMAL_PDF, "latin1").toString("base64"),
      mimeType: "application/pdf",
    });
    await waitForComposerAttachmentsReady(4);
    await pasteV4ComposerFileAttachment(VIDEO_FILENAME, {
      base64: (await readFile(VIDEO_SOURCE_PATH)).toString("base64"),
      mimeType: "video/mp4",
    });
    await waitForComposerAttachmentsReady(5);
    await pasteV4ComposerImageAttachment(IMAGE_FILENAME);
    await waitForComposerAttachmentsReady(6);
    await pickV4ComposerFiles([docxPath, xlsxPath]);
    await waitForComposerAttachmentsReady(8);

    await clickComposerAttachment({ filename: MD_FILENAME });
    const composerMd = await waitForActivePreview(MD_FILENAME, "text", (state) =>
      state.text.includes("E2E_SIDE_PANE_MD_BOLD"),
    );
    expectMarkdownSource(composerMd);
    expectFileIconAndPath(composerMd, MD_FILENAME, null);
    expect(await countPreviewTabs("composer")).toBe(1);
    await expectActiveTabTitle(MD_FILENAME);
    // 视图菜单与工作区文件相同：Markdown「源码 / 预览」与自动换行；默认是源码，切到预览后渲染标题。
    await expectMarkdownMenuAndSwitchToPreview();

    await clickComposerAttachment({ filename: JSON_FILENAME });
    const composerJson = await waitForActivePreview(JSON_FILENAME, "text", (state) =>
      state.text.includes("E2E_SIDE_PANE_JSON_MARKER"),
    );
    expectFileIconAndPath(composerJson, JSON_FILENAME, null);

    await clickComposerAttachment({ filename: HTML_FILENAME });
    expectFileIconAndPath(
      await waitForActivePreview(HTML_FILENAME, "text", (state) =>
        state.text.includes("<h1>E2E_SIDE_PANE_HTML_MARKER</h1>"),
      ),
      HTML_FILENAME,
      null,
    );

    await clickComposerAttachment({ filename: PDF_FILENAME });
    await waitForActivePreview(PDF_FILENAME, "pdf");

    await clickComposerAttachment({ kind: "video" });
    await waitForActivePreview(VIDEO_FILENAME, "video");

    await clickComposerAttachment({ filename: DOCX_FILENAME });
    expectFileIconAndPath(
      await waitForActivePreview(DOCX_FILENAME, "docx"),
      DOCX_FILENAME,
      CASE_DIR_NAME,
    );
    await clickComposerAttachment({ filename: XLSX_FILENAME });
    expectFileIconAndPath(
      await waitForActivePreview(XLSX_FILENAME, "excel"),
      XLSX_FILENAME,
      CASE_DIR_NAME,
    );
    expect(await countPreviewTabs("composer")).toBe(7);
    await expectDistinctTabIcons(7);

    // 同一附件再点只切回已有 tab。
    await clickComposerAttachment({ filename: MD_FILENAME });
    await waitForActivePreview(MD_FILENAME, "text");
    expect(await countPreviewTabs("composer")).toBe(7);

    // 图片仍走大图预览；视频不进入图片 gallery，单张图片没有左右切换。
    await clickComposerAttachment({ kind: "image" });
    await expectImageDialog(IMAGE_FILENAME);
    expect(await countPreviewTabs("composer")).toBe(7);

    await sendAndWait(FIRST_SEND_MARKER, FIRST_REPLY_MARKER, 0, [
      MD_FILENAME,
      JSON_FILENAME,
      HTML_FILENAME,
      PDF_FILENAME,
      DOCX_FILENAME,
      XLSX_FILENAME,
    ]);

    // ── 已发送消息：同类附件按「会话 + ref」开 tab ──
    await clickSentAttachment(0, { filename: MD_FILENAME });
    expectMarkdownSource(
      await waitForActivePreview(MD_FILENAME, "text", (state) =>
        state.text.includes("E2E_SIDE_PANE_MD_BOLD"),
      ),
    );
    expect(await countPreviewTabs("sent")).toBe(1);
    await clickSentAttachment(0, { filename: MD_FILENAME });
    await waitForActivePreview(MD_FILENAME, "text");
    expect(await countPreviewTabs("sent")).toBe(1);

    await clickSentAttachment(0, { filename: JSON_FILENAME });
    await waitForActivePreview(JSON_FILENAME, "text", (state) =>
      state.text.includes("E2E_SIDE_PANE_JSON_MARKER"),
    );
    await clickSentAttachment(0, { filename: HTML_FILENAME });
    await waitForActivePreview(HTML_FILENAME, "text", (state) =>
      state.text.includes("<h1>E2E_SIDE_PANE_HTML_MARKER</h1>"),
    );
    await clickSentAttachment(0, { filename: PDF_FILENAME });
    await waitForActivePreview(PDF_FILENAME, "pdf");
    await clickSentAttachment(0, { kind: "video" });
    await waitForActivePreview(VIDEO_FILENAME, "video");
    await clickSentAttachment(0, { filename: DOCX_FILENAME });
    // 本机零拷贝发送的附件，顶部显示本机路径。
    expectFileIconAndPath(
      await waitForActivePreview(DOCX_FILENAME, "docx"),
      DOCX_FILENAME,
      CASE_DIR_NAME,
    );
    await clickSentAttachment(0, { filename: XLSX_FILENAME });
    await waitForActivePreview(XLSX_FILENAME, "excel");
    expect(await countPreviewTabs("sent")).toBe(7);

    await clickSentAttachment(0, { kind: "image" });
    await expectImageDialog(IMAGE_FILENAME);
    expect(await countPreviewTabs("sent")).toBe(7);

    // ── 第二条消息：文件选择器加入磁盘上的 pptx/md/html ──
    // 粘贴的 Office 文件没有本机路径也没有可读文本，现有发送链路不接受，所以 Office 都从磁盘加入。
    await pickV4ComposerFiles([pptxPath, diskMdPath, diskHtmlPath]);
    await waitForComposerAttachmentsReady(3);

    await clickComposerAttachment({ filename: DISK_MD_FILENAME });
    expectFileIconAndPath(
      await waitForActivePreview(DISK_MD_FILENAME, "text", (state) =>
        state.text.includes("# E2E_SIDE_PANE_DISK_MD_MARKER"),
      ),
      DISK_MD_FILENAME,
      CASE_DIR_NAME,
    );
    await clickComposerAttachment({ filename: DISK_HTML_FILENAME });
    expectFileIconAndPath(
      await waitForActivePreview(DISK_HTML_FILENAME, "text", (state) =>
        state.text.includes("<p>E2E_SIDE_PANE_DISK_HTML_MARKER</p>"),
      ),
      DISK_HTML_FILENAME,
      CASE_DIR_NAME,
    );
    await clickComposerAttachment({ filename: PPTX_FILENAME });
    expectFileIconAndPath(
      await waitForActivePreview(PPTX_FILENAME, "pptx"),
      PPTX_FILENAME,
      CASE_DIR_NAME,
    );
    expect(await countPreviewTabs("composer")).toBe(10);

    await sendAndWait(SECOND_SEND_MARKER, SECOND_REPLY_MARKER, 1, [
      PPTX_FILENAME,
      DISK_MD_FILENAME,
      DISK_HTML_FILENAME,
    ]);
    await clickSentAttachment(1, { filename: PPTX_FILENAME });
    await waitForActivePreview(PPTX_FILENAME, "pptx");
    await clickSentAttachment(1, { filename: DISK_MD_FILENAME });
    await waitForActivePreview(DISK_MD_FILENAME, "text", (state) =>
      state.text.includes("# E2E_SIDE_PANE_DISK_MD_MARKER"),
    );
    await clickSentAttachment(1, { filename: DISK_HTML_FILENAME });
    await waitForActivePreview(DISK_HTML_FILENAME, "text", (state) =>
      state.text.includes("<p>E2E_SIDE_PANE_DISK_HTML_MARKER</p>"),
    );
    expect(await countPreviewTabs("sent")).toBe(10);

    // ── 读不到的本机文件：显示「附件已无法预览」，不空白 ──
    await pickV4ComposerFiles([missingMdPath]);
    await waitForComposerAttachmentsReady(1);
    await rm(missingMdPath, { force: true });
    await clickComposerAttachment({ filename: MISSING_MD_FILENAME });
    await waitForActivePreviewText(MISSING_MD_FILENAME, [
      "这个附件已无法预览。",
      "This attachment is no longer available to preview.",
    ]);
  });
});

/** 读取失败时预览正文显示本地化的不可用文案。 */
async function waitForActivePreviewText(filename: string, candidates: readonly string[]) {
  let last: PreviewPaneState | null = null;
  await browser.waitUntil(
    async () => {
      last = await browser.execute(readActivePreviewFromDom, TID_ATTACHMENT_PREVIEW_PANE, "text");
      return Boolean(
        last &&
        last.filename === filename &&
        candidates.some((candidate) => last!.text.includes(candidate)),
      );
    },
    {
      timeout: 30_000,
      timeoutMsg: `${filename} 读取失败时没有显示不可用文案: ${JSON.stringify(last)}`,
    },
  );
}

async function pasteTextFile(filename: string, content: string, mimeType: string) {
  await pasteV4ComposerFileAttachment(filename, {
    base64: Buffer.from(content, "utf8").toString("base64"),
    mimeType,
  });
}

async function sendAndWait(
  sendMarker: string,
  replyMarker: string,
  rowGroupIndex: number,
  filenames: readonly string[],
) {
  await setV4ComposerText(sendMarker);
  await clickV4Send();
  await waitForV4TimelineContaining(replyMarker, 90_000);
  await waitForV4Pane(
    (state) => !state.canStop && state.sessionId !== "draft" && state.sessionId !== null,
    "附件消息发送后没有回到空闲态并绑定 session",
    60_000,
  );
  let last = "";
  await browser.waitUntil(
    async () => {
      last = await browser.execute(
        (prefix, index) => {
          const group = document.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}-"]`)[
            index
          ];
          return group?.innerText ?? "";
        },
        TID_V4_ROW_ATTACHMENTS as string,
        rowGroupIndex,
      );
      return filenames.every((name) => last.includes(name));
    },
    { timeout: 60_000, timeoutMsg: `第 ${rowGroupIndex + 1} 条消息的附件没有全部渲染: ${last}` },
  );
}

async function waitForComposerAttachmentsReady(count: number) {
  let last: string[] = [];
  await browser
    .waitUntil(
      async () => {
        last = await browser.execute((prefix) => {
          return Array.from(
            document.querySelectorAll<HTMLElement>(
              `[data-testid^="${prefix}-"][data-upload-status]`,
            ),
            (card) =>
              `${card.getAttribute("data-composer-attachment-kind")}:${card.getAttribute("data-upload-status")}:${card.innerText.trim()}`,
          );
        }, TID_V4_ATTACHMENT as string);
        return last.length === count && last.every((card) => card.split(":")[1] === "ready");
      },
      { timeout: 60_000 },
    )
    .catch((error) => {
      throw new Error(`输入框 ${count} 个附件没有全部 ready: ${JSON.stringify(last)}`, {
        cause: error,
      });
    });
}

type AttachmentTarget = { filename: string } | { kind: "image" | "video" };

/** 文件卡按文件名定位；媒体卡没有文字，按 data-composer-attachment-kind 定位。 */
async function findComposerAttachment(target: AttachmentTarget) {
  const cards = await $$(`[data-testid^="${TID_V4_ATTACHMENT}-"][data-upload-status]`);
  for (const card of cards) {
    if ("kind" in target) {
      if ((await card.getAttribute("data-composer-attachment-kind")) === target.kind) return card;
      continue;
    }
    if ((await card.getText()).includes(target.filename)) return card;
  }
  throw new Error(`输入框附件不存在: ${JSON.stringify(target)}`);
}

async function clickComposerAttachment(target: AttachmentTarget) {
  const card = await findComposerAttachment(target);
  expect(await card.getAttribute("role")).toBe("button");
  await card.waitForClickable({ timeout: 15_000 });
  await card.click();
}

async function findSentAttachment(rowGroupIndex: number, target: AttachmentTarget) {
  const groups = await $$(`[data-testid^="${TID_V4_ROW_ATTACHMENTS}-"]`);
  const group = groups[rowGroupIndex];
  if (!group) throw new Error(`第 ${rowGroupIndex + 1} 条消息的附件组不存在`);
  if ("kind" in target) {
    const cards = await group.$$('[data-v4-user-input-media-attachment="true"]');
    for (const card of cards) {
      const isVideo = await card.$('[data-attachment-video-play-overlay="true"]').isExisting();
      if (isVideo === (target.kind === "video")) return card;
    }
  } else {
    const pills = await group.$$('[data-v4-user-input-attachment-pill="true"]');
    for (const pill of pills) {
      if ((await pill.getText()).includes(target.filename)) return pill;
    }
  }
  throw new Error(`已发送附件不存在: ${JSON.stringify(target)}`);
}

async function clickSentAttachment(rowGroupIndex: number, target: AttachmentTarget) {
  const card = await findSentAttachment(rowGroupIndex, target);
  expect(await card.getAttribute("role")).toBe("button");
  await card.waitForClickable({ timeout: 15_000 });
  await card.click();
}

/** tab id 形如 attachment-preview:<workspace>:<composer|sent>:...；按 id 去重计数。 */
async function countPreviewTabs(source: "composer" | "sent"): Promise<number> {
  return browser.execute((marker) => {
    const ids = Array.from(
      document.querySelectorAll<HTMLElement>('[data-side-pane-tab-id^="attachment-preview:"]'),
      (tab) => tab.getAttribute("data-side-pane-tab-id") ?? "",
    );
    return new Set(ids.filter((id) => id.includes(marker))).size;
  }, `:${source}:`);
}

async function expectActiveTabTitle(filename: string) {
  await browser.waitUntil(
    () =>
      browser.execute((expected) => {
        const tabs = Array.from(
          document.querySelectorAll<HTMLElement>('[data-side-pane-tab-id^="attachment-preview:"]'),
        );
        return tabs.some(
          (tab) =>
            tab.getAttribute("data-state") === "active" &&
            (tab.querySelector("[data-side-pane-tab-title]")?.textContent ?? "").trim() ===
              expected,
        );
      }, filename),
    { timeout: 15_000, timeoutMsg: `右侧面板当前 tab 标题不是 ${filename}` },
  );
}

/** 不同扩展名的附件 tab 图标各不相同（按扩展名取图标，不是统一的回形针）。 */
async function expectDistinctTabIcons(tabCount: number) {
  const icons = await browser.execute(() =>
    Array.from(
      new Map(
        Array.from(
          document.querySelectorAll<HTMLElement>('[data-side-pane-tab-id^="attachment-preview:"]'),
          (tab) => [
            tab.getAttribute("data-side-pane-tab-id") ?? "",
            tab.querySelector("img")?.getAttribute("src") ?? "",
          ],
        ),
      ).values(),
    ),
  );
  expect(icons.length).toBe(tabCount);
  expect(icons.every(Boolean)).toBe(true);
  // md/json/html/pdf/mp4/docx/xlsx 至少应有多种图标，不能全部一样。
  expect(new Set(icons).size).toBeGreaterThan(3);
}

/** 只读当前可见（激活）的附件预览；未激活的 tab 仍挂载但被隐藏。 */
function readActivePreviewFromDom(paneTestId: string, renderer: string): PreviewPaneState | null {
  const pane = Array.from(
    document.querySelectorAll<HTMLElement>(`[data-testid="${paneTestId}"]`),
  ).find((element) => element.getClientRects().length > 0);
  if (!pane) return null;
  const header = pane.firstElementChild as HTMLElement | null;
  const body = pane.lastElementChild as HTMLElement | null;
  // 代码高亮渲染在 Shadow DOM 里（@pierre/diffs），正文要连同 shadow root 一起读。
  const textParts: string[] = [];
  let hasHeading = false;
  const visit = (root: ParentNode) => {
    if (root.querySelector("h1, h2, h3")) hasHeading = true;
    for (const node of Array.from(root.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) textParts.push(node.textContent ?? "");
      if (node instanceof Element) {
        if (node.shadowRoot) visit(node.shadowRoot);
        visit(node);
      }
    }
  };
  if (body) visit(body);
  const activeTab = Array.from(
    document.querySelectorAll<HTMLElement>('[data-side-pane-tab-id^="attachment-preview:"]'),
  ).find((tab) => tab.getAttribute("data-state") === "active");
  const video = body?.querySelector<HTMLVideoElement>("video");
  let ready = false;
  if (renderer === "text") ready = textParts.join("").length > 0;
  else if (renderer === "pdf") ready = Boolean(body?.querySelector(".react-pdf__Page canvas"));
  else if (renderer === "video") ready = Boolean(video?.controls && video.readyState >= 1);
  else if (renderer === "docx") {
    const docx = body?.querySelector('[data-office-preview-kind="docx"]');
    ready = Boolean(
      docx &&
      !docx.hasAttribute("data-office-preview-pending") &&
      !docx.querySelector('[role="alert"]'),
    );
  } else if (renderer === "excel") {
    ready = Boolean(body?.querySelector('[data-office-preview-kind="excel"] canvas'));
  } else if (renderer === "pptx") {
    ready = Boolean(body?.querySelector("[data-zcode-pptx-render-surface]"));
  }
  return {
    filename: pane.getAttribute("data-attachment-preview-filename") ?? "",
    kind: pane.getAttribute("data-attachment-preview-kind"),
    header: (header?.innerText ?? "").replace(/\s+/g, " ").trim(),
    headerIconSrc: header?.querySelector("img")?.getAttribute("src") ?? "",
    headerButtons: header?.querySelectorAll("button").length ?? 0,
    tabIconSrc: activeTab?.querySelector("img")?.getAttribute("src") ?? "",
    tabHasLucideIcon: Boolean(activeTab?.querySelector("svg.lucide-paperclip")),
    hasHeading,
    text: textParts.join(""),
    ready,
  };
}

async function waitForActivePreview(
  filename: string,
  renderer: Renderer,
  extra: (state: PreviewPaneState) => boolean = () => true,
): Promise<PreviewPaneState> {
  let last: PreviewPaneState | null = null;
  await browser
    .waitUntil(
      async () => {
        last = await browser.execute(
          readActivePreviewFromDom,
          TID_ATTACHMENT_PREVIEW_PANE,
          renderer,
        );
        return Boolean(last && last.filename === filename && last.ready && extra(last));
      },
      { timeout: 60_000, timeoutMsg: `${filename} 没有在右侧面板就绪` },
    )
    .catch((error) => {
      throw new Error(`${filename} 预览状态异常: ${JSON.stringify(last)}`, { cause: error });
    });
  return last!;
}

/** Markdown 附件默认显示原文：保留 `#` 与 `**`，不渲染成标题。 */
function expectMarkdownSource(state: PreviewPaneState) {
  expect(state.text).toContain("# E2E_SIDE_PANE_MD_HEADING");
  expect(state.text).toContain("**E2E_SIDE_PANE_MD_BOLD**");
  expect(state.hasHeading).toBe(false);
}

/**
 * tab 图标与预览顶部的文件图标是同一个（按扩展名取）；顶部路径：有本机路径时含所在目录，
 * 粘贴的附件只显示文件名。
 */
function expectFileIconAndPath(state: PreviewPaneState, filename: string, dirName: string | null) {
  expect(state.tabHasLucideIcon).toBe(false);
  expect(state.tabIconSrc).not.toBe("");
  expect(state.tabIconSrc).toBe(state.headerIconSrc);
  if (dirName) {
    expect(state.header).toContain(dirName);
    expect(state.header).toContain(filename);
  } else {
    expect(state.header).toBe(filename);
  }
}

/** 视图菜单：Markdown「预览 / 源码」单选默认在源码，有自动换行；切到预览后渲染出标题。 */
async function expectMarkdownMenuAndSwitchToPreview() {
  const trigger = await browser.execute((paneTestId) => {
    const pane = Array.from(
      document.querySelectorAll<HTMLElement>(`[data-testid="${paneTestId}"]`),
    ).find((element) => element.getClientRects().length > 0);
    const button = pane?.firstElementChild?.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    );
    button?.setAttribute("data-e2e-attachment-view-menu", "true");
    return Boolean(button);
  }, TID_ATTACHMENT_PREVIEW_PANE);
  expect(trigger).toBe(true);
  await $('[data-e2e-attachment-view-menu="true"]').click();
  await browser.waitUntil(
    () => browser.execute(() => document.querySelectorAll('[role="menuitemradio"]').length === 2),
    { timeout: 10_000, timeoutMsg: "Markdown 视图菜单没有「预览 / 源码」两项" },
  );
  const radios = await $$('[role="menuitemradio"]');
  expect(await radios[1]!.getAttribute("aria-checked")).toBe("true");
  expect(await $('[role="menuitemcheckbox"]').isExisting()).toBe(true);
  await radios[0]!.click();
  await waitForActivePreview(MD_FILENAME, "text", (state) => state.hasHeading);
}

async function expectImageDialog(filename: string) {
  await browser.waitUntil(
    () =>
      browser.execute((expected) => {
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
        const image = dialog?.querySelector<HTMLImageElement>("img");
        const labels = Array.from(
          dialog?.querySelectorAll<HTMLButtonElement>("button[aria-label]") ?? [],
        ).map((button) => button.getAttribute("aria-label"));
        const hasNavigation = labels.some(
          (label) => label === "Next image" || label === "下一张图片",
        );
        return image?.alt === expected && !dialog?.querySelector("video") && !hasNavigation;
      }, filename),
    { timeout: 15_000, timeoutMsg: `${filename} 没有在大图预览里单独打开` },
  );
  await browser.keys(["Escape"]);
  await browser.waitUntil(() => browser.execute(() => !document.querySelector('[role="dialog"]')), {
    timeout: 10_000,
    timeoutMsg: "大图预览没有关闭",
  });
}

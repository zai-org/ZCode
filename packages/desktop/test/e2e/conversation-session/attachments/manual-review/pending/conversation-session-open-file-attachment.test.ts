// OFA01–OFA05：系统「用 ZCode 打开」文件（docs/desktop/open-file-with-zcode.md）。
// 系统的文件关联最终落到三条入口：Windows/Linux 运行中走 second-instance 的 argv、macOS 走 open-file、
// 冷启动走 process.argv。这里在 Main 进程直接 emit 前两个事件，保留真实的 Main → preload → 聚焦输入框链路。
// 冷启动不在这里测：chromedriver 会给不带 -- 的启动参数补上 --（实测 `--/Users/.../x.pdf`），
// 传不进文件关联那种裸路径；冷启动和系统登记本身（打开方式列表）装测试包在真机验证。
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PlatformChannels } from "@zcode/shared";
import { TID_ATTACHMENT_PREVIEW_PANE } from "@zcode/shared/test-ids";
import { DEFAULT_WORKSPACE, clearAppData } from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

const CASE_ROOT = join(DEFAULT_WORKSPACE, ".zcode-e2e", "conversation-session-open-file");
const PDF = join(CASE_ROOT, "E2E 打开 文件.pdf");
const PNG = join(CASE_ROOT, "e2e-open-file.png");
const MD = join(CASE_ROOT, "e2e-open-file.md");
const UNSUPPORTED = join(CASE_ROOT, "e2e-open-file.exe");
const MISSING = join(CASE_ROOT, "e2e-missing.pdf");
const SAMPLE_DIR = fileURLToPath(
  new URL(
    "../../../../fixtures/fs/conversation-session/conversation-session-open-file-attachment/",
    import.meta.url,
  ),
);
type Renderer = "image" | "text" | "pdf" | "video" | "docx" | "excel" | "pptx";
// 登记的每种格式各一份真实样例（docs/desktop/open-file-with-zcode.md「登记的类型」）。
const SAMPLE_FORMATS: ReadonlyArray<readonly [ext: string, renderer: Renderer]> = [
  ["pdf", "pdf"],
  ...(["png", "jpg", "gif", "webp", "svg"] as const).map((ext) => [ext, "image"] as const),
  ...(["mp4", "m4v", "mov", "webm"] as const).map((ext) => [ext, "video"] as const),
  ...(
    [
      "txt",
      "md",
      "json",
      "csv",
      "log",
      "html",
      "xml",
      "yaml",
      "yml",
      "toml",
      "ini",
      "conf",
      "sql",
    ] as const
  ).map((ext) => [ext, "text"] as const),
  ["docx", "docx"],
  ["xlsx", "excel"],
  ["xls", "excel"],
  ["xlsm", "excel"],
  ["pptx", "pptx"],
];
// 1x1 透明 PNG
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

type Card = { kind: string | null; text: string };

async function readCards(): Promise<Card[]> {
  return browser.execute(() =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-composer-attachment-kind]")).map(
      (card) => ({
        kind: card.getAttribute("data-composer-attachment-kind"),
        text: card.textContent ?? "",
      }),
    ),
  );
}

async function waitForCards(count: number): Promise<Card[]> {
  let cards: Card[] = [];
  await browser.waitUntil(
    async () => {
      cards = await readCards();
      return cards.length === count;
    },
    { timeout: 15_000, timeoutMsg: `输入框附件卡数量不是 ${count}` },
  );
  return cards;
}

async function emitSecondInstance(paths: string[]): Promise<void> {
  await browser.electron.execute((electron, args) => {
    electron.app.emit("second-instance", {}, ["ZCode.exe", ...args], "", {});
  }, paths);
}

async function emitMacOpenFile(path: string): Promise<void> {
  await browser.electron.execute((electron, file) => {
    electron.app.emit("open-file", { preventDefault() {} }, file);
  }, path);
}

async function clearComposerAttachments(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const remove = await $("[data-composer-attachment-remove]");
    if (!(await remove.isExisting())) return;
    await remove.click();
  }
}

async function countUserRows(): Promise<number> {
  return browser.execute(() => document.querySelectorAll("[data-v4-user-input-bubble]").length);
}

/** 右侧预览面板当前可见的附件 tab 是否已渲染完成（判定照 ASP01 的同名逻辑）。 */
function readPreviewReady(paneTestId: string, renderer: string) {
  const pane = Array.from(
    document.querySelectorAll<HTMLElement>(`[data-testid="${paneTestId}"]`),
  ).find((element) => element.getClientRects().length > 0);
  if (!pane) return null;
  const body = pane.lastElementChild as HTMLElement | null;
  const textParts: string[] = [];
  const visit = (root: ParentNode) => {
    for (const node of Array.from(root.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) textParts.push(node.textContent ?? "");
      if (node instanceof Element) {
        if (node.shadowRoot) visit(node.shadowRoot);
        visit(node);
      }
    }
  };
  if (body) visit(body);
  const video = body?.querySelector<HTMLVideoElement>("video");
  let ready = false;
  if (renderer === "text") ready = textParts.join("").length > 0;
  else if (renderer === "pdf") ready = Boolean(body?.querySelector(".react-pdf__Page canvas"));
  else if (renderer === "video") ready = Boolean(video && video.readyState >= 1);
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
    ready,
    text: textParts.join("").slice(0, 2000),
    editable: Boolean(body?.querySelector('[contenteditable="true"], textarea')),
  };
}

async function clickComposerCard(): Promise<void> {
  const card = await $("[data-composer-attachment-kind]");
  await card.waitForClickable({ timeout: 15_000 });
  await card.click();
}

async function saveFormatScreenshot(ext: string): Promise<void> {
  await browser.saveScreenshot(join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `OFA04-${ext}.png`));
}

describe("OFA：系统打开文件放进当前会话输入框", () => {
  before(async () => {
    await mkdir(CASE_ROOT, { recursive: true });
    await writeFile(PDF, "%PDF-1.4\n%E2E\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
    await writeFile(PNG, Buffer.from(PNG_BASE64, "base64"));
    await writeFile(MD, "# E2E_OPEN_FILE_MARKER\n");
    await writeFile(UNSUPPORTED, "not an attachment");
    await prepareV4ConversationE2E({ skipProvider: true });
  });

  after(async () => {
    await clearAppData();
  });

  it("OFA01：运行中从第二实例打开 PDF、图片、Markdown，按类型加成附件且不发送", async () => {
    await clearComposerAttachments();
    const userRowsBefore = await countUserRows();
    await emitSecondInstance([PDF, PNG, MD]);
    const cards = await waitForCards(3);
    expect(cards.map((card) => card.kind).sort()).toEqual(["file", "image", "pdf"]);
    expect(cards.find((card) => card.kind === "pdf")?.text).toContain("E2E 打开 文件.pdf");
    // 只放附件，不自动发送：等一会儿，附件仍在输入框，时间线没有新增用户消息。
    await browser.pause(2_000);
    expect(await readCards()).toHaveLength(3);
    expect(await countUserRows()).toBe(userRowsBefore);
    await browser.saveScreenshot(
      join(process.env.ZCODE_E2E_ARTIFACT_DIR!, "OFA01-second-instance.png"),
    );
  });

  it("OFA02：macOS 的 open-file 事件同样加到当前输入框", async () => {
    await clearComposerAttachments();
    await waitForCards(0);
    await emitMacOpenFile(PDF);
    const cards = await waitForCards(1);
    expect(cards[0]?.kind).toBe("pdf");
  });

  it("OFA03：不支持的类型、不存在的文件不加附件", async () => {
    await clearComposerAttachments();
    await waitForCards(0);
    await emitSecondInstance([UNSUPPORTED, MISSING, CASE_ROOT]);
    await emitMacOpenFile(MISSING);
    // 再打开一个有效文件作为「投递已完成」的栅栏，确认前面的无效路径没有混进来。
    await emitSecondInstance([MD]);
    const cards = await waitForCards(1);
    expect(cards[0]?.kind).toBe("file");
    expect(cards[0]?.text).toContain("e2e-open-file.md");
  });

  it("OFA04：每种登记格式用真实文件打开，输入框卡片和预览都正常，逐个截图", async function () {
    this.timeout(900_000);
    const failures: string[] = [];
    for (const [ext, renderer] of SAMPLE_FORMATS) {
      await clearComposerAttachments();
      await waitForCards(0);
      const filename = `e2e-open-${ext}.${ext}`;
      const path = join(CASE_ROOT, filename);
      await copyFile(join(SAMPLE_DIR, `sample.${ext}`), path);
      await emitSecondInstance([path]);
      const [card] = await waitForCards(1);
      const expectedKind =
        renderer === "image"
          ? "image"
          : renderer === "video"
            ? "video"
            : renderer === "pdf"
              ? "pdf"
              : "file";
      if (card?.kind !== expectedKind) {
        failures.push(`${ext}: 卡片类型 ${card?.kind}，应为 ${expectedKind}`);
        continue;
      }
      if (renderer === "image") {
        // 缩略图要真的加载出来（修复前只有路径、没有预览地址，缩略图是空的）。
        const thumbnailOk = await browser
          .waitUntil(
            () =>
              browser.execute(() => {
                const img = document.querySelector<HTMLImageElement>(
                  '[data-composer-attachment-kind="image"] img',
                );
                return Boolean(img?.complete && img.naturalWidth > 0);
              }),
            { timeout: 15_000 },
          )
          .catch(() => false);
        await clickComposerCard();
        const dialogOk = await browser
          .waitUntil(
            () =>
              browser.execute(() => {
                const img = document.querySelector<HTMLImageElement>('[role="dialog"] img');
                return Boolean(img?.complete && img.naturalWidth > 0);
              }),
            { timeout: 15_000 },
          )
          .catch(() => false);
        await saveFormatScreenshot(ext);
        await browser.keys(["Escape"]);
        if (!thumbnailOk) failures.push(`${ext}: 输入框缩略图没有加载`);
        if (!dialogOk) failures.push(`${ext}: 大图预览没有显示图片`);
        continue;
      }
      await clickComposerCard();
      let last: ReturnType<typeof readPreviewReady> = null;
      const ok = await browser
        .waitUntil(
          async () => {
            last = await browser.execute(readPreviewReady, TID_ATTACHMENT_PREVIEW_PANE, renderer);
            // 文本类先显示「Loading file...」，要等到文件里的标记出现才算加载完。
            return Boolean(
              last?.filename === filename &&
              last.ready &&
              (renderer !== "text" || last.text.includes("E2E_OPEN_FILE_")),
            );
          },
          { timeout: 30_000 },
        )
        .catch(() => false);
      await saveFormatScreenshot(ext);
      if (!ok) {
        failures.push(`${ext}: 右侧预览没有就绪 ${JSON.stringify(last)}`);
        continue;
      }
      // 文本类要显示文件里的真实内容；附件预览是只读的，不能出现编辑框。
      if (renderer === "text" && !last!.text.includes("E2E_OPEN_FILE_")) {
        failures.push(`${ext}: 预览内容不对 ${last!.text.slice(0, 200)}`);
      }
      if (last!.editable) failures.push(`${ext}: 附件预览出现了可编辑区域`);
      console.log(`[OFA04] ${ext} ok`);
    }
    expect(failures).toEqual([]);
  });

  it("OFA05：附件和 deep link 在同一次启动参数里，两样都处理", async () => {
    // 评审 CR-01：之前处理完附件就提前返回，同一次第二实例里的 deep link（OAuth、支付回调）被丢掉。
    // 用支付回调：它不切换项目，输入框不会重建；在主进程记录发给界面的通道，确认 deep link 确实投递了。
    await clearComposerAttachments();
    await waitForCards(0);
    await browser.electron.execute(
      (electron, args) => {
        const sent: string[] = [];
        (globalThis as { __ofa05Sent?: string[] }).__ofa05Sent = sent;
        for (const win of electron.BrowserWindow.getAllWindows()) {
          const original = win.webContents.send.bind(win.webContents);
          win.webContents.send = (channel: string, ...rest: unknown[]) => {
            sent.push(channel);
            original(channel, ...rest);
          };
        }
        electron.app.emit("second-instance", {}, ["ZCode.exe", ...args], "", {});
      },
      [PDF, "zcode://payment/callback?status=e2e-ofa05"],
    );
    const cards = await waitForCards(1);
    expect(cards[0]?.kind).toBe("pdf");
    const sent = await browser.electron.execute(
      () => (globalThis as { __ofa05Sent?: string[] }).__ofa05Sent ?? [],
    );
    expect(sent).toContain(PlatformChannels.PaymentCallback);
    expect(sent).toContain(PlatformChannels.OpenAttachmentPaths);
  });
});

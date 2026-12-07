// ATS01：TypeScript 源码附件（.ts）不再被当成视频（docs/ui/chat-file-attachments.md「UI」）。
// 证据层 L3：
// 1) 磁盘 .ts 拖入会话：File.type 由 Chromium 按系统类型表推断（Windows 报障为 video/*；Linux 容器实测为
//    text/vnd.trolltech.linguist），附件卡按文件显示；
// 2) 粘贴 type 为 video/mp2t 的 .ts File：不依赖运行平台的类型表，固定复现 Windows 的 video 类型，附件卡按文件显示；
// 3) 文件选择器加入的磁盘 .ts 同样按文件显示；三张卡都不是 video、也不是 grid 媒体卡。
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_WORKSPACE, clearAppData } from "#e2e/helpers/desktop-app";
import {
  pasteV4ComposerFileAttachment,
  pickV4ComposerFiles,
  prepareV4ConversationE2E,
} from "#e2e/helpers/v4-conversation";

const CASE_ROOT = join(DEFAULT_WORKSPACE, ".zcode-e2e", "conversation-session-ts-attachment");
const DROP_FILENAME = "e2e-ts-dropped.ts";
const PASTE_FILENAME = "e2e-ts-pasted.ts";
const PICK_FILENAME = "e2e-ts-picked.ts";
const TS_SOURCE = "export const E2E_TS_ATTACHMENT_MARKER: string = 'ok';\n";

type ComposerCard = { kind: string | null; hasVideo: boolean };

// 视频卡是 grid 缩略图、不一定渲染文件名，所以按卡片数量等待，不按文件名查找。
async function waitForComposerCards(count: number): Promise<ComposerCard[]> {
  let cards: ComposerCard[] = [];
  await browser.waitUntil(
    async () => {
      cards = await browser.execute(() =>
        Array.from(document.querySelectorAll<HTMLElement>("[data-composer-attachment-kind]")).map(
          (card) => ({
            kind: card.getAttribute("data-composer-attachment-kind"),
            hasVideo: Boolean(card.querySelector("video")),
          }),
        ),
      );
      return cards.length === count;
    },
    { timeout: 15_000, timeoutMsg: `输入框附件卡数量不是 ${count}` },
  );
  return cards;
}

describe("ATS01：.ts 代码附件不显示成视频", () => {
  after(async () => {
    await clearAppData();
    await rm(CASE_ROOT, { recursive: true, force: true });
  });

  it("拖入、粘贴、文件选择器加入的 .ts 都按文件附件显示", async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    await mkdir(CASE_ROOT, { recursive: true });
    const dropPath = join(CASE_ROOT, DROP_FILENAME);
    const pickPath = join(CASE_ROOT, PICK_FILENAME);
    await writeFile(dropPath, TS_SOURCE);
    await writeFile(pickPath, TS_SOURCE);

    // 拖入：用 WebDriver 给临时 file input 设置磁盘文件，让 Chromium 像拖拽系统文件一样按扩展名推断 File.type。
    await browser.execute(() => {
      const input = document.createElement("input");
      input.type = "file";
      input.id = "e2e-ts-drop";
      Object.assign(input.style, {
        position: "fixed",
        top: "0",
        left: "0",
        width: "100px",
        height: "24px",
        opacity: "1",
        zIndex: "2147483647",
      });
      document.body.append(input);
    });
    try {
      await $("#e2e-ts-drop").setValue(dropPath);
      const browserMimeType = await browser.execute(() => {
        const input = document.querySelector<HTMLInputElement>("#e2e-ts-drop");
        const file = input?.files?.[0];
        const target = document.querySelector<HTMLElement>(
          '[data-v4-conversation-drop-target="true"]',
        );
        if (!file || !target) throw new Error("缺少 .ts File 或会话 drop surface");
        const data = new DataTransfer();
        data.items.add(file);
        target.dispatchEvent(
          new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }),
        );
        return file.type;
      });
      // 记录本平台 Chromium 给 .ts 的类型，便于对照 Windows 报障（video/mp2t）。
      console.log(`[ATS01] Chromium File.type for .ts = ${JSON.stringify(browserMimeType)}`);
    } finally {
      await browser.execute(() => document.querySelector("#e2e-ts-drop")?.remove());
    }

    await waitForComposerCards(1);
    await pasteV4ComposerFileAttachment(PASTE_FILENAME, {
      base64: Buffer.from(TS_SOURCE, "utf8").toString("base64"),
      mimeType: "video/mp2t",
    });

    await waitForComposerCards(2);
    await pickV4ComposerFiles([pickPath]);

    // 修复前：带 video/* 类型的 .ts（Windows 上的拖入、本例的粘贴）卡片是 video；选择器路径附件按扩展名推断本就是 file。
    const cards = await waitForComposerCards(3);
    expect(cards).toEqual([
      { kind: "file", hasVideo: false },
      { kind: "file", hasVideo: false },
      { kind: "file", hasVideo: false },
    ]);
  });
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { TID_BROWSER_ADDRESS_INPUT, TID_PREVIEW_PANE } from "@zcode/shared/test-ids";
import { openFirstBrowserTab, readBrowserTabIds } from "#e2e/helpers/browser-side-pane";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

const PDF_MARKER = "E2E_LOCAL_PDF";
const MAIN_REJECTION = "Only local HTML can be previewed";

function buildSinglePagePdf(text: string): Buffer {
  const content = `BT /F1 18 Tf 24 72 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

interface SidePaneSnapshot {
  activeTabId: string | null;
  activeTabText: string;
  previewText: string;
  addressValue: string | null;
  bodyText: string;
}

function countSidePaneTabs(): Promise<number> {
  return browser.execute(() => document.querySelectorAll("[data-side-pane-tab-id]").length);
}

function readSidePane(): Promise<SidePaneSnapshot> {
  return browser.execute(
    (previewTestId, addressTestId) => {
      const active = document.querySelector<HTMLElement>("[data-side-pane-tab-id][data-active]");
      const preview = document.querySelector<HTMLElement>(`[data-testid="${previewTestId}"]`);
      const address = document.querySelector<HTMLInputElement>(`[data-testid="${addressTestId}"]`);
      return {
        activeTabId: active?.dataset.sidePaneTabId ?? null,
        activeTabText: active?.textContent ?? "",
        previewText: preview?.textContent ?? "",
        addressValue: address ? address.value : null,
        bodyText: document.body.textContent ?? "",
      };
    },
    TID_PREVIEW_PANE,
    TID_BROWSER_ADDRESS_INPUT,
  );
}

describe("内置浏览器地址栏打开本机非 HTML 文件", () => {
  let directory: string;
  let pdfUrl: string;

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), "zcode-browser-local-file-"));
    const pdfPath = join(directory, "报告 sample.pdf");
    await writeFile(pdfPath, buildSinglePagePdf(PDF_MARKER));
    pdfUrl = pathToFileURL(pdfPath).href;
  });

  after(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("PDF 的 file URL 在文件预览中打开；路径以两个分隔符开头时仍交给 main 拒绝", async function () {
    this.timeout(240_000);
    await prepareV4ConversationE2E({ skipProvider: true });
    await openFirstBrowserTab();
    const browserTabIds = await readBrowserTabIds();
    expect(browserTabIds).toHaveLength(1);
    const browserTabId = browserTabIds[0];

    const input = await $(`[data-testid="${TID_BROWSER_ADDRESS_INPUT}"]`);
    await input.setValue(pdfUrl);
    await browser.keys("Enter");

    try {
      await browser.waitUntil(
        async () => {
          const snapshot = await readSidePane();
          return (
            snapshot.activeTabId !== browserTabId &&
            snapshot.activeTabText.includes("sample.pdf") &&
            snapshot.previewText.includes(PDF_MARKER)
          );
        },
        { timeout: 30_000 },
      );
    } catch (error) {
      const observed = await readSidePane();
      throw new Error(
        `PDF 没有在文件预览中渲染：activeTab=${observed.activeTabId ?? "none"} ` +
          `address=${observed.addressValue ?? "none"} ` +
          `onlyHtmlError=${observed.bodyText.includes(MAIN_REJECTION)}`,
        { cause: error },
      );
    }

    expect(await readBrowserTabIds()).toEqual([browserTabId]);
    const after = await readSidePane();
    expect(after.addressValue).toBe("");
    expect(after.bodyText).not.toContain(MAIN_REJECTION);

    const tabCount = await countSidePaneTabs();
    await browser.execute((tabId) => {
      document.querySelector<HTMLElement>(`[data-side-pane-tab-id="${tabId}"]`)?.click();
    }, browserTabId);
    await browser.waitUntil(async () => (await readSidePane()).activeTabId === browserTabId, {
      timeout: 10_000,
      timeoutMsg: "浏览器标签没有重新激活",
    });
    const uncShapedUrl = pdfUrl.replace(/^file:\/\/\//, "file:///%2F%2F");
    const addressInput = await $(`[data-testid="${TID_BROWSER_ADDRESS_INPUT}"]`);
    await addressInput.setValue(uncShapedUrl);
    await browser.keys("Enter");
    try {
      await browser.waitUntil(
        async () => {
          const snapshot = await readSidePane();
          return (
            snapshot.activeTabId === browserTabId && snapshot.bodyText.includes(MAIN_REJECTION)
          );
        },
        { timeout: 30_000 },
      );
    } catch (error) {
      const observed = await readSidePane();
      throw new Error(
        `以两个分隔符开头的路径没有交给 main：activeTab=${observed.activeTabId ?? "none"} ` +
          `activeText=${observed.activeTabText}`,
        { cause: error },
      );
    }
    expect(await countSidePaneTabs()).toBe(tabCount);
  });
});

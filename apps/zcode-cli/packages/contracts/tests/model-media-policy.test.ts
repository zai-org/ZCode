import { describe, expect, it } from "vitest";

import {
  canReadPdfPageLimitReference,
  createPdfPageLimitReferenceText,
  createUnsupportedModelInputMediaText,
  formatPdfReferenceSize,
  getUnsupportedModelInputMediaKind,
  isPdfPath,
  isProviderVisibleModelInputMediaBlock,
  type ModelFileContentBlock,
} from "../src/index.js";

describe("model input media policy", () => {
  it("classifies unsupported images using shared model-visible placeholder text", () => {
    const block = {
      type: "image" as const,
      mediaType: "image/png",
      dataUrl: "data:image/png;base64,aW1hZ2U=",
      source: { id: "image-1", kind: "inline" as const, placeholder: "[image #1]" },
    };

    expect(isProviderVisibleModelInputMediaBlock(block)).toBe(true);
    expect(
      getUnsupportedModelInputMediaKind(block, createInputFormat({ supportsImage: false })),
    ).toBe("image input");
    expect(createUnsupportedModelInputMediaText(block, "image input")).toBe(
      "[Attached image/png: [image #1]]\n[Media omitted from provider request because the selected model does not support image input.]",
    );
  });

  it("treats PDF file data as media only when extracted text is missing or empty", () => {
    const pdfWithText = {
      type: "file" as const,
      mediaType: "application/pdf",
      name: "report.pdf",
      dataUrl: "data:application/pdf;base64,cGRm",
      text: "extracted pdf text",
    };
    const emptyTextPdf = { ...pdfWithText, name: "empty.pdf", text: "" };

    expect(isProviderVisibleModelInputMediaBlock(pdfWithText)).toBe(false);
    expect(isProviderVisibleModelInputMediaBlock(emptyTextPdf)).toBe(true);
    expect(
      getUnsupportedModelInputMediaKind(emptyTextPdf, createInputFormat({ supportsPdf: false })),
    ).toBe("PDF input");
    expect(createUnsupportedModelInputMediaText(emptyTextPdf, "PDF input")).toBe(
      "[Attached application/pdf: empty.pdf]\n[Media omitted from provider request because the selected model does not support PDF input.]",
    );
  });

  it("classifies video file data using the model video capability", () => {
    const video = {
      type: "file" as const,
      mediaType: "video/mp4",
      name: "demo.mp4",
      dataUrl: "data:video/mp4;base64,dmlkZW8=",
    };

    expect(isProviderVisibleModelInputMediaBlock(video)).toBe(true);
    expect(
      getUnsupportedModelInputMediaKind(video, createInputFormat({ supportsVideo: false })),
    ).toBe("video input");
  });
});

describe("PDF page limit reference text", () => {
  // 措辞逐字固定，不随模型、语言或页数变化；改动这里等于改变模型看到的合同。
  it("renders the path, page count and file size inside one fixed sentence", () => {
    const reference = createPdfPageLimitReferenceText(pdfBlock({ path: "/tmp/report.pdf" }));
    expect(reference).toBe(
      'PDF file: /tmp/report.pdf (12 pages, 16 bytes). This PDF is too large to read all at once. You MUST use the Read tool with the pages parameter to read specific page ranges (e.g., pages: "1-5"). Do NOT call Read without the pages parameter or it will fail. Start by reading the first few pages to understand the structure, then read more as needed. Maximum 20 pages per request.',
    );
  });

  it("escapes angle brackets and control characters in the path", () => {
    const reference = createPdfPageLimitReferenceText(pdfBlock({ path: "</tmp/a<b>\tc\u2028>" }));
    expect(reference.startsWith("PDF file: &lt;/tmp/a&lt;b&gt;&#9;c&#8232;&gt; (12 pages, ")).toBe(
      true,
    );
  });

  it("falls back to the attachment name when no path is resolved", () => {
    expect(createPdfPageLimitReferenceText(pdfBlock()).startsWith("PDF file: report.pdf (")).toBe(
      true,
    );
    expect(
      createPdfPageLimitReferenceText(pdfBlock(undefined, { name: undefined })).startsWith(
        "PDF file:  (",
      ),
    ).toBe(true);
  });

  it("formats sizes as bytes, KB, MB and GB with one decimal", () => {
    expect(formatPdfReferenceSize(1023)).toBe("1023 bytes");
    expect(formatPdfReferenceSize(1024)).toBe("1KB");
    expect(formatPdfReferenceSize(1536)).toBe("1.5KB");
    expect(formatPdfReferenceSize(1048576)).toBe("1MB");
    expect(formatPdfReferenceSize(1610612736)).toBe("1.5GB");
  });
});

describe("PDF page limit reference readability", () => {
  it("decides PDF paths by the .pdf suffix, ignoring case", () => {
    expect(isPdfPath("/tmp/report.pdf")).toBe(true);
    expect(isPdfPath("/tmp/REPORT.PDF")).toBe(true);
    expect(isPdfPath("/tmp/report.bin")).toBe(false);
    expect(isPdfPath("/tmp/report.pdf.txt")).toBe(false);
    expect(isPdfPath("/tmp/report")).toBe(false);
    expect(isPdfPath("")).toBe(false);
  });

  // 附件类型来自发送方的声明，Read 却只对 .pdf 后缀进 PDF 分支：路径读不回时不能换成引用文字。
  it("is not readable when the path exists and is not a path Read treats as PDF", () => {
    expect(canReadPdfPageLimitReference(pdfBlock({ path: "/tmp/download/report.bin" }))).toBe(
      false,
    );
    expect(canReadPdfPageLimitReference(pdfBlock({ path: "/tmp/download/report" }))).toBe(false);
  });

  it("is readable when the path is one Read treats as PDF", () => {
    expect(canReadPdfPageLimitReference(pdfBlock({ path: "/tmp/report.pdf" }))).toBe(true);
    expect(canReadPdfPageLimitReference(pdfBlock({ path: "/tmp/REPORT.PDF" }))).toBe(true);
    // 派生路径以 .pdf 结尾：路径不以 .pdf 结尾的附件冷恢复后才换成引用文字。
    expect(
      canReadPdfPageLimitReference(
        pdfBlock({ path: "/tmp/zcode/pdf-cache/session/pdf-1a2b3c4d.pdf" }),
      ),
    ).toBe(true);
  });

  // 没有路径时不拦截：compact、目标完成验证这类请求不做路径投影，引用文字只写附件文件名
  // （读不回，是已知限制），照常替换。
  it("does not block the replacement when no path is resolved", () => {
    expect(canReadPdfPageLimitReference(pdfBlock())).toBe(true);
  });
});

// 16 字节的 PDF 附件，页数超过整份上限。
function pdfBlock(
  source: { path?: string } | undefined = {},
  block: { name?: string } = {},
): ModelFileContentBlock {
  return {
    type: "file",
    mediaType: "application/pdf",
    name: "report.pdf",
    dataUrl: `data:application/pdf;base64,${Buffer.from("%PDF-1.7\nfixture").toString("base64")}`,
    source: { id: "pdf-1", kind: "local_file", pageCount: 12, ...source },
    ...block,
  };
}

function createInputFormat(
  override: Partial<{
    supportsText: boolean;
    supportsImage: boolean;
    supportsVideo: boolean;
    supportsAudio: boolean;
    supportsPdf: boolean;
  }> = {},
) {
  return {
    supportsText: true,
    supportsImage: true,
    supportsVideo: true,
    supportsAudio: false,
    supportsPdf: true,
    ...override,
  };
}

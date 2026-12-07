import {
  modelMessageContentToText,
  type ModelFileContentBlock,
  type ModelInputFormat,
  type ModelMessageContentBlock,
} from "./index.js";
import {
  isPdfPath,
  READ_PDF_MAX_PAGES_PER_REQUEST,
  READ_PDF_NATIVE_MAX_PAGES,
} from "../tools/read-pdf.js";

export type UnsupportedModelInputMediaKind = "image input" | "PDF input" | "video input";

export function isProviderVisibleModelInputMediaBlock(block: ModelMessageContentBlock): boolean {
  return (
    block.type === "image" ||
    isProviderVisiblePdfModelInputBlock(block) ||
    isProviderVisibleVideoModelInputBlock(block)
  );
}

export function isProviderVisiblePdfModelInputBlock(block: ModelMessageContentBlock): boolean {
  return (
    block.type === "file" &&
    block.mediaType.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf" &&
    block.dataUrl !== undefined &&
    // PDF 提取文本为空字符串时，adapter 会回退发送 file-data。
    // 只有非空文本能替代 provider-visible PDF 文件数据。
    (block.text === undefined || block.text.length === 0)
  );
}

export function isProviderVisibleVideoModelInputBlock(block: ModelMessageContentBlock): boolean {
  return (
    (block.type === "video" || block.type === "file") &&
    block.mediaType.toLowerCase().startsWith("video/") &&
    block.dataUrl !== undefined
  );
}

export function getUnsupportedModelInputMediaKind(
  block: ModelMessageContentBlock,
  inputFormat: ModelInputFormat,
): UnsupportedModelInputMediaKind | undefined {
  if (block.type === "image" && !inputFormat.supportsImage) {
    return "image input";
  }
  if (isProviderVisiblePdfModelInputBlock(block) && !inputFormat.supportsPdf) {
    return "PDF input";
  }
  if (isProviderVisibleVideoModelInputBlock(block) && !inputFormat.supportsVideo) {
    return "video input";
  }
  return undefined;
}

export function createUnsupportedModelInputMediaText(
  block: ModelMessageContentBlock,
  unsupportedKind: UnsupportedModelInputMediaKind,
): string {
  const placeholder = modelMessageContentToText([block]) || "[Attached media]";
  return `${placeholder}\n[Media omitted from provider request because the selected model does not support ${unsupportedKind}.]`;
}

/**
 * 用户附件 PDF 的页数超过整份输入上限。页数由附件解析时用 pdfinfo 取得并记在 `source.pageCount`；
 * 没有页数信息的 PDF 块（旧附件、Read 结果、MCP 结果）不超限。
 */
export function isPdfOverWholeInputPageLimit(
  block: ModelMessageContentBlock,
): block is ModelFileContentBlock {
  return (
    block.type === "file" &&
    isProviderVisiblePdfModelInputBlock(block) &&
    (block.source?.pageCount ?? 0) > READ_PDF_NATIVE_MAX_PAGES
  );
}

/**
 * 页数超过整份上限的 PDF 在请求里的引用文字。路径、页数和文件大小都写在这一句里，模型据此用
 * Read 的 `pages` 分页读取。措辞逐字固定，不随模型、语言或页数变化。
 * 路径还没有解析出来时（compact 等不做路径投影的请求，或者没有路径），用附件文件名。
 * 调用方保证页数超过 `READ_PDF_NATIVE_MAX_PAGES`，所以单位永远是复数。
 */
export function createPdfPageLimitReferenceText(block: ModelFileContentBlock): string {
  const pageCount = block.source?.pageCount ?? 0;
  const sizeBytes = base64PayloadByteLength(dataUrlPayload(block.dataUrl ?? ""));
  return (
    `PDF file: ${escapePdfReferenceText(block.source?.path ?? block.name ?? "")} ` +
    `(${pageCount} pages, ${formatPdfReferenceSize(sizeBytes)}). ` +
    "This PDF is too large to read all at once. You MUST use the Read tool with the pages parameter " +
    'to read specific page ranges (e.g., pages: "1-5"). Do NOT call Read without the pages parameter ' +
    "or it will fail. " +
    "Start by reading the first few pages to understand the structure, then read more as needed. " +
    `Maximum ${READ_PDF_MAX_PAGES_PER_REQUEST} pages per request.`
  );
}

/**
 * 页数超限的 PDF 块能否换成引用文字。引用文字要写的路径存在时，它必须是 Read 会按 PDF 处理的路径。
 *
 * 修复原因：附件是不是 PDF 由发送方声明的 kind 或 MIME 决定，Read 却只按 `.pdf` 后缀进 PDF 分支。
 * 路径不以 `.pdf` 结尾时换成引用文字，模型照文字调用 Read 读不到任何页面，而换之前它至少能整份
 * 读到，所以路径存在、又不是 Read 认的 PDF 路径时不能替换（路径与 createPdfPageLimitReferenceText
 * 取同一个字段）。
 *
 * 没有路径时不拦截：compact、目标完成验证和记忆代理不做路径投影，artifact 形态与带 artifact 的
 * 冷恢复 PDF 在这些请求里没有路径，文字里只写附件文件名，Read 读不回。这是已知限制，行为见 spec
 * （message-attachments.md 的“PDF 附件的页数上限”）。
 */
export function canReadPdfPageLimitReference(block: ModelFileContentBlock): boolean {
  const path = block.source?.path;
  return path === undefined || isPdfPath(path);
}

/** base64 正文对应的原始字节数（无需解码）。 */
export function base64PayloadByteLength(payload: string): number {
  // base64 末尾的 padding 不代表内容字节；扣除它，避免上限处的合法媒体被多算 1–2 字节。
  const paddingBytes = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.floor((payload.length * 3) / 4) - paddingBytes;
}

function dataUrlPayload(dataUrl: string): string {
  const commaIndex = dataUrl.indexOf(",");
  return commaIndex < 0 ? "" : dataUrl.slice(commaIndex + 1);
}

/** 文件大小写成 n bytes / x.xKB / x.xMB / x.xGB：保留一位小数，整数值不带 .0。 */
export function formatPdfReferenceSize(bytes: number): string {
  const unit = (value: number, suffix: string) =>
    `${value.toFixed(1).replace(/\.0$/u, "")}${suffix}`;
  const kilobytes = bytes / 1024;
  if (kilobytes < 1) return `${bytes} bytes`;
  if (kilobytes < 1024) return unit(kilobytes, "KB");
  const megabytes = kilobytes / 1024;
  if (megabytes < 1024) return unit(megabytes, "MB");
  return unit(megabytes / 1024, "GB");
}

// 路径里的 < > 写成实体，控制字符和行分隔符写成数字实体，文件名因此不会破坏文字块的结构。
// oxlint-disable-next-line no-control-regex -- 控制字符正是要转义掉的东西。
const PDF_REFERENCE_CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/gu;

function escapePdfReferenceText(value: string): string {
  return value
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(PDF_REFERENCE_CONTROL_CHARACTERS, (character) => `&#${character.charCodeAt(0)};`);
}

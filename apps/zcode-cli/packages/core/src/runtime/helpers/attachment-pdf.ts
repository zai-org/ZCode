import { READ_PDF_NATIVE_MAX_PAGES } from "@zcode/contracts";
import { PdfDocumentPortError, traceContextToLogContext } from "../deps.js";
import type { Logger, PdfDocumentPort, ToolArtifactStorePort, TraceContext } from "../deps.js";
import { base64PayloadByteLength, isStrictBase64Payload } from "./attachment-data-url.js";

export const PDF_INPUT_MAX_BYTES = 20 * 1024 * 1024;

export type PdfAttachmentPageCountOptions = {
  abortSignal?: AbortSignal;
  /** 附件在这批输入里的序号，只进日志。 */
  attachmentIndex?: number;
  artifactStore?: ToolArtifactStorePort;
  logger?: Logger;
  pdfDocumentPort?: PdfDocumentPort;
  traceContext: TraceContext;
};

export type PdfAttachmentPageCountTarget =
  | { kind: "local_path"; filePath: string }
  | { kind: "artifact"; uri: string };

/**
 * 附件 PDF 的页数，供请求前判断能否整份发送，来源与 Read 工具相同（pdfinfo）。
 *
 * 取不到时返回 undefined，调用方照常整份发送。原因：页数上限是附加约束，未配置端口、
 * pdfinfo 缺失或对加密/损坏文件失败，都不能让此前可发送的 PDF 附件失败。取消按取消上抛，
 * 交给 turn 结束当前轮。
 */
export async function readPdfAttachmentPageCount(
  target: PdfAttachmentPageCountTarget,
  options: PdfAttachmentPageCountOptions,
): Promise<number | undefined> {
  // 没配置端口就没有这项能力，是配置而不是故障，不留日志。
  if (!options.pdfDocumentPort) return undefined;
  const filePath = await resolvePdfPageCountFile(target, options);
  if (filePath === undefined) return undefined;
  try {
    const pageCount = await options.pdfDocumentPort.getPageCount(
      { filePath, trace: options.traceContext },
      { signal: options.abortSignal },
    );
    if (pageCount !== undefined && Number.isSafeInteger(pageCount) && pageCount > 0) {
      logPdfPageLimitExceeded(options, target.kind, pageCount);
      return pageCount;
    }
    // 没装 Poppler 时 pdfinfo 找不到，页数上限因此不生效，这一条必须留痕。
    logPdfPageCountUnavailable(options, target.kind, "pdfinfo");
    return undefined;
  } catch (error) {
    if (isPdfPageCountCancelled(error, options.abortSignal)) throw error;
    logPdfPageCountUnavailable(options, target.kind, "pdfinfo", error);
    return undefined;
  }
}

/** 页数未知时不写 pageCount 字段，而不是写成 undefined。 */
export function pdfPageCountField(pageCount: number | undefined): { pageCount?: number } {
  return pageCount === undefined ? {} : { pageCount };
}

// 取消用错误类型判定，与 Read 工具一致：端口报 cancelled 就是取消，不看信号当时是否已中止。
function isPdfPageCountCancelled(error: unknown, abortSignal: AbortSignal | undefined): boolean {
  return error instanceof PdfDocumentPortError
    ? error.code === "cancelled"
    : Boolean(abortSignal?.aborted);
}

/**
 * artifact 形态的 PDF 没有磁盘路径，先物化派生路径再取页数。物化不出路径（该 MIME 不受支持、
 * artifact 读失败）同样按页数未知处理：真正的 artifact 故障仍由请求前的路径投影按既有规则
 * 明确失败，这里不提前失败。store 没有 ensureMediaAttachmentPath 是配置形态，不留日志。
 */
async function resolvePdfPageCountFile(
  target: PdfAttachmentPageCountTarget,
  options: PdfAttachmentPageCountOptions,
): Promise<string | undefined> {
  if (target.kind === "local_path") return target.filePath;
  const artifactStore = options.artifactStore;
  if (!artifactStore?.ensureMediaAttachmentPath) return undefined;
  try {
    const result = await artifactStore.ensureMediaAttachmentPath({
      mediaType: "application/pdf",
      uri: target.uri,
    });
    if (result.status === "ready" && result.path.trim()) return result.path;
    logPdfPageCountUnavailable(options, target.kind, "ensure_path");
    return undefined;
  } catch (error) {
    if (isPdfPageCountCancelled(error, options.abortSignal)) throw error;
    logPdfPageCountUnavailable(options, target.kind, "ensure_path", error);
    return undefined;
  }
}

// 日志只用 kind 和附件序号定位附件，不主动带附件的路径。error 是错误原因原文：artifact 故障时
// adapter 的文案里会带 artifact URI。
function logPdfPageCountUnavailable(
  options: PdfAttachmentPageCountOptions,
  kind: PdfAttachmentPageCountTarget["kind"],
  stage: "pdfinfo" | "ensure_path",
  error?: unknown,
): void {
  options.logger?.warn("PDF attachment page count unavailable; the PDF will be sent whole", {
    ...traceContextToLogContext(options.traceContext),
    attachmentIndex: options.attachmentIndex,
    error: error === undefined ? undefined : error instanceof Error ? error.message : String(error),
    event: "turn.attachment.pdf_page_count_unavailable",
    kind,
    module: "core.runtime",
    stage,
  });
}

// 超过页数上限的 PDF 不再整份发给模型，是用户能感知的行为变化，出问题时要在生产日志里看得到。
// 页数和每次请求的替换计数都是 debug 级，生产不输出。页数只在解析时取一次，所以每个附件只记一条。
function logPdfPageLimitExceeded(
  options: PdfAttachmentPageCountOptions,
  kind: PdfAttachmentPageCountTarget["kind"],
  pageCount: number,
): void {
  if (pageCount <= READ_PDF_NATIVE_MAX_PAGES) return;
  options.logger?.info("PDF attachment exceeds the whole-input page limit", {
    ...traceContextToLogContext(options.traceContext),
    attachmentIndex: options.attachmentIndex,
    event: "turn.attachment.pdf_page_limit_exceeded",
    kind,
    limit: READ_PDF_NATIVE_MAX_PAGES,
    module: "core.runtime",
    pageCount,
  });
}

export function parseInlinePdfDataUrl(
  dataUrl: string,
): { mediaType: "application/pdf"; sizeBytes: number; bytes: Buffer } | undefined {
  const commaIndex = dataUrl.indexOf(",");
  if (dataUrl.slice(0, "data:".length).toLowerCase() !== "data:" || commaIndex < 0) {
    return undefined;
  }
  const headerParts = dataUrl.slice("data:".length, commaIndex).split(";");
  const mediaType = headerParts.shift()?.trim().toLowerCase();
  const payload = dataUrl.slice(commaIndex + 1);
  if (
    mediaType !== "application/pdf" ||
    headerParts.at(-1)?.trim().toLowerCase() !== "base64" ||
    !isStrictBase64Payload(payload)
  ) {
    return undefined;
  }
  const bytes = Buffer.from(payload, "base64");
  if (!isPdfBytes(bytes)) return undefined;
  return {
    mediaType: "application/pdf",
    sizeBytes: base64PayloadByteLength(payload),
    bytes,
  };
}

export function isPdfBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

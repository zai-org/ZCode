import {
  canReadPdfPageLimitReference,
  createPdfPageLimitReferenceText,
  createUnsupportedModelInputMediaText,
  getUnsupportedModelInputMediaKind,
  isPdfOverWholeInputPageLimit,
  isProviderVisibleModelInputMediaBlock,
  isProviderVisiblePdfModelInputBlock,
  isProviderVisibleVideoModelInputBlock,
  modelReadsPdfPages,
  traceContextToLogContext,
} from "../deps.js";
import type {
  Logger,
  ModelInputFormat,
  ModelInputMessage,
  ModelMessageContentBlock,
  TraceContext,
} from "../deps.js";
import {
  officialCuaImageRefIndexesForUnavailableMedia,
  officialCuaRasterUnavailableBlock,
} from "./official-cua-media.js";

export interface MediaCapabilityProjection {
  messages: ModelInputMessage[];
  omittedImageCount: number;
  omittedMediaCount: number;
  omittedPdfCount: number;
  /** 因页数超过整份输入上限而换成引用文字的 PDF 块数，已计入 omittedPdfCount。 */
  omittedPdfPageLimitCount: number;
  omittedVideoCount: number;
  retainedMediaCount: number;
}

/** 本请求中媒体块被换成说明文字的原因。 */
type MediaOmission =
  | { kind: "unsupported"; text: string }
  | { kind: "pdf_page_limit"; text: string };

/**
 * 这个 PDF 块在本次请求里会被换成引用文字。路径写在文字里，所以路径投影不再为它追加路径行。
 *
 * 修复原因：这里原来只看页数和模型能力。附件类型来自发送方声明，Read 却只对 `.pdf` 后缀的路径进
 * PDF 分支，路径不以 `.pdf` 结尾时（例如声明为 PDF 的 report.bin）换成引用文字，模型照文字调用 Read
 * 读不到任何页面，而换之前它至少能整份读到。现在引用路径不是 Read 认的 PDF 路径就不替换，照常
 * 整份发送。
 */
export function isPdfPageLimitReference(
  block: ModelMessageContentBlock,
  inputFormat: ModelInputFormat,
): block is Extract<ModelMessageContentBlock, { type: "file" }> {
  return (
    isPdfOverWholeInputPageLimit(block) &&
    modelReadsPdfPages(inputFormat) &&
    canReadPdfPageLimitReference(block)
  );
}

export function projectMessagesForInputFormat(
  messages: ModelInputMessage[],
  inputFormat: ModelInputFormat,
): MediaCapabilityProjection {
  if (
    inputFormat.supportsImage &&
    inputFormat.supportsPdf &&
    inputFormat.supportsVideo &&
    !messages.some(hasPdfOverPageLimit)
  ) {
    return {
      messages,
      omittedImageCount: 0,
      omittedMediaCount: 0,
      omittedPdfCount: 0,
      omittedPdfPageLimitCount: 0,
      omittedVideoCount: 0,
      retainedMediaCount: countProviderVisibleMedia(messages),
    };
  }

  let omittedOtherMediaCount = 0;
  let omittedImageCount = 0;
  let omittedPdfCount = 0;
  let omittedPdfPageLimitCount = 0;
  let omittedVideoCount = 0;
  let retainedMediaCount = 0;
  let changed = false;

  const projectedMessages = messages.map((message) => {
    if (!Array.isArray(message.content)) {
      return message;
    }

    let messageChanged = false;
    const unavailableMediaIndexes = new Set<number>();
    message.content.forEach((block, index) => {
      if (mediaOmission(block, inputFormat)) unavailableMediaIndexes.add(index);
    });
    const imageRefIndexes = officialCuaImageRefIndexesForUnavailableMedia(
      message.content,
      unavailableMediaIndexes,
    );
    const content = message.content.map((block, index) => {
      if (imageRefIndexes.has(index)) {
        messageChanged = true;
        changed = true;
        return { type: "text" as const, text: "" };
      }
      const omission = mediaOmission(block, inputFormat);
      if (!omission) {
        if (isProviderVisibleModelInputMediaBlock(block)) retainedMediaCount++;
        return cloneContentBlock(block);
      }

      messageChanged = true;
      changed = true;
      if (block.type === "image") omittedImageCount++;
      else if (isProviderVisiblePdfModelInputBlock(block)) {
        omittedPdfCount++;
        if (omission.kind === "pdf_page_limit") omittedPdfPageLimitCount++;
      } else if (isProviderVisibleVideoModelInputBlock(block)) omittedVideoCount++;
      else omittedOtherMediaCount++;
      return imageRefIndexes.has(index + 1)
        ? officialCuaRasterUnavailableBlock()
        : { type: "text" as const, text: omission.text };
    });

    if (!messageChanged) {
      return message;
    }

    return {
      ...message,
      cacheControl: message.cacheControl ? { ...message.cacheControl } : undefined,
      content,
      toolCalls: message.toolCalls?.map((toolCall) => ({ ...toolCall })),
    };
  });

  const omittedMediaCount =
    omittedImageCount + omittedPdfCount + omittedVideoCount + omittedOtherMediaCount;
  return {
    messages: changed ? projectedMessages : messages,
    omittedImageCount,
    omittedMediaCount,
    omittedPdfCount,
    omittedPdfPageLimitCount,
    omittedVideoCount,
    retainedMediaCount,
  };
}

export function logMediaCapabilityProjection(
  logger: Logger | undefined,
  traceContext: TraceContext,
  projection: MediaCapabilityProjection,
  options: { event: string; message: string; model: string },
): void {
  if (projection.omittedMediaCount === 0) return;
  logger?.debug(options.message, {
    ...traceContextToLogContext(traceContext),
    event: options.event,
    model: options.model,
    module: "core.runtime",
    omittedImageCount: projection.omittedImageCount,
    omittedMediaCount: projection.omittedMediaCount,
    omittedPdfCount: projection.omittedPdfCount,
    omittedPdfPageLimitCount: projection.omittedPdfPageLimitCount,
    omittedVideoCount: projection.omittedVideoCount,
    retainedMediaCount: projection.retainedMediaCount,
    status: "completed",
  });
}

function mediaOmission(
  block: ModelMessageContentBlock,
  inputFormat: ModelInputFormat,
): MediaOmission | undefined {
  const unsupportedKind = getUnsupportedModelInputMediaKind(block, inputFormat);
  if (unsupportedKind) {
    return {
      kind: "unsupported",
      text: createUnsupportedModelInputMediaText(block, unsupportedKind),
    };
  }
  // 页数上限只在模型确实能按页读时生效（规则与 Read 工具共用）。显式不支持图片的模型保持
  // 整份发送，否则引用文字会把模型引到一条必然失败的 Read 调用上。
  if (isPdfPageLimitReference(block, inputFormat)) {
    return { kind: "pdf_page_limit", text: createPdfPageLimitReferenceText(block) };
  }
  return undefined;
}

function hasPdfOverPageLimit(message: ModelInputMessage): boolean {
  return Array.isArray(message.content) && message.content.some(isPdfOverWholeInputPageLimit);
}

function countProviderVisibleMedia(messages: ModelInputMessage[]): number {
  return messages.reduce((count, message) => {
    if (!Array.isArray(message.content)) return count;
    return count + message.content.filter(isProviderVisibleModelInputMediaBlock).length;
  }, 0);
}

function cloneContentBlock(block: ModelMessageContentBlock): ModelMessageContentBlock {
  switch (block.type) {
    case "image":
    case "video":
    case "file":
      return { ...block, source: block.source ? { ...block.source } : undefined };
    case "text":
    case "reasoning":
    case "tool_reference":
    case "resource_link":
      return { ...block };
  }
}

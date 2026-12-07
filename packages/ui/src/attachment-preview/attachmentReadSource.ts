import type { FileTextSlice } from "@zcode/shared";
import { encodeBytesToBase64 } from "@/hooks/useWorkflowRunArtifactBytes.js";
import { logger } from "@/logger.js";
import type { PreviewPaneReadSource } from "@/PreviewPane.js";

/**
 * 附件的「文件读取来源」：把附件字节适配成 PreviewPane 需要的读取接口
 * （docs/ui/chat-file-attachments.md「附件预览落点」）。
 *
 * ```text
 * 已发送附件 ── attachment/read(session, ref, row target, 序号) ─┐
 * 输入框附件 ── tab 持有的 Blob（size / slice）──────────────────┼─> AttachmentByteReader
 * 编辑态本地视频 ── 已授权的 zcode-media URL ────────────────────┘        │
 *                                                                          v
 * 只有本机路径的输入框附件 ── 本机 host 的 fileService ────────> PreviewPaneReadSource ─> PreviewPane
 * ```
 *
 * PreviewPane 每次读取都按 path 调用；附件来源只有一个文件，path 只用于判定渲染器与显示。
 */
export interface AttachmentByteReader {
  /** 附件总字节数；拿不到（如只有播放 URL）时返回 null。 */
  size(): Promise<number | null>;
  /** 读取 [offset, offset + length) 的原始字节，越过末尾时返回短数组。 */
  readRange(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
  /** 读取完整字节；Office 与旧通道兼容读取用。 */
  readAll(): Promise<{ bytes: Uint8Array<ArrayBuffer>; mediaType: string }>;
  /** 视频播放地址；创建的 objectUrl 由调用方登记，卸载时 revoke。 */
  mediaUrl(): Promise<string>;
}

/** 与 service 层判定二进制文件的取样长度同量级；附件只用来决定是否按文本显示。 */
const BINARY_SNIFF_BYTES = 8 * 1024;

function isProbablyBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function createAttachmentFileService(
  reader: AttachmentByteReader,
): PreviewPaneReadSource["fileService"] {
  const readText = async (params: {
    path: string;
    offset?: number;
    length?: number;
  }): Promise<FileTextSlice> => {
    const totalBytes = (await reader.size()) ?? 0;
    const offset = Math.max(0, Math.trunc(params.offset ?? 0));
    const length = Math.max(0, Math.min(params.length ?? totalBytes, totalBytes - offset));
    const bytes = length > 0 ? await reader.readRange(offset, length) : new Uint8Array(0);
    const isBinary = isProbablyBinary(bytes);
    return {
      path: params.path,
      content: isBinary ? "" : new TextDecoder().decode(bytes),
      offset,
      bytesRead: bytes.byteLength,
      totalBytes,
      truncated: offset + bytes.byteLength < totalBytes,
      isBinary,
    };
  };
  return {
    stat: async ({ path }) => {
      const size = await reader.size();
      return { path, type: "file", ...(size === null ? {} : { size }) };
    },
    readTextFile: readText,
    readFileRange: async ({ offset, length }) => reader.readRange(offset, length),
    readMediaPreview: async ({ path }) => {
      const { bytes, mediaType } = await reader.readAll();
      return {
        path,
        mediaType,
        dataBase64: encodeBytesToBase64(bytes),
        totalBytes: bytes.byteLength,
      };
    },
    readBinaryPreview: async ({ path }) => {
      const { bytes } = await reader.readAll();
      return { path, dataBase64: encodeBytesToBase64(bytes), totalBytes: bytes.byteLength };
    },
  };
}

export function createAttachmentByteReadSource(
  reader: AttachmentByteReader,
  mediaType: string,
): PreviewPaneReadSource {
  return {
    fileService: createAttachmentFileService(reader),
    mediaPreviewService: {
      prepare: async ({ path }) => {
        const url = await reader.mediaUrl();
        // Bug 原因：这里曾为填 size 去查附件总字节数。已发送附件的 size 走 attachment/read，Agent
        // 会把整个文件读进内存，超过预览上限的大视频（Desktop 本可按本机路径直接播放）因此被拒，
        // tab 显示「无法预览」。PreviewPane 播放只用 url，不读 size，所以不再查询。
        return { kind: "local-url", mediaType, path, size: 0, url };
      },
    },
  };
}

/** 输入框附件：tab 持有的 Blob。 */
export function createBlobAttachmentReader(options: {
  blob: Blob;
  mediaType: string;
  signal: AbortSignal;
  trackObjectUrl: (url: string) => void;
}): AttachmentByteReader {
  const { blob, signal } = options;
  let objectUrl: string | null = null;
  return {
    size: async () => blob.size,
    readRange: async (offset, length) => {
      const buffer = await blob.slice(offset, offset + length).arrayBuffer();
      signal.throwIfAborted();
      return new Uint8Array(buffer);
    },
    readAll: async () => {
      const buffer = await blob.arrayBuffer();
      signal.throwIfAborted();
      return { bytes: new Uint8Array(buffer), mediaType: blob.type || options.mediaType };
    },
    mediaUrl: async () => {
      signal.throwIfAborted();
      if (!objectUrl) {
        objectUrl = URL.createObjectURL(blob);
        options.trackObjectUrl(objectUrl);
      }
      return objectUrl;
    },
  };
}

/** 编辑态 session-owned 的 Desktop 本地视频：只有已授权的播放 URL，没有字节读取。 */
export function createUrlAttachmentReader(url: string): AttachmentByteReader {
  const unsupported = () => Promise.reject(new Error("attachment url source only supports media"));
  return {
    size: async () => null,
    readRange: unsupported,
    readAll: unsupported,
    mediaUrl: async () => url,
  };
}

interface SentAttachmentReadParams {
  sessionId: string;
  ref: string;
  target?: { rowId: number; entityId: string };
  attachmentIndex?: number;
  signal: AbortSignal;
}

interface SentAttachmentRange {
  bytes: Uint8Array;
  mediaType: string;
  totalBytes: number;
  nextOffset: number | null;
}

/** 已发送附件：沿用原消息行的授权读取（精确 session + ref，新 row 再带稳定 target 与原始序号）。 */
export function createSentAttachmentReader(options: {
  params: SentAttachmentReadParams;
  mediaType: string;
  chunkMaxBytes: number;
  attachmentRead: (
    params: SentAttachmentReadParams & { mediaType: string },
  ) => Promise<{ bytes: Uint8Array; mediaType: string } | { url: string; mediaType: string }>;
  attachmentReadRange: (
    params: SentAttachmentReadParams & { offset: number; limit: number },
  ) => Promise<SentAttachmentRange>;
  trackObjectUrl: (url: string) => void;
}): AttachmentByteReader {
  const { params, chunkMaxBytes } = options;
  let sizePromise: Promise<number> | null = null;
  let fullPromise: Promise<{ bytes: Uint8Array<ArrayBuffer>; mediaType: string }> | null = null;
  let mediaUrlPromise: Promise<string> | null = null;
  const size = () => {
    sizePromise ??= options
      .attachmentReadRange({ ...params, offset: 0, limit: 1 })
      .then((result) => result.totalBytes);
    return sizePromise;
  };
  const readFull = () => {
    fullPromise ??= options
      .attachmentRead({ ...params, mediaType: options.mediaType })
      .then((result) => {
        if ("url" in result) throw new Error("attachment read returned a playback url");
        return { bytes: Uint8Array.from(result.bytes), mediaType: result.mediaType };
      });
    return fullPromise;
  };
  return {
    size,
    readRange: async (offset, length) => {
      const end = Math.min(offset + length, await size());
      const chunks: Uint8Array[] = [];
      let cursor = offset;
      while (cursor < end) {
        // 单次协议读取不超过 chunk 上限；PDF/PPTX 的分段请求可能更大，这里拆开拼回。
        const result = await options.attachmentReadRange({
          ...params,
          offset: cursor,
          limit: Math.min(end - cursor, chunkMaxBytes),
        });
        if (result.bytes.byteLength === 0) break;
        chunks.push(result.bytes);
        cursor += result.bytes.byteLength;
        if (result.nextOffset === null) break;
      }
      const bytes = new Uint8Array(cursor - offset);
      let position = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, position);
        position += chunk.byteLength;
      }
      return bytes;
    },
    readAll: readFull,
    mediaUrl: () => {
      mediaUrlPromise ??= options
        .attachmentRead({ ...params, mediaType: options.mediaType })
        .then((result) => {
          // Desktop 本地视频返回已授权的自定义协议 URL，不是 Blob，不能 revoke。
          if ("url" in result) return result.url;
          const url = URL.createObjectURL(
            new Blob([Uint8Array.from(result.bytes)], { type: result.mediaType }),
          );
          options.trackObjectUrl(url);
          return url;
        });
      return mediaUrlPromise;
    },
  };
}

/** 只有本机路径的输入框附件：路径来自本机文件选择器，经本机 host 的文件服务读取。 */
export function createLocalPathReadSource(services: {
  fileService: PreviewPaneReadSource["fileService"];
  mediaPreviewService: PreviewPaneReadSource["mediaPreviewService"];
}): PreviewPaneReadSource {
  const { fileService, mediaPreviewService } = services;
  return {
    fileService: {
      stat: (params) => fileService.stat(params),
      readTextFile: (params) => fileService.readTextFile(params),
      readFileRange: (params) => fileService.readFileRange(params),
      readMediaPreview: (params) => fileService.readMediaPreview(params),
      readBinaryPreview: (params) => fileService.readBinaryPreview(params),
    },
    mediaPreviewService,
  };
}

/**
 * 读取失败统一显示「附件已无法预览」：PreviewPane 对非「文件不存在」的错误会原样显示
 * message，附件读取的错误是协议故障码（如 fault.attachment.previewRefNotAuthorized），
 * 不能直接给用户看。原始错误写日志，便于排查。卸载导致的取消原样抛出，不打日志。
 */
export function withAttachmentReadErrors(
  source: PreviewPaneReadSource,
  options: { unavailableMessage: string; signal: AbortSignal; logContext: Record<string, string> },
): PreviewPaneReadSource {
  const guard =
    <P, R>(operation: string, call: (params: P) => Promise<R>) =>
    async (params: P): Promise<R> => {
      options.signal.throwIfAborted();
      try {
        const result = await call(params);
        options.signal.throwIfAborted();
        return result;
      } catch (error) {
        if (options.signal.aborted) throw error;
        logger.warn("[attachment-preview] 读取附件失败", {
          ...options.logContext,
          operation,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new Error(options.unavailableMessage, { cause: error });
      }
    };
  const { fileService, mediaPreviewService } = source;
  return {
    fileService: {
      stat: guard("stat", (params) => fileService.stat(params)),
      readTextFile: guard("readTextFile", (params) => fileService.readTextFile(params)),
      readFileRange: guard("readFileRange", (params) => fileService.readFileRange(params)),
      readMediaPreview: guard("readMediaPreview", (params) => fileService.readMediaPreview(params)),
      readBinaryPreview: guard("readBinaryPreview", (params) =>
        fileService.readBinaryPreview(params),
      ),
    },
    mediaPreviewService: mediaPreviewService
      ? {
          prepare: guard("prepareMedia", (params) => mediaPreviewService.prepare(params)),
          ...(mediaPreviewService.refreshPlaybackUrl
            ? {
                refreshPlaybackUrl: (params: { previewId: string }) =>
                  mediaPreviewService.refreshPlaybackUrl!(params),
              }
            : {}),
          ...(mediaPreviewService.release
            ? {
                release: (params: { previewId: string }) => mediaPreviewService.release!(params),
              }
            : {}),
        }
      : null,
  };
}

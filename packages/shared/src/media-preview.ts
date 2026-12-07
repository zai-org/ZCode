/** Assistant/workspace media preview formats shared by renderer and Host. */
export type MediaPreviewKind = "audio" | "video";

export interface MediaPreviewFormat {
  extension: string;
  kind: MediaPreviewKind;
  mediaType: string;
}

export const MEDIA_PREVIEW_FORMATS: readonly MediaPreviewFormat[] = [
  { extension: ".mp4", kind: "video", mediaType: "video/mp4" },
  { extension: ".mov", kind: "video", mediaType: "video/quicktime" },
  { extension: ".webm", kind: "video", mediaType: "video/webm" },
  { extension: ".m4v", kind: "video", mediaType: "video/x-m4v" },
  { extension: ".mp3", kind: "audio", mediaType: "audio/mpeg" },
  { extension: ".wav", kind: "audio", mediaType: "audio/wav" },
  { extension: ".m4a", kind: "audio", mediaType: "audio/mp4" },
  { extension: ".ogg", kind: "audio", mediaType: "audio/ogg" },
  { extension: ".opus", kind: "audio", mediaType: "audio/opus" },
  { extension: ".flac", kind: "audio", mediaType: "audio/flac" },
  { extension: ".weba", kind: "audio", mediaType: "audio/webm" },
];

export function getMediaPreviewFormat(path: string): MediaPreviewFormat | null {
  const normalizedPath = path.replace(/\\/g, "/").toLowerCase();
  return MEDIA_PREVIEW_FORMATS.find(({ extension }) => normalizedPath.endsWith(extension)) ?? null;
}

/**
 * 文本类附件判定：App 预览入口与 Agent `attachment/read` 预览授权共用这一份规则，
 * 避免两侧白名单漂移（见 docs/ui/chat-file-attachments.md「附件预览落点」）。
 */
const TEXT_LIKE_ATTACHMENT_EXTENSION =
  /\.(cjs|conf|cpp|cs|css|csv|go|h|hpp|html|ini|java|js|json|jsx|log|md|mjs|py|rs|sh|sql|toml|ts|tsx|txt|xml|yaml|yml)$/iu;

const TEXT_LIKE_APPLICATION_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/javascript",
  "application/x-sh",
  "application/sql",
  "application/toml",
]);

/** 只按 mime 判定文本类；Agent 读取后的二次类型校验拿不到文件名时用它。 */
export function isTextLikeMimeType(mimeType: string): boolean {
  const mime = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mime.startsWith("text/") || TEXT_LIKE_APPLICATION_MIME_TYPES.has(mime);
}

export function isTextLikeAttachmentFile(fileName: string, mimeType: string): boolean {
  return isTextLikeMimeType(mimeType) || TEXT_LIKE_ATTACHMENT_EXTENSION.test(fileName);
}

/**
 * Agent 读回附件字节后的二次类型校验：读回类型与授权时记录的 mime 必须同属文本类。
 * 文本附件落库时 mime 可能被归一成 text/plain，所以不要求两者完全相等；
 * 扩展名识别的文本（mime 为 application/octet-stream）读回也只能是 octet-stream。
 */
export function isTextLikePreviewPayload(
  resultMimeType: string,
  requestedMimeType: string,
): boolean {
  const normalize = (value: string) => value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const result = normalize(resultMimeType);
  const requested = normalize(requestedMimeType);
  const octet = "application/octet-stream";
  if (result === octet) return requested === octet;
  return isTextLikeMimeType(result) && (isTextLikeMimeType(requested) || requested === octet);
}

/**
 * Office 与 PPTX 附件：右侧文件预览（PreviewPane）按扩展名选渲染器，所以可预览判定只认扩展名；
 * 范围与 PreviewPane 的 getOfficeFilePreviewKind / isPptxPreviewPath 一致（旧版 .doc 不支持）。
 */
const OFFICE_ATTACHMENT_EXTENSION = /\.(docx|xls|xlsm|xlsx|pptx)$/iu;

const OFFICE_MIME_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.ms-excel",
  "application/vnd.ms-excel.sheet.macroenabled.12",
]);

function normalizeMimeType(value: string): string {
  return value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** 只按 mime 判定 Office 类型；协议 schema 与读回校验拿不到文件名时用它。 */
export function isOfficeMimeType(mimeType: string): boolean {
  return OFFICE_MIME_TYPES.has(normalizeMimeType(mimeType));
}

/**
 * Agent 读回 Office 附件后的二次类型校验：读回类型必须是 Office，且授权时记录的 mime 是 Office
 * 或 octet-stream（桌面文件选择器加入的 docx 等按扩展名推断不出 mime）。读回 octet-stream 的情况
 * 已由 isTextLikePreviewPayload 覆盖（要求两侧都是 octet-stream）。
 */
export function isOfficePreviewPayload(resultMimeType: string, requestedMimeType: string): boolean {
  const requested = normalizeMimeType(requestedMimeType);
  return (
    isOfficeMimeType(resultMimeType) &&
    (isOfficeMimeType(requested) || requested === "application/octet-stream")
  );
}

export type AttachmentSidePanePreviewKind = "text" | "pdf" | "video" | "office";

/**
 * 附件能否在右侧面板文件预览里打开（docs/ui/chat-file-attachments.md「附件预览落点」）。
 * App 的可点判定与 Agent `attachment/read` 精确授权共用这一份，避免两侧白名单漂移。
 * 图片走大图预览，返回 null；其它 PreviewPane 不支持的格式（zip、旧版 doc 等）也返回 null。
 */
export function resolveAttachmentSidePanePreviewKind(
  fileName: string,
  mimeType: string,
): AttachmentSidePanePreviewKind | null {
  const mime = normalizeMimeType(mimeType);
  if (mime.startsWith("image/")) return null;
  if (mime === "application/pdf" || /\.pdf$/iu.test(fileName)) return "pdf";
  if (mime.startsWith("video/")) return "video";
  if (OFFICE_ATTACHMENT_EXTENSION.test(fileName)) return "office";
  return isTextLikeAttachmentFile(fileName, mime) ? "text" : null;
}

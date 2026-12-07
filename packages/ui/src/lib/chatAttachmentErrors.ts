class OversizedInlineAttachmentError extends Error {
  readonly filename: string;
  readonly maxSizeBytes: number;
  readonly sizeBytes: number;

  constructor(
    name: string,
    message: string,
    options: { filename: string; maxSizeBytes: number; sizeBytes: number },
  ) {
    super(message);
    this.name = name;
    this.filename = options.filename;
    this.maxSizeBytes = options.maxSizeBytes;
    this.sizeBytes = options.sizeBytes;
  }
}

export class OversizedInlineImageAttachmentError extends OversizedInlineAttachmentError {
  constructor(options: { filename: string; maxSizeBytes: number; sizeBytes: number }) {
    super("OversizedInlineImageAttachmentError", "oversized-inline-image-attachment", options);
  }
}

export class OversizedInlineVideoAttachmentError extends OversizedInlineAttachmentError {
  constructor(options: { filename: string; maxSizeBytes: number; sizeBytes: number }) {
    super("OversizedInlineVideoAttachmentError", "oversized-inline-video-attachment", options);
  }
}

export class OversizedInlinePdfAttachmentError extends OversizedInlineAttachmentError {
  constructor(options: { filename: string; maxSizeBytes: number; sizeBytes: number }) {
    super("OversizedInlinePdfAttachmentError", "oversized-inline-pdf-attachment", options);
  }
}

export class MissingInlinePdfContentError extends Error {
  readonly filename: string;
  readonly sizeBytes: number;

  constructor(options: { filename: string; sizeBytes: number }) {
    super("missing-inline-pdf-content");
    this.name = "MissingInlinePdfContentError";
    this.filename = options.filename;
    this.sizeBytes = options.sizeBytes;
  }
}

export class MissingInlineImageContentError extends Error {
  readonly filename: string;
  readonly sizeBytes: number;

  constructor(options: { filename: string; sizeBytes: number }) {
    super("missing-inline-image-content");
    this.name = "MissingInlineImageContentError";
    this.filename = options.filename;
    this.sizeBytes = options.sizeBytes;
  }
}

/** 附件内容读不出来的几种原因；UI 层按 reason 选文案。 */
export type UnreadableAttachmentReason = "missingContent" | "malformedData" | "readFailed";

/**
 * 附件读取/上传拿不到可用内容。
 *
 * Bug 原因：这几处原来直接 `throw new Error("附件缺少可读取内容")` 等中文，UI 层的 catch 把
 * `error.message` 原样放进上传失败提示，英文和其它语言界面都会看到中文。
 * 现在只抛结构化原因，文案由 UI 层按当前 locale 格式化（与上面超限错误同一约定）。
 */
export class UnreadableAttachmentError extends Error {
  readonly reason: UnreadableAttachmentReason;
  readonly filename: string;

  constructor(options: { reason: UnreadableAttachmentReason; filename: string; cause?: unknown }) {
    super(`unreadable-attachment:${options.reason}`, { cause: options.cause });
    this.name = "UnreadableAttachmentError";
    this.reason = options.reason;
    this.filename = options.filename;
  }
}

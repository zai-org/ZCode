// ============================================================
// Read PDF Contract
// ============================================================

export const READ_PDF_NATIVE_MAX_INPUT_BYTES = 20 * 1024 * 1024;
export const READ_PDF_EXTRACT_MAX_INPUT_BYTES = 100 * 1024 * 1024;
export const READ_PDF_NATIVE_MAX_PAGES = 10;
export const READ_PDF_MAX_PAGES_PER_REQUEST = 20;
export const READ_PDF_INFO_TIMEOUT_MS = 10_000;
export const READ_PDF_AVAILABILITY_TIMEOUT_MS = 5_000;
export const READ_PDF_RENDER_TIMEOUT_MS = 120_000;
export const READ_PDF_PAGES_DESCRIPTION =
  'Page range for PDF files (e.g., "1-5", "3", "10-20"). Only applicable to PDF files. Maximum 20 pages per request.';

export const ReadErrorCode = {
  BINARY_FILE: 4,
  PDF_INVALID_PAGES: 7,
  PDF_PAGE_RANGE_TOO_LARGE: 8,
  DEVICE_FILE: 9,
  PDF_PAGES_IMAGES_UNSUPPORTED: 10,
  PDF_CONFIGURATION_ERROR: 11,
  PDF_INVALID: 12,
  PDF_TOO_LARGE: 13,
  PDF_TOO_MANY_PAGES: 14,
  PDF_TIMEOUT: 15,
  PDF_PASSWORD_PROTECTED: 16,
  PDF_PAGE_OUT_OF_RANGE: 17,
  PDF_PERMISSION_DENIED: 18,
  PDF_IO_ERROR: 19,
  PDF_PROCESS_FAILED: 20,
} as const;

export type ReadErrorCode = (typeof ReadErrorCode)[keyof typeof ReadErrorCode];

export interface ReadPdfPageRange {
  firstPage: number;
  lastPage: number;
}

export interface ReadPdfPagesValidationFailure {
  errorCode: typeof ReadErrorCode.PDF_INVALID_PAGES | typeof ReadErrorCode.PDF_PAGE_RANGE_TOO_LARGE;
  message: string;
}

export function parseReadPdfPageRange(value: string): ReadPdfPageRange | undefined {
  const normalized = value.trim();
  if (/^\d+-$/u.test(normalized)) {
    const firstPage = Number(normalized.slice(0, -1));
    return Number.isSafeInteger(firstPage) && firstPage >= 1
      ? { firstPage, lastPage: Number.POSITIVE_INFINITY }
      : undefined;
  }
  const match = /^(\d+)(?:-(\d+))?$/u.exec(normalized);
  if (!match) return undefined;
  const firstPage = Number(match[1]);
  const lastPage = Number(match[2] ?? match[1]);
  if (
    !Number.isSafeInteger(firstPage) ||
    !Number.isSafeInteger(lastPage) ||
    firstPage < 1 ||
    lastPage < firstPage
  ) {
    return undefined;
  }
  return { firstPage, lastPage };
}

function readPdfPageCount(range: ReadPdfPageRange): number {
  return range.lastPage === Number.POSITIVE_INFINITY
    ? READ_PDF_MAX_PAGES_PER_REQUEST + 1
    : range.lastPage - range.firstPage + 1;
}

/**
 * `pages` 语法错误的文字；validateInput 与 handler 分页提取共用（01-read.md）。只接受单页、闭区间与开放尾区间，
 * 所以写明“不是列表”：模型常把多段页码写成 `1,3`。
 */
export function formatInvalidReadPdfPagesMessage(pages: string): string {
  return `Invalid pages parameter: "${pages}". Give one page ("3") or one range ("1-5"), not a list. To read several pages or ranges, read each one separately. Pages are 1-indexed.`;
}

/** Read 的 `pages` 把页面渲染成图片，显式不支持图片输入的模型用不了 `pages`。 */
export function rejectsPdfPagesForImages(inputFormat: {
  supportsImage?: boolean | undefined;
}): boolean {
  return inputFormat.supportsImage === false;
}

/**
 * 模型能否按页读 PDF：Read 只在 `supportsPdf` 为 true 时提供 `pages`，页面又渲染成图片。
 * 附件页数上限的请求投影用它和 isPdfPath 判断能否换成引用文字（模型能按页读，且引用路径读得回）。
 * 请求投影与 Read 工具共用 rejectsPdfPagesForImages 和 isPdfPath 两条规则；`supportsPdf` 的判断在
 * 执行侧另有一份。
 */
export function modelReadsPdfPages(inputFormat: {
  supportsImage?: boolean | undefined;
  supportsPdf?: boolean | undefined;
}): boolean {
  return inputFormat.supportsPdf === true && !rejectsPdfPagesForImages(inputFormat);
}

/**
 * Read 是否把这个路径当 PDF 处理：只看 `.pdf` 后缀，大小写不敏感，不看内容。
 * Read 的 `pages` 校验和 PDF 分支共用它；附件页数上限的请求投影也用它判断引用路径能否读回。
 */
export function isPdfPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".pdf");
}

export function getReadPdfPagesValidationFailure(
  filePath: string,
  pages: string | undefined,
): ReadPdfPagesValidationFailure | undefined {
  if (pages === undefined || !isPdfPath(filePath)) return undefined;

  const range = parseReadPdfPageRange(pages);
  if (!range) {
    return {
      errorCode: ReadErrorCode.PDF_INVALID_PAGES,
      message: formatInvalidReadPdfPagesMessage(pages),
    };
  }
  if (readPdfPageCount(range) > READ_PDF_MAX_PAGES_PER_REQUEST) {
    return {
      errorCode: ReadErrorCode.PDF_PAGE_RANGE_TOO_LARGE,
      message: `Page range "${pages}" exceeds maximum of ${READ_PDF_MAX_PAGES_PER_REQUEST} pages per request. Please use a smaller range.`,
    };
  }
  return undefined;
}

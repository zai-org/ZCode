import { posix, win32 } from "node:path";
import { hasAttachmentFileAssociationExtension } from "../../scripts/attachment-file-associations.mjs";

const DEEP_LINK_SCHEME = "zcode";
const DEEP_LINK_RE = /\bzcode:(?:\/\/|\/)?[^\s"'<>]+/i;
const OAUTH_CALLBACK_HOSTS = new Set(["oauth"]);
const PAYMENT_CALLBACK_HOST = "payment";
const WORKSPACE_OPEN_HOST = "workspace";
const SHARE_IMPORT_HOST = "share";
const DEEP_LINK_ADDITIONAL_DATA_KEY = "deepLinkUrl";
const OPEN_WORKSPACE_ADDITIONAL_DATA_KEY = "openWorkspacePath";
const OPEN_WORKSPACE_ARG = "--open-workspace";
const OPEN_ATTACHMENT_PATHS_ADDITIONAL_DATA_KEY = "openAttachmentPaths";

function normalizeOAuthCallbackPath(pathname: string): string {
  const withoutTrailingSlash = pathname.replace(/\/+$/, "");
  const normalized = withoutTrailingSlash === "" ? "/" : withoutTrailingSlash;
  return `/${normalized.replace(/^\/+/, "")}`;
}

export function isOAuthCallbackUrl(parsedUrl: URL): boolean {
  if (parsedUrl.protocol !== `${DEEP_LINK_SCHEME}:`) {
    return false;
  }

  const normalizedPath = normalizeOAuthCallbackPath(parsedUrl.pathname);
  if (OAUTH_CALLBACK_HOSTS.has(parsedUrl.hostname)) {
    return normalizedPath === "/callback";
  }

  if (parsedUrl.hostname) {
    return false;
  }

  const [, host, ...pathParts] = normalizedPath.split("/");
  return Boolean(
    host && OAUTH_CALLBACK_HOSTS.has(host) && `/${pathParts.join("/")}` === "/callback",
  );
}

export function isPaymentCallbackUrl(parsedUrl: URL): boolean {
  if (parsedUrl.protocol !== `${DEEP_LINK_SCHEME}:`) {
    return false;
  }

  const normalizedPath = normalizeOAuthCallbackPath(parsedUrl.pathname);
  if (parsedUrl.hostname === PAYMENT_CALLBACK_HOST) {
    return normalizedPath === "/callback";
  }

  if (parsedUrl.hostname) {
    return false;
  }

  const [, host, ...pathParts] = normalizedPath.split("/");
  return Boolean(host === PAYMENT_CALLBACK_HOST && `/${pathParts.join("/")}` === "/callback");
}

export function isWorkspaceOpenUrl(parsedUrl: URL): boolean {
  if (parsedUrl.protocol !== `${DEEP_LINK_SCHEME}:`) {
    return false;
  }

  const normalizedPath = normalizeOAuthCallbackPath(parsedUrl.pathname);
  if (parsedUrl.hostname === WORKSPACE_OPEN_HOST) {
    return normalizedPath === "/open";
  }

  if (parsedUrl.hostname) {
    return false;
  }

  const [, host, ...pathParts] = normalizedPath.split("/");
  return Boolean(host === WORKSPACE_OPEN_HOST && `/${pathParts.join("/")}` === "/open");
}

export function extractWorkspaceOpenPath(parsedUrl: URL): string | null {
  if (!isWorkspaceOpenUrl(parsedUrl)) {
    return null;
  }

  const path = parsedUrl.searchParams.get("path");
  return path && path.length > 0 ? path : null;
}

export function isShareImportUrl(parsedUrl: URL): boolean {
  return (
    parsedUrl.protocol === `${DEEP_LINK_SCHEME}:` &&
    parsedUrl.hostname === SHARE_IMPORT_HOST &&
    normalizeOAuthCallbackPath(parsedUrl.pathname) === "/import"
  );
}

export function extractShareImportCode(parsedUrl: URL): string | null {
  if (!isShareImportUrl(parsedUrl)) return null;
  const code = parsedUrl.searchParams.get("code")?.trim();
  return code && /^[A-Za-z0-9._~-]{1,512}$/u.test(code) ? code : null;
}

function decodeDeepLinkCandidate(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return decoded === value ? null : decoded;
  } catch {
    return null;
  }
}

function expandDecodedDeepLinkCandidates(value: string): string[] {
  const candidates = [value];
  let current = value;

  for (let index = 0; index < 3; index++) {
    const decoded = decodeDeepLinkCandidate(current);
    if (!decoded || candidates.includes(decoded)) {
      break;
    }

    candidates.push(decoded);
    current = decoded;
  }

  return candidates;
}

function buildArgCandidates(args: readonly string[]): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (value: string) => {
    if (!seen.has(value)) {
      candidates.push(value);
      seen.add(value);
    }
  };

  for (const arg of args) {
    addCandidate(arg);
  }

  for (let start = 0; start < args.length; start++) {
    let joined = "";
    for (let end = start; end < Math.min(args.length, start + 5); end++) {
      joined += args[end] ?? "";
      if (end > start) {
        addCandidate(joined);
      }
    }
  }

  return candidates;
}

function extractFromCandidate(value: string): string | null {
  const trimmed = value.trim().replace(/^["']|["']$/g, "");
  const match = trimmed.match(DEEP_LINK_RE);
  return match?.[0].replace(/&amp;/gi, "&").replace(/\\([&=?:/])/g, "$1") ?? null;
}

function isCompleteDeepLinkUrl(value: string): boolean {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(value);
  } catch {
    return false;
  }

  if (isOAuthCallbackUrl(parsedUrl)) {
    return parsedUrl.searchParams.has("state");
  }

  if (isPaymentCallbackUrl(parsedUrl)) {
    return (
      parsedUrl.searchParams.has("provider") &&
      parsedUrl.searchParams.has("channel") &&
      parsedUrl.searchParams.has("status")
    );
  }

  if (isWorkspaceOpenUrl(parsedUrl)) {
    return parsedUrl.searchParams.has("path");
  }

  if (isShareImportUrl(parsedUrl)) {
    return extractShareImportCode(parsedUrl) !== null;
  }

  return true;
}

export function extractDeepLinkUrlFromArgs(args: readonly string[]): string | null {
  let fallbackMatch: string | null = null;

  for (const arg of buildArgCandidates(args)) {
    for (const candidate of expandDecodedDeepLinkCandidates(arg)) {
      const match = extractFromCandidate(candidate);
      if (match) {
        // Debian/xdg 的协议回调可能被浏览器或桌面门户多次编码，
        // 也可能把 query 片段拆成相邻 argv。这里先生成有限候选再多轮解码，
        // 避免浏览器确认“打开 ZCode”后主进程拿不到完整回调 URL。
        if (isCompleteDeepLinkUrl(match)) {
          return match;
        }
        fallbackMatch ??= match;
      }
    }
  }

  return fallbackMatch;
}

function trimArgValue(value: string): string {
  const trimmed = value.trim();
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === '"' || first === "'") && first === last) {
    return trimmed.slice(1, -1);
  }

  if (/^[A-Za-z]:(?:\\.*)?["']$/.test(trimmed)) {
    // Windows Explorer 的 Drive\shell 菜单会把 C:\ 代入 "%1"。
    // 部分 argv 解析链会把末尾反斜杠和闭合引号折叠成尾引号，这里只修正盘符绝对路径。
    return `${trimmed.slice(0, -1)}\\`;
  }

  return trimmed;
}

export function extractOpenWorkspacePathFromArgs(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg) {
      continue;
    }

    if (arg === OPEN_WORKSPACE_ARG) {
      const value = args[index + 1];
      const path = value ? trimArgValue(value) : "";
      if (path) {
        return path;
      }
      continue;
    }

    if (arg.startsWith(`${OPEN_WORKSPACE_ARG}=`)) {
      const path = trimArgValue(arg.slice(OPEN_WORKSPACE_ARG.length + 1));
      if (path) {
        return path;
      }
    }
  }

  return null;
}

/**
 * 系统「用 ZCode 打开」（Windows / Linux 的文件关联）把文件路径作为普通参数传进来。
 * 只认登记过的附件扩展名的绝对路径；跳过 argv[0]（可执行文件）、开关参数和 deep link，
 * 开发态 `electron .` 的入口参数和 --open-workspace 的目录都不会被当成附件。
 */
export function extractOpenAttachmentPathsFromArgs(args: readonly string[]): string[] {
  const paths: string[] = [];
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (!arg || arg.startsWith("-") || DEEP_LINK_RE.test(arg)) {
      continue;
    }
    const path = trimArgValue(arg);
    if (
      (posix.isAbsolute(path) || win32.isAbsolute(path)) &&
      hasAttachmentFileAssociationExtension(path) &&
      !paths.includes(path)
    ) {
      paths.push(path);
    }
  }
  return paths;
}

export function createDeepLinkSingleInstanceData(
  args: readonly string[],
): Record<string, string | string[]> {
  const url = extractDeepLinkUrlFromArgs(args);
  const openWorkspacePath = extractOpenWorkspacePathFromArgs(args);
  const openAttachmentPaths = extractOpenAttachmentPathsFromArgs(args);
  return {
    ...(url ? { [DEEP_LINK_ADDITIONAL_DATA_KEY]: url } : {}),
    ...(openWorkspacePath ? { [OPEN_WORKSPACE_ADDITIONAL_DATA_KEY]: openWorkspacePath } : {}),
    ...(openAttachmentPaths.length > 0
      ? { [OPEN_ATTACHMENT_PATHS_ADDITIONAL_DATA_KEY]: openAttachmentPaths }
      : {}),
  };
}

/** Linux 第二实例的 argv 可能被桌面环境改写，优先读第二实例预解析好的附件路径。 */
export function extractOpenAttachmentPathsFromSingleInstanceData(
  additionalData: unknown,
): string[] | null {
  if (!additionalData || typeof additionalData !== "object") {
    return null;
  }
  const value = (additionalData as Record<string, unknown>)[
    OPEN_ATTACHMENT_PATHS_ADDITIONAL_DATA_KEY
  ];
  if (!Array.isArray(value)) {
    return null;
  }
  // argv[0] 占位：复用同一套校验，不信任 additionalData 里的任意字符串。
  return extractOpenAttachmentPathsFromArgs([
    "",
    ...value.filter((item): item is string => typeof item === "string"),
  ]);
}

export function extractDeepLinkUrlFromSingleInstanceData(additionalData: unknown): string | null {
  if (!additionalData || typeof additionalData !== "object") {
    return null;
  }

  const value = (additionalData as Record<string, unknown>)[DEEP_LINK_ADDITIONAL_DATA_KEY];
  if (typeof value !== "string") {
    return null;
  }

  return extractDeepLinkUrlFromArgs([value]);
}

export function extractOpenWorkspacePathFromSingleInstanceData(
  additionalData: unknown,
): string | null {
  if (!additionalData || typeof additionalData !== "object") {
    return null;
  }

  const value = (additionalData as Record<string, unknown>)[OPEN_WORKSPACE_ADDITIONAL_DATA_KEY];
  if (typeof value !== "string") {
    return null;
  }

  return extractOpenWorkspacePathFromArgs([`${OPEN_WORKSPACE_ARG}=${value}`]);
}

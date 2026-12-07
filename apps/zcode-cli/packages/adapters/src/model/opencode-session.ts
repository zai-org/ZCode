const OPENCODE_ROOT_DOMAIN = "opencode.ai";
const OPENCODE_GO_PATH = "/zen/go/v1";
// 官方以 https://opencode.ai/inference/go 作为 Go 统一入口；其 Gemini 路径不带会话头会返回
// 400 MissingSessionID（2026-12-01 实测）。只认 /inference/go/ 前缀，Zen 的 /inference/<provider>/ 不发送。
const OPENCODE_GO_INFERENCE_PATH_PREFIX = "/inference/go/";

export function isOpenCodeGoBaseUrl(baseURL: string | undefined): boolean {
  const trimmed = baseURL?.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    const hostname = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/u, "").toLowerCase();
    return (
      (hostname === OPENCODE_ROOT_DOMAIN || hostname.endsWith(`.${OPENCODE_ROOT_DOMAIN}`)) &&
      (path === OPENCODE_GO_PATH || `${path}/`.startsWith(OPENCODE_GO_INFERENCE_PATH_PREFIX))
    );
  } catch {
    return false;
  }
}

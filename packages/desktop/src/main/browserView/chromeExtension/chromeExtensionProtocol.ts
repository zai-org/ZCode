import { z } from "zod";

/**
 * ZCode Desktop ↔ ZCode Browser Bridge（Chrome 扩展）之间的线协议。
 *
 * 传输层是 127.0.0.1 上的 WebSocket，扩展 service worker 是 client，Desktop main 是 server。
 * 扩展只做三件事：tab 生命周期（tabs.*）、chrome.debugger CDP 透传（debugger.*）、把
 * chrome.tabs / chrome.debugger 事件回推。页面级语义（snapshot、locator、点击、截图）全部留在
 * Desktop 侧，复用内置浏览器同一套 CDP executor。
 *
 * 扩展属于进程外的不受信输入，所有入站消息先过本文件的 schema，再进入业务逻辑。
 */

export const CHROME_EXTENSION_PROTOCOL_VERSION = 1;

/** WebSocket 路径带协议主版本，扩展与 Desktop 版本不兼容时直接握手失败。 */
export const CHROME_EXTENSION_BRIDGE_PATH = `/zcode-browser-bridge/v${CHROME_EXTENSION_PROTOCOL_VERSION}`;

/**
 * 扩展按顺序探测的端口。多个 ZCode 实例（如正式版与开发版）各占一个端口，扩展同时连接全部
 * 可达实例；数组顺序与扩展 service-worker.js 中的常量必须一致。
 */
export const CHROME_EXTENSION_BRIDGE_PORTS = [47821, 47822, 47823, 47824] as const;

/** 稳定扩展 ID：由 manifest.json 的 `key` 公钥派生，未打包加载与开发构建共用。 */
export const ZCODE_CHROME_EXTENSION_DEV_ID = "ofnaepbiekfnncjlhlplgnoiogkcjhpg";

/** 允许连接的扩展 ID 白名单。上架 Chrome Web Store 后在这里追加商店分配的 ID。 */
export const ZCODE_CHROME_EXTENSION_ALLOWED_IDS: readonly string[] = [
  ZCODE_CHROME_EXTENSION_DEV_ID,
];

const tabIdSchema = z.number().int().nonnegative();

export const chromeExtensionTabInfoSchema = z
  .object({
    tabId: tabIdSchema,
    windowId: z.number().int(),
    url: z.string(),
    title: z.string(),
    active: z.boolean(),
    groupId: z.number().int().optional(),
    groupTitle: z.string().optional(),
    status: z.enum(["loading", "complete", "unloaded"]).optional(),
    lastAccessed: z.number().optional(),
    width: z.number().int().nonnegative().optional(),
    height: z.number().int().nonnegative().optional(),
  })
  .strip();
export type ChromeExtensionTabInfo = z.infer<typeof chromeExtensionTabInfoSchema>;

export const chromeExtensionHelloSchema = z
  .object({
    type: z.literal("hello"),
    protocolVersion: z.number().int(),
    extensionVersion: z.string().min(1).max(64),
    /** 扩展安装实例 ID（chrome.storage.local 持久化的随机值），用于区分多个 Chrome profile。 */
    instanceId: z.string().min(8).max(128),
    browserName: z.string().max(64).optional(),
    browserVersion: z.string().max(64).optional(),
    platform: z.string().max(32).optional(),
  })
  .strip();
export type ChromeExtensionHello = z.infer<typeof chromeExtensionHelloSchema>;

const responseErrorSchema = z
  .object({
    message: z.string(),
    code: z.string().optional(),
  })
  .strip();

export const chromeExtensionInboundMessageSchema = z.discriminatedUnion("type", [
  chromeExtensionHelloSchema,
  z
    .object({
      type: z.literal("response"),
      id: z.number().int().nonnegative(),
      result: z.unknown().optional(),
      error: responseErrorSchema.optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("event"),
      event: z.string().min(1),
      params: z.unknown().optional(),
    })
    .strip(),
  z.object({ type: z.literal("ping") }).strip(),
  z.object({ type: z.literal("pong") }).strip(),
]);
export type ChromeExtensionInboundMessage = z.infer<typeof chromeExtensionInboundMessageSchema>;

export const chromeExtensionDebuggerEventSchema = z
  .object({
    tabId: tabIdSchema,
    sessionId: z.string().optional(),
    method: z.string().min(1),
    params: z.unknown().optional(),
  })
  .strip();
export type ChromeExtensionDebuggerEvent = z.infer<typeof chromeExtensionDebuggerEventSchema>;

export const chromeExtensionDebuggerDetachedSchema = z
  .object({ tabId: tabIdSchema, reason: z.string().optional() })
  .strip();

export const chromeExtensionTabRemovedSchema = z.object({ tabId: tabIdSchema }).strip();

export const chromeExtensionTabUpdatedSchema = chromeExtensionTabInfoSchema;

/** Desktop → 扩展请求的方法集合；扩展侧按同名分派。 */
export type ChromeExtensionRequestMethod =
  | "tabs.create"
  | "tabs.get"
  | "tabs.list"
  | "tabs.activate"
  | "tabs.reveal"
  | "tabs.close"
  | "tabs.release"
  | "debugger.attach"
  | "debugger.detach"
  | "debugger.send";

export interface ChromeExtensionRequestParams {
  "tabs.create": { url?: string; sessionLabel?: string };
  "tabs.get": { tabId: number };
  "tabs.list": Record<string, never>;
  "tabs.activate": { tabId: number };
  /** 激活 tab 并把它所在窗口带到前台；只在需要用户看见时调用。 */
  "tabs.reveal": { tabId: number };
  "tabs.close": { tabId: number };
  /** 交还给用户：解除调试并把 tab 移出 ZCode 分组，tab 本身保留。 */
  "tabs.release": { tabId: number };
  "debugger.attach": { tabId: number };
  "debugger.detach": { tabId: number };
  "debugger.send": {
    tabId: number;
    sessionId?: string;
    method: string;
    params?: unknown;
  };
}

export interface ChromeExtensionRequestResults {
  "tabs.create": ChromeExtensionTabInfo;
  "tabs.get": ChromeExtensionTabInfo;
  "tabs.list": ChromeExtensionTabInfo[];
  "tabs.activate": ChromeExtensionTabInfo;
  "tabs.reveal": ChromeExtensionTabInfo;
  "tabs.close": Record<string, never>;
  "tabs.release": Record<string, never>;
  "debugger.attach": Record<string, never>;
  "debugger.detach": Record<string, never>;
  "debugger.send": unknown;
}

export const chromeExtensionResultSchemas = {
  "tabs.create": chromeExtensionTabInfoSchema,
  "tabs.get": chromeExtensionTabInfoSchema,
  "tabs.list": z.array(chromeExtensionTabInfoSchema),
  "tabs.activate": chromeExtensionTabInfoSchema,
  "tabs.reveal": chromeExtensionTabInfoSchema,
  "tabs.close": z.unknown(),
  "tabs.release": z.unknown(),
  "debugger.attach": z.unknown(),
  "debugger.detach": z.unknown(),
  "debugger.send": z.unknown(),
} satisfies Record<ChromeExtensionRequestMethod, z.ZodType>;

/** 扩展抛回的稳定错误码；Desktop 侧据此映射 BrowserErrorCode，不解析错误文本。 */
export const CHROME_EXTENSION_ERROR_CODES = {
  tabNotFound: "tab_not_found",
  attachFailed: "attach_failed",
  notAttached: "not_attached",
  restrictedUrl: "restricted_url",
} as const;

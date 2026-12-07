/**
 * chrome-extension-bridge 对外契约：Main 进程内「用户 Chrome」Browser Use backend 的唯一入口。
 * spec：docs/browser-use/2026-11-18-chrome-extension-backend-spec.md
 */
import type {
  BrowserBackendDescriptor,
  BrowserCommand,
  BrowserCommandResult,
  ChromeExtensionBridgeStatus,
} from "@zcode/shared";

export interface ChromeExtensionBridgeLogger {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

/** 一条命令的会话归属；与内置浏览器相同的 workspace/session 隔离键。 */
export interface ChromeExtensionExecutionContext {
  requestId: string;
  browserId: string;
  browserGeneration: number;
  sessionId: string;
  turnId?: string;
  workspaceKey: string;
  remoteSessionId?: string;
}

export interface ChromeExtensionBrowserBridgeOptions {
  /** 握手时告知扩展的应用名（弹窗展示用）。 */
  appName: string;
  logger: ChromeExtensionBridgeLogger;
  /** 宿主图像引擎提供的高质量降采样；截图据此归一到 CSS 像素。 */
  resizeScreenshotToCssPixels?: (
    base64Png: string,
    target: { width: number; height: number },
  ) => Promise<string | undefined> | string | undefined;
}

/**
 * 会话与 Chrome tab 归属的唯一事实源。扩展只做 tab 管理与 CDP 透传，Host 只缓存 descriptor 快照。
 */
export interface ChromeExtensionBrowserBridge {
  /** 依次尝试候选端口并只监听 127.0.0.1；全部被占用时返回 undefined。重复调用返回同一端口。 */
  start(): Promise<number | undefined>;
  /** 取消在途命令、断开全部扩展连接并停止监听。 */
  close(): Promise<void>;
  /** 已完成握手、当前在线的扩展 backend；断线后立即移除。 */
  descriptors(): BrowserBackendDescriptor[];
  /** 扩展连接或断开后回调；返回取消订阅函数。 */
  onDescriptorsChanged(listener: () => void): () => void;
  /** browserId 是否属于扩展 backend（只看 id 形态，不要求在线）；Main 据此分流 IAB 与扩展命令。 */
  ownsBrowserId(browserId: string | undefined): boolean;
  /**
   * 执行一条已在 IPC 边界校验过的命令。永不 throw：失败返回结构化 error；超时、取消或断线时
   * 已下发的副作用命令标记 sideEffect "uncertain"。
   */
  execute(
    context: ChromeExtensionExecutionContext,
    command: BrowserCommand,
  ): Promise<BrowserCommandResult>;
  /** 设置页状态（只含非敏感展示信息）。 */
  status(): ChromeExtensionBridgeStatus;
}

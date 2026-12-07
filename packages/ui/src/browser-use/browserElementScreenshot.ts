import type { CaptureBrowserGuestPageRequest, CaptureBrowserGuestPageResult } from "@zcode/shared";
import type { WebElementRect } from "@/lib/webElementContext.js";

// 选元素带截图（docs/browser-use/2026-11-03-browser-element-screenshot-and-live-reload-spec.md）。
// renderer 侧 <webview>.capturePage() 会让 renderer 原生崩溃，所以和导出 PNG 一样交给 main 取帧，
// main 再按 CSS rect 与实测「帧 / CSS 视口」比例裁剪，DPR、Windows 小数缩放与自由尺寸都在 main 一处换算。

/**
 * 等两帧再读视口：选择器脚本在 resolve 前已移除高亮层，但移除后的画面要到下一次合成才进帧，
 * 不等的话截图里会带上蓝色高亮框。
 */
const READ_VIEWPORT_AFTER_PAINT_SCRIPT = `new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    resolve({ width: window.innerWidth, height: window.innerHeight });
  }));
})`;

export interface BrowserCaptureWebview extends Pick<
  EventTarget,
  "addEventListener" | "removeEventListener"
> {
  getWebContentsId(): number;
}

// 监听请求生命周期内的导航，不依赖 URL（同 URL 重载也会换文档）或固定等待时间。
export async function withBrowserDocument<T>(
  webview: BrowserCaptureWebview,
  run: (isCurrent: () => boolean) => Promise<T>,
): Promise<T> {
  const id = webview.getWebContentsId();
  let valid = true;
  const invalidate = (event: Event) => {
    if ((event as Event & { isMainFrame?: boolean }).isMainFrame !== false) valid = false;
  };
  const events = [
    "did-start-navigation",
    "did-navigate",
    "did-navigate-in-page",
    "render-process-gone",
    "destroyed",
  ];
  events.forEach((name) => webview.addEventListener(name, invalidate));
  const isCurrent = () => {
    try {
      return valid && webview.getWebContentsId() === id;
    } catch {
      return false;
    }
  };
  try {
    return await run(isCurrent);
  } finally {
    events.forEach((name) => webview.removeEventListener(name, invalidate));
  }
}

export interface BrowserElementScreenshotWebview extends BrowserCaptureWebview {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

function readViewport(value: unknown): { width: number; height: number } | null {
  if (typeof value !== "object" || value === null) return null;
  const { width, height } = value as { width?: unknown; height?: unknown };
  return typeof width === "number" && typeof height === "number" && width > 0 && height > 0
    ? { width, height }
    : null;
}

const pendingFrames = new Map<number, Promise<CaptureBrowserGuestPageResult>>();

/** 同一 guest 的主动取帧串行；后台预览遇到在途或排队请求直接跳过，避免抢占导出。 */
export async function captureBrowserFrame(
  capture: (request: CaptureBrowserGuestPageRequest) => Promise<CaptureBrowserGuestPageResult>,
  request: CaptureBrowserGuestPageRequest,
  isCurrent: () => boolean,
  background = false,
): Promise<CaptureBrowserGuestPageResult> {
  const id = request.webContentsId;
  const previous = pendingFrames.get(id);
  if (background && previous) return { success: false, error: "capture_in_progress" };
  const next = (async () => {
    if (previous) await previous.catch(() => undefined);
    // 等待期间 guest 可能换代；不能把旧元素坐标或导出请求发给新页面实例。
    if (!isCurrent()) return { success: false, error: "document_changed" };
    const result = await capture(request);
    return isCurrent() ? result : { success: false, error: "document_changed" };
  })();
  pendingFrames.set(id, next);
  try {
    return await next;
  } finally {
    if (pendingFrames.get(id) === next) pendingFrames.delete(id);
  }
}

export async function captureBrowserElementScreenshot({
  captureGuestPage,
  rect,
  webview,
}: {
  captureGuestPage: (
    request: CaptureBrowserGuestPageRequest,
  ) => Promise<CaptureBrowserGuestPageResult>;
  rect: WebElementRect;
  webview: BrowserElementScreenshotWebview;
}): Promise<ArrayBuffer | null> {
  return withBrowserDocument(webview, async (isCurrent) => {
    const webContentsId = webview.getWebContentsId();
    if (!(webContentsId > 0)) return null;
    const viewport = readViewport(
      await webview.executeJavaScript(READ_VIEWPORT_AFTER_PAINT_SCRIPT),
    );
    if (!viewport) return null;
    const result = await captureBrowserFrame(
      captureGuestPage,
      {
        webContentsId,
        clip: {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
        },
      },
      isCurrent,
    );
    if (!result.success || !result.data) throw new Error(result.error ?? "capture_failed");
    return result.data;
  });
}

/** 最近网站预览复用主进程取帧；压缩在 renderer 完成，不写入历史元数据。 */
export async function captureBrowserVisitPreview(
  captureGuestPage: (
    request: CaptureBrowserGuestPageRequest,
  ) => Promise<CaptureBrowserGuestPageResult>,
  webview: BrowserElementScreenshotWebview,
): Promise<string | null> {
  return withBrowserDocument(webview, async (isCurrent) => {
    const viewport = readViewport(
      await webview.executeJavaScript(READ_VIEWPORT_AFTER_PAINT_SCRIPT),
    );
    if (!viewport) return null;
    const result = await captureBrowserFrame(
      captureGuestPage,
      { webContentsId: webview.getWebContentsId() },
      isCurrent,
      true,
    );
    if (!result.success || !result.data) return null;
    const image = await createImageBitmap(new Blob([result.data], { type: "image/png" }));
    try {
      if (image.width < 2 || image.height < 2) return null;
      const canvas = new OffscreenCanvas(320, 240);
      const context = canvas.getContext("2d");
      if (!context) return null;
      // 网页截图可带透明底；JPEG 不支持透明，不先铺底会把空白区域编码成黑色。
      context.fillStyle = "white";
      context.fillRect(0, 0, 320, 240);
      const scale = Math.max(320 / image.width, 240 / image.height);
      // 垂直居中会裁掉页面顶部，缩略图固定从顶部取景，横向仍居中。
      context.drawImage(
        image,
        (320 - image.width * scale) / 2,
        0,
        image.width * scale,
        image.height * scale,
      );
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 });
      if (blob.size > 35 * 1024) return null;
      return await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onload = () =>
          resolve(isCurrent() && typeof reader.result === "string" ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    } finally {
      image.close();
    }
  });
}

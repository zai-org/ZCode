import type { BrowserWindow } from "electron";

/**
 * Linux 窗口「正在拖动或缩放」的短暂状态，给 renderer 决定外壳要不要临时加 clip-path。
 *
 * 背景：Linux 外壳用 overflow 圆角画窗口四角（DesktopWindowFrame）。合成器在原生拖拽、缩放时可能短暂丢失
 * overflow 圆角，所以曾经常驻一层同半径 clip-path。但 clip-path 不是 none 时外壳就成了层叠上下文，
 * Composer 的 z-20 被关在外壳里，模型菜单挂在 body 下的透明层（z-19）盖住整个外壳，菜单打开时工具栏一个都点不到
 * （2026-11-30 在 linux-test 上实测：外壳 clip-path 设成 none，模型按钮即可点击）。
 * 改为只在拖动、缩放期间加 clip-path：静止时没有层叠上下文，拖动时圆角照旧有兜底。
 *
 * 只能用 resize / move：will-resize、resized、moved 在 Linux 上都不触发。Wayland 下应用拿不到窗口位置，
 * move 可能不触发，那时只有缩放能被识别。最后一个事件之后 settleMs 内没有新事件才算结束。
 */
export const WINDOW_TRANSFORM_SETTLE_MS = 400;

export interface WindowTransformTracker {
  readonly active: boolean;
  /** 收到一次 resize / move */
  bump(): void;
  dispose(): void;
}

export function createWindowTransformTracker(
  onChange: (transforming: boolean) => void,
  {
    settleMs = WINDOW_TRANSFORM_SETTLE_MS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }: {
    settleMs?: number;
    setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  } = {},
): WindowTransformTracker {
  let active = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  return {
    get active() {
      return active;
    },
    bump() {
      if (disposed) return;
      if (!active) {
        active = true;
        onChange(true);
      }
      if (timer !== null) clearTimer(timer);
      timer = setTimer(() => {
        timer = null;
        active = false;
        if (!disposed) onChange(false);
      }, settleMs);
    },
    dispose() {
      disposed = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}

const trackers = new WeakMap<BrowserWindow, WindowTransformTracker>();

/** 给 Linux 窗口挂上拖动 / 缩放状态；其他平台不挂（它们的外壳不靠 renderer 裁切圆角）。 */
export function attachLinuxWindowTransformState(
  win: BrowserWindow,
  onChange: (transforming: boolean) => void,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "linux" || trackers.has(win)) return;
  const tracker = createWindowTransformTracker(onChange);
  trackers.set(win, tracker);
  win.on("resize", () => tracker.bump());
  win.on("move", () => tracker.bump());
  win.once("closed", () => tracker.dispose());
}

export function isWindowTransforming(win: BrowserWindow | null | undefined): boolean {
  return win ? (trackers.get(win)?.active ?? false) : false;
}

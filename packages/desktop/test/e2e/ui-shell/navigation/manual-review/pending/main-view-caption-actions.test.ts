import { join } from "node:path";
import {
  TID_AUTOMATION_CREATE_MANUALLY,
  TID_AUTOMATIONS_OPEN,
  TID_WORKSPACE_HEADER,
  TID_WORKSPACE_HELP_MENU_TRIGGER,
} from "@zcode/shared/test-ids";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

/**
 * 自动化、插件市场两个主视图不渲染 WorkspaceHeader，只有一条 48px 面包屑拖拽条。
 * 回归点：这条顶栏右侧要有帮助按钮；Windows/Linux（frame:false，自绘窗控）还要有窗口按钮，
 * 且按钮在 no-drag 区、贴窗口右上角，与对话页顶栏的窗控位置一致。
 * spec：docs/automations-main-window-drag-region.md「顶栏右侧按钮」「侧栏收起时的左侧安全区」。
 */
const DRAG_REGION = '[data-testid="automations-main-drag-region"]';
const usesInlineWindowControls = process.platform === "win32" || process.platform === "linux";

interface Rect {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface CaptionLayout {
  viewportWidth: number;
  region: Rect;
  breadcrumbRight: number | null;
  help: (Rect & { appRegion: string }) | null;
  controls: (Rect & { appRegion: string }) | null;
  buttons: Record<string, Rect | null>;
}

async function readCaptionLayout(): Promise<CaptionLayout> {
  return browser.execute(
    (regionSelector, helpTestId) => {
      const toRect = (element: Element | null) => {
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
      };
      const appRegionOf = (element: Element) => {
        const style = getComputedStyle(element);
        return style.getPropertyValue("app-region") || style.getPropertyValue("-webkit-app-region");
      };
      const region = document.querySelector(regionSelector);
      if (!region) throw new Error("主视图顶栏不存在");
      const help = region.querySelector(`[data-testid="${helpTestId}"]`);
      const controls = region.querySelector('[data-testid="desktop-window-controls"]');
      const buttons: Record<string, ReturnType<typeof toRect>> = {};
      for (const id of ["minimize", "maximize", "close"]) {
        buttons[id] = toRect(region.querySelector(`[data-testid="window-control-${id}"]`));
      }
      const breadcrumb = region.querySelector("nav");
      return {
        viewportWidth: window.innerWidth,
        region: toRect(region)!,
        breadcrumbRight: breadcrumb ? breadcrumb.getBoundingClientRect().right : null,
        help: help ? { ...toRect(help)!, appRegion: appRegionOf(help) } : null,
        controls: controls ? { ...toRect(controls)!, appRegion: appRegionOf(controls) } : null,
        buttons,
      };
    },
    DRAG_REGION,
    TID_WORKSPACE_HELP_MENU_TRIGGER,
  );
}

/** 对话页顶栏的关闭按钮位置；header 内没有窗控时返回 null。 */
async function readChatHeaderCloseRect(): Promise<Rect | null> {
  return browser.execute((headerTestId) => {
    const close = document.querySelector(
      `[data-testid="${headerTestId}"] [data-testid="window-control-close"]`,
    );
    if (!close) return null;
    const rect = close.getBoundingClientRect();
    return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
  }, TID_WORKSPACE_HEADER);
}

/** 左上角浮层操作区（侧栏开关、前进后退、新建、更新）；macOS 红绿灯在它左侧，被同一块留白覆盖。 */
const TOP_OVERLAY_NAV_BACK = '[data-testid="desktop-top-nav-back"]';

interface TitleSafeAreaLayout {
  sidebarCollapsed: boolean;
  /** 顶栏去掉 padding-left 后的内容起点。 */
  regionContentLeft: number;
  title: Rect | null;
  overlayActions: Rect;
  help: Rect | null;
  controls: Rect | null;
}

async function readTitleSafeAreaLayout(): Promise<TitleSafeAreaLayout> {
  return browser.execute(
    (regionSelector, navBackSelector, helpTestId) => {
      const toRect = (element: Element | null) => {
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
      };
      const region = document.querySelector(regionSelector);
      if (!region) throw new Error("主视图顶栏不存在");
      const actions = document.querySelector(navBackSelector)?.parentElement ?? null;
      if (!actions) throw new Error("左上角浮层操作区不存在");
      const regionRect = region.getBoundingClientRect();
      return {
        sidebarCollapsed: actions.querySelector("svg.lucide-panel-left-open") !== null,
        regionContentLeft:
          regionRect.left + Number.parseFloat(getComputedStyle(region).paddingLeft),
        // 面包屑可见文字在 ol 内；nav 自带的水平内边距不算标题。
        title: toRect(region.querySelector("nav ol")),
        overlayActions: toRect(actions)!,
        help: toRect(region.querySelector(`[data-testid="${helpTestId}"]`)),
        controls: toRect(region.querySelector('[data-testid="desktop-window-controls"]')),
      };
    },
    DRAG_REGION,
    TOP_OVERLAY_NAV_BACK,
    TID_WORKSPACE_HELP_MENU_TRIGGER,
  );
}

function intersects(a: Rect, b: Rect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** 点左上角侧栏开关，切到目标状态（开关是浮层操作区第一个按钮，三平台一致）。 */
async function setSidebarCollapsed(collapsed: boolean): Promise<void> {
  if ((await readTitleSafeAreaLayout()).sidebarCollapsed === collapsed) return;
  await browser.execute((navBackSelector) => {
    const actions = document.querySelector(navBackSelector)?.parentElement;
    (actions?.querySelector("button") as HTMLButtonElement | null)?.click();
  }, TOP_OVERLAY_NAV_BACK);
  await browser.waitUntil(
    async () => (await readTitleSafeAreaLayout()).sidebarCollapsed === collapsed,
    { timeout: 10000, timeoutMsg: `侧栏没有切到${collapsed ? "收起" : "展开"}态` },
  );
  // 侧栏宽度有过渡，等浮层与顶栏位置稳定后再量。
  let last = "";
  await browser.waitUntil(
    async () => {
      const next = JSON.stringify(await readTitleSafeAreaLayout());
      const stable = next === last;
      last = next;
      return stable;
    },
    { timeout: 10000, interval: 200, timeoutMsg: "侧栏切换后布局没有稳定" },
  );
}

async function setTheme(theme: string): Promise<void> {
  await browser.execute((value) => {
    const actions = (
      window as typeof window & { __testActions?: { setTheme(value: string): void } }
    ).__testActions;
    if (!actions) throw new Error("缺少界面测试入口");
    actions.setTheme(value);
  }, theme);
}

describe("自动化与插件市场主视图顶栏按钮", () => {
  let chatCloseRect: Rect | null = null;

  before(async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    await $(`[data-testid="${TID_WORKSPACE_HEADER}"]`).waitForDisplayed({ timeout: 15000 });
    chatCloseRect = usesInlineWindowControls ? await readChatHeaderCloseRect() : null;
  });

  for (const view of [
    { id: "MVCA01", name: "自动化", openTestId: TID_AUTOMATIONS_OPEN },
    { id: "MVCA02", name: "插件市场", openTestId: "plugin-store-sidebar-open" },
  ]) {
    it(`${view.id}：${view.name}页右上角有帮助${usesInlineWindowControls ? "和窗口按钮" : "按钮"}`, async () => {
      const navigation = $('[data-testid="sidebar-primary-navigation"]');
      const entry = navigation.$(`[data-testid="${view.openTestId}"]`);
      await entry.waitForDisplayed({ timeout: 15000 });
      await entry.click();
      await browser.waitUntil(async () => (await entry.getAttribute("aria-pressed")) === "true", {
        timeoutMsg: `${view.name}入口没有进入选中态`,
      });
      const region = $(DRAG_REGION);
      await region.waitForDisplayed({ timeout: 15000 });
      // 主视图不渲染 WorkspaceHeader，按钮只能来自这条顶栏。
      expect(await $(`[data-testid="${TID_WORKSPACE_HEADER}"]`).isExisting()).toBe(false);

      const help = region.$(`[data-testid="${TID_WORKSPACE_HELP_MENU_TRIGGER}"]`);
      await help.waitForDisplayed({ timeout: 10000 });

      const layout = await readCaptionLayout();
      expect(layout.help).not.toBeNull();
      expect(layout.help!.appRegion).toBe("no-drag");
      // 按钮在 48px 顶栏内垂直居中，不压到下面的页面内容。
      expect(layout.help!.top).toBeGreaterThanOrEqual(layout.region.top);
      expect(layout.help!.bottom).toBeLessThanOrEqual(layout.region.bottom);
      expect(layout.help!.top).toBeLessThan(48);
      if (layout.breadcrumbRight !== null) {
        expect(layout.breadcrumbRight).toBeLessThanOrEqual(layout.help!.left);
      }

      if (usesInlineWindowControls) {
        expect(layout.controls).not.toBeNull();
        expect(layout.controls!.appRegion).toBe("no-drag");
        for (const id of ["minimize", "maximize", "close"]) {
          const rect = layout.buttons[id];
          expect(rect).not.toBeNull();
          expect(rect!.top).toBeLessThan(48);
          expect(rect!.left).toBeGreaterThanOrEqual(layout.help!.right);
        }
        const close = layout.buttons.close!;
        // 关闭按钮贴窗口右上角：右侧只剩面板外沿与顶栏内边距。
        expect(layout.viewportWidth - close.right).toBeLessThanOrEqual(16);
        // 与对话页顶栏的窗控位置一致（新 profile 侧栏面板默认收起，窗控在对话页 header 内）。
        expect(chatCloseRect).not.toBeNull();
        expect(Math.abs(close.right - chatCloseRect!.right)).toBeLessThanOrEqual(1);
        expect(Math.abs(close.top - chatCloseRect!.top)).toBeLessThanOrEqual(1);
      } else {
        expect(layout.controls).toBeNull();
        expect(layout.viewportWidth - layout.help!.right).toBeLessThanOrEqual(16);
      }

      // 帮助按钮真实可点：打开问号菜单后用 Escape 关闭。
      await help.click();
      await browser.waitUntil(async () => (await help.getAttribute("aria-expanded")) === "true", {
        timeoutMsg: "帮助菜单没有打开",
      });
      await browser.keys("Escape");
      await browser.waitUntil(async () => (await help.getAttribute("aria-expanded")) !== "true", {
        timeoutMsg: "帮助菜单没有关闭",
      });

      if (usesInlineWindowControls) {
        // 三个窗口按钮真实可点：点击经 desktop command 到达主进程的 BrowserWindow。
        // 容器 Xvfb 没有窗口管理器，maximize 不会改变窗口状态；所以在主进程临时替换
        // 窗口实例的 minimize/maximize/unmaximize/close，只记录调用，不真的关闭窗口。
        await browser.electron.execute((electron) => {
          for (const win of electron.BrowserWindow.getAllWindows()) {
            const record = win as typeof win & { __e2eWindowCalls?: string[] };
            record.__e2eWindowCalls = [];
            for (const method of ["minimize", "maximize", "unmaximize", "close"] as const) {
              Object.defineProperty(win, method, {
                configurable: true,
                value: () => record.__e2eWindowCalls!.push(method),
              });
            }
          }
        });
        try {
          for (const [id, expected] of [
            ["minimize", ["minimize"]],
            // 已最大化时同一按钮走 unmaximize。
            ["maximize", ["maximize", "unmaximize"]],
            ["close", ["close"]],
          ] as const) {
            await region.$(`[data-testid="window-control-${id}"]`).click();
            await browser.waitUntil(
              async () =>
                browser.electron.execute(
                  (electron, methods) =>
                    electron.BrowserWindow.getAllWindows().some((win) =>
                      (win as typeof win & { __e2eWindowCalls?: string[] }).__e2eWindowCalls?.some(
                        (call) => methods.includes(call),
                      ),
                    ),
                  [...expected] as string[],
                ),
              { timeout: 10000, timeoutMsg: `点击 ${id} 后主进程没有收到窗口操作` },
            );
          }
        } finally {
          await browser.electron.execute((electron) => {
            for (const win of electron.BrowserWindow.getAllWindows()) {
              for (const method of ["minimize", "maximize", "unmaximize", "close"]) {
                delete (win as unknown as Record<string, unknown>)[method];
              }
              delete (win as typeof win & { __e2eWindowCalls?: string[] }).__e2eWindowCalls;
            }
          });
        }
      }

      for (const theme of ["zai-light", "zai-dark"]) {
        await setTheme(theme);
        await browser.saveScreenshot(
          join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `${view.id}-${theme}.png`),
        );
      }
    });
  }

  // 侧栏收起后左上角浮层盖在内容区顶栏上；面包屑标题必须让出这块区域，右侧也不能压到窗控。
  it("MVCA03：自动化编辑页面包屑在侧栏展开、收起时都不与窗口按钮区相交", async () => {
    await setSidebarCollapsed(false);
    const entry = $('[data-testid="sidebar-primary-navigation"]').$(
      `[data-testid="${TID_AUTOMATIONS_OPEN}"]`,
    );
    await entry.waitForDisplayed({ timeout: 15000 });
    await entry.click();
    await $(DRAG_REGION).waitForDisplayed({ timeout: 15000 });
    const create = $(`[data-testid="${TID_AUTOMATION_CREATE_MANUALLY}"]`);
    await create.waitForDisplayed({ timeout: 15000 });
    await create.click();
    await $(`${DRAG_REGION} nav ol`).waitForDisplayed({
      timeout: 15000,
      timeoutMsg: "新建任务页没有出现二级面包屑",
    });

    for (const collapsed of [false, true]) {
      await setSidebarCollapsed(collapsed);
      const layout = await readTitleSafeAreaLayout();
      const state = collapsed ? "sidebar-collapsed" : "sidebar-expanded";
      for (const theme of ["zai-light", "zai-dark"]) {
        await setTheme(theme);
        await browser.saveScreenshot(
          join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `MVCA03-${state}-${theme}.png`),
        );
      }
      expect(layout.title).not.toBeNull();
      // 安全区：顶栏内容起点不早于浮层操作区右缘。
      expect(layout.regionContentLeft).toBeGreaterThanOrEqual(layout.overlayActions.right);
      expect(intersects(layout.title!, layout.overlayActions)).toBe(false);
      expect(layout.help).not.toBeNull();
      expect(intersects(layout.title!, layout.help!)).toBe(false);
      if (usesInlineWindowControls) {
        expect(layout.controls).not.toBeNull();
        expect(intersects(layout.title!, layout.controls!)).toBe(false);
      }
    }
    await setSidebarCollapsed(false);
  });

  it("MVCA04：插件市场顶栏在侧栏收起时让出左上角浮层", async () => {
    await setSidebarCollapsed(false);
    const entry = $('[data-testid="sidebar-primary-navigation"]').$(
      '[data-testid="plugin-store-sidebar-open"]',
    );
    await entry.waitForDisplayed({ timeout: 15000 });
    await entry.click();
    await $(DRAG_REGION).waitForDisplayed({ timeout: 15000 });

    await setSidebarCollapsed(true);
    const layout = await readTitleSafeAreaLayout();
    for (const theme of ["zai-light", "zai-dark"]) {
      await setTheme(theme);
      await browser.saveScreenshot(
        join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `MVCA04-sidebar-collapsed-${theme}.png`),
      );
    }
    expect(layout.regionContentLeft).toBeGreaterThanOrEqual(layout.overlayActions.right);
    await setSidebarCollapsed(false);
  });
});

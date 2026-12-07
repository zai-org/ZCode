import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

export type Theme = "light" | "dark" | "zai-light" | "zai-dark" | "system";
export type ResolvedTheme = "light" | "dark";

const STORAGE_KEY = "zcode-theme";
const BROWSER_THEME_SURFACE_ATTRIBUTE = "data-zcode-browser-theme-surface";
const SYSTEM_DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

function getSystemTheme(): ResolvedTheme {
  return window.matchMedia(SYSTEM_DARK_MEDIA_QUERY).matches ? "dark" : "light";
}

function noopUnsubscribe() {}

export function resolveTheme(theme: Theme): ResolvedTheme {
  if (theme === "system") {
    return getSystemTheme();
  }

  return theme === "dark" || theme === "zai-dark" ? "dark" : "light";
}

function readAppliedTheme(): ResolvedTheme {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

/**
 * 把主题偏好解析成当前生效的明暗，并在 `system` 下跟随系统外观变化。
 *
 * 问题：`theme === "system"` 时 store 里的值不随系统外观变化，渲染期调用
 * `resolveTheme` 只读一次 matchMedia；被 memo 的组件（如消息 markdown）props 不变就不会
 * 重渲染，已显示内容会停在旧配色。
 * 修法：用 useSyncExternalStore 订阅外部状态，系统切换时直接触发订阅组件重渲染。
 * 数据源取根节点上已应用的 `dark` class，不直接订阅 matchMedia：store 和本 hook 各自监听
 * matchMedia 时两边回调先后不定，组件先重渲染会读到还没切换的 CSS 变量（Mermaid 配色就是这样
 * 停在浅色文字的）。applyTheme 是 `dark` class 的唯一写入方，等它写完再通知组件，顺序就确定了。
 * 非 system 时不订阅，直接返回解析结果（手动换肤时 applyTheme 先于 store 更新执行）。
 */
export function useResolvedTheme(theme: Theme): ResolvedTheme {
  const followsSystem = theme === "system";
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (
        !followsSystem ||
        typeof document === "undefined" ||
        typeof MutationObserver === "undefined"
      ) {
        return noopUnsubscribe;
      }
      const observer = new MutationObserver(onChange);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
      return () => observer.disconnect();
    },
    [followsSystem],
  );
  const getSnapshot = useCallback(
    (): ResolvedTheme => (followsSystem ? readAppliedTheme() : resolveTheme(theme)),
    [followsSystem, theme],
  );
  // 服务端没有 document，system 无法解析时按浅色渲染，客户端水合后再按真实外观更新。
  const getServerSnapshot = useCallback(
    (): ResolvedTheme => (followsSystem ? "light" : resolveTheme(theme)),
    [followsSystem, theme],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function normalizeThemePreference(theme: Theme): Theme {
  if (theme === "dark") return "zai-dark";
  if (theme === "light") return "zai-light";
  return theme;
}

function setThemeMetaContent(name: "theme-color" | "color-scheme", content: string) {
  let meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = name;
    document.head.append(meta);
  }
  meta.content = content;
}

function syncBrowserThemeSurface(resolved: ResolvedTheme) {
  const root = document.documentElement;
  if (
    typeof root.hasAttribute !== "function" ||
    !root.hasAttribute(BROWSER_THEME_SURFACE_ATTRIBUTE)
  ) {
    return;
  }

  // Electron 为 vibrancy 保持透明根背景，但普通浏览器需要从文档根和标准 meta
  // 获得页面主题。只切换 React 的 dark class 会让浏览器工具栏、原生控件和 overscroll 留在旧主题。
  root.setAttribute(BROWSER_THEME_SURFACE_ATTRIBUTE, resolved);
  root.style.colorScheme = resolved;
  setThemeMetaContent("color-scheme", resolved);

  const background = getComputedStyle(root).getPropertyValue("--color-background").trim();
  if (background) {
    setThemeMetaContent("theme-color", background);
  }
}

export function applyTheme(theme: Theme) {
  const resolved = resolveTheme(theme);
  const appliedTheme =
    theme === "system"
      ? resolved === "dark"
        ? "zai-dark"
        : "zai-light"
      : normalizeThemePreference(theme);
  document.documentElement.classList.toggle("dark", resolved === "dark");
  document.documentElement.classList.toggle("theme-zai-light", appliedTheme === "zai-light");
  document.documentElement.classList.toggle("theme-zai-dark", appliedTheme === "zai-dark");
  syncBrowserThemeSurface(resolved);
}

function isTheme(value: string | null): value is Theme {
  return (
    value === "light" ||
    value === "dark" ||
    value === "zai-light" ||
    value === "zai-dark" ||
    value === "system"
  );
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(() => {
    const saved = localStorage.getItem(STORAGE_KEY);
    // 默认主题统一收敛到 Zai dark，避免旧 hook 兜底值和 Zustand store 默认值分叉。
    return isTheme(saved) ? normalizeThemePreference(saved) : "zai-dark";
  });

  const setTheme = useCallback((t: Theme) => {
    const normalizedTheme = normalizeThemePreference(t);
    localStorage.setItem(STORAGE_KEY, normalizedTheme);
    setThemeState(normalizedTheme);
    applyTheme(normalizedTheme);
  }, []);

  // 初始化 + system 模式下监听系统偏好变化
  useEffect(() => {
    applyTheme(theme);

    if (theme !== "system") return;

    const mq = window.matchMedia(SYSTEM_DARK_MEDIA_QUERY);
    const handler = () => applyTheme("system");
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, [theme]);

  return { theme, setTheme } as const;
}

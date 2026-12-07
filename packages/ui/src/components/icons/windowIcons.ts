import { createLucideIcon, type IconNode } from "lucide-react";

/**
 * Lucide 图标默认线宽的唯一来源。
 * App 的 Root 与分享页独立入口都通过 LucideProvider 注入这个值，
 * 避免两个入口各写一份导致同一组件的图标粗细不一致。
 */
export const DEFAULT_LUCIDE_STROKE_WIDTH = 1.5;

// 用户提供的窗口图形使用 Lucide 渲染，去掉白底并继承主题前景色及全局线宽。
export const WindowMaximizeIcon = createLucideIcon("WindowMaximize", [
  [
    "path",
    {
      d: "M17.4444 5H6.55556C5.69645 5 5 5.69645 5 6.55556V17.4444C5 18.3036 5.69645 19 6.55556 19H17.4444C18.3036 19 19 18.3036 19 17.4444V6.55556C19 5.69645 18.3036 5 17.4444 5Z",
      key: "frame",
    },
  ],
]);

export const WindowRestoreIcon = createLucideIcon("WindowRestore", [
  ["path", { d: "M9 5H13C16.3137 5 19 7.68629 19 11V15", key: "back" }],
  ["rect", { x: "5", y: "9", width: "10", height: "10", rx: "2", key: "front" }],
]);

// 四种面板状态共用设计稿外框，颜色由 Lucide 的 currentColor 继承主题。
// 修复原因：path 写死线宽会覆盖组件传参；统一从外层 SVG 继承 Provider 默认值或调用方的线宽。
const PANEL_FRAME: IconNode[number] = [
  "path",
  {
    d: "M7 21H17C19.2091 21 21 19.2091 21 17V7C21 4.79086 19.2091 3 17 3H7C4.79086 3 3 4.79086 3 7V17C3 19.2091 4.79086 21 7 21Z",
    key: "frame",
  },
];

export const PanelLeftExpanded = createLucideIcon("PanelLeftExpanded", [
  PANEL_FRAME,
  ["path", { d: "M9 3V21", key: "divider" }],
]);

export const PanelLeftCollapsed = createLucideIcon("PanelLeftCollapsed", [
  PANEL_FRAME,
  ["path", { d: "M7 7V17", key: "divider" }],
]);

export const PanelRightExpanded = createLucideIcon("PanelRightExpanded", [
  PANEL_FRAME,
  ["path", { d: "M15 3V21", key: "divider" }],
]);

export const PanelRightCollapsed = createLucideIcon("PanelRightCollapsed", [
  PANEL_FRAME,
  ["path", { d: "M17 7V17", key: "divider" }],
]);

// 完整视图入口与退出使用相向的直角，保持用户提供的路径。
export const PanelFullViewEnter = createLucideIcon("PanelFullViewEnter", [
  ["path", { d: "M13 5H19V11", key: "top" }],
  ["path", { d: "M11 19H5V13", key: "bottom" }],
]);

export const PanelFullViewExit = createLucideIcon("PanelFullViewExit", [
  ["path", { d: "M20 10H14V4", key: "top" }],
  ["path", { d: "M4 14H10V20", key: "bottom" }],
]);

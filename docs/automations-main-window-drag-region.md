# Automations Main Window Drag Region

## 背景

Workspace 主视图切到 `automations` 时不会渲染 `WorkspaceHeader`。普通聊天页和草稿页依赖 header 顶部的 `[app-region:drag]` 区域来拖动桌面窗口；定时任务主视图缺少这一层后，桌面端用户无法在页面顶部按住拖动 App。

## 规范

- 桌面端定时任务主视图顶部必须保留一条 `h-12` 的 `[app-region:drag]` 区域，对齐其他主视图标题栏拖拽高度。
- 定时任务内容区继续独立滚动，不把列表卡片、菜单按钮、创建按钮放进 drag 区域。
- Web / 手机远控不需要桌面窗口拖拽能力，不增加额外标题栏高度。
- 如果未来定时任务主视图恢复统一 `WorkspaceHeader`，应移除独立拖拽占位，避免出现双标题栏。

## 编辑路径面包屑

工作区 Automations 主视图的 48px 桌面拖拽区同时承载二级页面面包屑。列表页只有一级
“自动化”，按全局规则不显示；新建与编辑页显示“自动化 > 新建任务/任务名称”。一级按钮
调用编辑视图既有的脏状态返回逻辑，不能绕过未保存确认。移动 Web 不渲染桌面拖拽条。

## 顶栏右侧按钮

自动化与插件市场两个主视图都用这条 48px 顶栏（`AutomationsMainBreadcrumbFrame`），
都不渲染 `WorkspaceHeader`。所以对话页顶栏里的帮助入口和自绘窗控在这两页没有挂载点。
Windows/Linux 主窗口是 `frame: false`，缺少窗控时用户无法最小化、最大化或关闭窗口。

- 面包屑在左，按钮区在右。按钮区是 `[app-region:no-drag]`，其余部分保持可拖动。
- 桌面端三个平台都显示问号帮助按钮 `WorkspaceHelpMenuButton`。
- Windows/Linux 在帮助按钮右侧再显示 `DesktopWindowControls`（最小化、最大化/还原、关闭）。
  macOS 红绿灯由系统绘制，不显示自绘窗控。平台由 `WorkspaceShellLayout` 的
  `usesInlineWindowControls` 注入，frame 内不判断 UA。
- 只放这两类按钮，不放终端、侧栏开关、编辑器组和分享：这两页不渲染终端面板和侧栏面板。
- 按钮区右内边距、按钮尺寸和间距与对话页 `WorkspaceHeader` 一致（`pr-2`、`gap-0.5`、
  32px 按钮垂直居中）。Windows/Linux 的窗控位置与对话页窗控重合。
- Web / 手机远控不渲染这条顶栏，也不显示这些按钮。
- E2E：`packages/desktop/test/e2e/ui-shell/navigation/manual-review/pending/main-view-caption-actions.test.ts`。

## 侧栏收起时的左侧安全区

侧栏收起后，左上角浮层（`DesktopTopOverlay`：macOS 红绿灯与侧栏开关、前进后退、新建、
更新；Windows/Linux 为 Logo 开关与同组按钮）悬浮在内容区顶栏上。对话页 `WorkspaceHeader`
和 Side Pane 完整视图 tab 栏都用 `resolveTopOverlayLeadingPaddingClass` 让出这块区域。

- 自动化（含闲时任务编辑页）与插件市场主视图的顶栏复用同一函数，由 `WorkspaceShellLayout`
  计算后注入 `AutomationsMainBreadcrumbFrame`，作用在 48px 顶栏左侧。不在 frame 内另写
  按平台的硬编码留白。
- 侧栏展开时函数返回 `false`，顶栏不加左侧留白，面包屑紧贴内容区左缘。
- 面包屑区仍是 `min-w-0 flex-1` 且截断，不会压到右侧帮助按钮和 Windows/Linux 窗控。
- E2E 同上文件 MVCA03：侧栏展开、收起两种状态下，面包屑与左上角浮层操作区、右侧窗控的
  boundingRect 都不相交；Linux 容器里没有 macOS 红绿灯，以浮层操作区为断言对象。

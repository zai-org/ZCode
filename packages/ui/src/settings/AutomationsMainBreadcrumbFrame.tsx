import { useState, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { DesktopWindowControls } from "@/DesktopWindowControls.js";
import { WorkspaceHelpMenuButton } from "@/WorkspaceHelpMenuButton.js";
import {
  SettingsBreadcrumbProvider,
  SettingsHeaderBreadcrumb,
  type SettingsBreadcrumbItem,
} from "@/settings/SettingsHeaderBreadcrumb.js";

/**
 * 工作区 Automations 不经过 SettingsPage，编辑页的面包屑上报需要 Provider 接收，
 * 所以桌面顶栏只剩空拖拽区；这里让工作区入口复用设置页的同一套面包屑合同。
 */
export function AutomationsMainBreadcrumbFrame({
  ariaLabel,
  children,
  isDesktop,
  leadingInsetClassName,
  sectionLabel,
  showWindowControls,
}: {
  ariaLabel: string;
  children: ReactNode;
  isDesktop: boolean;
  /** 侧栏收起时让出左上角浮层的留白，由 WorkspaceShellLayout 按 resolveTopOverlayLeadingPaddingClass 注入。 */
  leadingInsetClassName: string | false;
  sectionLabel: string;
  /** Windows/Linux 自绘窗控平台为 true，由 WorkspaceShellLayout 的 usesInlineWindowControls 注入。 */
  showWindowControls: boolean;
}) {
  const [items, setItems] = useState<readonly SettingsBreadcrumbItem[]>([]);

  return (
    <SettingsBreadcrumbProvider onItemsChange={setItems} sectionLabel={sectionLabel}>
      <div className="flex min-h-0 flex-1 flex-col">
        {isDesktop ? (
          <div
            className={cn(
              "flex h-12 shrink-0 items-center [app-region:drag]",
              // Bug 原因：这条顶栏替代了 WorkspaceHeader，却没有沿用它的左侧留白；侧栏收起后
              // 左上角浮层（macOS 红绿灯与侧栏开关、前进后退、新建）直接压在面包屑标题上。
              // 这里复用 WorkspaceHeader 的同一规则，不按平台另写留白。
              leadingInsetClassName,
            )}
            data-testid="automations-main-drag-region"
          >
            <div className="flex h-full min-w-0 flex-1">
              <SettingsHeaderBreadcrumb ariaLabel={ariaLabel} items={items} />
            </div>
            {/* Bug 原因：自动化、插件市场主视图不渲染 WorkspaceHeader，帮助入口和 Windows/Linux
                自绘窗控（主窗口 frame:false）随之消失，用户无法最小化、最大化或关闭窗口。
                这里只补帮助和窗控；pr-2 与 gap-0.5 对齐 WorkspaceHeader 的 p-2 与按钮间距，
                窗控与对话页位置重合。这两页没有终端和侧栏面板，不放对应开关。 */}
            <div className="flex shrink-0 items-center gap-0.5 pr-2 [app-region:no-drag]">
              <WorkspaceHelpMenuButton isDesktop={isDesktop} />
              {showWindowControls ? <DesktopWindowControls /> : null}
            </div>
          </div>
        ) : null}
        {children}
      </div>
    </SettingsBreadcrumbProvider>
  );
}

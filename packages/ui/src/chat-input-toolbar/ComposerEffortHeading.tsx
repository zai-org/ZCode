import { cn } from "@/components/lib/utils.js";
import { RollingToolbarLabel } from "@/chat-input-toolbar/RollingToolbarLabel.js";
import { ControlShortcutBadge } from "@/ControlShortcutBadge.js";

export function ComposerEffortHeading({
  label,
  value,
  empty = false,
  shortcut,
}: {
  label: string;
  value: string;
  /** 档位为空：value 是占位文案，使用与自主模式相同的蓝色语义 token。 */
  empty?: boolean;
  shortcut?: string;
}) {
  return (
    <div className="mb-1 flex items-center gap-2 text-ui-base">
      <span className="shrink-0 text-ui-sm text-foreground-subtle">{label}</span>
      {/* 占位文案可能很长（如俄文）：只让值区收缩并单行截断，标题和快捷键不被挤掉，弹层宽度不变。
          RollingToolbarLabel 的外层限宽、内层文字截断，与工具栏模型名同一写法。 */}
      <span
        data-testid="composer-thought-value"
        data-composer-thought-empty={empty || undefined}
        className={cn(
          "min-w-0 truncate [&>span]:max-w-full [&>span>span]:block [&>span>span]:truncate",
          empty && "text-icon-blue",
        )}
      >
        <RollingToolbarLabel label={value} />
      </span>
      {/* 通用 Kbd 的 muted 颜色在当前主题未定义；与工具栏 Tooltip 复用同一键帽避免裸文字。 */}
      {shortcut ? (
        <ControlShortcutBadge className="ml-auto shrink-0" data-testid="composer-effort-shortcut">
          {shortcut}
        </ControlShortcutBadge>
      ) : null}
    </div>
  );
}

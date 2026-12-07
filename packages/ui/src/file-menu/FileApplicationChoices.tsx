import { useMemo } from "react";
import { ContextMenuItem } from "@/components/ui/context-menu.js";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu.js";
import { DefaultFileApplicationLabel } from "@/file-menu/DefaultFileApplicationLabel.js";
import { FileApplicationIcon } from "@/file-menu/FileApplicationIcon.js";
import { FileApplicationSubmenu } from "@/file-menu/FileApplicationSubmenu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { getEditorDisplayName } from "@/lib/openWithEditors.js";

interface ApplicationChoice {
  id: string;
  name: string;
  iconDataUrl?: string;
  isDefault?: boolean;
}

/** 少量候选直接可见；默认快捷项占同一个名额，更多菜单只接收剩余项。 */
const DIRECT_LIMIT = 3;

/** 候选区占用的行数：最多 3 个直出 + 1 行「更多打开方式」。 */
export function fileApplicationRowCount(applicationCount: number) {
  return Math.min(applicationCount, DIRECT_LIMIT) + (applicationCount > DIRECT_LIMIT ? 1 : 0);
}

export function FileApplicationChoices<T extends ApplicationChoice>({
  applications,
  loading = false,
  disabled = false,
  variant = "dropdown",
  onSelect,
  onOpenDefault,
  predictedCount,
}: {
  applications: readonly T[];
  loading?: boolean;
  /** 查询中预计的候选数（来自 useFileApplications）；不传时只占一行。 */
  predictedCount?: number;
  disabled?: boolean;
  variant?: "dropdown" | "context";
  onSelect: (application: T) => void;
  onOpenDefault?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const ordered = useMemo(() => {
    const unique = new Map<string, T>();
    for (const application of applications)
      if (!unique.has(application.id)) unique.set(application.id, application);
    return [...unique.values()].sort(
      (left, right) => Number(Boolean(right.isDefault)) - Number(Boolean(left.isDefault)),
    );
  }, [applications]);
  const direct = ordered.slice(0, DIRECT_LIMIT);
  const remaining = ordered.slice(DIRECT_LIMIT);
  const Item = variant === "context" ? ContextMenuItem : DropdownMenuItem;
  return (
    <>
      {direct.map((application) => (
        <Item
          key={application.id}
          data-file-application-direct={application.id}
          // 同高度换了应用（刷新后顺序变化）也要让防误点生效。
          data-menu-layout-key={application.id}
          disabled={disabled}
          onSelect={() => onSelect(application)}
        >
          {application.isDefault ? (
            <DefaultFileApplicationLabel application={{ ...application, isDefault: true }} />
          ) : (
            <>
              <FileApplicationIcon
                applicationId={application.id}
                iconDataUrl={application.iconDataUrl}
              />
              <span
                className="min-w-0 flex-1 truncate"
                title={getEditorDisplayName(application, intl)}
              >
                {getEditorDisplayName(application, intl)}
              </span>
            </>
          )}
        </Item>
      ))}
      {remaining.length > 0 && (
        <FileApplicationSubmenu
          variant={variant}
          applications={remaining}
          disabled={disabled}
          onSelect={onSelect}
          label={intl.formatMessage({ id: "fileActions.moreOpenWith" })}
        />
      )}
      {ordered.length === 0 &&
        (loading ? (
          // 查询中按预计行数占位，结果回来时下方「在资源管理器中打开」等固定项不再被挤走。
          <FileApplicationPlaceholderRows
            Item={Item}
            label={intl.formatMessage({ id: "common.loading" })}
            predictedCount={predictedCount}
          />
        ) : onOpenDefault ? (
          <Item disabled={disabled} onSelect={onOpenDefault}>
            <DefaultFileApplicationLabel />
          </Item>
        ) : null)}
    </>
  );
}

function FileApplicationPlaceholderRows({
  Item,
  label,
  predictedCount,
}: {
  Item: typeof ContextMenuItem | typeof DropdownMenuItem;
  label: string;
  predictedCount?: number;
}) {
  const predicted = predictedCount ?? 1;
  const rows = Math.max(1, fileApplicationRowCount(predicted));
  const hasMoreSlot = predicted > DIRECT_LIMIT;
  return (
    <>
      {Array.from({ length: rows }, (_, index) => (
        <Item
          key={index}
          disabled
          aria-hidden={index > 0 ? true : undefined}
          aria-label={index === 0 ? label : undefined}
          data-file-application-placeholder=""
          // 「更多打开方式」是子菜单触发行，行高比普通项小；占位必须与真实行逐行等高，结果回来才不挪位。
          className={hasMoreSlot && index === rows - 1 ? "text-ui-base" : undefined}
        >
          <span
            aria-hidden="true"
            className="size-4 shrink-0 animate-pulse rounded bg-menu-hover"
          />
          <span aria-hidden="true" className="relative min-w-0 flex-1">
            {/* 隐形文字撑出与真实菜单项相同的行高。 */}
            <span className="invisible">{label}</span>
            <span
              className="absolute inset-y-0 left-0 my-auto h-3 animate-pulse rounded bg-menu-hover"
              style={{ width: `${[62, 48, 56, 40][index % 4]}%` }}
            />
          </span>
        </Item>
      ))}
    </>
  );
}

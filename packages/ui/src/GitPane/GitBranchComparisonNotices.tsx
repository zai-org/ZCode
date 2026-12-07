import { useState, type ReactNode } from "react";
import { AlertTriangleIcon, CircleHelp } from "lucide-react";
import type {
  GitBranchComparisonFailure,
  GitBranchFailureCopy,
  GitBranchTruncationNoticeProps,
} from "./contract.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

// 交互沿用设置页 ModelConfigHelp：鼠标移入、键盘聚焦打开；触屏没有 hover，点击打开。
// 内容有多行，触屏也要能看到，所以用 Popover 而不是 Tooltip。
function GitHelpPopoverButton({ testId, children }: { testId: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { intl } = useZCodeIntl();
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="size-6 shrink-0 text-current"
          data-testid={`${testId}-help`}
          aria-label={intl.formatMessage({ id: "git.help.open" })}
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse") setOpen(true);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") setOpen(false);
          }}
          onFocus={() => setOpen(true)}
          onClick={(event) => {
            // 已由 hover/focus 打开时，阻止 Radix 把点击当成关闭。
            event.preventDefault();
            setOpen(true);
          }}
        >
          <CircleHelp className="size-3.5" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        role="tooltip"
        data-testid={`${testId}-help-content`}
        align="end"
        collisionPadding={12}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        className="w-80 max-w-[calc(100vw-1.5rem)] max-h-[min(28rem,calc(100vh-2rem))] space-y-2 overflow-y-auto p-3 text-left text-ui-sm leading-relaxed"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

function HelpFacts({ rows }: { rows: Array<{ label: string; value: string }> }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="text-foreground-subtle">{row.label}</dt>
          <dd className="break-all tabular-nums">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function GitBranchTruncationNotice({
  truncation,
  shownCount,
  comparisonLabel,
}: GitBranchTruncationNoticeProps) {
  const { intl, locale } = useZCodeIntl();
  const number = new Intl.NumberFormat(locale);
  const msg = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const shown = number.format(shownCount);
  const facts = [
    {
      label: msg("git.branchComparison.help.shownLabel"),
      value: truncation.total
        ? msg("git.branchComparison.help.shownOfTotal", {
            shown,
            total: number.format(truncation.total.files),
          })
        : msg("git.branchComparison.help.shownOnly", { shown }),
    },
    ...(comparisonLabel
      ? [{ label: msg("git.branchComparison.help.compareLabel"), value: comparisonLabel }]
      : []),
  ];
  return (
    <div
      role="status"
      data-testid="git-branch-comparison-truncated"
      className="mx-3 mb-2 flex items-center gap-2 rounded-lg bg-warning-surface py-1 pr-1 pl-3 text-ui-sm text-warning-surface-foreground"
    >
      <AlertTriangleIcon className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 py-1">
        {msg("git.branchComparison.truncated", { shown })}
      </span>
      <GitHelpPopoverButton testId="git-branch-comparison-truncated">
        <p className="font-medium">{msg("git.branchComparison.truncatedHelp.title")}</p>
        <p>
          {msg("git.branchComparison.truncatedHelp.body", {
            limit: `${number.format(truncation.limitBytes / 1024)} KB`,
          })}
        </p>
        <HelpFacts rows={facts} />
        <p className="text-foreground-subtle">{msg("git.branchComparison.truncatedHelp.hint")}</p>
      </GitHelpPopoverButton>
    </div>
  );
}

/** 分支对比失败时空状态的文案；no-common-history 带说明浮层。intl 由调用方传入，保持 useMemo 依赖稳定。 */
export function getGitBranchFailureCopy(
  intl: ReturnType<typeof useZCodeIntl>["intl"],
  failure: GitBranchComparisonFailure,
): GitBranchFailureCopy {
  if (failure.code === "failed") {
    return {
      title: intl.formatMessage({ id: "git.error.title" }),
      description: intl.formatMessage(
        { id: "git.error.description" },
        { message: failure.message },
      ),
    };
  }

  const values = {
    branch: failure.branchName ?? "HEAD",
    upstream: failure.trackingBranchName,
  };
  const msg = (id: string) => intl.formatMessage({ id }, values);
  return {
    title: msg("git.branchComparison.noCommonHistory.title"),
    description: msg("git.branchComparison.noCommonHistory.description"),
    help: (
      <GitHelpPopoverButton testId="git-branch-comparison-no-common-history">
        <p className="font-medium">{msg("git.branchComparison.noCommonHistory.helpTitle")}</p>
        <p>{msg("git.branchComparison.noCommonHistory.helpBody")}</p>
        <ul className="list-disc space-y-1 pl-4">
          <li>{msg("git.branchComparison.noCommonHistory.reasonWrongUpstream")}</li>
          <li>{msg("git.branchComparison.noCommonHistory.reasonForcePush")}</li>
          <li>{msg("git.branchComparison.noCommonHistory.reasonShallow")}</li>
        </ul>
        <p className="text-foreground-subtle">
          {msg("git.branchComparison.noCommonHistory.helpHint")}
        </p>
      </GitHelpPopoverButton>
    ),
  };
}

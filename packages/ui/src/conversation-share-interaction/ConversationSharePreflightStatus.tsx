import type {
  ConversationSharePreflightState,
  ConversationSharePreflightStatusProps,
} from "@/conversation-share-interaction/contract.js";
export type {
  ConversationSharePreflightState,
  ConversationSharePreflightStatusProps,
} from "@/conversation-share-interaction/contract.js";
import { memo } from "react";
import { AlertCircle, AlertTriangle, Info } from "lucide-react";
import type { ConversationShareFailureIssue } from "@/conversation-share-interaction/contract.js";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  formatConversationShareIssueValues,
  resolveConversationShareIssueMessageId,
  resolveConversationShareWarningMessageId,
} from "@/lib/conversationShareError.js";
import { ConversationShareWarningGroups } from "@/conversation-share-interaction/ConversationShareWarningGroups.js";

// 修复原因：memo 组件的默认对象每次创建会破坏引用稳定性；idle 默认值仅供读取。
const DEFAULT_PREFLIGHT: ConversationSharePreflightState = {
  status: "idle",
};

function ConversationSharePreflightStatusImpl({
  onDeselectTurn,
  onRetryPreflight,
  preflight = DEFAULT_PREFLIGHT,
}: ConversationSharePreflightStatusProps) {
  const { intl, locale } = useZCodeIntl();
  const blockingIssues = "blockingIssues" in preflight ? preflight.blockingIssues : [];
  const skippableWarnings = "skippableWarnings" in preflight ? preflight.skippableWarnings : [];
  const deferredIssues = "deferredIssues" in preflight ? preflight.deferredIssues : [];
  const checking =
    preflight.status === "checking" || preflight.status === "stale" || preflight.status === "idle";
  const statusCount = blockingIssues.length || skippableWarnings.length || deferredIssues.length;
  const statusLabel = checking
    ? intl.formatMessage({ id: "conversationShare.partial.preflightChecking" })
    : blockingIssues.length > 0
      ? intl.formatMessage({ id: "conversationShare.partial.preflightBlocked" })
      : skippableWarnings.length > 0
        ? intl.formatMessage({ id: "conversationShare.warning.popoverTitle" })
        : deferredIssues.length > 0
          ? intl.formatMessage({
              id: "conversationShare.partial.preflightDeferred",
            })
          : "";
  const triggerLabel = intl.formatMessage({
    id:
      blockingIssues.length > 0
        ? "conversationShare.preflight.reviewIssues"
        : skippableWarnings.length > 0
          ? "conversationShare.preflight.reviewSkipped"
          : "conversationShare.preflight.reviewDeferred",
  });
  const renderIssues = (issues: readonly ConversationShareFailureIssue[], blocking: boolean) =>
    issues.length > 0 ? (
      <ul className="grid gap-2 text-ui-base">
        {issues.map((issue, index) => (
          <li key={`${issue.code}-${issue.rowId ?? "global"}-${index}`} className="grid gap-1">
            <span>
              {intl.formatMessage(
                {
                  id: blocking
                    ? resolveConversationShareIssueMessageId(issue)
                    : resolveConversationShareWarningMessageId(issue),
                },
                formatConversationShareIssueValues(issue, locale),
              )}
            </span>
            {blocking && issue.productTurnId !== undefined && onDeselectTurn ? (
              <button
                type="button"
                className="w-fit text-ui-sm font-medium text-foreground underline underline-offset-2"
                onClick={() => onDeselectTurn(issue.productTurnId!)}
              >
                {intl.formatMessage({ id: "conversationShare.issue.deselectTurn" })}
              </button>
            ) : null}
            {blocking && issue.scope === "transport" && onRetryPreflight ? (
              <button
                type="button"
                data-testid="conversation-share-preflight-retry"
                className="w-fit text-ui-sm font-medium text-foreground underline underline-offset-2"
                onClick={onRetryPreflight}
              >
                {intl.formatMessage({ id: "conversationShare.issue.retryPreflight" })}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    ) : null;

  // 浮窗的检查态由范围按钮承载，此处只保留可操作的诊断，避免多占一行。
  if (checking || statusCount === 0) return null;

  return (
    <section
      data-conversation-share-keep-open="selection-dock"
      data-testid="conversation-share-selection-dock"
      className="flex items-center text-ui-sm text-foreground"
    >
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="conversation-share-selection-preflight-status"
            aria-label={triggerLabel}
            title={statusLabel}
            aria-busy={checking}
            className="flex min-w-0 items-start gap-1.5 text-left text-ui-sm leading-5 text-foreground-subtle hover:text-foreground"
          >
            {blockingIssues.length > 0 ? (
              <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
            ) : skippableWarnings.length > 0 ? (
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            ) : (
              <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0">{triggerLabel}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          collisionPadding={12}
          data-testid="conversation-share-selection-preflight-popover"
          className="w-96 max-w-[calc(100vw-1.5rem)] gap-2 p-3"
        >
          <PopoverTitle className="text-ui-base font-medium">{statusLabel}</PopoverTitle>
          {/* 阻断项与延后确认项单独列出；非阻断 warning 与成功浮窗共用分组列表。 */}
          <div className="grid max-h-56 gap-3 overflow-y-auto">
            {renderIssues(blockingIssues, true)}
            {skippableWarnings.length > 0 ? (
              <ConversationShareWarningGroups warnings={skippableWarnings} />
            ) : null}
            {renderIssues(deferredIssues, false)}
          </div>
        </PopoverContent>
      </Popover>
    </section>
  );
}

export const ConversationSharePreflightStatus = memo(ConversationSharePreflightStatusImpl);

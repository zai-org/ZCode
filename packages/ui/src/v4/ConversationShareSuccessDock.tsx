import { useEffect, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { CheckCircle2, CircleAlert, Copy, ExternalLink, X } from "lucide-react";
import { Input } from "@/components/ui/input.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ConversationShareDisplayWarnings } from "@/store/conversationShareSelectionStore.js";
import { ConversationShareWarningGroups } from "@/conversation-share-interaction/ConversationShareWarningGroups.js";

export interface ConversationShareSuccessDockProps {
  url?: string;
  title: string;
  warnings?: ConversationShareDisplayWarnings | null;
  onOpen: () => void;
  onCopy: () => void | Promise<boolean>;
  onDismiss: () => void;
}

export function ConversationShareSuccessDock({
  url,
  title,
  warnings = null,
  onOpen,
  onCopy,
  onDismiss,
}: ConversationShareSuccessDockProps) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsTooltipOpen, setDetailsTooltipOpen] = useState(false);
  const { intl } = useZCodeIntl();
  const detailsLabel = intl.formatMessage({ id: "conversationShare.warning.details" });

  return (
    // 分享 dock 曾在同一输入区额外叠加 popover ring、阴影和固定宽度，
    // 切换时会产生不必要的层级光晕；这里只继承普通 Composer 的基础输入 surface。
    <section
      data-conversation-share-keep-open="success-dock"
      data-testid="conversation-share-success-dock"
      className={cn("w-full overflow-hidden text-foreground", "flex flex-col gap-3 bg-popover p-3")}
    >
      <div className={cn("flex justify-between gap-3", "items-center")}>
        <div
          data-testid="conversation-share-success-status"
          role="status"
          aria-live="polite"
          className={cn("flex min-w-0 gap-2", "items-center")}
        >
          <CheckCircle2 className={"size-4 shrink-0 text-success"} aria-hidden="true" />
          <div className="min-w-0">
            <p className={cn("font-medium text-foreground", "text-ui-lg")}>
              {intl.formatMessage({ id: "conversationShare.result.title" })}
            </p>
            {null}
          </div>
        </div>
        <button
          type="button"
          data-testid="conversation-share-success-dismiss"
          aria-label={intl.formatMessage({
            id: "conversationShare.result.dismiss",
          })}
          onClick={onDismiss}
          className="flex size-7 shrink-0 items-center justify-center rounded-lg text-foreground-subtle outline-none transition-colors hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-input-border-focused"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div className={"grid gap-1"}>
        {null}
        <p
          data-testid="conversation-share-result-title"
          className={cn("min-w-0 text-ui-base text-foreground", "line-clamp-2 break-words")}
          title={title}
        >
          {title}
        </p>
      </div>

      {url ? (
        <Input
          size="lg"
          readOnly
          aria-label={intl.formatMessage({
            id: copied ? "conversationShare.copySucceeded" : "conversationShare.copyLink",
          })}
          value={url}
          onFocus={(event) => event.currentTarget.select()}
          className={"truncate"}
        />
      ) : null}
      {warnings && warnings.issues.length > 0 ? (
        // 提示条不写数量：降级提示不是文件，混在一起计数会误导；明细在 (!) 打开的 Popover 里分组列出。
        <div
          data-testid="conversation-share-success-warning"
          className="flex items-center justify-between gap-2 rounded-lg bg-warning-surface px-3 py-2 text-ui-base text-warning-surface-foreground"
        >
          <p className="min-w-0">
            {intl.formatMessage({ id: "conversationShare.warning.banner" })}
          </p>
          <Popover open={detailsOpen} onOpenChange={setDetailsOpen}>
            {/* Tooltip 始终受控：Popover 打开时压住提示；open 在 undefined 与布尔间切换会触发 React 受控告警。 */}
            <Tooltip open={detailsTooltipOpen && !detailsOpen} onOpenChange={setDetailsTooltipOpen}>
              <TooltipTrigger asChild>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={detailsLabel}
                    data-testid="conversation-share-success-warning-details"
                    className="shrink-0 rounded-md text-warning-surface-foreground"
                  >
                    <CircleAlert className="size-3.5" aria-hidden="true" />
                  </Button>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent side="top">{detailsLabel}</TooltipContent>
            </Tooltip>
            <PopoverContent
              side="top"
              align="end"
              collisionPadding={12}
              data-testid="conversation-share-success-warning-popover"
              className="w-96 max-w-[calc(100vw-1.5rem)] gap-2 p-3"
            >
              <PopoverTitle className="text-ui-base font-medium">
                {intl.formatMessage({ id: "conversationShare.warning.popoverTitle" })}
              </PopoverTitle>
              <div className="max-h-56 overflow-y-auto">
                <ConversationShareWarningGroups
                  warnings={warnings.issues}
                  omittedCount={warnings.omittedIssueCount}
                />
              </div>
            </PopoverContent>
          </Popover>
        </div>
      ) : null}

      <div data-testid="conversation-share-success-actions" className={"grid grid-cols-2 gap-2"}>
        <Button
          type="button"
          size="lg"
          variant="outline"
          className={"h-10 min-w-0"}
          data-testid="conversation-share-open-browser"
          onClick={onOpen}
        >
          <ExternalLink aria-hidden="true" />
          <span className="truncate">
            {intl.formatMessage({ id: "conversationShare.result.openInBrowser" })}
          </span>
        </Button>
        <Button
          type="button"
          size="lg"
          className={"h-10 min-w-0"}
          data-testid="conversation-share-copy-link"
          onClick={() => {
            void Promise.resolve(onCopy())
              .then((success) => {
                if (success) setCopied(true);
              })
              .catch(() => setCopied(false));
          }}
        >
          <Copy aria-hidden="true" />
          <span className="truncate">
            {intl.formatMessage({
              id: copied ? "conversationShare.copySucceeded" : "conversationShare.copyLink",
            })}
          </span>
        </Button>
      </div>
    </section>
  );
}

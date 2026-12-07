import { useState } from "react";
import { XIcon } from "lucide-react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";
import { SidePaneLauncherRow } from "@/plugin-ui/index.js";
import {
  getBrowserVisitScopeKey,
  useBrowserRecentVisits,
  removeBrowserRecentVisit,
} from "@/store/browserRecentVisitsStore.js";
import type { NewTabLauncherProps } from "@/new-tab-launcher/contract.js";
import { NewTabSearch } from "@/new-tab-launcher/NewTabSearch.js";
import { RecentVisitPreview } from "@/new-tab-launcher/RecentVisitPreview.js";

export function NewTabLauncher(props: NewTabLauncherProps) {
  const { intl } = useZCodeIntl();
  const message = (name: string) => intl.formatMessage({ id: `newTab.${name}` });
  const [expanded, setExpanded] = useState(false);
  const scopeKey = props.supportsBrowser
    ? getBrowserVisitScopeKey({
        workspaceKey: props.workspaceKey,
        remoteSessionId: props.remoteSessionId,
      })
    : null;
  const visits = useBrowserRecentVisits(scopeKey);
  return (
    <>
      <NewTabSearch {...props} visits={visits} />
      <section className="min-w-0" aria-label={message("open")} data-testid="new-tab-tools">
        <div className="mb-2 flex items-center justify-between pl-2">
          <h2 className="text-ui-lg font-semibold text-foreground">{message("open")}</h2>
        </div>
        <div className="grid min-w-0 grid-cols-1 gap-x-8 gap-y-1 @min-[36rem]/launcher:grid-cols-2">
          {props.tools.map((tool) => (
            <SidePaneLauncherRow
              key={tool.id}
              itemId={tool.id}
              icon={tool.icon}
              label={tool.label}
              description={tool.description}
              onOpen={tool.onOpen}
            />
          ))}
        </div>
      </section>
      {props.supportsBrowser && visits.length > 0 ? (
        <section className="min-w-0" data-testid="new-tab-recent">
          <h2 className="mb-3 pl-2 text-ui-lg font-semibold text-foreground">
            {message("recent")}
          </h2>
          {/* 按侧栏容器宽度分列，避免宽窗口中的窄面板挤压卡片；每行最多四个。 */}
          <div className="grid grid-cols-1 gap-4 @min-[24rem]/launcher:grid-cols-2 @min-[36rem]/launcher:grid-cols-3 @min-[48rem]/launcher:grid-cols-4">
            {visits.slice(0, expanded ? undefined : 8).map((visit, index) => (
              <div
                key={visit.url}
                // 与列数共用容器断点，避免另存宽度状态导致卡片数量和布局不同步。
                className={`group relative min-w-0 ${!expanded && index >= 6 ? "hidden @min-[48rem]/launcher:block" : !expanded && index >= 3 ? "hidden @min-[24rem]/launcher:block" : ""}`}
                data-testid="new-tab-recent-card"
              >
                <button
                  type="button"
                  className="flex w-full min-w-0 flex-col items-center gap-2 rounded-xl text-center"
                  onClick={() => props.onOpenBrowserUrl(visit.url)}
                  title={visit.url}
                >
                  <div className="flex aspect-[4/3] w-full items-center justify-center rounded-xl bg-surface group-hover:bg-surface-hover">
                    <RecentVisitPreview preview={visit.previewDataUrl} favicon={visit.faviconUrl} />
                  </div>
                  <span className="w-full truncate text-ui-base text-foreground">
                    {visit.title || visit.url}
                  </span>
                  <span className="w-full truncate text-ui-sm text-foreground-subtle">
                    {visit.url}
                  </span>
                </button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="absolute right-1 top-1 rounded-full bg-black/50 text-white hover:bg-black/65 hover:text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 compact-web:opacity-100"
                  aria-label={`${message("remove")} ${visit.title || visit.url}`}
                  onClick={() => removeBrowserRecentVisit(scopeKey, visit.url)}
                >
                  <XIcon className="size-4" />
                </Button>
              </div>
            ))}
          </div>
          {visits.length > 3 ? (
            <Button
              variant="ghost"
              size="sm"
              className={`mt-3 ${!expanded && visits.length <= 6 ? "@min-[24rem]/launcher:hidden" : !expanded && visits.length <= 8 ? "@min-[48rem]/launcher:hidden" : ""}`}
              onClick={() => setExpanded((value) => !value)}
            >
              {message(expanded ? "showLess" : "showMore")}
            </Button>
          ) : null}
        </section>
      ) : null}
    </>
  );
}

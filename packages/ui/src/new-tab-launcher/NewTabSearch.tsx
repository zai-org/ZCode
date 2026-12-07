import { FileDisplayIcon, resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import { useEffect, useId, useRef, useState } from "react";
import { SearchIcon } from "lucide-react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Input } from "@/components/ui/input.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover.js";
import type { BrowserVisitRecord } from "@/store/browserRecentVisitsStore.js";
import type { NewTabLauncherProps } from "@/new-tab-launcher/contract.js";
import { useFileSearch, resolveWebUrl } from "@/new-tab-launcher/useFileSearch.js";
import { VisitIcon } from "@/new-tab-launcher/VisitIcon.js";

type Props = Pick<
  NewTabLauncherProps,
  "workspacePath" | "workspaceIdentity" | "supportsBrowser" | "onOpenBrowserUrl" | "onOpenFile"
> & { visits: BrowserVisitRecord[] };
export function NewTabSearch(props: Props) {
  const { intl } = useZCodeIntl();
  const message = (name: string) => intl.formatMessage({ id: `newTab.${name}` });
  const [input, setInput] = useState("");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const query = input.trim();
  const search = useFileSearch(query, props.workspacePath, props.workspaceIdentity, open);
  // 裸文件名和域名形态重叠；必须等待当前查询，不能在文件结果到达前回车跳转网站。
  const directUrl = props.supportsBrowser ? resolveWebUrl(query, false) : null;
  const url =
    directUrl ??
    (props.supportsBrowser && search.status === "ready" && !search.files.length
      ? resolveWebUrl(query)
      : null);
  const results = [
    ...(url
      ? [
          {
            id: `url:${url}`,
            kind: "url",
            title: message("openWebsite"),
            detail: url,
            icon: null,
            open: () => props.onOpenBrowserUrl(url),
          },
        ]
      : []),
    ...search.files.map((file) => ({
      id: `file:${file.path}`,
      kind: "file",
      title: file.name,
      detail: file.relativePath,
      // 统一 FileIcon 会丢失文件类型；与命令中心复用同一解析和资源回退。
      icon: resolveFileDisplayDescriptor(file.path).fileIconSrc,
      open: () => props.onOpenFile(file.path),
    })),
    ...props.visits
      .filter(
        (visit) =>
          (!query ||
            `${visit.title} ${visit.url}`
              .toLocaleLowerCase()
              .includes(query.toLocaleLowerCase())) &&
          visit.url !== url,
      )
      .slice(0, 8)
      .map((visit) => ({
        id: `visit:${visit.url}`,
        kind: "visit",
        title: visit.title || visit.url,
        detail: visit.url,
        icon: visit.faviconUrl,
        open: () => props.onOpenBrowserUrl(visit.url),
      })),
  ];
  const activeIndex = Math.min(selected, Math.max(results.length - 1, 0));
  const select = (index: number) => {
    const item = results[index];
    // 非显式网址的默认动作必须等文件查询结束，避免加载中的历史项抢先打开。
    if (search.status === "loading" && !directUrl) return;
    if (item) {
      setOpen(false);
      item.open();
    }
  };
  useEffect(() => {
    if (open)
      document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, listId, open]);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div className="relative w-full">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-foreground-subtle"
          />
          <Input
            ref={inputRef}
            data-testid="new-tab-search"
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={open && results.length ? `${listId}-${activeIndex}` : undefined}
            aria-label={message(props.supportsBrowser ? "searchPlaceholder" : "filesPlaceholder")}
            placeholder={message(props.supportsBrowser ? "searchPlaceholder" : "filesPlaceholder")}
            className="h-12 w-full rounded-full bg-surface pl-11 pr-4 text-ui-base compact-web:text-mobile-input-safe"
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
              setSelected(0);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setOpen(true);
                setSelected(
                  Math.max(
                    0,
                    Math.min(
                      results.length - 1,
                      activeIndex + (event.key === "ArrowDown" ? 1 : -1),
                    ),
                  ),
                );
              }
              if (event.key === "Enter" && open && results.length) {
                event.preventDefault();
                select(activeIndex);
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setOpen(false);
              }
              if (event.key === "Tab") setOpen(false);
            }}
          />
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) gap-0 bg-menu p-1.5"
        data-testid="new-tab-results"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (inputRef.current?.contains(event.target as Node)) event.preventDefault();
        }}
      >
        <div
          id={listId}
          role="listbox"
          aria-label={message("results")}
          className="max-h-80 overflow-y-auto"
        >
          {results.map((item, index) => (
            <div
              key={item.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              data-testid={`new-tab-result-${item.kind}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => select(index)}
              onMouseMove={() => setSelected(index)}
              className={`flex min-w-0 cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-ui-base ${index === activeIndex ? "bg-menu-hover" : ""}`}
            >
              {item.kind === "file" ? (
                <FileDisplayIcon src={item.icon!} size={16} className="shrink-0" />
              ) : (
                <VisitIcon url={item.icon} />
              )}
              <div
                className="flex min-w-0 items-baseline gap-2"
                title={`${item.title} — ${item.detail}`}
              >
                <span className="max-w-[60%] shrink-0 truncate text-foreground">{item.title}</span>
                <span className="truncate text-foreground-subtle">— {item.detail}</span>
              </div>
            </div>
          ))}
        </div>
        {search.status === "loading" ? (
          <p role="status" className="px-3 py-2 text-ui-sm text-foreground-subtle">
            {message("loading")}
          </p>
        ) : null}
        {search.status === "error" ? (
          <div
            role="status"
            className="flex items-center justify-between gap-2 px-3 py-2 text-ui-sm text-foreground-subtle"
          >
            <span>{message("searchError")}</span>
            <Button variant="ghost" size="sm" onClick={search.retry}>
              {message("retry")}
            </Button>
          </div>
        ) : null}
        {!results.length && search.status === "ready" ? (
          <p role="status" className="px-3 py-2 text-ui-sm text-foreground-subtle">
            {message(query ? "noResults" : "noRecent")}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

import { useMemo } from "react";
import { create } from "zustand";
import { writeSafeLocalStorage } from "@/lib/browserEnvironment.js";

export interface BrowserVisitScope {
  workspaceKey: string;
  remoteSessionId?: string;
}

export interface BrowserVisitRecord {
  url: string;
  title: string;
  faviconUrl: string | null;
  lastVisitedAt: number;
  previewDataUrl?: string;
}

interface BrowserRecentVisitsState {
  scopes: Record<string, BrowserVisitRecord[]>;
}

const MAX_RECENT_VISITS = 20;
const MAX_RECENT_VISIT_SCOPES = 50;
const MAX_PERSISTED_FAVICON_URL_LENGTH = 2 * 1024;
const STORAGE_KEY_PREFIX = "zcode-browser-recent-visits:";

function normalizePersistedVisit(record: BrowserVisitRecord): BrowserVisitRecord {
  const faviconUrl = record.faviconUrl;
  const safeFaviconUrl =
    faviconUrl && faviconUrl.length <= MAX_PERSISTED_FAVICON_URL_LENGTH && isHttpUrl(faviconUrl)
      ? faviconUrl
      : null;
  // 大图只进异步缓存，历史元数据的 localStorage 不承载截图。
  const { previewDataUrl: _preview, ...metadata } = record;
  return { ...metadata, faviconUrl: safeFaviconUrl };
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function isBrowserVisitRecord(value: unknown): value is BrowserVisitRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<BrowserVisitRecord>;
  return (
    typeof record.url === "string" &&
    isTrackableBrowserVisitUrl(record.url) &&
    typeof record.title === "string" &&
    (typeof record.faviconUrl === "string" || record.faviconUrl === null) &&
    typeof record.lastVisitedAt === "number" &&
    Number.isFinite(record.lastVisitedAt)
  );
}

function isValidScopeKey(scopeKey: string): boolean {
  try {
    const scope: unknown = JSON.parse(scopeKey);
    return (
      Array.isArray(scope) &&
      scope.length === 2 &&
      scope.every((part) => typeof part === "string") &&
      Boolean(scope[0]?.trim())
    );
  } catch {
    return false;
  }
}

function loadRecentVisits(): Record<string, BrowserVisitRecord[]> {
  if (typeof window === "undefined") return {};
  try {
    const storage = window.localStorage;
    const merged: Record<string, BrowserVisitRecord[]> = {};
    const migrated = new Map<string, string[]>();
    for (const key of Object.keys(storage).filter((key) => key.startsWith(STORAGE_KEY_PREFIX))) {
      try {
        const identity: unknown = JSON.parse(key.slice(STORAGE_KEY_PREFIX.length));
        if (
          !Array.isArray(identity) ||
          ![2, 3].includes(identity.length) ||
          !identity.every((part) => typeof part === "string") ||
          !identity[0]?.trim()
        )
          continue;
        const scopeKey = JSON.stringify(identity.slice(0, 2));
        const parsed: unknown = JSON.parse(storage.getItem(key) ?? "null");
        if (!Array.isArray(parsed)) continue;
        const visits = [
          ...(merged[scopeKey] ?? []),
          ...parsed.filter(isBrowserVisitRecord).map(normalizePersistedVisit),
        ].sort((a, b) => b.lastVisitedAt - a.lastVisitedAt);
        const seen = new Set<string>();
        merged[scopeKey] = visits
          .filter((visit) => {
            if (seen.has(visit.url)) return false;
            seen.add(visit.url);
            return true;
          })
          .slice(0, MAX_RECENT_VISITS);
        if (identity.length === 3) migrated.set(scopeKey, [...(migrated.get(scopeKey) ?? []), key]);
      } catch {
        /* 单个损坏桶不影响其他工作区。 */
      }
    }
    const ranked = Object.entries(merged).sort((a, b) => newestVisitAt(b[1]) - newestVisitAt(a[1]));
    for (const [scopeKey, visits] of ranked) {
      try {
        // 保存成功后才删除旧任务桶，配额失败时保留原始历史供下次迁移。
        storage.setItem(STORAGE_KEY_PREFIX + scopeKey, JSON.stringify(visits));
        for (const key of migrated.get(scopeKey) ?? []) storage.removeItem(key);
      } catch {
        /* 本次内存仍可展示。 */
      }
    }
    for (const [scopeKey] of ranked.slice(MAX_RECENT_VISIT_SCOPES)) removePersistedScope(scopeKey);
    return Object.fromEntries(
      ranked.slice(0, MAX_RECENT_VISIT_SCOPES).filter(([, visits]) => visits.length),
    );
  } catch {
    return {};
  }
}

function newestVisitAt(visits: BrowserVisitRecord[]): number {
  return visits.reduce((latest, visit) => Math.max(latest, visit.lastVisitedAt), 0);
}

function persistScopeVisits(scopeKey: string, visits: BrowserVisitRecord[]): void {
  writeSafeLocalStorage(
    `${STORAGE_KEY_PREFIX}${scopeKey}`,
    JSON.stringify(visits.slice(0, MAX_RECENT_VISITS).map(normalizePersistedVisit)),
  );
}

// 迁移写入失败会留下旧任务桶；删除必须同时处理旧桶，否则下次启动会恢复已删网址。
function removeLegacyVisit(scopeKey: string, url?: string): void {
  if (typeof window === "undefined") return;
  for (const key of Object.keys(window.localStorage)) {
    if (!key.startsWith(STORAGE_KEY_PREFIX)) continue;
    try {
      const identity: unknown = JSON.parse(key.slice(STORAGE_KEY_PREFIX.length));
      if (
        !Array.isArray(identity) ||
        identity.length !== 3 ||
        JSON.stringify(identity.slice(0, 2)) !== scopeKey
      )
        continue;
      if (url === undefined) {
        window.localStorage.removeItem(key);
      } else {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
        if (!Array.isArray(parsed)) continue;
        const retained = parsed.filter(
          (visit) => !isBrowserVisitRecord(visit) || visit.url !== url,
        );
        if (retained.length === parsed.length) continue;
        if (retained.length) window.localStorage.setItem(key, JSON.stringify(retained));
        else window.localStorage.removeItem(key);
      }
    } catch {
      // 单桶不可访问时继续清理其他桶；浏览器完全禁用存储时不能保证持久化删除。
    }
  }
}

function removePersistedScope(scopeKey: string): void {
  if (typeof window === "undefined") return;
  try {
    removeLegacyVisit(scopeKey);
    window.localStorage.removeItem(`${STORAGE_KEY_PREFIX}${scopeKey}`);
  } catch {
    // 清理历史不能阻断浏览器主流程。
  }
}

function removePersistedRecentVisits(): void {
  if (typeof window === "undefined") return;
  const storage = window.localStorage;
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
    (key): key is string => Boolean(key?.startsWith(STORAGE_KEY_PREFIX)),
  );
  // 显式清空必须向设置页报告存储失败，不能仍显示成功。
  keys.forEach((key) => storage.removeItem(key));
}

function handleRecentVisitsStorage(event: StorageEvent): void {
  if (event.storageArea !== window.localStorage) return;
  if (event.key === null) {
    useBrowserRecentVisitsStore.setState({ scopes: {} });
    return;
  }
  if (!event.key.startsWith(STORAGE_KEY_PREFIX)) return;
  const scopeKey = event.key.slice(STORAGE_KEY_PREFIX.length);
  if (!isValidScopeKey(scopeKey)) return;
  const scopes = { ...useBrowserRecentVisitsStore.getState().scopes };
  if (event.newValue === null) {
    delete scopes[scopeKey];
  } else {
    try {
      const parsed: unknown = JSON.parse(event.newValue);
      const visits = Array.isArray(parsed)
        ? parsed
            .filter(isBrowserVisitRecord)
            .slice(0, MAX_RECENT_VISITS)
            .map((record) => {
              const visit = normalizePersistedVisit(record);
              const previous = scopes[scopeKey]?.find(
                (item) => item.url === visit.url && item.lastVisitedAt === visit.lastVisitedAt,
              );
              // storage 只携带元数据，标题变化不能清掉同一访问版本的本地图片。
              return previous?.previewDataUrl
                ? { ...visit, previewDataUrl: previous.previewDataUrl }
                : visit;
            })
        : [];
      if (visits.length > 0) scopes[scopeKey] = visits;
      else delete scopes[scopeKey];
    } catch {
      delete scopes[scopeKey];
    }
  }
  useBrowserRecentVisitsStore.setState({ scopes });
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", handleRecentVisitsStorage);
}

export const useBrowserRecentVisitsStore = create<BrowserRecentVisitsState>()(() => ({
  scopes: loadRecentVisits(),
}));

function updateScopes(
  update: (scopes: Record<string, BrowserVisitRecord[]>) => Record<string, BrowserVisitRecord[]>,
): void {
  const previous = useBrowserRecentVisitsStore.getState().scopes;
  const next = update(previous);
  const ranked = Object.entries(next).sort(
    (left, right) => newestVisitAt(right[1]) - newestVisitAt(left[1]),
  );
  const retained = ranked.slice(0, MAX_RECENT_VISIT_SCOPES);
  const scopes = Object.fromEntries(retained);
  const retainedKeys = new Set(retained.map(([scopeKey]) => scopeKey));
  for (const scopeKey of Object.keys(previous)) {
    if (!retainedKeys.has(scopeKey)) removePersistedScope(scopeKey);
  }
  useBrowserRecentVisitsStore.setState({ scopes });
  for (const [scopeKey, visits] of retained) {
    const previousVisits = previous[scopeKey] ?? [];
    if (
      visits !== previous[scopeKey] &&
      JSON.stringify(visits.map(normalizePersistedVisit)) !==
        JSON.stringify(previousVisits.map(normalizePersistedVisit))
    ) {
      persistScopeVisits(scopeKey, visits);
    }
  }
}

export async function clearBrowserRecentVisits(): Promise<void> {
  useBrowserRecentVisitsStore.setState({ scopes: {} });
  removePersistedRecentVisits();
  await persistPreviewCache(true);
}

export function getBrowserVisitScopeKey(scope: BrowserVisitScope): string | null {
  const workspaceKey = scope.workspaceKey.trim();
  if (!workspaceKey) return null;
  return JSON.stringify([workspaceKey, scope.remoteSessionId?.trim() ?? ""]);
}

export function readBrowserRecentVisits(scopeKey: string | null): BrowserVisitRecord[] {
  if (!scopeKey) return [];
  return useBrowserRecentVisitsStore.getState().scopes[scopeKey] ?? [];
}

export function removeBrowserRecentVisit(scopeKey: string | null, url: string): void {
  if (!scopeKey) return;
  const current = useBrowserRecentVisitsStore.getState().scopes[scopeKey];
  if (!current?.some((visit) => visit.url === url)) return;
  try {
    removeLegacyVisit(scopeKey, url);
  } catch {
    /* 存储不可用时仍更新内存。 */
  }
  updateScopes((scopes) => {
    const visits = current.filter((visit) => visit.url !== url);
    const next = { ...scopes };
    if (visits.length > 0) next[scopeKey] = visits;
    else delete next[scopeKey];
    return next;
  });
}

export function recordBrowserVisit(scopeKey: string | null, visit: BrowserVisitRecord): void {
  if (!scopeKey || !isTrackableBrowserVisitUrl(visit.url)) return;
  updateScopes((scopes) => {
    const current = scopes[scopeKey] ?? [];
    const existing = current.find((item) => item.url === visit.url);
    const next = [
      {
        ...visit,
        title: visit.title || existing?.title || "",
        faviconUrl: visit.faviconUrl ?? existing?.faviconUrl ?? null,
        previewDataUrl:
          existing?.lastVisitedAt === visit.lastVisitedAt ? existing.previewDataUrl : undefined,
      },
      ...current.filter((item) => item.url !== visit.url),
    ].slice(0, MAX_RECENT_VISITS);
    return { ...scopes, [scopeKey]: next };
  });
}

export function updateBrowserVisitMetadata(
  scopeKey: string | null,
  url: string,
  lastVisitedAt: number,
  metadata: Pick<BrowserVisitRecord, "title" | "faviconUrl">,
): void {
  if (!scopeKey) return;
  const scopes = useBrowserRecentVisitsStore.getState().scopes;
  const current = scopes[scopeKey];
  const existing = current?.find((item) => item.url === url);
  // 旧 tab 的标题和图标事件不能改写同 URL 的较新访问。
  if (!current || !existing || existing.lastVisitedAt !== lastVisitedAt) return;
  const title = metadata.title || existing.title;
  const faviconUrl = metadata.faviconUrl ?? existing.faviconUrl;
  // 内存展示保留页面原值；持久化归一化只在 updateScopes 写盘前比较，避免 data/file 图标更新被跳过。
  if (title === existing.title && faviconUrl === existing.faviconUrl) return;
  updateScopes((state) => ({
    ...state,
    [scopeKey]: current.map((item) => (item.url === url ? { ...item, title, faviconUrl } : item)),
  }));
}

export function isTrackableBrowserVisitUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:" || protocol === "file:";
  } catch {
    return false;
  }
}

export function useBrowserRecentVisits(scopeKey: string | null): BrowserVisitRecord[] {
  const selector = useMemo(
    () => (state: BrowserRecentVisitsState) =>
      scopeKey ? (state.scopes[scopeKey] ?? EMPTY_VISITS) : EMPTY_VISITS,
    [scopeKey],
  );
  return useBrowserRecentVisitsStore(selector);
}

const EMPTY_VISITS: BrowserVisitRecord[] = [];

const PREVIEW_LIMIT = 100;
const MAX_PREVIEW_LENGTH = 48 * 1024;
type CachedPreview = {
  key: string;
  scopeKey: string;
  url: string;
  lastVisitedAt: number;
  data: string;
};
function isPreviewData(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("data:image/jpeg;base64,") &&
    value.length <= MAX_PREVIEW_LENGTH
  );
}

export function updateBrowserVisitPreview(
  scopeKey: string | null,
  url: string,
  lastVisitedAt: number,
  data: string,
): void {
  if (!scopeKey || !isPreviewData(data)) return;
  const current = readBrowserRecentVisits(scopeKey);
  const visit = current.find((item) => item.url === url);
  // 截图属于发起时的访问，删除/重新访问后迟到的结果不能复活旧页面。
  if (!visit || visit.lastVisitedAt !== lastVisitedAt || visit.previewDataUrl === data) return;
  useBrowserRecentVisitsStore.setState((state) => ({
    scopes: {
      ...state.scopes,
      [scopeKey]: current.map((item) =>
        item === visit ? { ...item, previewDataUrl: data } : item,
      ),
    },
  }));
}

function previewRows(): CachedPreview[] {
  return Object.entries(useBrowserRecentVisitsStore.getState().scopes)
    .flatMap(([scopeKey, visits]) =>
      visits
        .filter((visit) => isPreviewData(visit.previewDataUrl))
        .map((visit) => ({
          key: JSON.stringify([scopeKey, visit.url]),
          scopeKey,
          url: visit.url,
          lastVisitedAt: visit.lastVisitedAt,
          data: visit.previewDataUrl!,
        })),
    )
    .sort((a, b) => b.lastVisitedAt - a.lastVisitedAt)
    .slice(0, PREVIEW_LIMIT);
}

let previewDatabase: Promise<IDBDatabase> | undefined;
function openPreviewDatabase(): Promise<IDBDatabase> {
  return (previewDatabase ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("zcode-browser-visit-previews", 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore("previews", { keyPath: "key" });
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => {
      previewDatabase = undefined;
      reject(request.error);
    };
  }));
}

async function persistPreviewCache(clearAll = false): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const database = await openPreviewDatabase();
  await new Promise<void>((resolve, reject) => {
    // 在同一读写事务中读取共享缓存；窗口内快照看不到其他窗口新增的图片。
    const transaction = database.transaction("previews", "readwrite");
    const store = transaction.objectStore("previews");
    if (clearAll) store.clear();
    const request = clearAll ? null : store.getAll();
    if (request)
      request.onsuccess = () => {
        try {
          const previous = request.result as CachedPreview[];
          const scopes = new Map<string, BrowserVisitRecord[]>();
          const isCurrent = (row: CachedPreview) => {
            if (!scopes.has(row.scopeKey)) {
              const parsed: unknown = JSON.parse(
                window.localStorage.getItem(STORAGE_KEY_PREFIX + row.scopeKey) ?? "[]",
              );
              scopes.set(
                row.scopeKey,
                Array.isArray(parsed) ? parsed.filter(isBrowserVisitRecord) : [],
              );
            }
            return scopes
              .get(row.scopeKey)!
              .some((visit) => visit.url === row.url && visit.lastVisitedAt === row.lastVisitedAt);
          };
          // storage 事件可能尚未送达；以持久化访问版本拒绝清理前的迟到写入。
          const local = previewRows().filter(isCurrent);
          const next = [
            ...local,
            ...previous.filter(
              (row) => isCurrent(row) && !local.some((item) => item.key === row.key),
            ),
          ]
            .sort((a, b) => b.lastVisitedAt - a.lastVisitedAt)
            .slice(0, PREVIEW_LIMIT);
          for (const row of previous)
            if (!next.some((item) => item.key === row.key)) store.delete(row.key);
          for (const row of next)
            if (
              !previous.some(
                (old) =>
                  old.key === row.key &&
                  old.data === row.data &&
                  old.lastVisitedAt === row.lastVisitedAt,
              )
            )
              store.put(row);
        } catch {
          transaction.abort();
        }
      };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Preview transaction aborted"));
  });
}

async function initializePreviewCache(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const database = await openPreviewDatabase();
    const rows = await new Promise<CachedPreview[]>((resolve, reject) => {
      const request = database.transaction("previews").objectStore("previews").getAll();
      request.onsuccess = () => resolve(request.result as CachedPreview[]);
      request.onerror = () => reject(request.error);
    });
    for (const row of rows) {
      const visit = readBrowserRecentVisits(row.scopeKey).find((item) => item.url === row.url);
      if (visit && !visit.previewDataUrl && visit.lastVisitedAt === row.lastVisitedAt)
        updateBrowserVisitPreview(row.scopeKey, row.url, row.lastVisitedAt, row.data);
    }
    const persist = () => {
      void persistPreviewCache().catch(() => {
        /* 缓存失败不阻断导航；显式清空仍向调用方报告失败。 */
      });
    };
    useBrowserRecentVisitsStore.subscribe(persist);
    persist();
  } catch {
    /* 无存储权限时继续使用图标。 */
  }
}
void initializePreviewCache();

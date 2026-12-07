import type { FileApplicationInfo, FileApplicationTarget } from "@zcode/shared";

/**
 * 关联应用缓存分两层：
 * - 候选内容按「工作区 + 完整路径」缓存：打开时主进程按该文件重查身份，别的文件的候选可能对它无效
 *  （macOS 支持单文件「打开方式」覆盖），所以只有同一个文件才直接复用列表。
 * - 候选数量按「工作区 + 扩展名」记录：同类型文件首次查询时据此决定占位行数，结果回来不挪位。
 */
const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 128;
const applicationsByPath = new Map<string, { apps: FileApplicationInfo[]; at: number }>();
const countByType = new Map<string, number>();

type CacheTarget = Pick<FileApplicationTarget, "path" | "workspaceIdentity">;

export function fileApplicationCacheKey(target: CacheTarget) {
  return `${target.workspaceIdentity ?? ""}\u0000${target.path}`;
}

export function fileApplicationTypeKey(target: CacheTarget) {
  const name = target.path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  // 无扩展名文件（Makefile、hosts）按完整文件名区分，避免互相串用。
  const type = dot > 0 ? name.slice(dot).toLowerCase() : `name:${name.toLowerCase()}`;
  return `${target.workspaceIdentity ?? ""}\u0000${type}`;
}

export function readCachedFileApplications(target: CacheTarget | null, now = Date.now()) {
  if (!target) return null;
  const key = fileApplicationCacheKey(target);
  const entry = applicationsByPath.get(key);
  if (!entry) return null;
  if (now - entry.at > TTL_MS) {
    applicationsByPath.delete(key);
    return null;
  }
  return entry.apps;
}

export function writeCachedFileApplications(
  target: CacheTarget,
  apps: FileApplicationInfo[],
  now = Date.now(),
) {
  const key = fileApplicationCacheKey(target);
  // 主进程在路径无效或查询出错时同样返回 []，无法与「确实没有关联应用」区分；
  // 空结果不入缓存（否则下次会先显示一行「使用默认应用打开」再长成完整列表），
  // 但要清掉该文件的旧列表，不能让过期的非空结果一直先出来再缩短。
  if (apps.length === 0) {
    applicationsByPath.delete(key);
    return;
  }
  applicationsByPath.delete(key);
  applicationsByPath.set(key, { apps, at: now });
  while (applicationsByPath.size > MAX_ENTRIES)
    applicationsByPath.delete(applicationsByPath.keys().next().value!);
  const typeKey = fileApplicationTypeKey(target);
  countByType.delete(typeKey);
  countByType.set(typeKey, apps.length);
  while (countByType.size > MAX_ENTRIES) countByType.delete(countByType.keys().next().value!);
}

/** 首次查询时预计的候选数：同类型文件上次的数量；未知时按满额（3 直出 + 更多）。 */
export function predictedFileApplicationCount(target: CacheTarget | null) {
  if (!target) return 4;
  return countByType.get(fileApplicationTypeKey(target)) ?? 4;
}

// 设置页 Worktrees 的数据 hook（docs/git/worktree.md §3.10、§3.11）。
// 唯一事实源是所选设备 Host 的 inventory 服务：列表与删除记录每次读取，变化事件触发重读；
// 这里只保存最近一次读取结果、逐个计算的占用空间，以及"本页发起、Host 还没确认"的删除请求。
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  IManagedWorktreeInventoryService,
  ManagedWorktreeError,
  ManagedWorktreeInventoryEntry,
  ManagedWorktreeUsage,
} from "@/managed-worktrees/contract.js";
import { logger } from "@/logger.js";

export interface WorktreeInventoryState {
  /** null = 尚未成功读取过。重新读取期间保留上一次结果，避免列表闪空。 */
  entries: ManagedWorktreeInventoryEntry[] | null;
  loading: boolean;
  /** 最近一次读取失败的诊断信息；成功读取后清空。 */
  error: string | null;
}

/**
 * 本页发起的删除：ackedAtSeq 为 null 表示请求还没返回；返回成功后记下当时的读取序号。
 * 之后读取到的列表已包含 Host 的删除记录（或条目已消失）时移除，不用超时推断。
 */
type LocalRemoval = { ackedAtSeq: number | null };

export function useWorktreeInventory(service: IManagedWorktreeInventoryService) {
  const [state, setState] = useState<WorktreeInventoryState>({
    entries: null,
    loading: true,
    error: null,
  });
  const [usage, setUsage] = useState<ReadonlyMap<string, ManagedWorktreeUsage | null>>(
    () => new Map(),
  );
  const [localRemovals, setLocalRemovals] = useState<ReadonlyMap<string, LocalRemoval>>(
    () => new Map(),
  );
  const [rowErrors, setRowErrors] = useState<ReadonlyMap<string, ManagedWorktreeError>>(
    () => new Map(),
  );
  const mounted = useRef(true);
  const requestSeq = useRef(0);
  const inflight = useRef<Promise<void> | null>(null);
  const rerun = useRef(false);
  const measuring = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const applyEntries = useCallback((entries: ManagedWorktreeInventoryEntry[], seq: number) => {
    setState({ entries, loading: false, error: null });
    setLocalRemovals((previous) => {
      if (previous.size === 0) return previous;
      const next = new Map(previous);
      for (const [path, removal] of previous) {
        const entry = entries.find((item) => item.path === path);
        // 请求返回之后才发起的读取是权威结果；更早的读取只在已看到删除记录或条目消失时采用。
        const authoritative = removal.ackedAtSeq !== null && seq > removal.ackedAtSeq;
        if (!entry || entry.removal !== null || authoritative) next.delete(path);
      }
      return next.size === previous.size ? previous : next;
    });
    setRowErrors((previous) => {
      const next = new Map([...previous].filter(([path]) => entries.some((e) => e.path === path)));
      return next.size === previous.size ? previous : next;
    });
  }, []);

  /** 读取列表；读取进行中再次请求时，结束后补读一次（合并突发的变化事件）。 */
  const reload = useCallback((): Promise<void> => {
    if (inflight.current) {
      rerun.current = true;
      return inflight.current;
    }
    const run = async () => {
      do {
        rerun.current = false;
        const seq = ++requestSeq.current;
        if (mounted.current) setState((previous) => ({ ...previous, loading: true }));
        try {
          const entries = await service.listWorktrees();
          if (mounted.current) applyEntries(entries, seq);
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          logger.warn("[managed-worktree] 读取 worktree 列表失败", { error: message });
          if (mounted.current)
            setState((previous) => ({ ...previous, loading: false, error: message }));
        }
      } while (rerun.current && mounted.current);
    };
    const current = run().finally(() => {
      inflight.current = null;
    });
    inflight.current = current;
    return current;
  }, [applyEntries, service]);

  useEffect(() => {
    void reload();
    const subscription = service.onDidChangeWorktrees(() => void reload());
    return () => subscription.dispose();
  }, [reload, service]);

  // 占用空间逐个计算：一个结束后再请求下一个；列表重读不打断正在进行的计算（§3.10）。
  useEffect(() => {
    const entries = state.entries;
    if (!entries || measuring.current) return;
    // 删除中的目录正在变小，不计算；删除失败的目录仍在，照常计算。
    const next = entries.find(
      (entry) =>
        entry.state !== "missing" && entry.removal?.status !== "removing" && !usage.has(entry.path),
    );
    if (!next) return;
    measuring.current = next.path;
    void service
      .measureWorktree({ path: next.path })
      .catch((cause: unknown) => {
        logger.warn("[managed-worktree] 计算 worktree 占用空间失败", {
          path: next.path,
          error: cause instanceof Error ? cause.message : String(cause),
        });
        return null;
      })
      .then((result) => {
        measuring.current = null;
        if (mounted.current) setUsage((previous) => new Map(previous).set(next.path, result));
      });
  }, [service, state.entries, usage]);

  const refresh = useCallback(() => {
    setUsage(new Map());
    return reload();
  }, [reload]);

  const remove = useCallback(
    async (entry: ManagedWorktreeInventoryEntry, force: boolean) => {
      setLocalRemovals((previous) => new Map(previous).set(entry.path, { ackedAtSeq: null }));
      setRowErrors((previous) => {
        const next = new Map(previous);
        next.delete(entry.path);
        return next;
      });
      let error: ManagedWorktreeError | null = null;
      try {
        const result = await service.removeWorktree({
          path: entry.path,
          ...(force
            ? { force: true, confirmedTaskIds: entry.tasks.map((task) => task.taskId) }
            : {}),
        });
        if (result.ok) {
          logger.info("[managed-worktree] 已开始删除 worktree", { path: entry.path });
          if (mounted.current)
            setLocalRemovals((previous) =>
              previous.has(entry.path)
                ? new Map(previous).set(entry.path, { ackedAtSeq: requestSeq.current })
                : previous,
            );
          return;
        }
        error = result.error;
      } catch (cause) {
        error = {
          code: "git-failed",
          detail: cause instanceof Error ? cause.message : String(cause),
        };
      }
      logger.warn("[managed-worktree] 删除 worktree 被拒绝", {
        path: entry.path,
        code: error.code,
        detail: error.detail,
      });
      if (!mounted.current) return;
      setLocalRemovals((previous) => {
        const next = new Map(previous);
        next.delete(entry.path);
        return next;
      });
      setRowErrors((previous) => new Map(previous).set(entry.path, error));
    },
    [service],
  );

  return { ...state, usage, localRemovals, rowErrors, reload, refresh, remove };
}

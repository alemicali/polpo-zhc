import { useState, useEffect, useCallback, useRef } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useStableValue } from "./use-stable-value.js";
import type { Task, TaskSlim, TaskFacets, TasksPageRequest, TasksPageResponse } from "@polpo-ai/sdk";

export interface UseTasksInfiniteOpts {
  /** Page size. Default 50, capped at 200 server-side. */
  limit?: number;
  /** Full-text search string. Auto-debounced 300ms before firing. */
  q?: string;
  /** A status, or several (any of them). Applied server side: the list and `total` honour it. */
  status?: string | readonly string[];
  /** true: only the tasks a decision node left out; false: none of them. */
  notReached?: boolean;
  /** A group (mission name), or several (any of them). */
  group?: string | readonly string[];
  /** An agent, or several (any of them). */
  assignTo?: string | readonly string[];
  /** Updated at or after: an ISO date/time or a duration (`24h`, `7d`). */
  updatedSince?: string;
  /** Created at or after: an ISO date/time or a duration (`24h`, `7d`). */
  createdSince?: string;
  /** Request the slim projection (smaller payload — recommended for lists). */
  slim?: boolean;
  /**
   * Ask the server for `total` and `counts` (aggregates of every task matching the filters,
   * not just the loaded pages). Default true. Kept up to date as tasks change (debounced).
   */
  counts?: boolean;
}

export interface UseTasksInfiniteReturn<T = Task | TaskSlim> {
  /** Flattened list across all loaded pages. */
  tasks: T[];
  /** Every task matching the filters on the server (null until known). Use it — not `tasks.length` — for "N tasks". */
  total: number | null;
  /**
   * Server-side aggregates of every task matching the filters (status filters left out of the
   * facets: see TaskFacets). Use them for tabs, badges and group counts — never the loaded pages.
   */
  counts: TaskFacets | null;
  /** True while the first page is loading (no data yet). */
  isLoading: boolean;
  /** True while a *subsequent* page is loading (data already present). */
  isLoadingMore: boolean;
  /** Server reported more rows are available past the last loaded page. */
  hasMore: boolean;
  /** Load the next page. No-op when `hasMore` is false or already loading. */
  fetchNextPage: () => Promise<void>;
  /** Reset state and re-fetch from cursor `null`. Called automatically when `q`/filters change. */
  refresh: () => Promise<void>;
  /** Last fetch error, if any. */
  error: Error | null;
}

/** A list filter as one string, so inline arrays do not change the hook's identity every render. */
const listKey = (v: string | readonly string[] | undefined): string | undefined =>
  v === undefined ? undefined : typeof v === "string" ? v : [...v].join(",");

/**
 * Cursor-paginated, optionally full-text-searched task list with infinite
 * scroll support. Pairs with `<Virtuoso endReached>` for the Tasks page.
 *
 * Every filter is applied server side, and the server returns `total` and `counts` for the
 * filters: aggregates must come from them, never from the pages loaded so far.
 *
 * The hook owns its own state — it does NOT sync into the global SDK store
 * (which is event-driven and hydrated by SSE). That's intentional: a search
 * result should not bleed into hooks that expect the full task list.
 *
 * Debounce: `opts.q` is debounced 300ms. Other filters apply immediately —
 * the assumption is they come from clicks, not typing.
 */
export function useTasksInfinite<T = Task | TaskSlim>(
  opts?: UseTasksInfiniteOpts,
): UseTasksInfiniteReturn<T> {
  const { client, store } = usePolpoContext();
  const stableOpts = useStableValue({
    limit: opts?.limit,
    q: opts?.q,
    status: listKey(opts?.status),
    notReached: opts?.notReached,
    group: listKey(opts?.group),
    assignTo: listKey(opts?.assignTo),
    updatedSince: opts?.updatedSince,
    createdSince: opts?.createdSince,
    slim: opts?.slim,
    counts: opts?.counts ?? true,
  });

  // Debounce just the `q` field. Non-q opt changes go through immediately.
  const [debouncedQ, setDebouncedQ] = useState<string | undefined>(stableOpts.q);
  useEffect(() => {
    if (stableOpts.q === debouncedQ) return;
    const handle = setTimeout(() => setDebouncedQ(stableOpts.q), 300);
    return () => clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stableOpts.q]);

  const [tasks, setTasks] = useState<T[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [counts, setCounts] = useState<TaskFacets | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  // Latest-request guard — drops stale responses when the user types fast.
  const reqIdRef = useRef(0);
  const countsReqRef = useRef(0);

  const buildRequest = useCallback(
    (cur: string | null): TasksPageRequest => ({
      limit: stableOpts.limit ?? 50,
      cursor: cur,
      q: debouncedQ && debouncedQ.length > 0 ? debouncedQ : undefined,
      status: stableOpts.status || undefined,
      notReached: stableOpts.notReached,
      group: stableOpts.group || undefined,
      assignTo: stableOpts.assignTo || undefined,
      updatedSince: stableOpts.updatedSince,
      createdSince: stableOpts.createdSince,
      slim: stableOpts.slim,
    }),
    [stableOpts, debouncedQ],
  );

  const fetchPage = useCallback(
    async (cur: string | null, append: boolean) => {
      const myReq = ++reqIdRef.current;
      if (append) setIsLoadingMore(true);
      else setIsLoading(true);
      setError(null);
      try {
        // the aggregates come with the first page only: they describe the whole list
        const withCounts = stableOpts.counts && cur === null;
        if (withCounts) ++countsReqRef.current;
        const page = (await client.getTasksPage({ ...buildRequest(cur), ...(withCounts ? { counts: true } : {}) })) as TasksPageResponse<T>;
        if (myReq !== reqIdRef.current) return; // stale response
        setTasks((prev) => (append ? [...prev, ...page.tasks] : page.tasks));
        setCursor(page.nextCursor);
        setHasMore(page.hasMore);
        if (withCounts) setCounts(page.counts ?? null);
      } catch (e) {
        if (myReq !== reqIdRef.current) return;
        setError(e as Error);
      } finally {
        if (myReq === reqIdRef.current) {
          setIsLoading(false);
          setIsLoadingMore(false);
        }
      }
    },
    [client, buildRequest, stableOpts.counts],
  );

  /** Re-read only the aggregates (a one-row page with counts). */
  const fetchCounts = useCallback(async () => {
    if (!stableOpts.counts) return;
    const myReq = ++countsReqRef.current;
    try {
      const page = await client.getTasksPage({ ...buildRequest(null), limit: 1, slim: true, counts: true });
      if (myReq !== countsReqRef.current) return;
      setCounts(page.counts ?? null);
    } catch {
      /* keep the last aggregates */
    }
  }, [client, buildRequest, stableOpts.counts]);

  // Refresh whenever the effective query changes. We depend on `buildRequest`
  // (memoized) which captures every relevant opt — that way one effect drives
  // both the initial fetch and any opts-change refresh.
  useEffect(() => {
    setTasks([]);
    setCursor(null);
    setHasMore(false);
    setCounts(null);
    void fetchPage(null, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildRequest]);

  const fetchNextPage = useCallback(async () => {
    if (!hasMore || isLoading || isLoadingMore) return;
    await fetchPage(cursor, true);
  }, [hasMore, isLoading, isLoadingMore, cursor, fetchPage]);

  const refresh = useCallback(async () => {
    await fetchPage(null, false);
  }, [fetchPage]);

  // Live-merge SSE updates onto the loaded slice. The store fans out events
  // for task creates / updates / status changes — we patch in place when
  // the affected task is already loaded. The aggregates are re-read from the
  // server (debounced) whenever the store's tasks change: a status change or a
  // new task moves the counts even when the task is not on a loaded page.
  const fetchCountsRef = useRef(fetchCounts);
  fetchCountsRef.current = fetchCounts;
  useEffect(() => {
    let lastTasks = store.getSnapshot().tasks;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = store.subscribe(() => {
      const snap = store.getSnapshot();
      if (snap.tasks !== lastTasks) {
        lastTasks = snap.tasks;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => void fetchCountsRef.current(), 1000);
      }
      setTasks((prev) => {
        if (prev.length === 0) return prev;
        let changed = false;
        const next = prev.map((t) => {
          const stored = snap.tasks.get((t as Task).id);
          if (stored && stored !== (t as Task)) {
            changed = true;
            return stored as unknown as T;
          }
          return t;
        });
        return changed ? next : prev;
      });
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [store]);

  return { tasks, total: counts?.total ?? null, counts, isLoading, isLoadingMore, hasMore, fetchNextPage, refresh, error };
}

import { useSyncExternalStore, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { selectTasks, taskMatchesFilter, type TaskFilter } from "@polpo-ai/sdk";
import { useStableValue } from "./use-stable-value.js";
import { useMutation } from "./use-mutation.js";
import { readCached, writeCached } from "./use-swr-cache.js";
import type { Task, CreateTaskRequest, TasksPageRequest, PolpoClient, PolpoStore } from "@polpo-ai/sdk";

export interface UseTasksOptions {
  /**
   * How many tasks one request brings: the most recently updated ones matching the filter
   * (default 100, the server caps it at 500). `fetchMore` brings the next ones. The hook never
   * asks for the whole task list: an instance can hold thousands of tasks of ~10 KB each.
   */
  limit?: number;
  /** Only tasks updated at or after this time: an ISO date/time or a duration (`24h`, `7d`). Narrows `tasks` too. */
  updatedSince?: string;
  /** Only tasks updated strictly before this time (a closed window's end, with `updatedSince`): an ISO date/time or a duration. Narrows `tasks` too. */
  updatedBefore?: string;
  /**
   * false: no request at all; `tasks` is what the store already holds for the filter (other
   * hooks' pages, SSE events), kept live. Default true.
   */
  enabled?: boolean;
}

export interface UseTasksReturn {
  /** The store's tasks matching the filter, newest-updated first: the fetched pages plus SSE updates. */
  tasks: Task[];
  /** True only when there's no data at all (no cache, no fetch yet). */
  isLoading: boolean;
  /** True when we have data (stale or fresh) but a background fetch is in flight. */
  isRefreshing: boolean;
  error: Error | null;
  /** The server has more matching tasks than the pages fetched so far. */
  hasMore: boolean;
  /** Fetch the next page (no-op without `hasMore`). */
  fetchMore: () => Promise<void>;
  createTask: (req: CreateTaskRequest) => Promise<Task>;
  isCreating: boolean;
  deleteTask: (taskId: string) => Promise<void>;
  isDeleting: boolean;
  retryTask: (taskId: string) => Promise<void>;
  isRetrying: boolean;
  /** Re-fetch the first page (same filter and options). */
  refetch: () => Promise<void>;
  invalidate: () => Promise<void>;
}

/** Default page size of {@link useTasks}. */
export const USE_TASKS_DEFAULT_LIMIT = 100;

/** The SWR cache entry of the unfiltered first page (the old "tasks" key held the whole list). */
const CACHE_KEY = "tasks:recent";

/** Drop the pre-pagination cache of the whole task list (megabytes of localStorage) once. */
function dropLegacyCache(): void {
  if (typeof window === "undefined") return;
  try { window.localStorage.removeItem("polpo:swr:tasks"); } catch { /* storage unavailable */ }
}

/** The page request for a store filter. */
export function tasksPageRequest(filter: TaskFilter | undefined, opts: { limit?: number; updatedSince?: string; updatedBefore?: string }, cursor: string | null = null): TasksPageRequest {
  return {
    limit: opts.limit ?? USE_TASKS_DEFAULT_LIMIT,
    ...(cursor ? { cursor } : {}),
    ...(filter?.status ? { status: filter.status } : {}),
    ...(filter?.group ? { group: filter.group } : {}),
    ...(filter?.missionId ? { missionId: filter.missionId } : {}),
    ...(filter?.assignTo ? { assignTo: filter.assignTo } : {}),
    ...(opts.updatedSince ? { updatedSince: opts.updatedSince } : {}),
    ...(opts.updatedBefore ? { updatedBefore: opts.updatedBefore } : {}),
  };
}

/**
 * Fetch one page and merge it into the store. A first page that is the whole matching set
 * (`hasMore` false) also prunes the store's tasks that match the filter but are no longer there.
 */
async function loadPage(
  client: PolpoClient,
  store: PolpoStore,
  filter: TaskFilter | undefined,
  opts: { limit?: number; updatedSince?: string; updatedBefore?: string },
  cursor: string | null,
): Promise<{ nextCursor: string | null; hasMore: boolean; tasks: Task[] }> {
  const page = await client.getTasksPage(tasksPageRequest(filter, opts, cursor));
  const tasks = page.tasks as Task[];
  const since = opts.updatedSince ? Date.parse(opts.updatedSince) : NaN;
  const before = opts.updatedBefore ? Date.parse(opts.updatedBefore) : NaN;
  const complete = cursor === null && !page.hasMore;
  store.mergeTasks(tasks, complete ? {
    // a duration ("24h") is resolved server side only: prune within the filter alone then
    prune: (t) => taskMatchesFilter(t, filter)
      && (Number.isNaN(since) || Date.parse(t.updatedAt) >= since)
      && (Number.isNaN(before) || Date.parse(t.updatedAt) < before),
  } : {});
  return { nextCursor: page.nextCursor, hasMore: page.hasMore, tasks };
}

/**
 * Tasks from the SDK store, filtered, live (SSE). Fetches the newest-updated page matching the
 * filter (`limit`, default 100) and merges it into the store — never the whole task list, and
 * never replacing what other views of the store hold. `fetchMore` pages further.
 *
 * For lists the user scrolls use `useTasksInfinite` (slim rows, server counts); for counts use
 * `useTaskFacets`; for a few known ids use `useTasksByIds`.
 */
export function useTasks(filter?: TaskFilter, options?: UseTasksOptions): UseTasksReturn {
  const { client, store } = usePolpoContext();
  // keyed by value: an inline filter with a status array is a new object (and array) every render
  const filterKey = filter ? JSON.stringify(filter) : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableFilter = useMemo(() => filter, [filterKey]);
  const stableOpts = useStableValue({ limit: options?.limit, updatedSince: options?.updatedSince, updatedBefore: options?.updatedBefore });
  const enabled = options?.enabled ?? true;
  const cacheable = !stableFilter && !stableOpts.updatedSince && !stableOpts.updatedBefore && stableOpts.limit === undefined;

  // SWR: hydrate the SDK store from localStorage on first mount BEFORE we read the snapshot, so
  // the very first render already sees the stale data. Only the unfiltered first page is cached;
  // only hydrated into an empty store (SSE events may have landed first).
  const hydratedRef = useRef(false);
  if (!hydratedRef.current) {
    hydratedRef.current = true;
    dropLegacyCache();
    if (store.getSnapshot().tasks.size === 0) {
      const cached = readCached<Task[]>(CACHE_KEY);
      if (cached?.data && cached.data.length > 0) store.mergeTasks(cached.data);
    }
  }

  const selected = useSyncExternalStore(
    store.subscribe,
    () => selectTasks(store.getSnapshot(), stableFilter),
    () => selectTasks(store.getServerSnapshot(), stableFilter),
  );
  const tasks = useMemo(() => {
    const since = stableOpts.updatedSince ? Date.parse(stableOpts.updatedSince) : NaN;
    const before = stableOpts.updatedBefore ? Date.parse(stableOpts.updatedBefore) : NaN;
    if (Number.isNaN(since) && Number.isNaN(before)) return selected;
    return selected.filter((t) => {
      const at = Date.parse(t.updatedAt);
      return (Number.isNaN(since) || at >= since) && (Number.isNaN(before) || at < before);
    });
  }, [selected, stableOpts.updatedSince, stableOpts.updatedBefore]);

  const [isLoading, setIsLoading] = useState(enabled && tasks.length === 0);
  const [isRefreshing, setIsRefreshing] = useState(enabled && tasks.length > 0);
  const [error, setError] = useState<Error | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const cursorRef = useRef<string | null>(null);
  const loadingMoreRef = useRef(false);
  /** Latest-request guard: a filter change drops the previous request's answer. */
  const reqRef = useRef(0);

  const fetchFirst = useCallback(async () => {
    const req = ++reqRef.current;
    const page = await loadPage(client, store, stableFilter, stableOpts, null);
    if (req !== reqRef.current) return;
    cursorRef.current = page.nextCursor;
    setHasMore(page.hasMore);
    if (cacheable) writeCached(CACHE_KEY, page.tasks);
  }, [client, store, stableFilter, stableOpts, cacheable]);

  useEffect(() => {
    if (!enabled) {
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    let cancelled = false;
    const hasStale = store.getSnapshot().tasks.size > 0;
    if (hasStale) setIsRefreshing(true);
    else setIsLoading(true);
    setError(null);
    fetchFirst()
      .catch((err) => { if (!cancelled) setError(err as Error); })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      });
    return () => { cancelled = true; };
  }, [enabled, fetchFirst, store]);

  const fetchMore = useCallback(async () => {
    const cursor = cursorRef.current;
    if (!enabled || !cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const req = reqRef.current;
    try {
      const page = await loadPage(client, store, stableFilter, stableOpts, cursor);
      if (req !== reqRef.current) return;
      cursorRef.current = page.nextCursor;
      setHasMore(page.hasMore);
    } finally {
      loadingMoreRef.current = false;
    }
  }, [enabled, client, store, stableFilter, stableOpts]);

  const refetch = useCallback(async () => {
    if (!enabled) return;
    await fetchFirst();
  }, [enabled, fetchFirst]);

  const { mutate: createTask, isPending: isCreating } = useMutation(
    useCallback(
      async (req: CreateTaskRequest) => {
        const task = await client.createTask(req);
        return task;
      },
      [client],
    ),
  );

  const { mutate: deleteTask, isPending: isDeleting } = useMutation(
    useCallback(
      async (taskId: string) => {
        await client.deleteTask(taskId);
      },
      [client],
    ),
  );

  const { mutate: retryTask, isPending: isRetrying } = useMutation(
    useCallback(
      async (taskId: string) => {
        await client.retryTask(taskId);
      },
      [client],
    ),
  );

  return {
    tasks,
    isLoading,
    isRefreshing,
    error,
    hasMore,
    fetchMore,
    createTask,
    isCreating,
    deleteTask,
    isDeleting,
    retryTask,
    isRetrying,
    refetch,
    invalidate: refetch,
  };
}

import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useStableValue } from "./use-stable-value.js";
import { countsMayMove } from "./use-tasks-infinite.js";
import type { TaskFacets } from "@polpo-ai/sdk";

export interface UseTaskFacetsOpts {
  /** A status, or several (any of them). Narrows `total` (the facets leave status filters out). */
  status?: string | readonly string[];
  /** true: only the tasks a decision node left out; false: none of them. */
  notReached?: boolean;
  /** A group (mission name), or several. */
  group?: string | readonly string[];
  /** The tasks of this mission (its id). */
  missionId?: string;
  /** An agent, or several. */
  assignTo?: string | readonly string[];
  /** Updated at or after: an ISO date/time or a duration (`24h`, `7d`). */
  updatedSince?: string;
  /** Created at or after: an ISO date/time or a duration. */
  createdSince?: string;
  /** Updated strictly before (a closed window's end): an ISO date/time or a duration. */
  updatedBefore?: string;
  /** Created strictly before: an ISO date/time or a duration. */
  createdBefore?: string;
  /** false: no request. Default true. */
  enabled?: boolean;
}

export interface UseTaskFacetsReturn {
  /** Aggregates of every task matching the filters (null until known). */
  counts: TaskFacets | null;
  /** Tasks matching every filter (null until known). */
  total: number | null;
  isLoading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}

/** The re-read waits this long after the first change (later changes ride along)... */
const DEBOUNCE_MS = 1000;
/** ...and goes out at most this often while tasks keep changing. */
const MIN_INTERVAL_MS = 3000;

const listKey = (v: string | readonly string[] | undefined): string | undefined =>
  v === undefined ? undefined : typeof v === "string" ? v : [...v].join(",");

/**
 * Server-side aggregates of the tasks matching some filters (per status, group, agent, and every
 * combination in `buckets`), without loading the tasks: a one-row slim page with `counts=true`,
 * computed by the store in SQL and ETag-validated. Re-read (debounced) when an SSE task change can
 * move them. Use it for "N tasks", status rings, per-mission progress — never count loaded pages.
 */
export function useTaskFacets(opts?: UseTaskFacetsOpts): UseTaskFacetsReturn {
  const { client, store } = usePolpoContext();
  const stable = useStableValue({
    status: listKey(opts?.status),
    notReached: opts?.notReached,
    group: listKey(opts?.group),
    missionId: opts?.missionId,
    assignTo: listKey(opts?.assignTo),
    updatedSince: opts?.updatedSince,
    createdSince: opts?.createdSince,
    updatedBefore: opts?.updatedBefore,
    createdBefore: opts?.createdBefore,
  });
  const enabled = opts?.enabled ?? true;
  const [counts, setCounts] = useState<TaskFacets | null>(null);
  const [isLoading, setIsLoading] = useState(enabled);
  const [error, setError] = useState<Error | null>(null);
  const reqRef = useRef(0);
  const sentAtRef = useRef(0);

  const fetchCounts = useCallback(async () => {
    const req = ++reqRef.current;
    sentAtRef.current = Date.now();
    try {
      const page = await client.getTasksPage({
        limit: 1,
        slim: true,
        counts: true,
        ...(stable.status ? { status: stable.status } : {}),
        ...(stable.notReached !== undefined ? { notReached: stable.notReached } : {}),
        ...(stable.group ? { group: stable.group } : {}),
        ...(stable.missionId ? { missionId: stable.missionId } : {}),
        ...(stable.assignTo ? { assignTo: stable.assignTo } : {}),
        ...(stable.updatedSince ? { updatedSince: stable.updatedSince } : {}),
        ...(stable.createdSince ? { createdSince: stable.createdSince } : {}),
        ...(stable.updatedBefore ? { updatedBefore: stable.updatedBefore } : {}),
        ...(stable.createdBefore ? { createdBefore: stable.createdBefore } : {}),
      });
      if (req !== reqRef.current) return;
      setCounts(page.counts ?? null);
      setError(null);
    } catch (e) {
      if (req === reqRef.current) setError(e as Error);
    } finally {
      if (req === reqRef.current) setIsLoading(false);
    }
  }, [client, stable]);

  useEffect(() => {
    if (!enabled) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setCounts(null);
    void fetchCounts();
  }, [enabled, fetchCounts]);

  // Re-read when a store change can move the aggregates, coalesced (see useTasksInfinite).
  const fetchRef = useRef(fetchCounts);
  fetchRef.current = fetchCounts;
  const optsRef = useRef(stable);
  optsRef.current = stable;
  useEffect(() => {
    if (!enabled) return;
    let last = store.getSnapshot().tasks;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastRun = 0;
    const unsubscribe = store.subscribe(() => {
      const next = store.getSnapshot().tasks;
      if (next === last) return;
      const prev = last;
      last = next;
      if (timer || !countsMayMove(prev, next, optsRef.current)) return;
      const scheduledAt = Date.now();
      timer = setTimeout(() => {
        timer = undefined;
        if (sentAtRef.current >= scheduledAt) return; // a request went out meanwhile
        lastRun = Date.now();
        void fetchRef.current();
      }, Math.max(DEBOUNCE_MS, lastRun + MIN_INTERVAL_MS - scheduledAt));
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [store, enabled]);

  return { counts, total: counts?.total ?? null, isLoading, error, refresh: fetchCounts };
}

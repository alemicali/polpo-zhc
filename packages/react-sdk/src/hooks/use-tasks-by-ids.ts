import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import type { Task } from "@polpo-ai/sdk";

export interface UseTasksByIdsReturn {
  /** The tasks found, by id (from the store, else fetched one by one). */
  tasks: ReadonlyMap<string, Task>;
  /** Some ids are still being fetched. */
  isLoading: boolean;
}

/** How many single-task requests run at once. */
const CONCURRENCY = 4;
/** At most this many ids are fetched per hook (a page shows a bounded set). */
const MAX_FETCHED = 200;

/**
 * A few tasks by id (a task's dependencies, the tasks artifacts were made in): the store's copy
 * when it holds one, else `GET /tasks/:id` for each missing id (a few at a time, each id once;
 * ids that 404 are not asked again). Fetched tasks go into the store, so they stay live.
 */
export function useTasksByIds(ids: readonly (string | null | undefined)[]): UseTasksByIdsReturn {
  const { client, store } = usePolpoContext();
  const key = useMemo(() => [...new Set(ids.filter((id): id is string => !!id))].sort().join("\n"), [ids]);
  const wanted = useMemo(() => (key ? key.split("\n") : []), [key]);

  const storeTasks = useSyncExternalStore(store.subscribe, () => store.getSnapshot().tasks, () => store.getServerSnapshot().tasks);
  const tasks = useMemo(() => {
    const out = new Map<string, Task>();
    for (const id of wanted) {
      const t = storeTasks.get(id);
      if (t) out.set(id, t);
    }
    return out;
  }, [wanted, storeTasks]);

  /** Ids asked for already (found, missing or in flight): never asked twice. */
  const askedRef = useRef(new Set<string>());
  const [pending, setPending] = useState(0);

  useEffect(() => {
    const held = store.getSnapshot().tasks;
    const missing = wanted.filter((id) => !held.has(id) && !askedRef.current.has(id)).slice(0, Math.max(0, MAX_FETCHED - askedRef.current.size));
    if (missing.length === 0) return;
    for (const id of missing) askedRef.current.add(id);
    let cancelled = false;
    setPending((n) => n + missing.length);
    const queue = [...missing];
    const worker = async () => {
      while (!cancelled && queue.length > 0) {
        const id = queue.shift()!;
        try {
          const task = await client.getTask(id);
          // into the store even after unmount: it is shared, and the id counts as asked
          if (task) store.mergeTasks([task]);
        } catch {
          /* deleted or not visible: shown by id */
        } finally {
          if (!cancelled) setPending((n) => Math.max(0, n - 1));
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, worker));
    return () => {
      cancelled = true;
      // not fetched yet: ask again next time
      for (const id of queue) askedRef.current.delete(id);
      setPending(0);
    };
  }, [wanted, client, store]);

  return { tasks, isLoading: pending > 0 };
}

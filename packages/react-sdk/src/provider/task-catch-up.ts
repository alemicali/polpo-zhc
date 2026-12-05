import type { PolpoClient, PolpoStore, Task } from "@polpo-ai/sdk";

/** Page size of the reconnect catch-up. */
export const CATCH_UP_PAGE_SIZE = 100;
/** At most this many pages: past it, the mounted hooks' own (filtered, paged) fetches take over. */
export const CATCH_UP_MAX_PAGES = 5;
/**
 * Look back this much before the stream was last known up: absorbs the skew between this
 * client's clock and the server's (`updatedSince` is compared with the server's `updatedAt`).
 */
export const CATCH_UP_MARGIN_MS = 5 * 60_000;

/**
 * After an SSE reconnect, fetch only the tasks updated while the stream was down (`updatedSince`,
 * newest first, paged and capped) and merge them into the store — never the whole task list.
 * Skipped when the store holds no task (no mounted view needs them). Returns how many came back.
 */
export async function catchUpTasks(
  client: Pick<PolpoClient, "getTasksPage">,
  store: Pick<PolpoStore, "getSnapshot" | "mergeTasks">,
  since: string,
  opts: { pageSize?: number; maxPages?: number } = {},
): Promise<number> {
  if (store.getSnapshot().tasks.size === 0) return 0;
  const pageSize = opts.pageSize ?? CATCH_UP_PAGE_SIZE;
  const maxPages = opts.maxPages ?? CATCH_UP_MAX_PAGES;
  let cursor: string | null = null;
  let n = 0;
  for (let i = 0; i < maxPages; i++) {
    const page = await client.getTasksPage({ updatedSince: since, limit: pageSize, ...(cursor ? { cursor } : {}) });
    if (page.tasks.length > 0) store.mergeTasks(page.tasks as Task[]);
    n += page.tasks.length;
    if (!page.hasMore || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return n;
}

/**
 * Where a catch-up starts: the earlier of the last event received and the moment the stream was
 * seen dropping (a dead connection can go unnoticed for a while), minus the margin. Both are
 * client times (the event source stamps events on receipt).
 */
export function catchUpSince(lastEventAt: string | undefined, disconnectedAt: number): string {
  const event = lastEventAt ? Date.parse(lastEventAt) : NaN;
  const at = Number.isNaN(event) ? disconnectedAt : Math.min(event, disconnectedAt);
  return new Date(at - CATCH_UP_MARGIN_MS).toISOString();
}

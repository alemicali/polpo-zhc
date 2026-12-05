/**
 * Numbers from the server's task aggregates (`TaskFacets`: `counts=true` on a task page, see
 * useTaskFacets) instead of from loaded tasks: an instance holds thousands of tasks, the pages
 * never load them all.
 */
import type { TaskFacets } from "@polpo-ai/react";

/** One mission's (group's) task outcomes: what countTaskOutcomes gives on its tasks, plus running. */
export interface GroupTaskStats {
  /** Ran and finished (not the ones a decision left out). */
  done: number;
  /** Done without running: a decision node took another branch. */
  notReached: number;
  failed: number;
  /** Stopped on purpose: not failed. */
  cancelled: number;
  /** In progress or in review. */
  running: number;
  total: number;
}

/** Each group's (mission's) task outcomes, from the aggregates' buckets. */
export function taskStatsByGroup(facets: TaskFacets | null | undefined): Map<string, GroupTaskStats> {
  const out = new Map<string, GroupTaskStats>();
  for (const b of facets?.buckets ?? []) {
    if (!b.group) continue;
    const s = out.get(b.group) ?? { done: 0, notReached: 0, failed: 0, cancelled: 0, running: 0, total: 0 };
    s.total += b.count;
    if (b.status === "done") {
      if (b.notReached) s.notReached += b.count;
      else s.done += b.count;
    } else if (b.status === "failed") s.failed += b.count;
    else if (b.status === "cancelled") s.cancelled += b.count;
    else if (b.status === "in_progress" || b.status === "review") s.running += b.count;
    out.set(b.group, s);
  }
  return out;
}

/** Tasks per status, without the ones a decision left out (they are all `done`). */
export function ranByStatus(facets: TaskFacets): Record<string, number> {
  const out: Record<string, number> = { ...facets.byStatus };
  if (facets.notReached > 0) out.done = Math.max(0, (out.done ?? 0) - facets.notReached);
  return out;
}

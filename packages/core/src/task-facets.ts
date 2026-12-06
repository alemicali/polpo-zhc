/**
 * Server-side aggregates of a filtered task list. A paginated list only ever holds a page, so
 * every count a surface shows (the status tabs, "N tasks", the kanban column badges, the group
 * summaries, the filter options) must come from here — computed over every task matching the
 * active filters — and never from the rows loaded so far.
 *
 * `buckets` holds one row per (status, group, assignTo, notReached) combination with its count:
 * any grouping (by status, mission, agent, team, or two of them crossed) is a sum over buckets.
 *
 * Facet semantics: `byStatus`, `notReached`, `byGroup`, `byAssignTo` and `buckets` honour every
 * filter except the status ones (`status`, `notReached`), so a status tab bar shows how many
 * tasks each tab would list; `total` honours every filter, status included (the size of the list).
 *
 * Pure and dependency-free: the stores (SQL GROUP BY), the API (in-memory fallback) and the
 * dashboard all share these shapes.
 */
import { taskSkip } from "./task-skip.js";

/** The filters of a task list (GET /tasks): every one AND-combined, the list ones any-of. */
export interface TaskListFilter {
  /** Words in the title or description (full-text search in the stores, substring in memory). */
  q?: string | null;
  /** Any of these statuses. */
  status?: readonly string[] | null;
  /** true: only the tasks a decision node left out (done without running); false: none of them. */
  notReached?: boolean | null;
  /** Any of these groups (a mission's tasks are grouped by its name). */
  group?: readonly string[] | null;
  /** The tasks of this mission (exact id). */
  missionId?: string | null;
  /** Any of these agents. */
  assignTo?: readonly string[] | null;
  /** Updated at or after this ISO time. */
  updatedSince?: string | null;
  /** Created at or after this ISO time. */
  createdSince?: string | null;
  /** Updated strictly before this ISO time (a closed window's end: "yesterday" ends at today's midnight). */
  updatedBefore?: string | null;
  /** Created strictly before this ISO time. */
  createdBefore?: string | null;
}

/** How many tasks share one (status, group, assignTo, notReached) combination. */
export interface TaskFacetBucket {
  status: string;
  /** null: the task has no group (no mission). */
  group: string | null;
  assignTo: string;
  /** A decision node left it out (always with status `done`). */
  notReached: boolean;
  count: number;
}

/** Aggregates of every task matching a list's filters (see the facet semantics above). */
export interface TaskFacets {
  /** Tasks matching every filter, status included: how long the whole list is. */
  total: number;
  /** Tasks per status (status filters ignored). `done` includes the not-reached ones. */
  byStatus: Record<string, number>;
  /** Done tasks a decision node left out (status filters ignored). Tasks that ran: byStatus.done - notReached. */
  notReached: number;
  /** Tasks per group; "" is the tasks with no group (status filters ignored). */
  byGroup: Record<string, number>;
  /** Tasks per agent (status filters ignored). */
  byAssignTo: Record<string, number>;
  /** Every (status, group, assignTo, notReached) combination with its count (status filters ignored). */
  buckets: TaskFacetBucket[];
}

interface TaskLike {
  status: string;
  group?: string | null;
  missionId?: string | null;
  assignTo?: string | null;
  title?: string | null;
  description?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  result?: { stdout?: string; skipped?: unknown } | null;
}

/** A list query param as values: `a,b` → ["a", "b"]; empty → undefined. */
export function parseListParam(raw: string | readonly string[] | null | undefined): string[] | undefined {
  if (raw === null || raw === undefined) return undefined;
  const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((v: string) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  return parts.length ? [...new Set(parts)] : undefined;
}

/**
 * The `group` query param as values. A group is a mission's name, and a name may hold commas
 * ("… · sito Claudio, QA Dev-DS"): the whole value is always one of the groups, and its
 * comma-separated parts are the others (the any-of list form, `a,b`).
 */
export function parseGroupParam(raw: string | readonly string[] | null | undefined): string[] | undefined {
  if (raw === null || raw === undefined) return undefined;
  const whole = (Array.isArray(raw) ? raw : [raw]).map((v: string) => v.trim()).filter((v) => v.includes(","));
  const values = [...whole, ...(parseListParam(raw) ?? [])];
  return values.length ? [...new Set(values)] : undefined;
}

/** Did a decision node leave this task out? (the same rule as taskSkip(), for done tasks) */
export function taskIsNotReached(task: TaskLike): boolean {
  return task.status === "done" && taskSkip(task) !== undefined;
}

/** Does a task match the filter? `ignoreStatus` leaves the status filters out (facets). */
export function taskMatchesFilter(task: TaskLike, f: TaskListFilter, opts: { ignoreStatus?: boolean } = {}): boolean {
  if (!opts.ignoreStatus) {
    if (f.status?.length && !f.status.includes(task.status)) return false;
    if (f.notReached === true && !taskIsNotReached(task)) return false;
    if (f.notReached === false && taskIsNotReached(task)) return false;
  }
  if (f.group?.length && !f.group.includes(task.group ?? "")) return false;
  if (f.missionId && task.missionId !== f.missionId) return false;
  if (f.assignTo?.length && !f.assignTo.includes(task.assignTo ?? "")) return false;
  if (f.updatedSince && (task.updatedAt ?? task.createdAt ?? "") < f.updatedSince) return false;
  if (f.createdSince && (task.createdAt ?? "") < f.createdSince) return false;
  if (f.updatedBefore && (task.updatedAt ?? task.createdAt ?? "") >= f.updatedBefore) return false;
  if (f.createdBefore && (task.createdAt ?? "") >= f.createdBefore) return false;
  const q = f.q?.trim().toLowerCase();
  if (q) {
    const hay = `${task.title ?? ""}\n${task.description ?? ""}`.toLowerCase();
    if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
  }
  return true;
}

/** Fold buckets into the facets (byStatus, byGroup, byAssignTo, notReached). */
export function summarizeTaskFacets(buckets: readonly TaskFacetBucket[], total: number): TaskFacets {
  const byStatus: Record<string, number> = {};
  const byGroup: Record<string, number> = {};
  const byAssignTo: Record<string, number> = {};
  let notReached = 0;
  for (const b of buckets) {
    byStatus[b.status] = (byStatus[b.status] ?? 0) + b.count;
    const g = b.group ?? "";
    byGroup[g] = (byGroup[g] ?? 0) + b.count;
    byAssignTo[b.assignTo] = (byAssignTo[b.assignTo] ?? 0) + b.count;
    if (b.notReached) notReached += b.count;
  }
  return { total, byStatus, notReached, byGroup, byAssignTo, buckets: [...buckets] };
}

/** Does a bucket match the status filters of a list? (to derive `total` from the buckets) */
export function bucketMatchesStatus(b: Pick<TaskFacetBucket, "status" | "notReached">, f: TaskListFilter): boolean {
  if (f.status?.length && !f.status.includes(b.status)) return false;
  if (f.notReached === true && !b.notReached) return false;
  if (f.notReached === false && b.notReached) return false;
  return true;
}

/** Group raw (status, group, assignTo, notReached) rows into buckets. */
export function bucketize(rows: Iterable<{ status: string; group?: string | null; assignTo?: string | null; notReached: boolean; count?: number }>): TaskFacetBucket[] {
  const map = new Map<string, TaskFacetBucket>();
  for (const r of rows) {
    const group = r.group ?? null;
    const assignTo = r.assignTo ?? "";
    const key = JSON.stringify([r.status, group, assignTo, r.notReached]);
    const prev = map.get(key);
    if (prev) prev.count += r.count ?? 1;
    else map.set(key, { status: r.status, group, assignTo, notReached: r.notReached, count: r.count ?? 1 });
  }
  return [...map.values()];
}

/** The facets of an in-memory task list (stores that cannot aggregate in SQL). */
export function computeTaskFacets(tasks: readonly TaskLike[], f: TaskListFilter): TaskFacets {
  const rows: Array<{ status: string; group: string | null; assignTo: string; notReached: boolean }> = [];
  for (const t of tasks) {
    if (!taskMatchesFilter(t, f, { ignoreStatus: true })) continue;
    rows.push({ status: t.status, group: t.group ?? null, assignTo: t.assignTo ?? "", notReached: taskIsNotReached(t) });
  }
  const buckets = bucketize(rows);
  const total = buckets.reduce((n, b) => n + (bucketMatchesStatus(b, f) ? b.count : 0), 0);
  return summarizeTaskFacets(buckets, total);
}

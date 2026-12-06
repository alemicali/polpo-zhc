/**
 * List filters in the URL, so a filtered Tasks or Missions page is a link: the dashboard's numbers
 * open it, it can be shared, and Back returns to where it came from.
 *
 *   ?period=today|yesterday|7d|30d|all   the time window (all: no time filter); absent: the page's default
 *   &from=<ISO>                the window's exact start, when it is not the preset's own (the
 *                              dashboard's rolling "last 7 days" starts 7×24h back, the Tasks
 *                              page's at midnight 6 days ago): the page then filters on that instant
 *   &to=<ISO>                  the window's exact end (exclusive), when it is not the preset's own
 *                              (yesterday ends at today's local midnight; the other presets run to now)
 *   &field=createdAt           filter on the creation time (default: the last update, updatedAt)
 *   &status=failed             Tasks: comma-separated task statuses (in_progress,review), or all /
 *                              not_reached; Missions: comma-separated mission statuses
 */
import type { MissionStatus, TaskStatus } from "@polpo-ai/react";
import {
  getTimeRangeAfter,
  getTimeRangeBefore,
  timeRangePresets,
  type TimeField,
  type TimeFilterState,
  type TimeRange,
} from "./time-filter";

export const PERIOD_PARAM = "period";
export const FROM_PARAM = "from";
export const TO_PARAM = "to";
export const FIELD_PARAM = "field";
export const STATUS_PARAM = "status";

function isTimeRange(value: string | null): value is TimeRange {
  return timeRangePresets.some((preset) => preset.value === value);
}

/**
 * The time filter the URL asks for: undefined when it says nothing (the page keeps its default),
 * null for "all time", else the window (its `from` / `to` instants when given, else the preset's).
 */
export function timeFilterFromParams(params: URLSearchParams, now = new Date()): TimeFilterState | null | undefined {
  const period = params.get(PERIOD_PARAM);
  if (period === "all") return null;
  if (!isTimeRange(period)) return undefined;
  const field: TimeField = params.get(FIELD_PARAM) === "createdAt" ? "createdAt" : "updatedAt";
  const from = Date.parse(params.get(FROM_PARAM) ?? "");
  const to = Date.parse(params.get(TO_PARAM) ?? "");
  const before = Number.isFinite(to) ? to : getTimeRangeBefore(period, now);
  return {
    field,
    range: period,
    after: Number.isFinite(from) ? from : getTimeRangeAfter(period, now),
    ...(before !== undefined ? { before } : {}),
  };
}

/** Writes a time filter into the params (null: all time); `from` / `to` only when they are not the preset's own. */
export function writeTimeFilterParams(params: URLSearchParams, filter: TimeFilterState | null, now = new Date()): void {
  params.delete(FROM_PARAM);
  params.delete(TO_PARAM);
  params.delete(FIELD_PARAM);
  if (!filter) {
    params.set(PERIOD_PARAM, "all");
    return;
  }
  params.set(PERIOD_PARAM, filter.range);
  if (filter.field === "createdAt") params.set(FIELD_PARAM, "createdAt");
  if (filter.after !== getTimeRangeAfter(filter.range, now)) params.set(FROM_PARAM, new Date(filter.after).toISOString());
  if (filter.before !== undefined && filter.before !== getTimeRangeBefore(filter.range, now)) params.set(TO_PARAM, new Date(filter.before).toISOString());
}

// ── Tasks: status ──

/** The Tasks list's status tabs: every one is a server-side filter, counted by the server. */
export type StatusTab = "all" | "in_progress" | "review" | "done" | "failed" | "cancelled" | "pending" | "paused" | "not_reached";

export const TASK_STATUSES: readonly TaskStatus[] = [
  "draft", "pending", "awaiting_approval", "assigned", "in_progress", "review", "paused", "done", "failed", "cancelled",
];

/** The task statuses each tab lists (not_reached and all are not a status set). */
const TAB_STATUSES: Partial<Record<StatusTab, readonly TaskStatus[]>> = {
  in_progress: ["in_progress"],
  review: ["review"],
  done: ["done"],
  // real execution errors only: cancelled tasks have their own tab
  failed: ["failed"],
  cancelled: ["cancelled"],
  pending: ["pending", "assigned"],
  paused: ["paused"],
};

/**
 * What the Tasks page shows for a `status` value: a tab when the statuses are exactly one tab's,
 * else `custom` (any set of statuses, such as the dashboard's "Running" = in_progress + review).
 */
export type TaskStatusSelection = { tab: StatusTab; custom: null } | { tab: "all"; custom: TaskStatus[] };

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v) => b.includes(v));

export function taskStatusSelectionFromParam(raw: string | null): TaskStatusSelection {
  const values = [...new Set((raw ?? "").split(",").map((v) => v.trim()).filter(Boolean))];
  if (values.length === 1 && values[0] === "not_reached") return { tab: "not_reached", custom: null };
  const statuses = TASK_STATUSES.filter((s) => values.includes(s));
  if (statuses.length === 0) return { tab: "all", custom: null };
  for (const [tab, set] of Object.entries(TAB_STATUSES) as [StatusTab, readonly TaskStatus[]][]) {
    if (sameSet(statuses, set)) return { tab, custom: null };
  }
  return { tab: "all", custom: statuses };
}

/** The `status` value of a tab (null: none, the "All" tab is the default). */
export function statusTabParam(tab: StatusTab): string | null {
  if (tab === "all") return null;
  if (tab === "not_reached") return "not_reached";
  return (TAB_STATUSES[tab] ?? []).join(",");
}

/** The `status` value of any set of task statuses. */
export function taskStatusesParam(statuses: readonly TaskStatus[]): string {
  return TASK_STATUSES.filter((s) => statuses.includes(s)).join(",");
}

// ── Missions: status ──

const MISSION_STATUSES: readonly MissionStatus[] = [
  "draft", "scheduled", "recurring", "active", "paused", "completed", "failed", "cancelled",
];

/** The mission statuses of a `status` value (comma-separated; unknown ones dropped). */
export function missionStatusesFromParam(raw: string | null): Set<MissionStatus> {
  const values = (raw ?? "").split(",").map((v) => v.trim());
  return new Set(MISSION_STATUSES.filter((s) => values.includes(s)));
}

/** A set of statuses as the list's server filters: "done" is what ran (not the not-reached ones). */
export function customStatusFilter(statuses: readonly TaskStatus[]): { status: string[]; notReached?: boolean } {
  return { status: [...statuses], ...(statuses.includes("done") ? { notReached: false } : {}) };
}

/**
 * The dashboard's numbers as links to the data behind them. Each status number is counted from the
 * groups below, and links to the Tasks page filtered to the same statuses and the same window (the
 * dashboard's period, on the last update time), so the Tasks page shows the same count.
 */
import type { TaskStatus } from "@polpo-ai/react";
import type { TokenUsageRange } from "@/hooks/use-token-usage";
import type { TimeFilterState, TimeRange } from "./time-filter";
import { STATUS_PARAM, taskStatusesParam, writeTimeFilterParams } from "./url-filters";

/** The dashboard's task status groups: what each of its numbers counts (not-reached tasks left out). */
export const DASHBOARD_STATUS_GROUPS = {
  /** Ticker "Pending": not started and not queued for an agent. */
  pending: ["pending", "paused", "draft"],
  /** Ticker "Queued": handed to an agent, or waiting for an approval. */
  queued: ["assigned", "awaiting_approval"],
  /** Ticker and Task Progress "Running": working, or being reviewed. */
  running: ["in_progress", "review"],
  done: ["done"],
  /** Real execution errors only: cancelled tasks (stopped on purpose) are counted apart. */
  failed: ["failed"],
  /** Stopped on purpose (killed, mission aborted, dependency cancelled): not a failure. */
  cancelled: ["cancelled"],
  /** Task Progress "Queued": waiting to start (the Tasks page's Queued tab). */
  waiting: ["pending", "assigned"],
  /** Task Progress "Paused": stopped by a person, a rule or a gate, to be resumed. */
  paused: ["paused"],
} as const satisfies Record<string, readonly TaskStatus[]>;

export type DashboardStatusGroup = keyof typeof DASHBOARD_STATUS_GROUPS;

/** Closed statuses: counted on the day they closed (their last update). Every other status is open. */
const DASHBOARD_CLOSED_STATUSES: readonly TaskStatus[] = ["done", "failed", "cancelled"];

/** An open task (to do, running, paused...): part of the current state, not of the day it last changed. */
export function isOpenTaskStatus(status: TaskStatus): boolean {
  return !DASHBOARD_CLOSED_STATUSES.includes(status);
}

/**
 * Whether the period shows the open tasks as they are now, whatever day they last changed: every
 * period that runs to now. Yesterday is a closed day: it counts only what closed in it.
 */
export function dashboardShowsOpenNow(range: TokenUsageRange): boolean {
  return range !== "yesterday";
}

/**
 * The dashboard's tasks per status: the closed ones of the window (`windowed`), the open ones as they
 * are now (`openNow`, every open task whatever its last update) in the periods that run to now; none
 * in yesterday. Until `openNow` is known the window's open ones stand in.
 */
export function dashboardStatusCounts(
  windowed: Record<string, number>,
  openNow: Record<string, number> | null | undefined,
  range: TokenUsageRange,
): Record<string, number> {
  const out: Record<string, number> = {};
  const showOpen = dashboardShowsOpenNow(range);
  for (const [status, n] of Object.entries(windowed)) {
    if (!isOpenTaskStatus(status as TaskStatus)) out[status] = n;
    else if (showOpen && !openNow) out[status] = n;
  }
  if (showOpen && openNow) {
    for (const [status, n] of Object.entries(openNow)) if (isOpenTaskStatus(status as TaskStatus)) out[status] = n;
  }
  return out;
}

/** The group a task status counts in, of the given groups (undefined: none of them). */
export function dashboardGroupOf<G extends DashboardStatusGroup>(status: TaskStatus, groups: readonly G[]): G | undefined {
  return groups.find((g) => (DASHBOARD_STATUS_GROUPS[g] as readonly TaskStatus[]).includes(status));
}

/**
 * The start of the dashboard's period (epoch millis, inclusive): today and yesterday are the viewer's
 * local calendar days, 24h / 7d / 30d roll back from `now`, all time is 0.
 */
export function dashboardRangeStart(range: TokenUsageRange, now = new Date()): number {
  if (range === "all") return 0;
  if (range === "today" || range === "yesterday") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    if (range === "yesterday") start.setDate(start.getDate() - 1);
    return start.getTime();
  }
  const duration = range === "24h" ? 1 : range === "7d" ? 7 : 30;
  return now.getTime() - duration * 86_400_000;
}

/**
 * The end of the dashboard's period (epoch millis, exclusive), given its start: yesterday is a
 * closed window that ends at the next local midnight (today's); every other period runs to now
 * (undefined).
 */
export function dashboardRangeEnd(range: TokenUsageRange, cutoff: number): number | undefined {
  if (range !== "yesterday") return undefined;
  const end = new Date(cutoff);
  end.setDate(end.getDate() + 1);
  end.setHours(0, 0, 0, 0);
  return end.getTime();
}

/** Is an instant (epoch millis) in the dashboard's period starting at `cutoff`? */
export function inDashboardRange(at: number, range: TokenUsageRange, cutoff: number): boolean {
  if (range === "all") return true;
  const end = dashboardRangeEnd(range, cutoff);
  return at >= cutoff && (end === undefined || at < end);
}

/** The dashboard's period as a list time filter (null: all time), starting at `cutoff` (and ending, for yesterday). */
export function dashboardTimeFilter(range: TokenUsageRange, cutoff: number): TimeFilterState | null {
  if (range === "all") return null;
  const preset: TimeRange = range === "24h" ? "today" : range;
  const before = dashboardRangeEnd(range, cutoff);
  return { field: "updatedAt", range: preset, after: cutoff, ...(before !== undefined ? { before } : {}) };
}

function query(params: URLSearchParams): string {
  const s = params.toString();
  return s ? `?${s}` : "";
}

/**
 * The Tasks page with the given statuses ("all": every status) in the dashboard's window. Open
 * statuses only, in a period that runs to now: no window (they are counted as they are now).
 */
export function dashboardTasksHref(statuses: readonly TaskStatus[] | "all", range: TokenUsageRange, cutoff: number, now = new Date()): string {
  const params = new URLSearchParams();
  params.set(STATUS_PARAM, statuses === "all" ? "all" : taskStatusesParam(statuses));
  const openOnly = statuses !== "all" && statuses.every(isOpenTaskStatus) && dashboardShowsOpenNow(range);
  writeTimeFilterParams(params, openOnly ? null : dashboardTimeFilter(range, cutoff), now);
  return `/tasks${query(params)}`;
}

/** The Missions page filtered to the active missions in the dashboard's window. */
export function dashboardMissionsHref(range: TokenUsageRange, cutoff: number, now = new Date()): string {
  const params = new URLSearchParams();
  params.set(STATUS_PARAM, "active");
  // active missions are open: as they are now in the periods that run to now
  writeTimeFilterParams(params, dashboardShowsOpenNow(range) ? null : dashboardTimeFilter(range, cutoff), now);
  return `/missions${query(params)}`;
}

/** The id of the dashboard's "Active Agents" section (the Agents Online card scrolls to it). */
export const ACTIVE_AGENTS_ANCHOR = "active-agents";

// ── Accessible names (Italian, as the owner asked) ──

const PERIOD_IT: Record<TokenUsageRange, string> = {
  today: "oggi",
  yesterday: "ieri",
  "24h": "ultime 24 ore",
  "7d": "ultimi 7 giorni",
  "30d": "ultimi 30 giorni",
  all: "da sempre",
};

/** The status words, singular and plural ("" for every status). */
const STATUS_IT: Record<DashboardStatusGroup | "all", [string, string]> = {
  all: ["", ""],
  pending: ["in attesa", "in attesa"],
  queued: ["in coda", "in coda"],
  running: ["in esecuzione", "in esecuzione"],
  done: ["completato", "completati"],
  failed: ["fallito", "falliti"],
  cancelled: ["annullato", "annullati"],
  waiting: ["in coda", "in coda"],
  paused: ["in pausa", "in pausa"],
};

/** Whether a number is read starting with a vowel in Italian (otto, undici, ottanta…): «gli 11», «i 12». */
function vowelNumber(n: number): boolean {
  const s = String(n);
  return s.startsWith("8") || (s.startsWith("11") && [2, 5, 8].includes(s.length));
}

/** «Vedi i 12 task falliti nel periodo: ultimi 7 giorni». */
export function dashboardTasksLabel(count: number, group: DashboardStatusGroup | "all", range: TokenUsageRange): string {
  const [one, many] = STATUS_IT[group];
  const period = `nel periodo: ${PERIOD_IT[range]}`;
  const words = (s: string) => (s ? ` ${s}` : "");
  if (count === 0) return `Nessun task${words(one)} ${period}`;
  if (count === 1) return `Vedi 1 task${words(one)} ${period}`;
  return `Vedi ${vowelNumber(count) ? "gli" : "i"} ${count} task${words(many)} ${period}`;
}

/** «Vedi le 3 missioni attive nel periodo: oggi». */
export function dashboardMissionsLabel(count: number, range: TokenUsageRange): string {
  const period = `nel periodo: ${PERIOD_IT[range]}`;
  if (count === 0) return `Nessuna missione attiva ${period}`;
  if (count === 1) return `Vedi 1 missione attiva ${period}`;
  return `Vedi le ${count} missioni attive ${period}`;
}

/** «Vai ai 2 agenti online, più in basso». */
export function dashboardAgentsLabel(count: number): string {
  if (count === 0) return "Vai alla sezione agenti online, più in basso";
  if (count === 1) return "Vai all'agente online, più in basso";
  return `Vai ${vowelNumber(count) ? "agli" : "ai"} ${count} agenti online, più in basso`;
}

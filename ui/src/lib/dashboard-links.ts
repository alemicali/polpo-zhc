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
} as const satisfies Record<string, readonly TaskStatus[]>;

export type DashboardStatusGroup = keyof typeof DASHBOARD_STATUS_GROUPS;

/** The group a task status counts in, of the given groups (undefined: none of them). */
export function dashboardGroupOf<G extends DashboardStatusGroup>(status: TaskStatus, groups: readonly G[]): G | undefined {
  return groups.find((g) => (DASHBOARD_STATUS_GROUPS[g] as readonly TaskStatus[]).includes(status));
}

/** The dashboard's period as a list time filter (null: all time), starting at `cutoff`. */
export function dashboardTimeFilter(range: TokenUsageRange, cutoff: number): TimeFilterState | null {
  if (range === "all") return null;
  const preset: TimeRange = range === "24h" ? "today" : range;
  return { field: "updatedAt", range: preset, after: cutoff };
}

function query(params: URLSearchParams): string {
  const s = params.toString();
  return s ? `?${s}` : "";
}

/** The Tasks page with the given statuses ("all": every status) in the dashboard's window. */
export function dashboardTasksHref(statuses: readonly TaskStatus[] | "all", range: TokenUsageRange, cutoff: number, now = new Date()): string {
  const params = new URLSearchParams();
  params.set(STATUS_PARAM, statuses === "all" ? "all" : taskStatusesParam(statuses));
  writeTimeFilterParams(params, dashboardTimeFilter(range, cutoff), now);
  return `/tasks${query(params)}`;
}

/** The Missions page filtered to the active missions in the dashboard's window. */
export function dashboardMissionsHref(range: TokenUsageRange, cutoff: number, now = new Date()): string {
  const params = new URLSearchParams();
  params.set(STATUS_PARAM, "active");
  writeTimeFilterParams(params, dashboardTimeFilter(range, cutoff), now);
  return `/missions${query(params)}`;
}

/** The id of the dashboard's "Active Agents" section (the Agents Online card scrolls to it). */
export const ACTIVE_AGENTS_ANCHOR = "active-agents";

// ── Accessible names (Italian, as the owner asked) ──

const PERIOD_IT: Record<TokenUsageRange, string> = {
  today: "oggi",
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

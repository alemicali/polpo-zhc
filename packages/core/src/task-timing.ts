/**
 * How long a task took, two ways:
 * - total: from its creation to its end (or now) — what it took in the end, queue, waits on other
 *   tasks, rate limits and pauses included;
 * - work: the time its runs actually worked (first run, retries, continuations), pauses and waits excluded.
 * wait = total − work.
 */
import { MAX_TASK_RUNS } from "./run-context.js";

export interface TaskTiming {
  /** Creation → end (done / failed / cancelled: its last update) or now. */
  totalMs: number;
  /** The runs' time in all (a running run up to now). */
  workMs: number;
  /** totalMs − workMs: queue, waits on dependencies, rate limits, pauses. */
  waitMs: number;
  /** Runs counted. */
  runs: number;
  /** Ended (done, failed or cancelled): totalMs no longer grows. */
  finished: boolean;
  /** It holds MAX_TASK_RUNS runs: older ones may have been dropped, workMs may be short. */
  partial?: boolean;
}

interface TimingRun { startedAt?: string; endedAt?: string; durationMs?: number; status?: string }
interface TimingTask { status?: string; createdAt?: string; updatedAt?: string; runs?: TimingRun[] }

const FINISHED = new Set(["done", "failed", "cancelled"]);
const ms = (iso: string | undefined) => (iso ? Date.parse(iso) : NaN);

/** One run's working time: its recorded duration, else its start → end, else (running) start → now. */
export function runWorkMs(run: TimingRun, now: number = Date.now()): number {
  if (typeof run.durationMs === "number" && Number.isFinite(run.durationMs) && run.durationMs >= 0) return run.durationMs;
  const start = ms(run.startedAt);
  if (!Number.isFinite(start)) return 0;
  const end = run.endedAt ? ms(run.endedAt) : run.status === "running" ? now : NaN;
  return Number.isFinite(end) && end > start ? end - start : 0;
}

export function computeTaskTiming(task: TimingTask, now: number = Date.now()): TaskTiming {
  const runs = Array.isArray(task.runs) ? task.runs : [];
  const finished = FINISHED.has(task.status ?? "");
  const created = ms(task.createdAt);
  const end = finished ? ms(task.updatedAt) : now;
  let workMs = 0;
  for (const r of runs) workMs += runWorkMs(r, now);
  const totalMs = Number.isFinite(created) && Number.isFinite(end) ? Math.max(0, end - created, workMs) : workMs;
  return {
    totalMs,
    workMs,
    waitMs: Math.max(0, totalMs - workMs),
    runs: runs.length,
    finished,
    ...(runs.length >= MAX_TASK_RUNS ? { partial: true } : {}),
  };
}

/** "45s", "12m", "1h 05m", "2d 3h" */
export function formatTimingMs(v: number): string {
  const s = Math.round(v / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "work 42m · total 19h 10m (waits and pauses 18h 28m)", for text outputs (MCP, Polpo's tools). */
export function describeTaskTiming(t: TaskTiming): string {
  const work = `work ${formatTimingMs(t.workMs)}${t.partial ? " (older runs dropped)" : ""}`;
  const total = `${t.finished ? "total" : "so far"} ${formatTimingMs(t.totalMs)}`;
  return t.waitMs >= 1000 ? `${work} · ${total} (waits and pauses ${formatTimingMs(t.waitMs)})` : `${work} · ${total}`;
}

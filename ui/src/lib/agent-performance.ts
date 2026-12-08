/**
 * An agent's performance from its tasks (the agent page's Performance card and tab): how its tasks
 * ended (outcomes, for the donut), the success rate week by week, and what a finished task costs
 * and takes on average. Pure helpers over the tasks the page already has (GET /tasks?assignTo=…).
 */
import type { Task } from "@polpo-ai/react";
import { computeTaskTiming } from "@polpo-ai/core/task-timing";
import { isNotReached } from "@/lib/task-not-reached";
import { taskCostSummaryOf } from "@/lib/task-cost";
import { tones, type Tone } from "@/lib/status-tokens";

export type OutcomeKey = "done" | "failed" | "cancelled" | "active" | "queued";

export interface OutcomeMeta {
  key: OutcomeKey;
  label: string;
  /** What the slice counts, in a few words. */
  help: string;
  tone: Tone;
}

/** The slices, in the donut's order (status colours from the look's tokens). */
export const OUTCOMES: OutcomeMeta[] = [
  { key: "done", label: "Done", help: "Finished and accepted", tone: "success" },
  { key: "failed", label: "Failed", help: "Ended with an error or did not pass review", tone: "destructive" },
  { key: "cancelled", label: "Cancelled", help: "Stopped on purpose: not counted as a failure", tone: "cancelled" },
  { key: "active", label: "In progress", help: "Assigned, running, in review or paused", tone: "running" },
  { key: "queued", label: "Queued", help: "Waiting to start (queued, awaiting approval, draft)", tone: "queued" },
];

export interface OutcomeSlice extends OutcomeMeta {
  count: number;
  /** Share of all counted tasks, 0–100 (rounded). */
  percent: number;
  /** CSS colour (a token) for the chart. */
  color: string;
}

/** Which outcome a task counts as; null for a task a decision left out (not work the agent did). */
export function outcomeOf(task: Pick<Task, "status"> & Partial<Task>): OutcomeKey | null {
  if (isNotReached(task as Task)) return null;
  switch (task.status) {
    case "done": return "done";
    case "failed": return "failed";
    case "cancelled": return "cancelled";
    case "assigned": case "in_progress": case "review": case "paused": return "active";
    case "pending": case "awaiting_approval": case "draft": return "queued";
    default: return null;
  }
}

export function outcomeCounts(tasks: ReadonlyArray<Task>): Record<OutcomeKey, number> {
  const counts: Record<OutcomeKey, number> = { done: 0, failed: 0, cancelled: 0, active: 0, queued: 0 };
  for (const t of tasks) {
    const k = outcomeOf(t);
    if (k) counts[k]++;
  }
  return counts;
}

/** The non-empty slices with their share (percentages of the counted tasks). */
export function outcomeSlices(counts: Record<OutcomeKey, number>): OutcomeSlice[] {
  const total = OUTCOMES.reduce((s, o) => s + counts[o.key], 0);
  if (!total) return [];
  return OUTCOMES.filter((o) => counts[o.key] > 0).map((o) => ({
    ...o,
    count: counts[o.key],
    percent: Math.round((counts[o.key] / total) * 100),
    color: tones[o.tone].css,
  }));
}

/** "12 done (60%), 3 failed (15%)…": the chart's text equivalent. */
export function outcomesText(slices: ReadonlyArray<OutcomeSlice>): string {
  if (!slices.length) return "No tasks yet";
  return slices.map((s) => `${s.count} ${s.label.toLowerCase()} (${s.percent}%)`).join(", ");
}

/** Done ÷ (done + failed), 0–100; null when nothing finished yet (cancelled ones are left out). */
export function successRateOf(done: number, failed: number): number | null {
  return done + failed > 0 ? Math.round((done / (done + failed)) * 100) : null;
}

export interface WeekPoint {
  /** Monday of the week (local), YYYY-MM-DD. */
  start: string;
  /** "24 Nov" */
  label: string;
  done: number;
  failed: number;
  successRate: number | null;
}

const DAY = 86_400_000;

function mondayOf(d: Date): Date {
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  m.setDate(m.getDate() - ((m.getDay() + 6) % 7));
  return m;
}

function isoDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Finished tasks (done / failed) per week, by when they last changed, for the last `weeks` weeks
 * (oldest first; weeks with nothing finished are kept, at zero).
 */
export function weeklyTrend(tasks: ReadonlyArray<Task>, weeks = 8, now: Date = new Date()): WeekPoint[] {
  const first = mondayOf(now);
  first.setDate(first.getDate() - 7 * (weeks - 1));
  const points: WeekPoint[] = Array.from({ length: weeks }, (_, i) => {
    const d = new Date(first.getFullYear(), first.getMonth(), first.getDate() + 7 * i);
    return { start: isoDay(d), label: d.toLocaleDateString(undefined, { day: "numeric", month: "short" }), done: 0, failed: 0, successRate: null };
  });
  for (const t of tasks) {
    const k = outcomeOf(t);
    if (k !== "done" && k !== "failed") continue;
    const at = new Date(t.updatedAt);
    if (Number.isNaN(at.getTime())) continue;
    const i = Math.floor((mondayOf(at).getTime() - first.getTime() + DAY / 2) / (7 * DAY));
    if (i < 0 || i >= weeks) continue;
    points[i]![k]++;
  }
  for (const p of points) p.successRate = successRateOf(p.done, p.failed);
  return points;
}

export interface TaskAverages {
  /** Average cost of a task with a recorded cost (all its runs), in USD. */
  avgCostUsd: number | null;
  totalCostUsd: number;
  costTasks: number;
  /** Average working time of a finished task: all its runs (pauses, queue and waits excluded), in ms. */
  avgDurationMs: number | null;
  durationTasks: number;
  /** Average creation → end of a finished task (queue, waits and pauses included), in ms. */
  avgTotalMs: number | null;
}

export function taskAverages(tasks: ReadonlyArray<Task>): TaskAverages {
  let totalCostUsd = 0, costTasks = 0, totalMs = 0, durationTasks = 0, wallMs = 0, wallTasks = 0;
  for (const t of tasks) {
    if (isNotReached(t)) continue;
    const cost = taskCostSummaryOf(t);
    if (cost?.runs && cost.usd > 0) {
      totalCostUsd += cost.usd;
      costTasks++;
    }
    if (t.status !== "done" && t.status !== "failed") continue;
    // work: every run (retries and continuations too); a record without runs: its result's duration
    const timing = t.timing ?? computeTaskTiming(t);
    const ms = timing.runs > 0 ? timing.workMs : t.result?.duration;
    if (typeof ms === "number" && ms > 0) {
      totalMs += ms;
      durationTasks++;
    }
    if (timing.totalMs > 0) {
      wallMs += timing.totalMs;
      wallTasks++;
    }
  }
  return {
    avgCostUsd: costTasks ? totalCostUsd / costTasks : null,
    totalCostUsd,
    costTasks,
    avgDurationMs: durationTasks ? totalMs / durationTasks : null,
    durationTasks,
    avgTotalMs: wallTasks ? wallMs / wallTasks : null,
  };
}

/** "$0.42", "$0.0031" */
export function formatTaskUsd(n: number): string {
  return n === 0 ? "$0" : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

/** "45 s", "12 min", "1 h 5 min" */
export function formatTaskDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/**
 * Cancelled tasks (status "cancelled"): stopped on purpose — a person killed it, its mission was
 * aborted, or a task it depends on was cancelled. Finished, but never a failure: failure counts and
 * rates leave them out. Mirrors the server (packages/core/src/state-machine.ts RETRYABLE_STATUSES):
 * failed and cancelled tasks can be retried (back to pending).
 */
import type { Task, TaskStatus } from "@polpo-ai/react";

/** Statuses a task can be retried from. */
export const RETRYABLE_STATUSES: readonly TaskStatus[] = ["failed", "cancelled"];

export const canRetryTask = (task: Pick<Task, "status">): boolean => RETRYABLE_STATUSES.includes(task.status);

/** Finished statuses: done, failed or cancelled. */
export const isTerminalTaskStatus = (status: TaskStatus): boolean => status === "done" || status === "failed" || status === "cancelled";

const CAUSE_TEXT: Record<string, string> = {
  kill: "Stopped",
  mission_abort: "Mission aborted",
  dependency: "Dependency cancelled",
};

/** "Cancelled by anna@acme.com · Mission "Launch" aborted" (who and why, for badges and tooltips). */
export function cancellationSummary(task: Pick<Task, "status" | "cancellation">): string | undefined {
  if (task.status !== "cancelled") return undefined;
  const c = task.cancellation;
  if (!c) return "Cancelled";
  const who = c.by ? `Cancelled by ${c.by}` : "Cancelled";
  const why = c.reason ?? CAUSE_TEXT[c.cause];
  return why ? `${who} · ${why}` : who;
}

import type { TaskStatus } from "./types.js";

/** Valid state transitions for the task state machine. */
export const VALID_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  draft: ["pending", "cancelled"],
  pending: ["assigned", "awaiting_approval", "paused", "cancelled"],
  awaiting_approval: ["assigned", "failed", "done", "pending", "cancelled"],
  assigned: ["in_progress", "awaiting_approval", "paused", "cancelled"],
  in_progress: ["review", "failed", "awaiting_approval", "paused", "cancelled"],
  review: ["done", "failed", "awaiting_approval", "cancelled"],
  done: [],
  failed: ["pending"],
  // resumed (back to pending, continued when a run was stopped) or stopped for good (cancelled)
  paused: ["pending", "failed", "cancelled"],
  // retried: back to pending (not counted as a retry: it did not fail)
  cancelled: ["pending"],
} as const;

/**
 * Finished statuses: nothing more happens to the task unless someone retries it. `cancelled` is
 * finished but not a failure (stopped on purpose): failure counts and rates leave it out.
 */
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ["done", "failed", "cancelled"];

/** Whether a status is finished (done, failed or cancelled). */
export function isTerminalTaskStatus(status: TaskStatus | string): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

/** Statuses a person may retry from (back to pending). */
export const RETRYABLE_STATUSES: readonly TaskStatus[] = ["failed", "cancelled"];

/** Statuses a task can be paused from. */
export const PAUSABLE_STATUSES: readonly TaskStatus[] = ["pending", "assigned", "in_progress"];

/** Check whether a transition from one status to another is valid. */
export function isValidTransition(from: TaskStatus, to: TaskStatus): boolean {
  return VALID_TRANSITIONS[from].includes(to);
}

/** Throw if the transition is invalid. */
export function assertValidTransition(from: TaskStatus, to: TaskStatus): void {
  if (!isValidTransition(from, to)) {
    const allowed = VALID_TRANSITIONS[from];
    throw new Error(
      `Invalid transition: ${from} → ${to} (allowed: ${allowed.join(", ") || "none"})`
    );
  }
}

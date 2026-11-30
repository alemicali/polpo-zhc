/**
 * A task waiting out a model provider's rate limit (HTTP 429): pending, it runs again on its own
 * at `rateLimit.retryAt`, without counting a retry (core rate-limit.ts).
 */
import type { Task } from "@polpo-ai/react";

/** Rate limits in a row a task waits out before it fails (core rate-limit.ts RATE_LIMIT_MAX_RETRIES). */
export const RATE_LIMIT_MAX_RETRIES = 8;

/** Whether the task waits for its rate-limit retry time now. */
export function rateLimitWaiting(task: Pick<Task, "status" | "rateLimit">, now = Date.now()): boolean {
  const at = task.rateLimit?.retryAt ? Date.parse(task.rateLimit.retryAt) : NaN;
  return task.status === "pending" && Number.isFinite(at) && at > now;
}

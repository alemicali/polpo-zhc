/**
 * Task page → the rate-limit banner: a pending task waiting out a model provider's rate limit
 * (HTTP 429) runs again on its own at `retryAt`; these waits do not count as retries.
 */
import { useEffect, useState } from "react";
import { format, formatDistanceToNowStrict } from "date-fns";
import { Timer } from "lucide-react";
import type { Task } from "@polpo-ai/react";
import { cn } from "@/lib/utils";

/** Rate limits in a row a task waits out before it fails (core rate-limit.ts RATE_LIMIT_MAX_RETRIES). */
export const RATE_LIMIT_MAX_RETRIES = 8;

/** Whether the task waits for its rate-limit retry time now. */
export function rateLimitWaiting(task: Pick<Task, "status" | "rateLimit">, now = Date.now()): boolean {
  const at = task.rateLimit?.retryAt ? Date.parse(task.rateLimit.retryAt) : NaN;
  return task.status === "pending" && Number.isFinite(at) && at > now;
}

export function TaskRateLimitBanner({ task, className }: { task: Pick<Task, "status" | "rateLimit">; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  const waiting = rateLimitWaiting(task, now);
  // re-render while it waits so "in 2 minutes" counts down and the banner goes when it is due
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, [waiting]);
  if (!waiting) return null;
  const r = task.rateLimit!;
  const at = new Date(r.retryAt);
  return (
    <div role="status" data-testid="task-rate-limit-banner" className={cn("flex flex-col gap-1 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs", className)}>
      <div className="flex items-center gap-1.5 font-medium text-warning">
        <Timer className="h-3.5 w-3.5 shrink-0" />
        <span>
          Rate limited by {r.provider}: retry at {format(at, "HH:mm:ss")} ({formatDistanceToNowStrict(at, { addSuffix: true })})
        </span>
      </div>
      <p className="text-muted-foreground">
        The provider asked to slow down: it runs again on its own, without counting a retry ({r.retries}/{RATE_LIMIT_MAX_RETRIES} rate limits in a row).
      </p>
      {r.message && <p className="text-foreground whitespace-pre-wrap break-words">{r.message}</p>}
    </div>
  );
}

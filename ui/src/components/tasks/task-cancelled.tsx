/**
 * Task page → the cancelled banner: the task was stopped on purpose (a person killed it, its
 * mission was aborted, or a task it depends on was cancelled). Who, when and why; it is not a
 * failure, and Retry runs it again.
 */
import { format } from "date-fns";
import { Ban } from "lucide-react";
import type { Task } from "@polpo-ai/react";
import { cn } from "@/lib/utils";

const CAUSE: Record<string, string> = {
  kill: "Stopped on request",
  mission_abort: "Its mission was aborted",
  dependency: "A task it depends on was cancelled",
};

export function TaskCancelledBanner({ task, className }: { task: Pick<Task, "status" | "cancellation">; className?: string }) {
  if (task.status !== "cancelled") return null;
  const c = task.cancellation;
  return (
    <div role="status" data-testid="task-cancelled-banner" className={cn("flex flex-col gap-1 rounded-lg border border-status-cancelled/40 bg-status-cancelled/10 px-3 py-2 text-xs", className)}>
      <div className="flex items-center gap-1.5 font-medium text-status-cancelled">
        <Ban className="h-3.5 w-3.5 shrink-0" />
        <span>
          Cancelled{c?.by ? ` by ${c.by}` : ""}{c?.at ? ` · ${format(new Date(c.at), "d MMM HH:mm")}` : ""}
        </span>
      </div>
      <p className="text-muted-foreground">
        {c ? `${CAUSE[c.cause] ?? "Stopped on purpose"}: not a failure.` : "Stopped on purpose: not a failure."} Retry runs it again.
      </p>
      {c?.reason && <p className="text-foreground whitespace-pre-wrap break-words">{c.reason}</p>}
    </div>
  );
}

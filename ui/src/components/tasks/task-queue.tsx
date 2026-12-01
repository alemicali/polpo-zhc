/**
 * Task page → the queue banner: a ready task waiting for a free slot — its agent's, its
 * computer's or the instance's cap («in coda: ms-nina-01 al massimo (2/2)»). It starts by itself.
 */
import { Link } from "react-router-dom";
import { Hourglass } from "lucide-react";
import type { Task } from "@polpo-ai/react";
import { cn } from "@/lib/utils";
import { taskQueueHint, taskQueueOf, taskQueueText } from "@/lib/task-queue";

export function TaskQueueBanner({ task, className }: { task: Pick<Task, "status" | "queue">; className?: string }) {
  const q = taskQueueOf(task);
  // an external agent's task: TaskExternalBanner says it waits for an outside worker
  if (!q || q.reason === "external") return null;
  return (
    <div role="status" data-testid="task-queue-banner" data-reason={q.reason}
      className={cn("flex flex-col gap-1 rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-xs", className)}>
      <div className="flex items-center gap-1.5 font-medium text-info">
        <Hourglass className="h-3.5 w-3.5 shrink-0" />
        <span className="first-letter:uppercase">{taskQueueText(q)}</span>
      </div>
      <p className="text-muted-foreground">
        {taskQueueHint(q)}
        {q.reason === "computer" && q.computer && (
          <> <Link className="underline" to={`/computers/${encodeURIComponent(q.computer)}?tab=settings`}>Apri {q.computer}</Link></>
        )}
        {q.reason === "agent" && (
          <> <Link className="underline" to={`/agents/${encodeURIComponent(q.agent)}`}>Apri {q.agent}</Link></>
        )}
      </p>
    </div>
  );
}

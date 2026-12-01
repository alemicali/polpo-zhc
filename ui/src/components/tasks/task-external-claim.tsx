/**
 * Task page → an external agent's task (agent.engine "external"): Polpo doesn't run it. Pending, it
 * waits for an outside worker to claim it (or for what holds it: dependencies, a gate…); claimed, it
 * shows the worker, the claim's age and its last heartbeat. The recorded run (tokens, actual cost,
 * pay-as-you-go equivalent) is in the Run card like any run.
 */
import { formatDistanceToNowStrict } from "date-fns";
import { UserRoundCog } from "lucide-react";
import type { Task } from "@polpo-ai/react";
import { cn } from "@/lib/utils";
import { isExternalEngine, openExternalRun } from "@/lib/external-work";

export function TaskExternalBanner({ task, agentEngine, className }: {
  task: Pick<Task, "status" | "runs" | "externalClaim" | "dependsOn">;
  agentEngine: unknown;
  className?: string;
}) {
  const run = openExternalRun(task);
  const claim = task.externalClaim ?? (run ? { worker: run.worker, claimedAt: run.startedAt, heartbeatAt: run.heartbeatAt, note: run.note } : undefined);
  if (!claim && !(isExternalEngine(agentEngine) && task.status === "pending")) return null;
  return (
    <div role="status" data-testid="task-external-banner" className={cn("flex flex-col gap-1 rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-xs", className)}>
      <div className="flex items-center gap-1.5 font-medium text-info">
        <UserRoundCog className="h-3.5 w-3.5 shrink-0" />
        {claim ? (
          <span data-testid="task-external-claimed">
            Claimed by {claim.worker ?? "an external worker"} {formatDistanceToNowStrict(new Date(claim.claimedAt), { addSuffix: true })}
            {claim.heartbeatAt ? ` · last heartbeat ${formatDistanceToNowStrict(new Date(claim.heartbeatAt), { addSuffix: true })}` : ""}
          </span>
        ) : (
          <span data-testid="task-external-waiting">Waiting for an external worker</span>
        )}
      </div>
      <p className="text-muted-foreground">
        {claim
          ? "An outside worker is doing this task: Polpo records its run (tokens, time, actual cost and pay-as-you-go equivalent) when it completes it, then assesses it like any run."
          : "This agent's tasks are done outside Polpo: an outside worker claims it once it is ready (dependencies done, no gate holding it), through /api/v1/external or the polpo_external_* tools."}
      </p>
      {claim?.note && <p className="whitespace-pre-wrap break-words text-foreground">{claim.note}</p>}
    </div>
  );
}

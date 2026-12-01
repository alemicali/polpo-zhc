/**
 * An external agent's work (agent.engine "external"): Polpo never runs its tasks, an outside
 * worker claims and completes them through the API. The card shows the tasks waiting for a worker
 * (claimable), the claimed ones with the worker and the claim's age (and last heartbeat), what the
 * held ones wait for, and what the recorded runs took: runs, tokens, time, the actual cost and the
 * pay-as-you-go equivalent. Live (task:claimed / task:released / transitions).
 */
import { Link } from "react-router-dom";
import { formatDistanceToNow } from "date-fns";
import { Clock, Hourglass, UserRoundCog } from "lucide-react";
import { useExternalTasks, type ExternalTask, type Task } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { costUsd, tokensText } from "@/lib/costs";
import { externalRunTotals, isExternalEngine } from "@/lib/external-work";
import { useAgentDetail } from "./agent-detail-context";

const ago = (iso: string | undefined) => (iso ? formatDistanceToNow(new Date(iso), { addSuffix: true }) : "");

function TaskLine({ task, children }: { task: ExternalTask; children?: React.ReactNode }) {
  return (
    <li className="flex min-w-0 items-center gap-2 py-1">
      <Link to={`/tasks/${task.id}`} className="min-w-0 flex-1 truncate font-medium hover:underline" title={task.title}>{task.title}</Link>
      <span className="shrink-0 text-micro text-muted-foreground">{children}</span>
    </li>
  );
}

export function AgentExternalWorkCard() {
  const { state: { agent } } = useAgentDetail();
  return isExternalEngine((agent as { engine?: unknown }).engine) ? <ExternalWork /> : null;
}

function ExternalWork() {
  const { state: { agent, sortedTasks } } = useAgentDetail();
  const { tasks, isLoading } = useExternalTasks({ agent: agent.name, state: "all" });
  const claimable = tasks.filter((t) => t.state === "claimable");
  const claimed = tasks.filter((t) => t.state === "claimed");
  const waiting = tasks.filter((t) => t.state === "waiting");
  const totals = externalRunTotals(sortedTasks as Task[]);

  return (
    <Card className="gap-0 py-0" data-testid="agent-external-work">
      <CardContent className="space-y-3 px-4 py-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <UserRoundCog className="h-4 w-4 text-muted-foreground" />
          <span className="font-medium">External worker</span>
          <Badge variant="outline" className="text-micro font-normal" data-testid="agent-external-counts">
            {claimable.length} waiting for a worker · {claimed.length} claimed · {waiting.length} held
          </Badge>
        </div>
        <p className="text-muted-foreground">
          Polpo doesn't run this agent's tasks: an outside worker claims a ready one, does it and completes it through the API
          (<span className="font-mono">/api/v1/external</span> or the polpo_external_* tools), and its run is recorded here like any other.
        </p>

        {totals.runs > 0 && (
          <div className="grid gap-2 sm:grid-cols-4" data-testid="agent-external-totals">
            <div><p className="text-micro text-muted-foreground">Runs</p><p className="font-mono text-small">{totals.runs}</p></div>
            <div><p className="text-micro text-muted-foreground">Tokens</p><p className="font-mono text-small">{tokensText(totals.tokens)}</p></div>
            <div><p className="text-micro text-muted-foreground">Actual cost</p><p className="font-mono text-small" data-testid="agent-external-actual">{costUsd(totals.actualUsd)}</p></div>
            <div title="What the same work would cost at API prices (reported by the worker, else the model's list price)">
              <p className="text-micro text-muted-foreground">Pay-as-you-go equivalent</p>
              <p className="font-mono text-small text-muted-foreground" data-testid="agent-external-equivalent">≈ {costUsd(totals.equivalentUsd)}</p>
            </div>
          </div>
        )}

        {isLoading && tasks.length === 0 ? null : (
          <div className="space-y-2">
            {claimed.length > 0 && (
              <div data-testid="agent-external-claimed">
                <p className="text-micro font-medium text-muted-foreground">Claimed</p>
                <ul className="divide-y divide-border/40">
                  {claimed.map((t) => (
                    <TaskLine key={t.id} task={t}>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" />{t.claim?.worker ?? "a worker"} · {ago(t.claim?.claimedAt)}
                        {t.claim?.heartbeatAt ? ` · heartbeat ${ago(t.claim.heartbeatAt)}` : ""}
                      </span>
                    </TaskLine>
                  ))}
                </ul>
              </div>
            )}
            {claimable.length > 0 && (
              <div data-testid="agent-external-claimable">
                <p className="text-micro font-medium text-muted-foreground">Waiting for an external worker</p>
                <ul className="divide-y divide-border/40">
                  {claimable.map((t) => <TaskLine key={t.id} task={t}>ready {ago(t.updatedAt)}</TaskLine>)}
                </ul>
              </div>
            )}
            {waiting.length > 0 && (
              <div data-testid="agent-external-waiting">
                <p className="text-micro font-medium text-muted-foreground">Held</p>
                <ul className="divide-y divide-border/40">
                  {waiting.slice(0, 8).map((t) => (
                    <TaskLine key={t.id} task={t}><span className="inline-flex items-center gap-1"><Hourglass className="h-3 w-3" />waits for {t.waitingFor}</span></TaskLine>
                  ))}
                </ul>
                {waiting.length > 8 && <p className="text-micro text-muted-foreground">and {waiting.length - 8} more</p>}
              </div>
            )}
            {!claimed.length && !claimable.length && !waiting.length && <p className="text-muted-foreground">No open tasks.</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

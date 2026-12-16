/**
 * One endpoint run, live (the admin watch: snapshot + JSON Patch over SSE): status, the reply as it
 * streams, the steps, the JSON output, files, cost, and — for the owner only — why it failed
 * (errorDetail, read once the run has ended).
 */
import { useEffect, useState } from "react";
import { CircleStop, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { usePolpo, useRun } from "@polpo-ai/react";
import type { EndpointRunStatus } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { JsonBlock } from "@/components/json-block";
import { RUN_STATUS_CLASS, RUN_STATUS_LABEL, timingsLine, usd, when } from "@/lib/endpoints";
import { cn } from "@/lib/utils";

export function RunStatusBadge({ status }: { status: EndpointRunStatus }) {
  return <Badge variant="outline" className={cn("font-normal", RUN_STATUS_CLASS[status])} data-status={status}>{RUN_STATUS_LABEL[status]}</Badge>;
}

const STEP_CLASS = { running: "text-info", done: "text-success", error: "text-destructive" } as const;

export function RunView({ endpointId, runId }: { endpointId: string; runId: string }) {
  const { client } = usePolpo();
  const { run, text, output, steps, files, error, ended, isLoading, connection, cancel, resync } = useRun({ endpointId, runId });
  const [fetched, setFetched] = useState<{ runId: string; detail?: string } | undefined>(undefined);
  const [cancelling, setCancelling] = useState(false);
  const failed = run?.status === "failed";
  // the failure's details are the owner's only: not in the live view, read once it ended
  useEffect(() => {
    if (!failed) return;
    let live = true;
    client.getEndpointRun(endpointId, runId).then((r) => { if (live) setFetched({ runId, detail: r.errorDetail }); }, () => undefined);
    return () => { live = false; };
  }, [client, endpointId, runId, failed]);
  const detail = failed && fetched?.runId === runId ? fetched.detail : undefined;

  if (isLoading) return <div className="flex justify-center py-6"><Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /></div>;
  if (!run) return <p className="text-xs text-destructive">{error ?? "No such run"}</p>;
  return (
    <div className="space-y-3 text-xs" data-testid="run-view" data-run={run.id}>
      <div className="flex flex-wrap items-center gap-2">
        <RunStatusBadge status={run.status} />
        {run.test && <Badge variant="outline" className="border-info/30 bg-info/10 font-normal text-info">test</Badge>}
        <Badge variant="outline" className="font-normal">{run.mode}</Badge>
        <span className="text-muted-foreground">user <code>{run.user}</code> · session <code>{run.session}</code>{run.agentVersion ? ` · agent v${run.agentVersion}` : ""}</span>
        <span className="ml-auto flex items-center gap-1">
          {!ended && connection !== "open" && <span className="text-caption text-muted-foreground" data-testid="run-connection">{connection}…</span>}
          {!ended && (
            <Button size="sm" variant="outline" className="h-7" disabled={cancelling} onClick={() => {
              setCancelling(true);
              void cancel().then(() => toast.success("Run cancelled"), (e: Error) => toast.error(e.message)).finally(() => setCancelling(false));
            }}><CircleStop className="h-3.5 w-3.5" /> Cancel</Button>
          )}
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Reload the run" onClick={resync}><RefreshCw className="h-3.5 w-3.5" /></Button>
        </span>
      </div>
      <p className="tabular-nums text-muted-foreground">
        Created {when(run.createdAt)}{run.startedAt ? ` · started ${when(run.startedAt)}` : ""}{run.endedAt ? ` · ended ${when(run.endedAt)}` : ""} · cost {usd(run.costUsd)}{run.taskId ? ` · task ${run.taskId}` : ""}
      </p>
      {timingsLine(run.timings) && (
        <p className="tabular-nums text-muted-foreground" data-testid="run-timings" title="Where the turn's time went: stopping the reply being said, preparing the conversation, the agent getting ready (lock, engine, context), the model's first words">
          Timings: {timingsLine(run.timings)}
        </p>
      )}
      {run.input !== undefined && run.input !== null && (
        <div><p className="mb-1 font-medium">Input{run.inputTruncated ? " (cut)" : ""}</p><JsonBlock data={run.input} /></div>
      )}
      <div>
        <p className="mb-1 font-medium">Reply</p>
        <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-md border bg-muted/20 p-3 text-xs" data-testid="run-text">
          {text || <span className="text-muted-foreground">{ended ? "No reply." : "Waiting for the reply…"}</span>}
          {!ended && text && <Loader2 className="ml-1 inline h-3 w-3 animate-spin text-muted-foreground" />}
        </div>
      </div>
      {steps.length > 0 && (
        <div>
          <p className="mb-1 font-medium">Steps</p>
          <ol className="space-y-0.5" data-testid="run-steps">
            {steps.map((s, i) => (
              <li key={`${s.at}-${i}`} className="flex flex-wrap items-center gap-2">
                <span className="tabular-nums text-muted-foreground">{new Date(s.at).toLocaleTimeString()}</span>
                <Badge variant="outline" className="font-normal">{s.kind}</Badge>
                <span className={cn("min-w-0 flex-1 truncate", s.state ? STEP_CLASS[s.state] : undefined)}>{s.label}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {output !== undefined && <div><p className="mb-1 font-medium">Output</p><JsonBlock data={output} /></div>}
      {run.outputErrors?.length ? (
        <div><p className="mb-1 font-medium text-destructive">The answer did not match the output schema</p>
          <ul className="list-disc pl-4 text-destructive">{run.outputErrors.map((e) => <li key={e}>{e}</li>)}</ul></div>
      ) : null}
      {files.length > 0 && (
        <div>
          <p className="mb-1 font-medium">Files</p>
          <ul className="space-y-0.5">{files.map((f) => <li key={f.id}><code>{f.name}</code>{f.size !== undefined ? <span className="text-muted-foreground"> · {f.size} bytes</span> : null}</li>)}</ul>
        </div>
      )}
      {(run.error || detail) && (
        <div className="space-y-1 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-destructive" data-testid="run-error">
          {run.error && <p>{run.error}</p>}
          {detail && <pre className="whitespace-pre-wrap font-mono text-caption" data-testid="run-error-detail">{detail}</pre>}
        </div>
      )}
      {error && error !== run.error && <p className="text-caption text-warning">{error}</p>}
    </div>
  );
}

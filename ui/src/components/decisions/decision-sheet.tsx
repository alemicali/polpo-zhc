/**
 * A decision's sheet (opened from a row of the log, deep link ?decision=<id>): what was asked
 * (each question with its kind, its options / levels / items and its threshold) and what was
 * decided (the answers with probability bars and confidence), what a mission's node did with it
 * (the branch taken, the one the model suggested, who chose and why a person was asked), who
 * asked (the agent, the task, the mission), the input it decided on (text as markdown, JSON
 * highlighted), the model, cost, latency and tokens; the raw record only under "Technical details".
 */
import { memo, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, Loader2 } from "lucide-react";
import { usePolpo } from "@polpo-ai/react";
import type { DecisionAnswer, DecisionLogEntry, DecisionQuestion } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { MessageResponse } from "@/components/ai-elements/message";
import { JsonBlock } from "@/components/json-block";
import { DecisionAnswerView } from "@/components/decisions/decision-answers";
import { OutcomeBadges, SourceCell } from "@/components/decisions/decision-log-table";
import { whenText } from "@/lib/decisions";
import { relativeTime } from "@/components/data/data-utils";
import { KIND_LABEL, decidedByText, decisionSentence } from "@/lib/decisions";

const Markdown = memo(function Markdown({ children }: { children: string }) {
  return <MessageResponse mode="static" className="text-sm">{children}</MessageResponse>;
});

function Section({ title, children, testId }: { title: string; children: React.ReactNode; testId?: string }) {
  return (
    <section className="space-y-2" data-testid={testId}>
      <h3 className="text-xs font-medium uppercase tracking-label text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-caption text-muted-foreground">{label}</dt>
      <dd className="truncate text-sm">{children}</dd>
    </div>
  );
}

const levelLabel = (l: string | { label: string; description?: string }) => (typeof l === "string" ? { label: l } : l);
const itemLabel = (it: string | { id?: string; label: string; description?: string }) => (typeof it === "string" ? { label: it } : it);

/** One question: its instructions, kind, threshold and options / levels / items; then its answer. */
function QuestionBlock({ q, answer }: { q: DecisionQuestion; answer?: DecisionAnswer }) {
  const options = q.type === "choice" ? (q.choices ?? []).map((c) => ({ label: c.value, description: c.description }))
    : q.type === "rank" ? (q.items ?? []).map(itemLabel) : (q.levels ?? []).map(levelLabel);
  const optionsTitle = q.type === "choice" ? "Options" : q.type === "rank" ? "Items" : q.levels?.length ? "Levels (lowest first)" : "";
  return (
    <div className="space-y-3 rounded-card border bg-card p-3" data-question={q.name}>
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary" className="text-micro font-normal">{KIND_LABEL[q.type]}</Badge>
          <span className="font-mono text-caption text-muted-foreground">{q.name}</span>
          {q.threshold !== undefined && <span className="text-caption text-muted-foreground">· threshold {Math.round(q.threshold * 100)}%</span>}
        </div>
        <p className="text-sm font-medium">{q.instructions}</p>
      </div>
      {options.length > 0 && optionsTitle && (
        <div className="space-y-1">
          <p className="text-caption text-muted-foreground">{optionsTitle}</p>
          <ul className="space-y-0.5 text-caption">
            {options.map((o, i) => (
              <li key={`${o.label}-${i}`} className="flex gap-1.5"><span className="font-medium">{o.label}</span>{o.description && <span className="text-muted-foreground">— {o.description}</span>}</li>
            ))}
          </ul>
        </div>
      )}
      {answer && <div className="border-t pt-3"><DecisionAnswerView answer={answer} /></div>}
    </div>
  );
}

/** The input the decision was taken on: JSON highlighted, text as markdown; or only its hash. */
function StateView({ entry }: { entry: DecisionLogEntry }) {
  if (entry.state === undefined) {
    return <p className="text-caption text-muted-foreground">The input is not kept (only its hash {entry.stateHash.slice(0, 12)}…, {entry.stateChars.toLocaleString()} characters).</p>;
  }
  const t = entry.state.trim();
  let json: unknown;
  if (t.startsWith("{") || t.startsWith("[")) {
    try { json = JSON.parse(t); } catch { /* text */ }
  }
  return (
    <div className="space-y-1" data-testid="decision-state">
      {json !== undefined
        ? <JsonBlock data={json} className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-control border bg-muted/30 p-3 font-mono text-caption" />
        : <div className="max-h-72 overflow-auto rounded-control border bg-muted/30 p-3"><Markdown>{entry.state}</Markdown></div>}
      {entry.stateTruncated && <p className="text-caption text-muted-foreground">Cut at {entry.state.length.toLocaleString()} of {entry.stateChars.toLocaleString()} characters.</p>}
    </div>
  );
}

function DecisionBody({ entry, avatars }: { entry: DecisionLogEntry; avatars?: Record<string, string | undefined> }) {
  const node = entry.node;
  const tokens = (entry.usage.inputTokens ?? 0) + (entry.usage.outputTokens ?? 0);
  return (
    <div className="space-y-6" data-testid="decision-detail">
      <OutcomeBadges d={entry} />

      {entry.status === "error" && (
        <p className="rounded-control border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">{entry.error ?? "The decision failed."}</p>
      )}

      <Section title={entry.questions.length > 1 ? `Questions and answers (${entry.questions.length})` : "Question and answer"} testId="decision-questions">
        <div className="space-y-3">
          {entry.questions.map((q) => <QuestionBlock key={q.name} q={q} answer={entry.answers.find((a) => a.name === q.name)} />)}
        </div>
      </Section>

      {node && (
        <Section title="In the mission" testId="decision-node">
          <div className="space-y-2 rounded-card border bg-card p-3 text-sm">
            <p>
              Decision node <span className="font-medium">{node.node}</span>
              {node.missionId ? <> of <Link className="underline" to={`/missions/${encodeURIComponent(node.missionId)}`}>the mission</Link></> : null}
              <span className="text-muted-foreground"> ({node.group})</span>
            </p>
            {node.status === "awaiting"
              ? <p className="text-info">Waiting for a person to choose a branch{node.suggested !== undefined ? ` (suggested: ${node.suggested ?? "none"})` : ""}.</p>
              : (
                <p>
                  Branch taken: <span className="font-medium">{node.branch ?? "none"}</span>, chosen by {decidedByText(node.decidedBy)}
                  {node.suggested !== undefined && node.suggested !== node.branch ? <span className="text-muted-foreground"> (the model suggested {node.suggested ?? "none"})</span> : null}.
                </p>
              )}
            {node.reason && <div className="text-muted-foreground"><Markdown>{node.reason}</Markdown></div>}
          </div>
        </Section>
      )}

      <Section title="Asked by">
        <div className="text-sm"><SourceCell d={{ ...entry, questions: entry.questions.map((q) => ({ name: q.name, type: q.type })) }} avatars={avatars} /></div>
        {(entry.caller.by || entry.caller.runId) && (
          <p className="text-caption text-muted-foreground">{entry.caller.by ? `By ${entry.caller.by}` : ""}{entry.caller.by && entry.caller.runId ? " · " : ""}{entry.caller.runId ? `run ${entry.caller.runId}` : ""}</p>
        )}
      </Section>

      <Section title="Input">
        <StateView entry={entry} />
      </Section>

      <Section title="Model and cost">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3" data-testid="decision-facts">
          <Fact label="Model"><span className="font-mono text-caption" title={entry.model}>{entry.model}</span></Fact>
          <Fact label="Calibrated">{entry.calibrated ? "Yes" : "No (Polpo's own model answered)"}</Fact>
          <Fact label="Cost"><span className="tabular-nums">${entry.costUsd.toFixed(5)}</span></Fact>
          <Fact label="Latency"><span className="tabular-nums">{entry.latencyMs.toLocaleString()} ms</span></Fact>
          <Fact label="Tokens"><span className="tabular-nums">{tokens ? `${(entry.usage.inputTokens ?? 0).toLocaleString()} in · ${(entry.usage.outputTokens ?? 0).toLocaleString()} out` : "—"}</span></Fact>
          <Fact label="When"><time dateTime={entry.at} title={whenText(entry.at)}>{relativeTime(entry.at)}</time></Fact>
        </dl>
      </Section>

      <Collapsible>
        <CollapsibleTrigger className="group flex items-center gap-1 text-caption text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" data-testid="technical-toggle">
          <ChevronRight className="h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-90" /> Technical details
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-2" data-testid="technical-details">
          <JsonBlock data={entry} className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-control border bg-muted/30 p-3 font-mono text-micro" />
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

export function DecisionSheet({ id, onClose, avatars }: { id: string | undefined; onClose: () => void; avatars?: Record<string, string | undefined> }) {
  const { client } = usePolpo();
  const [loaded, setLoaded] = useState<{ id: string; entry?: DecisionLogEntry; error?: string } | null>(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    client.getDecision(id).then(
      (entry) => { if (live) setLoaded({ id, entry }); },
      (e: Error) => { if (live) setLoaded({ id, error: e.message }); },
    );
    return () => { live = false; };
  }, [client, id]);
  const current = loaded && loaded.id === id ? loaded : null;
  const entry = current?.entry;
  const s = entry ? decisionSentence(entry) : undefined;
  return (
    <Sheet open={!!id} onOpenChange={(o) => { if (!o) onClose(); }}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-xl" data-testid="decision-sheet">
        <SheetHeader className="shrink-0 border-b pr-12">
          <SheetTitle className="text-base leading-snug">
            {s ? <>{s.question}{s.answer !== undefined && <> <span className="text-muted-foreground">→</span> {s.answer}</>}</> : "Decision"}
          </SheetTitle>
          <SheetDescription className="truncate font-mono text-caption">{id}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {current?.error
            ? <p className="text-sm text-destructive" role="alert">{current.error}</p>
            : entry ? <DecisionBody entry={entry} avatars={avatars} />
              : <p className="flex items-center gap-2 text-caption text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…</p>}
        </div>
      </SheetContent>
    </Sheet>
  );
}

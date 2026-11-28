/**
 * The decision log as a table (the same shape as the other lists: Table on a card, a row opens the
 * decision's sheet with a click or Enter). Per row: what was asked and decided as a sentence, the
 * kind, the outcome (certain / uncertain / failed, a mission node waiting for or resolved by a
 * person, the branch taken), the confidence against the threshold, who asked (an agent with its
 * avatar, a mission, Polpo's chat…) with links to the task or the mission, the model and when.
 * On a phone a row keeps the sentence, the outcome and the time. Tokens only.
 */
import type { KeyboardEvent, MouseEvent } from "react";
import { Link } from "react-router-dom";
import { Bot, Braces, MessageSquare, Plug, Target, TestTube2, Users } from "lucide-react";
import type { DecisionAnswer, DecisionCallerKind, DecisionLogSummary } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { relativeTime } from "@/components/data/data-utils";
import { KIND_LABEL, SOURCE_LABEL, decidedByText, decisionSentence, outcomesOf, primaryAnswer } from "@/lib/decisions";
import { cn } from "@/lib/utils";

const stop = (e: MouseEvent | KeyboardEvent) => e.stopPropagation();
const pct = (v: number) => `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%`;
export const whenText = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const SOURCE_ICON: Record<DecisionCallerKind, typeof Bot> = {
  agent: Bot, mission: Target, chat: MessageSquare, api: Braces, mcp: Plug, suite: TestTube2, playground: Users,
};

/** The confidence as a small bar, the threshold as a mark on it; uncertain answers in the warning colour. */
export function ConfidenceMeter({ answer, className }: { answer: DecisionAnswer | undefined; className?: string }) {
  if (!answer || answer.confidence === undefined) return <span className="text-caption text-muted-foreground">—</span>;
  const c = answer.confidence;
  const label = `Confidence ${pct(c)}${answer.threshold !== undefined ? `, threshold ${pct(answer.threshold)}` : ""}`;
  return (
    <span className={cn("inline-flex items-center gap-2", className)} title={label} data-testid="confidence">
      <span className="relative h-1.5 w-16 shrink-0 rounded-pill bg-muted" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={1} aria-valuenow={Math.round(c * 1000) / 1000}>
        <span className={cn("absolute inset-y-0 left-0 rounded-pill", answer.uncertain ? "bg-warning" : "bg-primary")} style={{ width: pct(c) }} />
        {answer.threshold !== undefined && (
          <span className="absolute -top-0.5 h-2.5 w-px bg-foreground/70" style={{ left: pct(answer.threshold) }} data-testid="threshold-mark" aria-hidden />
        )}
      </span>
      <span className="text-caption tabular-nums text-muted-foreground">{pct(c)}</span>
    </span>
  );
}

/** The outcome badges: certain / uncertain / failed, a node waiting for or resolved by a person, uncalibrated. */
export function OutcomeBadges({ d }: { d: Pick<DecisionLogSummary, "status" | "uncertain" | "node" | "calibrated"> }) {
  const outcomes = outcomesOf(d);
  return (
    <span className="flex flex-wrap items-center gap-1" data-testid="outcome">
      {outcomes.includes("error") && <Badge variant="outline" className="text-micro font-normal text-destructive">Failed</Badge>}
      {outcomes.includes("certain") && <Badge variant="outline" className="text-micro font-normal text-success">Certain</Badge>}
      {outcomes.includes("uncertain") && <Badge variant="outline" className="text-micro font-normal text-warning">Uncertain</Badge>}
      {outcomes.includes("awaiting") && <Badge variant="outline" className="text-micro font-normal text-info">Waiting for a person</Badge>}
      {outcomes.includes("resolved") && (
        <Badge variant="outline" className="text-micro font-normal text-primary" title={`Branch chosen by ${decidedByText(d.node?.decidedBy)}`}>Resolved by {decidedByText(d.node?.decidedBy)}</Badge>
      )}
      {d.node?.status === "decided" && d.node.decidedBy === "onUncertain" && <Badge variant="outline" className="text-micro font-normal text-muted-foreground">Fallback branch</Badge>}
      {!d.calibrated && d.status === "ok" && <Badge variant="outline" className="text-micro font-normal text-info">Uncalibrated</Badge>}
    </span>
  );
}

/** Who asked: an agent (avatar, name, its task), a mission's node (the mission), or the surface. */
export function SourceCell({ d, avatars }: { d: DecisionLogSummary; avatars?: Record<string, string | undefined> }) {
  const c = d.caller;
  if (c.kind === "agent" && c.id) {
    return (
      <span className="flex min-w-0 items-center gap-2">
        <AgentAvatar avatar={avatars?.[c.id]} name={c.id} size="xs" fallbackVariant="circle" shape="circle" />
        <span className="min-w-0">
          <Link to={`/agents/${encodeURIComponent(c.id)}`} onClick={stop} className="block truncate hover:underline">{c.id}</Link>
          {c.taskId && <Link to={`/tasks/${encodeURIComponent(c.taskId)}`} onClick={stop} className="block truncate text-caption text-muted-foreground hover:underline">Task {c.taskId.slice(0, 8)}</Link>}
        </span>
      </span>
    );
  }
  const Icon = SOURCE_ICON[c.kind] ?? Braces;
  const missionId = c.kind === "mission" ? c.id ?? d.node?.missionId : d.node?.missionId;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-avatar bg-muted text-muted-foreground"><Icon className="h-3 w-3" /></span>
      <span className="min-w-0">
        <span className="block truncate">{SOURCE_LABEL[c.kind] ?? c.kind}</span>
        {missionId
          ? <Link to={`/missions/${encodeURIComponent(missionId)}`} onClick={stop} className="block truncate text-caption text-muted-foreground hover:underline">{d.node?.node ? `Node ${d.node.node}` : c.label ?? "Open the mission"}</Link>
          : (c.label || c.by) && <span className="block truncate text-caption text-muted-foreground">{c.label ?? c.by}</span>}
      </span>
    </span>
  );
}

export function DecisionLogTable({ decisions, avatars, onOpen, selectedId }: {
  decisions: DecisionLogSummary[];
  avatars?: Record<string, string | undefined>;
  onOpen: (id: string) => void;
  selectedId?: string;
}) {
  return (
    <div className="overflow-hidden rounded-card border bg-card">
      <Table data-testid="decision-table" aria-label="Decisions">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="pl-3 sm:pl-4">Decision</TableHead>
            <TableHead>Outcome</TableHead>
            <TableHead className="hidden md:table-cell">Confidence</TableHead>
            <TableHead className="hidden lg:table-cell">Source</TableHead>
            <TableHead className="hidden xl:table-cell">Model</TableHead>
            <TableHead className="pr-3 text-right sm:pr-4">When</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {decisions.map((d) => {
            const s = decisionSentence(d);
            const kinds = [...new Set(d.questions.map((q) => q.type))];
            return (
              <TableRow
                key={d.id}
                data-decision={d.id}
                tabIndex={0}
                aria-label={`${s.question}${s.answer ? ` → ${s.answer}` : ""}: details`}
                aria-selected={selectedId === d.id || undefined}
                className={cn("cursor-pointer", d.status === "error" && "bg-destructive/[0.03]", selectedId === d.id && "bg-muted/60")}
                onClick={() => onOpen(d.id)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(d.id); } }}
              >
                <TableCell className="max-w-0 py-2.5 pl-3 sm:pl-4">
                  <p className="truncate text-sm" data-testid="decision-sentence">
                    <span className="text-muted-foreground">{s.question}</span>
                    {s.answer !== undefined
                      ? <> <span aria-hidden className="text-muted-foreground">→</span> <span className="font-medium text-foreground">{s.answer}</span></>
                      : d.status === "error" && <> <span aria-hidden className="text-muted-foreground">→</span> <span className="text-destructive">{d.error ?? "failed"}</span></>}
                  </p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-1 text-caption text-muted-foreground">
                    {kinds.map((k) => <Badge key={k} variant="secondary" className="h-4 px-1.5 py-0 text-micro font-normal" data-kind={k}>{KIND_LABEL[k]}</Badge>)}
                    {s.more > 0 && <span>+{s.more} more question{s.more === 1 ? "" : "s"}</span>}
                    {d.node?.status === "decided" && d.node.branch !== undefined && <span data-testid="branch">· branch <span className="font-medium text-foreground">{d.node.branch ?? "none"}</span></span>}
                  </p>
                </TableCell>
                <TableCell className="py-2.5"><OutcomeBadges d={d} /></TableCell>
                <TableCell className="hidden py-2.5 md:table-cell"><ConfidenceMeter answer={d.status === "ok" ? primaryAnswer(d) : undefined} /></TableCell>
                <TableCell className="hidden max-w-0 py-2.5 lg:table-cell"><SourceCell d={d} avatars={avatars} /></TableCell>
                <TableCell className="hidden max-w-0 py-2.5 xl:table-cell"><span className="block truncate font-mono text-caption text-muted-foreground" title={d.model}>{d.model}</span></TableCell>
                <TableCell className="whitespace-nowrap py-2.5 pr-3 text-right text-caption text-muted-foreground sm:pr-4">
                  <time dateTime={d.at} title={whenText(d.at)}>{relativeTime(d.at)}</time>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}


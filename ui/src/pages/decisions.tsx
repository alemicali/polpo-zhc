/**
 * Decisions: typed judgments with probabilities from the decision model (decide()).
 *
 * - Waiting for you: missions' decision nodes whose answer was uncertain (or failed): pick a branch.
 * - The log, a table like the other lists: per row what was asked and decided, the kind, the
 *   outcome, the confidence against the threshold, who asked (agent, mission, chat…), the model and
 *   when; filters (kind, outcome, source, agent, model, time, text; "All" by default, counts per
 *   value) and the page in the URL; server-side pagination with a page size. A row opens the
 *   decision's sheet (decision-sheet.tsx).
 * - Try a decision (a sheet): a state (text or JSON) and questions (yes/no, choice, score, rank) →
 *   the answers with probability bars, the model, the cost, whether it is calibrated.
 * Deep link: ?decision=<id> opens that decision; ?type=&outcome=&source=&agent=&model=&range=&q=&page=&size=.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { AlertTriangle, Bot, Calendar, CircleDot, Cpu, FlaskConical, Loader2, Plus, Scale, Search, Settings2, Shapes, Trash2, Waypoints, XCircle } from "lucide-react";
import { toast } from "sonner";
import { useAgents, useDecide, useDecisions } from "@polpo-ai/react";
import type { DecisionCallerKind, DecisionNodeState, DecisionOutcome, DecisionQuestionType } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { PageHeader } from "@/components/shared/page-header";
import { MultiSelectFilter, type FilterOption } from "@/components/shared/multi-select-filter";
import { DataGridFooter, DataGridSkeleton } from "@/components/data/data-grid";
import { DecisionAnswers } from "@/components/decisions/decision-answers";
import { DecisionLogTable } from "@/components/decisions/decision-log-table";
import { DecisionSheet } from "@/components/decisions/decision-sheet";
import {
  KINDS, KIND_LABEL, OUTCOMES, OUTCOME_LABEL, PAGE_SIZES, SOURCES, SOURCE_LABEL, TIME_RANGES,
  activeFilterCount, decisionQuery, draftToQuestion, newQuestionDraft, parseDecisionState, readDecisionFilters, writeDecisionFilters,
  type DecisionFilters, type DecisionTimeRange, type QuestionDraft,
} from "@/lib/decisions";
import { PageScroll } from "@/components/layout/page-scroll";

const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";

const TYPES: Array<{ id: DecisionQuestionType; label: string; list?: string }> = [
  { id: "predicate", label: KIND_LABEL.predicate },
  { id: "choice", label: KIND_LABEL.choice, list: "Options, one per line (value: description)" },
  { id: "score", label: KIND_LABEL.score, list: "Levels, lowest first, one per line" },
  { id: "rank", label: KIND_LABEL.rank, list: "Items to rank, one per line" },
];

function Meta({ model, costUsd, latencyMs, calibrated }: { model: string; costUsd: number; latencyMs?: number; calibrated: boolean }) {
  return (
    <p className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
      <span className="font-mono">{model}</span>
      <span className="tabular-nums">${costUsd.toFixed(5)}</span>
      {latencyMs !== undefined && <span className="tabular-nums">{latencyMs} ms</span>}
      {!calibrated && <Badge variant="outline" className="text-micro font-normal text-info">Uncalibrated</Badge>}
    </p>
  );
}

function Playground({ configured, onDone }: { configured: boolean; onDone: () => void }) {
  const { decide, result, isDeciding, error } = useDecide();
  const [state, setState] = useState("");
  const [drafts, setDrafts] = useState<QuestionDraft[]>([newQuestionDraft(1)]);
  const set = (i: number, patch: Partial<QuestionDraft>) => setDrafts((ds) => ds.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const ready = state.trim() && drafts.every((d) => d.name.trim() && d.instructions.trim());
  return (
    <section className="space-y-3" data-testid="decisions-playground">
      <label className="block space-y-1">
        <span className="text-xs font-medium">State</span>
        <Textarea rows={4} value={state} onChange={(e) => setState(e.target.value)} placeholder='Text, or JSON such as {"ticket": "I was charged twice"}' aria-label="State" />
      </label>
      <div className="space-y-3">
        {drafts.map((d, i) => {
          const type = TYPES.find((t) => t.id === d.type)!;
          return (
            <div key={i} className="space-y-2 border-t pt-3" data-testid="question-draft">
              <div className="flex flex-wrap items-center gap-2">
                <Input className="h-8 w-32" value={d.name} onChange={(e) => set(i, { name: e.target.value })} aria-label="Question name" />
                <select className={selectClass} value={d.type} onChange={(e) => set(i, { type: e.target.value as DecisionQuestionType })} aria-label="Question type">
                  {TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
                <Input className="h-8 w-28" value={d.threshold} onChange={(e) => set(i, { threshold: e.target.value })} placeholder="Threshold" aria-label="Threshold" inputMode="decimal" />
                {drafts.length > 1 && (
                  <Button size="icon" variant="ghost" className="ml-auto h-8 w-8" aria-label="Remove the question" onClick={() => setDrafts((ds) => ds.filter((_, j) => j !== i))}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
              <Input className="h-8" value={d.instructions} onChange={(e) => set(i, { instructions: e.target.value })} placeholder="What to decide, e.g. Is the customer asking for a refund?" aria-label="Instructions" />
              {type.list && <Textarea rows={3} value={d.list} onChange={(e) => set(i, { list: e.target.value })} placeholder={type.list} aria-label={type.list} />}
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => setDrafts((ds) => [...ds, newQuestionDraft(ds.length + 1)])}><Plus className="h-3.5 w-3.5" /> Add question</Button>
        <Button size="sm" disabled={!ready || isDeciding} onClick={() => {
          void decide({ state: parseDecisionState(state), questions: drafts.map(draftToQuestion) }).then(onDone, (e: Error) => toast.error(e.message));
        }}>{isDeciding && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Decide</Button>
        {!configured && <span className="text-caption text-muted-foreground">No decision model is configured yet: <Link className="underline" to="/config?section=decisions">set one in Settings</Link>.</span>}
      </div>
      {error && <p className="flex items-start gap-1.5 text-sm text-destructive" role="alert"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{error.message}</p>}
      {result && (
        <div className="space-y-3 border-t pt-3" data-testid="decide-result">
          <Meta model={result.model} costUsd={result.costUsd} latencyMs={result.latencyMs} calibrated={result.calibrated} />
          <DecisionAnswers answers={result.answers} />
        </div>
      )}
    </section>
  );
}

function PlaygroundSheet({ open, onOpenChange, configured, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; configured: boolean; onDone: () => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
        <SheetHeader className="shrink-0 border-b pr-12">
          <SheetTitle>Try a decision</SheetTitle>
          <SheetDescription>Ask typed questions about a state and see the probabilities. Each run is a real model call (it costs money) and goes to the log.</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <Playground configured={configured} onDone={onDone} />
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** Missions' decision nodes waiting for a person: take the suggestion, or no branch. */
function WaitingNodes({ nodes, resolveNode }: { nodes: DecisionNodeState[]; resolveNode: (group: string, node: string, branch: string | null) => Promise<DecisionNodeState> }) {
  if (!nodes.length) return null;
  return (
    <section className="space-y-2" data-testid="decision-nodes" aria-label="Waiting for you">
      <h2 className="text-h3 font-heading">Waiting for you <span className="text-caption text-muted-foreground">({nodes.length})</span></h2>
      <div className="overflow-hidden rounded-card border border-info/30 bg-card">
        {nodes.map((n) => (
          <div key={`${n.group}:${n.node}`} className="flex flex-col gap-2 border-b p-3 last:border-b-0 sm:flex-row sm:items-center sm:gap-4 sm:px-4">
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="text-sm"><span className="font-medium">{n.node}</span> <span className="text-muted-foreground">in {n.group}</span></p>
              {n.reason && <p className="text-caption text-muted-foreground">{n.reason}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              {n.suggested !== undefined && (
                <Button size="sm" onClick={() => void resolveNode(n.group, n.node, n.suggested ?? null).then(() => toast.success("The mission goes on"), (e: Error) => toast.error(e.message))}>
                  Take {n.suggested ? `“${n.suggested}”` : "no branch"} (suggested)
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={() => void resolveNode(n.group, n.node, null).then(() => toast.success("No branch runs"), (e: Error) => toast.error(e.message))}>No branch</Button>
              {n.decisionId && <Button size="sm" variant="ghost" asChild><Link to={`?decision=${encodeURIComponent(n.decisionId)}`}>The decision</Link></Button>}
              {n.missionId && <Button size="sm" variant="ghost" asChild><Link to={`/missions/${n.missionId}`}>Open the mission</Link></Button>}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

const counted = (values: string[], counts: Record<string, number> | undefined, label: (v: string) => string, selected: string[]): FilterOption[] => {
  const all = [...new Set([...values, ...selected])];
  return all.map((v) => ({ value: v, label: label(v), ...(counts ? { count: counts[v] ?? 0 } : {}) }));
};

export function DecisionsPage() {
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => readDecisionFilters(params), [params]);
  const [search, setSearch] = useState(filters.q);
  const [tryOpen, setTryOpen] = useState(false);
  const query = useMemo(() => decisionQuery(filters), [filters]);
  const { page, status, nodes, isLoading, isFetching, error, refetch, resolveNode } = useDecisions(query);
  const { agents } = useAgents();
  const avatars = useMemo(() => Object.fromEntries(agents.map((a) => [a.name, a.identity?.avatar])), [agents]);
  const openId = params.get("decision") ?? undefined;
  const waiting = useMemo(() => nodes.filter((n) => n.status === "awaiting"), [nodes]);
  const facets = page?.facets;

  const update = useCallback((patch: Partial<DecisionFilters>, opts: { keepPage?: boolean } = {}) => {
    setParams((prev) => writeDecisionFilters(prev, { ...readDecisionFilters(prev), ...(opts.keepPage ? {} : { page: 1 }), ...patch }), { replace: true });
  }, [setParams]);
  const open = (id: string | undefined) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (id) next.set("decision", id); else next.delete("decision");
      return next;
    }, { replace: true });
  };

  // the search box writes to the URL after a pause (and follows the URL when it changes elsewhere)
  const [urlQ, setUrlQ] = useState(filters.q);
  if (urlQ !== filters.q) {
    setUrlQ(filters.q);
    setSearch(filters.q);
  }
  useEffect(() => {
    if (search === filters.q) return;
    const t = setTimeout(() => update({ q: search }), 300);
    return () => clearTimeout(t);
  }, [search, filters.q, update]);

  const toggle = <K extends "type" | "outcome" | "source" | "agent" | "model">(key: K, value: string) => {
    const cur = filters[key] as string[];
    update({ [key]: cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value] } as Partial<DecisionFilters>);
  };
  const active = activeFilterCount(filters);
  const chips: Array<{ key: string; label: string; remove: () => void }> = [
    ...filters.type.map((v) => ({ key: `type-${v}`, label: KIND_LABEL[v], remove: () => toggle("type", v) })),
    ...filters.outcome.map((v) => ({ key: `outcome-${v}`, label: OUTCOME_LABEL[v], remove: () => toggle("outcome", v) })),
    ...filters.source.map((v) => ({ key: `source-${v}`, label: SOURCE_LABEL[v], remove: () => toggle("source", v) })),
    ...filters.agent.map((v) => ({ key: `agent-${v}`, label: v, remove: () => toggle("agent", v) })),
    ...filters.model.map((v) => ({ key: `model-${v}`, label: v, remove: () => toggle("model", v) })),
    ...(filters.range ? [{ key: "range", label: TIME_RANGES.find((r) => r.value === filters.range)!.label, remove: () => update({ range: null }) }] : []),
  ];
  const clearAll = () => { setSearch(""); update({ q: "", type: [], outcome: [], source: [], agent: [], model: [], range: null }); };

  const decisions = page?.decisions ?? [];
  const total = page?.total ?? 0;
  const offset = (filters.page - 1) * filters.size;
  // a page past the end (rows removed, or a stale link): back to the last page
  useEffect(() => {
    if (page && !isFetching && decisions.length === 0 && total > 0 && offset >= total) update({ page: Math.max(1, Math.ceil(total / filters.size)) }, { keepPage: true });
  }, [page, isFetching, decisions.length, total, offset, filters.size, update]);

  return (
    <PageScroll className="gap-4 p-4 sm:p-6">
      <PageHeader title="Decisions" icon={Scale}
        description="Typed judgments with probabilities from a decision model: yes/no, choice, score and rank. Agents, missions, playbooks and suites use them for cheap, calibrated classification and routing."
        actions={<>
          <Button size="sm" onClick={() => setTryOpen(true)} data-testid="try-decision"><FlaskConical className="h-3.5 w-3.5" /> Try a decision</Button>
          <Button size="sm" variant="outline" asChild><Link to="/config?section=decisions"><Settings2 className="h-3.5 w-3.5" /> Settings</Link></Button>
        </>} />

      <p className="text-caption text-muted-foreground" data-testid="decision-status">
        {status?.configured
          ? <>Decision model <span className="font-mono text-foreground">{status.model}</span>{status.key && (status.key.ok ? ` · key from ${status.key.detail}` : <span className="text-warning"> · {status.key.detail}</span>)}</>
          : status ? (status.unconfigured === "orchestrator" ? "No decision model: Polpo's own model answers (uncalibrated)." : <>No decision model is configured: decide() refuses until one is set. <Link className="underline" to="/config?section=decisions">Set one in Settings</Link>.</>) : null}
      </p>
      {error && <p className="text-sm text-destructive" role="alert">{error.message}</p>}

      <WaitingNodes nodes={waiting} resolveNode={resolveNode} />

      <section className="flex min-h-0 flex-col gap-2" data-testid="decision-log" aria-label="Decision log">
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center" data-testid="decision-filters">
          <div className="relative min-w-0 flex-1 lg:max-w-xs">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/50" />
            <Input className="h-8 pl-8 text-sm" placeholder="Search questions, answers, agents…" aria-label="Search decisions" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            <MultiSelectFilter icon={<Shapes className="h-3.5 w-3.5" />} label="Kind" allLabel="All"
              options={counted(KINDS, facets?.type, (v) => KIND_LABEL[v as DecisionQuestionType], filters.type)}
              selected={new Set(filters.type)} onToggle={(v) => toggle("type", v)} onClear={() => update({ type: [] })} />
            <MultiSelectFilter icon={<CircleDot className="h-3.5 w-3.5" />} label="Outcome" allLabel="All" popoverClassName="w-64"
              options={counted(OUTCOMES, facets?.outcome, (v) => OUTCOME_LABEL[v as DecisionOutcome], filters.outcome)}
              selected={new Set(filters.outcome)} onToggle={(v) => toggle("outcome", v)} onClear={() => update({ outcome: [] })} />
            <MultiSelectFilter icon={<Waypoints className="h-3.5 w-3.5" />} label="Source" allLabel="All"
              options={counted(SOURCES.filter((s) => !facets || facets.caller[s] || filters.source.includes(s)), facets?.caller, (v) => SOURCE_LABEL[v as DecisionCallerKind], filters.source)}
              selected={new Set(filters.source)} onToggle={(v) => toggle("source", v)} onClear={() => update({ source: [] })} />
            <MultiSelectFilter icon={<Bot className="h-3.5 w-3.5" />} label="Agent" allLabel="All"
              options={counted(Object.keys(facets?.agent ?? {}).sort(), facets?.agent, (v) => v, filters.agent)}
              selected={new Set(filters.agent)} onToggle={(v) => toggle("agent", v)} onClear={() => update({ agent: [] })} />
            <MultiSelectFilter icon={<Cpu className="h-3.5 w-3.5" />} label="Model" allLabel="All" popoverClassName="w-72"
              options={counted(Object.keys(facets?.model ?? {}).sort(), facets?.model, (v) => v, filters.model)}
              selected={new Set(filters.model)} onToggle={(v) => toggle("model", v)} onClear={() => update({ model: [] })} />
            <Select value={filters.range ?? "all"} onValueChange={(v) => update({ range: v === "all" ? null : (v as DecisionTimeRange) })}>
              <SelectTrigger size="sm" className="h-8 w-auto gap-1.5 text-sm" aria-label="Time range"><Calendar className="h-3.5 w-3.5" /><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All time</SelectItem>
                {TIME_RANGES.map((r) => <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>)}
              </SelectContent>
            </Select>
            {isFetching && !isLoading && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-label="Loading" />}
          </div>
        </div>
        {chips.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" data-testid="filter-chips">
            {chips.map((c) => (
              <Badge key={c.key} variant="secondary" className="h-5 gap-0.5 bg-primary/10 py-0 text-micro text-primary">
                {c.label}
                <button type="button" aria-label={`Remove the filter ${c.label}`} className="rounded-xs hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={c.remove}><XCircle className="h-2.5 w-2.5" /></button>
              </Badge>
            ))}
          </div>
        )}

        {isLoading && !page ? (
          <DataGridSkeleton columns={5} rows={6} />
        ) : !decisions.length ? (
          <div className="flex flex-col items-center gap-2 rounded-card border border-dashed py-12 text-center" data-testid="decisions-empty">
            <Scale className="h-6 w-6 text-muted-foreground/60" />
            {active > 0 ? (
              <>
                <p className="text-sm font-medium">No decisions match these filters</p>
                <Button size="sm" variant="outline" onClick={clearAll}>Clear the filters</Button>
              </>
            ) : (
              <>
                <p className="text-sm font-medium">No decisions yet</p>
                <p className="max-w-sm text-caption text-muted-foreground">Agents with the decide tool, missions' decision nodes, Polpo's chat and the API record every decision here.</p>
                <Button size="sm" variant="outline" onClick={() => setTryOpen(true)}><FlaskConical className="h-3.5 w-3.5" /> Try a decision</Button>
              </>
            )}
          </div>
        ) : (
          <>
            <DecisionLogTable decisions={decisions} avatars={avatars} onOpen={(id) => open(id)} selectedId={openId} />
            <DataGridFooter noun={total === 1 ? "decision" : "decisions"} pageSizes={PAGE_SIZES} rowCount={decisions.length}
              paging={{
                offset, limit: filters.size, total, hasMore: !!page?.nextCursor,
                onPage: (o) => update({ page: Math.floor(o / filters.size) + 1 }, { keepPage: true }),
                onLimit: (size) => update({ size }),
              }} />
          </>
        )}
      </section>

      <DecisionSheet id={openId} onClose={() => open(undefined)} avatars={avatars} />
      <PlaygroundSheet open={tryOpen} onOpenChange={setTryOpen} configured={!!status?.configured || status?.unconfigured === "orchestrator"} onDone={() => void refetch()} />
    </PageScroll>
  );
}

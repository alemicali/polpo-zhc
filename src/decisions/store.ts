/**
 * The decision log: every decide() call (who called it, the questions, the state capped or only
 * hashed, the answers, the model, the cost) under `.polpo/decisions/`:
 *
 *   index.json        summaries, newest first (pruned by count and age: settings.decisions)
 *   log/<id>.json     one decision with its questions and state
 *
 * Like the agent suites and the triggers: per-instance files whatever the instance's store, bounded,
 * written through a temporary file and a rename.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DecisionAnswer, DecisionQuestion, DecisionQuestionType, DecisionUsage } from "@polpo-ai/core/decisions";

/** Who asked for a decision. */
export interface DecisionCaller {
  kind: "api" | "mcp" | "chat" | "agent" | "mission" | "suite" | "playground";
  /** The agent, mission, suite… */
  id?: string;
  label?: string;
  /** The person, when known. */
  by?: string;
  /** An agent's decide in a task run: the task and the run (from the run record). */
  taskId?: string;
  runId?: string;
}

export interface DecisionLogEntry {
  id: string;
  at: string;
  caller: DecisionCaller;
  status: "ok" | "error";
  error?: string;
  /** "gateway:model", or "Polpo (model)" for the uncalibrated fallback. */
  model: string;
  gateway?: string;
  calibrated: boolean;
  latencyMs: number;
  costUsd: number;
  usage: DecisionUsage;
  questions: DecisionQuestion[];
  answers: DecisionAnswer[];
  uncertain: boolean;
  /** sha256 of the state as text. */
  stateHash: string;
  stateChars: number;
  /** The state, capped (absent with storeInputs "hash"). */
  state?: string;
  stateTruncated?: boolean;
  /** A mission's decision node: what it did with the answer (waiting for a person, the branch taken and by whom). */
  node?: DecisionNodeOutcome;
}

/** What a mission's decision node did with a decision (from its decision:node events). */
export interface DecisionNodeOutcome {
  group: string;
  missionId?: string;
  node: string;
  status: "awaiting" | "decided";
  /** The branch taken (null: none). */
  branch?: string | null;
  /** The branch the model's answer pointed to. */
  suggested?: string | null;
  /** "model", "onUncertain" (the node's own branch) or the person who chose. */
  decidedBy?: string;
  /** Why a person was asked (uncertain, or the decision failed). */
  reason?: string;
  at: string;
}

export type DecisionLogSummary = Omit<DecisionLogEntry, "questions" | "state" | "stateTruncated"> & {
  /** The questions' names, types and instructions (capped). */
  questions: Array<{ name: string; type: DecisionQuestionType; instructions?: string }>;
};

/** The log's outcome filter: certain / uncertain answers, failed calls, nodes waiting for or resolved by a person. */
export const DECISION_OUTCOMES = ["certain", "uncertain", "error", "awaiting", "resolved"] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];
export const DECISION_CALLER_KINDS = ["api", "mcp", "chat", "agent", "mission", "suite", "playground"] as const;

/** Counts per filter value, each over the decisions matching every other filter. */
export interface DecisionFacets {
  type: Record<string, number>;
  outcome: Record<string, number>;
  caller: Record<string, number>;
  agent: Record<string, number>;
  model: Record<string, number>;
}

export interface DecisionLogPage {
  decisions: DecisionLogSummary[];
  nextCursor?: string;
  total: number;
  offset?: number;
  limit?: number;
  facets?: DecisionFacets;
}

/** The log's filters: each list matches any of its values; absent or empty: all. */
export interface DecisionListQuery {
  limit?: number;
  /** The first row (0-based); `cursor` is the same offset as a string (the previous page's nextCursor). */
  offset?: number;
  cursor?: string;
  caller?: string | string[];
  callerId?: string | string[];
  /** Agents' names (decisions asked by an agent's decide tool). */
  agent?: string | string[];
  uncertain?: boolean;
  status?: "ok" | "error";
  /** Question types: the decision asks at least one of them. */
  type?: string | string[];
  outcome?: string | string[];
  model?: string | string[];
  /** ISO times: at >= since, at < until. */
  since?: string;
  until?: string;
  /** Free text over the id, questions, answers, caller, model, error and node. */
  q?: string;
  /** Add counts per filter value. */
  facets?: boolean;
}

/** The outcomes a decision has (a decision may be uncertain and resolved by a person). */
export function decisionOutcomes(d: Pick<DecisionLogSummary, "status" | "uncertain" | "node">): DecisionOutcome[] {
  const out: DecisionOutcome[] = d.status === "error" ? ["error"] : [d.uncertain ? "uncertain" : "certain"];
  if (d.node?.status === "awaiting") out.push("awaiting");
  if (d.node?.status === "decided" && d.node.decidedBy && d.node.decidedBy !== "model" && d.node.decidedBy !== "onUncertain") out.push("resolved");
  return out;
}

const listOf = (v: string | string[] | undefined): string[] => (v === undefined ? [] : (Array.isArray(v) ? v : [v]).flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean));

function searchText(d: DecisionLogSummary): string {
  const answers = d.answers.map((a) => [a.name, a.choice, a.level, a.value === undefined ? "" : a.value ? "yes" : "no", ...(a.ranking ?? []).map((r) => r.label)].join(" "));
  const n = d.node;
  return [d.id, d.model, d.gateway, d.error, d.caller.kind, d.caller.id, d.caller.label, d.caller.by, d.caller.taskId,
    ...d.questions.map((q) => `${q.name} ${q.instructions ?? ""}`), ...answers, n?.node, n?.group, n?.branch, n?.decidedBy].filter(Boolean).join(" ").toLowerCase();
}

type Facet = keyof DecisionFacets;
type Predicate = { facet?: Facet; test: (d: DecisionLogSummary) => boolean };

/** The log's filters as predicates, by facet (so a facet's counts can leave its own filter out). */
function predicates(o: DecisionListQuery): Predicate[] {
  const p: Predicate[] = [];
  const callers = listOf(o.caller);
  const callerIds = listOf(o.callerId);
  const agents = listOf(o.agent);
  const types = listOf(o.type);
  const outcomes = listOf(o.outcome);
  const models = listOf(o.model);
  const words = (o.q ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (callers.length) p.push({ facet: "caller", test: (d) => callers.includes(d.caller.kind) });
  if (agents.length) p.push({ facet: "agent", test: (d) => d.caller.kind === "agent" && !!d.caller.id && agents.includes(d.caller.id) });
  if (types.length) p.push({ facet: "type", test: (d) => d.questions.some((x) => types.includes(x.type)) });
  if (outcomes.length) p.push({ facet: "outcome", test: (d) => decisionOutcomes(d).some((x) => outcomes.includes(x)) });
  if (models.length) p.push({ facet: "model", test: (d) => models.includes(d.model) });
  if (callerIds.length) p.push({ test: (d) => !!d.caller.id && callerIds.includes(d.caller.id) });
  if (o.uncertain !== undefined) p.push({ test: (d) => d.uncertain === o.uncertain });
  if (o.status) p.push({ test: (d) => d.status === o.status });
  if (o.since) { const since = o.since; p.push({ test: (d) => d.at >= since }); }
  if (o.until) { const until = o.until; p.push({ test: (d) => d.at < until }); }
  if (words.length) p.push({ test: (d) => { const text = searchText(d); return words.every((w) => text.includes(w)); } });
  return p;
}

function facetKeys(d: DecisionLogSummary, facet: Facet): string[] {
  if (facet === "type") return [...new Set(d.questions.map((q) => q.type))];
  if (facet === "outcome") return decisionOutcomes(d);
  if (facet === "caller") return [d.caller.kind];
  if (facet === "agent") return d.caller.kind === "agent" && d.caller.id ? [d.caller.id] : [];
  return [d.model];
}

const ID = /^dec_[a-z0-9]{6,40}$/;
export const isDecisionId = (id: string): boolean => ID.test(id);

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, "utf-8")) as T; } catch { return undefined; }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

/** A question's instructions kept in the index (enough for a row's sentence and the text search). */
const SUMMARY_INSTRUCTION_CHARS = 240;

export const summarizeDecision = ({ questions, state: _s, stateTruncated: _t, ...rest }: DecisionLogEntry): DecisionLogSummary => ({
  ...rest,
  questions: questions.map((q) => ({
    name: q.name, type: q.type,
    ...(q.instructions ? { instructions: q.instructions.length > SUMMARY_INSTRUCTION_CHARS ? `${q.instructions.slice(0, SUMMARY_INSTRUCTION_CHARS - 1)}…` : q.instructions } : {}),
  })),
});

export class FileDecisionLogStore {
  constructor(private readonly polpoDir: () => string) {}

  private root(): string { return join(this.polpoDir(), "decisions"); }
  private indexFile(): string { return join(this.root(), "index.json"); }
  private entryFile(id: string): string { return join(this.root(), "log", `${id}.json`); }

  private index(): DecisionLogSummary[] {
    const d = readJson<{ decisions?: DecisionLogSummary[] }>(this.indexFile());
    return Array.isArray(d?.decisions) ? d.decisions : [];
  }

  /** Record a decision; the oldest beyond `retention`, or older than `retentionDays` (0: no age limit), are removed. */
  add(entry: DecisionLogEntry, retention: { count: number; days: number }): void {
    writeJson(this.entryFile(entry.id), entry);
    const minAt = retention.days > 0 ? new Date(Date.now() - retention.days * 86_400_000).toISOString() : "";
    const all = [summarizeDecision(entry), ...this.index().filter((d) => d.id !== entry.id)];
    const keep: DecisionLogSummary[] = [];
    for (const d of all) {
      if (keep.length < Math.max(1, retention.count) && (!minAt || d.at >= minAt || d.id === entry.id)) keep.push(d);
      else rmSync(this.entryFile(d.id), { force: true });
    }
    writeJson(this.indexFile(), { version: 1, decisions: keep });
  }

  get(id: string): DecisionLogEntry | undefined {
    return isDecisionId(id) && existsSync(this.entryFile(id)) ? readJson<DecisionLogEntry>(this.entryFile(id)) : undefined;
  }

  /** Record what a mission's decision node did with a decision (in the entry and its summary). False when the decision is gone. */
  setNode(id: string, node: DecisionNodeOutcome): boolean {
    const entry = this.get(id);
    if (!entry) return false;
    // a late "awaiting" never undoes a resolution
    if (entry.node?.status === "decided" && node.status === "awaiting") return true;
    const next: DecisionLogEntry = { ...entry, node: { ...entry.node, ...node } };
    writeJson(this.entryFile(id), next);
    const index = this.index();
    const i = index.findIndex((d) => d.id === id);
    if (i >= 0) {
      index[i] = { ...index[i], node: next.node };
      writeJson(this.indexFile(), { version: 1, decisions: index });
    }
    return true;
  }

  /** Newest first, filtered and paginated (offset, or the cursor as an offset); with `facets`, counts per filter value. */
  list(o: DecisionListQuery = {}): DecisionLogPage {
    const index = this.index();
    const preds = predicates(o);
    const all = index.filter((d) => preds.every((p) => p.test(d)));
    const fromCursor = o.cursor && /^\d+$/.test(o.cursor) ? Number(o.cursor) : 0;
    const offset = Math.max(0, Math.floor(o.offset !== undefined && Number.isFinite(o.offset) ? o.offset : fromCursor));
    const limit = Math.max(1, Math.min(Math.floor(o.limit ?? 50) || 50, 200));
    const decisions = all.slice(offset, offset + limit);
    const page: DecisionLogPage = { decisions, total: all.length, offset, limit, ...(offset + limit < all.length ? { nextCursor: String(offset + limit) } : {}) };
    if (o.facets) {
      const facets: DecisionFacets = { type: {}, outcome: {}, caller: {}, agent: {}, model: {} };
      for (const facet of Object.keys(facets) as Facet[]) {
        const others = preds.filter((p) => p.facet !== facet);
        for (const d of index) {
          if (!others.every((p) => p.test(d))) continue;
          for (const k of facetKeys(d, facet)) facets[facet][k] = (facets[facet][k] ?? 0) + 1;
        }
      }
      page.facets = facets;
    }
    return page;
  }
}

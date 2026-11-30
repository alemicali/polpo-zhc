/**
 * Decisions in the dashboard: an answer as headline + probability bars, the playground's question
 * drafts and state, the Settings form ↔ settings.decisionModel / settings.decisions, and the
 * decision log's labels, row sentence and filters (in the URL) → the REST query.
 */
import type {
  DecideRequest, DecisionAnswer, DecisionCallerKind, DecisionListQuery, DecisionLogSummary, DecisionModelSetting, DecisionOutcome, DecisionQuestion,
  DecisionQuestionType, DecisionSettings,
} from "@polpo-ai/react";
import type { VaultRef } from "@/lib/vault-ref";

export interface AnswerBar { label: string; value: number; chosen?: boolean }

/** An answer's headline and bars (the same reading as the MCP decision card). */
export function answerBars(a: DecisionAnswer): { headline: string; bars: AnswerBar[]; relative?: boolean } {
  if (a.type === "predicate") {
    const p = a.probability ?? 0;
    return { headline: a.value ? "Yes" : "No", bars: [{ label: "yes", value: p, chosen: p >= 0.5 }, { label: "no", value: 1 - p, chosen: p < 0.5 }] };
  }
  if (a.type === "choice") {
    const bars = a.probabilities
      ? Object.entries(a.probabilities).sort((x, y) => y[1] - x[1]).map(([label, value]) => ({ label, value, chosen: label === a.choice }))
      : [{ label: a.choice ?? "?", value: 1, chosen: true }];
    return { headline: a.choice ?? "?", bars };
  }
  if (a.type === "score") {
    const bars = a.probabilities ? Object.entries(a.probabilities).map(([label, value]) => ({ label, value, chosen: label === a.level })) : [];
    return { headline: `${(a.score ?? 0).toFixed(2)}${a.level ? ` · ${a.level}` : ""}`, bars };
  }
  const ranking = a.ranking ?? [];
  const best = Math.max(...ranking.map((r) => r.score), 0) || 1;
  return {
    headline: ranking.map((r) => r.label).slice(0, 3).join(" > ") + (ranking.length > 3 ? " > …" : ""),
    bars: ranking.map((r, i) => ({ label: `${i + 1}. ${r.label}`, value: r.score / best, chosen: i === 0 })), relative: true,
  };
}

// ── Playground ──

export interface QuestionDraft { name: string; type: DecisionQuestionType; instructions: string; list: string; threshold: string }

export const newQuestionDraft = (i: number): QuestionDraft => ({ name: `q${i}`, type: "predicate", instructions: "", list: "", threshold: "" });

/** A draft as the API's question (lines → choices "value: description", levels or items). */
export function draftToQuestion(d: QuestionDraft): DecisionQuestion {
  const lines = d.list.split("\n").map((l) => l.trim()).filter(Boolean);
  const threshold = d.threshold.trim() ? Number(d.threshold) : undefined;
  return {
    name: d.name.trim(), type: d.type, instructions: d.instructions.trim(),
    ...(d.type === "choice" ? { choices: lines.map((l) => { const i = l.indexOf(":"); return i > 0 ? { value: l.slice(0, i).trim(), description: l.slice(i + 1).trim() } : { value: l }; }) } : {}),
    ...(d.type === "score" ? { levels: lines } : {}),
    ...(d.type === "rank" ? { items: lines } : {}),
    ...(threshold !== undefined && Number.isFinite(threshold) ? { threshold } : {}),
  };
}

/** The state as typed: JSON when it parses as an object or array, else the text. */
export function parseDecisionState(text: string): DecideRequest["state"] {
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try { return JSON.parse(t) as Record<string, unknown>; } catch { /* text */ }
  }
  return text;
}

/** One answer in a few words (the log's rows). */
export function shortAnswer(a: DecisionAnswer): string {
  const v = a.type === "predicate" ? (a.value ? "yes" : "no") : a.type === "choice" ? a.choice : a.type === "score" ? a.level ?? a.score?.toFixed(2) : (a.ranking ?? []).map((r) => r.label).join(" > ");
  return `${a.name}: ${v ?? "?"}`;
}

// ── Settings ──

export interface DecisionForm {
  gateway: string;
  model: string;
  credentialRef: VaultRef | null;
  credentialField: string;
  fallbackModel: string;
  fallbackBelow: string;
  zeroDataRetention: boolean;
  unconfigured: "error" | "orchestrator";
  retention: string;
  retentionDays: string;
  storeInputs: "capped" | "hash";
}

/** The form from the saved settings. */
export function decisionFormFrom(model: DecisionModelSetting | undefined, s: DecisionSettings | undefined): DecisionForm {
  const obj = typeof model === "object" && model ? model : undefined;
  const str = typeof model === "string" ? model : undefined;
  const i = str ? str.indexOf(":") : -1;
  const fb = obj?.fallback;
  return {
    gateway: obj?.gateway ?? (str && i > 0 ? str.slice(0, i) : "vercel-ai-gateway"),
    model: obj?.model ?? (str ? (i > 0 ? str.slice(i + 1) : str) : ""),
    credentialRef: obj?.credentialRef ?? null,
    credentialField: obj?.credentialField ?? "",
    fallbackModel: typeof fb === "string" ? fb : fb?.model ?? "",
    fallbackBelow: typeof fb === "object" && fb?.confidenceBelow !== undefined ? String(fb.confidenceBelow) : "",
    zeroDataRetention: !!obj?.zeroDataRetention,
    unconfigured: s?.unconfigured ?? "error",
    retention: s?.retention ? String(s.retention) : "",
    retentionDays: s?.retentionDays !== undefined ? String(s.retentionDays) : "",
    storeInputs: s?.storeInputs ?? "capped",
  };
}

/** The settings PATCH from the form (an empty model removes the decision model). */
export function decisionPatchFrom(f: DecisionForm): { decisionModel: DecisionModelSetting | null; decisions: DecisionSettings | null } {
  const below = f.fallbackBelow.trim() ? Number(f.fallbackBelow) : undefined;
  const fallback = f.fallbackModel.trim() ? (below !== undefined && Number.isFinite(below) ? { model: f.fallbackModel.trim(), confidenceBelow: below } : f.fallbackModel.trim()) : undefined;
  const decisionModel: DecisionModelSetting | null = f.model.trim() ? {
    gateway: f.gateway, model: f.model.trim(),
    ...(f.credentialRef ? { credentialRef: f.credentialRef } : {}), ...(f.credentialRef && f.credentialField.trim() ? { credentialField: f.credentialField.trim() } : {}),
    ...(fallback ? { fallback } : {}), ...(f.zeroDataRetention ? { zeroDataRetention: true } : {}),
  } : null;
  const decisions: DecisionSettings = {
    ...(f.unconfigured !== "error" ? { unconfigured: f.unconfigured } : {}),
    ...(f.retention.trim() && Number(f.retention) >= 1 ? { retention: Math.floor(Number(f.retention)) } : {}),
    ...(f.retentionDays.trim() && Number(f.retentionDays) >= 0 ? { retentionDays: Math.floor(Number(f.retentionDays)) } : {}),
    ...(f.storeInputs !== "capped" ? { storeInputs: f.storeInputs } : {}),
  };
  return { decisionModel, decisions: Object.keys(decisions).length ? decisions : null };
}

// ── The decision log: labels, a row's sentence, filters in the URL ──

export const KIND_LABEL: Record<DecisionQuestionType, string> = { predicate: "Yes / no", choice: "Choice", score: "Score", rank: "Rank" };
export const KINDS: DecisionQuestionType[] = ["predicate", "choice", "score", "rank"];

export const OUTCOME_LABEL: Record<DecisionOutcome, string> = {
  certain: "Certain", uncertain: "Uncertain", error: "Failed", awaiting: "Waiting for a person", resolved: "Resolved by a person",
};
export const OUTCOMES: DecisionOutcome[] = ["certain", "uncertain", "error", "awaiting", "resolved"];

export const SOURCE_LABEL: Record<DecisionCallerKind, string> = {
  agent: "Agent", mission: "Mission / playbook", chat: "Polpo chat", api: "API", mcp: "MCP", suite: "Agent suite", playground: "Playground",
};
export const SOURCES: DecisionCallerKind[] = ["agent", "mission", "chat", "api", "mcp", "suite", "playground"];

export const TIME_RANGES = [
  { value: "24h", label: "Last 24 hours", ms: 86_400_000 },
  { value: "7d", label: "Last 7 days", ms: 7 * 86_400_000 },
  { value: "30d", label: "Last 30 days", ms: 30 * 86_400_000 },
  { value: "90d", label: "Last 90 days", ms: 90 * 86_400_000 },
] as const;
export type DecisionTimeRange = (typeof TIME_RANGES)[number]["value"];

export const PAGE_SIZES = [25, 50, 100, 200];
export const DEFAULT_PAGE_SIZE = 25;

/** The answer alone, in words: "Yes", "billing", "High (2.30)", "Pro > Basic". */
export function answerWord(a: DecisionAnswer): string {
  if (a.type === "predicate") return a.value ? "Yes" : "No";
  if (a.type === "choice") return a.choice ?? "?";
  if (a.type === "score") return a.level ? `${a.level} (${(a.score ?? 0).toFixed(2)})` : (a.score ?? 0).toFixed(2);
  const r = (a.ranking ?? []).map((x) => x.label);
  return r.length ? r.slice(0, 3).join(" > ") + (r.length > 3 ? " > …" : "") : "?";
}

/** The answer a row shows: the first uncertain one, else the first. */
export function primaryAnswer(d: Pick<DecisionLogSummary, "answers">): DecisionAnswer | undefined {
  return d.answers.find((a) => a.uncertain) ?? d.answers[0];
}

/** What was asked and what was decided, for a row: the question (its instructions, else its name) and the answer. */
export function decisionSentence(d: Pick<DecisionLogSummary, "answers" | "questions" | "status">): { question: string; answer?: string; more: number } {
  const a = d.status === "ok" ? primaryAnswer(d) : undefined;
  const q = (a && d.questions.find((x) => x.name === a.name)) ?? d.questions[0];
  return { question: q?.instructions || q?.name || "Decision", ...(a ? { answer: answerWord(a) } : {}), more: Math.max(0, d.questions.length - 1) };
}

/** Outcomes of a decision (the server's filter reads them the same way). */
export function outcomesOf(d: Pick<DecisionLogSummary, "status" | "uncertain" | "node">): DecisionOutcome[] {
  const out: DecisionOutcome[] = d.status === "error" ? ["error"] : [d.uncertain ? "uncertain" : "certain"];
  if (d.node?.status === "awaiting") out.push("awaiting");
  if (d.node?.status === "decided" && d.node.decidedBy && d.node.decidedBy !== "model" && d.node.decidedBy !== "onUncertain") out.push("resolved");
  return out;
}

/** Who chose a node's branch, in words. */
export function decidedByText(by: string | undefined): string {
  if (!by || by === "model") return "the model";
  if (by === "onUncertain") return "the node's fallback branch";
  return by;
}

export interface DecisionFilters {
  q: string;
  type: DecisionQuestionType[];
  outcome: DecisionOutcome[];
  source: DecisionCallerKind[];
  agent: string[];
  model: string[];
  range: DecisionTimeRange | null;
  page: number;
  size: number;
}

const csv = (v: string | null) => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
const only = <T extends string>(values: string[], allowed: readonly T[]) => values.filter((v): v is T => (allowed as readonly string[]).includes(v));

/** The log's filters from the URL: a filter absent means all. */
export function readDecisionFilters(p: URLSearchParams): DecisionFilters {
  const page = Number(p.get("page"));
  const size = Number(p.get("size"));
  const range = p.get("range");
  return {
    q: p.get("q") ?? "",
    type: only(csv(p.get("type")), KINDS),
    outcome: only(csv(p.get("outcome")), OUTCOMES),
    source: only(csv(p.get("source")), SOURCES),
    agent: csv(p.get("agent")),
    model: csv(p.get("model")),
    range: TIME_RANGES.some((r) => r.value === range) ? (range as DecisionTimeRange) : null,
    page: Number.isInteger(page) && page > 1 ? page : 1,
    size: PAGE_SIZES.includes(size) ? size : DEFAULT_PAGE_SIZE,
  };
}

/** The filters into the URL (defaults left out; other parameters, such as ?decision=, kept). */
export function writeDecisionFilters(p: URLSearchParams, f: DecisionFilters): URLSearchParams {
  const next = new URLSearchParams(p);
  const set = (k: string, v: string | undefined) => { if (v) next.set(k, v); else next.delete(k); };
  set("q", f.q.trim() || undefined);
  set("type", f.type.join(",") || undefined);
  set("outcome", f.outcome.join(",") || undefined);
  set("source", f.source.join(",") || undefined);
  set("agent", f.agent.join(",") || undefined);
  set("model", f.model.join(",") || undefined);
  set("range", f.range ?? undefined);
  set("page", f.page > 1 ? String(f.page) : undefined);
  set("size", f.size !== DEFAULT_PAGE_SIZE ? String(f.size) : undefined);
  return next;
}

export const activeFilterCount = (f: DecisionFilters): number =>
  f.type.length + f.outcome.length + f.source.length + f.agent.length + f.model.length + (f.range ? 1 : 0) + (f.q.trim() ? 1 : 0);

/** The REST query for the filters, with counts per value. The time range is rounded to the minute so the query stays stable. */
export function decisionQuery(f: DecisionFilters, now = Date.now()): DecisionListQuery {
  const range = TIME_RANGES.find((r) => r.value === f.range);
  const minute = Math.floor(now / 60_000) * 60_000;
  return {
    limit: f.size, offset: (f.page - 1) * f.size, facets: true,
    ...(f.type.length ? { type: f.type } : {}), ...(f.outcome.length ? { outcome: f.outcome } : {}), ...(f.source.length ? { caller: f.source } : {}),
    ...(f.agent.length ? { agent: f.agent } : {}), ...(f.model.length ? { model: f.model } : {}),
    ...(range ? { since: new Date(minute - range.ms).toISOString() } : {}), ...(f.q.trim() ? { q: f.q.trim() } : {}),
  };
}

/** A decision's time in full (the tooltip of its relative time). */
export const whenText = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * Intents (docs/autonomy.md §5): what an agent sets out to do, approved once, so the calls inside
 * it run without asking one by one. An intent names its goal, the expected outcome and a scope
 * (tools, effects, domains, recipients, limits, expiry, values the final submit must show); the
 * gate checks each call of its thread against the active intents: inside → it runs (counted),
 * in the same family but outside the scope → deviated → ask.
 *
 * Also here: the browser's irreversible-click net (§6.4) — a click whose label reads like buy,
 * pay, publish, send, offer or delete (Italian and English) is classified with that effect — and
 * the pre-submit check that compares the page with an intent's preview values.
 *
 * Pure: no I/O.
 */
import { effectOf, globMatch, type Effect, type ToolEffect } from "./autonomy.js";

export type IntentStatus = "proposed" | "approved" | "rejected" | "active" | "completed" | "expired" | "revoked" | "deviated";
export const INTENT_STATUSES: readonly IntentStatus[] = ["proposed", "approved", "rejected", "active", "completed", "expired", "revoked", "deviated"];
/** Statuses that are over: nothing changes them any more. */
export const INTENT_CLOSED: readonly IntentStatus[] = ["rejected", "completed", "expired", "revoked"];

export interface IntentThreadRef { kind: "session" | "task"; id: string }

export interface IntentScope {
  /** Tool names, with * globs. */
  tools?: string[];
  effects?: Effect[];
  /** Web domains (browser): the call's page must be on one of them (subdomains included). */
  domains?: string[];
  /** Who messages may go to (addresses, numbers, chat ids). */
  recipients?: string[];
  maxActions?: number;
  /**
   * How many irreversible actions (publish, send, pay, delete) the intent includes. Not set: those
   * its scope names (their effect, or the exact tool) are covered without a count; others are not.
   */
  maxIrreversible?: number;
  /** Total spend, in the card's currency. */
  maxSpend?: number;
  /** ISO time. */
  expiresAt?: string;
  /** Values the final submit must show (title, price…): checked before the click (§6.4). */
  preview?: Record<string, string>;
}

export interface IntentUsage { actions: number; irreversible: number; spent?: number }

export interface Intent {
  id: string;
  agent: string;
  thread?: IntentThreadRef;
  topicId?: string;
  goal: string;
  outcome: string;
  scope: IntentScope;
  /** What will prove it is done (a link, a screenshot…). */
  proof?: string;
  /** Composite intents: the parent's id. */
  parentId?: string;
  /** No expiry, reviewed from time to time; covers every thread of the agent. */
  standing?: boolean;
  status: IntentStatus;
  progress?: { step: number; of?: number; note?: string };
  usage: IntentUsage;
  evidence?: { text?: string; links?: string[]; media?: string[] };
  /** The approval request that decides it. */
  approvalId?: string;
  /** The newer plan that took its place (it is revoked, or stays rejected). */
  replacedBy?: string;
  /** Not approved as it was: the person asked for a new version. */
  revise?: boolean;
  createdAt: string;
  updatedAt: string;
  resolvedBy?: string;
  /** Why it stopped (deviated, revoked, expired). */
  note?: string;
}

/** What the gate knows about a call when it checks it against an intent. */
export interface IntentCall {
  tool: string;
  args?: Record<string, unknown>;
  effect?: ToolEffect;
  /** The browser page's domain (classified clicks). */
  domain?: string;
  amount?: number;
}

export type IntentCoverage =
  | { kind: "inside"; irreversible: boolean }
  | { kind: "deviated"; reason: string }
  | { kind: "outside" };

/** Actions an intent covers only when it says so: they cannot be taken back (or go public). */
export const isIrreversible = (e: ToolEffect): boolean => e.reversible === "no" || e.effect === "delete" || e.effect === "spend" || e.effect === "publish";

/** A thread intent with no expiry stops after this long without activity (standing ones never do). */
export const INTENT_IDLE_MS = 24 * 60 * 60_000;

export function intentLive(i: Intent, now = new Date()): boolean {
  if (i.status !== "active") return false;
  if (i.scope.expiresAt) return Date.parse(i.scope.expiresAt) > now.getTime();
  if (i.standing) return true;
  const last = Date.parse(i.updatedAt ?? i.createdAt);
  return !Number.isFinite(last) || now.getTime() - last < INTENT_IDLE_MS;
}

const lower = (s: string) => s.trim().toLowerCase();
export function domainMatches(domain: string, allowed: string): boolean {
  const d = lower(domain).replace(/^www\./, "");
  const a = lower(allowed).replace(/^\*\./, "").replace(/^www\./, "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return d === a || d.endsWith(`.${a}`);
}

export function domainOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return undefined; }
}

const RECIPIENT_KEYS = ["to", "recipient", "recipients", "phone", "number", "chat_id", "chatId", "email", "address", "jid", "peer"];
/** The people a message call goes to, from its usual argument names. */
export function recipientsOf(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  const out: string[] = [];
  for (const k of RECIPIENT_KEYS) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) out.push(...v.split(/[,;]/).map((s) => s.trim()).filter(Boolean));
    else if (Array.isArray(v)) for (const x of v) if (typeof x === "string" && x.trim()) out.push(x.trim());
  }
  return out;
}
const sameRecipient = (a: string, b: string) => {
  const digits = (s: string) => s.replace(/[^\d]/g, "");
  if (lower(a) === lower(b)) return true;
  const da = digits(a), db = digits(b);
  return da.length >= 6 && db.length >= 6 && (da.endsWith(db) || db.endsWith(da));
};

/** Same family: the same tool prefix (gmail_*, whatsapp_*, browser_*) or the same connector. */
function sameFamily(tool: string, glob: string): boolean {
  const head = (s: string) => (s.startsWith("mcp__") ? s.split("__").slice(0, 2).join("__") : s.split(/[_*]/)[0]);
  return head(tool) === head(glob);
}

/** The agent's bookkeeping (its intents, thread state, title, outcome): never part of an intent's scope. */
const META_TOOLS = /^(intent_\w+|thread_update|set_session_title|register_outcome)$/;

/**
 * Is the call inside the intent, outside it in the same family (deviated), or unrelated?
 * Only a consequential call can deviate (irreversible, spend, credential): a harmless one outside
 * the scope (reading, a browser tab, a draft, a command) is "outside" and the agent's own rules
 * decide it, so an active intent never turns every small step into a question.
 */
export function intentCovers(intent: Intent, call: IntentCall, now = new Date()): IntentCoverage {
  const coverage = coverageOf(intent, call, now);
  if (coverage.kind !== "deviated") return coverage;
  const effect = call.effect ?? effectOf(call.tool);
  return isIrreversible(effect) || effect.effect === "spend" || effect.effect === "credential" ? coverage : { kind: "outside" };
}

function coverageOf(intent: Intent, call: IntentCall, now: Date): IntentCoverage {
  if (!intentLive(intent, now)) return { kind: "outside" };
  if (META_TOOLS.test(call.tool)) return { kind: "outside" };
  const s = intent.scope;
  const effect = call.effect ?? effectOf(call.tool);
  const toolIn = !s.tools?.length || s.tools.some((g) => globMatch(g, call.tool));
  const effectIn = !s.effects?.length || s.effects.includes(effect.effect);
  const domainIn = !s.domains?.length || (!!call.domain && s.domains.some((d) => domainMatches(call.domain!, d)));
  const related = (s.tools?.length ? s.tools.some((g) => globMatch(g, call.tool) || sameFamily(call.tool, g)) : false)
    || (s.effects?.length ? s.effects.includes(effect.effect) : false)
    || (s.domains?.length && call.domain ? s.domains.some((d) => domainMatches(call.domain!, d)) : false);
  if (!related && (s.tools?.length || s.effects?.length || s.domains?.length)) return { kind: "outside" };
  if (!toolIn) return { kind: "deviated", reason: `${call.tool} is not one of the intent's tools` };
  if (!effectIn) return { kind: "deviated", reason: `the intent does not include ${effect.effect}` };
  if (!domainIn) return { kind: "deviated", reason: `${call.domain ?? "this page"} is not one of the intent's sites (${s.domains!.join(", ")})` };
  if (s.recipients?.length) {
    const to = recipientsOf(call.args);
    const stranger = to.find((r) => !s.recipients!.some((x) => sameRecipient(r, x)));
    if (stranger) return { kind: "deviated", reason: `${stranger} is not one of the intent's recipients` };
  }
  if (s.maxActions !== undefined && intent.usage.actions >= s.maxActions) return { kind: "deviated", reason: `the intent's ${s.maxActions} actions are used up` };
  const irreversible = isIrreversible(effect);
  if (irreversible) {
    if (s.maxIrreversible !== undefined) {
      if (intent.usage.irreversible >= s.maxIrreversible) {
        return { kind: "deviated", reason: s.maxIrreversible ? `the intent's ${s.maxIrreversible} irreversible actions are used up` : "the intent does not include irreversible actions" };
      }
    } else if (!(s.effects?.includes(effect.effect) || s.tools?.includes(call.tool))) {
      return { kind: "deviated", reason: `the intent does not name ${effect.effect} actions (add the effect or set maxIrreversible)` };
    }
  }
  if (s.maxSpend !== undefined && call.amount !== undefined && (intent.usage.spent ?? 0) + call.amount > s.maxSpend) {
    return { kind: "deviated", reason: `it would go over the intent's spend limit (${s.maxSpend})` };
  }
  return { kind: "inside", irreversible };
}

/** One line per intent, for the agent and the cards. */
export function intentLine(i: Intent): string {
  const s = i.scope;
  const limits = [
    s.tools?.length ? `tools ${s.tools.join(", ")}` : "", s.effects?.length ? `effects ${s.effects.join(", ")}` : "",
    s.domains?.length ? `sites ${s.domains.join(", ")}` : "", s.recipients?.length ? `to ${s.recipients.join(", ")}` : "",
    s.maxActions !== undefined ? `${i.usage.actions}/${s.maxActions} actions` : `${i.usage.actions} actions`,
    s.maxIrreversible ? `${i.usage.irreversible}/${s.maxIrreversible} irreversible` : "",
    s.maxSpend !== undefined ? `spent ${i.usage.spent ?? 0}/${s.maxSpend}` : "",
    s.expiresAt ? `until ${s.expiresAt}` : "",
  ].filter(Boolean).join(" · ");
  return `[${i.id}] ${i.status.toUpperCase()}${i.standing ? " (standing)" : ""}: ${i.goal} → ${i.outcome}${limits ? ` (${limits})` : ""}${i.progress ? ` · step ${i.progress.step}${i.progress.of ? `/${i.progress.of}` : ""}` : ""}${i.note ? ` · ${i.note}` : ""}`;
}

/** Checks an intent coming from an agent or an API body; returns the problems found. */
export function validateIntentInput(v: unknown): string[] {
  const out: string[] = [];
  if (!v || typeof v !== "object") return ["an intent must be an object"];
  const i = v as Partial<Intent> & { scope?: IntentScope };
  if (typeof i.goal !== "string" || !i.goal.trim()) out.push("goal is required");
  if (typeof i.outcome !== "string" || !i.outcome.trim()) out.push("outcome is required (the expected result, in words)");
  const s = i.scope ?? {};
  if (typeof s !== "object") return [...out, "scope must be an object"];
  for (const k of ["tools", "effects", "domains", "recipients"] as const) {
    if (s[k] !== undefined && (!Array.isArray(s[k]) || (s[k] as unknown[]).some((x) => typeof x !== "string"))) out.push(`scope.${k} must be a list of strings`);
  }
  for (const k of ["maxActions", "maxIrreversible", "maxSpend"] as const) {
    if (s[k] !== undefined && (typeof s[k] !== "number" || !(s[k]! >= 0))) out.push(`scope.${k} must be a number ≥ 0`);
  }
  if (s.expiresAt !== undefined && Number.isNaN(Date.parse(s.expiresAt))) out.push("scope.expiresAt must be an ISO time");
  if (s.preview !== undefined && (typeof s.preview !== "object" || Object.values(s.preview).some((x) => typeof x !== "string"))) out.push("scope.preview must map field names to strings");
  if (!s.tools?.length && !s.effects?.length && !s.domains?.length) out.push("the scope needs tools, effects or domains: what the intent covers");
  return out;
}

// ── Browser (§6.4) ──────────────────────────────────────────────────────

const CLICK_PATTERNS: Array<[RegExp, ToolEffect]> = [
  [/\b(buy( it)?( now)?|pay( now)?|checkout|check out|place (the )?order|purchase|order now|complete (the )?(purchase|order)|confirm and pay|acquista( ora| subito)?|compra( ora| subito)?|paga( ora| adesso)?|procedi (al|con il) pagamento|conferma e paga|conferma (l')?ordine|completa (l')?(acquisto|ordine)|ordina( ora)?)\b/i, { effect: "spend", amount: true, reversible: "no" }],
  [/\b(make (an )?offer|send (an )?offer|submit offer|counter ?offer|fai (un'?|una )?offerta|invia (l')?offerta|proponi( un prezzo)?|accetta (l')?offerta|accept offer)\b/i, { effect: "communicate", reversible: "no", audience: "known" }],
  [/\b(publish|post( it| now)?|list (it|item|now)|go live|submit listing|upload listing|pubblica( annuncio| ora)?|carica (l')?annuncio|metti in vendita|inserisci (l')?annuncio)\b/i, { effect: "publish", reversible: "window", audience: "public" }],
  [/\b(delete|remove|cancel (the )?(order|subscription|listing)|close (the )?account|unsubscribe|elimina|cancella|rimuovi|annulla (l')?(ordine|abbonamento|annuncio)|chiudi (l')?account)\b/i, { effect: "delete", reversible: "no" }],
  [/\b(send( message)?|reply|invia( messaggio)?|manda|rispondi)\b/i, { effect: "communicate", reversible: "no", audience: "known" }],
];
const CONFIRM = /\b(confirm|submit|conferma|procedi|continua all'acquisto)\b/i;
const MAX_BUTTON_LABEL = 80;
const MONEY_PAGE = /(checkout|cart|basket|payment|pay|order|carrello|cassa|pagamento|ordine)/i;

/**
 * A click's effect from the element's label (and the page): buy/pay, offer, publish, delete,
 * send, or a generic confirm on a checkout page. Undefined: an ordinary click.
 */
export function classifyClick(label: string | undefined, url?: string): ToolEffect | undefined {
  const l = (label ?? "").replace(/\s+/g, " ").trim();
  // a button says it in a few words; a long text is a row (a chat with its last message, a listing)
  if (!l || l.length > MAX_BUTTON_LABEL) return undefined;
  for (const [re, eff] of CLICK_PATTERNS) if (re.test(l)) return eff;
  if (CONFIRM.test(l)) return url && MONEY_PAGE.test(url) ? { effect: "spend", amount: true, reversible: "no" } : { effect: "communicate", reversible: "no", audience: "known" };
  return undefined;
}

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[€$£]/g, "").replace(/\s+/g, " ").trim();
const amountForms = (v: string): string[] => {
  const n = Number(v.replace(/[^\d.,-]/g, "").replace(/\.(?=\d{3}\b)/g, "").replace(",", "."));
  if (!Number.isFinite(n) || !/\d/.test(v) || /[a-z]{2,}/i.test(v.replace(/eur|usd|€|\$/gi, ""))) return [];
  return [n.toFixed(2), n.toFixed(2).replace(".", ","), String(n), String(n).replace(".", ",")];
};

/** Preview fields that are values of the page's form, as they are written there. */
const FORM_FIELD = /^(title|titolo|price|prezzo|amount|importo)$/i;
/** Preview fields that are the text being sent ("Messaggio", "Messaggio 2", "Testo Vinted"). */
const MESSAGE_FIELD = /^(message|messaggio|text|testo|body)(\s+\S+)?$/i;
/** "Nessuno", "nessuna didascalia": the plan has none of it. */
const NOTHING = /^(no|none|nothing|nessun[oa]?|n\/a|-|—)(\s+(text|message|caption|testo|messaggio|didascalia))?\.?$/i;
/** Words only: a page may draw emoji as images and typeset quotes and line breaks its own way. */
const words = (s: string) => norm(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Pre-submit check: the preview values the page does not show (empty: all there). Only what a page
 * shows as written is compared: title, price and the text being sent (of several messages, the one
 * being sent now is enough). The other fields (recipient, attachments, links, when, what will
 * change) describe the plan for the person who approves it, and a page never shows them verbatim.
 */
export function comparePreview(preview: Record<string, string>, pageText: string): Array<{ field: string; expected: string }> {
  const page = norm(pageText);
  const pageWords = ` ${words(pageText)} `;
  const missing: Array<{ field: string; expected: string }> = [];
  const messages: Array<{ field: string; expected: string; shown: boolean }> = [];
  for (const [rawField, expected] of Object.entries(preview)) {
    const field = rawField.trim();
    const e = norm(expected);
    if (!e || NOTHING.test(e)) continue;
    const w = words(expected);
    // only emoji: nothing to look for
    const shown = !w || pageWords.includes(` ${w} `) || [e, ...amountForms(expected)].some((f) => page.includes(f));
    if (MESSAGE_FIELD.test(field)) messages.push({ field: rawField, expected, shown });
    else if (FORM_FIELD.test(field) && !shown) missing.push({ field: rawField, expected });
  }
  if (messages.length && !messages.some((m) => m.shown)) missing.push(...messages.map(({ field, expected }) => ({ field, expected })));
  return missing;
}

/** Tool descriptions and parameters for the agent's intent tools (every engine). */
export const INTENT_PROPOSE_DESCRIPTION = "Propose an intent before a multi-step job with side effects (publish listings, answer buyers, buy something, send a batch): "
  + "the goal, the expected outcome and the scope (tools, effects, sites, recipients, limits). Once the person approves it (or at once when your autonomy already allows it), "
  + "the calls inside it run without asking one by one; a call outside it asks. Irreversible actions (publish, send, pay, delete) are covered only when the scope names them (their effect or the exact tool), up to scope.maxIrreversible when set. "
  + "With scope.preview (e.g. {\"title\": \"…\", \"price\": \"25\", \"message\": \"…\"}) the final submit click is checked against the page: title, price and the message's text must be there as written. Use steps for a composite job (one child intent per step). "
  + "A new version of a plan (the person asked for changes, or things changed) is proposed with replaces: the ids of the plans it takes the place of; they are withdrawn, so the person sees only the new one.";
export const INTENT_UPDATE_DESCRIPTION = "Report an intent's progress (step, of, note), add evidence (text, links), or close it: status completed (with proof) or revoked (you stop it). Revoking what still waits for the person takes it back from their approvals: do it as soon as it is no longer needed (also for a single action waiting, by its request id).";
export const INTENT_LIST_DESCRIPTION = "Your intents in this conversation or task (and your standing ones): status, scope, usage; and your single actions still waiting for the person.";

const SCOPE_SCHEMA = {
  type: "object",
  description: "What the intent covers",
  properties: {
    tools: { type: "array", items: { type: "string" }, description: "Tool names, * globs allowed (e.g. browser_*, mcp__vinted__*)" },
    effects: { type: "array", items: { type: "string", enum: ["read", "write_local", "communicate", "publish", "spend", "delete", "credential", "execute"] }, description: "Kinds of action" },
    domains: { type: "array", items: { type: "string" }, description: "Sites the browser may act on (e.g. vinted.it)" },
    recipients: { type: "array", items: { type: "string" }, description: "Who messages may go to" },
    maxActions: { type: "number", description: "Most actions in total" },
    maxIrreversible: { type: "number", description: "How many irreversible actions (publish, send, pay, delete) it includes" },
    maxSpend: { type: "number", description: "Most money spent in total" },
    expiresAt: { type: "string", description: "ISO time it ends" },
    preview: { type: "object", additionalProperties: { type: "string" }, description: "What the person approves, exact values. Title, price and the message's text are checked on the page before the submit click; other fields (recipient, attachments…) are shown to the person" },
  },
};
export const INTENT_PROPOSE_PARAMETERS = {
  type: "object",
  properties: {
    goal: { type: "string", description: "What you set out to do, in words" },
    outcome: { type: "string", description: "The expected result" },
    scope: SCOPE_SCHEMA,
    proof: { type: "string", description: "What will prove it is done (a link, a screenshot…)" },
    replaces: { type: "array", items: { type: "string" }, description: "Ids of your earlier plans here that this one takes the place of (waiting, active, or not approved with changes to make): they are withdrawn. [] when it is a separate job" },
    standing: { type: "boolean", description: "A standing intent: no expiry, for every conversation (e.g. answering buyers about availability and shipping)" },
    steps: {
      type: "array", description: "Composite job: one child intent per step, approved together",
      items: { type: "object", properties: { goal: { type: "string" }, outcome: { type: "string" }, scope: SCOPE_SCHEMA }, required: ["goal", "outcome", "scope"] },
    },
  },
  required: ["goal", "outcome", "scope"],
} as const;
export const INTENT_UPDATE_PARAMETERS = {
  type: "object",
  properties: {
    id: { type: "string", description: "The intent's id (or the request id of a single action still waiting, to take it back with status revoked)" },
    step: { type: "number", description: "The step reached" },
    of: { type: "number", description: "Steps in total" },
    note: { type: "string", description: "What happened" },
    evidence: { type: "object", properties: { text: { type: "string" }, links: { type: "array", items: { type: "string" } } }, description: "Proof gathered so far" },
    status: { type: "string", enum: ["completed", "revoked"], description: "Close it: completed (done) or revoked (you stop it)" },
  },
  required: ["id"],
} as const;
export const INTENT_LIST_PARAMETERS = {
  type: "object",
  properties: { all: { type: "boolean", description: "Also the closed ones" } },
} as const;

export interface IntentProposeArgs {
  goal: string; outcome: string; scope: IntentScope; proof?: string; standing?: boolean;
  steps?: Array<{ goal: string; outcome: string; scope: IntentScope }>;
  /** Earlier plans of the same conversation this one takes the place of (ids). [] says it is a separate job. */
  replaces?: string[];
}
export interface IntentUpdateArgs {
  id: string; step?: number; of?: number; note?: string;
  evidence?: { text?: string; links?: string[] };
  status?: "completed" | "revoked";
}

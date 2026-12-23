/**
 * Intents of a .polpo directory (docs/autonomy.md §5): the store (.polpo/autonomy/intents.json),
 * proposing (an approval of kind "intent", or active at once when the agent's autonomy already
 * allows everything in the scope), the answer, progress and closing, and the check of a call
 * against the active intents of its thread (the gate's grants and deviations).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import {
  INTENT_CLOSED, intentCovers, intentLine, intentLive, validateIntentInput,
  type Intent, type IntentCall, type IntentProposeArgs, type IntentScope, type IntentStatus, type IntentThreadRef, type IntentUpdateArgs,
} from "@polpo-ai/core/intents";
import { effectOf, type AutonomyContext, type AutonomyGrant, type AutonomyRule, type Effect } from "@polpo-ai/core/autonomy";
import { askedForChanges } from "@polpo-ai/core/approval-revisions";
import type { ApprovalAnswer, ApprovalOrigin, ApprovalPreview, ApprovalRequest } from "@polpo-ai/core";

const FILE = "intents.json";
const MAX_KEPT = 2000;
export const INTENT_APPROVAL_GATE = "autonomy-intent";
/** After "ask for changes", the next plan in the conversation is its new version for this long. */
const REVISE_WINDOW_MS = 24 * 60 * 60_000;

export interface IntentDeps {
  dir(): string;
  requestApproval(opts: {
    gateId: string; gateName: string; payload?: unknown; kind: "intent"; origin: ApprovalOrigin; preview: ApprovalPreview;
    decision: { reason: string; source: string }; answers: ApprovalAnswer[]; replaces?: string[];
  }): Promise<ApprovalRequest | null>;
  /** Take back a request nobody has to answer any more. */
  withdrawApproval?(id: string, o: { reason: string; by?: string }): Promise<unknown>;
  /** Would the agent's autonomy run a call with this effect alone here (no intent)? */
  allowsAlone(agent: string, context: AutonomyContext, probe: { tool: string; effect?: Effect }): Promise<boolean>;
  emit?(event: "intent:updated", data: { intentId: string; agent: string; status: string; goal: string; sessionId?: string; taskId?: string; approvalId?: string }): void;
  /** The thread's ledger (thread state): the intent is linked to its conversation. */
  threadEvent?(thread: IntentThreadRef, type: "intent.link" | "intent.progress", payload: Record<string, unknown>, agent: string): Promise<void>;
}

export interface IntentFilter { agent?: string; status?: IntentStatus | "open"; sessionId?: string; taskId?: string; limit?: number }

export interface IntentCheck {
  grants: AutonomyGrant[];
  /** Calls that left an intent's scope: they ask. */
  deviations: AutonomyRule[];
  /** The intents the call is inside (counted when it runs). */
  inside: Array<{ intent: Intent; irreversible: boolean }>;
}

export class IntentService {
  private all: Intent[] | undefined;

  constructor(private deps: IntentDeps) {}

  private load(): Intent[] {
    if (!this.all) {
      try { this.all = JSON.parse(readFileSync(join(this.deps.dir(), FILE), "utf8")); } catch { this.all = []; }
      if (!Array.isArray(this.all)) this.all = [];
    }
    // expiry is applied when read
    const now = Date.now();
    for (const i of this.all) {
      if ((i.status === "active" || i.status === "proposed") && i.scope.expiresAt && Date.parse(i.scope.expiresAt) <= now) {
        const waiting = i.status === "proposed" && !i.parentId;
        i.status = "expired"; i.note = waiting ? "expired before an answer" : "expired"; i.updatedAt = new Date().toISOString();
        if (waiting) this.takeBack(i, "the time it was for has passed");
      }
    }
    return this.all;
  }

  private save(): void {
    const list = this.load();
    if (list.length > MAX_KEPT) {
      // drop the oldest closed ones first
      const closed = list.filter((i) => INTENT_CLOSED.includes(i.status)).sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
      const drop = new Set(closed.slice(0, list.length - MAX_KEPT).map((i) => i.id));
      this.all = list.filter((i) => !drop.has(i.id));
    }
    const dir = this.deps.dir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, FILE);
    writeFileSync(`${file}.tmp`, JSON.stringify(this.all, null, 2), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  /** Its request leaves the person's approvals (a no-op when it was answered). */
  private takeBack(i: Intent, reason: string, by?: string): void {
    if (!i.approvalId || i.parentId) return;
    void this.deps.withdrawApproval?.(i.approvalId, { reason, by: by ?? i.agent }).catch(() => undefined);
  }

  get(id: string): Intent | undefined {
    return this.load().find((i) => i.id === id);
  }

  list(f: IntentFilter = {}): Intent[] {
    const limit = Math.min(Math.max(f.limit ?? 200, 1), 1000);
    return this.load()
      .filter((i) => (!f.agent || i.agent === f.agent)
        && (!f.status || (f.status === "open" ? !INTENT_CLOSED.includes(i.status) : i.status === f.status))
        && (!f.sessionId || (i.thread?.kind === "session" && i.thread.id === f.sessionId))
        && (!f.taskId || (i.thread?.kind === "task" && i.thread.id === f.taskId)))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit);
  }

  children(parentId: string): Intent[] {
    return this.load().filter((i) => i.parentId === parentId);
  }

  private changed(i: Intent, link = false): void {
    i.updatedAt = new Date().toISOString();
    this.save();
    this.deps.emit?.("intent:updated", {
      intentId: i.id, agent: i.agent, status: i.status, goal: i.goal,
      ...(i.thread?.kind === "session" ? { sessionId: i.thread.id } : {}), ...(i.thread?.kind === "task" ? { taskId: i.thread.id } : {}),
      ...(i.approvalId ? { approvalId: i.approvalId } : {}),
    });
    if (i.thread && !i.parentId) {
      void this.deps.threadEvent?.(i.thread, link ? "intent.link" : "intent.progress", {
        intentId: i.id, title: i.goal.slice(0, 200), status: i.status,
        ...(i.progress ? { step: i.progress.step, ...(i.progress.of ? { of: i.progress.of } : {}) } : {}),
        ...(i.topicId ? { topicId: i.topicId } : {}),
      }, i.agent).catch(() => undefined);
    }
  }

  // ── proposing ──

  async propose(args: IntentProposeArgs, o: { agent: string; context: AutonomyContext; thread?: IntentThreadRef; origin: ApprovalOrigin }): Promise<{ intent: Intent; children: Intent[]; problems?: string[] }> {
    const problems = [...validateIntentInput(args), ...(args.steps ?? []).flatMap((s, n) => validateIntentInput(s).map((p) => `step ${n + 1}: ${p}`))];
    const now = new Date().toISOString();
    const make = (a: { goal: string; outcome: string; scope: IntentScope; proof?: string; standing?: boolean }, parentId?: string): Intent => ({
      id: `int_${nanoid(10)}`, agent: o.agent, ...(o.thread ? { thread: o.thread } : {}),
      goal: a.goal.trim().slice(0, 500), outcome: a.outcome.trim().slice(0, 1000), scope: cleanScope(a.scope ?? {}),
      ...(a.proof ? { proof: a.proof.slice(0, 500) } : {}), ...(parentId ? { parentId } : {}), ...(a.standing ? { standing: true } : {}),
      status: "proposed", usage: { actions: 0, irreversible: 0 }, createdAt: now, updatedAt: now,
    });
    const parent = make(args);
    if (problems.length) return { intent: parent, children: [], problems };
    const replaced = this.replacedBy(args.replaces, o);
    if (typeof replaced === "string") return { intent: parent, children: [], problems: [replaced] };
    const children = (args.steps ?? []).slice(0, 20).map((s) => make(s, parent.id));
    // a composite intent covers what its steps cover
    if (children.length) parent.scope = mergeScopes(parent.scope, children.map((c) => c.scope));
    // other plans wait for the person here: the agent says whether this one takes the place of one of them
    const startsAlone = !parent.standing && !(parent.scope.maxIrreversible ?? 0) && await this.alone(parent, o);
    if (!startsAlone && !args.replaces) {
      const waiting = this.waiting(o.agent, o.thread);
      if (waiting.length) return { intent: parent, children: [], problems: [waitingProblem(waiting)] };
    }
    this.load().push(parent, ...children);

    // inside what the agent may already do alone (and nothing irreversible): it starts at once
    if (startsAlone) {
      this.replace(replaced, parent);
      for (const i of [parent, ...children]) i.status = "active";
      parent.note = "started at once: the agent's autonomy already allows everything in it";
      this.changed(parent, true);
      return { intent: parent, children };
    }

    const request = await this.deps.requestApproval({
      gateId: INTENT_APPROVAL_GATE,
      gateName: `${o.agent} proposes: ${parent.goal}`.slice(0, 200),
      kind: "intent",
      origin: { ...o.origin, agent: o.agent, context: o.context },
      preview: {
        title: `${o.agent} proposes: ${parent.goal}`.slice(0, 200),
        summary: parent.outcome,
        fields: [
          ...scopeFields(parent.scope),
          ...(parent.proof ? [{ label: "Proof", value: parent.proof }] : []),
          ...(parent.standing ? [{ label: "Standing", value: "yes: every conversation, no expiry" }] : []),
          ...children.map((c, n) => ({ label: `Step ${n + 1}`, value: `${c.goal} → ${c.outcome}${scopeSummary(c.scope) ? ` (${scopeSummary(c.scope)})` : ""}` })),
        ],
      },
      decision: { reason: parent.scope.maxIrreversible ? `it includes ${parent.scope.maxIrreversible} irreversible action(s)` : parent.standing ? "a standing intent is always approved by a person" : "it goes beyond what the agent may do alone", source: "intent" },
      answers: ["once", "edit", "revise", "no"],
      payload: { kind: "autonomy_intent", intentId: parent.id, steps: children.map((c) => ({ id: c.id, goal: c.goal })) },
      ...(replaced.length ? { replaces: replaced.map((i) => i.approvalId).filter((x): x is string => !!x) } : {}),
    });
    if (!request) {
      parent.status = "rejected"; parent.note = "approvals are not available on this server";
      for (const c of children) c.status = "rejected";
      this.changed(parent, true);
      return { intent: parent, children, problems: [parent.note] };
    }
    this.replace(replaced, parent);
    parent.approvalId = request.id;
    for (const c of children) c.approvalId = request.id;
    this.changed(parent, true);
    return { intent: parent, children };
  }

  /** An intent a person writes (an agent's standing job, or one for a conversation): active at once. */
  create(args: IntentProposeArgs, o: { agent: string; thread?: IntentThreadRef; by: string }): { intent?: Intent; children?: Intent[]; problems?: string[] } {
    const problems = [...validateIntentInput(args), ...(args.steps ?? []).flatMap((s, n) => validateIntentInput(s).map((p) => `step ${n + 1}: ${p}`))];
    if (problems.length) return { problems };
    const now = new Date().toISOString();
    const make = (a: { goal: string; outcome: string; scope: IntentScope; proof?: string; standing?: boolean }, parentId?: string): Intent => ({
      id: `int_${nanoid(10)}`, agent: o.agent, ...(o.thread ? { thread: o.thread } : {}),
      goal: a.goal.trim().slice(0, 500), outcome: a.outcome.trim().slice(0, 1000), scope: cleanScope(a.scope ?? {}),
      ...(a.proof ? { proof: a.proof.slice(0, 500) } : {}), ...(parentId ? { parentId } : {}), ...(a.standing ? { standing: true } : {}),
      status: "active", usage: { actions: 0, irreversible: 0 }, createdAt: now, updatedAt: now, resolvedBy: o.by,
    });
    const parent = make(args);
    const children = (args.steps ?? []).slice(0, 20).map((s) => make(s, parent.id));
    if (children.length) parent.scope = mergeScopes(parent.scope, children.map((c) => c.scope));
    this.load().push(parent, ...children);
    this.changed(parent, true);
    return { intent: parent, children };
  }

  /** The agent's plans waiting for the person in this conversation, oldest first. */
  waiting(agent: string, thread: IntentThreadRef | undefined): Intent[] {
    if (!thread) return [];
    return this.load().filter((i) => i.agent === agent && i.status === "proposed" && !i.parentId && i.thread?.kind === thread.kind && i.thread.id === thread.id);
  }

  /**
   * The plans a new one takes the place of, the version it follows first: the ones the agent names
   * (or their requests' ids) and the one the person last asked to change here. A string: why not.
   */
  private replacedBy(ids: string[] | undefined, o: { agent: string; thread?: IntentThreadRef }): Intent[] | string {
    const list = this.load();
    const here = (i: Intent) => i.agent === o.agent && !i.parentId && (i.standing || (!!o.thread && i.thread?.kind === o.thread.kind && i.thread.id === o.thread.id));
    const out: Intent[] = [];
    if (ids !== undefined && !Array.isArray(ids)) return "replaces must be a list of ids";
    for (const id of ids ?? []) {
      const i = list.find((x) => x.id === id) ?? list.find((x) => x.approvalId === id && !x.parentId);
      if (!i || !here(i)) return `replaces: there is no plan of yours ${JSON.stringify(id)} in this conversation (intent_list)`;
      if (i.status !== "completed" && !out.includes(i)) out.push(i);
    }
    // the person asked for changes and this is the first plan since: it is the new version, named or not
    if (ids === undefined) {
      const last = list.filter((i) => here(i) && i.revise && !i.replacedBy).at(-1);
      if (last && Date.now() - Date.parse(last.updatedAt) < REVISE_WINDOW_MS) out.push(last);
    }
    return out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  /** The plans a new one took the place of stop: nothing runs under them any more. */
  private replace(replaced: Intent[], by: Intent): void {
    for (const i of replaced) {
      const waiting = i.status === "proposed";
      i.replacedBy = by.id;
      if (!INTENT_CLOSED.includes(i.status)) {
        i.status = "revoked";
        i.note = `replaced by ${by.id}`;
        for (const k of this.children(i.id)) if (!INTENT_CLOSED.includes(k.status)) k.status = "revoked";
      }
      if (waiting) this.takeBack(i, "a newer version took its place");
      this.changed(i);
    }
  }

  private async alone(i: Intent, o: { agent: string; context: AutonomyContext }): Promise<boolean> {
    const probes: Array<{ tool: string; effect?: Effect }> = [
      ...(i.scope.tools ?? []).filter((t) => !t.includes("*")).map((tool) => ({ tool })),
      ...(i.scope.effects ?? []).map((effect) => ({ tool: `intent_probe_${effect}`, effect })),
    ];
    if (!probes.length) return false;
    for (const p of probes) if (!await this.deps.allowsAlone(o.agent, o.context, p).catch(() => false)) return false;
    return true;
  }

  /** The person answered the intent's request. */
  resolved(req: ApprovalRequest): void {
    const id = (req.payload as { intentId?: string } | null)?.intentId;
    const parent = id ? this.get(id) : undefined;
    if (!parent || parent.status !== "proposed" || req.status === "withdrawn") return;
    const kids = this.children(parent.id);
    if (req.status === "approved") {
      const edited = req.resolution?.answer === "edit" && req.resolution.editedArgs && typeof req.resolution.editedArgs === "object"
        ? req.resolution.editedArgs as { skip?: string[]; scope?: IntentScope } : undefined;
      if (edited?.scope && typeof edited.scope === "object") parent.scope = cleanScope({ ...parent.scope, ...edited.scope });
      const skip = new Set(Array.isArray(edited?.skip) ? edited!.skip : []);
      parent.status = "active";
      parent.resolvedBy = req.resolvedBy;
      for (const k of kids) {
        k.status = skip.has(k.id) ? "revoked" : "active";
        if (skip.has(k.id)) k.note = "left out by the person";
        k.resolvedBy = req.resolvedBy;
      }
      if (skip.size && kids.length) parent.scope = mergeScopes({ ...parent.scope, tools: [], effects: [], domains: [] }, kids.filter((k) => k.status === "active").map((k) => k.scope));
    } else {
      parent.status = "rejected";
      parent.resolvedBy = req.resolvedBy;
      if (askedForChanges(req)) parent.revise = true;
      if (req.note) parent.note = req.note;
      for (const k of kids) k.status = "rejected";
    }
    this.changed(parent);
  }

  // ── progress and closing ──

  update(args: IntentUpdateArgs, o: { agent?: string; by?: string }): { intent?: Intent; error?: string } {
    const i = args?.id ? this.get(args.id) : undefined;
    if (!i) return { error: `there is no intent ${args?.id ?? ""}`.trim() };
    if (o.agent && i.agent !== o.agent) return { error: `${i.id} is ${i.agent}'s intent` };
    if (INTENT_CLOSED.includes(i.status)) return { error: `${i.id} is ${i.status}` };
    if (typeof args.step === "number") i.progress = { step: args.step, ...(typeof args.of === "number" ? { of: args.of } : i.progress?.of ? { of: i.progress.of } : {}), ...(args.note ? { note: args.note.slice(0, 500) } : {}) };
    else if (args.note) i.progress = { ...(i.progress ?? { step: 0 }), note: args.note.slice(0, 500) };
    if (args.evidence) {
      const links = [...(i.evidence?.links ?? []), ...(Array.isArray(args.evidence.links) ? args.evidence.links.filter((l) => typeof l === "string") : [])].slice(-20);
      i.evidence = { ...(i.evidence ?? {}), ...(args.evidence.text ? { text: String(args.evidence.text).slice(0, 2000) } : {}), ...(links.length ? { links } : {}) };
    }
    if (args.status === "completed" || args.status === "revoked") {
      if (i.status === "proposed") this.takeBack(i, args.status === "completed" ? "it is already done" : "it is no longer needed", o.by);
      i.status = args.status;
      if (args.status === "revoked") i.note = o.by ? `revoked by ${o.by}` : "stopped by the agent";
      for (const k of this.children(i.id)) if (!INTENT_CLOSED.includes(k.status)) k.status = args.status;
    }
    this.changed(i);
    return { intent: i };
  }

  revoke(id: string, by: string): { intent?: Intent; error?: string } {
    return this.update({ id, status: "revoked" }, { by });
  }

  // ── the gate ──

  /** The thread's live intents (and the agent's standing ones), children before parents. */
  live(agent: string | undefined, thread: IntentThreadRef | undefined): Intent[] {
    if (!agent) return [];
    return this.load()
      .filter((i) => i.agent === agent && intentLive(i) && (i.standing || (thread && i.thread?.kind === thread.kind && i.thread.id === thread.id)))
      .sort((a, b) => Number(!a.parentId) - Number(!b.parentId));
  }

  /** The grants and deviations for one call. */
  check(agent: string | undefined, thread: IntentThreadRef | undefined, call: IntentCall): IntentCheck {
    const out: IntentCheck = { grants: [], deviations: [], inside: [] };
    const intents = this.live(agent, thread);
    if (!intents.length) return out;
    const effect = call.effect ?? effectOf(call.tool);
    let deviated: { intent: Intent; reason: string } | undefined;
    for (const i of intents) {
      const c = intentCovers(i, { ...call, effect });
      if (c.kind === "inside") {
        out.inside.push({ intent: i, irreversible: c.irreversible });
        out.grants.push({ id: i.id, decision: "auto", tools: [call.tool], source: "intent", ...(c.irreversible ? { hard: true } : {}) });
        break;
      }
      if (c.kind === "deviated" && !deviated) deviated = { intent: i, reason: c.reason };
    }
    if (!out.inside.length && deviated) {
      out.deviations.push({ id: `intent-deviated:${deviated.intent.id}`, match: { tools: [call.tool] }, decision: "ask", note: `outside the intent "${deviated.intent.goal}": ${deviated.reason}` });
    }
    return out;
  }

  /** A call inside an intent ran: count it. A deviating step stops alone. */
  counted(intent: Intent, o: { irreversible: boolean; amount?: number }): void {
    intent.usage.actions += 1;
    if (o.irreversible) intent.usage.irreversible += 1;
    if (o.amount) intent.usage.spent = (intent.usage.spent ?? 0) + o.amount;
    if (intent.parentId) {
      const p = this.get(intent.parentId);
      if (p) {
        p.usage.actions += 1;
        if (o.irreversible) p.usage.irreversible += 1;
        if (o.amount) p.usage.spent = (p.usage.spent ?? 0) + o.amount;
      }
    }
    intent.updatedAt = new Date().toISOString();
    this.save();
  }

  /** A child intent whose call left its scope stops (its siblings go on). */
  deviate(intentId: string, reason: string): void {
    const i = this.get(intentId);
    if (!i || !i.parentId || i.status !== "active") return;
    i.status = "deviated";
    i.note = reason.slice(0, 300);
    this.changed(i);
  }

  /** The conversation or task is over: its plans stop, and what waited for the person is taken back. */
  closeThread(thread: IntentThreadRef, reason: string): void {
    for (const i of this.load().filter((x) => x.thread?.kind === thread.kind && x.thread.id === thread.id && x.status === "proposed" && !x.parentId)) {
      this.takeBack(i, reason);
      i.status = "revoked";
      i.note = reason;
      for (const k of this.children(i.id)) if (!INTENT_CLOSED.includes(k.status)) k.status = "revoked";
      this.changed(i);
    }
  }

  /** The agent's view (intent_list). */
  describe(agent: string, thread: IntentThreadRef | undefined, all = false): string {
    const mine = this.load().filter((i) => i.agent === agent && (i.standing || (thread && i.thread?.kind === thread.kind && i.thread.id === thread.id)) && (all || !INTENT_CLOSED.includes(i.status)) && !i.parentId);
    if (!mine.length) return all ? "No intents here." : "No open intents here. Propose one with intent_propose before a multi-step job with side effects.";
    return mine.map((i) => [intentLine(i), ...this.children(i.id).map((c) => `  - ${intentLine(c)}`)].join("\n")).join("\n");
  }
}

/** What the agent is told when it proposes while other plans of its own wait here. */
function waitingProblem(waiting: Intent[]): string {
  return `not proposed yet, because the person still has to answer ${waiting.length === 1 ? "another plan" : "other plans"} of yours in this conversation:\n`
    + waiting.map((i) => `- ${i.id}: ${i.goal}`).join("\n")
    + "\nIf the new plan takes the place of one of them, call intent_propose again with replaces: [its id] (it is withdrawn and the person sees only the new one). If it is a separate job, call it again with replaces: []";
}

function cleanScope(s: IntentScope): IntentScope {
  const list = (v: unknown, n = 50) => Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim()))].slice(0, n) : undefined;
  const num = (v: unknown) => typeof v === "number" && v >= 0 && Number.isFinite(v) ? v : undefined;
  const out: IntentScope = {};
  const tools = list(s.tools); if (tools?.length) out.tools = tools;
  const effects = list(s.effects) as Effect[] | undefined; if (effects?.length) out.effects = effects;
  const domains = list(s.domains)?.map((d) => d.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")); if (domains?.length) out.domains = domains;
  const recipients = list(s.recipients, 200); if (recipients?.length) out.recipients = recipients;
  for (const k of ["maxActions", "maxIrreversible", "maxSpend"] as const) { const v = num(s[k]); if (v !== undefined) out[k] = v; }
  if (typeof s.expiresAt === "string" && !Number.isNaN(Date.parse(s.expiresAt))) out.expiresAt = new Date(s.expiresAt).toISOString();
  if (s.preview && typeof s.preview === "object") {
    const p = Object.fromEntries(Object.entries(s.preview).filter(([, v]) => typeof v === "string" && v.trim()).slice(0, 20).map(([k, v]) => [k.slice(0, 60), String(v).slice(0, 300)]));
    if (Object.keys(p).length) out.preview = p;
  }
  return out;
}

function mergeScopes(base: IntentScope, parts: IntentScope[]): IntentScope {
  const union = (k: "tools" | "effects" | "domains" | "recipients") => {
    const all = [...(base[k] ?? []), ...parts.flatMap((p) => p[k] ?? [])] as string[];
    return all.length ? [...new Set(all)] : undefined;
  };
  const sum = (k: "maxActions" | "maxIrreversible" | "maxSpend") => {
    if (base[k] !== undefined) return base[k];
    const vals = parts.map((p) => p[k]).filter((v): v is number => typeof v === "number");
    return vals.length ? vals.reduce((a, b) => a + b, 0) : undefined;
  };
  const out: IntentScope = { ...base };
  for (const k of ["tools", "effects", "domains", "recipients"] as const) { const v = union(k); if (v) (out as Record<string, unknown>)[k] = v; else delete out[k]; }
  for (const k of ["maxActions", "maxIrreversible", "maxSpend"] as const) { const v = sum(k); if (v !== undefined) out[k] = v; }
  return out;
}

export function scopeSummary(s: IntentScope): string {
  return [
    s.tools?.length ? s.tools.join(", ") : "", s.effects?.length ? s.effects.join(", ") : "", s.domains?.length ? s.domains.join(", ") : "",
    s.maxIrreversible ? `${s.maxIrreversible} irreversible` : "", s.maxSpend !== undefined ? `max ${s.maxSpend}` : "",
  ].filter(Boolean).join(" · ");
}

function scopeFields(s: IntentScope): Array<{ label: string; value: string }> {
  return [
    ...(s.tools?.length ? [{ label: "Tools", value: s.tools.join(", ") }] : []),
    ...(s.effects?.length ? [{ label: "Kinds of action", value: s.effects.join(", ") }] : []),
    ...(s.domains?.length ? [{ label: "Sites", value: s.domains.join(", ") }] : []),
    ...(s.recipients?.length ? [{ label: "Recipients", value: s.recipients.join(", ") }] : []),
    ...(s.maxActions !== undefined ? [{ label: "Most actions", value: String(s.maxActions) }] : []),
    { label: "Irreversible actions", value: String(s.maxIrreversible ?? 0) },
    ...(s.maxSpend !== undefined ? [{ label: "Most spend", value: String(s.maxSpend) }] : []),
    ...(s.expiresAt ? [{ label: "Until", value: s.expiresAt }] : []),
    ...(s.preview ? Object.entries(s.preview).map(([k, v]) => ({ label: `Must show: ${k}`, value: v })) : []),
  ];
}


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
import type { ApprovalOrigin, ApprovalPreview, ApprovalRequest } from "@polpo-ai/core";

const FILE = "intents.json";
const MAX_KEPT = 2000;
export const INTENT_APPROVAL_GATE = "autonomy-intent";

export interface IntentDeps {
  dir(): string;
  requestApproval(opts: {
    gateId: string; gateName: string; payload?: unknown; kind: "intent"; origin: ApprovalOrigin; preview: ApprovalPreview;
    decision: { reason: string; source: string }; answers: Array<"once" | "always" | "edit" | "no">;
  }): Promise<ApprovalRequest | null>;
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
      if (i.status === "active" && i.scope.expiresAt && Date.parse(i.scope.expiresAt) <= now) {
        i.status = "expired"; i.note = "expired"; i.updatedAt = new Date().toISOString();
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
    const children = (args.steps ?? []).slice(0, 20).map((s) => make(s, parent.id));
    // a composite intent covers what its steps cover
    if (children.length) parent.scope = mergeScopes(parent.scope, children.map((c) => c.scope));
    this.load().push(parent, ...children);

    // inside what the agent may already do alone (and nothing irreversible): it starts at once
    if (!parent.standing && !(parent.scope.maxIrreversible ?? 0) && await this.alone(parent, o)) {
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
      answers: ["once", "edit", "no"],
      payload: { kind: "autonomy_intent", intentId: parent.id, steps: children.map((c) => ({ id: c.id, goal: c.goal })) },
    });
    if (!request) {
      parent.status = "rejected"; parent.note = "approvals are not available on this server";
      for (const c of children) c.status = "rejected";
      this.changed(parent, true);
      return { intent: parent, children, problems: [parent.note] };
    }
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
    if (!parent || parent.status !== "proposed") return;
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

  /** The agent's view (intent_list). */
  describe(agent: string, thread: IntentThreadRef | undefined, all = false): string {
    const mine = this.load().filter((i) => i.agent === agent && (i.standing || (thread && i.thread?.kind === thread.kind && i.thread.id === thread.id)) && (all || !INTENT_CLOSED.includes(i.status)) && !i.parentId);
    if (!mine.length) return all ? "No intents here." : "No open intents here. Propose one with intent_propose before a multi-step job with side effects.";
    return mine.map((i) => [intentLine(i), ...this.children(i.id).map((c) => `  - ${intentLine(c)}`)].join("\n")).join("\n");
  }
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


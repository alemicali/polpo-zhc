/**
 * The autonomy service of a .polpo directory (docs/autonomy.md §3–§6): builds the cascade for an
 * agent from the instance settings, its team and its config, decides, logs every decision that is
 * not a plain read, asks a person (an approval of kind "action" with its origin and preview) and
 * waits for the answer, and keeps the "always" answers as action rules per agent.
 *
 * In the server process it is registered by the orchestrator (autonomyFor); task runs in a runner
 * process reach it over the notification socket (autonomy-bridge.ts).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import {
  actionTitle, effectOf, resolveAutonomy, seedRules,
  type AutonomyCall, type AutonomyContext, type AutonomyDecisionRecord, type AutonomyGrant, type AutonomyInput, type AutonomyPolicy,
  type AutonomyResult, type AutonomyRule, type ConnectorToolMeta,
} from "@polpo-ai/core/autonomy";
import { askedForChanges, sameActionTarget } from "@polpo-ai/core/approval-revisions";
import type { AgentConfig, ApprovalAnswer, ApprovalOrigin, ApprovalPreview, ApprovalRequest, Team } from "@polpo-ai/core";
import type { IntentProposeArgs, IntentThreadRef, IntentUpdateArgs } from "@polpo-ai/core/intents";
import { INTENT_APPROVAL_GATE, IntentService } from "./intents.js";

const DIR = "autonomy";
const LOG = "decisions.jsonl";
const ALWAYS = "always.json";
const CONSUMED = "consumed.json";
/** An answer given in a chat is picked up by the agent's next call within this window. */
export const CHAT_ANSWER_WINDOW_MS = 30 * 60_000;
const LOG_MAX_BYTES = 8 * 1024 * 1024;
/** How long a task run waits for a person by default before going on with "pending". */
export const AUTONOMY_ASK_DEFAULT_WAIT_MS = 10 * 60_000;
export const AUTONOMY_ASK_MAX_WAIT_MS = 60 * 60_000;
export const AUTONOMY_APPROVAL_GATE = "autonomy-action";

export interface AutonomyServiceDeps {
  polpoDir: string;
  settings(): { autonomy?: AutonomyPolicy } | undefined;
  agent(name: string): Promise<AgentConfig | undefined>;
  teams(): Promise<Team[]>;
  requestApproval(opts: {
    gateId: string; gateName: string; payload?: unknown; kind: "action" | "intent"; origin: ApprovalOrigin; preview: ApprovalPreview;
    decision: { reason: string; source: string }; answers: ApprovalAnswer[];
    /** Earlier requests this one takes the place of (the version it follows first). */
    replaces?: string[];
  }): Promise<ApprovalRequest | null>;
  /** Take back a request nobody has to answer any more. */
  withdrawApproval?(id: string, o: { reason: string; by?: string; replacedBy?: string }): Promise<unknown>;
  /** Is the task over (done, failed, deleted)? What it still asks cannot run any more. */
  taskOver?(taskId: string): Promise<boolean>;
  getApproval(id: string): Promise<ApprovalRequest | undefined>;
  /** Every request (to find the one a chat call already asked). */
  listApprovals?(): Promise<ApprovalRequest[]>;
  onApprovalResolved(listener: (e: { requestId: string; status: string; resolvedBy?: string }) => void): void;
  emit?(event: "autonomy:decided" | "intent:updated", data: Record<string, unknown>): void;
  /** The thread's ledger (thread state): intents are linked to their conversation. */
  threadEvent?(thread: IntentThreadRef, type: "intent.link" | "intent.progress", payload: Record<string, unknown>, agent: string): Promise<void>;
  /** Poll interval while waiting (tests). */
  pollMs?: number;
}

export interface DecideOptions {
  agent?: string;
  context: AutonomyContext;
  thread?: { kind: "session" | "task"; id: string };
  topicId?: string;
  meta?: ConnectorToolMeta;
  grants?: AutonomyGrant[];
  /** Rules the person set on this thread. */
  threadRules?: AutonomyRule[];
  /** The connector's own tool policy as rules ("ask" on a tool). */
  connectorRules?: AutonomyRule[];
  /** Skip the log (the simulator). */
  dryRun?: boolean;
}

/** A decision, with the intent whose preview the final submit must match (§6.4). */
export type DecideResult = AutonomyResult & {
  intent?: { id: string; goal: string; preview?: Record<string, string> };
  /**
   * The call runs because a person approved the intent it is inside: that approval's request id (the
   * intent's id when they wrote it). A connector whose server asks to confirm the action is answered
   * for them, as after an approval of the single call (src/mcp/elicitation.ts).
   */
  approvalId?: string;
};

export interface AskOptions {
  origin: ApprovalOrigin;
  preview?: Partial<ApprovalPreview>;
  /** Wait for the answer up to this long (0: return at once with pending). */
  waitMs?: number;
}

export type AskOutcome =
  | { status: "approved"; approvalId: string; answer: "once" | "always" | "edit"; editedArgs?: unknown; resolvedBy?: string }
  | { status: "rejected"; approvalId: string; note?: string; resolvedBy?: string; /** The person wants a new version, not a no. */ revise?: boolean }
  | { status: "pending"; approvalId: string }
  | { status: "error"; error: string };

/** What the agent is told when the person did not approve a call. */
export function refusalText(o: { note?: string; resolvedBy?: string; revise?: boolean }, tool = "the tool"): string {
  if (o.revise) return `Not run: the person asks for changes${o.note ? `: "${o.note}"` : ""}. Change it as they say and call ${tool} again: they see the new version and decide. If it is not clear what they want, ask them one short question first.`;
  return `The person said no${o.resolvedBy ? ` (${o.resolvedBy})` : ""}${o.note ? `: ${o.note}` : "."} Do not do it another way.`;
}

/** Asked this soon after another one: calls of the same batch, not a second try. */
const SAME_BATCH_MS = 5_000;
/** After "ask for changes", the tool's next request in the conversation is the new version for this long. */
const REVISE_WINDOW_MS = 24 * 60 * 60_000;

/** A short, safe preview of the arguments (no long blobs). */
export function previewArgs(args: Record<string, unknown> | undefined): Array<{ label: string; value: string }> {
  if (!args) return [];
  const out: Array<{ label: string; value: string }> = [];
  for (const [k, v] of Object.entries(args)) {
    if (out.length >= 12) break;
    if (/password|secret|token|api_?key|otp|cvv|cvc/i.test(k)) { out.push({ label: k, value: "••••" }); continue; }
    const text = typeof v === "string" ? v : JSON.stringify(v);
    if (text === undefined) continue;
    out.push({ label: k, value: text.length > 600 ? `${text.slice(0, 600)}…` : text });
  }
  return out;
}

/** Same arguments (key order does not matter). */
export function sameArgs(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown => Array.isArray(v) ? v.map(norm)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
      : v;
  return JSON.stringify(norm(a ?? {})) === JSON.stringify(norm(b ?? {}));
}

export class AutonomyService {
  private waiters = new Map<string, Set<(status: string, resolvedBy?: string) => void>>();
  private always: Record<string, AutonomyRule[]> | undefined;
  private consumed: string[] | undefined;

  readonly intents: IntentService;

  constructor(private deps: AutonomyServiceDeps) {
    deps.onApprovalResolved((e) => { void this.onResolved(e.requestId, e.status, e.resolvedBy); });
    this.intents = new IntentService({
      dir: () => this.dir(),
      // the plan's title names the agent as people know it (identity.displayName)
      requestApproval: async (opts) => {
        const name = opts.origin?.agent;
        const display = name ? (await deps.agent(name).catch(() => undefined))?.identity?.displayName : undefined;
        if (!name || !display || display === name) return deps.requestApproval(opts);
        const rename = (t: string) => (t.startsWith(`${name} `) ? `${display}${t.slice(name.length)}` : t);
        return deps.requestApproval({ ...opts, gateName: rename(opts.gateName), preview: { ...opts.preview, ...(opts.preview.title ? { title: rename(opts.preview.title) } : {}) } });
      },
      allowsAlone: async (agent, context, probe) => {
        const r = resolveAutonomy({ tool: probe.tool, ...(probe.effect ? { effect: { effect: probe.effect } } : {}) }, await this.inputFor({ agent, context }));
        return r.decision === "auto" || r.decision === "notify";
      },
      ...(deps.withdrawApproval ? { withdrawApproval: (id, o) => deps.withdrawApproval!(id, o) } : {}),
      ...(deps.emit ? { emit: (event, data) => deps.emit!(event, data) } : {}),
      ...(deps.threadEvent ? { threadEvent: deps.threadEvent } : {}),
    });
  }

  private dir(): string {
    const d = join(this.deps.polpoDir, DIR);
    if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  // ── "always" answers: action rules per agent ──

  alwaysRules(agent: string): AutonomyRule[] {
    if (!this.always) {
      try { this.always = JSON.parse(readFileSync(join(this.dir(), ALWAYS), "utf8")); } catch { this.always = {}; }
    }
    return this.always?.[agent] ?? [];
  }

  private saveAlways(): void {
    const file = join(this.dir(), ALWAYS);
    writeFileSync(`${file}.tmp`, JSON.stringify(this.always ?? {}, null, 2), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  addAlways(agent: string, rule: AutonomyRule): void {
    this.alwaysRules(agent);
    const list = (this.always![agent] ??= []);
    const i = list.findIndex((r) => r.id === rule.id);
    if (i >= 0) list[i] = rule; else list.push(rule);
    this.saveAlways();
  }

  removeAlways(agent: string, id: string): boolean {
    const list = this.alwaysRules(agent);
    const next = list.filter((r) => r.id !== id);
    if (next.length === list.length) return false;
    this.always![agent] = next;
    this.saveAlways();
    return true;
  }

  // ── answers given in a chat ──

  private consumedIds(): string[] {
    if (!this.consumed) {
      try { this.consumed = JSON.parse(readFileSync(join(this.dir(), CONSUMED), "utf8")); } catch { this.consumed = []; }
      if (!Array.isArray(this.consumed)) this.consumed = [];
    }
    return this.consumed!;
  }

  /** The answer of a chat request was used (the call ran, or was refused): it is not used again. */
  consume(approvalId: string): void {
    const ids = this.consumedIds();
    if (ids.includes(approvalId)) return;
    ids.push(approvalId);
    if (ids.length > 500) ids.splice(0, ids.length - 500);
    try {
      const file = join(this.dir(), CONSUMED);
      writeFileSync(`${file}.tmp`, JSON.stringify(ids), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch { /* at worst the person is asked again */ }
  }

  /**
   * The request a chat already made for this call (same session, tool and arguments): still waiting,
   * or answered within CHAT_ANSWER_WINDOW_MS and not used yet. Newest first.
   */
  async findChatRequest(sessionId: string, tool: string, args: Record<string, unknown>): Promise<ApprovalRequest | undefined> {
    if (!this.deps.listApprovals) return undefined;
    const all = await this.deps.listApprovals().catch(() => [] as ApprovalRequest[]);
    const used = new Set(this.consumedIds());
    const now = Date.now();
    return all
      .filter((r) => r.gateId === AUTONOMY_APPROVAL_GATE && r.kind === "action" && r.origin?.sessionId === sessionId
        && r.preview?.tool === tool && sameArgs(r.preview?.args, args) && !used.has(r.id)
        && (r.status === "pending" || ((r.status === "approved" || r.status === "rejected") && now - Date.parse(r.resolvedAt ?? r.requestedAt) < CHAT_ANSWER_WINDOW_MS)))
      .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt))[0];
  }

  /**
   * The newest approved, unused request for this tool in this chat, whatever its arguments: the
   * model often rewrites the arguments (a message reworded) when it calls again after the answer,
   * and asking again for each rewording loops. The approved arguments are what runs.
   */
  async findApprovedChatRequest(sessionId: string, tool: string): Promise<ApprovalRequest | undefined> {
    if (!this.deps.listApprovals) return undefined;
    const all = await this.deps.listApprovals().catch(() => [] as ApprovalRequest[]);
    const used = new Set(this.consumedIds());
    const now = Date.now();
    return all
      .filter((r) => r.gateId === AUTONOMY_APPROVAL_GATE && r.kind === "action" && r.origin?.sessionId === sessionId
        && r.preview?.tool === tool && r.status === "approved" && !used.has(r.id)
        && now - Date.parse(r.resolvedAt ?? r.requestedAt) < CHAT_ANSWER_WINDOW_MS)
      .sort((a, b) => Date.parse(b.resolvedAt ?? b.requestedAt) - Date.parse(a.resolvedAt ?? a.requestedAt))[0];
  }

  /** The person allowed this tool for the agent from now on ("always"). */
  alwaysAllows(agent: string | undefined, tool: string): boolean {
    if (!agent) return false;
    return this.alwaysRules(agent).some((r) => r.decision === "auto" && Array.isArray(r.match?.tools) && r.match.tools.includes(tool));
  }

  // ── the cascade ──

  async inputFor(o: DecideOptions): Promise<AutonomyInput> {
    const agent = o.agent ? await this.deps.agent(o.agent).catch(() => undefined) : undefined;
    const team = o.agent ? (await this.deps.teams().catch(() => [])).find((t) => t.agents?.some((a) => a.name === o.agent)) : undefined;
    return {
      context: o.context,
      ...(this.deps.settings()?.autonomy ? { instance: this.deps.settings()!.autonomy! } : {}),
      ...(team && this.deps.settings()?.autonomy?.teams?.[team.name] ? { team: this.deps.settings()!.autonomy!.teams![team.name] } : {}),
      ...(agent?.autonomy ? { agent: agent.autonomy } : {}),
      ...(o.threadRules?.length ? { thread: o.threadRules } : {}),
      ...(o.connectorRules?.length ? { connector: o.connectorRules } : {}),
      ...(o.topicId ? { topicId: o.topicId } : {}),
      ...(o.agent && this.alwaysRules(o.agent).length ? { action: this.alwaysRules(o.agent) } : {}),
      ...(o.grants?.length ? { grants: o.grants } : {}),
      seeded: seedRules(),
    };
  }

  async decide(call: AutonomyCall, o: DecideOptions): Promise<DecideResult> {
    // the thread's intents: inside one it runs (counted); outside one in the same family it asks
    const check = this.intents.check(o.agent, o.thread, { tool: call.tool, ...(call.args ? { args: call.args } : {}), ...(call.effect ? { effect: call.effect } : {}), ...(call.domain ? { domain: call.domain } : {}), ...(call.amount !== undefined ? { amount: call.amount } : {}) });
    const input = await this.inputFor({
      ...o,
      ...(check.grants.length ? { grants: [...check.grants, ...(o.grants ?? [])] } : {}),
      ...(check.deviations.length && !this.alwaysAllows(o.agent, call.tool) ? { threadRules: [...(o.threadRules ?? []), ...check.deviations] } : {}),
    });
    const result: DecideResult = resolveAutonomy(call, input, o.meta);
    // it asks anyway (the level, a hard limit): say it is because it left the intent
    const dev = this.alwaysAllows(o.agent, call.tool) ? undefined : check.deviations[0];
    if (dev && result.decision === "ask" && !result.source.ruleId?.startsWith("intent-deviated:")) {
      result.reason = dev.note ?? result.reason;
      result.source = { layer: "thread", ruleId: dev.id };
    }
    const inside = check.inside[0];
    if (inside && call.domain && inside.intent.scope.preview && (result.decision === "auto" || result.decision === "notify")) {
      result.intent = { id: inside.intent.id, goal: inside.intent.goal, preview: inside.intent.scope.preview };
    }
    // resolvedBy: a person said yes (an intent that started by itself has none)
    if (inside?.intent.resolvedBy && result.source.layer === "intent" && (result.decision === "auto" || result.decision === "notify")) {
      result.approvalId = inside.intent.approvalId ?? inside.intent.id;
    }
    if (!o.dryRun) {
      if (inside && result.source.layer === "intent") this.intents.counted(inside.intent, { irreversible: inside.irreversible, ...(call.amount !== undefined ? { amount: call.amount } : {}) });
      if (result.source.ruleId?.startsWith("intent-deviated:")) this.intents.deviate(result.source.ruleId.slice("intent-deviated:".length), result.reason);
    }
    if (!o.dryRun && result.effect.effect !== "read") {
      this.log({
        agent: o.agent, context: o.context, ...(o.thread ? { thread: o.thread } : {}), tool: call.tool,
        effect: result.effect.effect, decision: result.decision, reason: result.reason,
        source: `${result.source.layer}${result.source.ruleId ? `:${result.source.ruleId}` : ""}`, level: result.level,
        outcome: result.decision === "deny" ? "refused" : result.decision === "ask" ? "asked" : "ran",
      });
    }
    return result;
  }

  // ── the agent's intent tools (intent_propose, intent_update, intent_list) ──

  async intentTool(name: string, args: Record<string, unknown>, o: { agent: string; context: AutonomyContext; thread?: IntentThreadRef; origin: ApprovalOrigin }): Promise<string> {
    if (name === "intent_list") {
      const waiting = await this.waitingActions(o.agent, o.thread);
      return [this.intents.describe(o.agent, o.thread, args?.all === true),
        ...(waiting.length ? [`Single actions waiting for the person:\n${waiting.map((r) => `- ${r.id}: ${r.preview?.title ?? r.gateName}`).join("\n")}`] : [])].join("\n");
    }
    if (name === "intent_update") {
      // a single action still waiting, by its request id: the agent takes it back
      if (args?.status === "revoked" && typeof args.id === "string" && !this.intents.get(args.id)) {
        const mine = (await this.waitingActions(o.agent, o.thread)).find((r) => r.id === args.id);
        if (mine) {
          await this.deps.withdrawApproval?.(mine.id, { reason: "it is no longer needed", by: o.agent });
          return `Taken back: ${mine.preview?.title ?? mine.gateName} (request ${mine.id}). The person no longer sees it.`;
        }
      }
      const r = this.intents.update(args as unknown as IntentUpdateArgs, { agent: o.agent });
      return r.error ? `Error: ${r.error}` : `Updated: ${this.intents.describe(o.agent, o.thread, true).split("\n").find((l) => l.includes(r.intent!.id)) ?? r.intent!.id}`;
    }
    if (name !== "intent_propose") return `Error: unknown intent tool ${name}`;
    const r = await this.intents.propose(args as unknown as IntentProposeArgs, o);
    if (r.problems?.length) return `Error: the intent is not valid: ${r.problems.join("; ")}`;
    if (r.intent.status === "active") return `Intent ${r.intent.id} is active (your autonomy already allows everything in it): go on. Report progress with intent_update, and close it with status completed when done.`;
    const version = args.replaces === undefined || (Array.isArray(args.replaces) && args.replaces.length) ? (await this.deps.getApproval(r.intent.approvalId ?? "").catch(() => undefined))?.preview?.revision?.number : undefined;
    return `Intent ${r.intent.id} is proposed${version ? ` as version ${version} (the earlier one is withdrawn)` : ""}: the person sees it${o.context === "chat" ? " as a card in this chat" : " in their Approvals"} (request ${r.intent.approvalId}). `
      + (o.context === "chat" ? "Stop here and wait: when they answer, this conversation goes on by itself." : "Go on with what does not need it; its calls run once it is approved.");
  }

  // ── the log ──

  log(rec: Omit<AutonomyDecisionRecord, "id" | "ts"> & { agent?: string }): AutonomyDecisionRecord {
    const full: AutonomyDecisionRecord = { id: nanoid(10), ts: new Date().toISOString(), ...rec } as AutonomyDecisionRecord;
    const file = join(this.dir(), LOG);
    try {
      if (existsSync(file) && statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`);
      appendFileSync(file, `${JSON.stringify(full)}\n`, { mode: 0o600 });
    } catch { /* the log never blocks an action */ }
    // the bus hears what a person may want to know about, not every allowed call
    if (full.decision !== "auto") this.deps.emit?.("autonomy:decided", {
      ...(full.agent ? { agent: full.agent } : {}), tool: full.tool, decision: full.decision, reason: full.reason, source: full.source, context: full.context,
      ...(full.thread?.kind === "session" ? { sessionId: full.thread.id } : {}), ...(full.thread?.kind === "task" ? { taskId: full.thread.id } : {}),
      ...(full.approvalId ? { approvalId: full.approvalId } : {}),
    });
    return full;
  }

  /** Newest first, filtered. */
  decisions(filter: { agent?: string; decision?: string; tool?: string; sessionId?: string; taskId?: string; limit?: number } = {}): AutonomyDecisionRecord[] {
    const out: AutonomyDecisionRecord[] = [];
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
    for (const name of [LOG, `${LOG}.1`]) {
      let lines: string[];
      try { lines = readFileSync(join(this.dir(), name), "utf8").split("\n"); } catch { continue; }
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        if (!lines[i]) continue;
        let r: AutonomyDecisionRecord;
        try { r = JSON.parse(lines[i]); } catch { continue; }
        if (filter.agent && r.agent !== filter.agent) continue;
        if (filter.decision && r.decision !== filter.decision) continue;
        if (filter.tool && r.tool !== filter.tool) continue;
        if (filter.sessionId && !(r.thread?.kind === "session" && r.thread.id === filter.sessionId)) continue;
        if (filter.taskId && !(r.thread?.kind === "task" && r.thread.id === filter.taskId)) continue;
        out.push(r);
      }
      if (out.length >= limit) break;
    }
    return out;
  }

  // ── asking a person ──

  private inThread(r: ApprovalRequest, agent: string | undefined, thread: { sessionId?: string; taskId?: string }): boolean {
    return (r.origin?.agent ?? undefined) === agent && (thread.sessionId ? r.origin?.sessionId === thread.sessionId : !!thread.taskId && r.origin?.taskId === thread.taskId);
  }

  /** The agent's single actions still waiting for the person in this conversation, oldest first. */
  async waitingActions(agent: string | undefined, thread: IntentThreadRef | undefined): Promise<ApprovalRequest[]> {
    if (!thread || !this.deps.listApprovals) return [];
    const at = thread.kind === "session" ? { sessionId: thread.id } : { taskId: thread.id };
    return (await this.deps.listApprovals().catch(() => [] as ApprovalRequest[]))
      .filter((r) => r.gateId === AUTONOMY_APPROVAL_GATE && r.status === "pending" && this.inThread(r, agent, at));
  }

  /**
   * The requests a new one of the same tool takes the place of, the version it follows first: the
   * one the person asked to change, and in a chat (where the agent stops after asking) an earlier
   * one still waiting about the same thing — same recipient, listing, file…
   */
  private async replacedBy(call: AutonomyCall, agent: string | undefined, origin: ApprovalOrigin): Promise<string[]> {
    if (!this.deps.listApprovals || !(origin.sessionId || origin.taskId)) return [];
    const now = Date.now();
    const mine = (await this.deps.listApprovals().catch(() => [] as ApprovalRequest[]))
      .filter((r) => r.gateId === AUTONOMY_APPROVAL_GATE && r.preview?.tool === call.tool && this.inThread(r, agent, origin))
      .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
    const followed = new Set(mine.map((r) => r.preview?.revision?.previousId));
    const revise = mine.filter((r) => askedForChanges(r) && !followed.has(r.id) && now - Date.parse(r.resolvedAt ?? r.requestedAt) < REVISE_WINDOW_MS);
    // several to change at once: the one about the same thing, else the last
    const changed = revise.find((r) => sameActionTarget(r.preview?.args, call.args)) ?? revise[0];
    const waiting = origin.sessionId ? mine.filter((r) => r.status === "pending" && now - Date.parse(r.requestedAt) > SAME_BATCH_MS && sameActionTarget(r.preview?.args, call.args)) : [];
    return [...(changed ? [changed.id] : []), ...waiting.map((r) => r.id)];
  }

  /** A conversation or task is over: what it still asked is taken back. */
  async closeThread(thread: IntentThreadRef, reason: string): Promise<void> {
    this.intents.closeThread(thread, reason);
    const at = thread.kind === "session" ? "sessionId" : "taskId";
    for (const r of await this.deps.listApprovals?.().catch(() => [] as ApprovalRequest[]) ?? []) {
      if (r.status === "pending" && (r.gateId === AUTONOMY_APPROVAL_GATE || r.gateId === INTENT_APPROVAL_GATE) && r.origin?.[at] === thread.id) {
        await this.deps.withdrawApproval?.(r.id, { reason, by: "system" });
      }
    }
  }

  /** Take back the requests nobody has to answer any more: plans closed or expired, tasks that are over. */
  async sweep(): Promise<void> {
    if (!this.deps.listApprovals || !this.deps.withdrawApproval) return;
    this.intents.list({ status: "proposed" });
    for (const r of await this.deps.listApprovals().catch(() => [] as ApprovalRequest[])) {
      if (r.status !== "pending") continue;
      if (r.gateId === INTENT_APPROVAL_GATE) {
        const id = (r.payload as { intentId?: string } | null)?.intentId;
        const intent = id ? this.intents.get(id) : undefined;
        // (a request just made: its plan is written right after it)
        if ((!intent || intent.status !== "proposed") && Date.now() - Date.parse(r.requestedAt) > 60_000) {
          await this.deps.withdrawApproval(r.id, { reason: intent?.note ?? "the plan is no longer there", by: "system" });
          continue;
        }
      } else if (r.gateId !== AUTONOMY_APPROVAL_GATE) continue;
      const taskId = r.origin?.sessionId ? undefined : r.origin?.taskId;
      if (taskId && await this.deps.taskOver?.(taskId).catch(() => false)) await this.closeThread({ kind: "task", id: taskId }, "the task is over");
    }
  }

  async ask(call: AutonomyCall, result: AutonomyResult, o: AskOptions & { agent?: string }): Promise<AskOutcome> {
    const effect = result.effect ?? effectOf(call.tool);
    // the agents' display names (identity.displayName), never their technical names
    const names = new Map<string, string>();
    const label = (name: string): string => names.get(name) ?? name;
    for (const n of new Set([o.agent, typeof call.args?.agent === "string" ? call.args.agent : undefined].filter((x): x is string => !!x))) {
      const a = await this.deps.agent(n).catch(() => undefined);
      if (a?.identity?.displayName) names.set(n, a.identity.displayName);
    }
    const title = o.preview?.title ?? actionTitle(o.agent ? label(o.agent) : undefined, call.tool, call.args, label);
    const replaces = await this.replacedBy(call, o.agent, o.origin);
    const request = await this.deps.requestApproval({
      gateId: AUTONOMY_APPROVAL_GATE,
      gateName: title.slice(0, 200),
      kind: "action",
      origin: { ...o.origin, ...(o.agent ? { agent: o.agent } : {}) },
      preview: {
        title: title.slice(0, 200),
        ...(o.preview?.summary ? { summary: o.preview.summary.slice(0, 1000) } : {}),
        tool: call.tool,
        args: call.args ?? {},
        fields: o.preview?.fields ?? previewArgs(call.args),
        ...(o.preview?.media?.length ? { media: o.preview.media.slice(0, 8) } : {}),
      },
      decision: { reason: result.reason, source: `${result.source.layer}${result.source.ruleId ? `:${result.source.ruleId}` : ""}` },
      answers: ["once", "always", "edit", "revise", "no"],
      payload: { kind: "autonomy_action", tool: call.tool, effect: effect.effect, agent: o.agent, level: result.level },
      ...(replaces.length ? { replaces } : {}),
    });
    if (!request) return { status: "error", error: "approvals are not available on this server" };
    return this.settle(request.id, Math.min(Math.max(o.waitMs ?? 0, 0), AUTONOMY_ASK_MAX_WAIT_MS));
  }

  /** The answer to a request, waiting up to `waitMs`. */
  async settle(approvalId: string, waitMs: number): Promise<AskOutcome> {
    let current = await this.deps.getApproval(approvalId).catch(() => undefined);
    if (!current) return { status: "error", error: `no approval ${approvalId}` };
    if (current.status === "pending" && waitMs > 0) {
      await this.waitFor(approvalId, waitMs);
      current = (await this.deps.getApproval(approvalId).catch(() => undefined)) ?? current;
    }
    if (current.status === "pending") return { status: "pending", approvalId };
    if (current.status !== "approved") {
      return { status: "rejected", approvalId, ...(askedForChanges(current) ? { revise: true } : {}), ...(current.note ? { note: current.note } : {}), ...(current.resolvedBy ? { resolvedBy: current.resolvedBy } : {}) };
    }
    const answer = current.resolution?.answer === "always" || current.resolution?.answer === "edit" ? current.resolution.answer : "once";
    return {
      status: "approved", approvalId, answer,
      ...(answer === "edit" && current.resolution?.editedArgs !== undefined ? { editedArgs: current.resolution.editedArgs } : {}),
      ...(current.resolvedBy ? { resolvedBy: current.resolvedBy } : {}),
    };
  }

  private async onResolved(requestId: string, status: string, resolvedBy?: string): Promise<void> {
    const req = await this.deps.getApproval(requestId).catch(() => undefined);
    // taken back: whoever was waiting for the answer goes on, nobody answered
    if (status === "withdrawn") {
      const waiting = this.waiters.get(requestId);
      if (waiting) for (const w of [...waiting]) w(status, resolvedBy);
      return;
    }
    if (req?.gateId === INTENT_APPROVAL_GATE) {
      this.intents.resolved(req);
      const waiting = this.waiters.get(requestId);
      if (waiting) for (const w of [...waiting]) w(status, resolvedBy);
      return;
    }
    if (req?.gateId === AUTONOMY_APPROVAL_GATE && req.kind === "action" && status === "approved" && req.resolution?.answer === "always" && req.origin?.agent && req.preview?.tool) {
      this.addAlways(req.origin.agent, {
        id: `always-${req.id}`, match: { tools: [req.preview.tool] }, decision: "auto",
        note: `Always allowed by ${resolvedBy ?? "a person"} on ${new Date().toISOString().slice(0, 10)}`,
      });
    }
    if (req?.gateId === AUTONOMY_APPROVAL_GATE) {
      this.log({
        agent: req.origin?.agent, context: (req.origin?.context as AutonomyContext) ?? "task",
        ...(req.origin?.sessionId ? { thread: { kind: "session" as const, id: req.origin.sessionId } } : req.origin?.taskId ? { thread: { kind: "task" as const, id: req.origin.taskId } } : {}),
        tool: req.preview?.tool ?? "?", effect: ((req.payload as { effect?: string } | null)?.effect ?? "execute") as AutonomyDecisionRecord["effect"],
        decision: "ask", reason: `answered ${req.resolution?.answer ?? status} by ${resolvedBy ?? "a person"}`, source: "person",
        level: ((req.payload as { level?: string } | null)?.level ?? "L2") as AutonomyDecisionRecord["level"], approvalId: req.id,
        outcome: status === "approved" ? "approved" : status === "timeout" ? "timeout" : "rejected",
      });
    }
    const waiting = this.waiters.get(requestId);
    if (waiting) for (const w of [...waiting]) w(status, resolvedBy);
  }

  private waitFor(approvalId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        this.waiters.get(approvalId)?.delete(listener);
        resolve();
      };
      const listener = () => finish();
      let set = this.waiters.get(approvalId);
      if (!set) { set = new Set(); this.waiters.set(approvalId, set); }
      set.add(listener);
      const timer = setTimeout(finish, Math.max(0, ms));
      const poll = setInterval(() => {
        void this.deps.getApproval(approvalId).then((r) => { if (r && r.status !== "pending") finish(); }).catch(() => undefined);
      }, this.deps.pollMs ?? 3_000);
      timer.unref?.();
      poll.unref?.();
    });
  }
}

const services = new Map<string, AutonomyService>();
export function registerAutonomy(polpoDir: string, service: AutonomyService): () => void {
  services.set(polpoDir, service);
  return () => { if (services.get(polpoDir) === service) services.delete(polpoDir); };
}
export function autonomyFor(polpoDir: string | undefined): AutonomyService | undefined {
  return polpoDir ? services.get(polpoDir) : undefined;
}

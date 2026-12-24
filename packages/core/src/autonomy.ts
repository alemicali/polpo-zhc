/**
 * Autonomy: what an agent may do on its own, what it asks a person first, what it never does
 * (docs/autonomy.md §1–§3). Pure: no I/O, used by the gate in every engine, the chat loop, the
 * simulator and the UI.
 *
 * effect of the call  ×  level of the agent in this context  →  auto | notify | ask | deny
 *
 * Cascade: instance → team → agent → skill → context → thread/topic → intent → action. Ceilings
 * only lower, a deny from any layer wins, the most specific rule decides, an intent or an "always"
 * answer raises up to the ceiling, never above. Every result says why and where it comes from.
 */

export type Effect = "read" | "write_local" | "communicate" | "publish" | "spend" | "delete" | "credential" | "execute";
export const EFFECTS: readonly Effect[] = ["read", "write_local", "communicate", "publish", "spend", "delete", "credential", "execute"];
export type Audience = "self" | "known" | "new" | "public";
export type Reversible = "yes" | "no" | "window";
export type AutonomyDecisionKind = "auto" | "notify" | "ask" | "deny";
export const AUTONOMY_DECISIONS: readonly AutonomyDecisionKind[] = ["auto", "notify", "ask", "deny"];
export type AutonomyLevel = "L0" | "L1" | "L2" | "L3" | "L4";
export const AUTONOMY_LEVELS: readonly AutonomyLevel[] = ["L0", "L1", "L2", "L3", "L4"];
/** Who the agent is acting for in this call. */
export type AutonomyContext = "chat" | "task" | "endpoint" | "channel_peer";
export const AUTONOMY_CONTEXTS: readonly AutonomyContext[] = ["chat", "task", "endpoint", "channel_peer"];

export const LEVEL_NAMES: Record<AutonomyLevel, string> = {
  L0: "Observer", L1: "Assistant", L2: "Operator", L3: "Delegate", L4: "Autonomous",
};

export interface ToolEffect {
  effect: Effect;
  reversible?: Reversible;
  /** Who sees the result (communicate / publish). */
  audience?: Audience;
  /** The call can move money. */
  amount?: boolean;
}

export interface AutonomyRuleMatch {
  /** Tool names, with * globs ("mcp__gmail-personale__send*", "whatsapp_*"). */
  tools?: string[];
  effect?: Effect[];
  /** A connector id (its tools: mcp__<id>__*). */
  connector?: string;
  audience?: Audience[];
  /** Only when the call moves more than this amount. */
  amountOver?: number;
  context?: AutonomyContext[];
  /** Only in this thread topic (thread rules). */
  topic?: string;
  /** Local hours, "HH:MM-HH:MM" (overnight ranges allowed). */
  hours?: string;
}

export interface AutonomyRule {
  id: string;
  match: AutonomyRuleMatch;
  decision: AutonomyDecisionKind;
  note?: string;
}

/** The autonomy settings of one layer (instance, team, agent). */
export interface AutonomyPolicy {
  /** The highest level anyone below may use. */
  ceiling?: AutonomyLevel;
  /** Instance only: the highest level when acting for people who are not the owner (endpoint
   *  users, unknown channel peers), for anything but reading. Not set: no extra cap (today). */
  untrustedCeiling?: AutonomyLevel;
  /** Instance only: each team's ceiling and rules, by team name. */
  teams?: Record<string, AutonomyPolicy>;
  /** Agents only: the level, the same everywhere or per context. */
  level?: AutonomyLevel | Partial<Record<AutonomyContext, AutonomyLevel>>;
  rules?: AutonomyRule[];
}

export type AutonomyLayer = "hard" | "seeded" | "instance" | "team" | "agent" | "connector" | "skill" | "context" | "thread" | "topic" | "intent" | "action" | "level";

export interface AutonomyCall {
  tool: string;
  args?: Record<string, unknown>;
  /** Defaults to effectOf(tool). */
  effect?: ToolEffect;
  /** The call's amount (spend), in the card's currency. */
  amount?: number;
  /** Overrides the effect's audience when resolved per call. */
  audience?: Audience;
  /** The browser page's domain (a classified click, §6.4). */
  domain?: string;
}

/** An approved intent covering some calls (§5): the gate passes it when the call is inside. */
export interface AutonomyGrant {
  id: string;
  /** Raises to this decision (auto or notify). */
  decision: "auto" | "notify";
  tools?: string[];
  effects?: Effect[];
  source: "intent" | "action";
  /** An intent that includes irreversible actions: it also covers what would ask as irreversible. */
  hard?: boolean;
}

export interface AutonomyInput {
  context: AutonomyContext;
  instance?: AutonomyPolicy;
  team?: AutonomyPolicy;
  agent?: AutonomyPolicy;
  /** Rules from the skills the agent uses (they only tighten). */
  skills?: AutonomyRule[];
  /** Rules from the connector's own tool policy ("ask" on a tool): they only tighten. */
  connector?: AutonomyRule[];
  /** Rules the person set on this thread / its topics (they only tighten). */
  thread?: AutonomyRule[];
  topicId?: string;
  /** "Always for this" answers: action-layer rules. */
  action?: AutonomyRule[];
  /** Approved intents of this thread. */
  grants?: AutonomyGrant[];
  /** Default rules that reproduce today's behaviour (seedRules()); pass [] to drop them. */
  seeded?: AutonomyRule[];
  /** For rules with hours (tests). */
  now?: Date;
}

export interface AutonomyResult {
  decision: AutonomyDecisionKind;
  /** One line, for the card, the log and the agent. */
  reason: string;
  /** Where it comes from: layer, and the rule id when a rule decided. */
  source: { layer: AutonomyLayer; ruleId?: string };
  level: AutonomyLevel;
  ceiling?: AutonomyLevel;
  effect: ToolEffect;
}

// ── Level table (§2) ────────────────────────────────────────────────────

type Row = Record<AutonomyLevel, AutonomyDecisionKind>;
const row = (l0: AutonomyDecisionKind, l1: AutonomyDecisionKind, l2: AutonomyDecisionKind, l3: AutonomyDecisionKind, l4: AutonomyDecisionKind): Row =>
  ({ L0: l0, L1: l1, L2: l2, L3: l3, L4: l4 });

export const LEVEL_TABLE: Record<string, Row> = {
  read: row("auto", "auto", "auto", "auto", "auto"),
  write_local: row("deny", "auto", "auto", "auto", "auto"),
  execute: row("deny", "ask", "auto", "auto", "auto"),
  "communicate:known": row("deny", "ask", "ask", "auto", "auto"),
  "communicate:new": row("deny", "ask", "ask", "ask", "notify"),
  publish: row("deny", "ask", "ask", "ask", "notify"),
  delete: row("deny", "ask", "ask", "ask", "ask"),
  spend: row("deny", "deny", "ask", "ask", "ask"),
  credential: row("deny", "deny", "ask", "ask", "ask"),
};

export function tableRowKey(e: ToolEffect): string {
  if (e.effect === "communicate") return e.audience === "known" || e.audience === "self" ? "communicate:known" : "communicate:new";
  if (e.reversible === "no" && e.effect !== "spend" && e.effect !== "credential" && e.effect !== "read") return "delete";
  return e.effect;
}

export function levelDecision(level: AutonomyLevel, e: ToolEffect): AutonomyDecisionKind {
  return LEVEL_TABLE[tableRowKey(e)]?.[level] ?? "ask";
}

/** Defaults when an agent sets no level. */
export const DEFAULT_LEVELS: Record<AutonomyContext, AutonomyLevel> = { chat: "L2", task: "L3", endpoint: "L1", channel_peer: "L1" };

// ── Effects of tools (§1) ───────────────────────────────────────────────

const E = (effect: Effect, extra: Partial<ToolEffect> = {}): ToolEffect => ({ effect, ...extra });

/** Polpo's own tools. Globs; the first match wins (keep specific names before wide globs). */
export const NATIVE_TOOL_EFFECTS: Array<[string, ToolEffect]> = [
  // messages to people
  ["whatsapp_send", E("communicate", { reversible: "no", audience: "new" })],
  ["whatsapp_send_file", E("communicate", { reversible: "no", audience: "new" })],
  ["whatsapp_react", E("communicate", { reversible: "yes", audience: "known" })],
  ["email_send", E("communicate", { reversible: "no", audience: "new" })],
  ["email_reply", E("communicate", { reversible: "no", audience: "known" })],
  ["telegram_send", E("communicate", { reversible: "no", audience: "new" })],
  ["send_message", E("communicate", { reversible: "no", audience: "known" })],
  ["send_notification", E("communicate", { reversible: "no", audience: "self" })],
  ["schedule_check", E("write_local")],
  ["phone_call", E("communicate", { reversible: "no", audience: "new" })],
  ["sms_send", E("communicate", { reversible: "no", audience: "new" })],
  // money and credentials
  ["browser_autofill", E("spend", { amount: true, reversible: "no" })],
  ["report_cost", E("write_local")],
  ["vault_create_login", E("credential", { reversible: "window" })],
  ["vault_get", E("read")],
  ["vault_list", E("read")],
  ["run_with_vault", E("execute")],
  // code and commands
  ["bash", E("execute")],
  ["exec", E("execute")],
  // files and workspace
  ["read", E("read")], ["glob", E("read")], ["grep", E("read")], ["ls", E("read")],
  ["write", E("write_local")], ["edit", E("write_local")], ["multi_edit", E("write_local")],
  ["register_outcome", E("write_local")],
  ["http_fetch", E("read")], ["http_download", E("write_local")],
  ["web_search", E("read")], ["web_fetch", E("read")],
  // browser: navigation and typing are local; irreversible clicks are classified per call (§6.4)
  ["browser_*", E("write_local", { reversible: "window" })],
  // polpo state
  ["thread_update", E("write_local")], ["set_session_title", E("write_local")],
  ["memory_*", E("write_local")], ["skill_*", E("write_local")],
  ["intent_*", E("write_local")], ["ask_user", E("read")], ["ask_agent", E("read")],
  ["message_agent", E("communicate", { reversible: "no", audience: "self" })],
  ["decide", E("read")],
  ["image_*", E("write_local")], ["video_*", E("write_local")], ["audio_*", E("write_local")],
  ["pdf_*", E("write_local")], ["docx_*", E("write_local")], ["excel_*", E("write_local")],
  ["*_list", E("read")], ["*_get", E("read")], ["*_read", E("read")], ["*_search", E("read")], ["list_*", E("read")], ["get_*", E("read")],
  ["*_delete", E("delete", { reversible: "no" })], ["delete_*", E("delete", { reversible: "no" })],
];

/** Verbs in connector (and unknown) tool names, from the most consequential. */
const NAME_EFFECTS: Array<[RegExp, ToolEffect]> = [
  [/(^|_|-)(pay|charge|transfer|purchase|buy|checkout|refund|payout|withdraw)(_|-|$)/, E("spend", { amount: true, reversible: "no" })],
  [/(^|_|-)(delete|remove|destroy|purge|trash|erase|drop|cancel|unpublish|archive)(_|-|$)/, E("delete", { reversible: "no" })],
  [/(^|_|-)(publish|post|tweet|share|list_item|create_listing|go_live|release|deploy)(_|-|$)/, E("publish", { reversible: "window", audience: "public" })],
  [/(^|_|-)(send|reply|forward|message|email|sms|call|invite|notify|comment|dm)(_|-|$)/, E("communicate", { reversible: "no", audience: "new" })],
  [/(^|_|-)(password|credential|token|secret|apikey|api_key|oauth)(_|-|$)/, E("credential", { reversible: "window" })],
  [/(^|_|-)(get|list|read|search|find|fetch|query|show|describe|lookup|view|count|download|export|status|whoami|me)(_|-|$)/, E("read")],
];

export interface ConnectorToolMeta {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  /** Hosted MCP servers: the call needs a person's approval. */
  requiresApproval?: boolean;
}

function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}
const globCache = new Map<string, RegExp>();
export function globMatch(glob: string, name: string): boolean {
  if (glob === name) return true;
  if (!glob.includes("*")) return false;
  let re = globCache.get(glob);
  if (!re) { re = globToRegExp(glob); if (globCache.size < 2000) globCache.set(glob, re); }
  return re.test(name);
}

/** mcp__<connector>__<tool> → { connector, tool }. */
export function splitConnectorTool(name: string): { connector: string; tool: string } | undefined {
  const m = /^mcp__([^_](?:.*?[^_])?)__(.+)$/.exec(name);
  return m ? { connector: m[1], tool: m[2] } : undefined;
}

/** The effect of a tool: Polpo's table, MCP annotations, then verbs in its name. Unknown writes are `execute`. */
export function effectOf(tool: string, meta?: ConnectorToolMeta): ToolEffect {
  const conn = splitConnectorTool(tool);
  if (!conn) {
    for (const [glob, eff] of NATIVE_TOOL_EFFECTS) if (globMatch(glob, tool)) return eff;
  }
  if (meta?.requiresApproval) return E("delete", { reversible: "no" });
  if (meta?.readOnlyHint) return E("read");
  const bare = (conn?.tool ?? tool).toLowerCase();
  for (const [re, eff] of NAME_EFFECTS) {
    if (re.test(bare)) {
      if (meta?.destructiveHint && eff.effect === "read") break;
      return eff;
    }
  }
  if (meta?.destructiveHint) return E("delete", { reversible: "no" });
  return conn ? E("execute") : E("write_local");
}

// ── Defaults that reproduce today (§3, Defaults) ───────────────────────

/**
 * Messages to people that a chat shows as a preview (the person sends them): the built-in rule
 * seed-chat-message-preview, and the single list every chat surface reads (Polpo's chat, agent
 * chats, CLI and harness chats).
 */
export const CHAT_PREVIEW_TOOLS: readonly string[] = ["whatsapp_send", "whatsapp_send_file", "email_send"];

/**
 * Tools that write on Telegram. To the chat the turn came from, or to the owner's own chat, they are
 * the agent's answer; to anybody else a chat asks first (seed-chat-telegram-others). Who receives is
 * read per call (audience "self" or "known", src/autonomy/chat-target.ts).
 */
export const CHAT_TELEGRAM_TOOLS: readonly string[] = ["send_message", "schedule_check", "telegram_*"];

/** Today's rules as data. Shown in the UI as "built-in", removable by adding a rule above them. */
export function seedRules(): AutonomyRule[] {
  return [
    { id: "seed-chat-message-preview", match: { tools: [...CHAT_PREVIEW_TOOLS], context: ["chat", "endpoint", "channel_peer"] }, decision: "ask",
      note: "A message to a person from a chat is shown as a preview: the person sends it." },
    { id: "seed-chat-telegram-others", match: { tools: [...CHAT_TELEGRAM_TOOLS], effect: ["communicate"], audience: ["known", "new"], context: ["chat", "endpoint", "channel_peer"] }, decision: "ask",
      note: "A Telegram message to someone else (a group, a person) waits for your OK." },
    { id: "seed-hosted-mcp-approval", match: { effect: ["delete"], tools: ["mcp__*"] }, decision: "ask",
      note: "Hosted MCP tools that need approval queue the call until a person approves it." },
    { id: "seed-task-acts-alone", match: { context: ["task"] }, decision: "auto",
      note: "Task runs act alone; approval gates on tasks and card payment rules still apply." },
    { id: "seed-chat-acts", match: { context: ["chat", "endpoint", "channel_peer"] }, decision: "auto",
      note: "Chats act on the tools the agent has; messages to people are previews." },
  ];
}

/** Whether the agent's policy sets a level for this context (one level, or this context's). */
export function hasExplicitLevel(policy: AutonomyPolicy | undefined, context: AutonomyContext): boolean {
  const l = policy?.level;
  if (typeof l === "string") return AUTONOMY_LEVELS.includes(l);
  if (l && typeof l === "object") return !!(l[context] ?? (context === "endpoint" || context === "channel_peer" ? l.chat : undefined));
  return false;
}

/** The "acts alone" built-ins: today's behaviour while nobody chose a level or a ceiling. */
const ACTS_ALONE = new Set(["seed-task-acts-alone", "seed-chat-acts", "seed-chat-telegram-others"]);

/**
 * Rules about a hosted MCP tool's approval flag only apply when the tool says so. The "acts alone"
 * rules step aside as soon as a level is set for the agent in this context or a ceiling applies:
 * from then on the level table decides.
 */
function seededApplies(rule: AutonomyRule, input: AutonomyInput, meta: ConnectorToolMeta | undefined, ceiling: AutonomyLevel | undefined): boolean {
  if (rule.id === "seed-hosted-mcp-approval") return !!meta?.requiresApproval;
  if (ACTS_ALONE.has(rule.id)) return !ceiling && !hasExplicitLevel(input.agent, input.context);
  return true;
}

// ── Matching ────────────────────────────────────────────────────────────

const RANK: Record<AutonomyDecisionKind, number> = { deny: 0, ask: 1, notify: 2, auto: 3 };
/** The stricter of two decisions. */
export function stricter(a: AutonomyDecisionKind, b: AutonomyDecisionKind): AutonomyDecisionKind { return RANK[a] <= RANK[b] ? a : b; }
const levelIdx = (l: AutonomyLevel) => AUTONOMY_LEVELS.indexOf(l);
export function lowerLevel(a: AutonomyLevel, b: AutonomyLevel): AutonomyLevel { return levelIdx(a) <= levelIdx(b) ? a : b; }

function inHours(spec: string, now: Date): boolean {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(spec.trim());
  if (!m) return true;
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  const t = now.getHours() * 60 + now.getMinutes();
  return from <= to ? t >= from && t < to : t >= from || t < to;
}

export function ruleMatches(rule: AutonomyRule, call: AutonomyCall, effect: ToolEffect, input: Pick<AutonomyInput, "context" | "topicId" | "now">): boolean {
  const m = rule.match ?? {};
  if (m.tools?.length && !m.tools.some((g) => globMatch(g, call.tool))) return false;
  if (m.effect?.length && !m.effect.includes(effect.effect)) return false;
  if (m.connector) {
    const c = splitConnectorTool(call.tool);
    if (!c || c.connector !== m.connector) return false;
  }
  if (m.audience?.length && !m.audience.includes(call.audience ?? effect.audience ?? "new")) return false;
  if (typeof m.amountOver === "number" && !(typeof call.amount === "number" && call.amount > m.amountOver)) return false;
  if (m.context?.length && !m.context.includes(input.context)) return false;
  if (m.topic && m.topic !== input.topicId) return false;
  if (m.hours && !inHours(m.hours, input.now ?? new Date())) return false;
  return true;
}

export function agentLevel(policy: AutonomyPolicy | undefined, context: AutonomyContext): AutonomyLevel {
  const l = policy?.level;
  if (typeof l === "string" && AUTONOMY_LEVELS.includes(l)) return l;
  if (l && typeof l === "object") {
    const v = l[context] ?? (context === "endpoint" || context === "channel_peer" ? l.chat : undefined);
    if (v && AUTONOMY_LEVELS.includes(v)) return v;
  }
  return DEFAULT_LEVELS[context];
}

// ── Resolution (§3) ─────────────────────────────────────────────────────

const describe = (e: ToolEffect) => (e.effect === "communicate" ? `a message to ${e.audience === "known" || e.audience === "self" ? "a known contact" : "someone new"}` : e.effect.replace("_", " "));

export function resolveAutonomy(call: AutonomyCall, input: AutonomyInput, meta?: ConnectorToolMeta): AutonomyResult {
  const effect: ToolEffect = { ...(call.effect ?? effectOf(call.tool, meta)), ...(call.audience ? { audience: call.audience } : {}) };
  const ctxCap: AutonomyLevel | undefined = input.context === "endpoint" || input.context === "channel_peer" ? input.instance?.untrustedCeiling : undefined;
  const ceilings = [input.instance?.ceiling, input.team?.ceiling, input.agent?.ceiling, effect.effect === "read" ? undefined : ctxCap]
    .filter((c): c is AutonomyLevel => !!c && AUTONOMY_LEVELS.includes(c));
  const ceiling = ceilings.length ? ceilings.reduce(lowerLevel) : undefined;
  const level = ceiling ? lowerLevel(agentLevel(input.agent, input.context), ceiling) : agentLevel(input.agent, input.context);
  const result = (decision: AutonomyDecisionKind, reason: string, layer: AutonomyLayer, ruleId?: string): AutonomyResult =>
    ({ decision, reason, source: { layer, ...(ruleId ? { ruleId } : {}) }, level, ...(ceiling ? { ceiling } : {}), effect });

  // 1. hard limits
  if (effect.effect === "credential" && call.tool !== "vault_create_login") {
    // typing passwords, codes, accepting terms: the person does it
    return result(level === "L0" || level === "L1" ? "deny" : "ask", "credentials are handled by a person", "hard");
  }

  // the layers, most specific first; skills, thread and topic rules only tighten
  const layers: Array<[AutonomyLayer, AutonomyRule[] | undefined, boolean]> = [
    ["action", input.action, false],
    ["topic", input.thread?.filter((r) => !!r.match?.topic), true],
    ["thread", input.thread?.filter((r) => !r.match?.topic), true],
    ["connector", input.connector, true],
    ["skill", input.skills, true],
    ["agent", input.agent?.rules, false],
    ["team", input.team?.rules, false],
    ["instance", input.instance?.rules, false],
    ["seeded", input.seeded ?? seedRules(), false],
  ];
  const matched: Array<{ layer: AutonomyLayer; rule: AutonomyRule; tightenOnly: boolean }> = [];
  for (const [layer, rules, tightenOnly] of layers) {
    for (const rule of rules ?? []) {
      if (!rule || !AUTONOMY_DECISIONS.includes(rule.decision)) continue;
      if (layer === "seeded" && !seededApplies(rule, input, meta, ceiling)) continue;
      if (ruleMatches(rule, call, effect, input)) matched.push({ layer, rule, tightenOnly });
    }
  }

  // 2. a deny from any layer wins
  const denied = matched.find((m) => m.rule.decision === "deny");
  if (denied) return result("deny", denied.rule.note ?? `denied by a ${denied.layer} rule`, denied.layer, denied.rule.id);

  // 3. the table, capped by the ceiling's table
  const tableDecision = levelDecision(level, effect);
  const cap = ceiling ? levelDecision(ceiling, effect) : "auto";

  // 4. the most specific rule that may decide (tighten-only layers can only make it stricter)
  let decided: { decision: AutonomyDecisionKind; layer: AutonomyLayer; rule?: AutonomyRule } | undefined;
  const firstFree = matched.find((m) => !m.tightenOnly);
  const base = firstFree ? { decision: firstFree.rule.decision, layer: firstFree.layer, rule: firstFree.rule } : { decision: tableDecision, layer: "level" as AutonomyLayer };
  decided = base;
  for (const m of matched) {
    if (m.tightenOnly && RANK[m.rule.decision] < RANK[decided.decision]) decided = { decision: m.rule.decision, layer: m.layer, rule: m.rule };
  }

  // hard limit: an irreversible action decided by the table alone at L0–L3 asks
  if (decided.layer === "level" && levelIdx(level) <= 3 && (effect.reversible === "no" || effect.effect === "delete") && RANK[decided.decision] > RANK.ask) {
    decided = { decision: "ask", layer: "hard" };
  }

  // 5. an approved intent or an "always" answer raises it, up to the ceiling
  if (decided.decision === "ask") {
    const grant = (input.grants ?? []).find((g) => (decided!.layer !== "hard" || g.hard) && (!g.tools?.length || g.tools.some((t) => globMatch(t, call.tool))) && (!g.effects?.length || g.effects.includes(effect.effect)));
    if (grant && RANK[cap] >= RANK[grant.decision]) {
      return result(grant.decision, grant.source === "intent" ? `inside the approved intent ${grant.id}` : `allowed always (${grant.id})`, grant.source, grant.id);
    }
  }

  const capped = ceiling ? stricter(decided.decision, cap) : decided.decision;
  const what = describe(effect);
  const reason = capped !== decided.decision
    ? `the ceiling ${ceiling} (${LEVEL_NAMES[ceiling!]}) asks for ${what}`
    : decided.rule?.note
      ?? (decided.layer === "hard" ? `${what} cannot be undone: a person confirms it`
        : decided.layer === "level" ? `${LEVEL_NAMES[level]} (${level}) ${capped === "auto" ? "acts alone on" : capped === "notify" ? "acts and tells you about" : capped === "ask" ? "asks before" : "never does"} ${what}${ceiling && levelIdx(ceiling) < levelIdx(agentLevel(input.agent, input.context)) ? ` (ceiling ${ceiling})` : ""}`
        : `${decided.layer} rule ${decided.rule?.id ?? ""}`.trim());
  return result(capped, reason, capped !== decided.decision ? "level" : decided.layer, decided.rule?.id);
}

/** Validates a policy coming from config or an API body; returns the problems found. */
export function validateAutonomyPolicy(p: unknown, layer: "instance" | "team" | "agent"): string[] {
  const out: string[] = [];
  if (p === undefined || p === null) return out;
  if (typeof p !== "object") return ["autonomy must be an object"];
  const v = p as AutonomyPolicy;
  if (v.ceiling !== undefined && !AUTONOMY_LEVELS.includes(v.ceiling)) out.push(`ceiling must be one of ${AUTONOMY_LEVELS.join(", ")}`);
  if (v.teams !== undefined) {
    if (layer !== "instance") out.push("teams is set on the instance only");
    else if (!v.teams || typeof v.teams !== "object" || Array.isArray(v.teams)) out.push("teams must be an object by team name");
    else for (const [name, t] of Object.entries(v.teams)) out.push(...validateAutonomyPolicy(t, "team").map((e) => `teams.${name}: ${e}`));
  }
  if (v.untrustedCeiling !== undefined) {
    if (layer !== "instance") out.push("untrustedCeiling is set on the instance only");
    else if (!AUTONOMY_LEVELS.includes(v.untrustedCeiling)) out.push(`untrustedCeiling must be one of ${AUTONOMY_LEVELS.join(", ")}`);
  }
  if (v.level !== undefined) {
    if (layer !== "agent") out.push("level is set on agents only");
    else if (typeof v.level === "string") { if (!AUTONOMY_LEVELS.includes(v.level)) out.push(`level must be one of ${AUTONOMY_LEVELS.join(", ")}`); }
    else if (typeof v.level === "object") {
      for (const [k, l] of Object.entries(v.level)) {
        if (!AUTONOMY_CONTEXTS.includes(k as AutonomyContext)) out.push(`level.${k}: unknown context`);
        else if (!AUTONOMY_LEVELS.includes(l as AutonomyLevel)) out.push(`level.${k} must be one of ${AUTONOMY_LEVELS.join(", ")}`);
      }
    } else out.push("level must be a level or an object per context");
  }
  if (v.rules !== undefined) {
    if (!Array.isArray(v.rules)) out.push("rules must be a list");
    else {
      const ids = new Set<string>();
      v.rules.forEach((r, i) => {
        if (!r || typeof r !== "object") { out.push(`rules[${i}] must be an object`); return; }
        if (typeof r.id !== "string" || !r.id.trim()) out.push(`rules[${i}].id is required`);
        else if (ids.has(r.id)) out.push(`rules[${i}].id "${r.id}" is repeated`);
        else ids.add(r.id);
        if (!AUTONOMY_DECISIONS.includes(r.decision)) out.push(`rules[${i}].decision must be one of ${AUTONOMY_DECISIONS.join(", ")}`);
        const m = r.match;
        if (!m || typeof m !== "object") { out.push(`rules[${i}].match is required`); return; }
        if (m.effect && (!Array.isArray(m.effect) || m.effect.some((e) => !EFFECTS.includes(e)))) out.push(`rules[${i}].match.effect: unknown effect`);
        if (m.context && (!Array.isArray(m.context) || m.context.some((c) => !AUTONOMY_CONTEXTS.includes(c)))) out.push(`rules[${i}].match.context: unknown context`);
        if (m.tools && (!Array.isArray(m.tools) || m.tools.some((t) => typeof t !== "string" || !t))) out.push(`rules[${i}].match.tools must be names or globs`);
        if (m.hours && !/^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(m.hours)) out.push(`rules[${i}].match.hours must be HH:MM-HH:MM`);
      });
    }
  }
  return out;
}

/** The level table as rows for the UI and the docs. */
export function levelTableRows(): Array<{ key: string; label: string; decisions: Row }> {
  const labels: Record<string, string> = {
    read: "Read", write_local: "Write in its workspace", execute: "Run commands / unknown tools",
    "communicate:known": "Message a known contact", "communicate:new": "Message someone new",
    publish: "Publish", delete: "Delete / irreversible", spend: "Spend money", credential: "Credentials",
  };
  return Object.entries(LEVEL_TABLE).map(([key, decisions]) => ({ key, label: labels[key] ?? key, decisions }));
}

/** One decision, as logged (§6.2). */
export interface AutonomyDecisionRecord {
  id: string;
  ts: string;
  agent?: string;
  context: AutonomyContext;
  thread?: { kind: "session" | "task"; id: string };
  tool: string;
  effect: Effect;
  decision: AutonomyDecisionKind;
  reason: string;
  source: string;
  level: AutonomyLevel;
  approvalId?: string;
  intentId?: string;
  outcome?: "ran" | "refused" | "asked" | "approved" | "rejected" | "timeout" | "error";
}

// ── Harness alignment (docs/autonomy.md §7) ──

/** Harness runtimes that ask before a built-in tool when they are not in allow-all (Codex cannot). */
export const HARNESSES_WITH_BUILTIN_APPROVALS: readonly string[] = ["claude-code", "opencode"];

/**
 * The permission mode of a harness's own built-ins for an autonomy level, when the agent sets none:
 * L0 reads only; L1–L2 edit files, the rest asks Polpo; L3–L4 the same where the harness asks
 * (Claude Code, OpenCode: Polpo's gate decides each command), allow-all where it cannot (Codex),
 * since those levels run commands alone.
 */
export function harnessPermissionMode(level: AutonomyLevel, harness: string): "allow-reads" | "allow-edits" | "allow-all" {
  if (level === "L0") return "allow-reads";
  if (level === "L1" || level === "L2") return "allow-edits";
  return HARNESSES_WITH_BUILTIN_APPROVALS.includes(harness) ? "allow-edits" : "allow-all";
}

const BUILTIN_READ = /^(read|glob|grep|ls|list|find|search|websearch|web_search|webfetch|web_fetch|fetch|todoread|todowrite|todo|task|agent|notebookread|view|lsp|codesearch)$/i;
const BUILTIN_WRITE = /^(write|edit|multiedit|multi_edit|notebookedit|apply_patch|patch|create|str_replace|str_replace_editor|file_change)$/i;

/** What a harness's built-in tool does (Bash, Edit, WebFetch…): anything unknown runs commands. */
export function harnessBuiltinEffect(tool: string): ToolEffect {
  const name = tool.replace(/^.*[.:/]/, "");
  if (BUILTIN_READ.test(name)) return { effect: "read", reversible: "yes" };
  if (BUILTIN_WRITE.test(name)) return { effect: "write_local", reversible: "yes" };
  return { effect: "execute", reversible: "window" };
}

// ── Plain words for a tool call (approval cards, notifications) ────────

const words = (s: string): string => s.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
const argStr = (args: Record<string, unknown> | undefined, ...keys: string[]): string | undefined => {
  for (const k of keys) {
    const v = args?.[k];
    if (typeof v === "string" && v.trim()) return v.trim().length > 60 ? `${v.trim().slice(0, 57)}…` : v.trim();
    if (typeof v === "number") return String(v);
  }
  return undefined;
};

/**
 * What a tool call does, in plain words after "wants to …" ("message the agent WhatsApp", "send an
 * email to anna@…", "run a command"). `label` turns an agent name into its display name.
 */
export function describeToolCall(tool: string, args?: Record<string, unknown>, label: (agent: string) => string = (a) => a): string {
  const conn = splitConnectorTool(tool);
  if (conn) return `use ${words(conn.tool)} on ${words(conn.connector)}`;
  const to = argStr(args, "__chat", "to", "recipient", "chat", "chatId", "phone", "email", "name");
  const agent = argStr(args, "agent", "agentName", "to_agent");
  switch (tool) {
    case "message_agent": case "ask_agent": return agent ? `message the agent ${label(agent)}` : "message another agent";
    case "whatsapp_send": return `send a WhatsApp message${to ? ` to ${to}` : ""}`;
    case "whatsapp_send_file": return `send a file on WhatsApp${to ? ` to ${to}` : ""}`;
    case "whatsapp_react": return "react to a WhatsApp message";
    case "email_send": return `send an email${to ? ` to ${to}` : ""}`;
    case "email_reply": return "reply to an email";
    case "telegram_send": return `send a Telegram message${to ? ` to ${to}` : ""}`;
    case "sms_send": return `send an SMS${to ? ` to ${to}` : ""}`;
    case "phone_call": return `make a phone call${to ? ` to ${to}` : ""}`;
    case "send_message": return `send a Telegram message${to ? ` to ${to}` : ""}`;
    case "schedule_check": return to ? `schedule messages to ${to} on Telegram` : "schedule a check";
    case "send_notification": return "send a notification";
    case "browser_autofill": return "fill in a form with saved details";
    case "bash": case "exec": return "run a command";
    case "write": return "write a file";
    case "edit": case "multi_edit": return "change a file";
    case "http_fetch": return "call a web address";
    case "http_download": return "download a file";
    case "run_with_vault": return "run a command with saved credentials";
    case "vault_get": return "read a saved credential";
    case "vault_create_login": return "save a new login";
    case "task": return "start a task";
    case "delete": return "delete something";
  }
  if (tool.startsWith("browser_")) return `${words(tool.slice(8))} in the browser`;
  const send = /^(.+)_send$/.exec(tool);
  if (send) return `send a ${words(send[1])} message${to ? ` to ${to}` : ""}`;
  return `use ${words(tool)}`;
}

/** "Atlas wants to message the agent WhatsApp". */
export function actionTitle(agentLabel: string | undefined, tool: string, args?: Record<string, unknown>, label?: (agent: string) => string): string {
  return `${agentLabel || "An agent"} wants to ${describeToolCall(tool, args, label)}`;
}

/** The reason an action was asked, in plain words (the policy's own words otherwise). */
export function plainAskReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const intent = /^outside the intent "([^"]*)"/.exec(reason);
  if (intent) return `It goes beyond the plan you approved («${intent[1]}»).`;
  if (/^rule seed-chat-message-preview|message to a person/i.test(reason)) return "It sends a message to a person.";
  return reason;
}

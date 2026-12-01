/**
 * Costs: where the money goes, across every place Polpo records spend (docs/costs.md).
 *
 * Sources (nothing here records anything: it reads what the other primitives already keep):
 *   - task runs (Task.runs, run-context.ts): the harness estimate or the model cost of every run,
 *     the same numbers a task's and a mission's cost add up (task-cost.ts, mission-cost.ts);
 *   - token-usage records (token-usage.ts): Polpo's chat, agent chats, background waits, search
 *     answers, decisions. `agent_harness` records repeat what the runs hold and `image` records
 *     what the media log holds: both are skipped here so nothing counts twice;
 *   - the media log (media.ts): every image request with its cost and who asked;
 *   - harness chat sessions (Claude Code / Codex chats): their cost when no token-usage record has it;
 *   - external costs (ExternalCostRecord): what agents, scripts and people report themselves —
 *     an API call, a Places lookup, a generated video — with an amount in USD;
 *   - computers: an ESTIMATE of compute (uptime × a rate per provider and size), shown apart.
 *
 * Metered vs subscription: a run (or a chat turn) on a personal plan (costSource "subscription":
 * Codex signed in with ChatGPT, Claude Code / Codex CLI accounts) bills nothing to Polpo. Its
 * tokens are shown with an estimated list-price equivalent, never added to the metered spend.
 *
 * Pure (no I/O): the server collects the inputs, the dashboard and the tests use the same code.
 */
import { MAX_TASK_RUNS, type TaskRunContext } from "./run-context.js";
import { roundUsd, runUsd } from "./task-cost.js";
import { engineMarkLabel } from "./engine-label.js";

// ── Entries ──────────────────────────────────────────────────────────

export type CostKind = "run" | "chat" | "media" | "external";
export type CostBilling = "metered" | "subscription";

/** One priced thing: a run, a chat turn, an image request, an external cost. */
export interface CostEntry {
  /** When it was spent (a run: its end, else its start). */
  at: string;
  kind: CostKind;
  billing: CostBilling;
  /** Metered USD (0 for a subscription). */
  usd: number;
  /** Subscription: the estimated list-price equivalent (not billed, not summed into the spend). */
  listUsd?: number;
  tokens: number;
  /** The USD is itself an estimate (a runtime's estimate behind a gateway, an external cost marked estimated). */
  estimated?: boolean;
  agent?: string;
  taskId?: string;
  taskTitle?: string;
  missionId?: string;
  mission?: string;
  /** The playbook its mission was started from. */
  playbook?: string;
  /** The mission name's prefix before " · " (a lead, a site…). */
  group?: string;
  /** The task title's phase prefix ("04 logo"). */
  phase?: string;
  engine?: string;
  model?: string;
  /**
   * Who bills it: the model provider or gateway (anthropic, openai, amazon-bedrock, google-vertex,
   * vercel-ai-gateway, cloudflare-workers-ai, gateway…), the personal plan (openai-codex,
   * claude-subscription), the image gateway, or an external service (google-places…). See costProviderOf.
   */
  provider?: string;
  /** Metered tokens without a known price (costSource "tokens-only", no USD recorded): the cost is unknown, not $0. */
  unpriced?: boolean;
  /** The computer a run was on ("host", a computer id, "ephemeral"). */
  computer?: string;
  /** The engine profile a run resolved (engine-runtime.ts), when known. */
  profile?: string;
  /** The model gateway a run went through (its id), and its label. */
  gateway?: string;
  gatewayLabel?: string;
  /** Chats: the usage source (orchestrator_chat…); external: the service; media: "image". */
  source?: string;
  /** Who asked for it, when another agent did (an agent's answer to ask_agent: the asker, or "polpo"). */
  caller?: string;
  costSource?: string;
}

/** What a run must carry to be priced (Task.runs entries; the SDK's TaskRunContext fits too). */
export type CostRunInput = Pick<TaskRunContext, "runId" | "startedAt" | "endedAt" | "status" | "agent" | "engine" | "model" | "cost" | "profile"> & {
  auth?: { kind: string; provider?: string };
  computer?: { id: string; kind?: string; provider?: string; runningMs?: number; cpus?: number; memoryMb?: number };
  gateway?: { id: string; label?: string };
};

export interface CostTaskInput {
  id: string;
  title: string;
  assignTo?: string;
  missionId?: string;
  group?: string;
  runs?: CostRunInput[];
}

export interface CostMissionInput {
  id: string;
  name: string;
  prompt?: string;
  budgetUsd?: number;
  status?: string;
}

/** List price of a model, USD per million tokens (cache prices: undefined means the input price). */
export interface ModelListPrice { inputPerM: number; outputPerM: number; cacheReadPerM?: number; cacheWritePerM?: number }
/** The list price of a model (undefined: unknown). */
export type ListPriceOf = (model: string | undefined, engine?: string) => ModelListPrice | undefined;

/** Cloudflare Workers AI: USD per 1,000 neurons (its billing unit), unless the gateway's pricing says otherwise. */
export const DEFAULT_NEURON_USD_PER_1K = 0.011;

/** USD of `neurons` at `usdPer1k` per 1,000 (default DEFAULT_NEURON_USD_PER_1K). */
export function usdFromNeurons(neurons: number, usdPer1k: number = DEFAULT_NEURON_USD_PER_1K): number {
  if (!(neurons > 0) || !(usdPer1k >= 0)) return 0;
  return roundUsd((neurons * usdPer1k) / 1_000);
}

/**
 * USD of a call's tokens at a model's price. `inputIncludesCache`: the input count includes the
 * cached tokens (OpenAI's prompt_tokens) and they are taken out of it; false (Anthropic, OpenCode):
 * the input is the uncached part. Cache reads and writes without a price of their own cost the input price.
 */
export function usdFromTokens(
  u: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number },
  price: ModelListPrice,
  opts: { inputIncludesCache?: boolean } = {},
): number {
  const cacheRead = fin(u.cacheReadTokens);
  const cacheWrite = fin(u.cacheWriteTokens);
  const input = opts.inputIncludesCache ? Math.max(0, fin(u.inputTokens) - cacheRead - cacheWrite) : fin(u.inputTokens);
  const usd = input * price.inputPerM + fin(u.outputTokens) * price.outputPerM
    + cacheRead * (price.cacheReadPerM ?? price.inputPerM) + cacheWrite * (price.cacheWritePerM ?? price.inputPerM);
  return roundUsd(usd / 1_000_000);
}

/** A blended list price when the input/output split is unknown: `inputShare` of the tokens at the input price. */
export function estimateListUsd(tokens: number, price: ModelListPrice | undefined, inputShare = DEFAULT_SUBSCRIPTION_INPUT_SHARE): number | undefined {
  if (!price || !(tokens > 0)) return undefined;
  const share = Math.min(1, Math.max(0, inputShare));
  return roundUsd((tokens * (share * price.inputPerM + (1 - share) * price.outputPerM)) / 1_000_000);
}

// ── Providers ────────────────────────────────────────────────────────

/** Model providers that are a person's plan signed in with OAuth (Polpo's engine): nothing billed per call. */
export const SUBSCRIPTION_PROVIDERS: ReadonlySet<string> = new Set(["openai-codex", "github-copilot", "claude-subscription"]);

/** Readable names of the providers the costs group by (others show as they are). */
export const COST_PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic API",
  openai: "OpenAI API",
  "openai-codex": "OpenAI Codex (ChatGPT plan)",
  "claude-subscription": "Claude plan",
  "github-copilot": "GitHub Copilot plan",
  "amazon-bedrock": "Amazon Bedrock",
  "google-vertex": "Google Vertex AI",
  google: "Google AI",
  "vercel-ai-gateway": "Vercel AI Gateway",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  gateway: "Custom gateway",
  openrouter: "OpenRouter",
  "google-places": "Google Places",
  external: "External workers",
};

/** "amazon-bedrock" → "Amazon Bedrock"; unknown ids as they are; none → "(unknown provider)". */
export function costProviderLabel(provider: string | undefined): string {
  if (!provider) return "(unknown provider)";
  return COST_PROVIDER_LABELS[provider] ?? provider;
}

/** The engine of an entry as the costs name it: "Polpo", "Claude Code Harness", "Codex CLI"; media and external costs by kind. */
export function costEngineLabel(engine: string | undefined, kind?: CostKind): string {
  if (engine) return engineMarkLabel(engine);
  return kind === "media" ? "Image generation" : kind === "external" ? "External services" : "(none)";
}

const OPENCODE_PROVIDER_ALIASES: Record<string, string> = { vercel: "vercel-ai-gateway", "polpo-gateway": "gateway", bedrock: "amazon-bedrock" };
const CLI_PROVIDERS: Record<string, string> = { "claude-cli": "claude-subscription", "codex-cli": "openai-codex" };

/** The provider of a Polpo-engine model id: "anthropic:claude-…", "amazon-bedrock/…", "claude-…" (inferred). */
export function modelProviderOf(model: string | undefined): string | undefined {
  const s = model?.trim();
  if (!s) return undefined;
  const colon = s.indexOf(":");
  if (colon > 0 && !s.slice(0, colon).includes("/")) return s.slice(0, colon).toLowerCase();
  const slash = s.indexOf("/");
  if (slash > 0) return s.slice(0, slash).toLowerCase();
  const m = s.toLowerCase();
  if (m.startsWith("claude-")) return "anthropic";
  if (/^(gpt-|o\d|chatgpt-|codex-)/.test(m)) return "openai";
  if (m.startsWith("gemini-")) return "google";
  return undefined;
}

/** A Cloudflare Workers AI model ("@cf/meta/…", "polpo-gateway/@cf/…") or a run priced in neurons. */
const isWorkersAi = (model: string | undefined, costSource: string | undefined) => costSource === "neurons" || /(^|\/)@cf\//.test(model ?? "");

/**
 * Who bills a run: the official CLIs → the person's plan (claude-subscription, openai-codex);
 * Workers AI models or neuron pricing → cloudflare-workers-ai; a harness by its authentication
 * (api-key → anthropic / openai / OpenCode's provider, bedrock → amazon-bedrock, vertex →
 * google-vertex, ai-gateway → vercel-ai-gateway, gateway → gateway, subscription → the plan);
 * Polpo's engine by the model id's provider ("anthropic:…", "openai-codex:…").
 */
export function costProviderOf(run: { engine?: string; model?: string; auth?: { kind: string; provider?: string }; cost?: { costSource?: string } }): string | undefined {
  const engine = run.engine ?? "polpo";
  // an external agent's worker: billed wherever it runs, grouped under "external"
  if (engine === "external") return "external";
  if (CLI_PROVIDERS[engine]) return CLI_PROVIDERS[engine];
  if (isWorkersAi(run.model, run.cost?.costSource)) return "cloudflare-workers-ai";
  if (engine === "polpo") return modelProviderOf(run.model);
  const own = run.auth?.provider ? (OPENCODE_PROVIDER_ALIASES[run.auth.provider] ?? run.auth.provider) : undefined;
  const byHarness = engine === "claude-code" ? "anthropic" : engine === "codex" ? "openai" : undefined;
  switch (run.auth?.kind ?? (run.cost?.costSource === "subscription" ? "subscription" : undefined)) {
    case "bedrock": return "amazon-bedrock";
    case "vertex": return "google-vertex";
    case "ai-gateway": return "vercel-ai-gateway";
    case "gateway": return own ?? "gateway";
    case "subscription": return engine === "codex" ? "openai-codex" : engine === "claude-code" ? "claude-subscription" : own;
    default: return own ?? byHarness ?? (engine === "opencode" ? modelProviderOf(run.model) : undefined);
  }
}

/** A run or a chat turn paid by a personal plan (nothing billed to Polpo). */
export function isSubscriptionRun(run: Pick<CostRunInput, "engine" | "cost"> & { model?: string; auth?: { kind: string } }): boolean {
  // an external worker that reported no actual cost (a plan pays for it): its tokens are shown at their pay-as-you-go equivalent
  if (run.engine === "external") return !(fin(run.cost?.harnessUsd) > 0) && (fin(run.cost?.tokens) + fin(run.cost?.cachedTokens) > 0 || fin(run.cost?.equivalentUsd) > 0);
  if (run.cost?.costSource === "subscription" || run.auth?.kind === "subscription" || run.engine === "claude-cli" || run.engine === "codex-cli") return true;
  // Polpo's engine on a plan signed in with OAuth ("openai-codex:gpt-…")
  const p = (run.engine ?? "polpo") === "polpo" ? modelProviderOf(run.model) : undefined;
  return !!p && SUBSCRIPTION_PROVIDERS.has(p);
}

const fin = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export interface RunEntryOptions {
  listPrice?: ListPriceOf;
  inputShare?: number;
  /** Harness cost per task id from usage records, for tasks whose older runs were dropped (MAX_TASK_RUNS). */
  harnessUsage?: Record<string, { usd: number; tokens: number }>;
}

/** Every recorded run of every task, priced (task-cost.ts's numbers, one entry per run). */
export function runCostEntries(tasks: CostTaskInput[], opts: RunEntryOptions = {}): CostEntry[] {
  const out: CostEntry[] = [];
  for (const task of tasks) {
    const runs = task.runs ?? [];
    let harnessUsd = 0;
    let harnessTokens = 0;
    let lastHarness: CostRunInput | undefined;
    for (const run of runs) {
      const usd = runUsd(run);
      const tokens = fin(run.cost?.tokens);
      const engine = run.engine ?? "polpo";
      const external = engine === "external";
      if (usd === undefined && tokens === 0 && !(external && fin(run.cost?.equivalentUsd) > 0)) continue;
      const sub = isSubscriptionRun(run);
      if (engine !== "polpo" && !external) { harnessUsd += fin(run.cost?.harnessUsd); harnessTokens += tokens; lastHarness = run; }
      // an external run carries its own pay-as-you-go equivalent (reported, or estimated when it was recorded)
      const listUsd = external && run.cost?.equivalentUsd !== undefined ? roundUsd(run.cost.equivalentUsd)
        : sub ? (usd !== undefined && usd > 0 ? roundUsd(usd) : estimateListUsd(tokens, opts.listPrice?.(run.model, engine), opts.inputShare)) : undefined;
      const provider = costProviderOf(run);
      // tokens without a price: the cost is unknown, not $0 (an external worker's reported cost is known)
      const unpriced = !sub && !external && tokens > 0 && !(usd !== undefined && usd > 0);
      out.push({
        at: run.endedAt ?? run.startedAt, kind: "run", billing: sub ? "subscription" : "metered",
        usd: sub ? 0 : roundUsd(usd ?? 0), ...(listUsd !== undefined ? { listUsd } : {}), tokens,
        ...(unpriced ? { unpriced: true } : {}), ...(provider ? { provider } : {}),
        ...(run.cost?.costSource === "runtime-estimate" ? { estimated: true } : {}),
        ...(run.agent ?? task.assignTo ? { agent: run.agent ?? task.assignTo } : {}),
        taskId: task.id, taskTitle: task.title, ...(task.missionId ? { missionId: task.missionId } : {}),
        engine, ...(run.model ? { model: run.model } : {}), ...(run.computer?.id ? { computer: run.computer.id } : {}),
        ...(run.profile ? { profile: run.profile } : {}),
        ...(run.gateway?.id ? { gateway: run.gateway.id, ...(run.gateway.label ? { gatewayLabel: run.gateway.label } : {}) } : {}),
        ...(run.cost?.costSource ? { costSource: run.cost.costSource } : {}),
      });
    }
    // a task keeps its latest MAX_TASK_RUNS runs: the dropped ones' harness cost comes back from the usage records
    const usage = opts.harnessUsage?.[task.id];
    if (runs.length >= MAX_TASK_RUNS && usage && lastHarness && usage.usd > harnessUsd) {
      out.push({
        at: runs[0]!.startedAt, kind: "run", billing: "metered", usd: roundUsd(usage.usd - harnessUsd), tokens: Math.max(0, usage.tokens - harnessTokens),
        ...(lastHarness.agent ?? task.assignTo ? { agent: lastHarness.agent ?? task.assignTo } : {}),
        taskId: task.id, taskTitle: task.title, ...(task.missionId ? { missionId: task.missionId } : {}),
        engine: lastHarness.engine, ...(lastHarness.model ? { model: lastHarness.model } : {}), source: "recovered",
        ...(costProviderOf(lastHarness) ? { provider: costProviderOf(lastHarness) } : {}),
      });
    }
  }
  return out;
}

/** A token-usage record (token-usage.ts) as the costs read it. */
export interface CostUsageInput {
  timestamp: string;
  source: string;
  provider?: string;
  model?: string;
  sessionId?: string;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cost?: number;
}

/** Usage sources priced elsewhere: harness turns are in their runs, images in the media log. */
const USAGE_ELSEWHERE = new Set(["agent_harness", "image"]);
/** Usage providers that are an engine of their own (a harness or a CLI), not a model provider. */
const ENGINE_PROVIDERS = new Set(["claude-code", "codex", "opencode", "claude-cli", "codex-cli"]);

/** Chat turns and other model calls outside task runs (Polpo's chat, agent chats, decisions, search answers…). */
export function usageCostEntries(records: CostUsageInput[], opts: { listPrice?: ListPriceOf; inputShare?: number } = {}): CostEntry[] {
  const out: CostEntry[] = [];
  for (const r of records) {
    if (USAGE_ELSEWHERE.has(r.source)) continue;
    const tokens = fin(r.totalTokens);
    const usd = fin(r.cost);
    if (!tokens && !usd) continue;
    // a CLI account's chat (claude-cli / codex-cli) or a plan signed in with OAuth (openai-codex): the person's plan pays
    const sub = typeof r.provider === "string" && (r.provider.endsWith("-cli") || SUBSCRIPTION_PROVIDERS.has(r.provider));
    // the usage provider is a model provider (Polpo's engine) or an engine of its own (a harness, a CLI)
    const engine = r.provider && ENGINE_PROVIDERS.has(r.provider) ? r.provider : "polpo";
    const provider = engine === "polpo" ? (r.provider ?? modelProviderOf(r.model)) : costProviderOf({ engine, ...(r.model ? { model: r.model } : {}) });
    let listUsd: number | undefined;
    if (sub) {
      const price = opts.listPrice?.(r.model, r.provider);
      const inTok = fin(r.inputTokens);
      const outTok = fin(r.outputTokens);
      listUsd = price && inTok + outTok > 0
        ? roundUsd((inTok * price.inputPerM + outTok * price.outputPerM) / 1_000_000)
        : estimateListUsd(tokens, price, opts.inputShare);
    }
    out.push({
      at: r.timestamp, kind: "chat", billing: sub ? "subscription" : "metered", usd: sub ? 0 : roundUsd(usd),
      ...(listUsd !== undefined ? { listUsd } : {}), tokens, source: r.source,
      ...(!sub && tokens > 0 && !(usd > 0) ? { unpriced: true } : {}),
      engine, ...(provider ? { provider } : {}), ...(r.model ? { model: r.model } : {}),
    });
  }
  return out;
}

/** An image request of the media log (media.ts) as the costs read it. */
export interface CostMediaInput {
  id: string;
  at: string;
  /** "gateway:provider/model" that answered. */
  model: string;
  /** The image gateway (vercel-ai-gateway…); else the model's prefix. */
  gateway?: string;
  costUsd: number;
  caller: { kind: string; id?: string; taskId?: string; missionId?: string };
}

/** The gateway of an image model "gateway:provider/model" (none: Vercel AI Gateway, media.ts's default). */
function imageGatewayOf(e: Pick<CostMediaInput, "model" | "gateway">): string {
  if (e.gateway) return e.gateway;
  const i = e.model.indexOf(":");
  return i > 0 && !e.model.slice(0, i).includes("/") ? e.model.slice(0, i) : "vercel-ai-gateway";
}

export function mediaCostEntries(entries: CostMediaInput[]): CostEntry[] {
  return entries.filter((e) => fin(e.costUsd) > 0).map((e) => ({
    at: e.at, kind: "media" as const, billing: "metered" as const, usd: roundUsd(e.costUsd), tokens: 0, source: "image", model: e.model, provider: imageGatewayOf(e),
    ...(e.caller.kind === "agent" && e.caller.id ? { agent: e.caller.id } : {}),
    ...(e.caller.taskId ? { taskId: e.caller.taskId } : {}),
    ...(e.caller.missionId ? { missionId: e.caller.missionId } : e.caller.kind === "mission" && e.caller.id ? { missionId: e.caller.id } : {}),
  }));
}

/** A harness chat session (Claude Code / Codex in a chat) as the costs read it. */
export interface CostHarnessSessionInput {
  scope: "task" | "chat";
  agent: string;
  harness: string;
  engine?: "harness" | "cli";
  chatSessionId?: string;
  computerId?: string;
  costUsd: number;
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  updatedAt: string;
  /** Who asked last (a session answering other agents). */
  caller?: string;
  /** The latest turns' cost, one line per turn: when present, each turn is an entry dated at its time. */
  turnLog?: Array<{ at: string; usd?: number; tokens?: number; caller?: string; model?: string }>;
}

/**
 * Harness chat sessions' cost (task sessions are in their runs): one entry per logged turn, at its
 * time and with who asked (an agent answering ask_agent), else the session's total dated at its
 * last turn. Only the sessions no token-usage record already priced (`pricedSessions`).
 */
export function harnessChatCostEntries(sessions: CostHarnessSessionInput[], pricedSessions: ReadonlySet<string> = new Set()): CostEntry[] {
  const out: CostEntry[] = [];
  for (const s of sessions) {
    if (s.scope !== "chat" || s.engine === "cli") continue;
    if (!(fin(s.costUsd) > 0) && !s.turnLog?.length) continue;
    if (s.chatSessionId && pricedSessions.has(s.chatSessionId)) continue;
    if (s.turnLog?.length) {
      // one entry per turn, at its time (the session's total would all land on its last turn).
      // The log keeps the latest turns: what fell off it is the older part of the total.
      const logged = s.turnLog.reduce((sum, t) => sum + fin(t.usd), 0);
      const older = fin(s.costUsd) - logged;
      if (older > 0.000001) {
        out.push({
          at: s.turnLog[0]!.at, kind: "chat", billing: "metered", usd: roundUsd(older), tokens: 0,
          source: "harness_chat", agent: s.agent, engine: s.harness, ...(s.computerId ? { computer: s.computerId } : {}),
        });
      }
      for (const t of s.turnLog) {
        const usd = fin(t.usd);
        const tokens = fin(t.tokens);
        if (!(usd > 0) && !tokens) continue;
        out.push({
          at: t.at, kind: "chat", billing: "metered", usd: roundUsd(usd), tokens,
          ...(!(usd > 0) && tokens > 0 ? { unpriced: true } : {}),
          source: "harness_chat", agent: s.agent, engine: s.harness, ...(t.model ? { model: t.model } : {}),
          ...(s.computerId ? { computer: s.computerId } : {}), ...(t.caller ? { caller: t.caller } : {}),
        });
      }
      continue;
    }
    const t = s.tokens;
    out.push({
      at: s.updatedAt, kind: "chat", billing: "metered", usd: roundUsd(s.costUsd),
      tokens: t ? fin(t.input) + fin(t.output) + fin(t.cacheRead) + fin(t.cacheWrite) : 0,
      source: "harness_chat", agent: s.agent, engine: s.harness, ...(s.computerId ? { computer: s.computerId } : {}),
      ...(s.caller ? { caller: s.caller } : {}),
    });
  }
  return out;
}

// ── External costs ───────────────────────────────────────────────────

/** A cost an agent, a script or a person reported: an API call, a lookup, a generated video… */
export interface ExternalCostRecord {
  id: string;
  at: string;
  /** The service: "google-places", "openai-images", "twilio"… (lowercase slug). */
  source: string;
  /** What it was for. */
  description?: string;
  /** USD (an estimate when `estimated`). */
  amountUsd: number;
  /** How many units (calls, images, minutes…). */
  units?: number;
  /** The unit's name ("call", "image", "minute"). */
  unit?: string;
  estimated?: boolean;
  /** A free category (api, media, data, infra…). */
  category?: string;
  taskId?: string;
  missionId?: string;
  agent?: string;
  /** Who reported it: an agent ("agent:<name>"), a person (their email), "api", "mcp", "polpo". */
  reportedBy?: string;
}

export interface ExternalCostInput {
  source: unknown;
  amountUsd?: unknown;
  units?: unknown;
  unit?: unknown;
  unitCostUsd?: unknown;
  description?: unknown;
  estimated?: unknown;
  category?: unknown;
  taskId?: unknown;
  missionId?: unknown;
  agent?: unknown;
  at?: unknown;
}

export const EXTERNAL_SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** One report at most this many USD (a typo guard; report several for more). */
export const EXTERNAL_MAX_USD = 100_000;

/**
 * Validate a report: the source (a slug: "Google Places" → "google-places"), the amount (USD) or
 * units × unitCostUsd, optional description, category, links. Throws an Error listing the problems.
 */
export function validateExternalCost(raw: ExternalCostInput): Omit<ExternalCostRecord, "id" | "at" | "reportedBy"> & { at?: string } {
  const problems: string[] = [];
  const source = typeof raw.source === "string" ? raw.source.trim().toLowerCase().replace(/[\s/]+/g, "-") : "";
  if (!EXTERNAL_SOURCE_PATTERN.test(source)) problems.push("source: a short name of the service (letters, digits, - . _), e.g. google-places");
  const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() && !Number.isNaN(Number(v)) ? Number(v) : undefined);
  const units = num(raw.units);
  const unitCost = num(raw.unitCostUsd);
  let amount = num(raw.amountUsd);
  if (units !== undefined && (!Number.isFinite(units) || units < 0)) problems.push("units: a number ≥ 0");
  if (unitCost !== undefined && (!Number.isFinite(unitCost) || unitCost < 0)) problems.push("unitCostUsd: a number ≥ 0");
  if (amount === undefined && units !== undefined && unitCost !== undefined) amount = units * unitCost;
  if (amount === undefined) problems.push("amountUsd: the cost in USD (or units and unitCostUsd)");
  else if (!Number.isFinite(amount) || amount < 0 || amount > EXTERNAL_MAX_USD) problems.push(`amountUsd: a number between 0 and ${EXTERNAL_MAX_USD}`);
  const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
  let at: string | undefined;
  if (raw.at !== undefined) {
    const t = typeof raw.at === "string" ? Date.parse(raw.at) : NaN;
    if (Number.isNaN(t)) problems.push("at: an ISO date"); else at = new Date(t).toISOString();
  }
  if (problems.length) throw Object.assign(new Error(`Invalid cost report: ${problems.join("; ")}`), { problems });
  const description = str(raw.description, 500);
  const unit = str(raw.unit, 32);
  const category = str(raw.category, 32)?.toLowerCase();
  const taskId = str(raw.taskId, 128);
  const missionId = str(raw.missionId, 128);
  const agent = str(raw.agent, 128);
  return {
    source, amountUsd: roundUsd(amount!),
    ...(units !== undefined ? { units } : {}), ...(unit ? { unit } : {}), ...(description ? { description } : {}),
    ...(raw.estimated === true ? { estimated: true } : {}), ...(category ? { category } : {}),
    ...(taskId ? { taskId } : {}), ...(missionId ? { missionId } : {}), ...(agent ? { agent } : {}), ...(at ? { at } : {}),
  };
}

export function externalCostEntries(records: ExternalCostRecord[]): CostEntry[] {
  return records.map((r) => ({
    at: r.at, kind: "external" as const, billing: "metered" as const, usd: roundUsd(fin(r.amountUsd)), tokens: 0, source: r.source, provider: r.source,
    ...(r.estimated ? { estimated: true } : {}), ...(r.agent ? { agent: r.agent } : {}),
    ...(r.taskId ? { taskId: r.taskId } : {}), ...(r.missionId ? { missionId: r.missionId } : {}),
  }));
}

// ── Grouping keys ────────────────────────────────────────────────────

/** "04 logo — draft three options" → "04 logo"; "05. Sito: home" → "05 sito"; no numeric prefix → undefined. */
export function taskPhase(title: string | undefined): string | undefined {
  const m = /^\s*(\d{1,3}(?:\.\d{1,2})?)[\s.)\]:_–—-]+([\p{L}\p{N}][\p{L}\p{N}_-]*)/u.exec(title ?? "");
  if (!m) return undefined;
  return `${m[1]!.replace(/\.$/, "")} ${m[2]!.toLowerCase()}`;
}

/** The mission name's prefix before " · " ("RM-014 · Pasticceria Rossi · sito" → "RM-014"); none → undefined. */
export function missionGroup(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const i = name.indexOf(" · ");
  const g = i > 0 ? name.slice(0, i).trim() : "";
  return g || undefined;
}

/** The playbook a mission was started from: playbook runs set its prompt to "playbook:<name> (params)". */
export function missionPlaybook(prompt: string | undefined): string | undefined {
  const m = /^playbook:([^\s(]+)/.exec(prompt ?? "");
  return m?.[1];
}

/** Fill in each entry's task title, mission, playbook, group and phase from the tasks and missions. */
export function enrichCostEntries(entries: CostEntry[], tasks: CostTaskInput[], missions: CostMissionInput[]): CostEntry[] {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const missionById = new Map(missions.map((m) => [m.id, m]));
  const missionByName = new Map(missions.map((m) => [m.name, m]));
  const missionOfTask = (t: CostTaskInput | undefined) => {
    if (!t) return undefined;
    if (t.missionId) return missionById.get(t.missionId);
    // older tasks without a mission id: their group is the mission's name (or "<name> #n")
    if (t.group) return missionByName.get(t.group) ?? missionByName.get(t.group.replace(/ #\d+$/, ""));
    return undefined;
  };
  return entries.map((e) => {
    const task = e.taskId ? taskById.get(e.taskId) : undefined;
    const mission = (e.missionId ? missionById.get(e.missionId) : undefined) ?? missionOfTask(task);
    const title = e.taskTitle ?? task?.title;
    const phase = taskPhase(title);
    const playbook = missionPlaybook(mission?.prompt);
    const group = missionGroup(mission?.name);
    return {
      ...e,
      ...(title ? { taskTitle: title } : {}),
      ...(!e.agent && task?.assignTo ? { agent: task.assignTo } : {}),
      ...(mission ? { missionId: mission.id, mission: mission.name } : {}),
      ...(playbook ? { playbook } : {}), ...(group ? { group } : {}), ...(phase ? { phase } : {}),
    };
  });
}

// ── Periods ──────────────────────────────────────────────────────────

export type CostRangePreset = "today" | "7d" | "30d" | "month" | "custom";
export const COST_RANGES: readonly CostRangePreset[] = ["today", "7d", "30d", "month", "custom"];

export interface CostRange {
  range: CostRangePreset;
  /** Epoch ms, inclusive. */
  from: number;
  /** Epoch ms, exclusive. */
  to: number;
  /** The local days it covers, YYYY-MM-DD, oldest first. */
  days: string[];
}

const pad = (n: number) => String(n).padStart(2, "0");
/** The local day of an instant, YYYY-MM-DD (the server's time zone). */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** The local month of an instant, YYYY-MM. */
export const monthKey = (ms: number): string => dayKey(ms).slice(0, 7);

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function addDays(ms: number, n: number): number {
  const d = new Date(ms);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

/** A local day YYYY-MM-DD (or an ISO instant) to epoch ms; undefined when invalid. */
function parseDay(s: unknown): number | undefined {
  if (typeof s !== "string" || !s.trim()) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.getMonth() === Number(m[2]) - 1 ? d.getTime() : undefined;
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
}

/** At most this many days in a custom range. */
export const MAX_RANGE_DAYS = 400;

/**
 * A period: today, the last 7 or 30 days (today included), this month, or custom from..to (local
 * days, `to` included). Throws an Error on an invalid one.
 */
export function resolveCostRange(input: { range?: string; from?: string; to?: string }, now = Date.now()): CostRange {
  const range = (input.range ?? (input.from ? "custom" : "30d")) as CostRangePreset;
  if (!COST_RANGES.includes(range)) throw new Error(`range must be one of ${COST_RANGES.join(", ")}`);
  const today = startOfDay(now);
  let from: number;
  let to = addDays(today, 1);
  if (range === "today") from = today;
  else if (range === "7d") from = addDays(today, -6);
  else if (range === "30d") from = addDays(today, -29);
  else if (range === "month") { const d = new Date(now); from = new Date(d.getFullYear(), d.getMonth(), 1).getTime(); }
  else {
    const f = parseDay(input.from);
    if (f === undefined) throw new Error("from: a day YYYY-MM-DD");
    const noTo = input.to === undefined || input.to === "";
    const t = noTo ? now : parseDay(input.to);
    if (t === undefined) throw new Error("to: a day YYYY-MM-DD");
    from = startOfDay(f);
    // a day (or no end: today) is included whole; an ISO instant is the exact end
    to = noTo || /^\d{4}-\d{2}-\d{2}$/.test(String(input.to).trim()) ? addDays(startOfDay(t), 1) : t;
    if (to <= from) throw new Error("to must be after from");
    if ((to - from) / 86_400_000 > MAX_RANGE_DAYS + 1) throw new Error(`a range covers at most ${MAX_RANGE_DAYS} days`);
  }
  const days: string[] = [];
  for (let d = startOfDay(from); d < to; d = addDays(d, 1)) days.push(dayKey(d));
  return { range, from, to, days };
}

export const inRange = (at: string, r: Pick<CostRange, "from" | "to">): boolean => {
  const t = Date.parse(at);
  return t >= r.from && t < r.to;
};

// ── Computers (an estimate) ──────────────────────────────────────────

export interface ComputeRate {
  /** A flat rate per running hour (wins over the per-resource rates). */
  hourlyUsd?: number;
  cpuHourUsd?: number;
  memoryGbHourUsd?: number;
  /** The size when the computer says none (its image or template fixes it). */
  defaultCpus?: number;
  defaultMemoryGb?: number;
}

/**
 * Default compute rates: ESTIMATES from the providers' public pay-as-you-go prices (late 2026:
 * vCPU ≈ $0.0504/h, memory ≈ $0.0162/GiB·h, both Daytona and E2B), and their default sizes
 * (Daytona 1 vCPU / 1 GiB, E2B 2 vCPU / 0.5 GiB). Disk, snapshots, egress and plan fees are not
 * counted. Set settings.costs.computeRates (or a computer's own hourly rate) to your real prices.
 */
export const DEFAULT_COMPUTE_RATES: Record<"daytona" | "e2b", Required<Omit<ComputeRate, "hourlyUsd">>> = {
  daytona: { cpuHourUsd: 0.0504, memoryGbHourUsd: 0.0162, defaultCpus: 1, defaultMemoryGb: 1 },
  e2b: { cpuHourUsd: 0.0504, memoryGbHourUsd: 0.0162, defaultCpus: 2, defaultMemoryGb: 0.5 },
};

export interface CostComputerInput {
  id: string;
  name?: string;
  kind: string;
  resources?: { cpus?: number; memoryMb?: number };
}

/** The computer's runtime state as the costs read it (sandbox/computers.ts ComputerRuntime). */
export interface CostComputerRuntimeInput {
  status: string;
  runningSince?: string;
  uptimeMs: number;
  activity?: Array<{ at: string; kind: string; status?: string; from?: string }>;
}

/** A computer's hourly rate and where it comes from. */
export function computerHourlyRate(c: CostComputerInput, settings?: CostSettings): { usd: number; source: "computer" | "settings" | "default"; cpus?: number; memoryGb?: number } | undefined {
  const own = settings?.computerHourlyUsd?.[c.id];
  if (typeof own === "number" && own >= 0) return { usd: own, source: "computer" };
  if (c.kind !== "daytona" && c.kind !== "e2b") return undefined;
  const def = DEFAULT_COMPUTE_RATES[c.kind];
  const set = settings?.computeRates?.[c.kind];
  if (typeof set?.hourlyUsd === "number" && set.hourlyUsd >= 0) return { usd: set.hourlyUsd, source: "settings" };
  const cpus = c.resources?.cpus ?? set?.defaultCpus ?? def.defaultCpus;
  const memoryGb = c.resources?.memoryMb !== undefined ? c.resources.memoryMb / 1024 : (set?.defaultMemoryGb ?? def.defaultMemoryGb);
  const usd = cpus * (set?.cpuHourUsd ?? def.cpuHourUsd) + memoryGb * (set?.memoryGbHourUsd ?? def.memoryGbHourUsd);
  return { usd: Math.round(usd * 1e6) / 1e6, source: set ? "settings" : "default", cpus, memoryGb };
}

/**
 * The computer's running periods [start, end) in epoch ms, from its activity (status changes)
 * and its current run. `complete`: the activity covers its whole uptime (older periods may have
 * rolled out of the activity, which keeps its last entries only).
 */
export function runningIntervals(rt: CostComputerRuntimeInput, now = Date.now()): { intervals: Array<[number, number]>; complete: boolean; firstAt?: number } {
  const changes = (rt.activity ?? []).filter((a) => a.kind === "status" && a.status).map((a) => ({ t: Date.parse(a.at), status: a.status! })).filter((a) => !Number.isNaN(a.t)).sort((a, b) => a.t - b.t);
  const intervals: Array<[number, number]> = [];
  let start: number | undefined;
  for (const c of changes) {
    if (c.status === "running") { if (start === undefined) start = c.t; }
    else if (start !== undefined) { intervals.push([start, c.t]); start = undefined; }
  }
  const since = rt.status === "running" && rt.runningSince ? Date.parse(rt.runningSince) : NaN;
  if (start !== undefined) intervals.push([Number.isNaN(since) ? start : Math.min(start, since), now]);
  else if (!Number.isNaN(since)) intervals.push([since, now]);
  const known = intervals.reduce((s, [a, b]) => s + Math.max(0, b - a), 0);
  const lifetime = fin(rt.uptimeMs) + (Number.isNaN(since) ? 0 : Math.max(0, now - since));
  return { intervals, complete: known + 60_000 >= lifetime, ...(changes[0] ? { firstAt: changes[0].t } : {}) };
}

export interface ComputerCostEstimate {
  id: string;
  name: string;
  kind: string;
  /** Running hours in the period. */
  hours: number;
  ratePerHourUsd: number;
  rateSource: "computer" | "settings" | "default";
  cpus?: number;
  memoryGb?: number;
  /** The estimate, USD (hours × rate). */
  usd: number;
  /** Running hours since it was created, and their estimate. */
  lifetimeHours: number;
  lifetimeUsd: number;
  /** Older running periods rolled out of its activity: the period's hours may be higher. */
  partial: boolean;
  status: string;
  /** Hours per local day of the period. */
  byDay: Record<string, number>;
}

/** Split [a, b) into hours per local day, clipped to the range. */
function hoursByDay(intervals: Array<[number, number]>, r: Pick<CostRange, "from" | "to">): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [a0, b0] of intervals) {
    let a = Math.max(a0, r.from);
    const b = Math.min(b0, r.to);
    while (a < b) {
      const end = Math.min(b, addDays(startOfDay(a), 1));
      const k = dayKey(a);
      out[k] = (out[k] ?? 0) + (end - a) / 3_600_000;
      a = end;
    }
  }
  return out;
}

/** Compute estimates of the remote computers (host is this server: not estimated). */
export function computerCostEstimates(
  computers: CostComputerInput[],
  runtimes: Record<string, CostComputerRuntimeInput | undefined>,
  range: Pick<CostRange, "from" | "to">,
  settings?: CostSettings,
  now = Date.now(),
): ComputerCostEstimate[] {
  const out: ComputerCostEstimate[] = [];
  for (const c of computers) {
    const rate = computerHourlyRate(c, settings);
    if (!rate) continue;
    const rt = runtimes[c.id] ?? { status: "missing", uptimeMs: 0 };
    const { intervals, complete, firstAt } = runningIntervals(rt, now);
    const byDay = hoursByDay(intervals, range);
    const hours = Object.values(byDay).reduce((s, h) => s + h, 0);
    const since = rt.status === "running" && rt.runningSince ? Date.parse(rt.runningSince) : NaN;
    const lifetimeHours = (fin(rt.uptimeMs) + (Number.isNaN(since) ? 0 : Math.max(0, now - since))) / 3_600_000;
    const round2 = (v: number) => Math.round(v * 100) / 100;
    out.push({
      id: c.id, name: c.name ?? c.id, kind: c.kind, hours: round2(hours), ratePerHourUsd: rate.usd, rateSource: rate.source,
      ...(rate.cpus !== undefined ? { cpus: rate.cpus } : {}), ...(rate.memoryGb !== undefined ? { memoryGb: rate.memoryGb } : {}),
      usd: roundUsd(hours * rate.usd), lifetimeHours: round2(lifetimeHours), lifetimeUsd: roundUsd(lifetimeHours * rate.usd),
      partial: !complete && (firstAt === undefined || firstAt > range.from), status: rt.status,
      byDay: Object.fromEntries(Object.entries(byDay).map(([k, v]) => [k, Math.round(v * 1000) / 1000])),
    });
  }
  return out.sort((a, b) => b.usd - a.usd || b.lifetimeUsd - a.lifetimeUsd);
}

/** The row id of the ephemeral machines of a provider in the compute estimates ("ephemeral-daytona"). */
export const ephemeralComputeId = (provider: string): string => `ephemeral-${provider}`;

/**
 * Compute estimates of the ephemeral machines (a Daytona/E2B sandbox made for one task run): one
 * row per provider, from the runs' recorded compute time (RunComputerContext.runningMs) at the
 * provider's rate for each run's size (settings.costs.computerHourlyUsd["ephemeral-daytona"] wins).
 * A run counts on the day it ended. Its own `computerHourlyUsd` id is ephemeralComputeId(provider).
 */
export function ephemeralComputeEstimates(
  tasks: CostTaskInput[],
  range: Pick<CostRange, "from" | "to">,
  settings?: CostSettings,
): ComputerCostEstimate[] {
  const rows = new Map<string, ComputerCostEstimate>();
  for (const task of tasks) {
    for (const run of task.runs ?? []) {
      const c = run.computer;
      if (c?.kind !== "ephemeral" || !(c.provider === "daytona" || c.provider === "e2b") || !(fin(c.runningMs) > 0)) continue;
      const id = ephemeralComputeId(c.provider);
      const rate = computerHourlyRate({ id, kind: c.provider, resources: { ...(c.cpus ? { cpus: c.cpus } : {}), ...(c.memoryMb ? { memoryMb: c.memoryMb } : {}) } }, settings);
      if (!rate) continue;
      const hours = fin(c.runningMs) / 3_600_000;
      const row = rows.get(id) ?? {
        id, name: `Ephemeral · ${c.provider === "daytona" ? "Daytona" : "E2B"}`, kind: c.provider, hours: 0, ratePerHourUsd: rate.usd, rateSource: rate.source,
        usd: 0, lifetimeHours: 0, lifetimeUsd: 0, partial: false, status: "ephemeral", byDay: {},
      };
      row.lifetimeHours += hours;
      row.lifetimeUsd += hours * rate.usd;
      const at = run.endedAt ?? run.startedAt;
      if (inRange(at, range)) {
        row.hours += hours;
        row.usd += hours * rate.usd;
        const k = dayKey(Date.parse(at));
        row.byDay[k] = (row.byDay[k] ?? 0) + hours;
      }
      rows.set(id, row);
    }
  }
  const round2 = (v: number) => Math.round(v * 100) / 100;
  return [...rows.values()].map((r) => ({
    ...r, hours: round2(r.hours), usd: roundUsd(r.usd), lifetimeHours: round2(r.lifetimeHours), lifetimeUsd: roundUsd(r.lifetimeUsd),
    // the rate of a run's size: the average rate of the period's runs
    ratePerHourUsd: r.hours > 0 ? Math.round((r.usd / r.hours) * 1e6) / 1e6 : r.ratePerHourUsd,
    byDay: Object.fromEntries(Object.entries(r.byDay).map(([k, v]) => [k, Math.round(v * 1000) / 1000])),
  })).sort((a, b) => b.usd - a.usd);
}

// ── Settings ─────────────────────────────────────────────────────────

export interface CostSettings {
  /** The instance's monthly budget, USD (metered spend: runs, chats, media, external costs). */
  monthlyBudgetUsd?: number;
  /** Alert thresholds as fractions of a budget (default [0.8, 1]). */
  thresholds?: number[];
  /** Compute rates per provider (estimates: see DEFAULT_COMPUTE_RATES). */
  computeRates?: Partial<Record<"daytona" | "e2b", ComputeRate>>;
  /** A computer's own hourly rate, USD (wins over its provider's). */
  computerHourlyUsd?: Record<string, number>;
  /** Subscription estimates without an input/output split: the share of input tokens (default 0.8). */
  subscriptionInputShare?: number;
}

export const DEFAULT_BUDGET_THRESHOLDS: readonly number[] = [0.8, 1];
export const DEFAULT_SUBSCRIPTION_INPUT_SHARE = 0.8;

/** Normalize settings.costs: invalid parts are left out and listed in `problems`. */
export function normalizeCostSettings(raw: unknown): { value: CostSettings | undefined; problems: string[] } {
  const problems: string[] = [];
  if (raw === undefined || raw === null) return { value: undefined, problems };
  if (typeof raw !== "object" || Array.isArray(raw)) return { value: undefined, problems: ["costs: an object"] };
  const r = raw as Record<string, unknown>;
  const out: CostSettings = {};
  const pos = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (r.monthlyBudgetUsd !== undefined && r.monthlyBudgetUsd !== null) {
    if (pos(r.monthlyBudgetUsd) && (r.monthlyBudgetUsd as number) > 0) out.monthlyBudgetUsd = r.monthlyBudgetUsd as number;
    else problems.push("costs.monthlyBudgetUsd: a positive number of USD");
  }
  if (r.thresholds !== undefined && r.thresholds !== null) {
    const list = Array.isArray(r.thresholds) ? r.thresholds : [];
    const ok = list.filter((t): t is number => typeof t === "number" && t > 0 && t <= 2);
    if (!Array.isArray(r.thresholds) || ok.length !== list.length || !ok.length) problems.push("costs.thresholds: fractions of the budget between 0 and 2, e.g. [0.8, 1]");
    if (ok.length) out.thresholds = [...new Set(ok.map((t) => Math.round(t * 1000) / 1000))].sort((a, b) => a - b).slice(0, 6);
  }
  if (r.computeRates !== undefined && r.computeRates !== null) {
    if (typeof r.computeRates !== "object") problems.push("costs.computeRates: { daytona?, e2b? }");
    else {
      const rates: CostSettings["computeRates"] = {};
      for (const [k, v] of Object.entries(r.computeRates as Record<string, unknown>)) {
        if (k !== "daytona" && k !== "e2b") { problems.push(`costs.computeRates.${k}: only daytona and e2b`); continue; }
        if (!v || typeof v !== "object") { problems.push(`costs.computeRates.${k}: an object`); continue; }
        const rate: ComputeRate = {};
        for (const f of ["hourlyUsd", "cpuHourUsd", "memoryGbHourUsd", "defaultCpus", "defaultMemoryGb"] as const) {
          const x = (v as Record<string, unknown>)[f];
          if (x === undefined || x === null) continue;
          if (pos(x)) rate[f] = x as number; else problems.push(`costs.computeRates.${k}.${f}: a number ≥ 0`);
        }
        if (Object.keys(rate).length) rates[k] = rate;
      }
      if (Object.keys(rates).length) out.computeRates = rates;
    }
  }
  if (r.computerHourlyUsd !== undefined && r.computerHourlyUsd !== null) {
    if (typeof r.computerHourlyUsd !== "object") problems.push("costs.computerHourlyUsd: { <computer id>: USD per hour }");
    else {
      const own: Record<string, number> = {};
      for (const [k, v] of Object.entries(r.computerHourlyUsd as Record<string, unknown>)) {
        if (pos(v)) own[k] = v as number; else problems.push(`costs.computerHourlyUsd.${k}: a number ≥ 0`);
      }
      if (Object.keys(own).length) out.computerHourlyUsd = own;
    }
  }
  if (r.subscriptionInputShare !== undefined && r.subscriptionInputShare !== null) {
    const s = r.subscriptionInputShare;
    if (typeof s === "number" && s >= 0 && s <= 1) out.subscriptionInputShare = s;
    else problems.push("costs.subscriptionInputShare: a fraction between 0 and 1");
  }
  return { value: Object.keys(out).length ? out : undefined, problems };
}

// ── Aggregation ──────────────────────────────────────────────────────

export interface CostTotals {
  /** What was billed (or will be): runs, chats, media, external costs. Not compute, not subscriptions. */
  meteredUsd: number;
  runsUsd: number;
  chatUsd: number;
  mediaUsd: number;
  externalUsd: number;
  /** The part of meteredUsd that is itself an estimate (runtime estimates behind a gateway, estimated external costs). */
  estimatedUsd: number;
  /** Metered tokens. */
  tokens: number;
  /** Personal plans: tokens and an estimated list-price equivalent (not billed, not in meteredUsd). */
  subscription: { tokens: number; listUsd: number; entries: number };
  /** Metered entries without a known price (in `tokens` and `entries`, $0 in the spend): their cost is unknown. */
  unpriced: { tokens: number; entries: number };
  /** Compute estimate (uptime × rate), shown apart. */
  computeEstimateUsd: number;
  entries: number;
  /**
   * Runs of external agents' workers (engine "external", in the totals above as metered or
   * subscription): what they actually cost and their pay-as-you-go equivalent.
   */
  externalWorkers: { actualUsd: number; equivalentUsd: number; tokens: number; entries: number };
}

export interface CostDay {
  date: string;
  meteredUsd: number;
  runsUsd: number;
  chatUsd: number;
  mediaUsd: number;
  externalUsd: number;
  computeUsd: number;
  subscriptionListUsd: number;
  tokens: number;
}

export interface BudgetStatus {
  budgetUsd: number;
  spentUsd: number;
  /** spent / budget (0..n). */
  used: number;
  remainingUsd: number;
  thresholds: number[];
  /** The thresholds reached. */
  reached: number[];
  over: boolean;
  /** The month (YYYY-MM) of an instance budget. */
  period?: string;
}

export interface CostSummary {
  currency: "USD";
  range: CostRangePreset;
  from: string;
  to: string;
  totals: CostTotals;
  daily: CostDay[];
  /** The top agents, missions, sources, engines and providers (5 each), for a glance. */
  top: { agents: CostBreakdownRow[]; missions: CostBreakdownRow[]; sources: CostBreakdownRow[]; engines: CostBreakdownRow[]; providers: CostBreakdownRow[] };
  computers: ComputerCostEstimate[];
  /** The instance's monthly budget against this month's metered spend. */
  budget?: BudgetStatus;
  /** Where the numbers are estimates or incomplete. */
  notes: string[];
}

const emptyTotals = (): CostTotals => ({
  meteredUsd: 0, runsUsd: 0, chatUsd: 0, mediaUsd: 0, externalUsd: 0, estimatedUsd: 0, tokens: 0,
  subscription: { tokens: 0, listUsd: 0, entries: 0 }, unpriced: { tokens: 0, entries: 0 }, computeEstimateUsd: 0, entries: 0,
  externalWorkers: { actualUsd: 0, equivalentUsd: 0, tokens: 0, entries: 0 },
});

function addEntry(t: CostTotals, e: CostEntry): void {
  t.entries++;
  if (e.kind === "run" && e.engine === "external") {
    t.externalWorkers.actualUsd += e.usd;
    t.externalWorkers.equivalentUsd += e.listUsd ?? e.usd;
    t.externalWorkers.tokens += e.tokens;
    t.externalWorkers.entries++;
  }
  if (e.billing === "subscription") {
    t.subscription.tokens += e.tokens;
    t.subscription.listUsd += e.listUsd ?? 0;
    t.subscription.entries++;
    return;
  }
  t.meteredUsd += e.usd;
  t.tokens += e.tokens;
  if (e.unpriced) { t.unpriced.tokens += e.tokens; t.unpriced.entries++; }
  if (e.estimated) t.estimatedUsd += e.usd;
  if (e.kind === "run") t.runsUsd += e.usd;
  else if (e.kind === "chat") t.chatUsd += e.usd;
  else if (e.kind === "media") t.mediaUsd += e.usd;
  else t.externalUsd += e.usd;
}

function roundTotals(t: CostTotals): CostTotals {
  return {
    ...t, meteredUsd: roundUsd(t.meteredUsd), runsUsd: roundUsd(t.runsUsd), chatUsd: roundUsd(t.chatUsd), mediaUsd: roundUsd(t.mediaUsd),
    externalUsd: roundUsd(t.externalUsd), estimatedUsd: roundUsd(t.estimatedUsd), computeEstimateUsd: roundUsd(t.computeEstimateUsd),
    subscription: { ...t.subscription, listUsd: roundUsd(t.subscription.listUsd) }, unpriced: { ...t.unpriced },
    externalWorkers: { ...t.externalWorkers, actualUsd: roundUsd(t.externalWorkers.actualUsd), equivalentUsd: roundUsd(t.externalWorkers.equivalentUsd) },
  };
}

/** A budget against what was spent: the share used and the thresholds reached. */
export function budgetStatus(spentUsd: number, budgetUsd: number, thresholds: readonly number[] = DEFAULT_BUDGET_THRESHOLDS, period?: string): BudgetStatus {
  const used = budgetUsd > 0 ? spentUsd / budgetUsd : 0;
  const list = [...thresholds].sort((a, b) => a - b);
  return {
    budgetUsd, spentUsd: roundUsd(spentUsd), used: Math.round(used * 10_000) / 10_000, remainingUsd: roundUsd(budgetUsd - spentUsd),
    thresholds: list, reached: list.filter((t) => used >= t - 1e-9), over: spentUsd >= budgetUsd, ...(period ? { period } : {}),
  };
}

/** The thresholds reached now that were not alerted yet (each threshold alerts once per budget and period). */
export function newThresholds(reached: readonly number[], alerted: readonly number[] | undefined): number[] {
  const done = new Set(alerted ?? []);
  return reached.filter((t) => !done.has(t));
}

export interface SummarizeOptions {
  computers?: ComputerCostEstimate[];
  /** This month's metered spend and the settings, for the budget. */
  monthSpentUsd?: number;
  settings?: CostSettings;
  now?: number;
  notes?: string[];
}

/** Totals, the daily trend, the top rows and the computers' estimates of a period. */
export function summarizeCosts(all: CostEntry[], range: CostRange, opts: SummarizeOptions = {}): CostSummary {
  const entries = all.filter((e) => inRange(e.at, range));
  const totals = emptyTotals();
  const days = new Map<string, CostDay>(range.days.map((d) => [d, { date: d, meteredUsd: 0, runsUsd: 0, chatUsd: 0, mediaUsd: 0, externalUsd: 0, computeUsd: 0, subscriptionListUsd: 0, tokens: 0 }]));
  for (const e of entries) {
    addEntry(totals, e);
    const day = days.get(dayKey(Date.parse(e.at)));
    if (!day) continue;
    if (e.billing === "subscription") { day.subscriptionListUsd += e.listUsd ?? 0; continue; }
    day.meteredUsd += e.usd;
    day.tokens += e.tokens;
    if (e.kind === "run") day.runsUsd += e.usd; else if (e.kind === "chat") day.chatUsd += e.usd; else if (e.kind === "media") day.mediaUsd += e.usd; else day.externalUsd += e.usd;
  }
  const computers = opts.computers ?? [];
  for (const c of computers) {
    totals.computeEstimateUsd += c.usd;
    for (const [d, h] of Object.entries(c.byDay)) {
      const day = days.get(d);
      if (day) day.computeUsd += h * c.ratePerHourUsd;
    }
  }
  const daily = [...days.values()].map((d) => ({
    ...d, meteredUsd: roundUsd(d.meteredUsd), runsUsd: roundUsd(d.runsUsd), chatUsd: roundUsd(d.chatUsd), mediaUsd: roundUsd(d.mediaUsd),
    externalUsd: roundUsd(d.externalUsd), computeUsd: roundUsd(d.computeUsd), subscriptionListUsd: roundUsd(d.subscriptionListUsd),
  }));
  const notes = [...(opts.notes ?? [])];
  if (totals.subscription.entries) notes.push("Subscription runs (personal plans) show an estimated list-price equivalent: not billed, not in the metered spend.");
  if (computers.length) notes.push("Compute is an estimate (running hours × a rate per provider and size), not a provider invoice; not in the metered spend.");
  if (computers.some((c) => c.partial)) notes.push("Some computers' older running periods are no longer in their activity: their hours may be higher.");
  if (totals.unpriced.entries) notes.push(`${totals.unpriced.tokens.toLocaleString("en-US")} tokens have no known price (unpriced: no cost recorded, e.g. a gateway model outside the price list): their cost is unknown, not $0.`);
  if (totals.estimatedUsd > 0) notes.push("Part of the metered spend is itself an estimate (runtime estimates behind a gateway, external costs reported as estimates).");
  const settings = opts.settings;
  const now = opts.now ?? Date.now();
  const budget = settings?.monthlyBudgetUsd && opts.monthSpentUsd !== undefined
    ? budgetStatus(opts.monthSpentUsd, settings.monthlyBudgetUsd, settings.thresholds ?? DEFAULT_BUDGET_THRESHOLDS, monthKey(now))
    : undefined;
  return {
    currency: "USD", range: range.range, from: new Date(range.from).toISOString(), to: new Date(range.to).toISOString(),
    totals: roundTotals(totals), daily,
    top: {
      agents: breakdownCosts(entries, "agent", { limit: 5 }), missions: breakdownCosts(entries, "mission", { limit: 5 }), sources: breakdownCosts(entries, "source", { limit: 5 }),
      engines: breakdownCosts(entries, "engine", { limit: 5 }), providers: breakdownCosts(entries, "provider", { limit: 5 }),
    },
    computers, ...(budget ? { budget } : {}), notes,
  };
}

export type CostDimension = "agent" | "mission" | "group" | "playbook" | "phase" | "engine" | "provider" | "model" | "computer" | "kind" | "source" | "task" | "day" | "profile" | "gateway";
export const COST_DIMENSIONS: readonly CostDimension[] = ["agent", "mission", "group", "playbook", "phase", "engine", "provider", "model", "computer", "kind", "source", "task", "day", "profile", "gateway"];

/** How a breakdown row is billed: metered (priced), a personal plan, tokens without a price, or a mix of them. */
export type CostRowBilling = "metered" | "subscription" | "unpriced" | "mixed";

export interface CostBreakdownRow {
  /** The group's key ("" for entries without one: "(none)"). */
  key: string;
  label: string;
  meteredUsd: number;
  runsUsd: number;
  chatUsd: number;
  mediaUsd: number;
  externalUsd: number;
  tokens: number;
  subscriptionTokens: number;
  subscriptionListUsd: number;
  subscriptionEntries: number;
  /** Metered tokens without a known price (part of `tokens`): their cost is unknown, not $0. */
  unpricedTokens: number;
  unpricedEntries: number;
  entries: number;
  /** metered (priced), subscription (a personal plan), unpriced (tokens, no price) or mixed. */
  billing: CostRowBilling;
  /** Share of the period's metered spend, 0..1. */
  share: number;
  /** provider / model rows of costsByProvider: the engines (labels) they ran on. */
  engines?: string[];
  /** engine / model rows of costsByProvider: the providers (labels) that billed them. */
  providers?: string[];
  /** mission / group / playbook: how many missions, and the metered spend per mission (cost per outcome). */
  missions?: number;
  perMissionUsd?: number;
  /** computer: the compute estimate of the period. */
  computeEstimateUsd?: number;
  /** mission: its budget (Mission.budgetUsd) and status. */
  budgetUsd?: number;
  status?: string;
}

/** The key and label of an entry for a dimension. */
function keyOf(e: CostEntry, by: CostDimension): [string, string] {
  switch (by) {
    case "agent": return [e.agent ?? "", e.agent ?? "(Polpo / no agent)"];
    case "mission": return [e.missionId ?? "", e.mission ?? (e.missionId ? e.missionId : "(no mission)")];
    case "group": return [e.group ?? "", e.group ?? "(no group)"];
    case "playbook": return [e.playbook ?? "", e.playbook ?? "(not from a playbook)"];
    case "phase": return [e.phase ?? "", e.phase ?? "(no phase)"];
    case "engine": return [e.engine ?? (e.kind === "media" || e.kind === "external" ? e.kind : ""), costEngineLabel(e.engine, e.kind)];
    case "provider": return [e.provider ?? "", costProviderLabel(e.provider)];
    case "model": return [e.model ?? "", e.model ?? "(unknown model)"];
    case "computer": return [e.computer ?? "", e.computer ?? "(no computer)"];
    case "kind": return [e.kind, e.kind];
    case "source": {
      const k = e.kind === "run" ? "runs" : e.kind === "media" ? "media" : e.source ?? e.kind;
      return [k, k];
    }
    case "task": return [e.taskId ?? "", e.taskTitle ?? e.taskId ?? "(no task)"];
    case "day": { const d = dayKey(Date.parse(e.at)); return [d, d]; }
    case "profile": return [e.profile ?? "", e.profile ?? "(no profile)"];
    case "gateway": return [e.gateway ?? "", e.gatewayLabel ?? e.gateway ?? "(no gateway)"];
  }
}

export interface BreakdownOptions {
  limit?: number;
  missions?: CostMissionInput[];
  computers?: ComputerCostEstimate[];
}

/** The period's entries grouped by a dimension, the most expensive first (subscription tokens alongside). */
export function breakdownCosts(entries: CostEntry[], by: CostDimension, opts: BreakdownOptions = {}): CostBreakdownRow[] {
  type Acc = CostBreakdownRow & { missionSet: Set<string> };
  const rows = new Map<string, Acc>();
  const emptyRow = (key: string, label: string): Acc => ({
    key, label, meteredUsd: 0, runsUsd: 0, chatUsd: 0, mediaUsd: 0, externalUsd: 0, tokens: 0, subscriptionTokens: 0, subscriptionListUsd: 0,
    subscriptionEntries: 0, unpricedTokens: 0, unpricedEntries: 0, entries: 0, billing: "metered", share: 0, missionSet: new Set(),
  });
  let metered = 0;
  for (const e of entries) {
    const [key, label] = keyOf(e, by);
    let row = rows.get(key);
    if (!row) {
      row = emptyRow(key, label);
      rows.set(key, row);
    }
    row.entries++;
    if (e.missionId) row.missionSet.add(e.missionId);
    if (e.billing === "subscription") { row.subscriptionTokens += e.tokens; row.subscriptionListUsd += e.listUsd ?? 0; row.subscriptionEntries++; continue; }
    metered += e.usd;
    row.meteredUsd += e.usd;
    row.tokens += e.tokens;
    if (e.unpriced) { row.unpricedTokens += e.tokens; row.unpricedEntries++; }
    if (e.kind === "run") row.runsUsd += e.usd; else if (e.kind === "chat") row.chatUsd += e.usd; else if (e.kind === "media") row.mediaUsd += e.usd; else row.externalUsd += e.usd;
  }
  // computers: their compute estimate too (also the ones nothing ran on in the period)
  if (by === "computer") {
    for (const c of opts.computers ?? []) {
      let row = rows.get(c.id);
      if (!row) {
        row = emptyRow(c.id, c.name);
        rows.set(c.id, row);
      }
      row.label = c.name;
      row.computeEstimateUsd = c.usd;
    }
  }
  const missionById = new Map((opts.missions ?? []).map((m) => [m.id, m]));
  const out = [...rows.values()].map(({ missionSet, ...r }) => {
    const row: CostBreakdownRow = {
      ...r, meteredUsd: roundUsd(r.meteredUsd), runsUsd: roundUsd(r.runsUsd), chatUsd: roundUsd(r.chatUsd), mediaUsd: roundUsd(r.mediaUsd),
      externalUsd: roundUsd(r.externalUsd), subscriptionListUsd: roundUsd(r.subscriptionListUsd), share: metered > 0 ? Math.round((r.meteredUsd / metered) * 10_000) / 10_000 : 0,
      billing: rowBilling(r),
    };
    if ((by === "group" || by === "playbook") && missionSet.size) {
      row.missions = missionSet.size;
      row.perMissionUsd = roundUsd(r.meteredUsd / missionSet.size);
    }
    if (by === "mission" && r.key) {
      const m = missionById.get(r.key);
      if (m?.budgetUsd) row.budgetUsd = m.budgetUsd;
      if (m?.status) row.status = m.status;
    }
    return row;
  });
  out.sort(by === "day" ? (a, b) => a.key.localeCompare(b.key) : (a, b) => (b.meteredUsd + (b.computeEstimateUsd ?? 0)) - (a.meteredUsd + (a.computeEstimateUsd ?? 0)) || b.subscriptionListUsd - a.subscriptionListUsd || b.entries - a.entries);
  return opts.limit ? out.slice(0, opts.limit) : out;
}

/** metered (only priced entries), subscription (only a plan), unpriced (only tokens without a price), else mixed. */
function rowBilling(r: Pick<CostBreakdownRow, "entries" | "subscriptionEntries" | "unpricedEntries">): CostRowBilling {
  const priced = r.entries - r.subscriptionEntries - r.unpricedEntries;
  const kinds = [priced > 0, r.subscriptionEntries > 0, r.unpricedEntries > 0].filter(Boolean).length;
  if (kinds > 1) return "mixed";
  return r.subscriptionEntries > 0 ? "subscription" : r.unpricedEntries > 0 ? "unpriced" : "metered";
}

// ── By engine, provider and model ────────────────────────────────────

export interface CostProviderTotals {
  meteredUsd: number;
  /** Metered tokens (unpriced included). */
  tokens: number;
  subscriptionTokens: number;
  /** Estimated list-price equivalent of the subscription tokens (not billed, not in meteredUsd). */
  subscriptionListUsd: number;
  subscriptionEntries: number;
  unpricedTokens: number;
  unpricedEntries: number;
  entries: number;
}

/** Spend split by engine (Polpo, Claude Code, Codex, OpenCode, CLIs), provider or gateway, and model. */
export interface CostProviderBreakdown {
  totals: CostProviderTotals;
  engines: CostBreakdownRow[];
  providers: CostBreakdownRow[];
  models: CostBreakdownRow[];
}

/**
 * The period's entries by engine, by provider (who bills: an API key's provider, Bedrock, Vertex,
 * a gateway, a personal plan, an image gateway, an external service) and by model, with
 * subscription tokens (not billed) and unpriced tokens (cost unknown) kept apart from the spend.
 * Provider and model rows list the engines they ran on; engine and model rows the providers.
 */
export function costsByProvider(entries: CostEntry[], opts: { limit?: number } = {}): CostProviderBreakdown {
  const totals: CostProviderTotals = { meteredUsd: 0, tokens: 0, subscriptionTokens: 0, subscriptionListUsd: 0, subscriptionEntries: 0, unpricedTokens: 0, unpricedEntries: 0, entries: 0 };
  const related = { engines: new Map<string, Set<string>>(), providers: new Map<string, Set<string>>(), models: new Map<string, Set<string>>() };
  const relate = (m: Map<string, Set<string>>, key: string, label: string) => {
    let s = m.get(key);
    if (!s) m.set(key, (s = new Set()));
    s.add(label);
  };
  for (const e of entries) {
    totals.entries++;
    if (e.billing === "subscription") { totals.subscriptionTokens += e.tokens; totals.subscriptionListUsd += e.listUsd ?? 0; totals.subscriptionEntries++; }
    else {
      totals.meteredUsd += e.usd;
      totals.tokens += e.tokens;
      if (e.unpriced) { totals.unpricedTokens += e.tokens; totals.unpricedEntries++; }
    }
    const [engineKey, engineLabel] = keyOf(e, "engine");
    const [providerKey, providerLabel] = keyOf(e, "provider");
    const [modelKey] = keyOf(e, "model");
    relate(related.engines, engineKey, providerLabel);
    relate(related.providers, providerKey, engineLabel);
    relate(related.models, modelKey, `${engineLabel}\u0000${providerLabel}`);
  }
  const lim = opts.limit ? { limit: opts.limit } : {};
  const engines = breakdownCosts(entries, "engine", lim).map((r) => ({ ...r, providers: [...(related.engines.get(r.key) ?? [])].sort() }));
  const providers = breakdownCosts(entries, "provider", lim).map((r) => ({ ...r, engines: [...(related.providers.get(r.key) ?? [])].sort() }));
  const models = breakdownCosts(entries, "model", lim).map((r) => {
    const pairs = [...(related.models.get(r.key) ?? [])].map((p) => p.split("\u0000") as [string, string]);
    return { ...r, engines: [...new Set(pairs.map((p) => p[0]))].sort(), providers: [...new Set(pairs.map((p) => p[1]))].sort() };
  });
  return {
    totals: { ...totals, meteredUsd: roundUsd(totals.meteredUsd), subscriptionListUsd: roundUsd(totals.subscriptionListUsd) },
    engines, providers, models,
  };
}

/** A dollar amount for texts: $0, $0.0042, $12.30. */
export const costUsdText = (v: number): string => (v === 0 ? "$0" : Math.abs(v) < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);

/** The summary in a few lines, for text outputs (MCP, Polpo's tools). */
export function describeCostSummary(s: CostSummary): string {
  const t = s.totals;
  const lines = [
    `${s.range === "custom" ? `${s.from.slice(0, 10)} → ${s.to.slice(0, 10)}` : s.range}: metered spend ${costUsdText(t.meteredUsd)}`
      + ` (runs ${costUsdText(t.runsUsd)}, chats ${costUsdText(t.chatUsd)}, media ${costUsdText(t.mediaUsd)}, external ${costUsdText(t.externalUsd)})`
      + ` · ${t.tokens.toLocaleString("en-US")} tokens`,
  ];
  if (t.subscription.entries) lines.push(`subscriptions (not billed): ${t.subscription.tokens.toLocaleString("en-US")} tokens ≈ ${costUsdText(t.subscription.listUsd)} at list price (estimate)`);
  if (t.externalWorkers?.entries) lines.push(`external workers: ${t.externalWorkers.entries} run${t.externalWorkers.entries === 1 ? "" : "s"}, ${t.externalWorkers.tokens.toLocaleString("en-US")} tokens · actual ${costUsdText(t.externalWorkers.actualUsd)} · pay-as-you-go equivalent ${costUsdText(t.externalWorkers.equivalentUsd)}`);
  if (t.unpriced?.entries) lines.push(`unpriced: ${t.unpriced.tokens.toLocaleString("en-US")} tokens without a known price (cost unknown, not $0)`);
  if (s.computers.length) lines.push(`compute (estimate): ${costUsdText(t.computeEstimateUsd)} — ${s.computers.map((c) => `${c.name} ${c.hours} h × ${costUsdText(c.ratePerHourUsd)}/h`).join(", ")}`);
  if (s.budget) lines.push(`monthly budget ${s.budget.period}: ${costUsdText(s.budget.spentUsd)} of ${costUsdText(s.budget.budgetUsd)} (${Math.round(s.budget.used * 100)}%)${s.budget.over ? " · OVER BUDGET" : ""}`);
  if (s.top.agents.length) lines.push(`top agents: ${s.top.agents.map((r) => `${r.label} ${costUsdText(r.meteredUsd)}`).join(", ")}`);
  if (s.top.missions.length) lines.push(`top missions: ${s.top.missions.map((r) => `${r.label} ${costUsdText(r.meteredUsd)}`).join(", ")}`);
  return lines.join("\n");
}

/** Breakdown rows as text lines. */
export function describeCostRows(rows: CostBreakdownRow[]): string {
  const tok = (n: number) => n.toLocaleString("en-US");
  return rows.map((r) => {
    // a row billed only by a plan or only unpriced: never "$0"
    const amount = r.billing === "subscription" ? "subscription (not billed)" : r.billing === "unpriced" ? "unpriced (cost unknown)" : costUsdText(r.meteredUsd);
    return `- ${r.label}: ${amount}${r.share ? ` (${Math.round(r.share * 100)}%)` : ""}`
      + (r.tokens && r.billing !== "unpriced" ? ` · ${tok(r.tokens)} tokens` : "")
      + (r.providers?.length ? ` · via ${r.providers.join(", ")}` : "")
      + (r.engines?.length ? ` · on ${r.engines.join(", ")}` : "")
      + (r.missions ? ` · ${r.missions} mission${r.missions === 1 ? "" : "s"}, ${costUsdText(r.perMissionUsd ?? 0)} each` : "")
      + (r.computeEstimateUsd ? ` · compute ≈ ${costUsdText(r.computeEstimateUsd)}` : "")
      + (r.subscriptionTokens ? ` · subscription ${tok(r.subscriptionTokens)} tokens ≈ ${costUsdText(r.subscriptionListUsd)} at list price (not billed)` : "")
      + (r.unpricedTokens ? ` · unpriced ${tok(r.unpricedTokens)} tokens (no price: cost unknown)` : "")
      + (r.budgetUsd ? ` · budget ${costUsdText(r.budgetUsd)}` : "");
  }).join("\n");
}

/** The split by engine, provider and model as text (MCP, Polpo's tools). */
export function describeCostsByProvider(b: CostProviderBreakdown): string {
  const t = b.totals;
  if (!t.entries) return "No spend in this period.";
  const head = [`metered spend ${costUsdText(t.meteredUsd)} · ${t.tokens.toLocaleString("en-US")} metered tokens`];
  if (t.subscriptionEntries) head.push(`subscription (not billed): ${t.subscriptionTokens.toLocaleString("en-US")} tokens ≈ ${costUsdText(t.subscriptionListUsd)} at list price`);
  if (t.unpricedEntries) head.push(`unpriced: ${t.unpricedTokens.toLocaleString("en-US")} tokens without a known price (cost unknown, not $0)`);
  return [
    head.join("\n"),
    "by engine:", describeCostRows(b.engines),
    "by provider:", describeCostRows(b.providers),
    "by model:", describeCostRows(b.models),
  ].join("\n");
}

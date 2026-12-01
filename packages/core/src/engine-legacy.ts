/**
 * Today's engine configuration ⇄ gateways and engine profiles (model-gateways.ts, engine-profiles.ts).
 *
 * - projectLegacyConfig: reads settings.harnesses, agent.engine, the CLI accounts, the custom
 *   providers and the providers this server detects (env / OAuth) and derives gateways, default
 *   profiles and one selection per agent. Nothing is written: the configuration stays as it is.
 * - toHarnessSettings / toHarnessesSettings / toAgentEngine / toPolpoAgentFields: materialize a
 *   gateway or a resolved engine back into today's shapes (settings.harnesses.<harness>,
 *   agent.engine with engine.upstream / engine.openCode), so resolveHarnessAuth and the model relay
 *   work unchanged.
 *
 * The round trip project → resolve → materialize gives back today's agent engines and harness
 * settings (golden tests: src/__tests__/engine-profiles-golden.test.ts).
 */
import {
  HARNESS_EFFORTS, HARNESS_IDS, HARNESS_NAMES, OPENCODE_PROVIDERS, engineUpstream, harnessesSettingsOf, parseAgentEngine,
  type AgentHarnessEngine, type ClaudeCodeHarnessSettings, type CodexHarnessSettings, type GatewayPricing, type HarnessEffort,
  type HarnessesSettings, type HarnessGatewaySettings, type HarnessId, type OpenCodeHarnessSettings, type OpenCodeProviderId,
} from "./harnesses.js";
import { CLI_IDS, CLI_NAMES, type AgentCliEngine, type CliAccount, type CliId, type CliSettings } from "./cli-engine.js";
import {
  type GatewayModelCatalog, type ModelGateway, type ModelGatewayFormat, type ModelGatewayKind,
} from "./model-gateways.js";
import {
  ENGINE_EFFORTS, type EngineEffort, type EngineParams, type EngineProfile, type EngineSelection, type ResolvedEngine,
} from "./engine-profiles.js";
import { normalizeTaskEngineOverride, type TaskEngineOverride } from "./task-engine-override.js";
import { parseStoredProvider } from "./provider-config.js";
import { parseModelSpec } from "./model-spec.js";
import { PROVIDERS_VAULT_OWNER } from "./vault-store.js";
import type { ProviderConfig } from "./types.js";

type AnyHarnessSettings = ClaudeCodeHarnessSettings | CodexHarnessSettings | OpenCodeHarnessSettings;

/** Key-order independent JSON (for structural equality and dedup). */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}
const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "x";
const isHarnessEffort = (e: unknown): e is HarnessEffort => typeof e === "string" && (HARNESS_EFFORTS as readonly string[]).includes(e);

// ── Materializer ───────────────────────────────────────────────────────

function gatewayPricing(g: ModelGateway): GatewayPricing | undefined {
  if (!g.pricing) return undefined;
  const { billing: _b, ...rest } = g.pricing;
  return Object.keys(rest).length ? structuredClone(rest) : undefined;
}

function gatewayModels(c: GatewayModelCatalog | undefined, harness: HarnessId): HarnessGatewaySettings["models"] {
  if (!c?.main) return undefined;
  if (harness === "opencode") return { main: c.main };
  return { main: c.main, ...(c.haiku ? { haiku: c.haiku } : {}), ...(c.sonnet ? { sonnet: c.sonnet } : {}), ...(c.opus ? { opus: c.opus } : {}) };
}

export class EngineMaterializeError extends Error {
  constructor(message: string) { super(message); this.name = "EngineMaterializeError"; }
}

/**
 * A gateway as today's settings.harnesses.<harness> (without `model` unless given), or an error
 * when that harness cannot use it. `providerOptions` (OpenCode): the profile's, else the gateway's.
 */
export function toHarnessSettings(
  g: ModelGateway,
  harness: HarnessId,
  opts: { model?: string; providerOptions?: Record<string, unknown> } = {},
): AnyHarnessSettings {
  const fail = (why: string): never => { throw new EngineMaterializeError(`${HARNESS_NAMES[harness]} cannot use gateway "${g.id}" (${g.kind}): ${why}`); };
  if (g.source === "env" || g.source === "oauth") fail("a harness never uses this server's environment or OAuth logins");
  const ref = g.credentialRef ? { credentialRef: { ...g.credentialRef } } : {};
  const pricing = gatewayPricing(g);
  let out: AnyHarnessSettings;
  switch (g.kind) {
    case "provider-api":
      if (harness === "claude-code") { if (g.provider !== "anthropic") fail("Claude Code speaks Anthropic's API"); out = { auth: "api-key", ...ref }; }
      else if (harness === "codex") { if (g.provider !== "openai") fail("Codex speaks OpenAI's API"); out = { auth: "api-key", ...ref }; }
      else {
        if (!g.provider || !(g.provider in OPENCODE_PROVIDERS)) fail(`OpenCode runs with a key on ${Object.keys(OPENCODE_PROVIDERS).join(", ")}`);
        out = { auth: "api-key", provider: g.provider as OpenCodeProviderId, ...ref };
      }
      break;
    case "bedrock":
      if (harness === "codex") fail("Codex has no Bedrock authentication");
      out = { auth: "bedrock", ...ref, ...(g.bedrock ? { bedrock: { ...g.bedrock } } : {}) } as AnyHarnessSettings;
      break;
    case "vertex":
      if (harness !== "claude-code") fail("only Claude Code runs on Vertex AI");
      out = { auth: "vertex", ...ref, ...(g.vertex ? { vertex: { ...g.vertex } } : {}) } as ClaudeCodeHarnessSettings;
      break;
    case "vercel-ai-gateway":
      out = { auth: "ai-gateway", gateway: { ...ref, ...(g.baseUrl ? { baseUrl: g.baseUrl } : {}), ...(pricing ? { pricing } : {}) } };
      break;
    case "custom": {
      const format = g.format as ModelGatewayFormat | undefined;
      if (!format || format === "google") fail("a custom gateway speaks anthropic, openai-responses or openai-chat");
      if (harness === "claude-code" && format !== "anthropic") fail(`Claude Code speaks the Anthropic format, not "${format}"`);
      if (harness === "codex" && format !== "openai-responses") fail(`Codex speaks the OpenAI Responses format, not "${format}"`);
      const models = gatewayModels(g.models, harness);
      const gateway: HarnessGatewaySettings = {
        ...(g.preset ? { preset: g.preset } : {}), format: format as HarnessGatewaySettings["format"], baseUrl: g.baseUrl!, authScheme: g.authScheme ?? "bearer", ...ref,
        ...(g.headers ? { headers: structuredClone(g.headers) } : {}), ...(models ? { models } : {}),
        ...(g.nonClaude && harness === "claude-code" ? { nonClaude: true } : {}), ...(pricing ? { pricing } : {}),
      };
      out = { auth: "gateway", gateway };
      break;
    }
    case "chatgpt-subscription":
      if (harness !== "codex") fail("a ChatGPT plan runs only Codex");
      out = { auth: "chatgpt", ...ref };
      break;
    case "cli-plan":
      return fail("a CLI plan runs only the official CLI (harness \"cli\")");
  }
  if (harness === "opencode") {
    const po = opts.providerOptions ?? g.providerOptions;
    if (po) (out as OpenCodeHarnessSettings).providerOptions = structuredClone(po);
  }
  if (opts.model) out.model = opts.model;
  return out;
}

/** The model a harness setting runs when the agent names none (resolveHarnessAuth's fallback). */
function settingsModel(s: { model?: string; gateway?: HarnessGatewaySettings } | undefined): string | undefined {
  return s?.gateway?.models?.main ?? s?.model;
}

export interface MaterializeContext {
  gateways: readonly ModelGateway[];
  /** The instance's harness settings the engine runs against (today's, or toHarnessesSettings). */
  settings: HarnessesSettings | undefined;
}

/**
 * A resolved engine as today's agent.engine: undefined for Polpo's engine (see toPolpoAgentFields),
 * a CLI engine, or a harness engine. The agent gets its own upstream (engine.upstream; OpenCode:
 * engine.openCode, the name the dashboard reads) only when its gateway differs from the instance
 * setting; a copy of the instance gateway with its own key becomes engine.credentialRef. The model
 * is written only when it differs from the one the settings would run.
 */
export function toAgentEngine(resolved: ResolvedEngine, ctx: MaterializeContext): AgentHarnessEngine | AgentCliEngine | undefined {
  const p = resolved.params;
  if (resolved.harness === "polpo") return undefined;
  const g = resolved.gateway ? ctx.gateways.find((x) => x.id === resolved.gateway) : undefined;
  if (resolved.harness === "cli") {
    const account = p.cliAccount;
    const cli: CliId | undefined = g?.cli?.cli ?? p.cli;
    if (!cli) throw new EngineMaterializeError("the CLI engine needs a CLI (a CLI plan gateway or params.cli)");
    return {
      type: "cli", cli,
      ...(account ? { account } : {}),
      ...(resolved.model ? { model: resolved.model } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
      ...(p.args?.length ? { args: [...p.args] } : {}),
      ...(isHarnessEffort(p.effort) ? { effort: p.effort } : {}),
      ...(p.maxBudgetUsd !== undefined && cli === "claude" ? { maxBudgetUsd: p.maxBudgetUsd } : {}),
    };
  }
  const harness = resolved.harness;
  const engine: AgentHarnessEngine = { harness };
  const instance = ctx.settings?.[harness] as AnyHarnessSettings | undefined;
  const { model: _im, ...base } = (instance ?? {}) as AnyHarnessSettings & { model?: string };
  let upstream: AnyHarnessSettings | undefined;
  if (g) {
    const candidate = toHarnessSettings(g, harness, p.providerOptions ? { providerOptions: p.providerOptions } : {});
    if (!instance || !same(candidate, base)) {
      const cloned = g.cloneOf ? ctx.gateways.find((x) => x.id === g.cloneOf) : undefined;
      const clonedCandidate = cloned ? toHarnessSettings(cloned, harness, p.providerOptions ? { providerOptions: p.providerOptions } : {}) : undefined;
      if (instance && clonedCandidate && same(clonedCandidate, base) && g.credentialRef) engine.credentialRef = { ...g.credentialRef };
      else upstream = candidate;
    }
  } else if (p.providerOptions && harness === "opencode" && instance && !same(p.providerOptions, (instance as OpenCodeHarnessSettings).providerOptions)) {
    upstream = { ...(base as OpenCodeHarnessSettings), providerOptions: structuredClone(p.providerOptions) };
  }
  const runsModel = upstream ? settingsModel(upstream) : settingsModel(instance);
  if (resolved.model && resolved.model !== runsModel) engine.model = resolved.model;
  if (p.permissionMode) engine.permissionMode = p.permissionMode;
  if (isHarnessEffort(p.effort)) engine.effort = p.effort;
  if (p.maxBudgetUsd !== undefined) engine.maxBudgetUsd = p.maxBudgetUsd;
  if (p.loopGuardSteps !== undefined) engine.loopGuardSteps = p.loopGuardSteps;
  if (upstream) {
    if (harness === "opencode") engine.openCode = upstream as OpenCodeHarnessSettings;
    else engine.upstream = upstream;
  }
  return engine;
}

/** Polpo's engine: the agent fields a resolved engine sets (model "provider:model", reasoning, maxTurns). */
export function toPolpoAgentFields(resolved: ResolvedEngine): { model?: string; reasoning?: EngineEffort; maxTurns?: number } {
  if (resolved.harness !== "polpo") return {};
  return {
    ...(resolved.model ? { model: resolved.model } : {}),
    ...(resolved.params.effort ? { reasoning: resolved.params.effort } : {}),
    ...(resolved.params.maxTurns !== undefined ? { maxTurns: resolved.params.maxTurns } : {}),
  };
}

// ── Projection ─────────────────────────────────────────────────────────

/** A provider this server detects (src/setup/providers.ts detectProviders). */
export interface DetectedProviderInput {
  name: string;
  source: "env" | "oauth" | "none";
  envVar?: string;
}

export interface LegacyAgentInput {
  name: string;
  engine?: unknown;
  model?: string;
  reasoning?: unknown;
  maxTurns?: number;
}

export interface LegacyConfigInput {
  settings?: { harnesses?: unknown } | undefined;
  /** Root `providers` (custom providers). */
  providers?: Record<string, unknown> | undefined;
  agents?: readonly LegacyAgentInput[];
}

export interface LegacyEngineProjection {
  gateways: ModelGateway[];
  profiles: EngineProfile[];
  /** The instance level of the cascade (Polpo's engine by default). */
  instance: EngineSelection;
  /** The default profile of each engine that has settings ("polpo", "claude-code", "codex", "opencode", "cli-claude", "cli-codex"). */
  defaults: Partial<Record<HarnessId | "polpo" | `cli-${CliId}`, string>>;
  /** Each agent's level of the cascade. */
  agents: Record<string, EngineSelection>;
  /** Kept from settings.harnesses (not gateway or profile data). */
  enabled: HarnessId[];
  allowHost?: boolean;
  cli?: CliSettings;
  warnings: string[];
}

/** The gateway today's harness settings point to (without id and label). */
function gatewayOfHarnessSettings(h: AnyHarnessSettings, harness: HarnessId): Omit<ModelGateway, "id"> {
  const ref = h.credentialRef ? { credentialRef: { ...h.credentialRef } } : {};
  const po = harness === "opencode" && (h as OpenCodeHarnessSettings).providerOptions ? { providerOptions: structuredClone((h as OpenCodeHarnessSettings).providerOptions!) } : {};
  const g = h.gateway;
  switch (h.auth) {
    case "api-key": {
      const provider = harness === "claude-code" ? "anthropic" : harness === "codex" ? "openai" : (h as OpenCodeHarnessSettings).provider!;
      return { kind: "provider-api", source: "settings", provider, ...ref, ...po };
    }
    case "bedrock":
      return { kind: "bedrock", source: "settings", ...ref, ...((h as ClaudeCodeHarnessSettings).bedrock ? { bedrock: { ...(h as ClaudeCodeHarnessSettings).bedrock! } } : {}), ...po };
    case "vertex":
      return { kind: "vertex", source: "settings", ...ref, ...((h as ClaudeCodeHarnessSettings).vertex ? { vertex: { ...(h as ClaudeCodeHarnessSettings).vertex! } } : {}) };
    case "chatgpt":
      return { kind: "chatgpt-subscription", source: "settings", provider: "openai", ...ref, pricing: { billing: "subscription" } };
    case "ai-gateway":
      return {
        kind: "vercel-ai-gateway", source: "settings",
        ...(g?.credentialRef ? { credentialRef: { ...g.credentialRef } } : {}), ...(g?.baseUrl ? { baseUrl: g.baseUrl } : {}),
        ...(g?.pricing ? { pricing: structuredClone(g.pricing) } : {}), ...po,
      };
    case "gateway":
      return {
        kind: "custom", source: "settings",
        ...(g?.preset ? { preset: g.preset } : {}), format: g!.format ?? "openai-chat", baseUrl: g!.baseUrl!, authScheme: g!.authScheme ?? "bearer",
        ...(g?.credentialRef ? { credentialRef: { ...g.credentialRef } } : {}), ...(g?.headers ? { headers: structuredClone(g.headers) } : {}),
        ...(g?.models ? { models: { ...g.models } } : {}), ...(g?.nonClaude ? { nonClaude: true } : {}), ...(g?.pricing ? { pricing: structuredClone(g.pricing) } : {}), ...po,
      };
  }
}

function idHint(g: Omit<ModelGateway, "id">): string {
  switch (g.kind) {
    case "provider-api": return `${slug(g.provider ?? "provider")}-api`;
    case "bedrock": return `bedrock-${slug(g.bedrock?.region ?? "aws")}`;
    case "vertex": return `vertex-${slug(g.vertex?.region ?? "gcp")}`;
    case "vercel-ai-gateway": return "vercel-ai-gateway";
    case "custom": {
      if (g.preset && g.preset !== "custom") return g.preset;
      try { return slug(new URL(g.baseUrl!).hostname); } catch { return "gateway"; }
    }
    case "chatgpt-subscription": return `chatgpt-${slug(g.credentialRef?.owner ?? "plan")}`;
    case "cli-plan": return `cli-${g.cli!.cli}-${slug(g.cli!.owner ?? "plan")}`;
  }
}

const KIND_LABELS: Record<ModelGatewayKind, string> = {
  "provider-api": "API", bedrock: "Amazon Bedrock", vertex: "Google Vertex AI", "vercel-ai-gateway": "Vercel AI Gateway",
  custom: "Gateway", "chatgpt-subscription": "ChatGPT plan", "cli-plan": "CLI plan",
};

function labelOf(g: Omit<ModelGateway, "id">): string {
  if (g.kind === "provider-api") {
    const p = g.provider && g.provider in OPENCODE_PROVIDERS ? OPENCODE_PROVIDERS[g.provider as OpenCodeProviderId].name : g.provider;
    return `${p ?? "Provider"} API`;
  }
  if (g.kind === "bedrock" && g.bedrock) return `Amazon Bedrock (${g.bedrock.region})`;
  if (g.kind === "custom") { try { return `Gateway ${new URL(g.baseUrl!).host}`; } catch { return "Gateway"; } }
  if (g.kind === "chatgpt-subscription" && g.credentialRef) return `ChatGPT plan (${g.credentialRef.owner})`;
  if (g.kind === "cli-plan" && g.cli) return `${CLI_NAMES[g.cli.cli]} · ${g.cli.owner ?? "plan"}`;
  return KIND_LABELS[g.kind];
}

const PROVIDER_API_FORMAT: Record<string, ModelGatewayFormat> = {
  "openai-completions": "openai-chat", "openai-responses": "openai-responses", "anthropic-messages": "anthropic", "azure-openai-responses": "openai-responses",
};

/** A custom provider (root `providers`, key in the vault section "$providers") as a gateway. */
export function gatewayOfCustomProvider(id: string, raw: unknown): ModelGateway | undefined {
  const p: ProviderConfig | undefined = parseStoredProvider(raw);
  if (!p?.baseUrl) return undefined;
  const ref = { owner: PROVIDERS_VAULT_OWNER, service: id };
  const auth = p.auth;
  const headers: NonNullable<ModelGateway["headers"]> = [];
  let authScheme: ModelGateway["authScheme"] = "none";
  let credentialRef: ModelGateway["credentialRef"];
  if (auth?.type === "bearer" || auth?.type === "x-api-key") { authScheme = auth.type; credentialRef = ref; }
  else if (auth?.type === "header" && auth.headerName) headers.push({ name: auth.headerName, credentialRef: ref, ...(auth.prefix ? { prefix: auth.prefix } : {}) });
  for (const [name, value] of Object.entries(p.headers ?? {})) headers.push({ name, value });
  const models = (p.models ?? []).map((m) => m.id);
  const priced = (p.models ?? []).filter((m) => m.cost);
  return {
    id: `provider-${slug(id)}`, label: p.label ?? id, kind: "custom", source: "custom-provider", provider: id,
    format: PROVIDER_API_FORMAT[p.api ?? "openai-completions"] ?? "openai-chat", baseUrl: p.baseUrl, authScheme,
    ...(credentialRef ? { credentialRef } : {}), ...(headers.length ? { headers } : {}),
    ...(models.length ? { models: { available: models } } : {}),
    ...(priced.length ? {
      pricing: {
        models: Object.fromEntries(priced.map((m) => [m.id, {
          inputPerM: m.cost!.input, outputPerM: m.cost!.output,
          ...(m.cost!.cacheRead ? { cacheReadPerM: m.cost!.cacheRead } : {}), ...(m.cost!.cacheWrite ? { cacheWritePerM: m.cost!.cacheWrite } : {}),
        }])),
      },
    } : {}),
  };
}

/** A provider this server detects (env key or OAuth profile) as a derived, read-only gateway. */
export function gatewayOfDetectedProvider(d: DetectedProviderInput): ModelGateway | undefined {
  if (d.source !== "env" && d.source !== "oauth") return undefined;
  const kind: ModelGatewayKind = d.name === "amazon-bedrock" ? "bedrock" : d.name === "google-vertex" ? "vertex" : d.name === "vercel-ai-gateway" ? "vercel-ai-gateway"
    : d.name === "openai-codex" && d.source === "oauth" ? "chatgpt-subscription" : "provider-api";
  return {
    id: `${d.source}-${slug(d.name)}`, label: `${d.name} (${d.source === "env" ? "environment" : "OAuth sign-in"})`, kind, source: d.source, provider: d.name,
    readOnly: true, ...(d.source === "env" && d.envVar ? { envVar: d.envVar } : {}),
    ...(kind === "chatgpt-subscription" ? { pricing: { billing: "subscription" as const } } : {}),
  };
}

/** A task's engine override (Task.engineOverride) as a cascade level. */
export function projectTaskEngineOverride(value: TaskEngineOverride | unknown): EngineSelection | undefined {
  const o = normalizeTaskEngineOverride(value);
  if (!o) return undefined;
  return { ...(o.model ? { model: o.model } : {}), ...(o.effort ? { params: { effort: o.effort } } : {}) };
}

/**
 * Today's configuration as gateways, default profiles and per-agent selections (read-only: the
 * configuration is not changed). Gateways are deduplicated when they are the same in every field
 * (kind, provider, base URL, credential, headers, models, pricing…).
 */
export function projectLegacyConfig(input: LegacyConfigInput, opts: { detected?: readonly DetectedProviderInput[] } = {}): LegacyEngineProjection {
  const warnings: string[] = [];
  const gateways: ModelGateway[] = [];
  const keys = new Map<string, string>();
  const add = (g: Omit<ModelGateway, "id"> & { id?: string }, hint?: string): string => {
    const { id: _id, label: _l, ...content } = g;
    const key = stableJson(content);
    const found = keys.get(key);
    if (found) return found;
    const base = g.id ?? hint ?? idHint(g);
    let id = base;
    for (let i = 2; gateways.some((x) => x.id === id); i++) id = `${base}-${i}`;
    gateways.push({ id, label: g.label ?? labelOf(g), ...content } as ModelGateway);
    keys.set(key, id);
    return id;
  };

  const rawHarnesses = input.settings?.harnesses;
  const hs = harnessesSettingsOf(input.settings);
  if (rawHarnesses && !hs) warnings.push("settings.harnesses is not valid: harness gateways were not derived");
  const profiles: EngineProfile[] = [{ id: "polpo", label: "Polpo", harness: "polpo" }];
  const defaults: LegacyEngineProjection["defaults"] = { polpo: "polpo" };

  // ── harness settings → gateways and default profiles
  const harnessGateway: Partial<Record<HarnessId, string>> = {};
  for (const harness of HARNESS_IDS) {
    const h = hs?.[harness] as AnyHarnessSettings | undefined;
    if (!h) continue;
    const gid = add(gatewayOfHarnessSettings(h, harness));
    harnessGateway[harness] = gid;
    const model = settingsModel(h);
    profiles.push({ id: harness, label: `${HARNESS_NAMES[harness]} (instance default)`, harness, gateway: gid, ...(model ? { model } : {}) });
    defaults[harness] = harness;
  }

  // ── CLI accounts → one plan gateway per (cli, owner)
  const accounts: CliAccount[] = hs?.cli?.accounts ?? [];
  const planOf = new Map<string, string>();
  for (const cli of CLI_IDS) {
    const owners = [...new Set(accounts.filter((a) => a.cli === cli).map((a) => a.owner))];
    for (const owner of owners) {
      const ids = accounts.filter((a) => a.cli === cli && a.owner === owner).map((a) => a.id);
      const gid = add({ kind: "cli-plan", source: "settings", cli: { cli, owner, accounts: ids }, pricing: { billing: "subscription" } });
      for (const a of ids) planOf.set(a, gid);
    }
  }
  const cliProfile = (cli: CliId): string => {
    const id = `cli-${cli}` as const;
    if (!profiles.some((p) => p.id === id)) {
      profiles.push({ id, label: CLI_NAMES[cli], harness: "cli", params: { cli } });
      defaults[id] = id;
    }
    return id;
  };
  for (const cli of CLI_IDS) if (accounts.some((a) => a.cli === cli)) cliProfile(cli);

  // ── custom providers and detected providers
  for (const [id, raw] of Object.entries(input.providers ?? {})) {
    const g = gatewayOfCustomProvider(id, raw);
    if (g) add(g); else warnings.push(`provider "${id}" has no base URL: not a gateway`);
  }
  for (const d of opts.detected ?? []) {
    const g = gatewayOfDetectedProvider(d);
    if (g) add(g);
  }

  // ── agents → selections
  const agents: Record<string, EngineSelection> = {};
  for (const a of input.agents ?? []) {
    // an external agent's tasks run outside Polpo: no engine to migrate
    if (a.engine === "external") continue;
    let parsed: AgentHarnessEngine | AgentCliEngine | undefined;
    try { parsed = parseAgentEngine(a.engine, `Agent "${a.name}": engine`); } catch (err) {
      warnings.push((err as Error).message);
      continue;
    }
    if (!parsed) {
      const sel: EngineSelection = { profile: "polpo" };
      if (a.model) {
        sel.model = a.model;
        let provider: string | undefined;
        try { provider = parseModelSpec(a.model).provider; } catch { provider = undefined; }
        const g = provider ? (gateways.find((x) => x.source === "custom-provider" && x.provider === provider)
          ?? gateways.find((x) => (x.source === "env" || x.source === "oauth") && x.provider === provider)) : undefined;
        if (g) sel.gateway = g.id;
      }
      const params: EngineParams = {};
      if (typeof a.reasoning === "string" && (ENGINE_EFFORTS as readonly string[]).includes(a.reasoning)) params.effort = a.reasoning as EngineEffort;
      if (typeof a.maxTurns === "number") params.maxTurns = a.maxTurns;
      if (Object.keys(params).length) sel.params = params;
      agents[a.name] = sel;
      continue;
    }
    if ("type" in parsed) {
      const sel: EngineSelection = { profile: cliProfile(parsed.cli) };
      if (parsed.account) {
        const gid = planOf.get(parsed.account);
        if (gid) sel.gateway = gid; else warnings.push(`Agent "${a.name}": unknown CLI account "${parsed.account}"`);
      }
      if (parsed.model) sel.model = parsed.model;
      const params: EngineParams = {
        ...(parsed.account ? { cliAccount: parsed.account } : {}), ...(parsed.permissionMode ? { permissionMode: parsed.permissionMode } : {}),
        ...(parsed.args ? { args: [...parsed.args] } : {}), ...(parsed.effort ? { effort: parsed.effort } : {}),
        ...(parsed.maxBudgetUsd !== undefined ? { maxBudgetUsd: parsed.maxBudgetUsd } : {}),
      };
      if (Object.keys(params).length) sel.params = params;
      agents[a.name] = sel;
      continue;
    }
    const e = parsed;
    const params: EngineParams = {
      ...(e.effort ? { effort: e.effort } : {}), ...(e.permissionMode ? { permissionMode: e.permissionMode } : {}),
      ...(e.maxBudgetUsd !== undefined ? { maxBudgetUsd: e.maxBudgetUsd } : {}), ...(e.loopGuardSteps !== undefined ? { loopGuardSteps: e.loopGuardSteps } : {}),
    };
    const own = engineUpstream(e) as AnyHarnessSettings | undefined;
    let sel: EngineSelection;
    if (own) {
      // its own upstream inherits nothing from the instance setting: no profile, every field explicit
      const g = gatewayOfHarnessSettings(own, e.harness);
      // the agent's own credential wins over the upstream's (resolveHarnessAuth), except Bedrock / Vertex
      if (e.credentialRef && g.kind !== "bedrock" && g.kind !== "vertex" && !(g.kind === "custom" && g.authScheme === "none")) g.credentialRef = { ...e.credentialRef };
      const gid = add(g);
      const model = e.model ?? settingsModel(own);
      sel = { harness: e.harness, gateway: gid, ...(model ? { model } : {}) };
    } else {
      sel = defaults[e.harness] ? { profile: e.harness } : { harness: e.harness };
      if (!defaults[e.harness]) warnings.push(`Agent "${a.name}": ${HARNESS_NAMES[e.harness]} has no instance settings`);
      const baseId = harnessGateway[e.harness];
      if (e.credentialRef && baseId) {
        const base = gateways.find((x) => x.id === baseId)!;
        if (base.kind === "bedrock" || base.kind === "vertex" || (base.kind === "custom" && base.authScheme === "none")) {
          warnings.push(`Agent "${a.name}": its own credential cannot replace the ${base.kind} credential of gateway "${base.id}"`);
        } else {
          const { id: _i, label, version: _v, updatedAt: _u, updatedBy: _b, ...content } = base;
          sel.gateway = add({ ...content, credentialRef: { ...e.credentialRef }, cloneOf: base.id, label: `${label ?? base.id} (${e.credentialRef.owner} / ${e.credentialRef.service})` }, `${base.id}-${slug(e.credentialRef.service)}`);
        }
      }
      if (e.model) sel.model = e.model;
    }
    if (Object.keys(params).length) sel.params = params;
    agents[a.name] = sel;
  }

  return {
    gateways, profiles, instance: { profile: "polpo" }, defaults, agents,
    enabled: hs?.enabled ? [...hs.enabled] : [],
    ...(hs?.allowHost ? { allowHost: true } : {}),
    ...(hs?.cli ? { cli: structuredClone(hs.cli) } : {}),
    warnings,
  };
}

/**
 * The instance's settings.harnesses from a projection: each harness from its default profile's
 * gateway and model, plus the kept fields (enabled, allowHost, the CLI accounts).
 */
export function toHarnessesSettings(p: Pick<LegacyEngineProjection, "gateways" | "profiles" | "defaults" | "enabled" | "allowHost" | "cli">): HarnessesSettings {
  const out: HarnessesSettings = { enabled: [...p.enabled] };
  if (p.allowHost) out.allowHost = true;
  for (const harness of HARNESS_IDS) {
    const prof = p.defaults[harness] ? p.profiles.find((x) => x.id === p.defaults[harness]) : undefined;
    const g = prof?.gateway ? p.gateways.find((x) => x.id === prof.gateway) : undefined;
    if (!prof || !g) continue;
    const model = prof.model && prof.model !== g.models?.main ? prof.model : undefined;
    (out as unknown as Record<string, AnyHarnessSettings>)[harness] = toHarnessSettings(g, harness, {
      ...(model ? { model } : {}), ...(prof.params?.providerOptions ? { providerOptions: prof.params.providerOptions } : {}),
    });
  }
  if (p.cli) out.cli = structuredClone(p.cli);
  return out;
}

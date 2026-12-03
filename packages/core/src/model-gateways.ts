/**
 * Model gateways: where an engine's model requests go and how they authenticate, as one named,
 * reusable object (the "gateway" of an engine profile, engine-profiles.ts).
 *
 * Today that information is spread over settings.harnesses.<harness> (one credential per harness),
 * agent.engine.upstream / engine.openCode, settings.harnesses.cli.accounts, the custom providers
 * (root `providers`, keys in the vault section "$providers") and the providers this server finds in
 * its environment or OAuth profiles. A gateway names one of them:
 *
 * - provider-api: a model provider's own API with a key (Anthropic, OpenAI, Google, xAI…).
 * - bedrock / vertex: Amazon Bedrock (region) / Google Vertex AI (region, project).
 * - vercel-ai-gateway: the Vercel AI Gateway (auth "ai-gateway" of the harness settings).
 * - custom: any gateway or OpenAI/Anthropic-compatible endpoint (Cloudflare, OpenRouter, LiteLLM…).
 * - chatgpt-subscription: a ChatGPT plan. Two sources, kept apart: Codex signed in with ChatGPT
 *   (settings, login cache in the vault) and Polpo's own OAuth sign-in to openai-codex (oauth).
 * - cli-plan: a person's plan used through the official CLI (settings.harnesses.cli.accounts).
 *
 * Credentials are vault references only (owner + service), never secrets: inline keys are refused
 * as everywhere else (harnesses.ts). Gateways derived from this server's environment or OAuth
 * profiles (source "env" / "oauth") are read-only; their secrets will move into the vault's
 * application sections ("$gateways" / "$oauth", vault-store.ts) as a pure data move
 * (reservedCredentialRefFor).
 *
 * Pure model and validation (no runtime wiring yet); engine-profiles.ts resolves and materializes.
 */
import type { VaultRef } from "./vault-ref.js";
import {
  GATEWAY_AUTH_SCHEMES, GATEWAY_PRESETS, HarnessConfigError, parseGatewayBaseUrl, parseGatewayHeaders, parseGatewayPricing,
  parseHarnessVaultRef, parseProviderOptions,
  type GatewayAuthScheme, type GatewayHeader, type GatewayPreset, type GatewayPricing,
} from "./harnesses.js";
import { CLI_ACCOUNT_ID_PATTERN, CLI_IDS, type CliId } from "./cli-engine.js";
import { GATEWAYS_VAULT_OWNER, OAUTH_VAULT_OWNER, PROVIDERS_VAULT_OWNER, isReservedVaultOwner } from "./vault-store.js";

export type ModelGatewayKind = "provider-api" | "bedrock" | "vertex" | "vercel-ai-gateway" | "custom" | "chatgpt-subscription" | "cli-plan";
export const MODEL_GATEWAY_KINDS: readonly ModelGatewayKind[] = ["provider-api", "bedrock", "vertex", "vercel-ai-gateway", "custom", "chatgpt-subscription", "cli-plan"];

/**
 * Where a gateway comes from: the settings (a person defined it), a custom provider (root
 * `providers`), or derived read-only from this server's environment / OAuth profiles.
 */
export type ModelGatewaySource = "settings" | "custom-provider" | "env" | "oauth";
export const MODEL_GATEWAY_SOURCES: readonly ModelGatewaySource[] = ["settings", "custom-provider", "env", "oauth"];
/** Sources that are derived and read-only. */
export const DERIVED_GATEWAY_SOURCES: readonly ModelGatewaySource[] = ["env", "oauth"];

/** The wire format a gateway speaks (google: a provider API only). */
export type ModelGatewayFormat = "anthropic" | "openai-responses" | "openai-chat" | "google";
export const MODEL_GATEWAY_FORMATS: readonly ModelGatewayFormat[] = ["anthropic", "openai-responses", "openai-chat", "google"];

/** How runs through a gateway are paid: metered (per token / per request) or a subscription (a plan). */
export type GatewayBilling = "metered" | "subscription";

/** What happens when a budget level is reached. Never "stop": running runs always finish. */
export type GatewayBudgetAction = "alert" | "hold-new";
export const GATEWAY_BUDGET_ACTIONS: readonly GatewayBudgetAction[] = ["alert", "hold-new"];
export interface GatewayBudgetLevel {
  /** Percent of monthlyUsd (1–1000). */
  atPercent: number;
  /** alert: notify; hold-new: new runs wait (running runs are never stopped). */
  action: GatewayBudgetAction;
}
export interface GatewayBudget {
  monthlyUsd: number;
  /** Ordered by atPercent; default DEFAULT_GATEWAY_BUDGET_LEVELS. */
  levels: GatewayBudgetLevel[];
}
export const DEFAULT_GATEWAY_BUDGET_LEVELS: readonly GatewayBudgetLevel[] = [{ atPercent: 80, action: "alert" }, { atPercent: 100, action: "hold-new" }];

export interface GatewayRateLimits {
  /** Runs at the same time through this gateway. */
  maxConcurrentRuns?: number;
  /** Model requests per minute. */
  rpm?: number;
}

/**
 * The models a gateway serves: its main (default) model, what Claude Code's haiku / sonnet / opus
 * aliases become (harnesses.ts GatewayModels), and the model ids it offers (empty: any).
 */
export interface GatewayModelCatalog {
  main?: string;
  haiku?: string;
  sonnet?: string;
  opus?: string;
  available?: string[];
}

/** Pricing (harnesses.ts GatewayPricing) and how the gateway bills. */
export interface ModelGatewayPricing extends GatewayPricing {
  billing?: GatewayBilling;
}

/** The CLI plan: which CLI, whose plan, and the accounts (settings.harnesses.cli.accounts ids) bound to it. */
export interface GatewayCliPlan {
  cli: CliId;
  /** The member (email) whose plan it is, or "instance". */
  owner?: string;
  accounts: string[];
}

/** Who changed an object and when (profiles and gateways are mutable; their history is kept). */
export interface ChangeStamp {
  /** Increases by one on every change (1: created). */
  version?: number;
  updatedAt?: string;
  /** A member's email, "polpo", an agent, or "migration". */
  updatedBy?: string;
}

/** One change of a gateway or a profile (a change log kept apart from the objects). */
export interface EngineConfigChange {
  kind: "gateway" | "profile";
  id: string;
  version: number;
  at: string;
  by?: string;
  /** enable / disable: a profile's safety switch turned (an update of `enabled` only). */
  action: "create" | "update" | "delete" | "enable" | "disable";
  /** The top-level fields that changed (update). */
  fields?: string[];
  /** The object before / after the change (never a secret: credentials are vault references). */
  before?: unknown;
  after?: unknown;
}

export interface ModelGateway extends ChangeStamp {
  id: string;
  label?: string;
  description?: string;
  kind: ModelGatewayKind;
  source: ModelGatewaySource;
  /** provider-api: the provider id (anthropic, openai, google…); custom-provider: the provider id; env/oauth: the catalog provider name. */
  provider?: string;
  /** The dashboard's preset (a label: the URL, scheme and headers are what count). */
  preset?: GatewayPreset;
  format?: ModelGatewayFormat;
  baseUrl?: string;
  authScheme?: GatewayAuthScheme;
  headers?: GatewayHeader[];
  /** The key's vault entry (never the key). Absent for env/oauth (until their data move) and CLI plans. */
  credentialRef?: VaultRef;
  bedrock?: { region: string };
  vertex?: { region: string; projectId: string };
  cli?: GatewayCliPlan;
  /** Default AI SDK providerOptions for runs through it (OpenCode; plain JSON, no secrets). */
  providerOptions?: Record<string, unknown>;
  models?: GatewayModelCatalog;
  /** Non-Claude models behind the Anthropic format. */
  nonClaude?: boolean;
  pricing?: ModelGatewayPricing;
  budget?: GatewayBudget;
  rateLimits?: GatewayRateLimits;
  /** Derived (env / oauth): shown, never edited. */
  readOnly?: boolean;
  /** env: the environment variable holding the key today (moves to the vault: reservedCredentialRefFor). */
  envVar?: string;
  /** A copy of another gateway with its own credential (an agent's engine.credentialRef). */
  cloneOf?: string;
}

export const MODEL_GATEWAY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODEL = /^[A-Za-z0-9._:/@\[\]-]{1,200}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$|^global$|^[a-z]+-[a-z]+\d$/;
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_VAR = /^[A-Z_][A-Z0-9_]{0,127}$/;
const SECRET_KEYS = /^(api[-_]?key|apikey|key|token|secret|password|accessKey|secretAccessKey|bearer|oauthToken|authJson)$/i;
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The keys a gateway may have. */
const GATEWAY_KEYS = new Set([
  "id", "label", "description", "kind", "source", "provider", "preset", "format", "baseUrl", "authScheme", "headers", "credentialRef",
  "bedrock", "vertex", "cli", "providerOptions", "models", "nonClaude", "pricing", "budget", "rateLimits", "readOnly", "envVar", "cloneOf",
  "version", "updatedAt", "updatedBy",
]);

/**
 * Where a derived gateway's secret goes when it moves into the vault (phase 2: a pure data move):
 * env → { owner: "$gateways", service: <gateway id> }, oauth → { owner: "$oauth", service: <provider> }.
 * Undefined for gateways that already point to the vault (or hold no secret: CLI plans).
 */
export function reservedCredentialRefFor(g: Pick<ModelGateway, "id" | "source" | "provider" | "kind">): VaultRef | undefined {
  if (g.kind === "cli-plan") return undefined;
  if (g.source === "env") return { owner: GATEWAYS_VAULT_OWNER, service: g.id };
  if (g.source === "oauth") return { owner: OAUTH_VAULT_OWNER, service: g.provider ?? g.id };
  return undefined;
}

/** The vault sections a gateway credential may point to besides agent-owned entries. */
export const GATEWAY_VAULT_OWNERS: readonly string[] = [PROVIDERS_VAULT_OWNER, GATEWAYS_VAULT_OWNER, OAUTH_VAULT_OWNER];

/**
 * A vault reference for a gateway: agent-owned, or one of the application sections ("$providers",
 * "$gateways", "$oauth"). Other "$" owners are refused. (Generic vault references never name a "$"
 * owner: resolving a gateway's application-section reference needs Polpo's own resolver.)
 */
function parseGatewayRef(raw: unknown, where: string): VaultRef {
  if (isObj(raw) && typeof raw.owner === "string" && isReservedVaultOwner(raw.owner)) {
    const owner = raw.owner.trim();
    const service = str(raw.service);
    if (!GATEWAY_VAULT_OWNERS.includes(owner)) throw new HarnessConfigError(`${where}.owner "${owner}": owners starting with "$" are reserved for Polpo (a gateway may use ${GATEWAY_VAULT_OWNERS.join(", ")})`);
    if (!service) throw new HarnessConfigError(`${where}.service is required`);
    return { owner, service };
  }
  return parseHarnessVaultRef(raw, where);
}

function parseModelId(raw: unknown, where: string): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const m = str(raw);
  if (!m || !MODEL.test(m)) throw new HarnessConfigError(`${where} must be a model id`);
  return m;
}

function parseCatalog(raw: unknown, where: string): GatewayModelCatalog | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObj(raw)) throw new HarnessConfigError(`${where} must be { main?, haiku?, sonnet?, opus?, available? }`);
  const out: GatewayModelCatalog = {};
  for (const k of Object.keys(raw)) if (!["main", "haiku", "sonnet", "opus", "available"].includes(k)) throw new HarnessConfigError(`${where}.${k} is not a model catalog field (main, haiku, sonnet, opus, available)`);
  for (const k of ["main", "haiku", "sonnet", "opus"] as const) {
    const m = parseModelId(raw[k], `${where}.${k}`);
    if (m) out[k] = m;
  }
  if (raw.available !== undefined && raw.available !== null) {
    if (!Array.isArray(raw.available) || raw.available.length > 2000) throw new HarnessConfigError(`${where}.available must be a list of model ids`);
    const ids = [...new Set(raw.available.map((m, i) => parseModelId(m, `${where}.available[${i}]`)).filter((m): m is string => !!m))];
    if (ids.length) out.available = ids;
  }
  return Object.keys(out).length ? out : undefined;
}

/** gateway.budget: { monthlyUsd, levels?: [{ atPercent, action: "alert" | "hold-new" }] }. */
export function parseGatewayBudget(raw: unknown, where: string): GatewayBudget | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObj(raw)) throw new HarnessConfigError(`${where} must be { monthlyUsd, levels? }`);
  for (const k of Object.keys(raw)) if (k !== "monthlyUsd" && k !== "levels") throw new HarnessConfigError(`${where}.${k} is not a budget field (monthlyUsd, levels)`);
  const m = raw.monthlyUsd;
  if (typeof m !== "number" || !Number.isFinite(m) || m <= 0 || m > 10_000_000) throw new HarnessConfigError(`${where}.monthlyUsd must be a positive number of US dollars`);
  let levels: GatewayBudgetLevel[] = DEFAULT_GATEWAY_BUDGET_LEVELS.map((l) => ({ ...l }));
  if (raw.levels !== undefined && raw.levels !== null) {
    if (!Array.isArray(raw.levels) || !raw.levels.length || raw.levels.length > 10) throw new HarnessConfigError(`${where}.levels must be a list of 1 to 10 { atPercent, action }`);
    levels = raw.levels.map((l, i): GatewayBudgetLevel => {
      const w = `${where}.levels[${i}]`;
      if (!isObj(l)) throw new HarnessConfigError(`${w} must be { atPercent, action }`);
      const p = l.atPercent;
      if (typeof p !== "number" || !Number.isFinite(p) || p < 1 || p > 1000) throw new HarnessConfigError(`${w}.atPercent must be a percent of monthlyUsd (1 to 1000)`);
      const action = str(l.action);
      if (action === "stop" || action === "kill" || action === "abort") throw new HarnessConfigError(`${w}.action "${action}": a budget never stops running runs; use "hold-new" (new runs wait) or "alert"`);
      if (!action || !(GATEWAY_BUDGET_ACTIONS as string[]).includes(action)) throw new HarnessConfigError(`${w}.action must be one of ${GATEWAY_BUDGET_ACTIONS.join(", ")}`);
      return { atPercent: p, action: action as GatewayBudgetAction };
    });
    levels.sort((a, b) => a.atPercent - b.atPercent);
    for (let i = 1; i < levels.length; i++) {
      if (levels[i]!.atPercent === levels[i - 1]!.atPercent) throw new HarnessConfigError(`${where}.levels: two levels at ${levels[i]!.atPercent}%`);
    }
  }
  return { monthlyUsd: m, levels };
}

function parseRateLimits(raw: unknown, where: string): GatewayRateLimits | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObj(raw)) throw new HarnessConfigError(`${where} must be { maxConcurrentRuns?, rpm? }`);
  const out: GatewayRateLimits = {};
  for (const k of Object.keys(raw)) if (k !== "maxConcurrentRuns" && k !== "rpm") throw new HarnessConfigError(`${where}.${k} is not a rate limit (maxConcurrentRuns, rpm)`);
  const int = (v: unknown, max: number, w: string): number => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) throw new HarnessConfigError(`${w} must be a whole number from 1 to ${max}`);
    return v;
  };
  if (raw.maxConcurrentRuns !== undefined && raw.maxConcurrentRuns !== null) out.maxConcurrentRuns = int(raw.maxConcurrentRuns, 1000, `${where}.maxConcurrentRuns`);
  if (raw.rpm !== undefined && raw.rpm !== null) out.rpm = int(raw.rpm, 100_000, `${where}.rpm`);
  return Object.keys(out).length ? out : undefined;
}

function parsePricing(raw: unknown, where: string): ModelGatewayPricing | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObj(raw)) throw new HarnessConfigError(`${where} must be { billing?, neuronUsdPer1k?, models? }`);
  const { billing, ...rest } = raw;
  const out: ModelGatewayPricing = { ...(parseGatewayPricing(rest, where) ?? {}) };
  if (billing !== undefined && billing !== null) {
    if (billing !== "metered" && billing !== "subscription") throw new HarnessConfigError(`${where}.billing must be "metered" or "subscription"`);
    out.billing = billing;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseStamp(r: Record<string, unknown>, where: string): ChangeStamp {
  const out: ChangeStamp = {};
  if (r.version !== undefined && r.version !== null) {
    if (typeof r.version !== "number" || !Number.isInteger(r.version) || r.version < 1) throw new HarnessConfigError(`${where}.version must be a whole number from 1`);
    out.version = r.version;
  }
  if (r.updatedAt !== undefined && r.updatedAt !== null) {
    if (typeof r.updatedAt !== "string" || Number.isNaN(Date.parse(r.updatedAt))) throw new HarnessConfigError(`${where}.updatedAt must be an ISO date`);
    out.updatedAt = r.updatedAt;
  }
  const by = str(r.updatedBy);
  if (by) out.updatedBy = by.slice(0, 200);
  return out;
}

/** The secret-looking fields that never belong in a gateway (the whole object, one level). */
function refuseSecrets(r: Record<string, unknown>, where: string): void {
  for (const k of Object.keys(r)) {
    if (SECRET_KEYS.test(k)) throw new HarnessConfigError(`${where}.${k}: secrets never go in a gateway; store it in the vault and set credentialRef { owner, service }`);
  }
}

export interface ParseModelGatewayOptions {
  /** Accept source "env" / "oauth" (derived gateways built by Polpo, never from a person's input). */
  allowDerived?: boolean;
}

/** A model gateway from raw input (config file or API), or an error naming the field. */
export function parseModelGateway(raw: unknown, where = "gateway", opts: ParseModelGatewayOptions = {}): ModelGateway {
  if (!isObj(raw)) throw new HarnessConfigError(`${where} must be an object { id, kind, ... }`);
  refuseSecrets(raw, where);
  for (const k of Object.keys(raw)) if (!GATEWAY_KEYS.has(k)) throw new HarnessConfigError(`${where}.${k} is not a gateway field`);
  const id = str(raw.id);
  if (!id || !MODEL_GATEWAY_ID_PATTERN.test(id)) throw new HarnessConfigError(`${where}.id must be lowercase letters, digits, ".", "_" or "-" (up to 64)`);
  const kind = str(raw.kind);
  if (!kind || !(MODEL_GATEWAY_KINDS as string[]).includes(kind)) throw new HarnessConfigError(`${where}.kind must be one of ${MODEL_GATEWAY_KINDS.join(", ")}`);
  const source = (str(raw.source) ?? "settings") as ModelGatewaySource;
  if (!(MODEL_GATEWAY_SOURCES as string[]).includes(source)) throw new HarnessConfigError(`${where}.source must be one of ${MODEL_GATEWAY_SOURCES.join(", ")}`);
  const derived = DERIVED_GATEWAY_SOURCES.includes(source);
  if (derived && !opts.allowDerived) throw new HarnessConfigError(`${where}.source "${source}": gateways from this server's environment and OAuth profiles are derived by Polpo and read-only`);
  const out: ModelGateway = { id, kind: kind as ModelGatewayKind, source, ...parseStamp(raw, where) };
  const label = str(raw.label);
  if (label) out.label = label.slice(0, 80);
  const description = str(raw.description);
  if (description) out.description = description.slice(0, 500);
  if (derived) out.readOnly = true;
  else if (raw.readOnly === true) throw new HarnessConfigError(`${where}.readOnly: only derived gateways (env, oauth) are read-only`);

  const provider = str(raw.provider)?.toLowerCase();
  if (provider) {
    if (!PROVIDER_ID.test(provider)) throw new HarnessConfigError(`${where}.provider must be a provider id`);
    out.provider = provider;
  }
  const preset = str(raw.preset);
  if (preset) {
    if (!(GATEWAY_PRESETS as string[]).includes(preset)) throw new HarnessConfigError(`${where}.preset must be one of ${GATEWAY_PRESETS.join(", ")}`);
    out.preset = preset as GatewayPreset;
  }
  const format = str(raw.format);
  if (format) {
    if (!(MODEL_GATEWAY_FORMATS as string[]).includes(format)) throw new HarnessConfigError(`${where}.format must be one of ${MODEL_GATEWAY_FORMATS.join(", ")}`);
    out.format = format as ModelGatewayFormat;
  }
  if (raw.baseUrl !== undefined && raw.baseUrl !== null && raw.baseUrl !== "") out.baseUrl = parseGatewayBaseUrl(raw.baseUrl, `${where}.baseUrl`);
  const authScheme = str(raw.authScheme);
  if (authScheme) {
    if (!(GATEWAY_AUTH_SCHEMES as string[]).includes(authScheme)) throw new HarnessConfigError(`${where}.authScheme must be one of ${GATEWAY_AUTH_SCHEMES.join(", ")}`);
    out.authScheme = authScheme as GatewayAuthScheme;
  }
  const headers = parseGatewayHeaders(raw.headers, `${where}.headers`);
  if (headers) out.headers = headers;
  if (raw.credentialRef !== undefined && raw.credentialRef !== null) out.credentialRef = parseGatewayRef(raw.credentialRef, `${where}.credentialRef`);
  if (raw.bedrock !== undefined && raw.bedrock !== null) {
    const region = str(isObj(raw.bedrock) ? raw.bedrock.region : undefined);
    if (!region || !REGION.test(region)) throw new HarnessConfigError(`${where}.bedrock.region must be an AWS region, e.g. "us-east-1"`);
    out.bedrock = { region };
  }
  if (raw.vertex !== undefined && raw.vertex !== null) {
    const v = isObj(raw.vertex) ? raw.vertex : {};
    const region = str(v.region);
    const projectId = str(v.projectId);
    if (!region || !REGION.test(region)) throw new HarnessConfigError(`${where}.vertex.region must be a Google Cloud region, e.g. "us-east5" or "global"`);
    if (!projectId || !/^[a-z][a-z0-9-]{4,29}$/.test(projectId)) throw new HarnessConfigError(`${where}.vertex.projectId must be a Google Cloud project id`);
    out.vertex = { region, projectId };
  }
  if (raw.cli !== undefined && raw.cli !== null) {
    if (!isObj(raw.cli)) throw new HarnessConfigError(`${where}.cli must be { cli, owner?, accounts }`);
    for (const k of Object.keys(raw.cli)) if (!["cli", "owner", "accounts"].includes(k)) throw new HarnessConfigError(`${where}.cli.${k}: a CLI plan holds no secret (cli, owner, accounts); the sign-in happens in the CLI`);
    const cli = str(raw.cli.cli);
    if (!cli || !(CLI_IDS as string[]).includes(cli)) throw new HarnessConfigError(`${where}.cli.cli must be one of ${CLI_IDS.join(", ")}`);
    const accounts = raw.cli.accounts ?? [];
    if (!Array.isArray(accounts) || accounts.length > 50 || accounts.some((a) => typeof a !== "string" || !CLI_ACCOUNT_ID_PATTERN.test(a))) {
      throw new HarnessConfigError(`${where}.cli.accounts must be a list of account ids (settings.harnesses.cli.accounts)`);
    }
    const owner = str(raw.cli.owner)?.toLowerCase();
    out.cli = { cli: cli as CliId, ...(owner ? { owner } : {}), accounts: [...new Set(accounts as string[])] };
  }
  const providerOptions = parseProviderOptions(raw.providerOptions, `${where}.providerOptions`);
  if (providerOptions) out.providerOptions = providerOptions;
  const models = parseCatalog(raw.models, `${where}.models`);
  if (models) out.models = models;
  if (raw.nonClaude !== undefined && raw.nonClaude !== null) {
    if (typeof raw.nonClaude !== "boolean") throw new HarnessConfigError(`${where}.nonClaude must be true or false`);
    if (raw.nonClaude) out.nonClaude = true;
  }
  const pricing = parsePricing(raw.pricing, `${where}.pricing`);
  if (pricing) out.pricing = pricing;
  const budget = parseGatewayBudget(raw.budget, `${where}.budget`);
  if (budget) out.budget = budget;
  const rateLimits = parseRateLimits(raw.rateLimits, `${where}.rateLimits`);
  if (rateLimits) out.rateLimits = rateLimits;
  const envVar = str(raw.envVar);
  if (envVar) {
    if (source !== "env") throw new HarnessConfigError(`${where}.envVar is for derived environment gateways (source "env"): a gateway's key goes in the vault (credentialRef)`);
    if (!ENV_VAR.test(envVar)) throw new HarnessConfigError(`${where}.envVar must be an environment variable name`);
    out.envVar = envVar;
  }
  const cloneOf = str(raw.cloneOf);
  if (cloneOf) {
    if (!MODEL_GATEWAY_ID_PATTERN.test(cloneOf) || cloneOf === id) throw new HarnessConfigError(`${where}.cloneOf must be another gateway's id`);
    out.cloneOf = cloneOf;
  }
  const problem = modelGatewayShapeProblem(out);
  if (problem) throw new HarnessConfigError(`${where}: ${problem}`);
  return out;
}

/** What a gateway of its kind and source must (and may not) have; null when its shape is right. */
export function modelGatewayShapeProblem(g: ModelGateway): string | null {
  const derived = DERIVED_GATEWAY_SOURCES.includes(g.source);
  const needsRef = !derived && g.source !== "custom-provider";
  const noKeyFields = (what: string): string | null =>
    g.baseUrl || g.authScheme || g.headers || g.format && g.kind !== "provider-api" ? `${what} has no base URL, auth scheme, headers or format` : null;
  if (g.kind !== "bedrock" && g.bedrock) return `bedrock is for kind "bedrock"`;
  if (g.kind !== "vertex" && g.vertex) return `vertex is for kind "vertex"`;
  if (g.kind !== "cli-plan" && g.cli) return `cli is for kind "cli-plan"`;
  if (g.nonClaude && g.kind !== "custom") return `nonClaude is for kind "custom" (Anthropic format)`;
  switch (g.kind) {
    case "provider-api":
      if (!g.provider) return `kind "provider-api" needs provider (anthropic, openai, google…)`;
      if (needsRef && !g.credentialRef) return `credentialRef is required (the provider API key's vault entry)`;
      return g.headers || g.authScheme ? `a provider API takes its key as the provider wants it (no authScheme or headers): use kind "custom" for a gateway` : null;
    case "bedrock":
      if (!g.bedrock && !derived) return `bedrock.region is required`;
      if (needsRef && !g.credentialRef) return `credentialRef is required (a Bedrock API key or AWS access keys in the vault)`;
      return noKeyFields(`Amazon Bedrock`);
    case "vertex":
      if (!g.vertex && !derived) return `vertex { region, projectId } is required`;
      if (needsRef && !g.credentialRef) return `credentialRef is required (a service account key in the vault)`;
      return noKeyFields(`Google Vertex AI`);
    case "vercel-ai-gateway":
      if (needsRef && !g.credentialRef) return `credentialRef is required (the Vercel AI Gateway key's vault entry)`;
      return g.headers || g.authScheme || g.format ? `the Vercel AI Gateway takes its key only (no format, auth scheme or headers): use kind "custom" for its OpenAI-compatible endpoint` : null;
    case "custom": {
      if (!g.format) return `format is required (${MODEL_GATEWAY_FORMATS.filter((f) => f !== "google").join(", ")})`;
      if (g.format === "google") return `format "google" is a provider API (kind "provider-api", provider google)`;
      if (!g.baseUrl) return `baseUrl is required`;
      const scheme = g.authScheme ?? "bearer";
      if (scheme !== "none" && needsRef && !g.credentialRef) return `credentialRef is required with authScheme "${scheme}" (the gateway key's vault entry)`;
      if (scheme === "none" && g.credentialRef) return `authScheme "none" sends no key: put the gateway's auth in a header, or choose "x-api-key" / "bearer"`;
      return null;
    }
    case "chatgpt-subscription":
      if (g.source === "settings" && !g.credentialRef) return `credentialRef is required (the vault entry with Codex's ChatGPT sign-in)`;
      if (g.source === "custom-provider" || g.source === "env") return `a ChatGPT plan comes from a sign-in (settings: Codex's login in the vault; oauth: Polpo's openai-codex sign-in)`;
      if (g.pricing?.billing === "metered") return `a ChatGPT plan bills as a subscription`;
      return noKeyFields(`A ChatGPT plan`);
    case "cli-plan":
      if (!g.cli) return `kind "cli-plan" needs cli { cli, owner?, accounts }`;
      if (g.source !== "settings") return `a CLI plan comes from the settings (settings.harnesses.cli.accounts)`;
      if (g.credentialRef) return `a CLI plan holds no credential: the person signs in in the CLI and Polpo never reads it`;
      if (g.pricing?.billing === "metered") return `a CLI plan bills as a subscription`;
      return noKeyFields(`A CLI plan`);
  }
}

/** settings.gateways: a list of gateways with unique ids. */
export function parseModelGateways(raw: unknown, where = "gateways", opts: ParseModelGatewayOptions = {}): ModelGateway[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HarnessConfigError(`${where} must be a list of gateways`);
  if (raw.length > 200) throw new HarnessConfigError(`${where}: at most 200 gateways`);
  const seen = new Set<string>();
  return raw.map((g, i) => {
    const out = parseModelGateway(g, `${where}[${i}]`, opts);
    if (seen.has(out.id)) throw new HarnessConfigError(`${where}[${i}].id "${out.id}" appears twice`);
    seen.add(out.id);
    return out;
  });
}

/** How a gateway bills (explicit, else subscription for plans, metered otherwise). */
export function gatewayBilling(g: Pick<ModelGateway, "kind" | "pricing">): GatewayBilling {
  return g.pricing?.billing ?? (g.kind === "cli-plan" || g.kind === "chatgpt-subscription" ? "subscription" : "metered");
}

/** The budget levels reached at this month's spend (empty: none, or no budget). */
export function gatewayBudgetLevelsReached(g: Pick<ModelGateway, "budget">, spentUsd: number): GatewayBudgetLevel[] {
  if (!g.budget) return [];
  const pct = (spentUsd / g.budget.monthlyUsd) * 100;
  return g.budget.levels.filter((l) => pct >= l.atPercent);
}

/** Whether new runs through the gateway must wait at this spend (a "hold-new" level is reached). Running runs never stop. */
export function gatewayHoldsNewRuns(g: Pick<ModelGateway, "budget">, spentUsd: number): boolean {
  return gatewayBudgetLevelsReached(g, spentUsd).some((l) => l.action === "hold-new");
}

/** A change of a gateway or profile: the new object with its stamp, and the change log entry. */
export function stampChange<T extends ChangeStamp & { id: string }>(
  kind: EngineConfigChange["kind"],
  before: T | undefined,
  after: T,
  o: { at: string; by?: string },
): { next: T; change: EngineConfigChange } {
  const version = (before?.version ?? 0) + 1;
  const next = { ...after, version, updatedAt: o.at, ...(o.by ? { updatedBy: o.by } : {}) } as T;
  const strip = (x: T | undefined) => {
    if (!x) return undefined;
    const { version: _v, updatedAt: _a, updatedBy: _b, ...rest } = x;
    return rest as Record<string, unknown>;
  };
  const b = strip(before);
  const a = strip(after)!;
  const fields = b ? [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k])).sort() : undefined;
  return {
    next,
    change: {
      kind, id: after.id, version, at: o.at, ...(o.by ? { by: o.by } : {}), action: before ? "update" : "create",
      ...(fields ? { fields } : {}), ...(before ? { before: structuredClone(before) } : {}), after: structuredClone(next),
    },
  };
}

/** The change log entry for a deleted gateway or profile. */
export function deletionChange<T extends ChangeStamp & { id: string }>(kind: EngineConfigChange["kind"], before: T, o: { at: string; by?: string }): EngineConfigChange {
  return { kind, id: before.id, version: (before.version ?? 0) + 1, at: o.at, ...(o.by ? { by: o.by } : {}), action: "delete", before: structuredClone(before) };
}


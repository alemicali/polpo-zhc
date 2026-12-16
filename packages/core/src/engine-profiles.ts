/**
 * Engine profiles: a named, reusable choice of engine (Polpo's own, a harness, or the official
 * CLI), model gateway (model-gateways.ts), model and engine parameters; and how a run's engine is
 * chosen through the cascade
 *
 *   instance → agent → mission default → mission per-agent → task → run
 *
 * Each level may give an EngineSelection: a profile and/or partial overrides. A level that names a
 * profile RESETS everything chosen above it to that profile (then applies its own overrides);
 * otherwise its fields merge over what is there (params shallow-merge; providerOptions and args
 * are replaced, never merged). After the cascade, params the final harness does not take are
 * dropped with a warning, and the harness / gateway / model combination is checked
 * (engineCompatibilityProblem).
 *
 * The resolved `profile` is the last one named, as long as no later level that names no profile
 * changes the harness, gateway or model to a different value: such a level makes a custom engine
 * and the profile is dropped (the trace still shows where it came from). Overrides that keep the
 * harness / gateway / model (params.effort and other params, computers) keep the profile: the
 * same profile with another effort.
 *
 * The result (ResolvedEngine) is plain JSON: a run keeps it as its snapshot (toEngineSnapshot),
 * since profiles and gateways are mutable (their changes are stamped: model-gateways.ts ChangeStamp).
 *
 * Pure model (no runtime wiring yet): engine-legacy.ts projects today's configuration onto it and
 * materializes a resolved engine back into today's agent.engine / settings.harnesses shapes.
 */
import {
  HARNESS_EFFORTS, HARNESS_IDS, HARNESS_NAMES, HARNESS_PERMISSION_MODES, HarnessConfigError, OPENCODE_PROVIDER_IDS, parseProviderOptions,
  type HarnessEffort, type HarnessId, type HarnessPermissionMode,
} from "./harnesses.js";
import { CLI_ACCOUNT_ID_PATTERN, CLI_IDS, CLI_NAMES, type CliAccount, type CliId } from "./cli-engine.js";
import { DERIVED_GATEWAY_SOURCES, MODEL_GATEWAY_ID_PATTERN, type ChangeStamp, type ModelGateway, type ModelGatewayKind } from "./model-gateways.js";
import type { ReasoningLevel } from "./types.js";

/** The engine of a profile: Polpo's own, a harness, or the official CLI with a person's plan. */
export type EngineHarness = "polpo" | HarnessId | "cli";
export const ENGINE_HARNESSES: readonly EngineHarness[] = ["polpo", ...HARNESS_IDS, "cli"];

/** Effort: Polpo's reasoning levels (off … max); harnesses and CLIs take low … max. */
export type EngineEffort = ReasoningLevel;
export const ENGINE_EFFORTS: readonly EngineEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface EngineParams {
  effort?: EngineEffort;
  /** Harnesses (and Claude's CLI): the run stops at this estimate (USD). */
  maxBudgetUsd?: number;
  /** Harnesses: model steps in a row without a tool call before the turn closes (0: off). */
  loopGuardSteps?: number;
  permissionMode?: HarnessPermissionMode;
  /** OpenCode: the model's AI SDK providerOptions (replaced, never merged; plain JSON, no secrets). */
  providerOptions?: Record<string, unknown>;
  /** CLI: extra command-line flags (replaced, never merged). */
  args?: string[];
  /** CLI: the account (settings.harnesses.cli.accounts id). */
  cliAccount?: string;
  /** CLI: which program, when no gateway or account says it. */
  cli?: CliId;
  /** Polpo's engine: conversation turns before stopping. */
  maxTurns?: number;
}
export type EngineParamName = keyof EngineParams;
export const ENGINE_PARAM_NAMES: readonly EngineParamName[] = ["effort", "maxBudgetUsd", "loopGuardSteps", "permissionMode", "providerOptions", "args", "cliAccount", "cli", "maxTurns"];

/** The params each engine takes (the others are dropped with a warning). */
export const ENGINE_PARAMS_FOR: Record<EngineHarness, readonly EngineParamName[]> = {
  polpo: ["effort", "maxTurns"],
  "claude-code": ["effort", "maxBudgetUsd", "loopGuardSteps", "permissionMode"],
  codex: ["effort", "maxBudgetUsd", "loopGuardSteps", "permissionMode"],
  opencode: ["effort", "maxBudgetUsd", "loopGuardSteps", "permissionMode", "providerOptions"],
  cli: ["effort", "maxBudgetUsd", "permissionMode", "args", "cliAccount", "cli"],
};

export interface EngineProfile extends ChangeStamp {
  id: string;
  label?: string;
  description?: string;
  harness: EngineHarness;
  /** A model gateway id (absent: Polpo's engine routes by the model's provider; CLI: the account's plan). */
  gateway?: string;
  model?: string;
  params?: EngineParams;
  /** Preferred computers (a subset of the agent's computers; the others are ignored for that agent). */
  computers?: string[];
  /**
   * The safety switch: false stops every new run whose cascade names it (at any level) — the run's
   * task is paused, never rerouted to another engine; runs already going are not stopped. Absent:
   * enabled. Only settings profiles can be disabled (derived ones are always enabled).
   */
  enabled?: boolean;
}

/** Whether a profile is enabled (absent: enabled). */
export const isProfileEnabled = (p: Pick<EngineProfile, "enabled">): boolean => p.enabled !== false;

/** The problem a run reports for a disabled profile named at a level of its cascade. */
export const disabledProfileProblem = (level: EngineLevel, id: string): string => `${level}: profile "${id}" is disabled`;

/** A choice at one level of the cascade: a profile and/or partial overrides. */
export interface EngineSelection {
  profile?: string;
  harness?: EngineHarness;
  gateway?: string;
  model?: string;
  params?: EngineParams;
  computers?: string[];
}

export type EngineLevel = "instance" | "agent" | "endpoint" | "mission" | "mission-agent" | "task" | "run";
/** The cascade, first to last (a later level wins). "endpoint": an agent endpoint's own engine (docs/agent-endpoints.md). */
export const ENGINE_LEVELS: readonly EngineLevel[] = ["instance", "agent", "endpoint", "mission", "mission-agent", "task", "run"];

export interface EngineSelectionLevel {
  level: EngineLevel;
  selection?: EngineSelection;
}

/** What one level chose: its profile (when it named one) and the fields it set ("params.effort"…). */
export interface EngineTraceStep {
  level: EngineLevel;
  profile?: string;
  fields: string[];
}

export interface ResolvedEngine {
  harness: EngineHarness;
  /**
   * The last profile named in the cascade, unless a later level (naming no profile) changed the
   * harness, gateway or model to another value: then absent (a custom engine; see `trace`).
   * Params-only overrides (effort…) keep it.
   */
  profile?: string;
  gateway?: string;
  model?: string;
  params: EngineParams;
  computers?: string[];
  trace: EngineTraceStep[];
  warnings: string[];
  /** Why this engine cannot run (unknown profile or gateway, incompatible gateway, a disabled profile…); absent: it can. */
  problem?: string;
  /**
   * The disabled profiles its cascade names (any level): the run must not start (its task is
   * paused until they are enabled again). Also in `problem`. Absent: none.
   */
  disabledProfiles?: string[];
}

/** What a run keeps of its engine: the resolution and the profile / gateway as they were (no secret). */
export interface EngineSnapshot extends ResolvedEngine {
  resolvedAt?: string;
  profileInfo?: { id: string; label?: string; version?: number };
  gatewayInfo?: { id: string; label?: string; kind: ModelGatewayKind; source: ModelGateway["source"]; provider?: string; baseUrl?: string; version?: number };
}

export const ENGINE_PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODEL = /^[A-Za-z0-9._:/@\[\]-]{1,200}$/;
const COMPUTER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isHarnessEffort = (e: unknown): e is HarnessEffort => typeof e === "string" && (HARNESS_EFFORTS as readonly string[]).includes(e);

// ── Parsing ─────────────────────────────────────────────────────────────

/** params from raw input (all fields optional; whether the engine takes them is checked at resolution). */
export function parseEngineParams(raw: unknown, where = "params"): EngineParams | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObj(raw)) throw new HarnessConfigError(`${where} must be an object { ${ENGINE_PARAM_NAMES.join(", ")} }`);
  const out: EngineParams = {};
  for (const k of Object.keys(raw)) {
    if (!(ENGINE_PARAM_NAMES as readonly string[]).includes(k)) throw new HarnessConfigError(`${where}.${k} is not an engine parameter (${ENGINE_PARAM_NAMES.join(", ")}); secrets never go here`);
  }
  if (raw.effort !== undefined && raw.effort !== null) {
    if (typeof raw.effort !== "string" || !(ENGINE_EFFORTS as readonly string[]).includes(raw.effort)) throw new HarnessConfigError(`${where}.effort must be one of ${ENGINE_EFFORTS.join(", ")}`);
    out.effort = raw.effort as EngineEffort;
  }
  if (raw.maxBudgetUsd !== undefined && raw.maxBudgetUsd !== null) {
    if (typeof raw.maxBudgetUsd !== "number" || !(raw.maxBudgetUsd > 0) || raw.maxBudgetUsd > 10_000) throw new HarnessConfigError(`${where}.maxBudgetUsd must be a positive number of US dollars`);
    out.maxBudgetUsd = raw.maxBudgetUsd;
  }
  if (raw.loopGuardSteps !== undefined && raw.loopGuardSteps !== null) {
    if (typeof raw.loopGuardSteps !== "number" || !Number.isInteger(raw.loopGuardSteps) || raw.loopGuardSteps < 0 || raw.loopGuardSteps > 100) throw new HarnessConfigError(`${where}.loopGuardSteps must be a whole number from 0 (off) to 100`);
    out.loopGuardSteps = raw.loopGuardSteps;
  }
  if (raw.permissionMode !== undefined && raw.permissionMode !== null) {
    if (typeof raw.permissionMode !== "string" || !(HARNESS_PERMISSION_MODES as readonly string[]).includes(raw.permissionMode)) throw new HarnessConfigError(`${where}.permissionMode must be one of ${HARNESS_PERMISSION_MODES.join(", ")}`);
    out.permissionMode = raw.permissionMode as HarnessPermissionMode;
  }
  const po = parseProviderOptions(raw.providerOptions, `${where}.providerOptions`);
  if (po) out.providerOptions = po;
  if (raw.args !== undefined && raw.args !== null) {
    if (!Array.isArray(raw.args) || raw.args.length > 20 || raw.args.some((a) => typeof a !== "string" || !a || a.length > 300 || /[\0\r\n]/.test(a))) throw new HarnessConfigError(`${where}.args must be a list of up to 20 command-line arguments`);
    out.args = [...(raw.args as string[])];
  }
  const account = str(raw.cliAccount);
  if (account) {
    if (!CLI_ACCOUNT_ID_PATTERN.test(account)) throw new HarnessConfigError(`${where}.cliAccount must be an account id (settings.harnesses.cli.accounts)`);
    out.cliAccount = account;
  }
  const cli = str(raw.cli);
  if (cli) {
    if (!(CLI_IDS as readonly string[]).includes(cli)) throw new HarnessConfigError(`${where}.cli must be one of ${CLI_IDS.join(", ")}`);
    out.cli = cli as CliId;
  }
  if (raw.maxTurns !== undefined && raw.maxTurns !== null) {
    if (typeof raw.maxTurns !== "number" || !Number.isInteger(raw.maxTurns) || raw.maxTurns < 1 || raw.maxTurns > 10_000) throw new HarnessConfigError(`${where}.maxTurns must be a whole number from 1`);
    out.maxTurns = raw.maxTurns;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseComputers(raw: unknown, where: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > 50 || raw.some((c) => typeof c !== "string" || !COMPUTER_ID.test(c))) throw new HarnessConfigError(`${where} must be a list of computer ids`);
  return [...new Set(raw as string[])];
}

function parseSelectionFields(r: Record<string, unknown>, where: string): Omit<EngineSelection, "profile"> {
  const out: Omit<EngineSelection, "profile"> = {};
  const harness = str(r.harness);
  if (harness) {
    if (!(ENGINE_HARNESSES as readonly string[]).includes(harness)) throw new HarnessConfigError(`${where}.harness must be one of ${ENGINE_HARNESSES.join(", ")}`);
    out.harness = harness as EngineHarness;
  }
  const gateway = str(r.gateway);
  if (gateway) {
    if (!MODEL_GATEWAY_ID_PATTERN.test(gateway)) throw new HarnessConfigError(`${where}.gateway must be a gateway id`);
    out.gateway = gateway;
  }
  if (r.model !== undefined && r.model !== null && r.model !== "") {
    const m = str(r.model);
    if (!m || !MODEL.test(m)) throw new HarnessConfigError(`${where}.model must be a model id`);
    out.model = m;
  }
  const params = parseEngineParams(r.params, `${where}.params`);
  if (params) out.params = params;
  const computers = parseComputers(r.computers, `${where}.computers`);
  if (computers) out.computers = computers;
  return out;
}

/** An engine profile from raw input, or an error naming the field. */
export function parseEngineProfile(raw: unknown, where = "profile"): EngineProfile {
  if (!isObj(raw)) throw new HarnessConfigError(`${where} must be an object { id, harness, gateway?, model?, params?, computers? }`);
  for (const k of Object.keys(raw)) {
    if (!["id", "label", "description", "harness", "gateway", "model", "params", "computers", "enabled", "version", "updatedAt", "updatedBy"].includes(k)) throw new HarnessConfigError(`${where}.${k} is not a profile field`);
  }
  const id = str(raw.id);
  if (!id || !ENGINE_PROFILE_ID_PATTERN.test(id)) throw new HarnessConfigError(`${where}.id must be lowercase letters, digits, ".", "_" or "-" (up to 64)`);
  const fields = parseSelectionFields(raw, where);
  if (!fields.harness) throw new HarnessConfigError(`${where}.harness is required (${ENGINE_HARNESSES.join(", ")})`);
  const out: EngineProfile = { id, harness: fields.harness, ...fields };
  const label = str(raw.label);
  if (label) out.label = label.slice(0, 80);
  const description = str(raw.description);
  if (description) out.description = description.slice(0, 500);
  if (raw.enabled !== undefined && raw.enabled !== null) {
    if (typeof raw.enabled !== "boolean") throw new HarnessConfigError(`${where}.enabled must be true or false`);
    // absent means enabled: only a disabled profile records it
    if (!raw.enabled) out.enabled = false;
  }
  if (typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version >= 1) out.version = raw.version;
  if (typeof raw.updatedAt === "string" && !Number.isNaN(Date.parse(raw.updatedAt))) out.updatedAt = raw.updatedAt;
  const by = str(raw.updatedBy);
  if (by) out.updatedBy = by.slice(0, 200);
  return out;
}

/** An engine selection (a level of the cascade) from raw input; undefined when empty. */
export function parseEngineSelection(raw: unknown, where = "engineSelection"): EngineSelection | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    if (!ENGINE_PROFILE_ID_PATTERN.test(raw.trim())) throw new HarnessConfigError(`${where} must be a profile id or { profile?, harness?, gateway?, model?, params?, computers? }`);
    return { profile: raw.trim() };
  }
  if (!isObj(raw)) throw new HarnessConfigError(`${where} must be { profile?, harness?, gateway?, model?, params?, computers? }`);
  for (const k of Object.keys(raw)) {
    if (!["profile", "harness", "gateway", "model", "params", "computers"].includes(k)) throw new HarnessConfigError(`${where}.${k} is not a selection field (profile, harness, gateway, model, params, computers)`);
  }
  const out: EngineSelection = {};
  const profile = str(raw.profile);
  if (profile) {
    if (!ENGINE_PROFILE_ID_PATTERN.test(profile)) throw new HarnessConfigError(`${where}.profile must be a profile id`);
    out.profile = profile;
  }
  Object.assign(out, parseSelectionFields(raw, where));
  return Object.keys(out).length ? out : undefined;
}

// ── Compatibility ───────────────────────────────────────────────────────

const ENV_LOGIN_REFUSAL = "a harness never uses this server's environment or OAuth logins: give the gateway a vault credential";

/**
 * Why this engine cannot run through this gateway with this model (null: it can).
 * - polpo: provider APIs, Bedrock, Vertex, the Vercel AI Gateway, custom gateways, and the
 *   providers this server knows (env, OAuth); a ChatGPT plan only through Polpo's own openai-codex
 *   OAuth sign-in (Codex's ChatGPT sign-in is Codex's). No gateway: routed by the model's provider.
 * - claude-code: Anthropic's API, Bedrock, Vertex, the Vercel AI Gateway, a custom gateway in the
 *   Anthropic format. A Claude subscription (a CLI plan) is refused.
 * - codex: OpenAI's API, the Vercel AI Gateway, a custom gateway in the OpenAI Responses format,
 *   Codex's ChatGPT sign-in.
 * - opencode: the providers OpenCode runs on with a key, a Bedrock API key, the Vercel AI Gateway,
 *   a custom gateway (any format). Subscriptions are refused.
 * - cli: a CLI plan of the same CLI only (its use is checked per run: cliAccountUseProblem).
 */
export function engineCompatibilityProblem(
  harness: EngineHarness,
  gateway: ModelGateway | undefined,
  model?: string,
  opts: { cli?: CliId } = {},
): string | null {
  if (model !== undefined && !MODEL.test(model)) return `"${model}" is not a model id`;
  if (gateway && model && gateway.models?.available?.length) {
    const known = new Set([...gateway.models.available, gateway.models.main, gateway.models.haiku, gateway.models.sonnet, gateway.models.opus].filter(Boolean));
    // Polpo's "provider:model" spec names the gateway's provider first
    const id = gateway.provider && model.startsWith(`${gateway.provider}:`) ? model.slice(gateway.provider.length + 1) : model;
    if (!known.has(id)) return `gateway "${gateway.id}" does not offer model "${model}" (its models: ${gateway.models.available.slice(0, 8).join(", ")}${gateway.models.available.length > 8 ? "…" : ""})`;
  }
  const g = gateway;
  const name = harness === "polpo" ? "Polpo's engine" : harness === "cli" ? (opts.cli ? CLI_NAMES[opts.cli] : "The CLI engine") : HARNESS_NAMES[harness];
  const on = g ? ` on gateway "${g.id}" (${g.kind})` : "";
  if (harness === "cli") {
    if (!g) return null;
    if (g.kind !== "cli-plan" || !g.cli) return `${name} runs only on a person's plan (a CLI plan gateway), not${on}`;
    if (opts.cli && g.cli.cli !== opts.cli) return `${name} cannot use the ${CLI_NAMES[g.cli.cli]} plan of gateway "${g.id}"`;
    return null;
  }
  if (harness === "polpo") {
    if (!g) return null;
    if (g.kind === "cli-plan") return `${name} cannot run on a CLI plan (gateway "${g.id}"): a person's plan runs only the official CLI`;
    if (g.kind === "chatgpt-subscription" && g.source !== "oauth") return `${name} uses a ChatGPT plan only through Polpo's own OpenAI Codex sign-in; gateway "${g.id}" is Codex's ChatGPT sign-in (harness codex)`;
    return null;
  }
  if (!g) return `${name} needs a gateway (its credential): choose one in the profile`;
  if (DERIVED_GATEWAY_SOURCES.includes(g.source)) return `${name}${on}: ${ENV_LOGIN_REFUSAL}`;
  switch (harness) {
    case "claude-code":
      if (g.kind === "cli-plan" || g.kind === "chatgpt-subscription") return `${name}${on}: a subscription cannot run Claude Code for Polpo agents (Anthropic's terms); use an Anthropic API key, Bedrock, Vertex AI or a gateway`;
      if (g.kind === "provider-api" && g.provider !== "anthropic") return `${name} speaks Anthropic's API; gateway "${g.id}" is ${g.provider ?? "another provider"}'s`;
      if (g.kind === "custom" && g.format !== "anthropic") return `${name} speaks the Anthropic format; gateway "${g.id}" speaks "${g.format}"`;
      return null;
    case "codex":
      if (g.kind === "chatgpt-subscription") return g.source === "settings" ? null : `${name}${on}: Codex uses its own ChatGPT sign-in (a vault entry), not Polpo's OAuth`;
      if (g.kind === "cli-plan") return `${name}${on}: a CLI plan runs only the official CLI (harness "cli")`;
      if (g.kind === "bedrock" || g.kind === "vertex") return `${name} has no ${g.kind === "bedrock" ? "Bedrock" : "Vertex AI"} authentication`;
      if (g.kind === "provider-api" && g.provider !== "openai") return `${name} speaks OpenAI's API; gateway "${g.id}" is ${g.provider ?? "another provider"}'s`;
      if (g.kind === "custom" && g.format !== "openai-responses") return `${name} speaks the OpenAI Responses format; gateway "${g.id}" speaks "${g.format}"`;
      return null;
    case "opencode":
      if (g.kind === "cli-plan" || g.kind === "chatgpt-subscription") return `${name}${on}: OpenCode runs Polpo agents with an explicit credential only; personal subscriptions and logins are not used`;
      if (g.kind === "vertex") return `${name} does not run on Vertex AI here (use a provider API key, Bedrock or a gateway)`;
      if (g.kind === "provider-api" && !(OPENCODE_PROVIDER_IDS as readonly string[]).includes(g.provider ?? "")) return `${name} runs with a key on ${OPENCODE_PROVIDER_IDS.join(", ")}; for "${g.provider}" use a custom gateway with its base URL`;
      if (g.kind === "custom" && g.format === "google") return `${name}: a custom gateway speaks anthropic, openai-responses or openai-chat`;
      return null;
  }
}

// ── Resolution ──────────────────────────────────────────────────────────

export interface ResolveEngineContext {
  profiles: readonly EngineProfile[];
  /** When given, gateway ids are checked and compatibility is verified. */
  gateways?: readonly ModelGateway[];
  /** The agent's computers: a profile's preferred computers are narrowed to them (and "host"). */
  agentComputers?: readonly string[];
  /** The CLI accounts (to know an account's CLI). */
  cliAccounts?: readonly CliAccount[];
  /**
   * Leave disabled profiles out of `problem` (whether a profile can be chosen, or is healthy:
   * choosing a disabled profile is allowed). Runs never set it.
   */
  ignoreDisabled?: boolean;
}

interface State { harness?: EngineHarness; gateway?: string; model?: string; params: EngineParams; computers?: string[] }

function applyFields(state: State, f: Omit<EngineSelection, "profile">, fields: string[], prefix = ""): void {
  if (f.harness) { state.harness = f.harness; fields.push(`${prefix}harness`); }
  if (f.gateway) { state.gateway = f.gateway; fields.push(`${prefix}gateway`); }
  if (f.model) { state.model = f.model; fields.push(`${prefix}model`); }
  if (f.params) {
    for (const k of Object.keys(f.params) as EngineParamName[]) {
      const v = f.params[k];
      if (v === undefined) continue;
      // shallow merge: an object or list value replaces the one above (never merged)
      (state.params as Record<string, unknown>)[k] = Array.isArray(v) ? [...v] : isObj(v) ? structuredClone(v) : v;
      fields.push(`${prefix}params.${k}`);
    }
  }
  if (f.computers) { state.computers = [...f.computers]; fields.push(`${prefix}computers`); }
}

/**
 * The engine a run uses, through the cascade (levels in any order: they are sorted
 * instance → agent → mission → mission-agent → task → run). Never throws: unknown profiles or
 * gateways and incompatible choices are reported in `problem`, dropped params in `warnings`.
 */
export function resolveEngine(levels: readonly EngineSelectionLevel[], ctx: ResolveEngineContext): ResolvedEngine {
  const ordered = [...levels].sort((a, b) => ENGINE_LEVELS.indexOf(a.level) - ENGINE_LEVELS.indexOf(b.level));
  const state: State = { params: {} };
  let profileId: string | undefined;
  const trace: EngineTraceStep[] = [];
  const warnings: string[] = [];
  const problems: string[] = [];
  const disabled: string[] = [];
  for (const { level, selection } of ordered) {
    if (!selection) continue;
    const fields: string[] = [];
    const step: EngineTraceStep = { level, fields };
    if (selection.profile) {
      const p = ctx.profiles.find((x) => x.id === selection.profile);
      if (!p) {
        problems.push(`${level}: unknown engine profile "${selection.profile}"`);
      } else {
        // the safety switch: a disabled profile anywhere in the cascade stops the run (no fallback to
        // another level's engine, even when a later level names another profile)
        if (!isProfileEnabled(p) && !ctx.ignoreDisabled) {
          problems.push(disabledProfileProblem(level, p.id));
          if (!disabled.includes(p.id)) disabled.push(p.id);
        }
        // a profile resets everything chosen above it
        state.harness = undefined; state.gateway = undefined; state.model = undefined; state.params = {}; state.computers = undefined;
        profileId = p.id;
        step.profile = p.id;
        fields.push("profile");
        applyFields(state, p, fields, "");
      }
    }
    // a level naming no profile that changes the engine itself (harness, gateway, model) leaves the
    // profile above it: the result is a custom engine, not that profile (params-only overrides keep it)
    if (profileId && !selection.profile && (
      (selection.harness && selection.harness !== state.harness)
      || (selection.gateway && selection.gateway !== state.gateway)
      || (selection.model && selection.model !== state.model)
    )) profileId = undefined;
    applyFields(state, selection, fields);
    if (fields.length) trace.push(step);
  }
  const harness: EngineHarness = state.harness ?? "polpo";
  const gateway = state.gateway ? ctx.gateways?.find((g) => g.id === state.gateway) : undefined;
  if (state.gateway && ctx.gateways && !gateway) problems.push(`unknown gateway "${state.gateway}"`);

  // the CLI: the gateway's plan, else the account's CLI, else params.cli
  const account = state.params.cliAccount ? ctx.cliAccounts?.find((a) => a.id === state.params.cliAccount) : undefined;
  const cli: CliId | undefined = harness === "cli" ? (gateway?.cli?.cli ?? account?.cli ?? state.params.cli) : undefined;

  // params the final engine does not take
  const allowed = new Set<EngineParamName>(ENGINE_PARAMS_FOR[harness]);
  if (harness === "cli" && cli === "codex") allowed.delete("maxBudgetUsd");
  const params: EngineParams = {};
  const engineName = harness === "polpo" ? "Polpo's engine" : harness === "cli" ? (cli ? CLI_NAMES[cli] : "the CLI engine") : HARNESS_NAMES[harness];
  for (const k of Object.keys(state.params) as EngineParamName[]) {
    const v = state.params[k];
    if (v === undefined) continue;
    if (!allowed.has(k)) { warnings.push(`params.${k} dropped: ${engineName} does not take it`); continue; }
    if (k === "effort" && harness !== "polpo" && !isHarnessEffort(v)) { warnings.push(`params.effort "${String(v)}" dropped: ${engineName} takes ${HARNESS_EFFORTS.join(", ")}`); continue; }
    (params as Record<string, unknown>)[k] = v;
  }
  if (harness === "cli" && !cli) problems.push(`the CLI engine needs a CLI plan gateway, an account (params.cliAccount) or params.cli`);
  if (harness === "cli" && params.cliAccount && gateway?.cli && !gateway.cli.accounts.includes(params.cliAccount)) {
    problems.push(`account "${params.cliAccount}" is not bound to gateway "${gateway.id}"`);
  }

  // preferred computers: a subset of the agent's
  let computers = state.computers;
  if (computers && ctx.agentComputers) {
    const mine = new Set(["host", ...ctx.agentComputers]);
    const kept = computers.filter((c) => mine.has(c));
    const dropped = computers.filter((c) => !mine.has(c));
    if (dropped.length) warnings.push(`computers ${dropped.join(", ")} ignored: not among the agent's computers`);
    computers = kept.length ? kept : undefined;
  }

  if (problems.length === disabled.length && (gateway || harness !== "polpo") && ctx.gateways) {
    const p = engineCompatibilityProblem(harness, gateway, state.model, cli ? { cli } : {});
    if (p) problems.push(p);
  }
  return {
    harness,
    ...(profileId ? { profile: profileId } : {}),
    ...(state.gateway ? { gateway: state.gateway } : {}),
    ...(state.model ? { model: state.model } : {}),
    params,
    ...(computers ? { computers } : {}),
    trace,
    warnings,
    ...(problems.length ? { problem: problems.join("; ") } : {}),
    ...(disabled.length ? { disabledProfiles: disabled } : {}),
  };
}

/** The snapshot a run keeps of its engine (plain JSON, no secret: credentials stay vault references and are left out). */
export function toEngineSnapshot(
  resolved: ResolvedEngine,
  ctx: { profiles?: readonly EngineProfile[]; gateways?: readonly ModelGateway[]; at?: string } = {},
): EngineSnapshot {
  const p = resolved.profile ? ctx.profiles?.find((x) => x.id === resolved.profile) : undefined;
  const g = resolved.gateway ? ctx.gateways?.find((x) => x.id === resolved.gateway) : undefined;
  return {
    ...structuredClone(resolved),
    ...(ctx.at ? { resolvedAt: ctx.at } : {}),
    ...(p ? { profileInfo: { id: p.id, ...(p.label ? { label: p.label } : {}), ...(p.version ? { version: p.version } : {}) } } : {}),
    ...(g ? {
      gatewayInfo: {
        id: g.id, kind: g.kind, source: g.source, ...(g.label ? { label: g.label } : {}), ...(g.provider ? { provider: g.provider } : {}),
        ...(g.baseUrl ? { baseUrl: g.baseUrl } : {}), ...(g.version ? { version: g.version } : {}),
      },
    } : {}),
  };
}

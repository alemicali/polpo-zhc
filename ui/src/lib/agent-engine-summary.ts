/**
 * What an agent's engine is, at a glance (the agent page's Engine card, the agents list's label, the
 * profile-first editor): where it comes from (its own profile, the instance default, a custom engine,
 * legacy engine fields), every field the profile brings (harness, gateway, model, effort, budget, other
 * params, preferred computers) and which of them a level below the profile overrides.
 *
 * Overrides are read from the resolve trace when there is one (POST /engines/resolve { agent }: each
 * level's fields, "params.effort"…) and from the agent's own selection otherwise
 * (agent.engineProfile = { profile, params }), compared with the profile's own values. Pure helpers.
 */
import type { EngineHarness, EngineParams, EngineSelection } from "@polpo-ai/react";
import { HARNESS_LABELS, TRACE_LEVEL_LABELS, harnessTakes, selectionProfileId } from "@/lib/engines";
import { gatewayLogo, harnessLogo, modelLogo, prettyModel, profileLogos, type EngineLogo, type GatewayLike, type ProfileLogos } from "@/lib/engine-logos";

// ── Inputs (loose shapes: the agent config, GET /engines, the resolve result) ──

export interface SummaryProfile {
  id: string;
  label?: string;
  harness: EngineHarness | string;
  gateway?: string;
  model?: string;
  params?: EngineParams;
  computers?: string[];
  /** The safety switch (Settings → Engines): false = disabled, its runs are paused. */
  enabled?: boolean;
}

export interface SummaryEngines {
  profiles: ReadonlyArray<SummaryProfile>;
  gateways: ReadonlyArray<GatewayLike & { id: string }>;
  defaultProfile?: string;
}

export interface SummaryResolved {
  harness: EngineHarness | string;
  profile?: string;
  gateway?: string;
  model?: string;
  params?: EngineParams;
  computers?: string[];
  trace?: ReadonlyArray<{ level: string; profile?: string; fields: string[] }>;
  problem?: string;
  warnings?: string[];
}

export interface SummaryAgent {
  name?: string;
  engineProfile?: unknown;
  engine?: unknown;
  model?: string;
  reasoning?: string;
}

// ── Legacy engine fields (agent.engine / agent.model) ──

export interface LegacyEngine {
  harness: EngineHarness | "external";
  model?: string;
  effort?: string;
  maxBudgetUsd?: number;
  permissionMode?: string;
  /** A CLI engine's account. */
  account?: string;
}

/** The agent's own engine fields, when it still has them (an external worker is not a legacy engine). */
export function legacyEngineOf(agent: SummaryAgent | null | undefined): LegacyEngine | undefined {
  if (!agent) return undefined;
  const e = agent.engine;
  if (e && typeof e === "object") {
    const o = e as { harness?: string; type?: string; cli?: string; model?: string; effort?: string; maxBudgetUsd?: number; permissionMode?: string; account?: string };
    const harness = (o.type === "cli" ? "cli" : o.harness) as EngineHarness | undefined;
    if (!harness) return undefined;
    return {
      harness,
      ...(o.model ? { model: o.model } : {}),
      ...(o.effort ? { effort: o.effort } : {}),
      ...(typeof o.maxBudgetUsd === "number" ? { maxBudgetUsd: o.maxBudgetUsd } : {}),
      ...(o.permissionMode ? { permissionMode: o.permissionMode } : {}),
      ...(o.account ? { account: o.account } : {}),
    };
  }
  if (agent.model) {
    return { harness: "polpo", model: agent.model, ...(agent.reasoning && agent.reasoning !== "off" ? { effort: agent.reasoning } : {}) };
  }
  return undefined;
}

export const isExternalAgent = (agent: SummaryAgent | null | undefined) => agent?.engine === "external";

// ── Rows ──

export type SummaryRowKey = "harness" | "gateway" | "model" | "effort" | "maxBudgetUsd" | "computers" | `param:${string}`;

export interface SummaryOverride {
  /** The level that set it ("agent", "mission"…), and how to say it. */
  level: string;
  levelLabel: string;
  /** The profile's own value (undefined: the profile leaves it unset). */
  from?: string;
  to?: string;
  /** «profile: high → agent: medium». */
  text: string;
}

export interface SummaryRow {
  key: SummaryRowKey;
  label: string;
  value?: string;
  /** The mark next to the value (harness, gateway, model maker). */
  logo?: EngineLogo;
  override?: SummaryOverride;
}

export type SummarySource = "agent-profile" | "instance-default" | "inherited-profile" | "custom" | "legacy" | "external" | "none";

export interface EngineSummary {
  source: SummarySource;
  /** The profile it runs (none for a custom engine). */
  profileId?: string;
  profileLabel?: string;
  /** The instance default's id (also when the agent does not use it). */
  defaultProfile?: string;
  rows: SummaryRow[];
  overrides: SummaryRow[];
  logos?: ProfileLogos;
  /** One line: «codex-sol · Codex · GPT-6.2 Sol · high». */
  line: string;
  legacy?: LegacyEngine;
  /** Its profile is switched off (Settings → Engines): new runs on it are paused. */
  disabled?: boolean;
  problem?: string;
  warnings: string[];
}

const PARAM_LABELS: Record<string, string> = {
  permissionMode: "Permissions", loopGuardSteps: "Loop guard", maxTurns: "Max turns", providerOptions: "Provider options",
  cliAccount: "CLI account", cli: "CLI", args: "Extra args",
};

export function formatUsd(v: number | undefined): string | undefined {
  if (v === undefined || v === null || !Number.isFinite(v)) return undefined;
  return `$${v % 1 === 0 ? v : v.toFixed(2)} / run`;
}

function paramText(k: string, v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (k === "maxBudgetUsd") return formatUsd(v as number);
  if (Array.isArray(v)) return v.join(" ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

interface State { harness: string; gateway?: string; model?: string; params: EngineParams; computers?: string[] }

/** The value of a row key in an engine state, as text. */
function valueOf(s: Partial<State> | undefined, key: SummaryRowKey, gateways: SummaryEngines["gateways"]): string | undefined {
  if (!s) return undefined;
  switch (key) {
    case "harness": return s.harness ? HARNESS_LABELS[s.harness as EngineHarness] ?? s.harness : undefined;
    case "gateway": return s.gateway ? gateways.find((g) => g.id === s.gateway)?.label ?? s.gateway : undefined;
    case "model": return s.model ? prettyModel(s.model) ?? s.model : undefined;
    case "effort": return s.params?.effort;
    case "maxBudgetUsd": return formatUsd(s.params?.maxBudgetUsd);
    case "computers": return s.computers?.length ? s.computers.join(", ") : undefined;
    default: return paramText(key.slice("param:".length), (s.params as Record<string, unknown> | undefined)?.[key.slice("param:".length)]);
  }
}

const traceFieldKey = (f: string): SummaryRowKey | undefined => {
  if (f === "profile") return undefined;
  if (f === "harness" || f === "gateway" || f === "model" || f === "computers") return f;
  if (f === "params.effort") return "effort";
  if (f === "params.maxBudgetUsd") return "maxBudgetUsd";
  if (f.startsWith("params.")) return `param:${f.slice("params.".length)}`;
  return undefined;
};

const selectionFieldKeys = (sel: Exclude<EngineSelection, string>): SummaryRowKey[] => {
  const keys: SummaryRowKey[] = [];
  if (sel.harness) keys.push("harness");
  if (sel.gateway) keys.push("gateway");
  if (sel.model) keys.push("model");
  if (sel.computers) keys.push("computers");
  for (const k of Object.keys(sel.params ?? {})) {
    if ((sel.params as Record<string, unknown>)[k] === undefined) continue;
    keys.push(k === "effort" ? "effort" : k === "maxBudgetUsd" ? "maxBudgetUsd" : `param:${k}`);
  }
  return keys;
};

function buildRows(
  state: State,
  engines: SummaryEngines,
  profile: SummaryProfile | undefined,
  setBy: Map<SummaryRowKey, string>,
): SummaryRow[] {
  const profileState: State | undefined = profile ? { harness: profile.harness, gateway: profile.gateway, model: profile.model, params: profile.params ?? {}, computers: profile.computers } : undefined;
  const gw = state.gateway ? engines.gateways.find((g) => g.id === state.gateway) : undefined;
  const keys: SummaryRowKey[] = ["harness", "gateway", "model", "effort", "maxBudgetUsd"];
  const extra = new Set<string>([...Object.keys(state.params ?? {}), ...Object.keys(profileState?.params ?? {})]);
  for (const k of extra) if (k !== "effort" && k !== "maxBudgetUsd") keys.push(`param:${k}`);
  keys.push("computers");
  const rows: SummaryRow[] = [];
  for (const key of keys) {
    const value = valueOf(state, key, engines.gateways);
    // unset rows are left out, except the main ones (shown as the harness's default)
    if (value === undefined && !["harness", "model", "effort"].includes(key)) continue;
    const label = key === "harness" ? "Harness" : key === "gateway" ? "Gateway" : key === "model" ? "Model" : key === "effort" ? "Effort"
      : key === "maxBudgetUsd" ? "Budget" : key === "computers" ? "Computers" : PARAM_LABELS[key.slice(6)] ?? key.slice(6);
    const logo = key === "harness" ? harnessLogo(state.harness) : key === "gateway" && state.gateway ? (gw ? gatewayLogo(gw) : { key: "generic" as const, title: state.gateway }) : key === "model" ? modelLogo(state.model) : undefined;
    const row: SummaryRow = { key, label, ...(value !== undefined ? { value } : {}), ...(logo ? { logo } : {}) };
    const level = setBy.get(key);
    if (profileState && level) {
      const from = valueOf(profileState, key, engines.gateways);
      if (from !== value) {
        const levelLabel = TRACE_LEVEL_LABELS[level] ?? level;
        row.override = { level, levelLabel, ...(from !== undefined ? { from } : {}), ...(value !== undefined ? { to: value } : {}), text: `profile: ${from ?? "not set"} → ${levelLabel}: ${value ?? "not set"}` };
      }
    }
    rows.push(row);
  }
  return rows;
}

/** The one-line summary: «codex-sol · Codex · GPT-6.2 Sol · high». */
function summaryLine(name: string | undefined, state: State | undefined): string {
  if (!state) return name ?? "";
  return [name, HARNESS_LABELS[state.harness as EngineHarness] ?? state.harness, state.model ? prettyModel(state.model) : undefined, state.params?.effort]
    .filter(Boolean).join(" · ");
}

/**
 * The agent's engine summary. `resolved` (POST /engines/resolve { agent }) is what the server says it
 * runs; without it (the agents list) it is derived from the agent's selection and the profiles.
 */
export function agentEngineSummary(
  agent: SummaryAgent,
  engines: SummaryEngines | null | undefined,
  resolved?: SummaryResolved | null,
): EngineSummary {
  const eng: SummaryEngines = engines ?? { profiles: [], gateways: [] };
  const sel = agent.engineProfile as EngineSelection | undefined;
  const ownProfile = selectionProfileId(sel);
  const legacy = legacyEngineOf(agent);
  const defaultProfile = eng.defaultProfile;
  const findProfile = (id?: string) => (id ? eng.profiles.find((p) => p.id === id) : undefined);
  const base = { ...(defaultProfile ? { defaultProfile } : {}), ...(legacy ? { legacy } : {}), warnings: resolved?.warnings ?? [] } as const;

  if (isExternalAgent(agent) && !ownProfile) {
    return { ...base, source: "external", rows: [], overrides: [], line: "External worker" };
  }

  let source: SummarySource;
  let profileId: string | undefined;
  let state: State | undefined;
  const setBy = new Map<SummaryRowKey, string>();

  if (resolved) {
    profileId = resolved.profile;
    state = { harness: resolved.harness, gateway: resolved.gateway, model: resolved.model, params: resolved.params ?? {}, computers: resolved.computers };
    const trace = resolved.trace ?? [];
    let at = -1;
    if (profileId) for (let i = trace.length - 1; i >= 0; i--) if (trace[i]!.profile === profileId) { at = i; break; }
    for (const step of trace.slice(at + 1)) for (const f of step.fields) { const k = traceFieldKey(f); if (k) setBy.set(k, step.level); }
    const profileLevel = at >= 0 ? trace[at]!.level : undefined;
    source = !profileId ? (legacy && !ownProfile ? "legacy" : "custom")
      : ownProfile === profileId || profileLevel === "agent" ? "agent-profile"
      : profileLevel === "instance" ? "instance-default"
      : "inherited-profile";
  } else if (ownProfile) {
    profileId = ownProfile;
    source = "agent-profile";
    const p = findProfile(ownProfile);
    if (typeof sel === "object" && sel) {
      for (const k of selectionFieldKeys(sel)) setBy.set(k, "agent");
      // a level naming no profile but changing the engine leaves it a custom engine (server rule): here the agent names it, so it stays
    }
    if (p) {
      const o = typeof sel === "object" && sel ? sel : {};
      state = {
        harness: o.harness ?? p.harness, gateway: o.gateway ?? p.gateway, model: o.model ?? p.model,
        params: { ...(p.params ?? {}), ...(o.params ?? {}) }, computers: o.computers ?? p.computers,
      };
    }
  } else if (!legacy && !isExternalAgent(agent) && defaultProfile) {
    profileId = defaultProfile;
    source = "instance-default";
    const p = findProfile(defaultProfile);
    if (p) state = { harness: p.harness, gateway: p.gateway, model: p.model, params: p.params ?? {}, computers: p.computers };
  } else if (typeof sel === "object" && sel && (sel.harness || sel.model)) {
    source = "custom";
    state = { harness: sel.harness ?? "polpo", gateway: sel.gateway, model: sel.model, params: sel.params ?? {}, computers: sel.computers };
  } else if (legacy) {
    source = "legacy";
    state = {
      harness: legacy.harness === "external" ? "polpo" : legacy.harness, model: legacy.model,
      params: { ...(legacy.effort ? { effort: legacy.effort as EngineParams["effort"] } : {}), ...(legacy.maxBudgetUsd !== undefined ? { maxBudgetUsd: legacy.maxBudgetUsd } : {}), ...(legacy.permissionMode ? { permissionMode: legacy.permissionMode } : {}) },
    };
  } else {
    source = "none";
  }

  const profile = findProfile(profileId);
  const rows = state ? buildRows(state, eng, profile, setBy) : [];
  const gw = state?.gateway ? eng.gateways.find((g) => g.id === state!.gateway) : undefined;
  const logos = state ? profileLogos({ harness: state.harness, ...(state.gateway ? { gateway: state.gateway } : {}), ...(state.model ? { model: state.model } : {}) }, gw) : undefined;
  return {
    ...base,
    source,
    ...(profileId ? { profileId } : {}),
    ...(profile?.label && profile.label !== profileId ? { profileLabel: profile.label } : {}),
    rows,
    overrides: rows.filter((r) => r.override),
    ...(logos ? { logos } : {}),
    line: summaryLine(profileId ?? (source === "custom" || source === "legacy" ? "custom" : undefined), state),
    ...(profile?.enabled === false ? { disabled: true } : {}),
    ...(resolved?.problem ? { problem: resolved.problem } : {}),
  };
}

// ── The profile-first editor ──

const HARNESS_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const POLPO_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The efforts a harness takes. */
export function effortsFor(harness: EngineHarness | string | undefined): readonly string[] {
  return !harness || harness === "polpo" ? POLPO_EFFORTS : HARNESS_EFFORTS;
}

/** Whether a harness takes a per-run budget (Polpo's engine does not). */
export const takesBudget = (harness: EngineHarness | string | undefined) => !!harness && harnessTakes(harness as EngineHarness, "maxBudgetUsd");

export interface EngineEditorForm {
  /** "" = the instance default (no profile of its own). */
  profile: string;
  /** "" = as the profile. */
  effort: string;
  /** "" = as the profile. */
  maxBudgetUsd: string;
}

/** The form from the agent's selection. */
export function engineEditorFormFrom(sel: unknown): EngineEditorForm {
  const s = sel as EngineSelection | undefined;
  const o = typeof s === "object" && s ? s : undefined;
  return {
    profile: selectionProfileId(s) ?? "",
    effort: o?.params?.effort ?? "",
    maxBudgetUsd: o?.params?.maxBudgetUsd !== undefined ? String(o.params.maxBudgetUsd) : "",
  };
}

/**
 * agent.engineProfile from the form: null (instance default), "id" (the profile as is) or
 * { profile, params } with the overrides that differ from the profile's own values.
 */
export function engineSelectionFromForm(form: EngineEditorForm, profile?: SummaryProfile): { selection?: EngineSelection | null; error?: string } {
  const id = form.profile.trim();
  if (!id) return { selection: null };
  const params: EngineParams = {};
  if (form.effort && form.effort !== profile?.params?.effort) params.effort = form.effort as EngineParams["effort"];
  const raw = form.maxBudgetUsd.trim();
  if (raw) {
    const v = Number(raw.replace(",", "."));
    if (!Number.isFinite(v) || v <= 0) return { error: "The budget per run is a positive number (USD)" };
    if (profile && !takesBudget(profile.harness)) return { error: `${HARNESS_LABELS[profile.harness as EngineHarness] ?? profile.harness} takes no budget per run` };
    if (v !== profile?.params?.maxBudgetUsd) params.maxBudgetUsd = v;
  }
  return { selection: Object.keys(params).length ? { profile: id, params } : id };
}

/**
 * A profile matching an agent's legacy engine (same harness and model, else same harness and no
 * model): what «convert to profile» picks, with the effort / budget that differ as overrides.
 */
export function profileForLegacy(legacy: LegacyEngine, profiles: ReadonlyArray<SummaryProfile>): { profile: SummaryProfile; selection: EngineSelection } | undefined {
  if (legacy.harness === "external") return undefined;
  const norm = (m?: string) => m?.trim().toLowerCase().replace(/^[a-z-]+:/, "");
  const same = profiles.filter((p) => p.harness === legacy.harness);
  const match = same.find((p) => norm(p.model) === norm(legacy.model)) ?? (!legacy.model ? same.find((p) => !p.model) : undefined);
  if (!match) return undefined;
  const { selection } = engineSelectionFromForm({
    profile: match.id,
    effort: legacy.effort && effortsFor(match.harness).includes(legacy.effort) ? legacy.effort : "",
    maxBudgetUsd: legacy.maxBudgetUsd !== undefined && takesBudget(match.harness) ? String(legacy.maxBudgetUsd) : "",
  }, match);
  return { profile: match, selection: selection ?? match.id };
}

/** «Codex · gpt-6.2-sol · effort high · $5 / run» — a legacy engine in a line. */
export function legacyEngineText(l: LegacyEngine): string {
  return [l.harness === "external" ? "External worker" : HARNESS_LABELS[l.harness] ?? l.harness, l.model, l.effort ? `effort ${l.effort}` : "", formatUsd(l.maxBudgetUsd), l.account ? `account ${l.account}` : ""]
    .filter(Boolean).join(" · ");
}

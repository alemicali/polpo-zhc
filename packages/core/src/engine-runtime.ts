/**
 * Engine profiles at run time: the catalog of gateways and profiles an instance has, the cascade
 * levels a run resolves (instance → agent → mission → mission per-agent → task → run), and the
 * resolved engine materialized onto the agent config the run uses.
 *
 * Where the selections live:
 * - instance: settings.defaultEngineProfile (only for agents with no engine and no model of their own);
 * - agent: agent.engineProfile (a profile id, or { profile?, model?, params?… }); without it the
 *   agent's own engine configuration (agent.engine / model / reasoning) projected (engine-legacy.ts);
 * - mission: the mission document's engineProfile (default) and agentEngineProfiles[agent];
 * - task: Task.engineOverride { profile?, effort?, model? };
 * - run: Task.engineOverride.run (the next run only; cleared when it starts).
 *
 * Gateways and profiles: settings.gateways / settings.engineProfiles (mutable, versioned, with a
 * change log) plus the ones derived from today's configuration (projectLegacyConfig: the harness
 * settings, the CLI accounts, the custom providers, the providers found in the environment / OAuth),
 * shadowed by a settings entry with the same id.
 *
 * Behaviour-preserving: a run whose levels name no profile (and set no mission / run choice) runs
 * its agent config exactly as before; only its snapshot (profile, gateway, trace) is recorded. A run
 * with a profile somewhere in its cascade runs the resolved engine, materialized into today's
 * shapes (agent.engine with engine.upstream, or Polpo's model / reasoning / maxTurns), so the
 * engines and resolveHarnessAuth work unchanged.
 */
import { HarnessConfigError, harnessesSettingsOf, type HarnessesSettings } from "./harnesses.js";
import {
  parseEngineProfile, parseEngineSelection, resolveEngine, toEngineSnapshot, ENGINE_PROFILE_ID_PATTERN,
  type EngineProfile, type EngineSelection, type EngineSelectionLevel, type EngineSnapshot, type ResolvedEngine,
} from "./engine-profiles.js";
import {
  parseModelGateway, gatewayBudgetLevelsReached, gatewayHoldsNewRuns,
  type ChangeStamp, type EngineConfigChange, type GatewayBudgetLevel, type ModelGateway,
} from "./model-gateways.js";
import {
  projectLegacyConfig, toAgentEngine, toPolpoAgentFields, EngineMaterializeError,
  type DetectedProviderInput, type LegacyAgentInput, type LegacyEngineProjection,
} from "./engine-legacy.js";
import { normalizeTaskEngineOverride, type TaskEngineOverride } from "./task-engine-override.js";

/** The settings fields of gateways and profiles. */
export interface EngineSettingsInput {
  gateways?: unknown;
  engineProfiles?: unknown;
  defaultEngineProfile?: unknown;
  harnesses?: unknown;
}

export interface ParsedEngineSettings {
  gateways: ModelGateway[];
  profiles: EngineProfile[];
  defaultProfile?: string;
  /** Entries that could not be read (dropped at run time; an edit must fix them). */
  warnings: string[];
}

/** settings.gateways / settings.engineProfiles / settings.defaultEngineProfile, leniently (invalid entries dropped with a warning). */
export function readEngineSettings(settings: EngineSettingsInput | undefined): ParsedEngineSettings {
  const warnings: string[] = [];
  const gateways: ModelGateway[] = [];
  const profiles: EngineProfile[] = [];
  const rawG = settings?.gateways;
  if (Array.isArray(rawG)) {
    rawG.forEach((g, i) => {
      try {
        const parsed = parseModelGateway(g, `settings.gateways[${i}]`);
        if (gateways.some((x) => x.id === parsed.id)) warnings.push(`settings.gateways[${i}]: "${parsed.id}" appears twice`);
        else gateways.push(parsed);
      } catch (err) { warnings.push((err as Error).message); }
    });
  } else if (rawG !== undefined && rawG !== null) warnings.push("settings.gateways must be a list");
  const rawP = settings?.engineProfiles;
  if (Array.isArray(rawP)) {
    rawP.forEach((p, i) => {
      try {
        const parsed = parseEngineProfile(p, `settings.engineProfiles[${i}]`);
        if (profiles.some((x) => x.id === parsed.id)) warnings.push(`settings.engineProfiles[${i}]: "${parsed.id}" appears twice`);
        else profiles.push(parsed);
      } catch (err) { warnings.push((err as Error).message); }
    });
  } else if (rawP !== undefined && rawP !== null) warnings.push("settings.engineProfiles must be a list");
  const d = settings?.defaultEngineProfile;
  let defaultProfile: string | undefined;
  if (typeof d === "string" && d.trim()) {
    if (ENGINE_PROFILE_ID_PATTERN.test(d.trim())) defaultProfile = d.trim();
    else warnings.push("settings.defaultEngineProfile must be a profile id");
  }
  return { gateways, profiles, ...(defaultProfile ? { defaultProfile } : {}), warnings };
}

/** Where a catalog entry comes from: settings (editable) or derived from today's configuration (read-only here). */
export type EngineCatalogOrigin = "settings" | "derived";

export interface EngineCatalog {
  gateways: ModelGateway[];
  profiles: EngineProfile[];
  /** Ids defined in settings (editable); the others are derived. */
  origin: { gateways: Record<string, EngineCatalogOrigin>; profiles: Record<string, EngineCatalogOrigin> };
  projection: LegacyEngineProjection;
  defaultProfile?: string;
  harnesses: HarnessesSettings | undefined;
  warnings: string[];
}

export interface EngineCatalogInput {
  settings?: (EngineSettingsInput & Record<string, unknown>) | undefined;
  providers?: Record<string, unknown> | undefined;
  agents?: readonly LegacyAgentInput[];
}

/**
 * The instance's gateways and profiles: settings first, then the ones derived from today's
 * configuration whose id no settings entry takes.
 */
export function buildEngineCatalog(input: EngineCatalogInput, opts: { detected?: readonly DetectedProviderInput[] } = {}): EngineCatalog {
  const own = readEngineSettings(input.settings);
  const projection = projectLegacyConfig({ settings: input.settings as { harnesses?: unknown } | undefined, providers: input.providers, agents: input.agents ?? [] }, opts);
  const origin: EngineCatalog["origin"] = { gateways: {}, profiles: {} };
  const gateways: ModelGateway[] = [];
  for (const g of own.gateways) { gateways.push(g); origin.gateways[g.id] = "settings"; }
  for (const g of projection.gateways) if (!origin.gateways[g.id]) { gateways.push(g); origin.gateways[g.id] = "derived"; }
  const profiles: EngineProfile[] = [];
  for (const p of own.profiles) { profiles.push(p); origin.profiles[p.id] = "settings"; }
  for (const p of projection.profiles) if (!origin.profiles[p.id]) { profiles.push(p); origin.profiles[p.id] = "derived"; }
  const warnings = [...own.warnings, ...projection.warnings];
  for (const p of own.profiles) {
    if (p.gateway && !gateways.some((g) => g.id === p.gateway)) warnings.push(`profile "${p.id}": unknown gateway "${p.gateway}"`);
  }
  if (own.defaultProfile && !profiles.some((p) => p.id === own.defaultProfile)) warnings.push(`settings.defaultEngineProfile: unknown profile "${own.defaultProfile}"`);
  return {
    gateways, profiles, origin, projection, ...(own.defaultProfile ? { defaultProfile: own.defaultProfile } : {}),
    harnesses: harnessesSettingsOf(input.settings as { harnesses?: unknown } | undefined), warnings,
  };
}

// ── Selections ─────────────────────────────────────────────────────────

/** The agent fields the cascade reads. */
export interface EngineAgentInput extends LegacyAgentInput {
  engineProfile?: unknown;
  computers?: string[];
}

/** The mission document fields the cascade reads. */
export interface EngineMissionInput {
  engineProfile?: unknown;
  agentEngineProfiles?: unknown;
}

/** A selection value leniently (a profile id or an object; invalid: undefined). */
export function readEngineSelection(raw: unknown): EngineSelection | undefined {
  try { return parseEngineSelection(raw); } catch { return undefined; }
}

/** A mission's selection for this agent (agentEngineProfiles[agent]). */
export function missionAgentSelection(mission: EngineMissionInput | undefined, agent: string): EngineSelection | undefined {
  const m = mission?.agentEngineProfiles;
  if (!m || typeof m !== "object" || Array.isArray(m)) return undefined;
  return readEngineSelection((m as Record<string, unknown>)[agent]);
}

/** The task level from Task.engineOverride ({ profile?, effort?, model? }). */
export function taskEngineSelection(o: TaskEngineOverride | undefined): EngineSelection | undefined {
  const n = normalizeTaskEngineOverride(o);
  if (!n) return undefined;
  const sel: EngineSelection = {
    ...(n.profile ? { profile: n.profile } : {}), ...(n.model ? { model: n.model } : {}), ...(n.effort ? { params: { effort: n.effort } } : {}),
  };
  return Object.keys(sel).length ? sel : undefined;
}

/** The run level from Task.engineOverride.run (the next run only). */
export function runEngineSelection(o: TaskEngineOverride | undefined): EngineSelection | undefined {
  return taskEngineSelection(normalizeTaskEngineOverride(o)?.run);
}

export interface EngineLevelsInput {
  catalog: EngineCatalog;
  agent: EngineAgentInput;
  mission?: EngineMissionInput;
  task?: { engineOverride?: TaskEngineOverride };
  /** An agent endpoint's engine (AgentEndpoint.engine): over the agent's, under a task's. */
  endpoint?: EngineSelection;
}

export interface EngineLevels {
  levels: EngineSelectionLevel[];
  /**
   * A profile (or a mission / run choice) is in the cascade: the run uses the resolved engine.
   * false: the agent's own configuration runs as before (the resolution is only recorded).
   */
  profileDriven: boolean;
}

/** The cascade levels of a run. */
export function engineLevelsFor(i: EngineLevelsInput): EngineLevels {
  const { catalog, agent } = i;
  const agentSel = readEngineSelection(agent.engineProfile);
  const ownEngine = agent.engine !== undefined && agent.engine !== null && agent.engine !== "" && agent.engine !== "polpo";
  const bare = !agentSel && !ownEngine && !agent.model;
  const legacyAgent = agentSel ? undefined : (catalog.projection.agents[agent.name] ?? projectLegacyConfig({ settings: { harnesses: catalog.harnesses }, agents: [agent] }).agents[agent.name]);
  const missionSel = readEngineSelection(i.mission?.engineProfile);
  const missionAgentSel = missionAgentSelection(i.mission, agent.name);
  const taskOverride = normalizeTaskEngineOverride(i.task?.engineOverride);
  const taskSel = taskEngineSelection(taskOverride);
  const runSel = runEngineSelection(taskOverride);
  const instanceSel: EngineSelection | undefined = catalog.defaultProfile && bare ? { profile: catalog.defaultProfile } : catalog.projection.instance;
  const levels: EngineSelectionLevel[] = [
    { level: "instance", selection: instanceSel },
    { level: "agent", selection: agentSel ?? (bare && catalog.defaultProfile ? undefined : legacyAgent) },
    { level: "endpoint", selection: i.endpoint },
    { level: "mission", selection: missionSel },
    { level: "mission-agent", selection: missionAgentSel },
    { level: "task", selection: taskSel },
    { level: "run", selection: runSel },
  ];
  const profileDriven = !!agentSel || !!i.endpoint || !!missionSel || !!missionAgentSel || !!taskOverride?.profile || !!runSel || (bare && !!catalog.defaultProfile);
  return { levels, profileDriven };
}

// ── Resolution and materialization ─────────────────────────────────────

export interface RunEngineAgent extends EngineAgentInput {
  engine?: unknown;
  model?: string;
  reasoning?: unknown;
  maxTurns?: number;
}

export interface RunEngineResolution<A> {
  resolved: ResolvedEngine;
  snapshot: EngineSnapshot;
  profileDriven: boolean;
  /** The agent config the run uses (the same object when not profile-driven). */
  agent: A;
  /** Preferred computers (the profile's, narrowed to the agent's). */
  computers?: string[];
  /** Why the run cannot start with this engine (profile-driven runs only). */
  problem?: string;
}

/** A Polpo model spec through a gateway: "provider:model" with the gateway's provider when the model names none. */
function polpoModelFor(model: string | undefined, gateway: ModelGateway | undefined): string | undefined {
  if (!model) return undefined;
  if (!gateway?.provider || model.includes(":")) return model;
  return `${gateway.provider}:${model}`;
}

/**
 * A resolved engine as the agent config a run uses: harness / CLI engines become agent.engine
 * (engine.upstream when the gateway differs from the instance's), Polpo's engine its model,
 * reasoning and maxTurns. Identity, skills, vault, grants, computers… stay the agent's.
 */
export function materializeRunAgent<A extends RunEngineAgent>(agent: A, resolved: ResolvedEngine, catalog: Pick<EngineCatalog, "gateways" | "harnesses">): A {
  const { engineProfile: _p, ...base } = agent as A & { engineProfile?: unknown };
  if (resolved.harness === "polpo") {
    const g = resolved.gateway ? catalog.gateways.find((x) => x.id === resolved.gateway) : undefined;
    const f = toPolpoAgentFields(resolved);
    const out = { ...base } as Record<string, unknown>;
    delete out.engine;
    delete out.model;
    delete out.reasoning;
    const model = polpoModelFor(f.model, g);
    if (model) out.model = model;
    if (f.reasoning) out.reasoning = f.reasoning;
    if (f.maxTurns !== undefined) out.maxTurns = f.maxTurns;
    return out as A;
  }
  const engine = toAgentEngine(resolved, { gateways: catalog.gateways, settings: catalog.harnesses });
  return { ...base, engine } as unknown as A;
}

/** The engine a run uses: the cascade resolved, its snapshot, and the agent config to run. Never throws. */
export function resolveRunEngine<A extends RunEngineAgent>(i: Omit<EngineLevelsInput, "agent"> & { agent: A; at?: string }): RunEngineResolution<A> {
  const { catalog } = i;
  const { levels, profileDriven } = engineLevelsFor(i);
  const resolved = resolveEngine(levels, {
    profiles: catalog.profiles, gateways: catalog.gateways, cliAccounts: catalog.harnesses?.cli?.accounts,
    ...(i.agent.computers ? { agentComputers: i.agent.computers } : {}),
  });
  if (resolved.harness === "polpo" && resolved.gateway) {
    const g = catalog.gateways.find((x) => x.id === resolved.gateway);
    if (g && g.source === "settings" && g.kind !== "provider-api") {
      resolved.warnings.push(`Polpo's engine routes by the model's provider: gateway "${g.id}" (${g.kind}) is used by the harnesses; define it as a custom provider for Polpo's engine`);
    }
  }
  const snapshot = toEngineSnapshot(resolved, { profiles: catalog.profiles, gateways: catalog.gateways, ...(i.at ? { at: i.at } : {}) });
  if (!profileDriven) return { resolved, snapshot, profileDriven, agent: i.agent };
  if (resolved.problem) return { resolved, snapshot, profileDriven, agent: i.agent, problem: resolved.problem };
  try {
    const agent = materializeRunAgent(i.agent, resolved, catalog);
    return { resolved, snapshot, profileDriven, agent, ...(resolved.computers ? { computers: resolved.computers } : {}) };
  } catch (err) {
    const message = err instanceof EngineMaterializeError || err instanceof HarnessConfigError ? err.message : String(err);
    return { resolved, snapshot, profileDriven, agent: i.agent, problem: message };
  }
}

// ── Budgets ────────────────────────────────────────────────────────────

export interface GatewayBudgetStatus {
  gateway: string;
  monthlyUsd: number;
  spentUsd: number;
  percent: number;
  /** Levels reached this month, lowest first. */
  reached: GatewayBudgetLevel[];
  /** New runs through it wait ("hold-new" reached); running runs never stop. */
  holdsNew: boolean;
}

/** A gateway's budget at this month's spend (undefined without a budget). */
export function gatewayBudgetStatus(g: ModelGateway, spentUsd: number): GatewayBudgetStatus | undefined {
  if (!g.budget) return undefined;
  return {
    gateway: g.id, monthlyUsd: g.budget.monthlyUsd, spentUsd, percent: Math.round((spentUsd / g.budget.monthlyUsd) * 1000) / 10,
    reached: gatewayBudgetLevelsReached(g, spentUsd), holdsNew: gatewayHoldsNewRuns(g, spentUsd),
  };
}

/** The first day of the month (UTC) of a date, ISO: budgets are monthly. */
export function budgetMonthStart(at: Date = new Date()): string {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)).toISOString();
}

/** A run's spend (USD) from its context: the harness estimate, else the model cost. */
export function runSpendUsd(r: { cost?: { harnessUsd?: number; modelUsd?: number } }): number {
  return r.cost?.harnessUsd ?? r.cost?.modelUsd ?? 0;
}

/** This month's spend per gateway from task runs (Task.runs[].gateway). */
export function gatewaySpendFromRuns(
  tasks: ReadonlyArray<{ runs?: ReadonlyArray<{ gateway?: { id: string }; startedAt: string; cost?: { harnessUsd?: number; modelUsd?: number } }> }>,
  since: string,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of tasks) for (const r of t.runs ?? []) {
    if (!r.gateway?.id || r.startedAt < since) continue;
    out[r.gateway.id] = (out[r.gateway.id] ?? 0) + runSpendUsd(r);
  }
  return out;
}

// ── Change log ─────────────────────────────────────────────────────────

/** The change log of gateways and profiles (newest last, at most this many entries). */
export const MAX_ENGINE_CHANGES = 500;

/** The log with entries added, oldest dropped past the cap. */
export function appendEngineChanges(log: readonly EngineConfigChange[] | undefined, ...entries: EngineConfigChange[]): EngineConfigChange[] {
  return [...(log ?? []), ...entries].slice(-MAX_ENGINE_CHANGES);
}

export type { ChangeStamp };

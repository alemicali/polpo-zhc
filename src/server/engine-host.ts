/**
 * The engine configuration service of a running orchestrator (one per orchestrator and polpo dir),
 * shared by the REST routes, the MCP tools and Polpo's chat tools.
 */
import { engineProfileProblem, parseEngineSelection, resolveRunEngine, type AgentConfig } from "@polpo-ai/core";
import type { Orchestrator } from "../core/orchestrator.js";
import { savePolpoSettingsKey } from "../core/config.js";
import { FileEngineChangeStore } from "../stores/engine-change-store.js";
import { EngineConfigService } from "./engine-config.js";
import { costServiceFor } from "./costs-host.js";

const services = new WeakMap<Orchestrator, { polpoDir: string; service: EngineConfigService }>();

export function engineConfigFor(o: Orchestrator): EngineConfigService {
  const polpoDir = o.getPolpoDir();
  const cached = services.get(o);
  if (cached && cached.polpoDir === polpoDir) return cached.service;
  const service = new EngineConfigService({
    settings: () => o.getConfig()?.settings,
    catalog: () => o.engineCatalog(),
    saveSettingsKey: async (key, value) => {
      savePolpoSettingsKey(polpoDir, key, value);
      await o.reloadConfig();
    },
    changes: new FileEngineChangeStore(() => polpoDir),
    agents: () => o.getAgents(),
    missions: () => o.getAllMissions(),
    tasks: () => o.getStore().getAllTasks(),
    vault: () => o.getVaultStore(),
    budget: (g) => costServiceFor(o).gatewayBudget(g),
    emit: (event, payload) => o.emit(event, payload as never),
    // a profile enabled again: the tasks paused because it was disabled run again
    resumePausedFor: (profileId) => o.resumeTasksPausedForEngineProfile(profileId),
  });
  services.set(o, { polpoDir, service });
  return service;
}

/** An agent's engine profile is disabled (the safety switch): it does not run, on any engine. */
export class EngineProfileDisabledError extends Error {
  constructor(readonly profile: string, agent: string) {
    super(`Engine profile "${profile}" of agent "${agent}" is disabled: it does not run until the profile is enabled again (Settings → Engines) or the agent gets another profile`);
    this.name = "EngineProfileDisabledError";
  }
}

/**
 * An agent config with its engine profile (agent.engineProfile, or a suite / playground / benchmark
 * variant's) materialized into today's engine fields, for paths that run the agent outside a task
 * (chats, suite cases). Unchanged without a profile or when it cannot run (the reason is logged).
 * A disabled profile throws EngineProfileDisabledError: the safety switch stops, never falls back.
 */
export async function materializeAgentEngine<A extends AgentConfig>(o: Orchestrator, agent: A): Promise<A> {
  if (!agent?.engineProfile) return agent;
  let r: ReturnType<typeof resolveRunEngine<A>>;
  try {
    const catalog = await o.engineCatalog(agent);
    r = resolveRunEngine({ catalog, agent });
  } catch {
    return agent;
  }
  const disabled = r.resolved.disabledProfiles?.[0];
  if (disabled) throw new EngineProfileDisabledError(disabled, agent.name);
  if (!r.profileDriven) return agent;
  if (r.problem) {
    o.emit("log", { level: "warn", message: `[${agent.name}] engine profile not applied: ${r.problem}` } as never);
    return agent;
  }
  return r.agent;
}

/** Why an agent's engine selection (engineProfile) cannot be used; null when it can. */
export async function engineSelectionProblemFor(o: Orchestrator, selection: unknown): Promise<string | null> {
  let sel;
  try { sel = parseEngineSelection(selection, "engineProfile"); } catch (err) { return (err as Error).message; }
  if (!sel) return null;
  const catalog = await o.engineCatalog();
  if (sel.profile) {
    const p = engineProfileProblem(catalog, sel.profile);
    if (p) return `"${sel.profile}": ${p}`;
  }
  if (sel.gateway && !catalog.gateways.some((g) => g.id === sel!.gateway)) return `unknown gateway "${sel.gateway}"`;
  return null;
}

/**
 * The engine configuration service of a running orchestrator (one per orchestrator and polpo dir),
 * shared by the REST routes, the MCP tools and Polpo's chat tools.
 */
import { engineProfileProblem, parseEngineSelection } from "@polpo-ai/core";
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
  });
  services.set(o, { polpoDir, service });
  return service;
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

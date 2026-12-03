/**
 * The engine catalog (engine-runtime.ts) of a running orchestrator: settings, root providers, the
 * agents (with the run's agent config in place of its stored one) and the providers this server
 * detects (the shell's detectedProviders port).
 */
import type { OrchestratorContext } from "./orchestrator-context.js";
import type { AgentConfig } from "./types.js";
import { buildEngineCatalog, type EngineCatalog } from "./engine-runtime.js";
import { resolveEngine } from "./engine-profiles.js";

export async function engineCatalogOf(ctx: Pick<OrchestratorContext, "agentStore" | "config" | "detectedProviders">, agent?: AgentConfig): Promise<EngineCatalog> {
  let agents: AgentConfig[] = [];
  try { agents = (await ctx.agentStore.getAgents?.()) ?? []; } catch { agents = []; }
  let detected: ReturnType<NonNullable<OrchestratorContext["detectedProviders"]>> = [];
  try { detected = ctx.detectedProviders?.() ?? []; } catch { /* none */ }
  return buildEngineCatalog({
    settings: ctx.config?.settings as never,
    providers: ctx.config?.providers as never,
    agents: agent ? [...agents.filter((a) => a.name !== agent.name), agent] : agents,
  }, { detected });
}

/**
 * Why a profile cannot be chosen (unknown, or its engine cannot run: gateway missing or incompatible);
 * null when it can. A disabled profile can be chosen (to prepare it): its runs are paused instead.
 */
export function engineProfileProblem(catalog: EngineCatalog, id: string, agent?: { computers?: string[] }): string | null {
  if (!catalog.profiles.some((p) => p.id === id)) {
    const known = catalog.profiles.map((p) => p.id);
    return `unknown engine profile (profiles: ${known.slice(0, 12).join(", ")}${known.length > 12 ? "…" : ""})`;
  }
  const r = resolveEngine([{ level: "run", selection: { profile: id } }], {
    profiles: catalog.profiles, gateways: catalog.gateways, cliAccounts: catalog.harnesses?.cli?.accounts, ignoreDisabled: true,
    ...(agent?.computers ? { agentComputers: agent.computers } : {}),
  });
  return r.problem ?? null;
}

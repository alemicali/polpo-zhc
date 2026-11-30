/**
 * Clone agents → engine profiles on their base agent (docs/engine-profiles.md, "Migrating clones").
 *
 * Before profiles, trying another engine meant cloning an agent (nina-ds, nina-ink: Nina on DeepSeek
 * and Inkling; kimi-k3, kimi-k3pro, kimi-sol; claudio-max). The migration turns each clone into a
 * profile of its base agent, so the same identity, skills, vault, data / volume grants, computers and
 * browser profile run with the clone's engine:
 *
 * 1. a profile named after the clone with the clone's engine (harness, gateway, model, params), as
 *    the cascade resolves it today (projectLegacyConfig); the derived gateways it names are adopted
 *    into settings.gateways, so the profile does not depend on the clone's own configuration;
 * 2. the clone's open tasks go to the base agent with engineOverride.profile = the profile (their
 *    effort / model overrides kept); open missions' task entries assigned to the clone likewise;
 * 3. the clone stays, disabled (it takes no new work; nothing is deleted).
 *
 * dryRun (the default) reports the plan only. Idempotent: a clone already migrated (disabled, profile
 * present, nothing left to remap) is reported as done.
 */
import {
  readEngineSelection, resolveEngine, type AgentConfig, type EngineCatalog, type EngineProfile, type Mission, type ModelGateway, type Task,
} from "@polpo-ai/core";
import type { EngineConfigService } from "./engine-config.js";

/** The clones the owner listed (clone → base agent); only the ones that exist are migrated. */
export const DEFAULT_CLONE_MAP: Readonly<Record<string, string>> = {
  "nina-ds": "nina", "nina-ink": "nina", "kimi-k3": "kimi", "kimi-k3pro": "kimi", "kimi-sol": "kimi", "claudio-max": "claudio",
};

export interface CloneMigrationDeps {
  catalog: () => Promise<EngineCatalog>;
  engines: EngineConfigService;
  agents: () => Promise<AgentConfig[]>;
  tasks: () => Promise<Task[]>;
  missions: () => Promise<Mission[]>;
  updateAgent: (name: string, updates: Partial<AgentConfig>) => Promise<unknown>;
  updateTask: (id: string, updates: Partial<Pick<Task, "assignTo" | "engineOverride">>) => Promise<unknown>;
  updateMission: (id: string, updates: { data: string }) => Promise<unknown>;
}

export interface CloneMigrationStep {
  clone: string;
  base: string;
  profile: string;
  status: "planned" | "migrated" | "done" | "skipped";
  reason?: string;
  /** The profile as created (or as it would be). */
  definition?: EngineProfile;
  /** Derived gateways adopted into settings.gateways. */
  gateways: string[];
  tasks: Array<{ id: string; title: string; status: string }>;
  missions: Array<{ id: string; name: string; tasks: string[] }>;
  disabled: boolean;
  warnings: string[];
}

export interface CloneMigrationResult {
  dryRun: boolean;
  steps: CloneMigrationStep[];
}

const OPEN = new Set(["draft", "pending", "assigned", "in_progress", "review", "paused", "awaiting_approval"]);
const OPEN_MISSION = new Set(["draft", "scheduled", "active", "paused", "recurring"]);

function missionTasksOf(m: Mission): { doc: Record<string, unknown>; tasks: Array<Record<string, unknown>> } | undefined {
  try {
    const doc = JSON.parse(m.data) as Record<string, unknown>;
    return { doc, tasks: Array.isArray(doc.tasks) ? doc.tasks as Array<Record<string, unknown>> : [] };
  } catch { return undefined; }
}

/** "nina-ds@1.2.0" → "nina-ds". */
const nameOf = (ref: unknown) => (typeof ref === "string" ? ref.split("@")[0]! : "");

export async function migrateCloneAgents(deps: CloneMigrationDeps, opts: { dryRun?: boolean; clones?: Record<string, string>; by?: string } = {}): Promise<CloneMigrationResult> {
  const dryRun = opts.dryRun !== false;
  const map = opts.clones && Object.keys(opts.clones).length ? opts.clones : DEFAULT_CLONE_MAP;
  const [agents, tasks, missions] = await Promise.all([deps.agents(), deps.tasks(), deps.missions()]);
  const steps: CloneMigrationStep[] = [];
  for (const [clone, base] of Object.entries(map)) {
    const step: CloneMigrationStep = { clone, base, profile: clone, status: "planned", gateways: [], tasks: [], missions: [], disabled: false, warnings: [] };
    steps.push(step);
    const cloneAgent = agents.find((a) => a.name === clone);
    const baseAgent = agents.find((a) => a.name === base);
    if (!cloneAgent) { step.status = "skipped"; step.reason = `no agent "${clone}"`; continue; }
    if (!baseAgent) { step.status = "skipped"; step.reason = `no base agent "${base}"`; continue; }
    if (clone === base) { step.status = "skipped"; step.reason = "a clone and its base are the same agent"; continue; }
    const catalog = await deps.catalog();
    let definition = catalog.profiles.find((p) => p.id === clone && catalog.origin.profiles[p.id] === "settings");
    if (!definition) {
      // the clone's engine as the cascade resolves it today (its own configuration, or its own profile)
      const own = readEngineSelection(cloneAgent.engineProfile) ?? catalog.projection.agents[clone];
      const r = resolveEngine([{ level: "instance", selection: catalog.projection.instance }, { level: "agent", selection: own }], {
        profiles: catalog.profiles, gateways: catalog.gateways, cliAccounts: catalog.harnesses?.cli?.accounts,
      });
      if (r.problem) { step.status = "skipped"; step.reason = `the clone's engine does not resolve: ${r.problem}`; continue; }
      definition = {
        id: clone, label: `${base} · ${clone}`, description: `Migrated from the clone agent "${clone}" (engine only: ${base}'s identity, skills and grants)`,
        harness: r.harness, ...(r.gateway ? { gateway: r.gateway } : {}), ...(r.model ? { model: r.model } : {}),
        ...(Object.keys(r.params).length ? { params: structuredClone(r.params) } : {}),
      };
      // the derived gateways it names (not env / OAuth / custom providers): adopted into the settings
      const g = r.gateway ? catalog.gateways.find((x) => x.id === r.gateway) : undefined;
      if (g && catalog.origin.gateways[g.id] === "derived" && g.source === "settings") step.gateways.push(g.id);
    } else {
      step.warnings.push(`profile "${clone}" already exists: kept as it is`);
    }
    step.definition = definition;
    step.tasks = tasks.filter((t) => nameOf(t.assignTo) === clone && OPEN.has(t.status)).map((t) => ({ id: t.id, title: t.title, status: t.status }));
    for (const m of missions) {
      if (m.status && !OPEN_MISSION.has(m.status)) continue;
      const parsed = missionTasksOf(m);
      const titles = parsed?.tasks.filter((t) => nameOf(t.assignTo) === clone).map((t) => String(t.title ?? "?")) ?? [];
      if (titles.length) step.missions.push({ id: m.id, name: m.name, tasks: titles });
    }
    step.disabled = !!cloneAgent.disabled;
    if (step.tasks.some((t) => t.status === "in_progress" || t.status === "assigned" || t.status === "review")) {
      step.warnings.push("tasks running now keep their current run on the clone; their next run uses the base agent with the profile");
    }
    const nothingLeft = step.disabled && !step.tasks.length && !step.missions.length && catalog.origin.profiles[clone] === "settings";
    if (nothingLeft) { step.status = "done"; continue; }
    if (dryRun) continue;

    // ── apply
    for (const gid of step.gateways) {
      const g = catalog.gateways.find((x) => x.id === gid) as ModelGateway;
      const { version: _v, updatedAt: _u, updatedBy: _b, ...content } = g;
      await deps.engines.saveGateway({ ...content, source: "settings" }, { create: true, ...(opts.by ? { by: opts.by } : {}) }).catch((err: Error) => {
        if (!/already exists/.test(err.message)) throw err;
      });
    }
    if (catalog.origin.profiles[clone] !== "settings") {
      await deps.engines.saveProfile(definition, { create: true, ...(opts.by ? { by: opts.by } : {}) });
    }
    for (const t of step.tasks) {
      const task = tasks.find((x) => x.id === t.id)!;
      await deps.updateTask(t.id, { assignTo: base, engineOverride: { ...(task.engineOverride ?? {}), profile: clone } });
    }
    for (const ms of step.missions) {
      const m = missions.find((x) => x.id === ms.id)!;
      const parsed = missionTasksOf(m)!;
      for (const t of parsed.tasks) {
        if (nameOf(t.assignTo) !== clone) continue;
        t.assignTo = base;
        t.engineOverride = { ...((t.engineOverride as Record<string, unknown> | undefined) ?? {}), profile: clone };
      }
      await deps.updateMission(m.id, { data: JSON.stringify(parsed.doc, null, 2) });
    }
    if (!cloneAgent.disabled) await deps.updateAgent(clone, { disabled: true });
    step.disabled = true;
    step.status = "migrated";
  }
  return { dryRun, steps };
}

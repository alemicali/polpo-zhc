/**
 * Checks of a task's engine override against its agent's engine (see task-engine-override.ts):
 * the same rules as an agent engine update — `parseAgentEngine` for harness and CLI engines (the
 * effort enum, a model id), a "provider:model" spec Polpo can route (with its provider's
 * credentials) for Polpo's own engine.
 */
import { parseAgentEngine } from "./harnesses.js";
import { parseModelSpec } from "./model-spec.js";
import {
  normalizeTaskEngineOverride, taskEngineKind, taskEngineOverrideShapeProblems, TaskEngineOverrideError,
  type TaskEngineOverride,
} from "./task-engine-override.js";

export interface TaskEngineOverrideCheckOptions {
  /** Model specs whose provider has no credentials (Polpo's engine): the override is refused. */
  missingProviderKeys?: (modelSpecs: string[]) => Array<{ provider: string; modelSpec: string }>;
  /** The agent's name for messages when the agent is not found. */
  agentName?: string;
  /**
   * Why an engine profile cannot be used (unknown, or it cannot run): null when it can. Without it,
   * a profile is accepted as given (the run reports an unknown profile).
   */
  profileProblem?: (profile: string) => string | null;
}

/**
 * Why this override cannot apply to this agent (null: it can, or it sets nothing). The same rules
 * as the agent's own engine settings: the effort enum, a model id the engine accepts.
 */
export function taskEngineOverrideProblem(
  agent: { name?: string; engine?: unknown; engineProfile?: unknown } | undefined,
  value: unknown,
  opts: TaskEngineOverrideCheckOptions = {},
): string | null {
  const shape = taskEngineOverrideShapeProblems(value);
  if (shape.length) return shape.join("; ");
  const all = normalizeTaskEngineOverride(value);
  if (!all) return null;
  const name = agent?.name ?? opts.agentName;
  const who = name ? `Agent "${name}"` : "The agent";
  if (!agent) return `${who} does not exist: an engine override needs the task's agent`;
  for (const [p, where] of [[all.profile, "engineOverride.profile"], [all.run?.profile, "engineOverride.run.profile"]] as const) {
    const problem = p ? opts.profileProblem?.(p) : null;
    if (problem) return `${where} "${p}": ${problem}`;
  }
  // with a profile, effort and model apply to the profile's engine (checked when the run resolves it)
  const levels = [{ ...all, run: undefined }, ...(all.run ? [all.run] : [])];
  for (const o of levels) {
    // an agent on a profile: effort and model apply to its profile's engine
    if (all.profile || o.profile || agent.engineProfile) continue;
    const problem = agentLevelProblem(agent, o, who, opts);
    if (problem) return problem;
  }
  return null;
}

function agentLevelProblem(
  agent: { name?: string; engine?: unknown },
  o: { effort?: string; model?: string },
  who: string,
  opts: TaskEngineOverrideCheckOptions,
): string | null {
  if (!o.effort && !o.model) return null;
  const kind = taskEngineKind(agent);
  if (kind === "polpo") {
    if (o.model) {
      try { parseModelSpec(o.model); } catch (err) { return `engineOverride.model: ${(err as Error).message}`; }
      const missing = opts.missingProviderKeys?.([o.model]) ?? [];
      if (missing.length) return `engineOverride.model "${o.model}": no credentials for provider ${missing.map((m) => m.provider).join(", ")} (Settings → Providers)`;
    }
    return null;
  }
  // harness / CLI: the agent's engine with the override, through the agent engine parser
  try {
    const base = typeof agent.engine === "string" ? { harness: agent.engine } : (agent.engine as Record<string, unknown>);
    parseAgentEngine({ ...base, ...(o.effort ? { effort: o.effort } : {}), ...(o.model ? { model: o.model } : {}) }, "engineOverride");
  } catch (err) {
    return `${who}: ${(err as Error).message}`;
  }
  return null;
}

/** The validated override (undefined when it sets nothing), or TaskEngineOverrideError. */
export function requireTaskEngineOverride(
  agent: { name?: string; engine?: unknown; engineProfile?: unknown } | undefined,
  value: unknown,
  agentName?: string,
  opts: TaskEngineOverrideCheckOptions = {},
): TaskEngineOverride | undefined {
  const problem = taskEngineOverrideProblem(agent, value, { ...opts, ...(agentName ? { agentName } : {}) });
  if (problem) throw new TaskEngineOverrideError(problem);
  return normalizeTaskEngineOverride(value);
}

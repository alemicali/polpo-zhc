/**
 * Per-task engine override: an optional reasoning effort and/or model for one task's runs, on top
 * of the engine settings of the agent config the run resolves (production, or the published
 * version the task is pinned to with `agentVersion`). Absent: the run uses its agent's settings,
 * exactly as before (inherit by default). Only the fields given are overridden.
 *
 * Applied for every engine (`applyTaskEngineOverride`):
 * - Polpo's own engine: `model` replaces agent.model, `effort` replaces agent.reasoning (the
 *   thinking level).
 * - Harness engines (Claude Code, Codex, OpenCode): engine.model / engine.effort, passed to the
 *   runtime exactly as the agent-level engine settings are.
 * - CLI engine (Claude Code / Codex signed in with a person's plan): engine.model / engine.effort.
 *
 * Validated (`taskEngineOverrideProblem`, task-engine-override-check.ts) against the agent's engine with the same rules as an
 * agent engine update (`parseAgentEngine` for harness and CLI engines; a "provider:model" spec
 * Polpo can route, with its provider's key, for Polpo's engine).
 */
// Type-only from harnesses.ts: schemas.ts (loaded early by the index) imports this module, and a
// value import of harnesses.js (which loads computers.js) would change the evaluation order.
// The checks against the agent's engine live in task-engine-override-check.ts.
import type { HarnessEffort } from "./harnesses.js";
import { isCliEngineInput } from "./cli-engine.js";

/** The efforts a task may ask for: the agent engine enum (low … max). */
export type TaskEngineEffort = HarnessEffort;
/** harnesses.ts HARNESS_EFFORTS, repeated (see the import note above). */
export const TASK_ENGINE_EFFORTS: readonly TaskEngineEffort[] = ["low", "medium", "high", "xhigh", "max"];

export interface TaskEngineOverride {
  /**
   * Engine profile for this task's runs (settings.engineProfiles / derived profiles, engine-profiles.ts):
   * the run uses the profile's engine, gateway, model and params; effort / model below apply on top.
   * Naming a profile resets what the agent and mission chose (the cascade). Absent: the agent's engine.
   */
  profile?: string;
  /** Reasoning effort for this task's runs (Polpo's engine: its thinking level). Absent: the agent's. */
  effort?: TaskEngineEffort;
  /** Model for this task's runs (the engine's model id: "provider:model" on Polpo's engine). Absent: the agent's. */
  model?: string;
  /** The next run only (the run level of the cascade): { profile?, effort?, model? }; cleared when that run starts. */
  run?: Omit<TaskEngineOverride, "run">;
}

/** Engine profile ids (engine-profiles.ts ENGINE_PROFILE_ID_PATTERN, repeated: no value import). */
const PROFILE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Which kind of engine an agent runs on. */
export type TaskEngineKind = "polpo" | "harness" | "cli";

export class TaskEngineOverrideError extends Error {
  readonly code = "INVALID_ENGINE_OVERRIDE";
  constructor(message: string) { super(message); this.name = "TaskEngineOverrideError"; }
}

const MODEL = /^[A-Za-z0-9._:/@\[\]-]{1,200}$/;
/** Values that mean "inherit" (a playbook parameter may be left empty or say "inherit"). */
const INHERIT = (v: unknown) => v === undefined || v === null || (typeof v === "string" && (v.trim() === "" || v.trim().toLowerCase() === "inherit"));

/** Problems with the shape of an engineOverride value, without its agent (empty when valid). */
export function taskEngineOverrideShapeProblems(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  return shapeProblems(value, "engineOverride", true);
}

function shapeProblems(value: unknown, where: string, top: boolean): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value !== "object" || Array.isArray(value)) return [`${where} must be an object: { profile?, effort?, model?${top ? ", run?" : ""} }`];
  const v = value as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of Object.keys(v)) {
    if (key !== "effort" && key !== "model" && key !== "profile" && !(top && key === "run")) problems.push(`${where}: unknown field "${key}" (use profile, effort, model${top ? ", run" : ""})`);
  }
  if (!INHERIT(v.profile) && (typeof v.profile !== "string" || !PROFILE_ID.test(v.profile.trim()))) problems.push(`${where}.profile must be an engine profile id`);
  if (top && v.run !== undefined && v.run !== null) problems.push(...shapeProblems(v.run, `${where}.run`, false));
  if (!INHERIT(v.effort) && (typeof v.effort !== "string" || !(TASK_ENGINE_EFFORTS as readonly string[]).includes(v.effort.trim()))) {
    problems.push(`${where}.effort must be one of ${TASK_ENGINE_EFFORTS.join(", ")}`);
  }
  if (!INHERIT(v.model) && (typeof v.model !== "string" || !MODEL.test(v.model.trim()))) {
    problems.push(`${where}.model must be a model id`);
  }
  return problems;
}

/**
 * The override with only what it sets (undefined when it sets nothing): empty values and
 * "inherit" are dropped. Lenient: invalid fields are dropped too (validate first).
 */
export function normalizeTaskEngineOverride(value: unknown, top = true): TaskEngineOverride | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const out: TaskEngineOverride = {};
  if (!INHERIT(v.profile) && typeof v.profile === "string" && PROFILE_ID.test(v.profile.trim())) out.profile = v.profile.trim();
  if (!INHERIT(v.effort) && typeof v.effort === "string" && (TASK_ENGINE_EFFORTS as readonly string[]).includes(v.effort.trim())) {
    out.effort = v.effort.trim() as TaskEngineEffort;
  }
  if (!INHERIT(v.model) && typeof v.model === "string" && MODEL.test(v.model.trim())) out.model = v.model.trim();
  if (top) {
    const run = normalizeTaskEngineOverride(v.run, false);
    if (run) out.run = run;
  }
  return out.profile || out.effort || out.model || out.run ? out : undefined;
}

/** The engine an agent runs on. */
export function taskEngineKind(agent: { engine?: unknown } | undefined): TaskEngineKind {
  const e = agent?.engine;
  // an external agent's worker picks its own engine: the override is only recorded (model as given)
  if (e === undefined || e === null || e === "" || e === "polpo" || e === "external") return "polpo";
  return isCliEngineInput(e) ? "cli" : "harness";
}

/**
 * The agent config a run uses with the task's override applied (the same object when there is
 * none). Only the overridden fields change; everything else (permission mode, budget, its own
 * credential, tools…) stays the agent's.
 */
export function applyTaskEngineOverride<T extends { engine?: unknown; model?: string; reasoning?: unknown }>(
  agent: T,
  override: TaskEngineOverride | undefined,
): T {
  const o = normalizeTaskEngineOverride(override);
  // a profile (task or next run) is resolved by the runtime through the cascade (engine-runtime.ts)
  if (!o || (!o.effort && !o.model)) return agent;
  const kind = taskEngineKind(agent);
  if (kind === "polpo") {
    return {
      ...agent,
      ...(o.model ? { model: o.model } : {}),
      ...(o.effort ? { reasoning: o.effort } : {}),
    };
  }
  const engine: Record<string, unknown> = typeof agent.engine === "string" ? { harness: agent.engine } : { ...(agent.engine as Record<string, unknown>) };
  if (o.model) engine.model = o.model;
  if (o.effort) engine.effort = o.effort;
  return { ...agent, engine };
}

/** The effective reasoning effort and model of an agent config (for display: "as the agent"). */
export function agentEngineEffortModel(agent: { engine?: unknown; model?: string; reasoning?: unknown } | undefined): { effort?: string; model?: string } {
  if (!agent) return {};
  if (taskEngineKind(agent) === "polpo") {
    return {
      ...(typeof agent.reasoning === "string" && agent.reasoning ? { effort: agent.reasoning } : {}),
      ...(agent.model ? { model: agent.model } : {}),
    };
  }
  const e = (typeof agent.engine === "object" && agent.engine ? agent.engine : {}) as { effort?: unknown; model?: unknown };
  return {
    ...(typeof e.effort === "string" && e.effort ? { effort: e.effort } : {}),
    ...(typeof e.model === "string" && e.model ? { model: e.model } : {}),
  };
}

/** One line for text outputs: "effort high, model anthropic:claude-opus-4-6" (empty without an override). */
export function describeTaskEngineOverride(value: unknown): string {
  const o = normalizeTaskEngineOverride(value);
  if (!o) return "";
  const parts = (x: Omit<TaskEngineOverride, "run">) => [x.profile ? `profile ${x.profile}` : "", x.effort ? `effort ${x.effort}` : "", x.model ? `model ${x.model}` : ""].filter(Boolean);
  const run = o.run ? parts(o.run) : [];
  return [...parts(o), ...(run.length ? [`next run: ${run.join(" ")}`] : [])].join(", ");
}

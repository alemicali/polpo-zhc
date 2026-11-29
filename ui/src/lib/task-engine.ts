/**
 * Task engine override helpers (Task.engineOverride: reasoning effort and/or model for one task's
 * runs, over its agent's), shared by the task page / mission task card control and their tests.
 * Kept out of the component file so React fast refresh only sees components there.
 */
export type TaskEngineEffort = "low" | "medium" | "high" | "xhigh" | "max";
export const TASK_ENGINE_EFFORTS: readonly TaskEngineEffort[] = ["low", "medium", "high", "xhigh", "max"];

export interface TaskEngineOverrideValue {
  effort?: TaskEngineEffort;
  model?: string;
}

export interface TaskEngineAgent {
  name?: string;
  model?: string;
  reasoning?: string;
  engine?: unknown;
}

/** The value of "As the agent" in the selects (never an effort or a model id). */
export const AS_AGENT = "__as_agent__";

const EFFORT_LABELS: Record<string, string> = {
  off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "X-High", max: "Max",
};

export function effortLabel(effort: string | undefined): string {
  if (!effort) return "Default";
  return EFFORT_LABELS[effort] ?? effort;
}

/** Which engine the agent runs on: Polpo's own, an agent harness, or the CLI engine. */
export function taskEngineKind(agent: TaskEngineAgent | undefined): "polpo" | "harness" | "cli" {
  const e = agent?.engine;
  if (e === undefined || e === null || e === "" || e === "polpo") return "polpo";
  return typeof e === "object" && (e as { type?: unknown }).type === "cli" ? "cli" : "harness";
}

/** The agent's own effort and model (what a task without an override runs with). */
export function agentEffortModel(agent: TaskEngineAgent | undefined): { effort?: string; model?: string } {
  if (!agent) return {};
  if (taskEngineKind(agent) === "polpo") {
    return { ...(agent.reasoning ? { effort: agent.reasoning } : {}), ...(agent.model ? { model: agent.model } : {}) };
  }
  const e = (typeof agent.engine === "object" && agent.engine ? agent.engine : {}) as { effort?: unknown; model?: unknown };
  return {
    ...(typeof e.effort === "string" && e.effort ? { effort: e.effort } : {}),
    ...(typeof e.model === "string" && e.model ? { model: e.model } : {}),
  };
}

/** The provider of a Polpo-engine model spec ("anthropic:claude-…" or "openrouter/…"); undefined when bare. */
export function modelProvider(spec: string | undefined): string | undefined {
  if (!spec) return undefined;
  const colon = spec.indexOf(":");
  if (colon > 0 && !spec.slice(0, colon).includes("/")) return spec.slice(0, colon);
  const slash = spec.indexOf("/");
  if (slash > 0) return spec.slice(0, slash);
  return undefined;
}

/** Only what the override sets (undefined when nothing: the agent's settings). */
export function normalizeEngineOverride(o: TaskEngineOverrideValue | null | undefined): TaskEngineOverrideValue | undefined {
  if (!o) return undefined;
  const out: TaskEngineOverrideValue = {};
  if (o.effort && (TASK_ENGINE_EFFORTS as readonly string[]).includes(o.effort)) out.effort = o.effort;
  if (o.model?.trim()) out.model = o.model.trim();
  return out.effort || out.model ? out : undefined;
}

/** The override with one field changed (AS_AGENT / empty drops it); null when nothing is left. */
export function withEngineField(
  current: TaskEngineOverrideValue | null | undefined,
  field: "effort" | "model",
  value: string | undefined,
): TaskEngineOverrideValue | null {
  const next: TaskEngineOverrideValue = { ...(current ?? {}) };
  if (!value || value === AS_AGENT) delete next[field];
  else if (field === "effort") next.effort = value as TaskEngineEffort;
  else next.model = value;
  return normalizeEngineOverride(next) ?? null;
}

/** A playbook entry whose effort or model is a {{param}} placeholder (filled when it runs). */
export function isTemplatedEngineOverride(o: { effort?: unknown; model?: unknown } | null | undefined): boolean {
  return [o?.effort, o?.model].some((v) => typeof v === "string" && v.includes("{{"));
}

/** The playbook's mission body with one task entry's engineOverride set (null: removed, inherit). */
export function withPlaybookTaskEngineOverride(
  mission: Record<string, unknown>,
  taskTitle: string,
  engineOverride: TaskEngineOverrideValue | null,
): Record<string, unknown> {
  const tasks = Array.isArray(mission.tasks) ? (mission.tasks as Array<Record<string, unknown>>) : [];
  return {
    ...mission,
    tasks: tasks.map((t) => {
      if (t?.title !== taskTitle) return t;
      const { engineOverride: _previous, ...rest } = t;
      const o = normalizeEngineOverride(engineOverride);
      return o ? { ...rest, engineOverride: o } : rest;
    }),
  };
}

/**
 * What a task's runs use, field by field: the override's value ("override") or the agent's ("as
 * the agent"), e.g. "Reasoning: Medium (override)" / "Reasoning: as the agent (High)".
 */
export function describeTaskEngine(
  override: TaskEngineOverrideValue | null | undefined,
  agent: TaskEngineAgent | undefined,
): { effort: string; model: string; overridden: boolean } {
  const o = normalizeEngineOverride(override);
  const own = agentEffortModel(agent);
  const effort = o?.effort
    ? `Reasoning: ${effortLabel(o.effort)} (override)`
    : `Reasoning: as the agent${own.effort ? ` (${effortLabel(own.effort)})` : ""}`;
  const model = o?.model
    ? `Model: ${o.model} (override)`
    : `Model: as the agent${own.model ? ` (${own.model})` : ""}`;
  return { effort, model, overridden: !!o };
}

/**
 * Task engine override helpers (Task.engineOverride: an engine profile, a reasoning effort and/or a
 * model for one task's runs, over its agent's and mission's; `run`: the next run only), shared by
 * the task page / mission task card control and their tests.
 * Kept out of the component file so React fast refresh only sees components there.
 */
export type TaskEngineEffort = "low" | "medium" | "high" | "xhigh" | "max";
export const TASK_ENGINE_EFFORTS: readonly TaskEngineEffort[] = ["low", "medium", "high", "xhigh", "max"];

export interface TaskEngineOverrideValue {
  /** An engine profile (Settings → Engines): resets the agent's and the mission's choice. */
  profile?: string;
  effort?: TaskEngineEffort;
  model?: string;
  /** The next run only (cleared when it starts). */
  run?: { profile?: string; effort?: TaskEngineEffort; model?: string };
}

export interface TaskEngineAgent {
  name?: string;
  model?: string;
  reasoning?: string;
  engine?: unknown;
}

/** A profile the task engine control offers (from the engines view). */
export interface TaskEngineProfileOption {
  id: string;
  label?: string;
  harness: string;
  gateway?: string;
  model?: string;
  /** false: its safety switch is off (Settings → Engines): it can be picked, but its runs are paused. */
  enabled?: boolean;
}

/** The disabled profiles among the ids picked (their runs are paused until they are enabled). */
export function disabledPicks(profiles: ReadonlyArray<TaskEngineProfileOption> | undefined, ...ids: Array<string | null | undefined>): string[] {
  const off = new Set((profiles ?? []).filter((p) => p.enabled === false).map((p) => p.id));
  return [...new Set(ids.filter((id): id is string => !!id && off.has(id)))];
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

const isEffort = (e: unknown): e is TaskEngineEffort => typeof e === "string" && (TASK_ENGINE_EFFORTS as readonly string[]).includes(e);

/** Only what the override sets (undefined when nothing: the agent's settings). */
export function normalizeEngineOverride(o: TaskEngineOverrideValue | null | undefined): TaskEngineOverrideValue | undefined {
  if (!o) return undefined;
  const out: TaskEngineOverrideValue = {};
  if (o.profile?.trim()) out.profile = o.profile.trim();
  if (isEffort(o.effort)) out.effort = o.effort;
  if (o.model?.trim()) out.model = o.model.trim();
  const run: NonNullable<TaskEngineOverrideValue["run"]> = {};
  if (o.run?.profile?.trim()) run.profile = o.run.profile.trim();
  if (isEffort(o.run?.effort)) run.effort = o.run.effort;
  if (o.run?.model?.trim()) run.model = o.run.model.trim();
  if (run.profile || run.effort || run.model) out.run = run;
  return out.profile || out.effort || out.model || out.run ? out : undefined;
}

/** The override with one field changed (AS_AGENT / empty drops it); null when nothing is left. */
export function withEngineField(
  current: TaskEngineOverrideValue | null | undefined,
  field: "effort" | "model" | "profile",
  value: string | undefined,
): TaskEngineOverrideValue | null {
  const next: TaskEngineOverrideValue = { ...(current ?? {}) };
  if (!value || value === AS_AGENT) delete next[field];
  else if (field === "effort") next.effort = value as TaskEngineEffort;
  else next[field] = value;
  return normalizeEngineOverride(next) ?? null;
}

/** The override with the next run's profile set (AS_AGENT / empty: the next run like the others). */
export function withRunProfile(current: TaskEngineOverrideValue | null | undefined, profile: string | undefined): TaskEngineOverrideValue | null {
  const run = { ...(current?.run ?? {}) };
  if (!profile || profile === AS_AGENT) delete run.profile;
  else run.profile = profile;
  return normalizeEngineOverride({ ...(current ?? {}), run }) ?? null;
}

/** A playbook entry whose effort or model is a {{param}} placeholder (filled when it runs). */
export function isTemplatedEngineOverride(o: { effort?: unknown; model?: unknown; profile?: unknown } | null | undefined): boolean {
  return [o?.effort, o?.model, o?.profile].some((v) => typeof v === "string" && v.includes("{{"));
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
  // a profile replaces the agent's engine: what the task does not override comes from the profile
  const own = o?.profile ? {} : agentEffortModel(agent);
  const base = o?.profile ? `as the profile (${o.profile})` : "as the agent";
  const effort = o?.effort
    ? `Reasoning: ${effortLabel(o.effort)} (override)`
    : `Reasoning: ${base}${own.effort ? ` (${effortLabel(own.effort)})` : ""}`;
  const model = o?.model
    ? `Model: ${o.model} (override)`
    : `Model: ${base}${own.model ? ` (${own.model})` : ""}`;
  return { effort, model, overridden: !!o };
}

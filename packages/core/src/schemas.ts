/**
 * Zod schemas for runtime validation of Polpo types.
 * Central source of truth — used by config parser, orchestrator, and API routes.
 */

import { taskToolScopeProblems } from "./task-tool-scope.js";
import { taskEngineOverrideShapeProblems } from "./task-engine-override.js";
import { z } from "zod";
import type { TaskExpectation, MissionCheckpoint, MissionQualityGate } from "./types.js";
import { isValidISO8601Duration } from "./iso-duration.js";
import { missionDecisionProblems } from "./decisions.js";
import { missionImageProblems, type MissionImage } from "./media.js";

// ── Loop Contract Schemas ────────────────────────────────────────────

export const conditionSchema = z.object({
  expression: z.string().min(1, "condition expression must be non-empty"),
});

export const loopOutputSchema = z.object({
  schema: z.unknown().optional(),
});

export const loopConfigSchema = z.object({
  name: z.string().min(1).optional(),
  systemPrompt: z.string().optional(),
  tools: z.array(z.string().min(1)).optional(),
  model: z.string().min(1).optional(),
  reasoning: z.string().min(1).optional(),
  maxTurns: z.number().int().positive().optional(),
  stopWhen: conditionSchema.optional(),
  output: loopOutputSchema.optional(),
});

type PipelineStepSchema = z.ZodType<{
  loop?: string;
  parallel?: unknown[];
  join?: "all" | "any" | number;
  switch?: { cases: unknown[]; default?: { steps: unknown[] } };
  human?: string;
  output?: { schema?: unknown };
  notify?: string[];
  when?: string;
}>;

export const pipelineStepSchema: PipelineStepSchema = z.lazy(() =>
  z.union([
    z.object({
      loop: z.string().min(1),
      when: z.string().min(1).optional(),
    }),
    z.object({
      parallel: z.array(pipelineStepSchema).min(1, "parallel step requires at least one child step"),
      join: z.union([z.literal("all"), z.literal("any"), z.number().int().positive()]).optional(),
      when: z.string().min(1).optional(),
    }),
    z.object({
      switch: z.object({
        cases: z.array(z.object({
          when: z.string().min(1),
          steps: z.array(pipelineStepSchema).min(1),
        })).min(1, "switch requires at least one case"),
        default: z.object({
          steps: z.array(pipelineStepSchema).min(1),
        }).optional(),
      }),
      when: z.string().min(1).optional(),
    }),
    z.object({
      human: z.string().min(1),
      output: loopOutputSchema.optional(),
      notify: z.array(z.string().min(1)).optional(),
      when: z.string().min(1).optional(),
    }),
  ]),
);

export const pipelineSchema = z.object({
  mode: z.enum(["sequential", "parallel"]).optional(),
  context: z.literal("shared").optional(),
  steps: z.array(pipelineStepSchema).min(1, "pipeline requires at least one step"),
});

export const agentLoopsSchema = z.record(z.string().min(1), loopConfigSchema);

// ── Expectation Schemas (discriminated union on `type`) ──────────────

const testExpectation = z.object({
  type: z.literal("test"),
  command: z.string().min(1, "test expectation requires a non-empty command"),
});

const scriptExpectation = z.object({
  type: z.literal("script"),
  command: z.string().min(1, "script expectation requires a non-empty command"),
});

const fileExistsExpectation = z.object({
  type: z.literal("file_exists"),
  paths: z.array(z.string().min(1)).min(1, "file_exists expectation requires at least one path"),
});

const evalDimension = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  weight: z.number().min(0).max(1),
  rubric: z.record(z.string(), z.string()).optional(),
});

const llmReviewExpectation = z.object({
  type: z.literal("llm_review"),
  criteria: z.string().min(1).optional(),
  dimensions: z.array(evalDimension).min(1).optional(),
  threshold: z.number().min(1).max(5).optional(),
}).refine(
  (e) => (e.criteria && e.criteria.trim().length > 0) || (e.dimensions && e.dimensions.length > 0),
  { message: "llm_review expectation requires criteria or dimensions" },
);

export const taskExpectationSchema = z.discriminatedUnion("type", [
  testExpectation,
  scriptExpectation,
  fileExistsExpectation,
  // llmReviewExpectation uses refine so can't be in discriminatedUnion — handled separately
]);

/**
 * Parse & validate a single expectation. Returns the validated value or null if invalid.
 */
export function parseExpectation(raw: unknown): TaskExpectation | null {
  // Try discriminated union first (test, script, file_exists)
  const result = taskExpectationSchema.safeParse(raw);
  if (result.success) return result.data as TaskExpectation;

  // Try llm_review separately (uses refine)
  const llmResult = llmReviewExpectation.safeParse(raw);
  if (llmResult.success) return llmResult.data as TaskExpectation;

  return null;
}

/**
 * Sanitize an array of expectations: keep only valid ones, silently drop malformed entries.
 * Returns the filtered array + list of warnings for dropped entries.
 */
export function sanitizeExpectations(raw: unknown[]): { valid: TaskExpectation[]; warnings: string[] } {
  const valid: TaskExpectation[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const parsed = parseExpectation(item);
    if (parsed) {
      valid.push(parsed);
    } else {
      const type = (item as Record<string, unknown>)?.type ?? "unknown";
      warnings.push(`expectation[${i}] (type: ${type}) dropped — missing required fields`);
    }
  }

  return { valid, warnings };
}

// ── Mission Checkpoint Schema ───────────────────────────────────────

export const missionCheckpointSchema = z.object({
  name: z.string().min(1, "checkpoint requires a name"),
  afterTasks: z.array(z.string().min(1)).min(1, "checkpoint requires at least one task in afterTasks"),
  blocksTasks: z.array(z.string().min(1)).min(1, "checkpoint requires at least one task in blocksTasks"),
  message: z.string().optional(),
  notifyChannels: z.array(z.string().min(1)).optional(),
});

// ── Mission Delay Schema ────────────────────────────────────────────

export const missionDelaySchema = z.object({
  name: z.string().min(1, "delay requires a name"),
  afterTasks: z.array(z.string().min(1)).min(1, "delay requires at least one task in afterTasks"),
  blocksTasks: z.array(z.string().min(1)).min(1, "delay requires at least one task in blocksTasks"),
  duration: z.string().min(1, "delay requires a duration (ISO 8601, e.g. PT2H, PT30M, P1D)")
    .refine(isValidISO8601Duration, { message: "delay duration must be ISO 8601, e.g. PT30S, PT30M, PT2H, P1D" }),
  message: z.string().optional(),
  notifyChannels: z.array(z.string().min(1)).optional(),
});

// ── Mission Decision Schema ─────────────────────────────────────────

/** A decision node (types.ts MissionDecision): its shape here; references and question are checked with the document. */
export const missionDecisionSchema = z.object({
  name: z.string().min(1, "decision requires a name"),
  afterTasks: z.array(z.string().min(1)).min(1, "decision requires at least one task in afterTasks"),
  state: z.string().optional(),
  question: z.object({
    type: z.enum(["predicate", "choice", "score", "rank"]),
    instructions: z.string().min(1, "decision question requires instructions"),
    choices: z.array(z.object({ value: z.string().min(1), description: z.string().optional() })).optional(),
    levels: z.array(z.union([z.string().min(1), z.object({ label: z.string().min(1), description: z.string().optional() })])).optional(),
    items: z.union([
      z.string().min(1),
      z.array(z.union([z.string().min(1), z.object({ id: z.string().optional(), label: z.string().min(1), description: z.string().optional() })])),
    ]).optional(),
  }),
  branches: z.record(z.string(), z.array(z.string().min(1))),
  threshold: z.number().min(0).max(1).optional(),
  onUncertain: z.union([z.literal("human"), z.object({ branch: z.string().min(1) })]).optional(),
  model: z.string().optional(),
  notifyChannels: z.array(z.string().min(1)).optional(),
});

// ── Mission Image Schema ────────────────────────────────────────────

/** An image node (media.ts MissionImage): its shape here; references are checked with the document. */
export const missionImageSchema = z.object({
  name: z.string().min(1, "image requires a name"),
  afterTasks: z.array(z.string().min(1)).min(1, "image requires at least one task in afterTasks"),
  prompt: z.string().min(1, "image requires a prompt"),
  forTasks: z.array(z.string().min(1)).min(1, "image requires at least one task in forTasks"),
  size: z.string().optional(),
  n: z.number().int().min(1).max(10).optional(),
  model: z.string().optional(),
  onError: z.enum(["continue", "fail"]).optional(),
});

// ── Mission Quality Gate Schema ─────────────────────────────────────

export const missionQualityGateSchema = z.object({
  name: z.string().min(1, "quality gate requires a name"),
  afterTasks: z.array(z.string().min(1)).min(1, "quality gate requires at least one task in afterTasks"),
  blocksTasks: z.array(z.string().min(1)).min(1, "quality gate requires at least one task in blocksTasks"),
  minScore: z.number().min(1).max(5).optional(),
  requireAllPassed: z.boolean().optional(),
  condition: z.string().optional(),
  notifyChannels: z.array(z.string().min(1)).optional(),
});

// ── Mission Task Schema ─────────────────────────────────────────────

const missionTaskSchema = z.object({
  title: z.string().min(1, "task requires a title"),
  description: z.string().min(1, "task requires a description"),
  assignTo: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  expectations: z.array(z.any()).optional(),
  expectedOutcomes: z.array(z.any()).optional(),
  metrics: z.array(z.any()).optional(),
  maxRetries: z.number().int().min(0).optional(),
  maxDuration: z.number().positive().optional(),
  retryPolicy: z.object({
    escalateAfter: z.number().int().min(0).optional(),
    fallbackAgent: z.string().optional(),
  }).optional(),
  notifications: z.any().optional(),
  sideEffects: z.boolean().optional(),
  /** Sandbox for this task's runs: may only tighten what the mission/agent allow. */
  sandbox: z.any().optional(),
  /** Where this task's output files are kept (bucket / local); absent: inherited (mission, agent, instance). */
  outputStorage: z.enum(["bucket", "local"]).optional(),
  /** Narrowing of the run's tools (connectors, their tools, built-in tools); absent: the agent's. */
  toolScope: z.any().optional().superRefine((value, ctx) => {
    for (const message of taskToolScopeProblems(value)) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  }),
  /**
   * Reasoning effort and/or model for this task's runs ({ effort?, model? }); absent: the agent's.
   * In a playbook, either may be a {{param}} (filled before this check; "" or "inherit" = the agent's).
   */
  engineOverride: z.any().optional().superRefine((value, ctx) => {
    for (const message of taskEngineOverrideShapeProblems(value)) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  }),
});

// ── Mission Document Schema ─────────────────────────────────────────

const ENGINE_PROFILE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENGINE_SELECTION_KEYS = ["profile", "harness", "gateway", "model", "params", "computers"];

/** The shape of an engine selection (engine-profiles.ts parseEngineSelection checks the fields). */
function engineSelectionShapeProblem(value: unknown, where: string): string | null {
  if (typeof value === "string") return ENGINE_PROFILE_ID.test(value.trim()) ? null : `${where} must be an engine profile id`;
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${where} must be a profile id or { ${ENGINE_SELECTION_KEYS.join(", ")} }`;
  for (const k of Object.keys(value)) if (!ENGINE_SELECTION_KEYS.includes(k)) return `${where}.${k} is not a selection field (${ENGINE_SELECTION_KEYS.join(", ")})`;
  const p = (value as { profile?: unknown }).profile;
  if (p !== undefined && (typeof p !== "string" || !ENGINE_PROFILE_ID.test(p.trim()))) return `${where}.profile must be an engine profile id`;
  return null;
}

export const missionDocumentSchema = z.object({
  tasks: z.array(missionTaskSchema).min(1, "mission requires at least one task"),
  team: z.array(z.any()).optional(),
  qualityGates: z.array(missionQualityGateSchema).optional(),
  checkpoints: z.array(missionCheckpointSchema).optional(),
  delays: z.array(missionDelaySchema).optional(),
  /** Decision nodes: a typed decision on the after tasks' results picks the branch that runs. */
  decisions: z.array(missionDecisionSchema).optional(),
  /** Image nodes: an image generated from the after tasks' results, given to the forTasks. */
  images: z.array(missionImageSchema).optional(),
  notifications: z.any().optional(),
  /** Sandbox for the mission's runs: may only tighten what the agents allow. */
  sandbox: z.any().optional(),
  /**
   * Engine profile for the mission's runs (the mission level of the engine cascade): a profile id or
   * { profile?, harness?, gateway?, model?, params?, computers? }. Naming a profile resets the agents'.
   */
  engineProfile: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  /** Per agent (by name): the mission-per-agent level of the engine cascade (wins over engineProfile). */
  agentEngineProfiles: z.record(z.string(), z.union([z.string(), z.record(z.string(), z.unknown())])).optional(),
}).superRefine((doc, ctx) => {
  for (const [path, value] of [["engineProfile", doc.engineProfile], ...Object.entries(doc.agentEngineProfiles ?? {}).map(([a, v]) => [`agentEngineProfiles.${a}`, v])] as Array<[string, unknown]>) {
    if (value === undefined) continue;
    // the shape only (no value import of engine-profiles.ts here: see task-engine-override.ts);
    // profiles and their fields are checked when the mission is saved and when a run resolves them
    const problem = engineSelectionShapeProblem(value, path);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, path: path.split(".") });
  }
  // Enforce unique task titles within a mission document
  const seen = new Set<string>();
  for (let i = 0; i < doc.tasks.length; i++) {
    const title = doc.tasks[i].title;
    if (seen.has(title)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate task title "${title}" — each task must have a unique title`,
        path: ["tasks", i, "title"],
      });
    }
    seen.add(title);
  }

  // Build task lookup: title → dependsOn set
  const taskDeps = new Map<string, Set<string>>();
  for (const t of doc.tasks) {
    taskDeps.set(t.title, new Set(t.dependsOn ?? []));
  }

  // dependsOn must name tasks of this mission, without cycles (a cycle would never start)
  for (let i = 0; i < doc.tasks.length; i++) {
    for (const dep of doc.tasks[i].dependsOn ?? []) {
      if (!taskDeps.has(dep)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `dependsOn references unknown task "${dep}"`,
          path: ["tasks", i, "dependsOn"],
        });
      }
    }
  }
  const cycle = findDependencyCycle(taskDeps);
  if (cycle) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `dependsOn forms a cycle: ${cycle.map(t => `"${t}"`).join(" → ")}`,
      path: ["tasks", doc.tasks.findIndex(t => t.title === cycle[0]), "dependsOn"],
    });
  }

  // Validate flow-control elements: blocksTasks must have dependsOn including afterTasks
  const validateFlowControl = (
    kind: "checkpoints" | "delays" | "qualityGates",
    items: Array<{ name: string; afterTasks: string[]; blocksTasks: string[] }>,
  ) => {
    for (let i = 0; i < items.length; i++) {
      const fc = items[i];
      // Check afterTasks reference valid task titles
      for (const t of fc.afterTasks) {
        if (!taskDeps.has(t)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${kind}[${i}] "${fc.name}": afterTasks references unknown task "${t}"`,
            path: [kind, i, "afterTasks"],
          });
        }
      }
      // Check blocksTasks reference valid titles AND have dependsOn on afterTasks
      for (const bt of fc.blocksTasks) {
        if (!taskDeps.has(bt)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${kind}[${i}] "${fc.name}": blocksTasks references unknown task "${bt}"`,
            path: [kind, i, "blocksTasks"],
          });
          continue;
        }
        const deps = taskDeps.get(bt)!;
        const missingDeps = fc.afterTasks.filter(at => !deps.has(at));
        if (missingDeps.length > 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${kind}[${i}] "${fc.name}": task "${bt}" is in blocksTasks but missing dependsOn: [${missingDeps.map(d => `"${d}"`).join(", ")}]. Without dependsOn, the task will start in parallel ignoring the ${kind.slice(0, -1)}`,
            path: ["tasks", doc.tasks.findIndex(t => t.title === bt), "dependsOn"],
          });
        }
      }
    }
  };

  if (doc.checkpoints) validateFlowControl("checkpoints", doc.checkpoints);
  if (doc.delays) validateFlowControl("delays", doc.delays);
  if (doc.qualityGates) validateFlowControl("qualityGates", doc.qualityGates);

  // Decision nodes: unique names, known tasks, branches matching the question, branch tasks after the decision
  if (doc.decisions) {
    const titles = new Set(taskDeps.keys());
    const names = new Set<string>();
    const owner = new Map<string, string>();
    doc.decisions.forEach((d, i) => {
      if (names.has(d.name)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate decision name "${d.name}"`, path: ["decisions", i, "name"] });
      names.add(d.name);
      for (const message of missionDecisionProblems(d, titles, taskDeps)) ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["decisions", i] });
      for (const list of Object.values(d.branches)) {
        for (const t of list) {
          const other = owner.get(t);
          if (other && other !== d.name) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `task "${t}" is in branches of two decisions ("${other}", "${d.name}")`, path: ["decisions", i, "branches"] });
          owner.set(t, d.name);
        }
      }
    });
  }

  // Image nodes: unique names (also against decisions), known tasks, no cycle
  if (doc.images) {
    const titles = new Set(taskDeps.keys());
    const names = new Set<string>((doc.decisions ?? []).map((d) => d.name));
    doc.images.forEach((n, i) => {
      if (names.has(n.name)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate node name "${n.name}"`, path: ["images", i, "name"] });
      names.add(n.name);
      for (const message of missionImageProblems(n as MissionImage, titles, taskDeps)) ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["images", i] });
    });
  }
});

export type MissionDocumentParsed = z.infer<typeof missionDocumentSchema>;

/** A dependency cycle as titles, first repeated at the end (`a → b → a`), or undefined. Unknown titles are skipped. */
function findDependencyCycle(deps: Map<string, Set<string>>): string[] | undefined {
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (title: string): string[] | undefined => {
    if (state.get(title) === "done") return undefined;
    if (state.get(title) === "visiting") return [...stack.slice(stack.indexOf(title)), title];
    state.set(title, "visiting");
    stack.push(title);
    for (const dep of deps.get(title) ?? []) {
      if (!deps.has(dep)) continue;
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(title, "done");
    return undefined;
  };
  for (const title of deps.keys()) {
    const cycle = visit(title);
    if (cycle) return cycle;
  }
  return undefined;
}

/**
 * The tasks in an order where every task comes after the ones it depends on, keeping the
 * document's order otherwise. A document may list a task before its dependency.
 */
export function dependencyOrder<T extends { title: string; dependsOn?: string[] }>(tasks: T[]): T[] {
  const placed = new Set<string>();
  const known = new Set(tasks.map(t => t.title));
  const ordered: T[] = [];
  let pending = [...tasks];
  while (pending.length > 0) {
    const ready = pending.filter(t => (t.dependsOn ?? []).every(d => placed.has(d) || !known.has(d)));
    // a cycle (rejected by the schema): keep the rest as listed rather than loop
    const next = ready.length > 0 ? ready[0]! : pending[0]!;
    ordered.push(next);
    placed.add(next.title);
    pending = pending.filter(t => t !== next);
  }
  return ordered;
}

/**
 * An issue path a person can place: `tasks.1.description` becomes `task "Write report"
 * (tasks.1).description`, so the error names the task (or checkpoint, delay…) to fix.
 */
function describeIssuePath(raw: unknown, path: PropertyKey[]): string {
  const dotted = path.map(String).join(".");
  const [list, index, ...rest] = path;
  if (typeof list !== "string" || typeof index !== "number") return dotted;
  const item = (raw as Record<string, unknown> | null)?.[list];
  const entry = Array.isArray(item) ? item[index] as Record<string, unknown> | undefined : undefined;
  const label = typeof entry?.title === "string" && entry.title ? entry.title
    : typeof entry?.name === "string" && entry.name ? entry.name : undefined;
  if (!label) return dotted;
  const kind = list === "tasks" ? "task" : list.replace(/s$/, "");
  return `${kind} "${label}" (${list}.${index})${rest.length ? `.${rest.map(String).join(".")}` : ""}`;
}

/**
 * Parse and validate a mission JSON document strictly.
 * Returns the validated document or throws with a clear error message.
 */
export function parseMissionDocument(raw: unknown): MissionDocumentParsed {
  const result = missionDocumentSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${describeIssuePath(raw, i.path)}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid mission document: ${issues}`);
  }
  return result.data;
}

/**
 * External agents: agents in the team whose tasks Polpo does not execute (agent.engine "external").
 * An outside worker — a Claude Code subagent an operator drives, a script, a person — claims a
 * ready task through the API, does the work wherever it runs, and completes it with its result,
 * outcomes and usage. Polpo records that as a run of the task (engine "external", the worker's
 * label), so durations, tokens and costs appear wherever an internal run's do, then the task goes
 * through the usual assessment (expectations, approval gates, retries) and its dependents start.
 *
 * Lifecycle (docs/external-agents.md):
 *   pending + ready ──claim──▶ in_progress (a run "running", engine external, worker, startedAt)
 *        ▲                      │ heartbeat (optional): the run's heartbeatAt / note
 *        └──────release─────────┤
 *                               └─complete─▶ the run closed with its usage → review → done / failed
 *
 * The claim is the open run itself (Task.runs, newest last): no other storage. A task is claimed
 * while it is in progress, assigned to an external agent and its latest run is an external one
 * still running.
 *
 * Pure (no Node API): the server materializes file outcomes before calling complete().
 */
import { nanoid } from "nanoid";
import type { Task, TaskOutcome, TaskResult, AgentConfig } from "./types.js";
import { MAX_TASK_RUNS, upsertTaskRun, type TaskRunContext } from "./run-context.js";
import { resolveDependencies, renderDependencyResults } from "./dependency-results.js";
import { isExternalEngine } from "./harnesses.js";
import { roundUsd } from "./task-cost.js";

export const EXTERNAL_ENGINE = "external" as const;
/** The provider external runs are billed under in the costs. */
export const EXTERNAL_COST_PROVIDER = "external";
/** Longest worker label / note / result text kept. */
export const EXTERNAL_WORKER_MAX_CHARS = 120;
export const EXTERNAL_NOTE_MAX_CHARS = 2_000;
export const EXTERNAL_RESULT_MAX_CHARS = 200_000;
/** Most outcomes one completion may register. */
export const EXTERNAL_MAX_OUTCOMES = 50;

/** An agent whose tasks an outside worker does (agent.engine "external"). */
export function isExternalAgent(agent: { engine?: unknown } | undefined | null): boolean {
  return !!agent && isExternalEngine(agent.engine);
}

/** A refusal with the HTTP status the API answers with. */
export class ExternalWorkError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409, readonly code: string) {
    super(message);
    this.name = "ExternalWorkError";
  }
}

/** The usage a worker reports with a completion (all optional; tokens default to 0). */
export interface ExternalUsage {
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  /** The model that did the work ("claude-opus-4-5", "anthropic:claude-sonnet-4-6"…). */
  model?: string;
  /** How long the work took; default: from the claim to the completion. */
  durationMs?: number;
  /** What it actually cost in USD (0 on a subscription plan). */
  costUsd?: number;
  /** What the same work would cost pay-as-you-go in USD; default: the tokens at the model's list price, when known. */
  equivalentCostUsd?: number;
  note?: string;
}

/** An external task's state for the worker. */
export type ExternalTaskState = "claimable" | "waiting" | "claimed" | "paused" | "finished";

/** A task of an external agent, as the worker sees it. */
export interface ExternalTaskView {
  id: string;
  title: string;
  description: string;
  agent: string;
  status: Task["status"];
  state: ExternalTaskState;
  /** Why a pending task cannot be claimed yet (dependencies, a gate, a paused mission…). */
  waitingFor?: string;
  missionId?: string;
  group?: string;
  dependsOn: string[];
  expectedOutcomes?: Task["expectedOutcomes"];
  expectations?: Task["expectations"];
  retries: number;
  maxRetries: number;
  phase?: Task["phase"];
  deadline?: string;
  priority?: number;
  /** The open claim: who, since when, last heartbeat. */
  claim?: ExternalClaimView;
  createdAt: string;
  updatedAt: string;
}

export interface ExternalClaimView {
  claimId: string;
  worker?: string;
  claimedAt: string;
  heartbeatAt?: string;
  note?: string;
  /** Since the claim (ms, at the time of the read). */
  ageMs: number;
}

/** The open external run of a task (its claim), if any. */
export function activeExternalRun(task: Pick<Task, "status" | "runs">): TaskRunContext | undefined {
  if (task.status !== "in_progress") return undefined;
  const last = task.runs?.at(-1);
  return last && last.engine === EXTERNAL_ENGINE && last.status === "running" ? last : undefined;
}

/**
 * The task's runs with its open external run closed (a pause, a kill, a reassignment stopped the
 * claim), or undefined when it has none. The worker's next call finds no claim (409).
 */
export function closeExternalClaim(task: Pick<Task, "status" | "runs">, status: "released" | "killed" | "paused" | "failed", note?: string, now = Date.now()): TaskRunContext[] | undefined {
  const run = activeExternalRun(task);
  if (!run) return undefined;
  const endedAt = new Date(now).toISOString();
  return upsertTaskRun(task.runs, { ...run, status, endedAt, durationMs: Math.max(0, now - Date.parse(run.startedAt)), ...(note ? { note } : {}) }, MAX_TASK_RUNS);
}

export function claimView(run: TaskRunContext, now = Date.now()): ExternalClaimView {
  return {
    claimId: run.runId,
    ...(run.worker ? { worker: run.worker } : {}),
    claimedAt: run.startedAt,
    ...(run.heartbeatAt ? { heartbeatAt: run.heartbeatAt } : {}),
    ...(run.note ? { note: run.note } : {}),
    ageMs: Math.max(0, now - Date.parse(run.startedAt)),
  };
}

const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s ? (s.length > max ? `${s.slice(0, max - 1)}…` : s) : undefined;
};

const nonNegative = (v: unknown, where: string): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new ExternalWorkError(`${where} must be a number ≥ 0`, 400, "INVALID_USAGE");
  return v;
};

/** The worker's label: as given, else the caller (a key's name), else "external worker". */
export function externalWorkerLabel(worker: unknown, fallback?: string): string {
  return text(worker, EXTERNAL_WORKER_MAX_CHARS) ?? text(fallback, EXTERNAL_WORKER_MAX_CHARS) ?? "external worker";
}

/** Validated usage (400 ExternalWorkError on a bad field). */
export function parseExternalUsage(raw: unknown): ExternalUsage {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ExternalWorkError("usage must be an object { tokens?, model?, durationMs?, costUsd?, equivalentCostUsd?, note? }", 400, "INVALID_USAGE");
  const r = raw as Record<string, unknown>;
  const out: ExternalUsage = {};
  if (r.tokens !== undefined && r.tokens !== null) {
    if (typeof r.tokens !== "object" || Array.isArray(r.tokens)) throw new ExternalWorkError("usage.tokens must be an object { input, output, cacheRead, cacheWrite }", 400, "INVALID_USAGE");
    const t = r.tokens as Record<string, unknown>;
    out.tokens = {};
    for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      const v = nonNegative(t[k], `usage.tokens.${k}`);
      if (v !== undefined) out.tokens[k] = Math.round(v);
    }
  }
  const model = text(r.model, 200);
  if (model) out.model = model;
  const duration = nonNegative(r.durationMs, "usage.durationMs");
  if (duration !== undefined) out.durationMs = Math.round(duration);
  const cost = nonNegative(r.costUsd, "usage.costUsd");
  if (cost !== undefined) out.costUsd = cost;
  const eq = nonNegative(r.equivalentCostUsd, "usage.equivalentCostUsd");
  if (eq !== undefined) out.equivalentCostUsd = eq;
  const note = text(r.note, EXTERNAL_NOTE_MAX_CHARS);
  if (note) out.note = note;
  return out;
}

/** List price of a model, USD per million tokens (the costs' ModelListPrice). */
export type ExternalListPriceOf = (model: string | undefined) => { inputPerM: number; outputPerM: number; cacheReadPerM?: number; cacheWritePerM?: number } | undefined;

/** The run's cost block from the reported usage (the equivalent estimated at list price when not given). */
export function externalRunCost(usage: ExternalUsage, listPrice?: ExternalListPriceOf): NonNullable<TaskRunContext["cost"]> {
  const t = { input: usage.tokens?.input ?? 0, output: usage.tokens?.output ?? 0, cacheRead: usage.tokens?.cacheRead ?? 0, cacheWrite: usage.tokens?.cacheWrite ?? 0 };
  let equivalent = usage.equivalentCostUsd;
  if (equivalent === undefined) {
    const p = listPrice?.(usage.model);
    if (p && t.input + t.output + t.cacheRead + t.cacheWrite > 0) {
      equivalent = roundUsd((t.input * p.inputPerM + t.output * p.outputPerM + t.cacheRead * (p.cacheReadPerM ?? p.inputPerM) + t.cacheWrite * (p.cacheWritePerM ?? p.inputPerM)) / 1_000_000);
    }
  }
  return {
    harnessUsd: roundUsd(usage.costUsd ?? 0),
    tokens: t.input + t.output,
    ...(t.cacheRead + t.cacheWrite > 0 ? { cachedTokens: t.cacheRead + t.cacheWrite } : {}),
    tokenDetail: t,
    costSource: "external",
    ...(equivalent !== undefined ? { equivalentUsd: roundUsd(equivalent) } : {}),
  };
}

/** The ports the manager needs from the engine (the shell wires them). */
export interface ExternalWorkPorts {
  getTask(taskId: string): Promise<Task | undefined>;
  getAllTasks(): Promise<Task[]>;
  updateTask(taskId: string, updates: Partial<Omit<Task, "id" | "status">>): Promise<Task>;
  transition(taskId: string, status: Task["status"]): Promise<Task>;
  unsafeSetStatus(taskId: string, status: Task["status"], reason: string): Promise<Task>;
  getAgent(name: string): Promise<AgentConfig | undefined>;
  getAgents(): Promise<AgentConfig[]>;
  /** Why a pending task cannot start yet (undefined: ready). The scheduler's own checks. */
  waitingFor(task: Task, allTasks: Task[]): Promise<string | undefined>;
  /** Hand the result to the assessment (expectations, approval gates, retries, dependents). */
  finish(taskId: string, result: TaskResult): Promise<void>;
  emit(event: "task:claimed" | "task:released", payload: Record<string, unknown>): void;
  listPrice?: ExternalListPriceOf;
  now?: () => number;
}

export interface ExternalListQuery {
  agent?: string;
  /** claimable (default), waiting, claimed, all (open tasks: claimable, waiting, claimed, paused). */
  state?: ExternalTaskState | "all";
}

export interface ExternalCompletion {
  claimId?: string;
  worker?: string;
  status: "done" | "failed";
  result?: string;
  /** Already materialized (files written by the server). */
  outcomes?: TaskOutcome[];
  usage?: ExternalUsage;
}

/** Claims, heartbeats, completions and releases of external agents' tasks. */
export class ExternalWorkManager {
  constructor(private readonly ports: ExternalWorkPorts) {}

  private now(): number { return this.ports.now?.() ?? Date.now(); }

  /** The external agents of the team. */
  async agents(): Promise<AgentConfig[]> {
    return (await this.ports.getAgents()).filter((a) => isExternalAgent(a));
  }

  private async externalAgentOf(task: Task): Promise<AgentConfig> {
    const agent = await this.ports.getAgent(task.assignTo);
    if (!agent) throw new ExternalWorkError(`Task "${task.id}" is assigned to "${task.assignTo}", which is not in the team`, 409, "NOT_EXTERNAL");
    if (!isExternalAgent(agent)) throw new ExternalWorkError(`Task "${task.id}" is assigned to "${task.assignTo}", which Polpo runs itself (not an external agent)`, 409, "NOT_EXTERNAL");
    return agent;
  }

  private async view(task: Task, all: Task[]): Promise<ExternalTaskView> {
    const run = activeExternalRun(task);
    let state: ExternalTaskState;
    let waitingFor: string | undefined;
    if (run) state = "claimed";
    else if (task.status === "paused") state = "paused";
    else if (task.status === "pending") {
      waitingFor = await this.ports.waitingFor(task, all);
      state = waitingFor ? "waiting" : "claimable";
    } else if (task.status === "done" || task.status === "failed" || task.status === "cancelled") state = "finished";
    else { state = "waiting"; waitingFor = task.status === "awaiting_approval" ? "an approval" : task.status === "review" ? "its review" : `its status (${task.status})`; }
    return {
      id: task.id, title: task.title, description: task.description, agent: task.assignTo, status: task.status, state,
      ...(waitingFor ? { waitingFor } : {}),
      ...(task.missionId ? { missionId: task.missionId } : {}), ...(task.group ? { group: task.group } : {}),
      dependsOn: task.dependsOn,
      ...(task.expectedOutcomes?.length ? { expectedOutcomes: task.expectedOutcomes } : {}),
      ...(task.expectations?.length ? { expectations: task.expectations } : {}),
      retries: task.retries, maxRetries: task.maxRetries,
      ...(task.phase ? { phase: task.phase } : {}), ...(task.deadline ? { deadline: task.deadline } : {}),
      ...(task.priority !== undefined ? { priority: task.priority } : {}),
      ...(run ? { claim: claimView(run, this.now()) } : {}),
      createdAt: task.createdAt, updatedAt: task.updatedAt,
    };
  }

  /** The tasks of external agents in a state (default: claimable), oldest first. */
  async list(q: ExternalListQuery = {}): Promise<ExternalTaskView[]> {
    const agents = new Set((await this.agents()).map((a) => a.name));
    if (q.agent && !agents.has(q.agent)) {
      const known = await this.ports.getAgent(q.agent);
      throw new ExternalWorkError(known ? `Agent "${q.agent}" is not an external agent` : `Agent "${q.agent}" not found`, known ? 409 : 404, known ? "NOT_EXTERNAL" : "NOT_FOUND");
    }
    const all = await this.ports.getAllTasks();
    const want = q.state ?? "claimable";
    const out: ExternalTaskView[] = [];
    for (const task of all) {
      if (!agents.has(task.assignTo) || (q.agent && task.assignTo !== q.agent)) continue;
      if (task.status === "draft") continue;
      if (want !== "finished" && (task.status === "done" || task.status === "failed" || task.status === "cancelled")) continue;
      const v = await this.view(task, all);
      if (want === "all" || v.state === want) out.push(v);
    }
    return out.sort((a, b) => (b.priority ?? 1) - (a.priority ?? 1) || a.createdAt.localeCompare(b.createdAt));
  }

  /** One task for the worker, with what its dependencies produced (the prompt section internal runs get). */
  async get(taskId: string): Promise<ExternalTaskView & { dependencyResults?: string }> {
    const task = await this.ports.getTask(taskId);
    if (!task) throw new ExternalWorkError(`Task "${taskId}" not found`, 404, "NOT_FOUND");
    await this.externalAgentOf(task);
    const all = await this.ports.getAllTasks();
    const v = await this.view(task, all);
    const deps = resolveDependencies(task, all).tasks;
    const rendered = deps.length ? renderDependencyResults(deps) : "";
    return { ...v, ...(rendered ? { dependencyResults: rendered } : {}) };
  }

  /** Claim a ready task: in progress, with an open external run recording the worker and the start. */
  async claim(taskId: string, opts: { worker?: string; note?: string } = {}): Promise<{ claimId: string; task: ExternalTaskView & { dependencyResults?: string } }> {
    const task = await this.ports.getTask(taskId);
    if (!task) throw new ExternalWorkError(`Task "${taskId}" not found`, 404, "NOT_FOUND");
    const agent = await this.externalAgentOf(task);
    if (agent.disabled) throw new ExternalWorkError(`Agent "${agent.name}" is disabled: it takes no new work`, 409, "AGENT_DISABLED");
    const open = activeExternalRun(task);
    if (open) throw new ExternalWorkError(`Task "${taskId}" is already claimed by ${open.worker ?? "another worker"} (since ${open.startedAt})`, 409, "ALREADY_CLAIMED");
    if (task.status !== "pending") throw new ExternalWorkError(`Task "${taskId}" is ${task.status}: only a pending task can be claimed`, 409, "NOT_CLAIMABLE");
    const waiting = await this.ports.waitingFor(task, await this.ports.getAllTasks());
    if (waiting) throw new ExternalWorkError(`Task "${taskId}" is not ready: it waits for ${waiting}`, 409, "NOT_READY");
    // pending → assigned is the guard: a second claim racing this one fails its transition
    try {
      await this.ports.transition(taskId, "assigned");
    } catch {
      throw new ExternalWorkError(`Task "${taskId}" was just claimed or started by someone else`, 409, "ALREADY_CLAIMED");
    }
    const worker = externalWorkerLabel(opts.worker);
    const note = text(opts.note, EXTERNAL_NOTE_MAX_CHARS);
    const run: TaskRunContext = {
      runId: `ext-${nanoid(12)}`,
      startedAt: new Date(this.now()).toISOString(),
      status: "running",
      agent: agent.name,
      ...(task.agentVersion ? { agentVersion: task.agentVersion } : {}),
      engine: EXTERNAL_ENGINE,
      ...(agent.model ? { model: agent.model } : {}),
      computer: { id: "external", kind: "external" },
      egress: { mode: "direct" },
      worker,
      ...(note ? { note } : {}),
    };
    try {
      await this.ports.updateTask(taskId, { runs: upsertTaskRun(task.runs, run, MAX_TASK_RUNS), phase: task.phase ?? "execution" });
      await this.ports.transition(taskId, "in_progress");
    } catch (err) {
      // give the task back rather than leave it assigned with nobody on it
      await this.ports.unsafeSetStatus(taskId, "pending", "external claim failed").catch(() => undefined);
      throw err;
    }
    this.ports.emit("task:claimed", { taskId, title: task.title, agentName: agent.name, worker, claimId: run.runId, ...(note ? { note } : {}) });
    return { claimId: run.runId, task: await this.get(taskId) };
  }

  /** The open claim of a task, checked against the caller's claim id (or worker label). */
  private async openClaim(taskId: string, who: { claimId?: string; worker?: string }): Promise<{ task: Task; run: TaskRunContext; agent: AgentConfig }> {
    const task = await this.ports.getTask(taskId);
    if (!task) throw new ExternalWorkError(`Task "${taskId}" not found`, 404, "NOT_FOUND");
    const agent = await this.externalAgentOf(task);
    const run = activeExternalRun(task);
    if (!run) throw new ExternalWorkError(`Task "${taskId}" has no open claim (it is ${task.status})`, 409, "NOT_CLAIMED");
    const claimId = text(who.claimId, 100);
    const worker = text(who.worker, EXTERNAL_WORKER_MAX_CHARS);
    if (!claimId && !worker) throw new ExternalWorkError("Send the claimId the claim returned (or the worker label that claimed it)", 400, "CLAIM_REQUIRED");
    if (claimId ? claimId !== run.runId : worker !== run.worker) {
      throw new ExternalWorkError(`Task "${taskId}" is claimed by ${run.worker ?? "another worker"} with another claim`, 409, "CLAIM_MISMATCH");
    }
    return { task, run, agent };
  }

  /** Still working: the claim's heartbeat (and an optional note on progress). */
  async heartbeat(taskId: string, opts: { claimId?: string; worker?: string; note?: string } = {}): Promise<ExternalClaimView> {
    const { task, run } = await this.openClaim(taskId, opts);
    const note = text(opts.note, EXTERNAL_NOTE_MAX_CHARS);
    const next: TaskRunContext = { ...run, heartbeatAt: new Date(this.now()).toISOString(), ...(note ? { note } : {}) };
    await this.ports.updateTask(taskId, { runs: upsertTaskRun(task.runs, next, MAX_TASK_RUNS) });
    return claimView(next, this.now());
  }

  /** Give an unfinished claim back: the task is pending again (claimable), the run closed as released. */
  async release(taskId: string, opts: { claimId?: string; worker?: string; reason?: string } = {}): Promise<ExternalTaskView> {
    const { task, run, agent } = await this.openClaim(taskId, opts);
    const reason = text(opts.reason, EXTERNAL_NOTE_MAX_CHARS);
    const endedAt = new Date(this.now()).toISOString();
    const closed: TaskRunContext = {
      ...run, status: "released", endedAt, durationMs: Math.max(0, Date.parse(endedAt) - Date.parse(run.startedAt)), ...(reason ? { note: reason } : {}),
    };
    await this.ports.updateTask(taskId, { runs: upsertTaskRun(task.runs, closed, MAX_TASK_RUNS) });
    // in_progress → pending is not a transition of the state machine (it would count a retry): set it
    await this.ports.unsafeSetStatus(taskId, "pending", "external claim released");
    this.ports.emit("task:released", { taskId, title: task.title, agentName: agent.name, worker: run.worker, claimId: run.runId, ...(reason ? { reason } : {}) });
    const fresh = (await this.ports.getTask(taskId)) ?? task;
    return this.view(fresh, await this.ports.getAllTasks());
  }

  /**
   * The work is done (or failed): the run closed with its usage, the outcomes registered, then the
   * result goes through the assessment like an internal run's (expectations, approval gates,
   * retries, mission progress, dependents).
   */
  async complete(taskId: string, c: ExternalCompletion): Promise<{ run: TaskRunContext }> {
    if (c.status !== "done" && c.status !== "failed") throw new ExternalWorkError('status must be "done" or "failed"', 400, "INVALID_STATUS");
    const { task, run } = await this.openClaim(taskId, c);
    const usage = c.usage ?? {};
    const endedAt = new Date(this.now()).toISOString();
    const elapsed = Math.max(0, Date.parse(endedAt) - Date.parse(run.startedAt));
    const durationMs = usage.durationMs ?? elapsed;
    const closed: TaskRunContext = {
      ...run,
      status: c.status === "done" ? "completed" : "failed",
      endedAt,
      durationMs,
      exitCode: c.status === "done" ? 0 : 1,
      ...(usage.model ? { model: usage.model } : {}),
      cost: externalRunCost(usage, this.ports.listPrice),
      ...(usage.note ? { note: usage.note } : {}),
    };
    const outcomes = (c.outcomes ?? []).slice(0, EXTERNAL_MAX_OUTCOMES);
    const resultText = typeof c.result === "string" ? c.result.slice(0, EXTERNAL_RESULT_MAX_CHARS) : "";
    await this.ports.updateTask(taskId, {
      runs: upsertTaskRun(task.runs, closed, MAX_TASK_RUNS),
      ...(outcomes.length ? { outcomes: [...(task.outcomes ?? []), ...outcomes] } : {}),
    });
    const result: TaskResult = {
      exitCode: c.status === "done" ? 0 : 1,
      stdout: c.status === "done" ? resultText : "",
      stderr: c.status === "failed" ? (resultText || "The external worker reported a failure") : "",
      duration: durationMs,
    };
    await this.ports.finish(taskId, result);
    return { run: closed };
  }
}

/**
 * Tasks: list, read, create, update, retry, kill, direct, wait for and read the activity of.
 */
import { z } from "zod";
import { describeTaskRun, summarizeTaskRun, type TaskRunContext, type TaskRunSummary } from "@polpo-ai/core/run-context";
import { describeTaskFailure, taskFailure, type TaskFailure } from "@polpo-ai/core/task-failure";
import { computeTaskTiming, describeTaskTiming, formatTimingMs, type TaskTiming } from "@polpo-ai/core/task-timing";
import { computeTaskCost, describeTaskCost, summarizeTaskCost, usdText, type TaskCost, type TaskCostSummary } from "@polpo-ai/core/task-cost";
import { describeTaskToolScope, type TaskToolScope } from "@polpo-ai/core/task-tool-scope";
import { describeTaskEngineOverride, TASK_ENGINE_EFFORTS, type TaskEngineOverride } from "@polpo-ai/core/task-engine-override";
import { taskSkip, taskSkipLabel, type TaskSkip } from "@polpo-ai/core/task-skip";
import { waitingDependents } from "@polpo-ai/core/task-dependents";
import { parseSince } from "@polpo-ai/core/iso-duration";
import { type TaskFacets } from "@polpo-ai/core/task-facets";
import { engineTypeText, modelWithEngineText } from "@polpo-ai/core/engine-label";
import { RATE_LIMIT_MAX_RETRIES, rateLimitWaiting, type TaskRateLimit } from "@polpo-ai/core/rate-limit";
import type { TaskQueueReason } from "@polpo-ai/core";
import {
  BAD_CURSOR, DESTRUCTIVE, MAX_WAIT_SECONDS, READ, UPDATE, WRITE, apiError, apiGet, apiSend, confirmParam, cursorParam, decodeCursor,
  encodeCursor, enc, fail, limitParam, looseObject, ok, pageOutput, progress, qs, short, sleep,
  type McpDeps, type Register,
} from "./kit.js";

export const TASK_STATUSES = ["draft", "pending", "awaiting_approval", "assigned", "in_progress", "review", "done", "failed", "paused", "cancelled"] as const;
type TaskStatus = (typeof TASK_STATUSES)[number];
/** Where a task waits for someone or is finished: what polpo_task_wait waits for by default. */
const SETTLED: TaskStatus[] = ["done", "failed", "cancelled", "review", "awaiting_approval", "paused"];

export const notReachedShape = z.object({ node: z.string(), branch: z.string().nullable(), answer: z.string().optional(), confidence: z.number().optional() }).passthrough()
  .describe("A mission decision node took another branch: the task was closed (status done) without running. Not reached is not done: never count it as work that ran");

const failureShape = z.object({ reason: z.string(), retryable: z.boolean(), kind: z.string() }).passthrough()
  .describe("Why it failed: the labelled reason of its last run; retryable false: not retried automatically (a re-run would fail the same way); kind: model_access, auth, budget, rate_limit, killed, assessment, error");

export const rateLimitShape = z.object({
  retries: z.number().int(), retryAt: z.string(), provider: z.string(), message: z.string().optional(), at: z.string(),
}).passthrough().describe(`Waiting out a model provider's rate limit (429): pending, it runs again at retryAt; these waits do not count as retries (retries: rate limits in a row, it fails after ${RATE_LIMIT_MAX_RETRIES})`);

/** " · rate limited by X, retry at …" for a pending task waiting out a rate limit. */
export const rateLimitText = (t: { status?: string; rateLimit?: TaskRateLimit }) =>
  rateLimitWaiting(t) ? `rate limited by ${t.rateLimit!.provider}, retry at ${t.rateLimit!.retryAt} (${t.rateLimit!.retries}/${RATE_LIMIT_MAX_RETRIES}, not counted as a retry)` : "";

export const queueShape = z.object({
  reason: z.enum(["agent", "computer", "instance", "external"]), message: z.string(), agent: z.string(), computer: z.string().optional(),
  computers: z.array(z.object({ id: z.string(), running: z.number(), max: z.number() })).optional(), running: z.number(), max: z.number(), since: z.string(),
}).passthrough().describe("Pending and ready, waiting for a free slot: reason agent (its agent at maxConcurrency), computer (the computer it runs on at maxConcurrentRuns; computers: every one it could use, all full) or instance (settings.maxConcurrency); it starts by itself when a slot frees");

/** " · queued: computer ms-nina-01 is full (2/2)" for a pending task waiting for a slot. */
export const queueText = (t: { status?: string; queue?: TaskQueueReason }) =>
  t.status === "pending" && t.queue ? `${t.queue.message.replace(/^Queued: /, "queued: ")} since ${t.queue.since}` : "";

export const pauseShape = z.object({
  at: z.string(), by: z.string().optional(), reason: z.string().optional(), from: z.string(), runId: z.string().optional(),
  takeover: z.object({ requestId: z.string(), computerId: z.string() }).optional(), resumedAt: z.string().optional(), resumedBy: z.string().optional(),
}).passthrough().describe("Paused: why, who paused it and when; runId: the run it stopped (resuming continues it); takeover: a blocking computer takeover nobody took paused it (completing the takeover resumes it)");

export const cancellationShape = z.object({
  at: z.string(), by: z.string().optional(), reason: z.string().optional(), cause: z.string(), from: z.string(), dependencyId: z.string().optional(),
}).passthrough().describe("Cancelled (stopped on purpose, not a failure): who and when, why; cause: kill (a person stopped it), mission_abort (its mission was aborted) or dependency (dependencyId, a task it depends on, was cancelled). polpo_task_retry runs it again");

/** " · cancelled by X: reason" for a cancelled task. */
export const cancellationText = (t: { status?: string; cancellation?: { by?: string; reason?: string; cause?: string; at?: string } }) =>
  t.status === "cancelled" && t.cancellation
    ? `cancelled${t.cancellation.by ? ` by ${t.cancellation.by}` : ""}${t.cancellation.at ? ` at ${t.cancellation.at}` : ""}${t.cancellation.reason ? `: ${t.cancellation.reason}` : ""} (not a failure)`
    : "";

/** How long a task took, both ways. */
export const timingShape = z.object({
  workMs: z.number().describe("Its runs' working time in all (first run, retries, continuations; a running run up to now): pauses and waits excluded"),
  totalMs: z.number().describe("Creation → end (or now): what it took in the end, queue, waits on other tasks, rate limits and pauses included"),
  waitMs: z.number().describe("totalMs − workMs: queue, waits, pauses"),
  runs: z.number().int(), finished: z.boolean().describe("Ended: totalMs no longer grows"),
  partial: z.boolean().optional().describe("Older runs were dropped: workMs may be short"),
}).passthrough().describe("How long it took: work (its runs) and total (creation → end, waits and pauses included)");

export const taskSummary = z.object({
  id: z.string(), title: z.string(), status: z.string(), assignTo: z.string().optional(),
  group: z.string().optional(), missionId: z.string().optional(), createdAt: z.string().optional(), updatedAt: z.string().optional(),
  last_run: z.object({ engine: z.string(), model: z.string().optional(), computerId: z.string(), computerKind: z.string() }).passthrough().optional()
    .describe("Where and with what its latest run executed: engine (polpo, claude-code, codex, opencode), model, computer"),
  cost: z.object({ usd: z.number(), tokens: z.number(), runs: z.number(), partial: z.boolean().optional() }).passthrough().optional()
    .describe("What every run of it cost in all (first run, retries, continuations), USD; partial: older runs were dropped"),
  timing: timingShape.optional(),
  failure: failureShape.optional(),
  not_reached: notReachedShape.optional(),
  pause: pauseShape.optional(),
  rate_limit: rateLimitShape.optional(),
  queue: queueShape.optional(),
  cancellation: cancellationShape.optional(),
}).passthrough();

/** Aggregates of every task matching a list's filters (server side, not the page). */
export const taskCountsShape = z.object({
  total: z.number().int().describe("Tasks matching every filter, status included"),
  byStatus: z.record(z.string(), z.number().int()).describe("Tasks per status, the status filter left out; done includes the not-reached ones"),
  notReached: z.number().int().describe("Done tasks a decision node left out (did not run)"),
  byGroup: z.record(z.string(), z.number().int()).describe("Tasks per group (mission name); \"\" is the tasks with no group"),
  byAssignTo: z.record(z.string(), z.number().int()).describe("Tasks per agent"),
}).passthrough();

/** "12 tasks: 3 running, 5 done, 2 failed, 2 queued" — every matching task, not the page. */
export function taskCountsLine(c: Pick<TaskFacets, "total" | "byStatus" | "notReached">): string {
  const n = (k: string) => c.byStatus[k] ?? 0;
  const parts = [
    [n("in_progress"), "running"], [n("review"), "in review"], [n("done") - c.notReached, "done"], [n("failed"), "failed"], [n("cancelled"), "cancelled"],
    [n("pending") + n("assigned"), "queued"], [n("paused"), "paused"], [n("awaiting_approval"), "awaiting approval"], [n("draft"), "draft"],
    [c.notReached, "not reached"],
  ].filter(([v]) => (v as number) > 0).map(([v, label]) => `${v} ${label}`);
  return `${c.total} task${c.total === 1 ? "" : "s"} match${parts.length ? ` (all statuses: ${parts.join(", ")})` : ""}`;
}

/** The facets without the buckets (the MCP output keeps them short). */
const countsOut = (c: TaskFacets) => ({ total: c.total, byStatus: c.byStatus, notReached: c.notReached, byGroup: c.byGroup, byAssignTo: c.byAssignTo });

type TaskRow = {
  id: string; title: string; status: string; assignTo?: string; group?: string; missionId?: string; createdAt?: string; updatedAt?: string; phase?: string;
  lastRun?: TaskRunSummary; failure?: TaskFailure; toolScope?: TaskToolScope;
  /** A decision node left it out (the API's, from result.skipped or the legacy result text). */
  notReached?: TaskSkip;
  /** Slim lists: every run's total; GET /tasks/:id: the full breakdown. */
  cost?: TaskCostSummary | TaskCost;
  /** How long it took: the runs' working time and creation → end (waits and pauses included). */
  timing?: TaskTiming;
  /** Pending, waiting out a provider's rate limit until retryAt. */
  rateLimit?: TaskRateLimit;
  /** Pending and ready, waiting for a free slot (agent, computer or instance cap). */
  queue?: TaskQueueReason;
  /** Cancelled (stopped on purpose, not a failure): who, when, why. */
  cancellation?: { at: string; by?: string; reason?: string; cause: string; from?: string; dependencyId?: string };
};
type FullTask = TaskRow & {
  description?: string; dependsOn?: string[]; retries?: number; maxRetries?: number;
  result?: { exitCode?: number; duration?: number; stdout?: string; stderr?: string; assessment?: { passed?: boolean; globalScore?: number; feedback?: string } };
  outcomes?: Array<{ type?: string; label?: string; path?: string; url?: string; text?: string }>;
  sideEffects?: boolean;
  /** The member it is for (who started it, the mission's starter, the schedule's owner). */
  requestedBy?: string;
  /** What started it, when not a person: a trigger's delivery. */
  origin?: { kind: string; triggerId: string; deliveryId: string; triggerName?: string };
  /** Where and with what each run executed (engine, model, computer, egress, session, cost), newest last. */
  runs?: TaskRunContext[];
  toolScope?: TaskToolScope;
  /** The task level of the sandbox cascade: `computer` is the machine it runs on (absent: the agent's default). */
  sandbox?: { computer?: string; [key: string]: unknown };
  /** Reasoning effort and/or model for its runs over its agent's (absent: the agent's). */
  engineOverride?: TaskEngineOverride;
  /** What of the tool scope its agent no longer has. */
  toolScopeStale?: string[];
  /** The current pause (status paused) or the last one (resumedAt). */
  pause?: { at: string; by?: string; reason?: string; from: string; runId?: string; takeover?: { requestId: string; computerId: string }; resumedAt?: string; resumedBy?: string };
  /** The current cancellation (status cancelled) or the last one. */
  cancellation?: { at: string; by?: string; reason?: string; cause: string; from: string; dependencyId?: string };
  /** The approval gates it met and how they were resolved (GET /tasks/:id), oldest first. */
  approvals?: Array<{ requestId: string; gateName: string; status: string; note?: string; resolvedBy?: string; requestedAt?: string; resolvedAt?: string }>;
};

/** A task's optional tool scope, as MCP arguments (they map to Task.toolScope). */
export const toolScopeInput = {
  connectors: z.union([z.literal("none"), z.array(z.string().min(1))]).optional()
    .describe("Only for a run that must be deterministic: the connector ids it may use (each account of an app is its own connector, e.g. gmail-2; polpo_connectors_list { agent } shows the agent's), or \"none\". Omit to inherit every connector the agent has"),
  connector_tools: z.record(z.string(), z.union([z.literal("*"), z.array(z.string().min(1))])).optional()
    .describe("Per connector id: \"*\" or the raw tool names the run may use (a subset of what the agent gets)"),
  allowed_tools: z.array(z.string().min(1)).optional()
    .describe("Built-in tools or patterns the run may use (read, bash, browser_*), a subset of the agent's; not connector tools"),
};

/** Task.toolScope from the MCP arguments (undefined when none is given). */
export function toolScopeFromArgs(a: { connectors?: string[] | "none"; connector_tools?: Record<string, "*" | string[]>; allowed_tools?: string[] }): TaskToolScope | undefined {
  if (a.connectors === undefined && a.connector_tools === undefined && a.allowed_tools === undefined) return undefined;
  return {
    ...(a.connectors !== undefined ? { connectors: a.connectors } : {}),
    ...(a.connector_tools !== undefined ? { connectorTools: a.connector_tools } : {}),
    ...(a.allowed_tools !== undefined ? { allowedTools: a.allowed_tools } : {}),
  };
}

/** The MCP `computer` argument of polpo_task_create / polpo_task_update (it maps to Task.sandbox.computer). */
export const computerInput = z.string().min(1).optional()
  .describe("Which of the agent's computers the task runs on (polpo_agents_get shows its computers and defaultComputer; \"host\" is this server, \"ephemeral\" a fresh machine made for each run and deleted after it: with sandbox_provider \"daytona\" a Daytona v2 VM, where agent harnesses run too). Omit for the agent's default computer");

/** Task.sandbox from the MCP `computer` argument (undefined when none is given). */
export function sandboxFromArgs(computer: string | undefined): { computer: string } | undefined {
  return computer ? { computer } : undefined;
}

/**
 * The MCP machine arguments of polpo_task_create / polpo_task_update besides `computer` (they map
 * to Task.sandbox.provider / egress / egressScope): an ephemeral Daytona machine and its egress.
 */
export const machineInput = {
  sandbox_provider: z.enum(["daytona", "e2b"]).optional()
    .describe("With computer \"ephemeral\": the provider of the machine made for this task and deleted when its run ends (\"daytona\": a Daytona v2 VM from the runner image; agent harnesses Claude Code, Codex and OpenCode run there too). Omit for the instance's default sandbox"),
  egress: z.string().min(1).max(64).optional()
    .describe("An egress proxy name (settings.egressProxies, e.g. \"home\") the task's ephemeral machine goes out through: the VM joins the tailnet (settings.tailscale) like a remote computer. Omit for the agent's browserEgress (or none)"),
  egress_scope: z.enum(["browser", "all"]).optional()
    .describe("What goes through the egress proxy: \"browser\" (default, Polpo's browser only) or \"all\" (also the commands: HTTP_PROXY / HTTPS_PROXY / ALL_PROXY; the run fails if the proxy is not reachable)"),
};

/** The task sandbox fields of the MCP machine arguments (only those given). */
export function machineFromArgs(a: { sandbox_provider?: string; egress?: string; egress_scope?: string }): Record<string, unknown> {
  return {
    ...(a.sandbox_provider ? { provider: a.sandbox_provider } : {}),
    ...(a.egress ? { egress: a.egress } : {}),
    ...(a.egress_scope ? { egressScope: a.egress_scope } : {}),
  };
}

/** A task's sandbox with the machine arguments set on top (null stays null when there are none). */
export function withMachine(current: Record<string, unknown> | null | undefined, machine: Record<string, unknown>): Record<string, unknown> | null {
  if (!Object.keys(machine).length) return current ?? null;
  return { ...(current ?? {}), ...machine };
}

/** A task's sandbox with its computer set (or dropped: null when nothing else is left). */
export function withComputer(current: Record<string, unknown> | undefined, computer: string | undefined): Record<string, unknown> | null {
  const { computer: _previous, ...others } = current ?? {};
  if (computer) return { ...others, computer };
  return Object.keys(others).length ? others : null;
}

/** The MCP `output_storage` argument (task, mission, agent): a level of the outputs cascade. */
export const outputStorageInput = z.enum(["bucket", "local", "inherit"]).optional()
  .describe("Where its output files go once it finishes (the outputs cascade instance → agent → mission → task, the most specific wins): bucket (the instance's bucket, settings.outputs.bucket), local (this server's disk), inherit (drop this level). Files already moved stay in the bucket.");

/** The REST value of an `output_storage` argument (null: inherit). */
export function outputStorageValue(v: "bucket" | "local" | "inherit" | undefined): "bucket" | "local" | null | undefined {
  return v === undefined ? undefined : v === "inherit" ? null : v;
}

/** A task's effective output storage as a line (the cascade and the level that decided). */
export function outputStorageLine(e: { storage: string; source: string; problem?: string } | undefined): string[] {
  return e ? [`outputs: ${e.storage === "bucket" ? "moved to the bucket when it finishes" : "kept on this server"} (from ${e.source})${e.problem ? ` — ${e.problem}` : ""}`] : [];
}

/** The MCP `profile` / `next_run_profile` / `effort` / `model` arguments of polpo_task_create / polpo_task_update (Task.engineOverride). */
export const engineOverrideInput = {
  profile: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/).optional()
    .describe("Engine profile for this task's runs (polpo_engines_list): the agent keeps its identity, skills and computers, the engine is the profile's; effort / model apply on top. Omit to use the agent's"),
  next_run_profile: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/).optional()
    .describe("Engine profile for the next run only (then the task's again), e.g. before polpo_task_retry"),
  effort: z.enum(TASK_ENGINE_EFFORTS as unknown as [string, ...string[]]).optional()
    .describe("Reasoning effort for this task's runs only (low, medium, high, xhigh, max), over its agent's. Omit to use the agent's"),
  model: z.string().min(1).max(200).optional()
    .describe("Model for this task's runs only, over its agent's: \"provider:model\" on Polpo's engine, the runtime's model id on Claude Code / Codex / OpenCode or the CLI engine (polpo_agents_get shows the agent's engine and model). Omit to use the agent's"),
};

/** Task.engineOverride from the MCP arguments, merged over the current one (undefined when none is given). */
export function engineOverrideFromArgs(a: { effort?: string; model?: string; profile?: string; next_run_profile?: string }, current?: TaskEngineOverride): TaskEngineOverride | undefined {
  if (a.effort === undefined && a.model === undefined && a.profile === undefined && a.next_run_profile === undefined) return undefined;
  return {
    ...current,
    ...(a.profile !== undefined ? { profile: a.profile } : {}),
    ...(a.effort !== undefined ? { effort: a.effort as TaskEngineOverride["effort"] } : {}),
    ...(a.model !== undefined ? { model: a.model } : {}),
    ...(a.next_run_profile !== undefined ? { run: { ...(current?.run ?? {}), profile: a.next_run_profile } } : {}),
  };
}

/** "effort high (override) · model as the agent", for task text outputs. */
export function engineOverrideLine(o: TaskEngineOverride | undefined): string {
  if (!o || (!o.effort && !o.model && !o.profile && !o.run)) return "engine: effort and model as the agent";
  return `engine: ${o.profile ? `profile ${o.profile} · ` : ""}${o.effort ? `effort ${o.effort} (override)` : "effort as the agent"} · ${o.model ? `model ${o.model} (override)` : o.profile ? "model as the profile" : "model as the agent"}`
    + (o.run?.profile ? ` · next run: profile ${o.run.profile}` : "");
}

const ENGINE_OVERRIDE_HINT = "The effort is one of low, medium, high, xhigh, max; the model must be one the agent's engine takes: polpo_agents_get shows its engine and model, polpo_models_list the models with credentials (\"provider:model\" on Polpo's engine).";

const COMPUTER_HINT = "A task may only run on one of its agent's computers: polpo_agents_get shows them (computers, defaultComputer), polpo_computers_list every computer; add one to the agent with polpo_agent_update first.";

const TOOL_SCOPE_HINT = "The scope may only narrow what the agent has: polpo_connectors_list { agent } shows its connectors and tools, polpo_agents_get its allowedTools. "
  + "A scope never grants: when the agent has no access to a connector, offer the person to grant it first (polpo_connector_update { id, add_agents: [agent] }), then set the scope.";


/** A row's total in a list line: " · $1.50 over 2 runs". */
const costText = (c: TaskCostSummary | undefined) => (c?.runs && c.usd > 0 ? ` · ${usdText(c.usd)}${c.partial ? "+" : ""}${c.runs > 1 ? ` over ${c.runs} runs` : ""}` : "");

/** A row's "not reached" marker: the API's, else from its result. */
export const notReachedOf = (t: TaskRow & { result?: unknown }): TaskSkip | undefined => t.notReached ?? taskSkip(t as Parameters<typeof taskSkip>[0]);

/** The status to show: "not reached" for a task a decision node left out (it is done without running). */
export const taskStatusText = (t: TaskRow & { result?: unknown }) => (notReachedOf(t) ? "not reached" : t.status);

export const taskLine = (t: TaskRow & { runs?: TaskRunContext[]; result?: unknown }) => `- ${t.id} [${taskStatusText(t)}] ${short(t.title, 100)}${t.assignTo ? ` → ${t.assignTo}` : ""}${t.group ? ` (${t.group})` : ""}`
  + `${t.lastRun && t.lastRun.engine !== "polpo" ? ` · ${t.lastRun.model ? modelWithEngineText(t.lastRun.model, t.lastRun.engine) : engineTypeText(t.lastRun.engine)}${t.lastRun.computerId !== "host" ? ` on ${t.lastRun.computerName ?? t.lastRun.computerId}` : ""}` : ""}`
  + costText(costOf(t))
  + timingText(t)
  + `${t.updatedAt ? ` · updated ${t.updatedAt}` : ""}`
  + `${t.toolScope ? " · tools restricted" : ""}`
  + `${t.failure ? ` · failed: ${short(t.failure.reason, 160)}${t.failure.retryable ? "" : " (not retried)"}` : ""}`
  + `${rateLimitText(t) ? ` · ${rateLimitText(t)}` : ""}`
  + `${queueText(t) ? ` · ${queueText(t)}` : ""}`
  + `${cancellationText(t) ? ` · ${short(cancellationText(t), 200)}` : ""}`
  + `${notReachedOf(t) ? ` · ${taskSkipLabel(notReachedOf(t)!)}` : ""}`;

/** A row's failure: the API's (slim lists, GET /tasks/:id), else from its result. */
const failureOf = (t: TaskRow & { result?: unknown }) => t.failure ?? taskFailure(t as Parameters<typeof taskFailure>[0]);

/** A row's total cost: the API's (slim lists), else from its runs. */
const costOf = (t: TaskRow & { runs?: TaskRunContext[] }): TaskCostSummary | undefined =>
  t.cost ? { usd: t.cost.usd, tokens: t.cost.tokens, runs: t.cost.runs, ...(t.cost.partial ? { partial: true } : {}) }
    : t.runs?.length ? summarizeTaskCost(computeTaskCost(t)) : undefined;

/** A row's timing: the API's, else from its runs and timestamps. */
const timingOf = (t: TaskRow & { runs?: TaskRunContext[] }): TaskTiming => t.timing ?? computeTaskTiming(t);

/** " · work 12m of 3h 05m" on a finished task's row (its runs' time of the whole, waits and pauses included). */
const timingText = (t: TaskRow & { runs?: TaskRunContext[] }) => {
  const x = timingOf(t);
  return x.finished && x.runs ? ` · work ${formatTimingMs(x.workMs)} of ${formatTimingMs(x.totalMs)}` : "";
};

const summarize = (t: TaskRow & { runs?: TaskRunContext[]; result?: unknown }) => {
  const last = t.lastRun ?? summarizeTaskRun(t.runs?.at(-1));
  const failure = failureOf(t);
  const cost = costOf(t);
  const skip = notReachedOf(t);
  return {
    id: t.id, title: t.title, status: t.status,
    ...(t.assignTo ? { assignTo: t.assignTo } : {}), ...(t.group ? { group: t.group } : {}),
    ...(t.missionId ? { missionId: t.missionId } : {}), ...(t.createdAt ? { createdAt: t.createdAt } : {}), ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
    ...(t.phase ? { phase: t.phase } : {}),
    ...(last ? { last_run: last } : {}),
    ...(cost ? { cost } : {}),
    timing: timingOf(t),
    ...(failure ? { failure } : {}),
    ...(skip ? { not_reached: skip } : {}),
    ...(rateLimitWaiting(t) ? { rate_limit: t.rateLimit } : {}),
    ...(queueText(t) ? { queue: t.queue } : {}),
    ...(t.status === "cancelled" && t.cancellation ? { cancellation: t.cancellation } : {}),
  };
};

/** One activity entry of a run log as a line (Polpo's engine and agent harnesses alike). */
export function activityLine(e: Record<string, unknown>): string {
  const ts = typeof e.ts === "string" ? e.ts.slice(11, 19) : typeof e.timestamp === "string" ? (e.timestamp as string).slice(11, 19) : "";
  if (e._run) return `run ${String(e.runId ?? "")} started${typeof e.startedAt === "string" ? ` ${e.startedAt}` : ""}`;
  const type = String(e.type ?? e.event ?? "entry");
  // a harness's Polpo tools run on the Polpo server (host: true)
  const host = e.host ? " (Polpo tool)" : "";
  let body: string;
  if (e.type === "tool_use") body = `${String(e.name ?? e.tool ?? "tool")}${host} ${short(JSON.stringify(e.input ?? {}), 160)}`;
  else if (e.type === "tool_result") body = `${String(e.tool ?? "tool")}${e.isError ? " (error)" : ""} ${short(e.content ?? e.text ?? "", 200)}`;
  else if (e.type === "usage") {
    const n = (k: string) => (typeof e[k] === "number" ? (e[k] as number) : 0);
    body = `${n("inputTokens")} in, ${n("outputTokens")} out, ${n("cacheReadTokens")} cache read${typeof e.costUsd === "number" ? `, $${(e.costUsd as number).toFixed(4)}` : ""}${e.harness ? ` (${String(e.harness)})` : ""}`;
  } else if (e.event === "activity" && e.data && typeof e.data === "object") {
    const d = e.data as { toolCalls?: number; totalTokens?: number; lastTool?: string };
    body = `${d.toolCalls ?? 0} tool calls, ${d.totalTokens ?? 0} tokens${d.lastTool ? `, last ${d.lastTool}` : ""}`;
  } else if (e.event === "done" && e.data && typeof e.data === "object") {
    const d = e.data as { status?: string; exitCode?: number; duration?: number };
    body = `${d.status ?? ""} exit ${d.exitCode ?? "?"}${d.duration !== undefined ? `, ${Math.round(d.duration / 1000)} s` : ""}`;
  } else body = short(e.text ?? e.content ?? e.message ?? e.summary ?? e.result ?? e.output ?? "", 240);
  return `${ts ? `${ts} ` : ""}${type}${body ? `: ${body}` : ""}`;
}

async function loadTask(deps: McpDeps, id: string): Promise<{ ok: true; task: FullTask } | { ok: false; status: number; error: string }> {
  const r = await apiGet(deps, `/tasks/${enc(id)}`);
  return r.ok ? { ok: true, task: r.data as FullTask } : r;
}

const notFound = (id: string) => fail(`There is no task ${id}. Find the id with polpo_tasks_list.`);

/** An error when an agent does not exist (with the names), else null. */
export async function unknownAgents(deps: McpDeps, names: Array<string | undefined>): Promise<string | null> {
  const wanted = [...new Set(names.filter((n): n is string => !!n))];
  if (wanted.length === 0) return null;
  const r = await apiGet(deps, "/agents");
  if (!r.ok) return null; // the API decides
  const known = new Set(((r.data as Array<{ name: string }>) ?? []).map((a) => a.name));
  const missing = wanted.filter((n) => !known.has(n));
  return missing.length ? `No agent ${missing.map((m) => `"${m}"`).join(", ")}. Agents: ${[...known].join(", ") || "none"}.` : null;
}

export function registerTaskTools(tool: Register, deps: McpDeps): void {
  tool("tasks", "polpo_tasks_list", {
    title: "List tasks",
    description: "Tasks, most recently updated first: id, title, status, agent, mission, when it was last updated, what it cost and, for a failed one, "
      + "why (the labelled reason; whether it was retried); a task a decision node left out shows as not reached (not done). Filter by status, agent, mission, words or time (updated_since: \"24h\", \"7d\" or an ISO date, "
      + "for \"in the last 24 hours\"; updated_before closes the window, e.g. for \"yesterday\"); page with cursor. The first page also gives total and counts: how many tasks match in all (not just this page), per status "
      + "(the status filter left out), per group and per agent — use them for \"how many\" questions instead of counting rows. Use polpo_task_get for one task in full.",
    inputSchema: {
      status: z.enum(TASK_STATUSES).optional().describe("Only tasks in this status"),
      agent: z.string().optional().describe("Only tasks assigned to this agent"),
      mission_id: z.string().optional().describe("Only the tasks of this mission (polpo_missions_list)"),
      group: z.string().optional().describe("Only tasks of this group (a mission's tasks are grouped by its name)"),
      text: z.string().optional().describe("Words in the title or description"),
      updated_since: z.string().optional().describe("Only tasks updated since then: a duration back from now (30m, 24h, 7d, 2w) or an ISO date/time"),
      updated_before: z.string().optional().describe("Only tasks updated strictly before then (a closed window's end: for \"yesterday\" pass updated_since = yesterday's midnight and updated_before = today's): an ISO date/time or a duration back from now"),
      limit: limitParam(20, 100),
      cursor: cursorParam(),
    },
    outputSchema: { ...pageOutput(taskSummary), counts: taskCountsShape.optional().describe("Aggregates of every matching task (first page only)") },
    annotations: READ,
  }, async ({ status, agent, mission_id, group, text, updated_since, updated_before, limit, cursor }) => {
    const c = decodeCursor(cursor);
    if (!c) return fail(BAD_CURSOR);
    const n = limit ?? 20;
    let since: string | undefined;
    if (updated_since) {
      const at = parseSince(updated_since);
      if (at === undefined) return fail(`updated_since "${updated_since}" is neither a duration (30m, 24h, 7d, 2w) nor an ISO date/time.`);
      since = new Date(at).toISOString();
    }
    let until: string | undefined;
    if (updated_before) {
      const at = parseSince(updated_before);
      if (at === undefined) return fail(`updated_before "${updated_before}" is neither a duration (30m, 24h, 7d, 2w) nor an ISO date/time.`);
      until = new Date(at).toISOString();
    }
    // a search pages by its own cursor (the position in the ranked results), a list by [updatedAt, id]
    const first = !c.u;
    const r = await apiGet(deps, `/tasks${qs({ slim: "true", status, assignTo: agent, group, missionId: mission_id, limit: n, updatedSince: since, updatedBefore: until, ...(text ? { q: text } : {}), cursor: c.u, ...(first ? { counts: "true" } : {}) })}`);
    if (!r.ok) return apiError(r, "Listing tasks");
    const data = r.data as { tasks?: TaskRow[]; nextCursor?: string | null; hasMore?: boolean; total?: number; counts?: TaskFacets };
    const items = (data.tasks ?? []).map(summarize);
    const next = data.hasMore && data.nextCursor ? encodeCursor({ u: data.nextCursor }) : null;
    return ok(`${data.counts ? `${taskCountsLine(data.counts)}\n` : ""}${(data.tasks ?? []).map(taskLine).join("\n") || "No tasks match."}${next ? `\n(more: cursor ${next})` : ""}`,
      { items, next_cursor: next, ...(data.counts ? { total: data.counts.total, counts: countsOut(data.counts) } : {}) });
  });

  tool("tasks", "polpo_task_get", {
    title: "Get a task",
    description: "One task in full: description, status, agent, why it failed (the labelled reason; whether it was retried), the tasks it depends on "
      + "with their status, retries, result (exit code, duration, assessment), outcomes, where and with what each run executed, timestamps and the "
      + "last entries of its activity. Use polpo_task_logs for more activity; polpo_task_show for its card.",
    inputSchema: {
      id: z.string().min(1).describe("The task's id (polpo_tasks_list)"),
      activity: z.number().int().min(0).max(50).optional().describe("How many recent activity entries to include (default 10, 0 for none)"),
    },
    outputSchema: {
      task: looseObject,
      failure: failureShape.optional(),
      not_reached: notReachedShape.optional(),
      rate_limit: rateLimitShape.optional(),
      queue: queueShape.optional(),
      dependencies: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() }).passthrough()).optional()
        .describe("The tasks it depends on (their results reach its prompt; it reads them in full with task_result / dependency_results)"),
      runs: z.array(looseObject).describe("Where and with what each run executed: engine (polpo, claude-code, codex, opencode), model, auth kind, computer (id, kind, provider, VM id), sandbox, egress, session (resumed, bootstrapMs), cost (harnessUsd, modelUsd, tokens), budgetUsd, status, duration; newest last"),
      cost: looseObject.optional().describe("What every run cost in all (first run, retries, continuations, directions): usd, harnessUsd, modelUsd, tokens, runs, lastRunUsd, byEngine, perRun (each run's usd, tokens, engine, model, duration, status; oldest first), partial (older runs dropped), recoveredUsd"),
      timing: timingShape.optional(),
      recent_activity: z.array(looseObject).optional() },
    annotations: READ,
  }, async ({ id, activity }) => {
    const loaded = await loadTask(deps, id);
    if (!loaded.ok) return loaded.status === 404 ? notFound(id) : apiError(loaded, `Reading task ${id}`);
    const t = loaded.task;
    const n = activity ?? 10;
    let recent: Array<Record<string, unknown>> = [];
    if (n > 0) {
      const a = await apiGet(deps, `/agents/processes/${enc(id)}/activity`);
      if (a.ok && Array.isArray(a.data)) recent = (a.data as Array<Record<string, unknown>>).slice(-n);
    }
    const res = t.result;
    const failure = failureOf(t);
    const skip = notReachedOf(t);
    // every run's total: the API's (it recovers runs dropped past the latest 20), else from the runs
    const cost: TaskCost = t.cost && "perRun" in t.cost ? t.cost : computeTaskCost(t);
    let dependencies: Array<{ id: string; title: string; status: string; failure?: TaskFailure }> = [];
    if (t.dependsOn?.length) {
      const all = await apiGet(deps, "/tasks?slim=true");
      const rows = all.ok && Array.isArray(all.data) ? (all.data as TaskRow[]) : [];
      dependencies = t.dependsOn.map((d) => {
        const found = rows.find((x) => x.id === d) ?? rows.find((x) => x.title === d && (t.missionId ? x.missionId === t.missionId : x.group === t.group));
        return found ? { id: found.id, title: found.title, status: taskStatusText(found), ...(found.failure ? { failure: found.failure } : {}) } : { id: d, title: d, status: "missing" };
      });
    }
    const lines = [
      `${t.id} [${skip ? "not reached" : t.status}${t.phase && !skip ? `/${t.phase}` : ""}] ${t.title}`,
      ...(skip ? [`${taskSkipLabel(skip)}${skip.answer ? ` (answer: ${skip.answer})` : ""}: closed without running (status done, but no work was done)`] : []),
      `agent: ${t.assignTo ?? "-"}${t.group ? ` · group: ${t.group}` : ""}${t.missionId ? ` · mission: ${t.missionId}` : ""}`,
      `retries: ${t.retries ?? 0}/${t.maxRetries ?? "-"}${t.sideEffects ? " · side effects" : ""}`,
      ...(dependencies.length ? [`depends on: ${dependencies.map((d) => `${d.id} [${d.status}] ${short(d.title, 60)}`).join(", ")}`] : []),
      ...(failure ? [`failed: ${describeTaskFailure(failure)}`] : []),
      ...(rateLimitText(t) ? [`${rateLimitText(t)}${t.rateLimit!.message ? ` — ${short(t.rateLimit!.message, 300)}` : ""}`] : []),
      ...(queueText(t) ? [`${queueText(t)} — it starts by itself when a slot frees`] : []),
      ...(cancellationText(t) ? [`${cancellationText(t)} · polpo_task_retry runs it again`] : []),
      ...(t.requestedBy ? [`for: ${t.requestedBy}`] : []),
      ...(t.origin ? [`started by trigger ${t.origin.triggerName ?? t.origin.triggerId} [${t.origin.triggerId}], delivery ${t.origin.deliveryId} (polpo_trigger_deliveries)`] : []),
      ...(t.toolScope ? [`tools: ${describeTaskToolScope(t.toolScope)}${t.toolScopeStale?.length ? ` · stale: ${t.toolScopeStale.join("; ")}` : ""}`] : []),
      ...(t.sandbox?.computer ? [`computer: ${t.sandbox.computer} (chosen for this task)`] : []),
      engineOverrideLine(t.engineOverride),
      ...outputStorageLine((t as { outputStorageEffective?: { storage: string; source: string; problem?: string } }).outputStorageEffective),
      `created ${t.createdAt ?? "?"} · updated ${t.updatedAt ?? "?"}`,
      `time: ${describeTaskTiming(timingOf(t))}`,
      "",
      short(t.description, 2000),
      ...(res ? ["", `result: exit ${res.exitCode ?? "?"}${res.duration !== undefined ? `, ${Math.round(res.duration / 1000)} s` : ""}`
        + `${res.assessment ? ` · assessment: ${res.assessment.passed ? "passed" : "not passed"}${res.assessment.globalScore !== undefined ? ` (${res.assessment.globalScore})` : ""}` : ""}`,
      ...(res.assessment?.feedback ? [`feedback: ${short(res.assessment.feedback, 600)}`] : []),
      ...(res.stdout ? [`output: ${short(res.stdout, 1500)}`] : [])] : []),
      ...(t.approvals?.length ? ["", "approval gates (the latest resolution and its note reach the tasks that depend on it):",
        ...t.approvals.map((a) => `- ${a.gateName}: ${a.status}${a.resolvedBy ? ` by ${a.resolvedBy}` : ""}${a.resolvedAt ? ` at ${a.resolvedAt}` : ""}${a.note ? ` — note: ${short(a.note, 1500)}` : ""}`)] : []),
      ...(t.outcomes?.length ? ["", "outcomes:", ...t.outcomes.map((o) => `- ${o.type ?? "?"}: ${o.label ?? ""} ${o.path ?? o.url ?? short(o.text, 120)}`)] : []),
      ...(t.runs?.length ? ["", describeTaskCost(cost), "", "runs (where and with what):", ...t.runs.map((r) => `- ${describeTaskRun(r)}`)] : []),
      ...(recent.length ? ["", "recent activity:", ...recent.map(activityLine)] : []),
    ];
    return ok(lines.join("\n"), {
      task: t as Record<string, unknown>,
      ...(failure ? { failure } : {}),
      ...(skip ? { not_reached: skip } : {}),
      ...(rateLimitWaiting(t) ? { rate_limit: t.rateLimit } : {}),
      ...(queueText(t) ? { queue: t.queue } : {}),
      ...(t.status === "cancelled" && t.cancellation ? { cancellation: t.cancellation } : {}),
      ...(dependencies.length ? { dependencies } : {}),
      runs: (t.runs ?? []) as unknown as Array<Record<string, unknown>>,
      ...(t.runs?.length ? { cost: cost as unknown as Record<string, unknown> } : {}),
      timing: timingOf(t) as unknown as Record<string, unknown>,
      ...(n > 0 ? { recent_activity: recent } : {}),
    });
  });

  tool("tasks", "polpo_task_create", {
    title: "Create a task",
    description: "Give an agent a task: it runs on its own and is assessed when done (follow it with polpo_task_wait or polpo_task_get). "
      + "Each call creates a new task; a task with the same title among active ones is refused. For several related tasks, prefer polpo_mission_create.",
    inputSchema: {
      title: z.string().min(1).describe("Short title, unique among active tasks"),
      description: z.string().min(1).describe("What to do and what a good result looks like"),
      assignTo: z.string().min(1).describe("The agent that does it (polpo_agents_list)"),
      dependsOn: z.array(z.string()).optional().describe("Ids of tasks that must finish first"),
      group: z.string().optional().describe("A group name to keep related tasks together"),
      expectations: z.array(z.record(z.string(), z.unknown())).optional()
        .describe("How the result is checked, e.g. [{ type: 'llm_review', criteria: '…' }], [{ type: 'file_exists', paths: ['out.md'] }], [{ type: 'test', command: 'npm test' }]"),
      max_retries: z.number().int().min(0).max(10).optional().describe("Retries after a failure (default the project's setting)"),
      max_duration_minutes: z.number().positive().max(24 * 60).optional().describe("Stop it after this many minutes"),
      side_effects: z.boolean().optional().describe("true if it does something irreversible (sends, pays, deletes): it is then never retried automatically"),
      draft: z.boolean().optional().describe("true to create it without starting it (polpo_task_update with start: true starts it)"),
      computer: computerInput,
      ...machineInput,
      ...engineOverrideInput,
      ...toolScopeInput,
      output_storage: outputStorageInput,
    },
    outputSchema: { task: looseObject },
    annotations: WRITE,
  }, async ({ max_retries, max_duration_minutes, side_effects, computer, sandbox_provider, egress, egress_scope, effort, model, profile, next_run_profile, connectors, connector_tools, allowed_tools, output_storage, ...rest }) => {
    const engineOverride = engineOverrideFromArgs({ effort, model, profile, next_run_profile });
    const toolScope = toolScopeFromArgs({ connectors, connector_tools, allowed_tools });
    const machine = machineFromArgs({ sandbox_provider, egress, egress_scope });
    const sandbox = computer || Object.keys(machine).length ? { ...(sandboxFromArgs(computer) ?? {}), ...machine } : undefined;
    const missing = await unknownAgents(deps, [rest.assignTo]);
    if (missing) return fail(missing);
    const r = await apiSend(deps, "POST", "/tasks", {
      ...rest,
      ...(max_retries !== undefined ? { maxRetries: max_retries } : {}),
      ...(max_duration_minutes !== undefined ? { maxDuration: Math.round(max_duration_minutes * 60_000) } : {}),
      ...(side_effects !== undefined ? { sideEffects: side_effects } : {}),
      ...(toolScope ? { toolScope } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(engineOverride ? { engineOverride } : {}),
      ...(outputStorageValue(output_storage) ? { outputStorage: outputStorageValue(output_storage) } : {}),
    });
    if (!r.ok) {
      if (r.code === "INVALID_TOOL_SCOPE") return apiError(r, "Creating the task", TOOL_SCOPE_HINT);
      if (r.code === "INVALID_COMPUTER") return apiError(r, "Creating the task", COMPUTER_HINT);
      if (r.code === "INVALID_ENGINE_OVERRIDE") return apiError(r, "Creating the task", ENGINE_OVERRIDE_HINT);
      if (r.status === 409) return fail(`${r.error}: give it another title, or use the existing task (polpo_tasks_list with text).`);
      if (r.code === "UNKNOWN_DEPENDENCY") return apiError(r, "Creating the task", "Find the ids with polpo_tasks_list; a task waits for every task in dependsOn.");
      if (/agent/i.test(r.error)) return apiError(r, "Creating the task", "Check the agent's name with polpo_agents_list.");
      return apiError(r, "Creating the task");
    }
    const t = r.data as FullTask;
    return ok(`Created task ${t.id} [${t.status}] ${t.title} → ${t.assignTo}${t.sandbox?.computer ? ` on ${t.sandbox.computer}` : ""}${t.engineOverride ? ` (engine override: ${describeTaskEngineOverride(t.engineOverride)})` : ""}${t.toolScope ? ` (tools ${describeTaskToolScope(t.toolScope)})` : ""}. Follow it with polpo_task_wait.`, { task: r.data as Record<string, unknown> });
  });

  tool("tasks", "polpo_task_update", {
    title: "Update a task",
    description: "Change a task's description, agent, retries, side-effects flag, computer (default_computer goes back to the agent's default; computer \"ephemeral\" with sandbox_provider \"daytona\": a machine made for each run and deleted after it, egress and egress_scope for its egress proxy), engine override (effort and/or model for this task only; inherit_engine goes back to the agent's) or tool scope (connectors, connector_tools, allowed_tools; inherit_tools drops it), or start a draft. Only the fields given change; "
      + "the result lists what changed. A running task keeps its current run: use polpo_task_direct to steer it.",
    inputSchema: {
      id: z.string().min(1).describe("The task's id"),
      description: z.string().min(1).optional().describe("The new description"),
      assignTo: z.string().min(1).optional().describe("Another agent (polpo_agents_list)"),
      max_retries: z.number().int().min(0).max(10).optional().describe("Retries after a failure"),
      side_effects: z.boolean().optional().describe("Whether it does something irreversible"),
      start: z.boolean().optional().describe("true to start a draft task (it becomes pending)"),
      computer: computerInput,
      default_computer: z.boolean().optional().describe("true to drop the task's own computer: it runs on its agent's default computer again"),
      ...machineInput,
      ...engineOverrideInput,
      inherit_engine: z.boolean().optional().describe("true to drop the task's engine override (profile, effort, model): its runs use the agent's engine again"),
      ...toolScopeInput,
      inherit_tools: z.boolean().optional().describe("true to drop the task's tool scope: it uses everything its agent has again"),
      output_storage: outputStorageInput,
    },
    outputSchema: { task: looseObject, changed: z.array(z.string()) },
    annotations: UPDATE,
  }, async ({ id, description, assignTo, max_retries, side_effects, start, computer, default_computer, sandbox_provider, egress, egress_scope, effort, model, profile, next_run_profile, inherit_engine, connectors, connector_tools, allowed_tools, inherit_tools, output_storage }) => {
    const sandbox = default_computer ? null : sandboxFromArgs(computer);
    const machine = machineFromArgs({ sandbox_provider, egress, egress_scope });
    // any of connectors / connector_tools / allowed_tools replaces the task's whole tool scope
    const toolScope = inherit_tools ? null : toolScopeFromArgs({ connectors, connector_tools, allowed_tools });
    const before = await loadTask(deps, id);
    if (!before.ok) return before.status === 404 ? notFound(id) : apiError(before, `Reading task ${id}`);
    if (start && before.task.status !== "draft") return fail(`Task ${id} is ${before.task.status}, not a draft: only drafts can be started (polpo_task_retry runs a failed one again).`);
    const body = {
      ...(description !== undefined ? { description } : {}),
      ...(assignTo !== undefined ? { assignTo } : {}),
      ...(max_retries !== undefined ? { maxRetries: max_retries } : {}),
      ...(side_effects !== undefined ? { sideEffects: side_effects } : {}),
      ...(start ? { status: "pending" } : {}),
      ...(toolScope !== undefined ? { toolScope } : {}),
      // only the computer changes: the task's other sandbox settings stay
      // the machine arguments set only what they give, on top of that
      ...(sandbox !== undefined || Object.keys(machine).length
        ? { sandbox: withMachine(sandbox !== undefined ? withComputer(before.task.sandbox, sandbox?.computer) : before.task.sandbox ?? null, machine) }
        : {}),
      // effort / model change only what is given (the other stays); inherit_engine drops both
      ...(inherit_engine ? { engineOverride: null } : engineOverrideFromArgs({ effort, model, profile, next_run_profile }, before.task.engineOverride) ? { engineOverride: engineOverrideFromArgs({ effort, model, profile, next_run_profile }, before.task.engineOverride) } : {}),
      ...(output_storage !== undefined ? { outputStorage: outputStorageValue(output_storage) } : {}),
    };
    if (Object.keys(body).length === 0) return fail("Nothing to change: give at least one of description, assignTo, max_retries, side_effects, start, computer, default_computer, sandbox_provider, egress, egress_scope, profile, next_run_profile, effort, model, inherit_engine, connectors, connector_tools, allowed_tools, inherit_tools, output_storage.");
    const missing = await unknownAgents(deps, [assignTo]);
    if (missing) return fail(missing);
    const r = await apiSend(deps, "PATCH", `/tasks/${enc(id)}`, body);
    if (!r.ok) return apiError(r, `Updating task ${id}`, r.code === "INVALID_TOOL_SCOPE" ? TOOL_SCOPE_HINT : r.code === "INVALID_COMPUTER" ? COMPUTER_HINT : r.code === "INVALID_ENGINE_OVERRIDE" ? ENGINE_OVERRIDE_HINT : /agent/i.test(r.error) ? "Check the agent's name with polpo_agents_list." : undefined);
    const after = (r.data ?? {}) as FullTask;
    const fields: Array<[string, unknown, unknown]> = [
      ["description", before.task.description, after.description], ["assignTo", before.task.assignTo, after.assignTo],
      ["maxRetries", before.task.maxRetries, after.maxRetries], ["sideEffects", before.task.sideEffects, after.sideEffects],
      ["status", before.task.status, after.status],
    ];
    const changed = fields.filter(([, a, b]) => b !== undefined && JSON.stringify(a) !== JSON.stringify(b)).map(([k]) => k);
    if (toolScope !== undefined && JSON.stringify(before.task.toolScope ?? null) !== JSON.stringify(after.toolScope ?? null)) changed.push("toolScope");
    if (sandbox !== undefined && (before.task.sandbox?.computer ?? null) !== (after.sandbox?.computer ?? null)) changed.push("computer");
    for (const k of Object.keys(machine)) if (JSON.stringify(before.task.sandbox?.[k] ?? null) !== JSON.stringify(after.sandbox?.[k] ?? null)) changed.push(`sandbox.${k}`);
    if (JSON.stringify(before.task.engineOverride ?? null) !== JSON.stringify(after.engineOverride ?? null)) changed.push("engineOverride");
    if (output_storage !== undefined && ((before.task as { outputStorage?: string }).outputStorage ?? null) !== ((after as { outputStorage?: string }).outputStorage ?? null)) changed.push("outputStorage");
    return ok(changed.length ? `Updated ${id}: ${changed.join(", ")}.` : `Nothing changed on ${id} (the values were the same).`, { task: after as Record<string, unknown>, changed });
  });

  tool("tasks", "polpo_task_retry", {
    title: "Retry a task",
    description: "Run a failed or cancelled task again (it goes back to pending and an agent picks it up). Only failed or cancelled tasks "
      + "can be retried (a cancelled one is not counted as a retry; one of an aborted mission reopens the mission); "
      + "change the description or agent first with polpo_task_update if the failure needs it.",
    inputSchema: { id: z.string().min(1).describe("The failed or cancelled task's id") },
    outputSchema: { id: z.string(), status: z.string() },
    annotations: WRITE,
  }, async ({ id }) => {
    const t = await loadTask(deps, id);
    if (!t.ok) return t.status === 404 ? notFound(id) : apiError(t, `Reading task ${id}`);
    if (t.task.status !== "failed" && t.task.status !== "cancelled") return fail(`Task ${id} is ${t.task.status}: only failed or cancelled tasks can be retried${t.task.status === "in_progress" ? " (polpo_task_direct steers a running one)" : ""}.`);
    const r = await apiSend(deps, "POST", `/tasks/${enc(id)}/retry`);
    if (!r.ok) return apiError(r, `Retrying ${id}`);
    return ok(`Task ${id} is pending again: follow it with polpo_task_wait.`, { id, status: "pending" });
  });

  tool("tasks", "polpo_task_kill", {
    title: "Stop a task",
    description: "Stop a running or waiting task for good: its agent's run is ended and the task is cancelled (status cancelled, not failed: "
      + "it was stopped on purpose). Its waiting dependents (down the chain) are cancelled with it: the refusal without confirm lists "
      + "them, tell the person before confirming. cascade: false cancels only this task: its dependents stay pending until it is retried "
      + "and done, or their dependsOn points at another task (to replace one step of a chain). Who stopped it, when and the reason are "
      + "recorded. polpo_task_retry starts it over. Needs confirm: true after the person agreed.",
    inputSchema: {
      id: z.string().min(1).describe("The task's id"),
      reason: z.string().max(2000).optional().describe("Why it is stopped (recorded on the task)"),
      cascade: z.boolean().optional().describe("false: leave the tasks that depend on it pending instead of cancelling them (default true)"),
      confirm: confirmParam("stop the task"),
    },
    outputSchema: {
      id: z.string(), killed: z.boolean(), status: z.string().optional(), previous_status: z.string(),
      cascade: z.boolean().optional(),
      cascaded: z.array(z.object({ id: z.string(), title: z.string() })).optional().describe("Tasks cancelled with it"),
      waiting: z.array(z.object({ id: z.string(), title: z.string() })).optional().describe("cascade false: dependents left pending"),
    },
    annotations: DESTRUCTIVE,
  }, async ({ id, reason, cascade, confirm }) => {
    const t = await loadTask(deps, id);
    if (!t.ok) return t.status === 404 ? notFound(id) : apiError(t, `Reading task ${id}`);
    if (t.task.status === "done" || t.task.status === "failed" || t.task.status === "cancelled") return fail(`Task ${id} is already ${t.task.status}: there is nothing to stop.`);
    const refsText = (refs: Array<{ id: string; title: string }>) => refs.map((x) => `"${x.title}" (${x.id})`).join(", ");
    if (confirm !== true) {
      // the chain it takes with it: the person decides knowing it
      const all = await apiGet(deps, "/tasks?slim=true");
      const dependents = all.ok && Array.isArray(all.data) ? waitingDependents(all.data as TaskRow[], id) : [];
      const chain = !dependents.length ? "" : cascade === false
        ? ` Its dependents stay pending (cascade false): ${refsText(dependents)}.`
        : ` It also cancels the ${dependents.length} task${dependents.length === 1 ? "" : "s"} that depend on it: ${refsText(dependents)} (cascade: false keeps them pending).`;
      return fail(`Stopping "${t.task.title}" (${t.task.status}, ${t.task.assignTo}) ends its run and cancels it.${chain} Ask the person, then call again with confirm: true.`);
    }
    const r = await apiSend(deps, "POST", `/tasks/${enc(id)}/kill`, { ...(reason?.trim() ? { reason: reason.trim() } : {}), ...(cascade === false ? { cascade: false } : {}) });
    if (!r.ok) return apiError(r, `Stopping ${id}`);
    const k = (r.data ?? {}) as { cascade?: boolean; cascaded?: Array<{ id: string; title: string }>; waiting?: Array<{ id: string; title: string }> };
    const cascaded = k.cascaded ?? [];
    const waiting = k.waiting ?? [];
    const chain = cascaded.length ? ` Cancelled with it: ${refsText(cascaded)}.` : waiting.length ? ` Left pending (they wait for its retry, or for dependsOn to change): ${refsText(waiting)}.` : "";
    return ok(`Stopped task ${id} (was ${t.task.status}): it is cancelled, not failed.${chain}`, { id, killed: true, status: "cancelled", previous_status: t.task.status, cascade: k.cascade ?? cascade !== false, cascaded, waiting });
  });

  tool("tasks", "polpo_task_pause", {
    title: "Pause a task",
    description: "Pause a pending, assigned or running task until someone resumes it (polpo_task_resume): it is not scheduled, its mission stays "
      + "active without completing and tasks that depend on it wait. A running task's run is stopped but not failed: its session is kept and "
      + "resuming continues it where it was. Give the reason: it is recorded on the task with who paused it and when.",
    inputSchema: {
      id: z.string().min(1).describe("The task's id"),
      reason: z.string().max(2000).optional().describe("Why it is paused (shown on the task, and told to the agent when it resumes)"),
    },
    outputSchema: { id: z.string(), status: z.string(), previous_status: z.string(), stopped_run: z.boolean(), pause: pauseShape.optional() },
    annotations: WRITE,
  }, async ({ id, reason }) => {
    const t = await loadTask(deps, id);
    if (!t.ok) return t.status === 404 ? notFound(id) : apiError(t, `Reading task ${id}`);
    if (t.task.status === "paused") return fail(`Task ${id} is already paused${t.task.pause?.reason ? ` (${t.task.pause.reason})` : ""}: resume it with polpo_task_resume.`);
    if (!["pending", "assigned", "in_progress"].includes(t.task.status)) {
      return fail(`Task ${id} is ${t.task.status}: only pending, assigned or in-progress tasks can be paused${t.task.status === "failed" ? " (polpo_task_retry runs a failed one again)" : ""}.`);
    }
    const r = await apiSend(deps, "POST", `/tasks/${enc(id)}/pause`, { ...(reason?.trim() ? { reason: reason.trim() } : {}) });
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Pausing ${id}`);
    const task = ((r.data as { task?: FullTask } | undefined)?.task ?? {}) as FullTask;
    const stopped = !!task.pause?.runId;
    return ok(`Paused task ${id} (was ${t.task.status})${stopped ? ": its run was stopped and will continue where it was when resumed" : ""}. Resume it with polpo_task_resume.`,
      { id, status: "paused", previous_status: t.task.status, stopped_run: stopped, ...(task.pause ? { pause: task.pause } : {}) });
  });

  tool("tasks", "polpo_task_resume", {
    title: "Resume a task",
    description: "Resume a paused task: it is pending again and an agent picks it up. If its pause stopped a run, the run continues where it was "
      + "(same session), and the agent is told it was paused and resumed, with your message if you give one.",
    inputSchema: {
      id: z.string().min(1).describe("The paused task's id"),
      message: z.string().max(2000).optional().describe("Something to tell the agent as it resumes (e.g. what changed meanwhile)"),
    },
    outputSchema: { id: z.string(), status: z.string(), continued: z.boolean() },
    annotations: WRITE,
  }, async ({ id, message }) => {
    const t = await loadTask(deps, id);
    if (!t.ok) return t.status === 404 ? notFound(id) : apiError(t, `Reading task ${id}`);
    if (t.task.status !== "paused") return fail(`Task ${id} is ${t.task.status}, not paused: there is nothing to resume${t.task.status === "failed" ? " (polpo_task_retry runs a failed one again)" : ""}.`);
    const r = await apiSend(deps, "POST", `/tasks/${enc(id)}/resume`, { ...(message?.trim() ? { message: message.trim() } : {}) });
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Resuming ${id}`);
    const continued = !!(r.data as { continued?: boolean } | undefined)?.continued;
    return ok(`Resumed task ${id}: it is pending again${continued ? " and its stopped run continues where it was" : ""}. Follow it with polpo_task_wait.`,
      { id, status: "pending", continued });
  });

  tool("tasks", "polpo_task_delete", {
    title: "Delete a task",
    description: "Delete a task and its record (result, activity) for good. A running task must be stopped first (polpo_task_kill). "
      + "It cannot be undone. Needs confirm: true after the person agreed.",
    inputSchema: {
      id: z.string().min(1).describe("The task's id"),
      confirm: confirmParam("delete the task"),
    },
    outputSchema: { deleted: z.string() },
    annotations: DESTRUCTIVE,
  }, async ({ id, confirm }) => {
    const t = await loadTask(deps, id);
    if (!t.ok) return t.status === 404 ? notFound(id) : apiError(t, `Reading task ${id}`);
    if (["assigned", "in_progress", "review"].includes(t.task.status)) {
      return fail(`Task ${id} is ${t.task.status}: stop it first with polpo_task_kill (confirm: true), then delete it.`);
    }
    if (confirm !== true) return fail(`Deleting "${t.task.title}" (${t.task.status}, ${t.task.assignTo}) removes it and its result for good: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/tasks/${enc(id)}`);
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Deleting ${id}`);
    return ok(`Deleted task ${id} ("${t.task.title}").`, { deleted: id });
  });

  tool("tasks", "polpo_task_direct", {
    title: "Send a direction to a task",
    description: "Tell a task's agent something: steer a running task (it reads it at its next step), add a follow-up, or continue a finished one "
      + "with a new instruction. mode auto picks the right one from the task's state.",
    inputSchema: {
      id: z.string().min(1).describe("The task's id"),
      message: z.string().min(1).max(8000).describe("The direction, as you would tell the agent"),
      mode: z.enum(["auto", "steer", "follow_up", "continue"]).optional().describe("auto (default), steer a running task, follow_up after the current step, continue a finished task"),
      confirm_side_effects: z.boolean().optional().describe("For a task with side effects: true to allow continuing it, after the person agreed"),
    },
    outputSchema: {
      action: z.string(), direction: looseObject,
      reopened_mission: z.object({ id: z.string(), name: z.string(), previous_status: z.string() }).optional(),
    },
    annotations: WRITE,
  }, async ({ id, message, mode, confirm_side_effects }) => {
    const r = await apiSend(deps, "POST", `/tasks/${enc(id)}/directions`, { message, mode: mode ?? "auto", ...(confirm_side_effects !== undefined ? { confirmSideEffects: confirm_side_effects } : {}) });
    if (!r.ok) {
      if (r.status === 404) return notFound(id);
      if (r.status === 409) return fail(`The task cannot take this direction now: ${r.error}.${/side.?effect/i.test(r.error) ? " Ask the person, then call again with confirm_side_effects: true." : " Check its status with polpo_task_get."}`);
      return apiError(r, `Sending the direction to ${id}`);
    }
    const d = r.data as { action: string; direction: Record<string, unknown>; reopenedMission?: { id: string; name: string; prevStatus: string } };
    const reopened = d.reopenedMission;
    return ok(
      `Direction sent to ${id} (${d.action}).`
        + (reopened ? ` Its mission "${reopened.name}" was ${reopened.prevStatus} and is active again while the task runs: it closes again when its tasks end.` : ""),
      {
        action: d.action, direction: d.direction,
        ...(reopened ? { reopened_mission: { id: reopened.id, name: reopened.name, previous_status: reopened.prevStatus } } : {}),
      },
    );
  });

  tool("tasks", "polpo_task_wait", {
    title: "Wait for a task",
    description: `Wait until a task reaches one of the given statuses (default: done, failed, review or awaiting_approval) or the timeout passes `
      + `(at most ${MAX_WAIT_SECONDS} s), then return its state. If it timed out, call again to keep waiting. Sends progress notifications when the client asks.`,
    inputSchema: {
      id: z.string().min(1).describe("The task's id"),
      until: z.array(z.enum(TASK_STATUSES)).min(1).optional().describe("Statuses to wait for (default done, failed, cancelled, review, awaiting_approval, paused)"),
      timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional().describe(`How long to wait at most (default 30, max ${MAX_WAIT_SECONDS})`),
    },
    outputSchema: { task: taskSummary, reached: z.boolean(), timed_out: z.boolean(), waited_seconds: z.number() },
    annotations: READ,
  }, async ({ id, until, timeout_seconds }, extra) => {
    const targets = new Set<string>(until ?? SETTLED);
    const timeout = (timeout_seconds ?? 30) * 1000;
    const started = Date.now();
    const interval = deps.pollIntervalMs ?? 1000;
    let last: string | undefined;
    for (;;) {
      const t = await loadTask(deps, id);
      if (!t.ok) return t.status === 404 ? notFound(id) : apiError(t, `Reading task ${id}`);
      const s = t.task.status;
      const waited = Math.round((Date.now() - started) / 100) / 10;
      if (s !== last) { await progress(extra, waited, timeout / 1000, `${id}: ${s}`); last = s; }
      const reached = targets.has(s);
      if (reached || Date.now() - started >= timeout || extra.signal.aborted) {
        const out = { task: summarize(t.task), reached, timed_out: !reached, waited_seconds: waited };
        return ok(reached
          ? `Task ${id} is ${s} (after ${waited} s).${s === "failed" ? " polpo_task_get shows why; polpo_task_retry runs it again." : ""}`
          : `Task ${id} is still ${s} after ${waited} s: call polpo_task_wait again to keep waiting.`, out);
      }
      await sleep(Math.min(interval, Math.max(0, timeout - (Date.now() - started))), extra.signal);
    }
  });

  tool("tasks", "polpo_task_logs", {
    title: "Read a task's activity",
    description: "The activity of a task's runs (what its agent did: messages, tool calls, results, usage), newest last, for Polpo's engine and "
      + "agent harnesses (Claude Code, Codex, OpenCode: their Polpo tools are marked host: true). Returns the latest entries; page backwards to older ones "
      + "with cursor. `runs` says where and with what each run executed.",
    inputSchema: {
      id: z.string().min(1).describe("The task's id"),
      limit: limitParam(30, 200),
      cursor: cursorParam(),
    },
    outputSchema: { ...pageOutput(looseObject), runs: z.array(looseObject).optional() },
    annotations: READ,
  }, async ({ id, limit, cursor }) => {
    const c = decodeCursor(cursor);
    if (!c) return fail(BAD_CURSOR);
    const [r, t] = await Promise.all([apiGet(deps, `/agents/processes/${enc(id)}/activity`), loadTask(deps, id)]);
    if (!r.ok) return apiError(r, `Reading the activity of ${id}`);
    const all = (Array.isArray(r.data) ? r.data : []) as Array<Record<string, unknown>>;
    const runs = t.ok ? (t.task.runs ?? []) : [];
    const runsOut = runs.length ? { runs: runs as unknown as Array<Record<string, unknown>> } : {};
    const runLines = runs.length ? `\n\nruns:\n${runs.map((x) => `- ${describeTaskRun(x)}`).join("\n")}` : "";
    if (all.length === 0) {
      if (!t.ok && t.status === 404) return notFound(id);
      return ok(`No activity yet for ${id}.${runLines}`, { items: [], next_cursor: null, total: 0, ...runsOut });
    }
    const n = limit ?? 30;
    // cursor.o = how many of the newest entries were already returned
    const skip = c.o ?? 0;
    const end = Math.max(0, all.length - skip);
    const start = Math.max(0, end - n);
    const items = all.slice(start, end);
    const next = start > 0 ? encodeCursor({ o: all.length - start }) : null;
    return ok(`${items.map(activityLine).join("\n")}${next ? `\n(older entries: cursor ${next})` : ""}${skip === 0 ? runLines : ""}`, { items, next_cursor: next, total: all.length, ...runsOut });
  });
}

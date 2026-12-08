import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { CreateTaskSchema, UpdateTaskSchema } from "../schemas.js";
import { createHash } from "node:crypto";
import { buildETag, buildWeakETag, contentFingerprint, handleConditional } from "../etag.js";
import { compareKeys, decodeCursor, encodeCursor } from "../pagination.js";
import { summarizeTaskRun } from "@polpo-ai/core/run-context";
import { taskFailure } from "@polpo-ai/core/task-failure";
import { taskSkip } from "@polpo-ai/core/task-skip";
import { computeTaskFacets, parseGroupParam, parseListParam, taskMatchesFilter, type TaskFacets, type TaskListFilter } from "@polpo-ai/core/task-facets";
import { parseSince } from "@polpo-ai/core/iso-duration";
import { MAX_TASKS_PAGE, taskStampOf } from "@polpo-ai/core/task-store";
import { computeTaskCost, summarizeTaskCost, taskMayHaveDroppedRuns } from "@polpo-ai/core/task-cost";
import { computeTaskTiming } from "@polpo-ai/core/task-timing";

/** Lists carry an ETag, so they only hold timings that no longer change (ended tasks);
 *  an unfinished task's timing grows with the clock: clients compute it (computeTaskTiming) or read GET /tasks/{id}. */
function listTiming(t: any): { timing?: ReturnType<typeof computeTaskTiming> } {
  const timing = computeTaskTiming(t);
  return timing.finished ? { timing } : {};
}
import { activeExternalRun, claimView } from "@polpo-ai/core/external-agents";

// ── Route definitions ─────────────────────────────────────────────────

const listTasksRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Tasks"],
  summary: "List tasks",
  request: {
    query: z.object({
      status: z.string().optional().openapi({ description: "Only tasks in this status; several comma-separated (`pending,assigned`) match any of them. `failed` is a real execution error; `cancelled` a task stopped on purpose (killed, its mission aborted, or a dependency cancelled)." }),
      group: z.string().optional().openapi({ description: "Only tasks of this group (a mission's tasks are grouped by its name); several comma-separated match any of them. The whole value always matches as one group too, so a mission name holding commas works as is. For one mission's tasks prefer `missionId`." }),
      missionId: z.string().optional().openapi({ description: "Only the tasks of this mission (its id, exact match). Preferred over `group` for a mission's tasks: a mission's name may change or hold commas, its id does not." }),
      assignTo: z.string().optional().openapi({ description: "Only tasks assigned to this agent; several comma-separated match any of them." }),
      notReached: z.union([z.literal("true"), z.literal("false")]).optional().openapi({
        description: "`true`: only the tasks a decision node left out (done without running); `false`: none of them (with `status=done`: the done tasks that really ran).",
      }),
      createdSince: z.string().optional().openapi({
        description: "Only tasks created at or after this time: an ISO date/time or a duration back from now (`24h`, `7d`). 400 INVALID_SINCE otherwise.",
      }),
      createdBefore: z.string().optional().openapi({
        description: "Only tasks created strictly before this time (a closed window's end): an ISO date/time or a duration back from now. 400 INVALID_SINCE otherwise.",
      }),
      updatedBefore: z.string().optional().openapi({
        description: "Only tasks updated strictly before this time (a closed window's end, e.g. yesterday: `updatedSince` = yesterday's midnight, `updatedBefore` = today's): an ISO date/time or a duration back from now. 400 INVALID_SINCE otherwise.",
      }),
      counts: z.union([z.literal("true"), z.literal("false")]).optional().openapi({
        description: "Paged mode only. If `true`, the page also carries `total` (every task matching the filters, not just this page) and `counts`: "
          + "aggregates of every task matching the filters, computed server side (SQL GROUP BY) — `{ total, byStatus, notReached, byGroup, byAssignTo, buckets }`. "
          + "`byStatus`, `notReached`, `byGroup` (\"\" = no group), `byAssignTo` and `buckets` (one `{ status, group, assignTo, notReached, count }` per combination: "
          + "any grouping is a sum over them) leave the status filters (`status`, `notReached`) out, so a status tab bar shows what each tab would list; "
          + "`total` applies every filter. `byStatus.done` includes the not-reached tasks. Ask for it with the first page only.",
      }),
      summary: z.union([z.literal("true"), z.literal("false")]).optional().openapi({
        description: "If `true`, returns a slim projection: drops `outcomes`, `result.stdout/stderr` (keeps `result.assessment`; a failed task gets `failure`: its reason in a line, `retryable`, `kind`), `expectations` (replaced by `expectationsCount`), `metrics`, `maxRetries`, `runs` (replaced by `lastRun`: engine, model, computer of the latest run, and `cost`: the total of every run `{ usd, tokens, runs, partial? }`), and truncates `description` to 200 chars. Default `false` (the full record, for backwards compat). The web UI Tasks page and other bandwidth-sensitive clients (mobile) opt in. Bandwidth-sensitive clients (mobile) should opt in.",
      }),
      // `slim` is an alias for `summary` — the web UI uses `slim=true`
      // by convention (matches `/agents?slim=true`). Either flag triggers
      // the same projection; kept distinct so docs can keep both names.
      slim: z.union([z.literal("true"), z.literal("false")]).optional().openapi({
        description: "Alias for `summary=true`. Returns the slim projection (id, title, status, phase, assignTo, group, missionId, dependsOn, retries, timestamps, optional slim assessment, descriptionPreview, lastRun, cost (every run's total), timing (workMs: the runs' working time; totalMs: creation → end, queue, waits and pauses included; waitMs), failure, notReached (a decision node left it out: done without running), toolScope, priority, expectationsCount, pause, rateLimit: a pending task waiting out a provider's rate limit, with `retryAt`, cancellation: a cancelled task's who/when/why, externalClaim: an external agent's task an outside worker claimed: worker, claimedAt, heartbeatAt, ageMs).",
      }),
      // Cursor pagination. Activating `limit` or `cursor` switches the
      // response envelope from `{ tasks: Task[] }` to
      // `{ tasks, nextCursor, hasMore }`.
      limit: z.string().optional().openapi({
        description: `Page size (default 50, max ${MAX_TASKS_PAGE}). Presence triggers the paginated response shape \`{ tasks, nextCursor, hasMore }\`.`,
      }),
      cursor: z.string().optional().openapi({
        description: "Opaque cursor from a previous page's `nextCursor` (the last task's updatedAt and id, so tasks sharing a timestamp are never skipped; with `q`, the position in the ranked results). A bare ISO timestamp (the older cursor form) is still accepted. 400 INVALID_CURSOR when it is neither.",
      }),
      q: z.string().optional().openapi({
        description: "Full-text search across task title and description. Uses SQLite FTS5 (PostgreSQL: the `search` tsvector) with prefix matching. When set, results are ranked by relevance and paged by the `nextCursor` of the search.",
      }),
      updatedSince: z.string().optional().openapi({
        description: "Only tasks updated at or after this time: an ISO date/time (`2026-11-21T08:00:00Z`) or a duration back from now (`30m`, `24h`, `7d`, `2w`, `PT24H`). 400 INVALID_SINCE otherwise.",
      }),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "List of tasks. Returns `{ tasks, nextCursor, hasMore }` (plus `total` and `counts` with `counts=true`) when `limit`/`cursor`/`q` is set, otherwise `Task[]` for backwards compat.",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "`updatedSince` / `createdSince` / `updatedBefore` / `createdBefore` is neither an ISO date/time nor a duration (INVALID_SINCE), or `cursor` is not one (INVALID_CURSOR)",
    },
    304: {
      description: "Not modified — client has the current list per ETag",
    },
  },
});

const getTaskRoute = createRoute({
  method: "get",
  path: "/{taskId}",
  tags: ["Tasks"],
  summary: "Get task",
  request: {
    params: z.object({ taskId: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Task details. `runs`: where and with what each run executed (engine polpo / claude-code / codex / opencode, model, auth kind, "
        + "computer, sandbox, egress, harness session, cost, budget, status, duration), newest last. `result.stderr` of a failed task is its "
        + "labelled reason (a harness error says what to change); `result.retryable: false`: it was not retried automatically "
        + "(model not enabled for the account, credentials refused). `failure` sums it up: `{ reason, retryable, kind }` "
        + "(kind: model_access, auth, budget, killed, assessment, error). `cost`: what every run of the task cost in all "
        + "(first run, retries, continuations, directions): `{ usd, harnessUsd, modelUsd, tokens, runs, lastRunUsd, byEngine, perRun, partial, recoveredUsd? }` "
        + "— `partial: true` when older runs were dropped (a task keeps its latest 20) and could not be recovered from the usage records. "
        + "`approvals`: the approval gates the task met, oldest first: `{ requestId, gateId, gateName, status (pending, approved, rejected, timeout), note?, resolvedBy?, requestedAt, resolvedAt? }` "
        + "— the latest resolution and its note also reach the prompt of every task that depends on it. "
        + "`notReached`: a mission decision node took another branch, so the task was closed (status `done`) without running: "
        + "`{ reason: \"decision\", node, branch, answer?, confidence?, decidedBy?, at? }` (also in `result.skipped`; tasks skipped before that field existed are recognised from their result text).",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Task not found",
    },
  },
});

const createTaskRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Tasks"],
  summary: "Create task",
  request: {
    body: { content: { "application/json": { schema: CreateTaskSchema } } },
  },
  responses: {
    201: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Task created",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "dependsOn names a task that does not exist (UNKNOWN_DEPENDENCY), toolScope asks for a connector or tool the agent does not have (INVALID_TOOL_SCOPE), sandbox.computer is not one of the agent's computers (INVALID_COMPUTER), or engineOverride sets an effort or model the agent's engine does not accept (INVALID_ENGINE_OVERRIDE)",
    },
    409: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "A task with this title already exists among active tasks",
    },
  },
});

const updateTaskRoute = createRoute({
  method: "patch",
  path: "/{taskId}",
  tags: ["Tasks"],
  summary: "Update task",
  request: {
    params: z.object({ taskId: z.string() }),
    body: { content: { "application/json": { schema: UpdateTaskSchema } } },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Task updated",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "toolScope asks for a connector or tool the agent does not have (INVALID_TOOL_SCOPE), sandbox.computer is not one of the agent's computers (INVALID_COMPUTER), or engineOverride sets an effort or model the agent's engine does not accept (INVALID_ENGINE_OVERRIDE)",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Task not found",
    },
  },
});

const deleteTaskRoute = createRoute({
  method: "delete",
  path: "/{taskId}",
  tags: ["Tasks"],
  summary: "Delete task",
  request: {
    params: z.object({ taskId: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ removed: z.boolean() }) }) } },
      description: "Task removed",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Task not found",
    },
  },
});

const retryTaskRoute = createRoute({
  method: "post",
  path: "/{taskId}/retry",
  tags: ["Tasks"],
  summary: "Retry task",
  description: "Run a failed or cancelled task again: back to pending. A cancelled task is not counted as a retry "
    + "(it did not fail); a cancelled task of an aborted mission reopens the mission. A paused task is not retried: "
    + "resume it (409 INVALID_STATE); any other status is refused the same way.",
  request: {
    params: z.object({ taskId: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ retried: z.boolean() }) }) } },
      description: "Task retried",
    },
    404: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } }, description: "Task not found" },
    409: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } }, description: "The task cannot be retried in its status (paused: resume it; pending, running, review, done)" },
  },
});

const killTaskRoute = createRoute({
  method: "post",
  path: "/{taskId}/kill",
  tags: ["Tasks"],
  summary: "Kill task",
  description: "Stop a task for good: its run is stopped and the task is `cancelled` (not `failed`: it was stopped on purpose). "
    + "Who cancelled it, when and the optional reason are recorded on the task (`cancellation`). Retry runs it again.\n\n"
    + "Its waiting dependents (pending or awaiting approval, down the dependency chain) are cancelled with it (cause `dependency`): "
    + "the answer lists them in `cascaded`. With `cascade: false` they are not cancelled: they stay pending (`waiting`) and run "
    + "once the task is retried and done, or once their `dependsOn` is pointed at another task (replacing one step of a chain).",
  request: {
    params: z.object({ taskId: z.string() }),
    body: {
      required: false,
      content: {
        "application/json": {
          schema: z.object({
            reason: z.string().trim().max(2_000).optional(),
            cascade: z.boolean().optional().describe("false: leave the dependents pending instead of cancelling them (default true)"),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            ok: z.boolean(),
            data: z.object({
              killed: z.boolean(),
              cascade: z.boolean().describe("Whether the dependents were cancelled with it"),
              cascaded: z.array(z.object({ id: z.string(), title: z.string() })).describe("Tasks cancelled with it (cause dependency)"),
              waiting: z.array(z.object({ id: z.string(), title: z.string() })).describe("cascade false: the dependents left pending"),
            }),
          }),
        },
      },
      description: "Task killed",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Task not found",
    },
  },
});

const ErrorSchema = z.object({ ok: z.boolean(), error: z.string(), code: z.string() });

const pauseTaskRoute = createRoute({
  method: "post",
  path: "/{taskId}/pause",
  tags: ["Tasks"],
  summary: "Pause task",
  description: "Pause a pending, assigned or in-progress task: it is not scheduled until resumed. A running task's run is stopped "
    + "(it ends as paused, not failed) and resuming continues it in the same session. Its mission stays active and does not "
    + "complete meanwhile; tasks that depend on it wait. The reason, who paused it and when are recorded on the task (`pause`).",
  request: {
    params: z.object({ taskId: z.string() }),
    body: { required: false, content: { "application/json": { schema: z.object({ reason: z.string().trim().max(2_000).optional() }) } } },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ paused: z.boolean(), task: z.any() }) }) } },
      description: "Task paused",
    },
    404: { content: { "application/json": { schema: ErrorSchema } }, description: "Task not found" },
    409: { content: { "application/json": { schema: ErrorSchema } }, description: "The task cannot be paused in its state (already paused, review, done, failed, draft, awaiting approval)" },
  },
});

const resumeTaskRoute = createRoute({
  method: "post",
  path: "/{taskId}/resume",
  tags: ["Tasks"],
  summary: "Resume task",
  description: "Resume a paused task: it is pending again. When its pause stopped a run, the next run continues it (same session and "
    + "transcript) and the agent is told it was paused, by whom and why, plus the optional message.",
  request: {
    params: z.object({ taskId: z.string() }),
    body: { required: false, content: { "application/json": { schema: z.object({ message: z.string().trim().max(2_000).optional() }) } } },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ resumed: z.boolean(), continued: z.boolean(), task: z.any(), direction: z.any().optional() }) }) } },
      description: "Task resumed (continued: its stopped run goes on as a continuation)",
    },
    404: { content: { "application/json": { schema: ErrorSchema } }, description: "Task not found" },
    409: { content: { "application/json": { schema: ErrorSchema } }, description: "The task is not paused, or its run is still stopping" },
  },
});

const autoResumeTaskRoute = createRoute({
  method: "put",
  path: "/{taskId}/auto-resume",
  tags: ["Tasks"],
  summary: "Set or clear a paused task's automatic resume",
  description: "A paused task resumes by itself at `at` (ISO): one timer, no polling. A pause made by a subscription usage rule keeps "
    + "its check (the account's usage is read again first: still over the threshold → moved to the next reset). `at: null` clears it.",
  request: {
    params: z.object({ taskId: z.string() }),
    body: { required: true, content: { "application/json": { schema: z.object({ at: z.string().nullable() }) } } },
  },
  responses: {
    200: { content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } }, description: "The task with its pause" },
    404: { content: { "application/json": { schema: ErrorSchema } }, description: "Task not found" },
    409: { content: { "application/json": { schema: ErrorSchema } }, description: "The task is not paused, or the time is not valid" },
  },
});

const TaskDirectionBodySchema = z.object({
  message: z.string().trim().min(1).max(8_000),
  mode: z.enum(["auto", "steer", "follow_up", "continue"]).default("auto"),
  confirmSideEffects: z.boolean().optional(),
});

const sendTaskDirectionRoute = createRoute({
  method: "post",
  path: "/{taskId}/directions",
  tags: ["Tasks"],
  summary: "Steer or continue a task",
  request: {
    params: z.object({ taskId: z.string() }),
    body: { content: { "application/json": { schema: TaskDirectionBodySchema } } },
  },
  responses: {
    202: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Direction queued for the active or next task runner",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Task not found",
    },
    409: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Task state does not permit this direction",
    },
  },
});

const listTaskDirectionsRoute = createRoute({
  method: "get",
  path: "/{taskId}/directions",
  tags: ["Tasks"],
  summary: "List task directions",
  request: { params: z.object({ taskId: z.string() }) },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.array(z.any()) }) } },
      description: "Direction history, including delivery status",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Task not found",
    },
  },
});

const reassessTaskRoute = createRoute({
  method: "post",
  path: "/{taskId}/reassess",
  tags: ["Tasks"],
  summary: "Re-run task assessment",
  request: {
    params: z.object({ taskId: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ reassessed: z.boolean() }) }) } },
      description: "Task reassessed",
    },
  },
});

const queueTaskRoute = createRoute({
  method: "post",
  path: "/{taskId}/queue",
  tags: ["Tasks"],
  summary: "Queue task",
  request: {
    params: z.object({ taskId: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ queued: z.boolean() }) }) } },
      description: "Task queued",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Task not found",
    },
  },
});

const forceFailTaskRoute = createRoute({
  method: "post",
  path: "/{taskId}/force-fail",
  tags: ["Tasks"],
  summary: "Force fail task",
  request: {
    params: z.object({ taskId: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ failed: z.boolean() }) }) } },
      description: "Task force-failed",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Task not found",
    },
  },
});

const bulkDeleteTasksRoute = createRoute({
  method: "delete",
  path: "/",
  tags: ["Tasks"],
  summary: "Bulk delete tasks",
  request: {
    query: z.object({
      status: z.string().optional(),
      group: z.string().optional(),
      all: z.string().optional(),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ deleted: z.number() }) }) } },
      description: "Tasks deleted",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "No filter specified",
    },
  },
});

// ── Route handlers ────────────────────────────────────────────────────

/**
 * Slim projection used by both the legacy list path and the paginated one.
 * Keeps the fields list rows actually render and drops the heavy tail
 * (outcomes, stdout/stderr, expectations, metrics). The full record is
 * still served by `GET /tasks/:id`.
 */
function projectSlim(t: any): any {
  const desc = typeof t.description === "string" ? t.description : "";
  const assess = t.result && typeof t.result === "object" ? t.result.assessment : null;
  const slimAssessment = assess && typeof assess === "object"
    ? {
        globalScore: assess.globalScore,
        passed: assess.passed,
        checksCount: Array.isArray(assess.checks) ? assess.checks.length : 0,
      }
    : null;
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    phase: t.phase,
    assignTo: t.assignTo,
    group: t.group,
    missionId: t.missionId,
    dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
    retries: t.retries ?? 0,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    descriptionPreview: desc.length > 200 ? desc.slice(0, 200) : desc,
    // what the list views sort and badge by (priority sort, the expectations count on cards)
    ...(t.priority !== undefined ? { priority: t.priority } : {}),
    expectationsCount: Array.isArray(t.expectations) ? t.expectations.length : 0,
    ...(slimAssessment ? { result: { assessment: slimAssessment } } : {}),
    // the engine profile its runs use (Task.engineOverride.profile): the list's profile badge before a run
    ...(t.engineOverride?.profile ? { engineProfile: t.engineOverride.profile } : {}),
    // where and with what the latest run executed (engine, model, computer): list badges
    ...(Array.isArray(t.runs) && t.runs.length ? { lastRun: summarizeTaskRun(t.runs[t.runs.length - 1]) } : {}),
    // what every run cost in all (not just the latest): list rows and board cards
    ...(Array.isArray(t.runs) && t.runs.length ? { cost: summarizeTaskCost(computeTaskCost(t)) } : {}),
    // how long it took: its runs' working time and creation → end (queue, waits and pauses included)
    ...listTiming(t),
    // why it failed, in a line (the labelled harness error, the assessment's verdict…)
    ...withFailure(t),
    // a decision node took another branch: done without running (shown "Not reached", not done)
    ...withNotReached(t),
    // its runs get only part of the agent's tools (a badge in lists)
    ...(t.toolScope ? { toolScope: t.toolScope } : {}),
    // paused: why, by whom, when (the paused badge in lists)
    ...(t.status === "paused" && t.pause ? { pause: t.pause } : {}),
    // waiting out a provider's rate limit: when it runs again (the "retry at" in lists)
    ...(t.status === "pending" && t.rateLimit ? { rateLimit: t.rateLimit } : {}),
    // claimed by an external agent's worker: who and since when (the claim badge in lists)
    ...withExternalClaim(t),
    // cancelled: who, when, why (the cancelled badge in lists)
    ...(t.status === "cancelled" && t.cancellation ? { cancellation: t.cancellation } : {}),
  };
}

/** An external agent's task claimed by an outside worker: `externalClaim` { claimId, worker, claimedAt, heartbeatAt, ageMs }. */
function withExternalClaim(t: any): { externalClaim?: ReturnType<typeof claimView> } {
  const run = Array.isArray(t.runs) ? activeExternalRun(t) : undefined;
  return run ? { externalClaim: claimView(run) } : {};
}
/** The signed-in member (instance sign-in sets it on the context), if any. */
function memberOf(c: { get(key: never): unknown }): string | undefined {
  const v = c.get("polpoUserEmail" as never);
  return typeof v === "string" && v ? v.toLowerCase() : undefined;
}

/**
 * `{ notReached }` for a task a mission decision node left out: closed as done without running.
 * The node, the branch it took and its answer — from `result.skipped`, or the result text of tasks
 * skipped before that marker existed.
 */
export function withNotReached(t: any): { notReached?: NonNullable<ReturnType<typeof taskSkip>> } {
  const s = t && typeof t === "object" ? taskSkip(t) : undefined;
  return s ? { notReached: s } : {};
}

/** The task with `notReached` when a decision node left it out (the task itself otherwise). */
function withNotReachedTask(t: any): any {
  const n = withNotReached(t);
  return n.notReached ? { ...t, ...n } : t;
}

/** `{ failure }` for a failed task: its reason in a line, whether it is retryable, its kind. */
export function withFailure(t: any): { failure?: NonNullable<ReturnType<typeof taskFailure>> } {
  const f = t && typeof t === "object" ? taskFailure(t) : undefined;
  return f ? { failure: f } : {};
}

/** Changes on every server start: a deploy that changes what a list returns never revalidates an old copy. */
const LIST_ETAG_EPOCH = Date.now().toString(36);

/**
 * A cheap validator for a task list, computed BEFORE projecting and serializing it: the tasks'
 * store stamps (version + updatedAt, see TASK_STAMP; every write moves them) and ids in order,
 * plus whatever else the response carries (`extra`: the query, cursor, aggregates). Everything a
 * list row shows (notReached, failure, cost, lastRun...) is derived from the task alone, so equal
 * stamps mean an equal body. Undefined when some task has no stamp (a store without one): the
 * caller then hashes the content.
 */
function taskListETag(tasks: readonly unknown[], extra: string): string | undefined {
  const h = createHash("md5").update(LIST_ETAG_EPOCH).update("|").update(extra).update("|");
  for (const t of tasks) {
    const stamp = taskStampOf(t);
    if (stamp === undefined) return undefined;
    h.update((t as { id?: string }).id ?? "").update(":").update(stamp).update(";");
  }
  return buildWeakETag(h.digest("hex").slice(0, 20));
}

/**
 * Task CRUD + action routes.
 */
export function taskRoutes(getDeps: () => {
  taskStore: any;
  wakeSupervisor?: () => void;
  addTask: (opts: any) => Promise<any>;
  deleteTask: (taskId: string) => Promise<any>;
  retryTask: (taskId: string) => Promise<any>;
  /** false: no such task; else what the kill cancelled with it (cascaded) or left waiting. */
  killTask: (taskId: string, opts?: { reason?: string; cascade?: boolean }) => Promise<false | boolean | { cascade?: boolean; cascaded?: Array<{ id: string; title: string }>; waiting?: Array<{ id: string; title: string }> }>;
  /** Pause a task (absent on runtimes without it: 400 NOT_SUPPORTED). */
  pauseTask?: (taskId: string, opts: { reason?: string }) => Promise<any>;
  /** Resume a paused task. */
  resumeTask?: (taskId: string, opts: { message?: string }) => Promise<{ task: any; continued: boolean; direction?: any }>;
  /** Set (ISO) or clear (null) a paused task's automatic resume. */
  setTaskAutoResume?: (taskId: string, at: string | null) => Promise<any>;
  /** Start a draft (pending), reopening its finished mission; absent: a plain status change. */
  startDraftTask?: (taskId: string) => Promise<any>;
  sendDirection: (taskId: string, message: string, opts?: any) => Promise<any>;
  listDirections: (taskId: string) => Promise<any[]>;
  reassessTask: (taskId: string) => Promise<any>;
  forceFailTask: (taskId: string) => Promise<any>;
  updateTaskDescription: (taskId: string, desc: string) => Promise<any>;
  updateTaskAssignment: (taskId: string, agent: string) => Promise<any>;
  updateTaskExpectations: (taskId: string, exp: any) => Promise<any>;
  /** Set (validated: it may only narrow the agent's tools) or clear (null) a task's tool scope. */
  updateTaskToolScope?: (taskId: string, scope: unknown) => Promise<any>;
  /** What of a task's tool scope its agent no longer has. */
  taskToolScopeStale?: (task: any) => Promise<string[]>;
  /** Set (validated: one of the agent's computers) or clear (null) a task's sandbox. */
  updateTaskSandbox?: (taskId: string, sandbox: unknown) => Promise<any>;
  /** Where the task's outputs go through the outputs cascade (instance → agent → mission → task) and which level decided. */
  effectiveOutputStorage?: (task: any) => Promise<{ storage: "bucket" | "local"; source: string; bucket?: string; problem?: string }>;
  /** Set (validated against the agent's engine) or clear (null) a task's engine override. */
  updateTaskEngineOverride?: (taskId: string, engineOverride: unknown) => Promise<any>;
  /** The task's harness cost from the token-usage records (not capped): fills in runs dropped past the latest 20. */
  getTaskHarnessUsage?: (taskId: string) => Promise<{ usd: number; tokens: number } | undefined>;
  /** The approval gate requests of a task and their resolution (outcome, note, who, when), oldest first. */
  getTaskApprovals?: (taskId: string) => Promise<Array<Record<string, unknown>>>;
  /** Why a pending task waits for a free slot (agent, computer or instance cap), as of the scheduler's last tick. */
  getTaskQueueReason?: (taskId: string) => Record<string, unknown> | undefined;
}): OpenAPIHono {
  /** A pending task's queue reason (`queue`), when it waits for a slot. */
  const queueOf = (deps: { getTaskQueueReason?: (taskId: string) => Record<string, unknown> | undefined }, task: any): Record<string, unknown> | undefined =>
    task?.status === "pending" ? deps.getTaskQueueReason?.(task.id) : undefined;
  const withQueue = (deps: { getTaskQueueReason?: (taskId: string) => Record<string, unknown> | undefined }, task: any): any => {
    const queue = queueOf(deps, task);
    return queue ? { ...task, queue } : task;
  };
  /** The listed tasks' queue reasons, for the list's ETag (they change without the rows changing). */
  const queueSeed = (deps: { getTaskQueueReason?: (taskId: string) => Record<string, unknown> | undefined }, tasks: any[]): string[] =>
    deps.getTaskQueueReason ? tasks.flatMap((t) => { const q = queueOf(deps, t); return q ? [`${t.id}:${String(q.message)}`] : []; }) : [];
  /** A tool scope asking for more than the agent has: 400 with the problems. */
  const toolScopeError = (err: unknown) =>
    err instanceof Error && (err.name === "TaskToolScopeError" || (err as { code?: string }).code === "INVALID_TOOL_SCOPE")
      ? {
          ok: false as const, error: err.message, code: "INVALID_TOOL_SCOPE", problems: (err as { problems?: string[] }).problems ?? [],
          // connectors the scope names that the agent is not granted: grant them first, then set the scope
          missingGrants: (err as { missingGrants?: Array<{ agent: string; id: string; label: string }> }).missingGrants ?? [],
        }
      : undefined;

  /** An effort or model the task's agent's engine does not accept: 400 INVALID_ENGINE_OVERRIDE. */
  const engineOverrideError = (err: unknown) =>
    err instanceof Error && (err.name === "TaskEngineOverrideError" || (err as { code?: string }).code === "INVALID_ENGINE_OVERRIDE")
      ? { ok: false as const, error: err.message, code: "INVALID_ENGINE_OVERRIDE" }
      : undefined;

  /** A computer the task's agent may not use: 400 INVALID_COMPUTER with the agent's choices. */
  const computerError = (err: unknown) =>
    err instanceof Error && (err.name === "TaskComputerError" || (err as { code?: string }).code === "INVALID_COMPUTER")
      ? { ok: false as const, error: err.message, code: "INVALID_COMPUTER", allowed: (err as { allowed?: string[] }).allowed ?? [] }
      : undefined;

  /** A task of a cancelled mission (added, started or continued): the mission is run again instead. */
  const cancelledMissionError = (err: unknown) =>
    err instanceof Error && err.name === "CancelledMissionError" ? { ok: false as const, error: err.message, code: "INVALID_STATE" } : undefined;

  /** A pause/resume error as 404 (no task) or 409 (its state does not allow it). */
  const pauseError = (c: any, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message === "Task not found") return c.json({ ok: false, error: message, code: "NOT_FOUND" }, 404);
    return c.json({ ok: false, error: message, code: "INVALID_STATE" }, 409);
  };

  const app = new OpenAPIHono();

  // GET /tasks — list all tasks, optional filters
  app.openapi(listTasksRoute, async (c) => {
    const deps = getDeps();
    const { status, group, missionId, assignTo, notReached, createdSince, createdBefore, counts, summary, slim, limit, cursor, q, updatedSince, updatedBefore } = c.req.valid("query");
    const badSince = (name: string, raw: string) =>
      c.json({ ok: false, error: `${name} "${raw}" is neither an ISO date/time nor a duration such as 24h or 7d`, code: "INVALID_SINCE" }, 400);
    let since: string | undefined;
    if (updatedSince !== undefined && updatedSince !== "") {
      const at = parseSince(updatedSince);
      if (at === undefined) return badSince("updatedSince", updatedSince);
      since = new Date(at).toISOString();
    }
    let createdAfter: string | undefined;
    if (createdSince !== undefined && createdSince !== "") {
      const at = parseSince(createdSince);
      if (at === undefined) return badSince("createdSince", createdSince);
      createdAfter = new Date(at).toISOString();
    }
    let updatedUntil: string | undefined;
    if (updatedBefore !== undefined && updatedBefore !== "") {
      const at = parseSince(updatedBefore);
      if (at === undefined) return badSince("updatedBefore", updatedBefore);
      updatedUntil = new Date(at).toISOString();
    }
    let createdUntil: string | undefined;
    if (createdBefore !== undefined && createdBefore !== "") {
      const at = parseSince(createdBefore);
      if (at === undefined) return badSince("createdBefore", createdBefore);
      createdUntil = new Date(at).toISOString();
    }
    /** Updated at or after `since` (ISO strings compare in time order). */
    const recent = (t: any) => !since || (t.updatedAt ?? t.createdAt ?? "") >= since;
    /** Every filter of the list (the list ones any-of, comma-separated). */
    const filter: TaskListFilter = {
      q: q ?? null,
      status: parseListParam(status) ?? null,
      notReached: notReached === undefined ? null : notReached === "true",
      // a mission's name may hold commas: the whole value matches too (parseGroupParam)
      group: parseGroupParam(group) ?? null,
      missionId: missionId?.trim() || null,
      assignTo: parseListParam(assignTo) ?? null,
      updatedSince: since ?? null,
      createdSince: createdAfter ?? null,
      updatedBefore: updatedUntil ?? null,
      createdBefore: createdUntil ?? null,
    };

    // ── Paginated path ────────────────────────────────────────────────
    // Triggered by *any* of `limit`, `cursor`, or `q`. Uses the store's
    // `getTasksPage()` when it has one (Drizzle: cursor query, full-text
    // search via SQLite FTS5 or the PostgreSQL `search` tsvector);
    // otherwise falls back to fetch-all + in-memory filtering so the file
    // store and tests keep working.
    const usePagination = limit !== undefined || cursor !== undefined || q !== undefined;
    if (usePagination) {
      const parsedLimit = limit ? Math.max(1, Math.min(MAX_TASKS_PAGE, parseInt(limit, 10) || 50)) : 50;
      // Cursor: opaque [updatedAt, id] (newest first, id breaks ties), or a bare ISO timestamp
      // from before the id tiebreak (`updated_at < cursor`, as it used to page).
      // A search (`q`) is ranked, not time-ordered: its cursor is the position ["q", offset];
      // any other cursor with `q` starts the search over (as it always did).
      let after: { updatedAt: string; id?: string } | undefined;
      let offset = 0;
      if (cursor && q) {
        const key = decodeCursor(cursor);
        if (key && key[0] === "q" && typeof key[1] === "number" && key[1] >= 0) offset = Math.floor(key[1]);
      } else if (cursor) {
        const key = decodeCursor(cursor);
        if (key && typeof key[0] === "string") after = { updatedAt: key[0], ...(key[1] !== undefined ? { id: String(key[1]) } : {}) };
        else if (!Number.isNaN(Date.parse(cursor))) after = { updatedAt: cursor };
        else return c.json({ ok: false, error: `cursor "${cursor}" is not a cursor this list returned (pass the previous page's nextCursor)`, code: "INVALID_CURSOR" }, 400);
      }
      /** Strictly after the cursor in (updatedAt DESC, id DESC) order. */
      const pastCursor = (t: any) => !after || (after.id === undefined
        ? (t.updatedAt ?? "") < after.updatedAt
        : compareKeys([t.updatedAt ?? "", t.id ?? ""], [after.updatedAt, after.id]) < 0);
      let page: { tasks: any[]; nextCursor: string | null; hasMore: boolean };

      const taskStore = deps.taskStore as {
        getTasksPage?: (opts: any) => Promise<any>;
        getTaskFacets?: (opts: any) => Promise<TaskFacets>;
      };
      const storeOpts = {
        q: q ?? null,
        status: filter.status,
        notReached: filter.notReached,
        group: filter.group,
        missionId: filter.missionId,
        assignTo: filter.assignTo,
        updatedSince: filter.updatedSince,
        createdSince: filter.createdSince,
        updatedBefore: filter.updatedBefore,
        createdBefore: filter.createdBefore,
      };
      if (typeof taskStore.getTasksPage === "function") {
        page = await taskStore.getTasksPage({
          ...storeOpts,
          limit: parsedLimit,
          cursor: after && after.id === undefined ? after.updatedAt : null,
          ...(after && after.id !== undefined ? { after } : {}),
          ...(offset ? { offset } : {}),
        });
        // a store that does not know `after` yet: page in memory on what it returned
        if (after?.id !== undefined && page.tasks.some((t: any) => !pastCursor(t))) page = { ...page, tasks: page.tasks.filter(pastCursor) };
      } else {
        // Fallback: fetch everything, filter + sort in memory.
        let all = (await deps.taskStore.getAllTasks()).filter((t: any) => taskMatchesFilter(t, filter));
        // Newest-updated first, id breaks ties; keep what comes after the cursor.
        all.sort((a: any, b: any) => compareKeys([b.updatedAt ?? "", b.id ?? ""], [a.updatedAt ?? "", a.id ?? ""]));
        if (after) all = all.filter(pastCursor);
        const sliced = all.slice(offset, offset + parsedLimit + 1);
        const hasMore = sliced.length > parsedLimit;
        const tasks = hasMore ? sliced.slice(0, parsedLimit) : sliced;
        page = { tasks, nextCursor: null, hasMore };
      }
      // the next page starts after the last task returned (opaque: its updatedAt and id);
      // a search's next page starts at the next position
      const last = page.tasks[page.tasks.length - 1];
      page = {
        ...page,
        nextCursor: !page.hasMore || !last ? null : q ? encodeCursor(["q", offset + page.tasks.length]) : encodeCursor([last.updatedAt ?? "", last.id ?? ""]),
      };

      // updatedSince (also applied by the store): newest-updated first, so the first older task ends the list
      if (since) {
        const kept = page.tasks.filter(recent);
        if (kept.length < page.tasks.length && !q) page = { tasks: kept, nextCursor: null, hasMore: false };
        else page = { ...page, tasks: kept };
      }

      // Aggregates of every matching task (not just this page): the status tabs, "N tasks", the
      // board's column badges. SQL GROUP BY in the store; in memory for stores without it.
      let facets: TaskFacets | undefined;
      if (counts === "true") {
        facets = typeof taskStore.getTaskFacets === "function"
          ? await taskStore.getTaskFacets(storeOpts)
          : computeTaskFacets(await deps.taskStore.getAllTasks(), filter);
      }

      // Conditional GET on a page too: a client re-polling page one gets 304 while nothing moved.
      // The validator comes from the rows' store stamps, before projecting and serializing, so a
      // 304 costs the query and nothing else; stores without stamps hash the content (below).
      const wantSlim = summary === "true" || slim === "true";
      const stampTag = taskListETag(page.tasks, JSON.stringify([new URL(c.req.url).search, wantSlim, page.nextCursor, page.hasMore, facets ?? null, queueSeed(deps, page.tasks)]));
      if (stampTag && handleConditional(c, stampTag)) return c.body(null, 304);

      // Same slim projection used in the legacy path.
      const projected = wantSlim ? page.tasks.map((t: any) => withQueue(deps, projectSlim(t))) : page.tasks.map((t: any) => withQueue(deps, { ...withNotReachedTask(t), ...listTiming(t) }));
      const data = {
        tasks: projected, nextCursor: page.nextCursor, hasMore: page.hasMore,
        ...(facets ? { total: facets.total, counts: facets } : {}),
      };
      if (!stampTag && handleConditional(c, buildETag(contentFingerprint(data)))) return c.body(null, 304);
      return c.json({ ok: true, data });
    }

    // ── Legacy path (backward compat) ─────────────────────────────────
    let tasks = (await deps.taskStore.getAllTasks()).filter((t: any) => taskMatchesFilter(t, filter));
    if (since) tasks = tasks.filter(recent);

    // `slim=true` is an alias for `summary=true`. Slim projection kicks in
    // only when the client opts in. Keeps every field the list rows render;
    // drops the heavy tail (outcomes, stdout/stderr, expectations, metrics).
    const wantSlim = summary === "true" || slim === "true";

    // Conditional GET: 304 if the client already has this exact list. The validator comes from
    // the filtered rows' store stamps before projecting and serializing (the full list is
    // megabytes: hashing its JSON cost more than the query); stores without stamps hash the
    // (possibly filtered & slimmed) content, so different query combinations get distinct ETags.
    const stampTag = taskListETag(tasks, JSON.stringify([new URL(c.req.url).search, wantSlim, queueSeed(deps, tasks)]));
    if (stampTag && handleConditional(c, stampTag)) return c.body(null, 304);

    tasks = wantSlim ? tasks.map((t: any) => withQueue(deps, projectSlim(t))) : tasks.map((t: any) => withQueue(deps, { ...withNotReachedTask(t), ...listTiming(t) }));
    if (!stampTag && handleConditional(c, buildETag(contentFingerprint(tasks)))) return c.body(null, 304);

    return c.json({ ok: true, data: tasks });
  });

  // GET /tasks/:taskId — get single task
  app.openapi(getTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    const task = await deps.taskStore.getTask(taskId);
    if (!task) {
      return c.json({ ok: false, error: "Task not found", code: "NOT_FOUND" }, 404);
    }
    // a tool scope naming what the agent no longer has (connector removed, access revoked…)
    const stale = task.toolScope && deps.taskToolScopeStale ? await deps.taskToolScopeStale(task).catch(() => []) : [];
    // every run's cost in all; older runs dropped (latest 20 kept): their harness cost from the usage records
    const usage = taskMayHaveDroppedRuns(task) && deps.getTaskHarnessUsage ? await deps.getTaskHarnessUsage(taskId).catch(() => undefined) : undefined;
    const cost = computeTaskCost(task, usage ? { harnessUsage: usage } : {});
    // the approval gates it met and how a person resolved them (the note reaches the tasks that depend on it)
    const approvals = deps.getTaskApprovals ? await deps.getTaskApprovals(taskId).catch(() => []) : [];
    // a pending task waiting for a free slot: why (its agent's, its computer's or the instance's cap)
    const queue = queueOf(deps, task);
    // where its output files go (the outputs cascade) and which level decided
    const outputStorageEffective = deps.effectiveOutputStorage ? await deps.effectiveOutputStorage(task).catch(() => undefined) : undefined;
    return c.json({ ok: true, data: { ...task, ...(stale.length ? { toolScopeStale: stale } : {}), ...withFailure(task), ...withNotReached(task), ...withExternalClaim(task), cost, timing: computeTaskTiming(task), ...(approvals.length ? { approvals } : {}), ...(queue ? { queue } : {}), ...(outputStorageEffective ? { outputStorageEffective } : {}) } }, 200);
  });

  // POST /tasks — create task
  app.openapi(createTaskRoute, async (c) => {
    const deps = getDeps();
    const body = c.req.valid("json");

    // a dependency that does not exist would keep the task pending for ever
    const missing: string[] = [];
    for (const id of new Set(body.dependsOn ?? [])) if (!(await deps.taskStore.getTask(id))) missing.push(id);
    if (missing.length) {
      return c.json({
        ok: false, code: "UNKNOWN_DEPENDENCY",
        error: `dependsOn: there is no task ${missing.map((id) => `"${id}"`).join(", ")} (dependsOn takes the ids of existing tasks: list them with GET /tasks)`,
      }, 400);
    }

    let task: any;
    try {
      task = await deps.addTask({
      title: body.title,
      description: body.description,
      assignTo: body.assignTo,
      expectations: body.expectations,
      expectedOutcomes: body.expectedOutcomes,
      dependsOn: body.dependsOn,
      group: body.group,
      maxDuration: body.maxDuration,
      maxRetries: body.maxRetries,
      retryPolicy: body.retryPolicy,
      notifications: body.notifications,
      sideEffects: body.sideEffects,
      draft: body.draft,
      ...(body.toolScope !== undefined ? { toolScope: body.toolScope } : {}),
      // the member who started it (signed-in dashboard / API session): a CLI engine on a personal sign-in checks it
      ...(memberOf(c) ? { requestedBy: memberOf(c) } : {}),
      ...(body.agentVersion ? { agentVersion: body.agentVersion } : {}),
      ...(body.sandbox ? { sandbox: body.sandbox } : {}),
      ...(body.engineOverride ? { engineOverride: body.engineOverride } : {}),
      ...(body.outputStorage ? { outputStorage: body.outputStorage } : {}),
    });
    } catch (err) {
      const invalid = toolScopeError(err) ?? computerError(err) ?? engineOverrideError(err);
      if (invalid) return c.json(invalid, 400);
      const cancelled = cancelledMissionError(err);
      if (cancelled) return c.json(cancelled, 409) as any;
      // a pinned version that does not exist ("writer@9.9.9")
      if (err instanceof Error && /has no published version|is not a version of/.test(err.message)) {
        return c.json({ ok: false, error: err.message, code: "VALIDATION_ERROR" }, 400);
      }
      throw err;
    }

    if (task.status !== "draft") deps.wakeSupervisor?.();
    return c.json({ ok: true, data: task }, 201);
  });

  // PATCH /tasks/:taskId — update task description and/or assignment
  app.openapi(updateTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    const body = c.req.valid("json");

    const task = await deps.taskStore.getTask(taskId);
    if (!task) {
      return c.json({ ok: false, error: "Task not found", code: "NOT_FOUND" }, 404);
    }

    // paused / back from paused: the real pause and resume (the run stopped and continued)
    if (body.status === "paused" && task.status !== "paused" && deps.pauseTask) {
      try { await deps.pauseTask(taskId, {}); } catch (error) { return pauseError(c, error) as any; }
    } else if (task.status === "paused" && body.status === "pending" && deps.resumeTask) {
      try { await deps.resumeTask(taskId, {}); } catch (error) { return pauseError(c, error) as any; }
      deps.wakeSupervisor?.();
    } else if (task.status === "draft" && body.status === "pending" && deps.startDraftTask) {
      try { await deps.startDraftTask(taskId); } catch (error) { return pauseError(c, error) as any; }
      deps.wakeSupervisor?.();
    } else if (body.status === "cancelled" && task.status !== "cancelled") {
      // the real cancel (a kill): its run stopped, who/when recorded, dependents cancelled
      await deps.killTask(taskId);
    } else if (body.status !== undefined) {
      await deps.taskStore.unsafeSetStatus(taskId, body.status as any, "manual status update via API");
      if (body.status === "pending") deps.wakeSupervisor?.();
    }
    if (body.description !== undefined) {
      await deps.updateTaskDescription(taskId, body.description);
    }
    if (body.assignTo !== undefined) {
      await deps.updateTaskAssignment(taskId, body.assignTo);
    }
    if (body.expectations !== undefined) {
      await deps.updateTaskExpectations(taskId, body.expectations);
    }
    if (body.retries !== undefined || body.maxRetries !== undefined) {
      const patch: Record<string, number> = {};
      if (body.retries !== undefined) patch.retries = body.retries;
      if (body.maxRetries !== undefined) patch.maxRetries = body.maxRetries;
      await deps.taskStore.updateTask(taskId, patch);
    }
    if (body.sideEffects !== undefined) {
      await deps.taskStore.updateTask(taskId, { sideEffects: body.sideEffects });
    }
    if (body.toolScope !== undefined) {
      if (!deps.updateTaskToolScope) return c.json({ ok: false, error: "toolScope cannot be changed on this server", code: "NOT_SUPPORTED" }, 400);
      try {
        await deps.updateTaskToolScope(taskId, body.toolScope);
      } catch (err) {
        const invalid = toolScopeError(err);
        if (invalid) return c.json(invalid, 400);
        throw err;
      }
    }
    if (body.sandbox !== undefined) {
      if (!deps.updateTaskSandbox) return c.json({ ok: false, error: "sandbox cannot be changed on this server", code: "NOT_SUPPORTED" }, 400);
      try {
        await deps.updateTaskSandbox(taskId, body.sandbox);
      } catch (err) {
        const invalid = computerError(err);
        if (invalid) return c.json(invalid, 400);
        throw err;
      }
    }
    // engineOverride: null or inheritEngine: true clears it (the agent's effort and model again)
    const engineOverride = body.inheritEngine ? null : body.engineOverride;
    if (engineOverride !== undefined) {
      if (!deps.updateTaskEngineOverride) return c.json({ ok: false, error: "engineOverride cannot be changed on this server", code: "NOT_SUPPORTED" }, 400);
      try {
        await deps.updateTaskEngineOverride(taskId, engineOverride);
      } catch (err) {
        const invalid = engineOverrideError(err);
        if (invalid) return c.json(invalid, 400);
        throw err;
      }
    }

    // the task level of the outputs cascade; null: inherit again (files already moved stay in the bucket)
    if (body.outputStorage !== undefined) {
      await deps.taskStore.updateTask(taskId, { outputStorage: body.outputStorage ?? undefined });
    }

    const updated = await deps.taskStore.getTask(taskId);
    return c.json({ ok: true, data: updated }, 200);
  });

  // DELETE /tasks/:taskId — remove task
  app.openapi(deleteTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    const removed = await deps.deleteTask(taskId);
    if (!removed) {
      return c.json({ ok: false, error: "Task not found", code: "NOT_FOUND" }, 404);
    }
    return c.json({ ok: true, data: { removed: true } }, 200);
  });

  // POST /tasks/:taskId/retry — retry failed task
  app.openapi(retryTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    try {
      await deps.retryTask(taskId);
    } catch (error) {
      // a refused retry (paused, pending, running, done) is the client's to fix, not a server error
      return pauseError(c, error);
    }
    deps.wakeSupervisor?.();
    return c.json({ ok: true, data: { retried: true } }, 200);
  });

  // POST /tasks/:taskId/kill — kill running task
  app.openapi(killTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown; cascade?: unknown };
    const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 2_000) : undefined;
    const keep = body?.cascade === false || c.req.query("cascade") === "false";
    const opts = { ...(reason ? { reason } : {}), ...(keep ? { cascade: false } : {}) };
    const killed = await deps.killTask(taskId, Object.keys(opts).length ? opts : undefined);
    if (!killed) {
      return c.json({ ok: false, error: "Task not found", code: "NOT_FOUND" }, 404);
    }
    const r = typeof killed === "object" ? killed : {};
    return c.json({ ok: true, data: { killed: true, cascade: r.cascade ?? !keep, cascaded: r.cascaded ?? [], waiting: r.waiting ?? [] } }, 200);
  });

  // POST /tasks/:taskId/pause — pause (a running one's run is stopped, continued on resume)
  app.openapi(pauseTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    if (!deps.pauseTask) return c.json({ ok: false, error: "Pausing tasks is not available on this server", code: "NOT_SUPPORTED" }, 409);
    const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
    const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 2_000) : undefined;
    try {
      const task = await deps.pauseTask(taskId, { ...(reason ? { reason } : {}) });
      return c.json({ ok: true, data: { paused: true, task } }, 200);
    } catch (error) {
      return pauseError(c, error);
    }
  });

  // POST /tasks/:taskId/resume — resume a paused task (continued when its run was stopped)
  app.openapi(resumeTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    if (!deps.resumeTask) return c.json({ ok: false, error: "Resuming tasks is not available on this server", code: "NOT_SUPPORTED" }, 409);
    const body = (await c.req.json().catch(() => ({}))) as { message?: unknown };
    const message = typeof body?.message === "string" ? body.message.trim().slice(0, 2_000) : undefined;
    try {
      const r = await deps.resumeTask(taskId, { ...(message ? { message } : {}) });
      deps.wakeSupervisor?.();
      return c.json({ ok: true, data: { resumed: true, continued: r.continued, task: r.task, ...(r.direction ? { direction: r.direction } : {}) } }, 200);
    } catch (error) {
      return pauseError(c, error);
    }
  });

  // PUT /tasks/:taskId/auto-resume — a paused task resumes by itself at a time (or not)
  app.openapi(autoResumeTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    if (!deps.setTaskAutoResume) return c.json({ ok: false, error: "Automatic resume is not available on this server", code: "NOT_SUPPORTED" }, 409);
    const body = (await c.req.json().catch(() => ({}))) as { at?: unknown };
    const at = body.at === null ? null : typeof body.at === "string" ? body.at : undefined;
    if (at === undefined) return c.json({ ok: false, error: "at: an ISO date and time, or null to clear it", code: "VALIDATION_ERROR" }, 409);
    try {
      return c.json({ ok: true, data: await deps.setTaskAutoResume(taskId, at) }, 200);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/not found/i.test(message)) return c.json({ ok: false, error: message, code: "NOT_FOUND" }, 404);
      return c.json({ ok: false, error: message, code: "INVALID_STATE" }, 409);
    }
  });

  app.openapi(sendTaskDirectionRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      const result = await deps.sendDirection(taskId, body.message, {
        mode: body.mode,
        confirmSideEffects: body.confirmSideEffects,
      });
      if (result.action === "continue") deps.wakeSupervisor?.();
      return c.json({ ok: true, data: result }, 202);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "Task not found") {
        return c.json({ ok: false, error: message, code: "NOT_FOUND" }, 404);
      }
      return c.json({ ok: false, error: message, code: "INVALID_STATE" }, 409);
    }
  });

  app.openapi(listTaskDirectionsRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    try {
      return c.json({ ok: true, data: await deps.listDirections(taskId) }, 200);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ ok: false, error: message, code: "NOT_FOUND" }, 404);
    }
  });

  // POST /tasks/:taskId/reassess — re-run assessment
  app.openapi(reassessTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    await deps.reassessTask(taskId);
    return c.json({ ok: true, data: { reassessed: true } });
  });

  // POST /tasks/:taskId/queue — transition draft → pending
  app.openapi(queueTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    const task = await deps.taskStore.getTask(taskId);
    if (!task) {
      return c.json({ ok: false, error: "Task not found", code: "NOT_FOUND" }, 404);
    }
    if (task.status !== "draft") {
      return c.json({ ok: false, error: `Task is not in draft state (current: ${task.status})`, code: "INVALID_STATE" }, 404);
    }
    if (deps.startDraftTask) {
      try { await deps.startDraftTask(taskId); } catch (error) { return pauseError(c, error) as any; }
    } else {
      await deps.taskStore.transition(taskId, "pending");
    }
    deps.wakeSupervisor?.();
    return c.json({ ok: true, data: { queued: true } }, 200);
  });

  // POST /tasks/:taskId/force-fail — force a task to failed state
  app.openapi(forceFailTaskRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    const task = await deps.taskStore.getTask(taskId);
    if (!task) {
      return c.json({ ok: false, error: "Task not found", code: "NOT_FOUND" }, 404);
    }
    await deps.forceFailTask(taskId);
    return c.json({ ok: true, data: { failed: true } }, 200);
  });

  // DELETE /tasks — bulk delete tasks by filter
  app.openapi(bulkDeleteTasksRoute, async (c) => {
    const deps = getDeps();
    const query = c.req.valid("query");

    if (!query.status && !query.group && query.all !== "true") {
      return c.json({ ok: false, error: "Specify ?status=, ?group=, or ?all=true", code: "NO_FILTER" }, 400);
    }

    let filter: (t: any) => boolean;
    if (query.all === "true") {
      filter = () => true;
    } else if (query.status && query.group) {
      filter = (t: any) => t.status === query.status && t.group === query.group;
    } else if (query.status) {
      filter = (t: any) => t.status === query.status;
    } else {
      filter = (t: any) => t.group === query.group;
    }

    const deleted = await deps.taskStore.removeTasks(filter);
    return c.json({ ok: true, data: { deleted } }, 200);
  });

  return app;
}

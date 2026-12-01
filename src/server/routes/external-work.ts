/**
 * External agents' work (docs/external-agents.md): the API an outside worker uses to do
 * the tasks of an agent with engine "external" — a Claude Code subagent an operator drives, a
 * script, a person. Polpo never runs those tasks; the worker claims one, does it, and completes it
 * with its result, outcomes and usage, recorded as a run of the task (engine "external").
 *
 *   GET  /api/v1/external/agents                      the external agents, with their claimable / claimed counts
 *   GET  /api/v1/external/tasks                       ?agent&state=claimable|waiting|claimed|paused|all → tasks (oldest first)
 *   GET  /api/v1/external/tasks/{taskId}              one task, with what its dependencies produced
 *   POST /api/v1/external/tasks/{taskId}/claim        { worker, note? } → { claimId, task } (in progress)
 *   POST /api/v1/external/tasks/{taskId}/heartbeat    { claimId, note? } → the claim
 *   POST /api/v1/external/tasks/{taskId}/complete     { claimId, status: done|failed, result?, outcomes?, usage? } → the recorded run
 *   POST /api/v1/external/tasks/{taskId}/release      { claimId, reason? } → the task (pending again)
 *
 * Authentication (app.ts mounts this before the API's own gate): the server's API key or a
 * dashboard session (everything), or a scoped key — settings.mcp.keys entry with the
 * "polpo:external" scope (or work / admin): a key that can do this and nothing else.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { nanoid } from "nanoid";
import {
  EXTERNAL_MAX_OUTCOMES, ExternalWorkError, parseExternalUsage,
  type ExternalWorkManager, type TaskOutcome, type TaskRunContext,
} from "@polpo-ai/core";

export interface ExternalWorkRouteDeps {
  work: () => ExternalWorkManager | undefined;
  /** The task's output directory (deliverables written from contentBase64 land there). */
  outputDir: (taskId: string) => string;
  /** Directories a file outcome given by path may come from (the workspace, the task outputs). */
  fileRoots: () => string[];
  /** The caller's label (a scoped key's name) when the worker gives none. */
  callerLabel?: (c: never) => string | undefined;
}

/** The largest file one outcome may carry inline (decoded). */
export const EXTERNAL_OUTCOME_FILE_MAX_BYTES = 25 * 1024 * 1024;

// ── Schemas (OpenAPI) ─────────────────────────────────────────────────

const claimSchema = z.object({
  claimId: z.string(), worker: z.string().optional(), claimedAt: z.string(), heartbeatAt: z.string().optional(), note: z.string().optional(),
  ageMs: z.number().openapi({ description: "Since the claim, at the time of the read" }),
}).openapi("ExternalClaim");
const taskSchema = z.object({
  id: z.string(), title: z.string(), description: z.string(), agent: z.string(), status: z.string(),
  state: z.enum(["claimable", "waiting", "claimed", "paused", "finished"]).openapi({ description: "claimable: pending and ready; waiting: held (waitingFor says by what); claimed: in progress with an open claim" }),
  waitingFor: z.string().optional().openapi({ description: "What a waiting task waits for (its dependencies, a gate, a checkpoint, a paused mission…)" }),
  missionId: z.string().optional(), group: z.string().optional(), dependsOn: z.array(z.string()),
  expectedOutcomes: z.array(z.record(z.string(), z.unknown())).optional().openapi({ description: "What the task should produce (register them as outcomes on completion)" }),
  expectations: z.array(z.record(z.string(), z.unknown())).optional().openapi({ description: "How the result is assessed after completion" }),
  retries: z.number(), maxRetries: z.number(), phase: z.string().optional(), deadline: z.string().optional(), priority: z.number().optional(),
  claim: claimSchema.optional(),
  dependencyResults: z.string().optional().openapi({ description: "One task: what its dependencies produced (results and outcomes), as internal runs get it in their prompt" }),
  createdAt: z.string(), updatedAt: z.string(),
}).openapi("ExternalTask");
const agentSchema = z.object({
  name: z.string(), displayName: z.string().optional(), role: z.string().optional(), model: z.string().optional(),
  claimable: z.number(), waiting: z.number(), claimed: z.number(),
}).openapi("ExternalAgent");
const outcomeInput = z.object({
  type: z.enum(["text", "json", "url", "file", "media"]).openapi({ description: "As register_outcome: text, json, url, file (documents), media (images, audio, video)" }),
  label: z.string().min(1).openapi({ example: "Report" }),
  text: z.string().optional().openapi({ description: "text: the content" }),
  data: z.unknown().optional().openapi({ description: "json: any JSON value" }),
  url: z.string().optional().openapi({ description: "url: the link" }),
  path: z.string().optional().openapi({ description: "file/media: a file on the Polpo server (workspace or task output), when the worker runs there" }),
  filename: z.string().optional().openapi({ description: "file/media with contentBase64: the file name to store", example: "report.pdf" }),
  contentBase64: z.string().optional().openapi({ description: "file/media: the file's bytes, base64 (at most 25 MB decoded): stored in the task's output directory" }),
  mimeType: z.string().optional(),
  tags: z.array(z.string()).optional(),
}).openapi("ExternalOutcomeInput");
const usageInput = z.object({
  tokens: z.object({
    input: z.number().optional(), output: z.number().optional(), cacheRead: z.number().optional(), cacheWrite: z.number().optional(),
  }).optional().openapi({ description: "Token counts as the worker's runtime reports them (input excludes cached tokens)" }),
  model: z.string().optional().openapi({ example: "claude-opus-4-5" }),
  durationMs: z.number().optional().openapi({ description: "How long the work took (default: from the claim to now)" }),
  costUsd: z.number().optional().openapi({ description: "What it actually cost, USD (0 on a subscription plan)", example: 0 }),
  equivalentCostUsd: z.number().optional().openapi({ description: "What it would cost pay-as-you-go, USD (default: the tokens at the model's list price, when known)", example: 1.84 }),
  note: z.string().optional(),
}).openapi("ExternalUsage");
const runSchema = z.record(z.string(), z.unknown()).openapi("ExternalRun", { description: "The task run recorded (engine external, worker, tokens, cost, equivalentUsd, duration)" });

const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() });
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const okOf = <T extends z.ZodTypeAny>(schema: T) => z.object({ ok: z.literal(true), data: schema });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ body: { content: { "application/json": { schema } }, required: true } });
const errors = {
  400: json(errorSchema, "Invalid request"), 401: json(errorSchema, "Key required"), 403: json(errorSchema, "The key lacks the polpo:external scope"),
  404: json(errorSchema, "Not found"), 409: json(errorSchema, "Not claimable, not claimed, or claimed by another worker"), 503: json(errorSchema, "Not available"),
};
const taskParam = z.object({ taskId: z.string().openapi({ param: { name: "taskId", in: "path" } }) });

class OutcomeError extends Error {}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each route's own response union
async function guard(c: any, fn: () => Promise<Response> | Response): Promise<any> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ExternalWorkError) return c.json({ ok: false, error: err.message, code: err.code }, err.status);
    if (err instanceof OutcomeError) return c.json({ ok: false, error: err.message, code: "INVALID_OUTCOME" }, 400);
    throw err;
  }
}

const within = (path: string, root: string): boolean => {
  const rel = relative(resolve(root), path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** A file name safe to store (no directories, no hidden names). */
function safeFileName(name: string | undefined, fallback: string): string {
  const base = basename((name ?? "").trim()).replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "").slice(0, 120);
  return base || fallback;
}

/** The worker's outcomes as TaskOutcome records (inline files written to the task's output directory). */
export async function materializeOutcomes(
  raw: Array<z.infer<typeof outcomeInput>> | undefined,
  taskId: string,
  deps: Pick<ExternalWorkRouteDeps, "outputDir" | "fileRoots">,
  worker: string,
): Promise<TaskOutcome[]> {
  const list = raw ?? [];
  if (list.length > EXTERNAL_MAX_OUTCOMES) throw new OutcomeError(`At most ${EXTERNAL_MAX_OUTCOMES} outcomes per completion`);
  const out: TaskOutcome[] = [];
  const at = new Date().toISOString();
  const used = new Set<string>();
  for (const [i, o] of list.entries()) {
    const where = `outcomes[${i}] (${o.label})`;
    const base = { id: nanoid(), type: o.type, label: o.label.trim().slice(0, 200), producedBy: `external:${worker}`, producedAt: at, ...(o.tags?.length ? { tags: o.tags.slice(0, 20) } : {}) } as TaskOutcome;
    if (o.type === "text") {
      if (!o.text) throw new OutcomeError(`${where}: text is required for a text outcome`);
      out.push({ ...base, text: o.text });
    } else if (o.type === "json") {
      if (o.data === undefined) throw new OutcomeError(`${where}: data is required for a json outcome`);
      out.push({ ...base, data: o.data });
    } else if (o.type === "url") {
      if (!o.url || !/^https?:\/\//i.test(o.url)) throw new OutcomeError(`${where}: url (http or https) is required for a url outcome`);
      out.push({ ...base, url: o.url });
    } else {
      if (o.contentBase64) {
        const bytes = Buffer.from(o.contentBase64, "base64");
        if (!bytes.byteLength) throw new OutcomeError(`${where}: contentBase64 is empty or not base64`);
        if (bytes.byteLength > EXTERNAL_OUTCOME_FILE_MAX_BYTES) throw new OutcomeError(`${where}: the file is larger than 25 MB: publish it and register a url outcome`);
        const dir = deps.outputDir(taskId);
        let name = safeFileName(o.filename ?? o.path, `outcome-${i + 1}`);
        // two outcomes with the same name in one completion: keep both
        while (used.has(name)) name = `${basename(name, extname(name))}-${nanoid(4)}${extname(name)}`;
        used.add(name);
        await mkdir(dir, { recursive: true });
        const file = join(dir, name);
        await writeFile(file, bytes);
        out.push({ ...base, path: file, size: bytes.byteLength, ...(o.mimeType ? { mimeType: o.mimeType } : {}) });
      } else if (o.path) {
        const roots = deps.fileRoots();
        const file = isAbsolute(o.path) ? resolve(o.path) : resolve(roots[0] ?? ".", o.path);
        if (!roots.some((r) => within(file, r))) throw new OutcomeError(`${where}: ${file} is outside the workspace and the task outputs; send the file as contentBase64 instead`);
        const s = await stat(file).catch(() => undefined);
        if (!s?.isFile()) throw new OutcomeError(`${where}: no file at ${file} on the Polpo server; send it as contentBase64 instead`);
        out.push({ ...base, path: file, size: s.size, ...(o.mimeType ? { mimeType: o.mimeType } : {}) });
      } else {
        throw new OutcomeError(`${where}: a ${o.type} outcome needs contentBase64 (+ filename) or a path on the Polpo server`);
      }
    }
  }
  return out;
}

export function externalWorkRoutes(deps: ExternalWorkRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const need = () => {
    const w = deps.work();
    if (!w) throw new ExternalWorkError("Polpo is not initialized", 409, "NOT_INITIALIZED");
    return w;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any Hono context
  const caller = (c: any): string | undefined => deps.callerLabel?.(c as never);

  app.openapi(createRoute({
    method: "get", path: "/agents", tags: ["External agents"], summary: "External agents",
    description: "The team's external agents (engine \"external\": Polpo never runs their tasks; an outside worker claims and completes them), with how many of their tasks are claimable, waiting and claimed.",
    responses: { 200: json(okOf(z.array(agentSchema)), "The external agents"), ...errors },
  }), (c) => guard(c, async () => {
    const w = need();
    const agents = await w.agents();
    const open = await w.list({ state: "all" });
    const data = agents.map((a) => {
      const mine = open.filter((t) => t.agent === a.name);
      return {
        name: a.name, ...(a.identity?.displayName ? { displayName: a.identity.displayName } : {}), ...(a.role ? { role: a.role } : {}), ...(a.model ? { model: a.model } : {}),
        claimable: mine.filter((t) => t.state === "claimable").length, waiting: mine.filter((t) => t.state === "waiting").length, claimed: mine.filter((t) => t.state === "claimed").length,
      };
    });
    return c.json({ ok: true as const, data }, 200);
  }));

  app.openapi(createRoute({
    method: "get", path: "/tasks", tags: ["External agents"], summary: "Tasks of external agents",
    description: "Tasks assigned to external agents, by state: claimable (default: pending, dependencies done, no gate, checkpoint, delay or paused mission holding it), waiting (with what it waits for), claimed (in progress, with the worker and the claim's age), paused, or all of them. Highest priority, then oldest first.",
    request: {
      query: z.object({
        agent: z.string().optional().openapi({ description: "One external agent's tasks" }),
        state: z.enum(["claimable", "waiting", "claimed", "paused", "finished", "all"]).optional().openapi({ description: "Default claimable" }),
      }),
    },
    responses: { 200: json(okOf(z.array(taskSchema)), "The tasks"), ...errors },
  }), (c) => guard(c, async () => {
    const q = c.req.valid("query");
    return c.json({ ok: true as const, data: await need().list({ ...(q.agent ? { agent: q.agent } : {}), ...(q.state ? { state: q.state } : {}) }) }, 200);
  }));

  app.openapi(createRoute({
    method: "get", path: "/tasks/{taskId}", tags: ["External agents"], summary: "One external task",
    description: "A task of an external agent with everything the worker needs: description, expected outcomes, expectations (how it is assessed), its claim, and what its dependencies produced.",
    request: { params: taskParam },
    responses: { 200: json(okOf(taskSchema), "The task"), ...errors },
  }), (c) => guard(c, async () => c.json({ ok: true as const, data: await need().get(c.req.valid("param").taskId) }, 200)));

  app.openapi(createRoute({
    method: "post", path: "/tasks/{taskId}/claim", tags: ["External agents"], summary: "Claim a task",
    description: "Take a claimable task: it goes in progress with an open run (engine external) recording the worker and the start. Returns the claimId the other calls need. 409 when it is not claimable (not ready, already claimed, not an external agent's).",
    request: {
      params: taskParam,
      ...body(z.object({
        worker: z.string().optional().openapi({ description: "Who works on it (shown on the task and the agent page; default: the key's name)", example: "claude-code@alessio-laptop" }),
        note: z.string().optional(),
      })),
    },
    responses: { 200: json(okOf(z.object({ claimId: z.string(), task: taskSchema })), "Claimed"), ...errors },
  }), (c) => guard(c, async () => {
    const b = c.req.valid("json");
    const worker = b.worker?.trim() || caller(c);
    return c.json({ ok: true as const, data: await need().claim(c.req.valid("param").taskId, { ...(worker ? { worker } : {}), ...(b.note ? { note: b.note } : {}) }) }, 200);
  }));

  app.openapi(createRoute({
    method: "post", path: "/tasks/{taskId}/heartbeat", tags: ["External agents"], summary: "Heartbeat a claim",
    description: "Optional: tell Polpo the worker is still on it (the claim's last heartbeat, shown with its age), with a progress note.",
    request: {
      params: taskParam,
      ...body(z.object({ claimId: z.string().optional(), worker: z.string().optional().openapi({ description: "Instead of claimId: the worker label that claimed it" }), note: z.string().optional() })),
    },
    responses: { 200: json(okOf(claimSchema), "The claim"), ...errors },
  }), (c) => guard(c, async () => c.json({ ok: true as const, data: await need().heartbeat(c.req.valid("param").taskId, c.req.valid("json")) }, 200)));

  app.openapi(createRoute({
    method: "post", path: "/tasks/{taskId}/complete", tags: ["External agents"], summary: "Complete a claimed task",
    description: "Report the work: status done or failed, the result text, outcomes (as register_outcome: text, json, url, file/media inline as base64 or by a path on the server) and usage "
      + "(tokens, model, duration, actual cost — 0 on a subscription — and the pay-as-you-go equivalent). It is recorded as the task's run (engine external, the worker), "
      + "so durations, tokens and costs show on the task, the agent, the costs page and the dashboard; then the task is assessed like any run (expectations, approval gates, retries) "
      + "and its dependents start when it is done.",
    request: {
      params: taskParam,
      ...body(z.object({
        claimId: z.string().optional().openapi({ description: "The claim's id (from claim)" }),
        worker: z.string().optional().openapi({ description: "Instead of claimId: the worker label that claimed it" }),
        status: z.enum(["done", "failed"]),
        result: z.string().optional().openapi({ description: "The final answer / summary (failed: why)" }),
        outcomes: z.array(outcomeInput).optional(),
        usage: usageInput.optional(),
      })),
    },
    responses: { 200: json(okOf(z.object({ run: runSchema })), "Recorded"), ...errors },
  }), (c) => guard(c, async () => {
    const { taskId } = c.req.valid("param");
    const b = c.req.valid("json");
    const w = need();
    const usage = parseExternalUsage(b.usage);
    // the claim is checked before any file is written
    const view = await w.get(taskId);
    if (!view.claim) throw new ExternalWorkError(`Task "${taskId}" has no open claim (it is ${view.status})`, 409, "NOT_CLAIMED");
    if (!b.claimId && !b.worker) throw new ExternalWorkError("Send the claimId the claim returned (or the worker label that claimed it)", 400, "CLAIM_REQUIRED");
    if (b.claimId ? b.claimId !== view.claim.claimId : b.worker !== view.claim.worker) {
      throw new ExternalWorkError(`Task "${taskId}" is claimed by ${view.claim.worker ?? "another worker"} with another claim`, 409, "CLAIM_MISMATCH");
    }
    const outcomes = await materializeOutcomes(b.outcomes, taskId, deps, view.claim.worker ?? "worker");
    const { run } = await w.complete(taskId, {
      ...(b.claimId ? { claimId: b.claimId } : {}), ...(b.worker ? { worker: b.worker } : {}),
      status: b.status, ...(b.result !== undefined ? { result: b.result } : {}), outcomes, usage,
    });
    return c.json({ ok: true as const, data: { run: run as TaskRunContext as unknown as Record<string, unknown> } }, 200);
  }));

  app.openapi(createRoute({
    method: "post", path: "/tasks/{taskId}/release", tags: ["External agents"], summary: "Release a claim",
    description: "Give back an unfinished claim: the run is closed as released (no cost) and the task is pending again, claimable by any worker.",
    request: {
      params: taskParam,
      ...body(z.object({ claimId: z.string().optional(), worker: z.string().optional(), reason: z.string().optional() })),
    },
    responses: { 200: json(okOf(taskSchema), "Released"), ...errors },
  }), (c) => guard(c, async () => c.json({ ok: true as const, data: await need().release(c.req.valid("param").taskId, c.req.valid("json")) }, 200)));

  return app;
}

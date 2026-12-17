/**
 * Intents: what an agent sets out to do, approved once (docs/autonomy.md §5).
 *
 *   GET    /api/v1/intents              ?agent&status(open|<status>)&sessionId&taskId&limit — newest first
 *   GET    /api/v1/intents/{id}         one intent, with its steps
 *   POST   /api/v1/intents              { agent, goal, outcome, scope, proof?, standing?, steps?, sessionId?, taskId? } — written by a person: active at once
 *   PATCH  /api/v1/intents/{id}         { step?, of?, note?, evidence?, status?: completed | revoked }
 *   POST   /api/v1/intents/{id}/revoke  stop it (its steps too)
 *
 * Agents propose intents with their intent_propose tool; the person answers the approval (kind "intent").
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { EFFECTS } from "@polpo-ai/core/autonomy";
import { INTENT_STATUSES, type IntentProposeArgs } from "@polpo-ai/core/intents";
import type { AgentConfig } from "@polpo-ai/core";
import type { AutonomyService } from "../../autonomy/service.js";

export interface IntentRouteDeps {
  service: () => AutonomyService | undefined;
  agent: (name: string) => Promise<AgentConfig | undefined>;
  /** Who is acting (the signed-in person), for the record. */
  by?: (c: unknown) => string | undefined;
}

const ok = z.object({ ok: z.boolean(), data: z.any() });
const err = z.object({ ok: z.boolean(), error: z.string(), code: z.string().optional() });
const scopeSchema = z.object({
  tools: z.array(z.string()).max(50).optional().openapi({ description: "Tool names, * globs allowed" }),
  effects: z.array(z.enum(EFFECTS as [string, ...string[]])).optional(),
  domains: z.array(z.string()).max(50).optional().openapi({ description: "Sites the browser may act on" }),
  recipients: z.array(z.string()).max(200).optional(),
  maxActions: z.number().min(0).optional(),
  maxIrreversible: z.number().min(0).optional().openapi({ description: "Irreversible actions included (publish, send, pay, delete)" }),
  maxSpend: z.number().min(0).optional(),
  expiresAt: z.string().optional(),
  preview: z.record(z.string(), z.string()).optional().openapi({ description: "Values the final submit must show" }),
}).openapi("IntentScope");
const stepSchema = z.object({ goal: z.string().min(1).max(500), outcome: z.string().min(1).max(1000), scope: scopeSchema });
const createSchema = z.object({
  agent: z.string().min(1),
  goal: z.string().min(1).max(500),
  outcome: z.string().min(1).max(1000),
  scope: scopeSchema,
  proof: z.string().max(500).optional(),
  standing: z.boolean().optional(),
  steps: z.array(stepSchema).max(20).optional(),
  sessionId: z.string().optional(),
  taskId: z.string().optional(),
}).openapi("IntentCreate");
const updateSchema = z.object({
  step: z.number().optional(), of: z.number().optional(), note: z.string().max(500).optional(),
  evidence: z.object({ text: z.string().max(2000).optional(), links: z.array(z.string()).max(20).optional() }).optional(),
  status: z.enum(["completed", "revoked"]).optional(),
}).openapi("IntentUpdate");
const idParam = z.object({ id: z.string().min(1) });

const listRoute = createRoute({
  method: "get", path: "/", tags: ["Intents"], summary: "List intents",
  description: "Agents' intents, newest first: goal, outcome, scope, status, usage. status=open: not closed yet.",
  request: { query: z.object({
    agent: z.string().optional(), status: z.enum(["open", ...INTENT_STATUSES] as [string, ...string[]]).optional(),
    sessionId: z.string().optional(), taskId: z.string().optional(), limit: z.string().optional(),
  }) },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Intents" } },
});
const getRoute = createRoute({
  method: "get", path: "/{id}", tags: ["Intents"], summary: "Get an intent",
  request: { params: idParam },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "The intent and its steps" }, 404: { content: { "application/json": { schema: err } }, description: "Not found" } },
});
const createIntentRoute = createRoute({
  method: "post", path: "/", tags: ["Intents"], summary: "Write an intent for an agent",
  description: "An intent written by a person (a standing job, or one for a conversation or task): active at once. Agents propose theirs with intent_propose.",
  request: { body: { content: { "application/json": { schema: createSchema } } } },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Created" }, 400: { content: { "application/json": { schema: err } }, description: "Invalid" }, 404: { content: { "application/json": { schema: err } }, description: "No such agent" } },
});
const updateRoute = createRoute({
  method: "patch", path: "/{id}", tags: ["Intents"], summary: "Update an intent",
  description: "Progress (step, of, note), evidence, or close it (completed, revoked).",
  request: { params: idParam, body: { content: { "application/json": { schema: updateSchema } } } },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Updated" }, 400: { content: { "application/json": { schema: err } }, description: "Invalid" } },
});
const revokeRoute = createRoute({
  method: "post", path: "/{id}/revoke", tags: ["Intents"], summary: "Revoke an intent",
  description: "Stop it and its steps: the calls it covered ask again.",
  request: { params: idParam },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Revoked" }, 400: { content: { "application/json": { schema: err } }, description: "Not open" } },
});

const unavailable = { ok: false, error: "intents are not available on this server", code: "UNAVAILABLE" };

export function intentRoutes(deps: IntentRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const by = (c: unknown) => deps.by?.(c) ?? "ui-operator";

  app.openapi(listRoute, (c) => {
    const q = c.req.valid("query");
    const limit = Number(q.limit);
    const intents = deps.service()?.intents.list({
      ...(q.agent ? { agent: q.agent } : {}), ...(q.status ? { status: q.status as never } : {}),
      ...(q.sessionId ? { sessionId: q.sessionId } : {}), ...(q.taskId ? { taskId: q.taskId } : {}),
      ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
    }) ?? [];
    return c.json({ ok: true, data: { intents } }, 200);
  });

  app.openapi(getRoute, (c) => {
    const { id } = c.req.valid("param");
    const service = deps.service();
    const intent = service?.intents.get(id);
    if (!intent) return c.json({ ok: false, error: `No intent ${id}`, code: "NOT_FOUND" }, 404);
    return c.json({ ok: true, data: { intent, children: service!.intents.children(id) } }, 200);
  });

  app.openapi(createIntentRoute, async (c) => {
    const b = c.req.valid("json");
    const service = deps.service();
    if (!service) return c.json(unavailable, 400);
    if (!(await deps.agent(b.agent))) return c.json({ ok: false, error: `No agent "${b.agent}"`, code: "NOT_FOUND" }, 404);
    const thread = b.sessionId ? { kind: "session" as const, id: b.sessionId } : b.taskId ? { kind: "task" as const, id: b.taskId } : undefined;
    const r = service.intents.create(b as unknown as IntentProposeArgs, { agent: b.agent, ...(thread ? { thread } : {}), by: by(c) });
    if (r.problems?.length) return c.json({ ok: false, error: r.problems.join("; "), code: "INVALID" }, 400);
    return c.json({ ok: true, data: { intent: r.intent, children: r.children ?? [] } }, 200);
  });

  app.openapi(updateRoute, (c) => {
    const { id } = c.req.valid("param");
    const service = deps.service();
    if (!service) return c.json(unavailable, 400);
    const r = service.intents.update({ id, ...c.req.valid("json") }, { by: by(c) });
    if (r.error) return c.json({ ok: false, error: r.error, code: "INVALID" }, 400);
    return c.json({ ok: true, data: { intent: r.intent } }, 200);
  });

  app.openapi(revokeRoute, (c) => {
    const { id } = c.req.valid("param");
    const service = deps.service();
    if (!service) return c.json(unavailable, 400);
    const r = service.intents.revoke(id, by(c));
    if (r.error) return c.json({ ok: false, error: r.error, code: "INVALID" }, 400);
    return c.json({ ok: true, data: { intent: r.intent } }, 200);
  });

  return app;
}

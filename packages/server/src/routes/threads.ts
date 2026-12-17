import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import {
  parseNewThreadEvents, renderThreadHeader, threadUpdateToEvents,
  type NewThreadEvent, type ThreadEvent, type ThreadRef, type ThreadState, type ThreadUpdateArgs,
} from "@polpo-ai/core/thread-state";

/** Thread state of conversations (docs/autonomy.md §8): a chat session or a task run. */
export interface ThreadRouteDeps {
  threadState: {
    get(thread: ThreadRef): Promise<ThreadState>;
    events(thread: ThreadRef, afterSeq?: number): Promise<ThreadEvent[]>;
    append(thread: ThreadRef, events: NewThreadEvent[], meta?: { agentName?: string }): Promise<{ state: ThreadState; events: ThreadEvent[] }>;
  };
  /** Whether the thread exists (a chat session or a task): 404 otherwise. */
  exists(thread: ThreadRef): Promise<boolean>;
}

const errorSchema = z.object({ ok: z.boolean(), error: z.string(), code: z.string() });
const params = z.object({
  kind: z.enum(["session", "task"]).openapi({ description: "session: a chat; task: a task run" }),
  id: z.string().min(1).max(160),
});

const getThreadRoute = createRoute({
  method: "get",
  path: "/{kind}/{id}",
  tags: ["Threads"],
  summary: "Get thread state",
  description: "Where a conversation stands: its goal, the topics touched (the current one, paused and closed ones, with summaries and when they were discussed), the intents being pursued, what waits for a person and the facts settled. `header` is the text the agent sees at the top of every turn.",
  request: { params },
  responses: {
    200: { content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } }, description: "Thread state" },
    404: { content: { "application/json": { schema: errorSchema } }, description: "No such conversation" },
  },
});

const listEventsRoute = createRoute({
  method: "get",
  path: "/{kind}/{id}/events",
  tags: ["Threads"],
  summary: "List thread events",
  description: "The thread's events, oldest first (append-only): who changed what and when (model, system, review, person).",
  request: { params, query: z.object({ after: z.string().optional().openapi({ description: "Only events after this seq" }) }) },
  responses: {
    200: { content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } }, description: "Events" },
    404: { content: { "application/json": { schema: errorSchema } }, description: "No such conversation" },
  },
});

const updateThreadRoute = createRoute({
  method: "post",
  path: "/{kind}/{id}",
  tags: ["Threads"],
  summary: "Update thread state",
  description: "Change a conversation's thread state as the person: with `update` (the same fields the agent's thread_update takes: goal, goal_status, topic, topic_goal, topic_summary, entities, close_topic, facts, unset_facts, note) and/or raw `events` (type + payload, e.g. topic.merge {id, into}, topic.update {id, title}).",
  request: {
    params,
    body: { content: { "application/json": { schema: z.object({ update: z.record(z.string(), z.any()).optional(), events: z.array(z.object({ type: z.string(), payload: z.record(z.string(), z.any()).optional() })).max(50).optional() }) } } },
  },
  responses: {
    200: { content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } }, description: "Updated thread state" },
    400: { content: { "application/json": { schema: errorSchema } }, description: "Nothing to apply" },
    404: { content: { "application/json": { schema: errorSchema } }, description: "No such conversation" },
  },
});

export function threadRoutes(getDeps: () => ThreadRouteDeps | undefined): OpenAPIHono {
  const app = new OpenAPIHono();
  const notFound = { ok: false, error: "Conversation not found", code: "NOT_FOUND" } as const;

  app.openapi(getThreadRoute, async (c) => {
    const deps = getDeps();
    const thread = c.req.valid("param") as ThreadRef;
    if (!deps || !(await deps.exists(thread))) return c.json(notFound, 404);
    const state = await deps.threadState.get(thread);
    return c.json({ ok: true, data: { thread, state, header: renderThreadHeader(state) } }, 200);
  });

  app.openapi(listEventsRoute, async (c) => {
    const deps = getDeps();
    const thread = c.req.valid("param") as ThreadRef;
    if (!deps || !(await deps.exists(thread))) return c.json(notFound, 404);
    const after = Number(c.req.valid("query").after);
    const events = await deps.threadState.events(thread, Number.isFinite(after) && after > 0 ? after : undefined);
    return c.json({ ok: true, data: { thread, events } }, 200);
  });

  app.openapi(updateThreadRoute, async (c) => {
    const deps = getDeps();
    const thread = c.req.valid("param") as ThreadRef;
    if (!deps || !(await deps.exists(thread))) return c.json(notFound, 404);
    const body = c.req.valid("json");
    const before = await deps.threadState.get(thread);
    const fromUpdate = body.update ? threadUpdateToEvents(body.update as ThreadUpdateArgs, before).map((e) => ({ ...e, source: "person" as const })) : [];
    const events = [...fromUpdate, ...parseNewThreadEvents(body.events ?? [], "person")];
    if (!events.length) return c.json({ ok: false, error: "Nothing to apply: pass update fields or events", code: "EMPTY" }, 400);
    const { state, events: stored } = await deps.threadState.append(thread, events);
    return c.json({ ok: true, data: { thread, state, header: renderThreadHeader(state), events: stored } }, 200);
  });

  return app;
}

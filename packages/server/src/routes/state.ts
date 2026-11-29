import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { UpdateMemorySchema } from "../schemas.js";
import { redactPolpoState, redactPolpoConfig, sanitizeTranscriptEntry } from "../security.js";
import { decodeCursor, encodeCursor } from "../pagination.js";

// ── Route definitions ─────────────────────────────────────────────────

const getStateRoute = createRoute({
  method: "get",
  path: "/state",
  tags: ["State"],
  summary: "Get state",
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Full state snapshot",
    },
  },
});

const getConfigRoute = createRoute({
  method: "get",
  path: "/orchestrator-config",
  tags: ["State"],
  summary: "Get orchestrator config",
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Orchestrator config",
    },
  },
});

const getMemoryRoute = createRoute({
  method: "get",
  path: "/memory",
  tags: ["Memory"],
  summary: "Get shared memory",
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ exists: z.boolean(), content: z.any() }) }) } },
      description: "Shared memory content",
    },
  },
});

const updateMemoryRoute = createRoute({
  method: "put",
  path: "/memory",
  tags: ["Memory"],
  summary: "Update shared memory",
  request: {
    body: { content: { "application/json": { schema: UpdateMemorySchema } } },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ saved: z.boolean() }) }) } },
      description: "Memory updated",
    },
  },
});

const getAgentMemoryRoute = createRoute({
  method: "get",
  path: "/memory/agent/{agentName}",
  tags: ["Memory"],
  summary: "Get agent-specific memory",
  request: {
    params: z.object({ agentName: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ exists: z.boolean(), content: z.any(), agent: z.string() }) }) } },
      description: "Agent memory content",
    },
  },
});

const updateAgentMemoryRoute = createRoute({
  method: "put",
  path: "/memory/agent/{agentName}",
  tags: ["Memory"],
  summary: "Update agent-specific memory",
  request: {
    params: z.object({ agentName: z.string() }),
    body: { content: { "application/json": { schema: UpdateMemorySchema } } },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ saved: z.boolean(), agent: z.string() }) }) } },
      description: "Agent memory updated",
    },
  },
});

const memoryOverviewRoute = createRoute({
  method: "get",
  path: "/memory/agents",
  tags: ["Memory"],
  summary: "Every agent's memory, previewed",
  description: "The shared memory and each agent's memory in one call: whether it exists, its length and the first `previewChars` characters (default 200, 0–2000). Read one in full with GET /memory or /memory/agent/{agentName}.",
  request: {
    query: z.object({
      previewChars: z.string().optional().openapi({ description: "Preview length in characters (default 200, max 2000)." }),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            ok: z.boolean(),
            data: z.object({
              shared: z.object({ exists: z.boolean(), length: z.number(), preview: z.string() }),
              agents: z.array(z.object({ agent: z.string(), exists: z.boolean(), length: z.number(), preview: z.string() })),
            }),
          }),
        },
      },
      description: "Memory previews",
    },
  },
});

const listLogsRoute = createRoute({
  method: "get",
  path: "/logs",
  tags: ["Logs"],
  summary: "List log sessions",
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "List of log sessions",
    },
  },
});

const getLogSessionRoute = createRoute({
  method: "get",
  path: "/logs/{sessionId}",
  tags: ["Logs"],
  summary: "Get log entries",
  description: "The session's entries, oldest first. Without query params: the full array (as before). With `tail`, `after` or `limit`: "
    + "`{ entries, cursor, hasMore, total? }`: `tail=N` the last N (initial load), `after=<cursor>` only what was logged since "
    + "(poll with the previous response's `cursor`), `limit` caps a page (`hasMore`: call again with `after=cursor`).",
  request: {
    params: z.object({ sessionId: z.string() }),
    query: z.object({
      tail: z.string().optional().openapi({ description: "Only the last N entries (1–5000)." }),
      after: z.string().optional().openapi({ description: "Opaque cursor from a previous response: only newer entries. 400 INVALID_CURSOR when unreadable." }),
      limit: z.string().optional().openapi({ description: "At most N entries (1–5000, default 500 in paged mode), oldest first." }),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Log entries for the session (array), or `{ entries, cursor, hasMore, total? }` with `tail`/`after`/`limit`",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "`after` is not a cursor this log returned (INVALID_CURSOR)",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Log store not available",
    },
  },
});

// ── Route handlers ────────────────────────────────────────────────────

/**
 * State, config, memory, and logs routes.
 */
export function stateRoutes(getDeps: () => {
  taskStore: any;
  getConfig: () => any;
  hasMemory: () => Promise<boolean>;
  getMemory: () => Promise<string>;
  saveMemory: (content: string) => Promise<void>;
  hasAgentMemory: (name: string) => Promise<boolean>;
  getAgentMemory: (name: string) => Promise<string>;
  saveAgentMemory: (name: string, content: string) => Promise<void>;
  getLogStore: () => any;
  /** Agent names for GET /memory/agents (absent: only the shared memory is listed). */
  listAgentNames?: () => Promise<string[]>;
}): OpenAPIHono {
  const app = new OpenAPIHono();

  // GET /state — full state snapshot
  app.openapi(getStateRoute, async (c) => {
    const deps = getDeps();
    return c.json({ ok: true, data: redactPolpoState(await deps.taskStore.getState()) });
  });

  // GET /orchestrator-config — orchestrator config
  app.openapi(getConfigRoute, (c) => {
    const deps = getDeps();
    const config = deps.getConfig();
    return c.json({ ok: true, data: config ? redactPolpoConfig(config) : config });
  });

  // GET /memory — shared memory
  app.openapi(getMemoryRoute, async (c) => {
    const deps = getDeps();
    return c.json({
      ok: true,
      data: {
        exists: await deps.hasMemory(),
        content: await deps.getMemory(),
      },
    });
  });

  // PUT /memory — update shared memory
  app.openapi(updateMemoryRoute, async (c) => {
    const deps = getDeps();
    const body = c.req.valid("json");
    await deps.saveMemory(body.content);
    return c.json({ ok: true, data: { saved: true } });
  });

  // GET /memory/agents — shared + every agent's memory, previewed (one call instead of one per agent)
  app.openapi(memoryOverviewRoute, async (c) => {
    const deps = getDeps();
    const raw = parseInt(c.req.valid("query").previewChars ?? "", 10);
    const chars = Number.isFinite(raw) ? Math.max(0, Math.min(2000, raw)) : 200;
    const preview = (content: unknown) => {
      const text = typeof content === "string" ? content : content == null ? "" : JSON.stringify(content);
      return { length: text.length, preview: text.slice(0, chars) };
    };
    const names = deps.listAgentNames ? await deps.listAgentNames().catch(() => [] as string[]) : [];
    const [shared, agents] = await Promise.all([
      (async () => {
        const exists = await deps.hasMemory().catch(() => false);
        return { exists, ...preview(exists ? await deps.getMemory().catch(() => "") : "") };
      })(),
      Promise.all(names.map(async (agent) => {
        const exists = await deps.hasAgentMemory(agent).catch(() => false);
        return { agent, exists, ...preview(exists ? await deps.getAgentMemory(agent).catch(() => "") : "") };
      })),
    ]);
    return c.json({ ok: true, data: { shared, agents } }, 200);
  });

  // GET /memory/agent/:agentName — agent-specific memory
  app.openapi(getAgentMemoryRoute, async (c) => {
    const deps = getDeps();
    const { agentName } = c.req.valid("param");
    return c.json({
      ok: true,
      data: {
        exists: await deps.hasAgentMemory(agentName),
        content: await deps.getAgentMemory(agentName),
        agent: agentName,
      },
    });
  });

  // PUT /memory/agent/:agentName — update agent-specific memory
  app.openapi(updateAgentMemoryRoute, async (c) => {
    const deps = getDeps();
    const { agentName } = c.req.valid("param");
    const body = c.req.valid("json");
    await deps.saveAgentMemory(agentName, body.content);
    return c.json({ ok: true, data: { saved: true, agent: agentName } });
  });

  // GET /logs — list log sessions
  app.openapi(listLogsRoute, async (c) => {
    const deps = getDeps();
    const logStore = deps.getLogStore();
    if (!logStore) {
      return c.json({ ok: true, data: [] });
    }
    return c.json({ ok: true, data: await logStore.listSessions() });
  });

  // GET /logs/:sessionId — get log entries for a session
  app.openapi(getLogSessionRoute, async (c) => {
    const deps = getDeps();
    const logStore = deps.getLogStore();
    if (!logStore) {
      return c.json({ ok: false, error: "Log store not available", code: "NOT_FOUND" }, 404);
    }
    const { sessionId } = c.req.valid("param");
    const entries = (await logStore.getSessionEntries(sessionId)).map((e: any) => sanitizeTranscriptEntry(e as unknown as Record<string, unknown>));
    const query = c.req.valid("query");
    if (query.tail === undefined && query.after === undefined && query.limit === undefined) return c.json({ ok: true, data: entries }, 200);

    // Cursor [ts, k]: past the first k entries logged at `ts` (a log is in time order; pruning
    // older entries does not move it, unlike an index).
    const tsOf = (e: any) => String(e?.ts ?? "");
    let start = 0;
    if (query.after !== undefined) {
      const cur = decodeCursor(query.after);
      if (!cur || typeof cur[0] !== "string" || typeof cur[1] !== "number") {
        return c.json({ ok: false, error: `after "${query.after}" is not a cursor this log returned`, code: "INVALID_CURSOR" }, 400);
      }
      const [ts, k] = cur as [string, number];
      let same = 0;
      start = entries.length;
      for (let i = 0; i < entries.length; i++) {
        const t = tsOf(entries[i]);
        if (t < ts) continue;
        if (t === ts && same < k) { same++; continue; }
        start = i;
        break;
      }
    }
    const clamp = (raw: string | undefined, fallback: number) => Math.max(1, Math.min(5000, parseInt(raw ?? "", 10) || fallback));
    let from = start;
    if (query.tail !== undefined) from = Math.max(start, entries.length - clamp(query.tail, 200));
    const cap = query.limit !== undefined || query.tail === undefined ? clamp(query.limit, 500) : Infinity;
    const to = Math.min(entries.length, from + cap);
    const window = entries.slice(from, to);
    /** Cursor past index i: its ts, and how many entries up to it share that ts. */
    const cursorAt = (i: number) => {
      const ts = tsOf(entries[i]);
      let k = 0;
      for (let j = 0; j <= i; j++) if (tsOf(entries[j]) === ts) k++;
      return encodeCursor([ts, k]);
    };
    const cursor = to > 0 ? cursorAt(to - 1) : query.after ?? null;
    return c.json({
      ok: true,
      data: { entries: window, cursor, hasMore: to < entries.length, ...(query.after === undefined ? { total: entries.length } : {}) },
    }, 200);
  });

  return app;
}

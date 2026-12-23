import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { ApproveRequestSchema, RejectRequestSchema } from "../schemas.js";
import { idOf, InvalidCursorError, invalidCursorBody, pageQuery, paginate, parseLimit, timeOf, wantsPage } from "../pagination.js";

/* ── Route definitions ─────────────────────────────────────────────── */

const listApprovalsRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Approvals"],
  summary: "List approval requests",
  request: {
    query: z.object({
      status: z.string().optional().openapi({ description: "pending, approved, rejected, timeout or withdrawn (nobody has to answer it any more: a newer version took its place, or what it was for is over); absent or \"all\": every status" }),
      taskId: z.string().optional(),
      sessionId: z.string().optional().openapi({ description: "Requests from this chat (an agent's action asked in it)" }),
      kind: z.enum(["gate", "action", "intent"]).optional().openapi({ description: "gate (a configured approval gate), action (one of an agent's actions), intent (a plan of actions)" }),
      ...pageQuery,
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Approval list. With `limit`/`cursor`: `{ approvals, nextCursor, hasMore }`, newest request first (id breaks ties).",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "`cursor` is not one this list returned (INVALID_CURSOR)",
    },
  },
});

const getApprovalRoute = createRoute({
  method: "get",
  path: "/{id}",
  tags: ["Approvals"],
  summary: "Get approval",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Approval details",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Approval not found",
    },
  },
});

const getApprovalContextRoute = createRoute({
  method: "get",
  path: "/{id}/context",
  tags: ["Approvals"],
  summary: "Get approval with its context",
  description: "The request with what a person needs to decide it: the question (the gate's name), the gate, the task (live, or the payload snapshot when it is gone) with its final message as markdown, the mission, the agent (name, display name, avatar, colour), lead/zone codes in the task title, the decision the agent asked for (options after «SCELTA RICHIESTA:» and the recommended one, or the summary of its result), the task's outcomes as attachments by kind with files API urls (fileUrl, downloadUrl), and the rejections left.",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Approval context",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Approval not found",
    },
  },
});

const approveRoute = createRoute({
  method: "post",
  path: "/{id}/approve",
  tags: ["Approvals"],
  summary: "Approve request",
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: { "application/json": { schema: ApproveRequestSchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Approval result",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "answer \"edit\" without editedArgs",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Approval not found",
    },
    409: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Already resolved",
    },
  },
});

const rejectRoute = createRoute({
  method: "post",
  path: "/{id}/reject",
  tags: ["Approvals"],
  summary: "Reject with feedback, or ask for changes",
  description: "With answer \"revise\" on an agent's action or plan nothing runs and the agent asks again with a new version (preview.revision: its number, what was asked, what changed); the old request never stays pending.",
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: RejectRequestSchema } } },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Rejection result",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Bad request",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Approval not found",
    },
    409: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Already resolved or max rejections reached",
    },
  },
});

/* ── Handlers ──────────────────────────────────────────────────────── */

/**
 * Approval routes.
 *
 * GET  /approvals           — list approvals (optional ?status=pending|approved|rejected|timeout|withdrawn; absent or all: every status)
 * GET  /approvals/:id       — get single approval request
 * GET  /approvals/:id/context — the request with its task, mission, agent, decision and attachments
 * POST /approvals/:id/approve — approve a pending request
 * POST /approvals/:id/reject  — reject with feedback (task retries with notes); answer "revise": ask for a new version
 */
export function approvalRoutes(getDeps: () => {
  getAllApprovals: (status?: string) => Promise<any[]>;
  getApprovalRequest: (id: string) => Promise<any>;
  approveRequest: (id: string, resolvedBy?: string, note?: string, resolution?: { answer: "once" | "always" | "edit"; editedArgs?: unknown }) => Promise<any>;
  rejectRequest: (id: string, feedback: string, resolvedBy?: string, resolution?: { answer: "revise" | "no" }) => Promise<any>;
  canRejectRequest: (id: string) => Promise<any>;
  /** The request with what a person needs to decide it (ApprovalContext); undefined: not found. */
  getApprovalContext?: (id: string) => Promise<any>;
}): OpenAPIHono {
  const app = new OpenAPIHono();

  // GET /approvals — list all approval requests
  app.openapi(listApprovalsRoute, async (c) => {
    const deps = getDeps();
    const query = c.req.valid("query");
    // no status, or "all": every request (pending and resolved)
    const status = (query.status && query.status !== "all" ? query.status : undefined) as "pending" | "approved" | "rejected" | "timeout" | "withdrawn" | undefined;
    const taskId = query.taskId;

    let data = await deps.getAllApprovals(status);
    // a task's requests: its gates and the actions its runs asked
    if (taskId) data = data.filter(r => r.taskId === taskId || r.origin?.taskId === taskId);
    if (query.sessionId) data = data.filter(r => r.origin?.sessionId === query.sessionId);
    if (query.kind) data = data.filter(r => (r.kind ?? "gate") === query.kind);

    if (wantsPage(query)) {
      try {
        const page = paginate(data, { limit: parseLimit(query.limit), cursor: query.cursor, key: (r) => [timeOf(r, "requestedAt", "createdAt", "updatedAt"), idOf(r)] });
        return c.json({ ok: true, data: { approvals: page.items, nextCursor: page.nextCursor, hasMore: page.hasMore } }, 200);
      } catch (err) {
        if (err instanceof InvalidCursorError) return c.json(invalidCursorBody(err), 400);
        throw err;
      }
    }
    return c.json({ ok: true, data }, 200);
  });

  // GET /approvals/:id — get single approval request
  app.openapi(getApprovalRoute, async (c) => {
    const deps = getDeps();
    const { id } = c.req.valid("param");
    const request = await deps.getApprovalRequest(id);
    if (!request) {
      return c.json({ ok: false, error: "Approval request not found", code: "NOT_FOUND" }, 404);
    }
    return c.json({ ok: true, data: request }, 200);
  });

  // GET /approvals/:id/context — the request with its task, mission, agent, decision and attachments
  app.openapi(getApprovalContextRoute, async (c) => {
    const deps = getDeps();
    const { id } = c.req.valid("param");
    const context = deps.getApprovalContext ? await deps.getApprovalContext(id) : undefined;
    if (!context) {
      return c.json({ ok: false, error: "Approval request not found", code: "NOT_FOUND" }, 404);
    }
    return c.json({ ok: true, data: context }, 200);
  });

  // POST /approvals/:id/approve — approve a pending request
  app.openapi(approveRoute, async (c) => {
    const deps = getDeps();
    const { id } = c.req.valid("param");

    // Body is optional — approve can work with no payload
    let resolvedBy: string | undefined;
    let note: string | undefined;
    let resolution: { answer: "once" | "always" | "edit"; editedArgs?: unknown } | undefined;
    try {
      const body = c.req.valid("json");
      resolvedBy = body.resolvedBy;
      note = body.note;
      if (body.answer) resolution = { answer: body.answer, ...(body.answer === "edit" && body.editedArgs ? { editedArgs: body.editedArgs } : {}) };
    } catch {
      // Empty body or parse error — that's fine, use defaults
    }
    if (resolution?.answer === "edit" && resolution.editedArgs === undefined) {
      return c.json({ ok: false, error: "answer \"edit\" needs editedArgs", code: "INVALID" }, 400);
    }

    const result = await deps.approveRequest(id, resolvedBy, note, resolution);
    if (!result) {
      // Could be not found or already resolved
      const existing = await deps.getApprovalRequest(id);
      if (!existing) {
        return c.json({ ok: false, error: "Approval request not found", code: "NOT_FOUND" }, 404);
      }
      return c.json({
        ok: false,
        error: `Request already resolved with status: ${existing.status}`,
        code: "CONFLICT",
      }, 409);
    }

    return c.json({ ok: true, data: result }, 200);
  });

  // POST /approvals/:id/reject — reject with feedback, task retries with notes
  app.openapi(rejectRoute, async (c) => {
    const deps = getDeps();
    const { id } = c.req.valid("param");

    const body = c.req.valid("json");
    if (!body.feedback) {
      return c.json({ ok: false, error: "feedback is required for rejection", code: "BAD_REQUEST" }, 400);
    }

    // Check if rejection is allowed (max rejections)
    const check = await deps.canRejectRequest(id);
    if (!check.allowed) {
      const existing = await deps.getApprovalRequest(id);
      if (!existing) {
        return c.json({ ok: false, error: "Approval request not found", code: "NOT_FOUND" }, 404);
      }
      if (existing.status !== "pending") {
        return c.json({
          ok: false,
          error: `Request already resolved with status: ${existing.status}`,
          code: "CONFLICT",
        }, 409);
      }
      return c.json({
        ok: false,
        error: `Max rejections reached (${check.rejectionCount}/${check.maxRejections}). Only approve is available.`,
        code: "CONFLICT",
      }, 409);
    }

    const result = await deps.rejectRequest(id, body.feedback, body.resolvedBy, body.answer ? { answer: body.answer } : undefined);
    if (!result) {
      return c.json({ ok: false, error: "Failed to reject request", code: "CONFLICT" }, 409);
    }

    return c.json({ ok: true, data: result }, 200);
  });

  return app;
}

import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { SendNotificationSchema } from "../schemas.js";
import { InvalidCursorError, invalidCursorBody, paginate, parseLimit } from "../pagination.js";

/** Rows read for the paged history (the store prunes to its own cap well below this). */
const NOTIFICATION_PAGE_SCAN = 10_000;

/* ── Route definitions ─────────────────────────────────────────────── */

const listNotificationsRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Notifications"],
  summary: "List notification history",
  request: {
    query: z.object({
      limit: z.string().optional().openapi({ description: "Most rows (default 100, max 500). In paged mode: the page size (default 50, max 200)." }),
      status: z.string().optional(),
      channel: z.string().optional(),
      rule: z.string().optional(),
      cursor: z.string().optional().openapi({ description: "Paged mode (`cursor` present, empty for the first page): `{ notifications, nextCursor, hasMore }`, newest first (id breaks ties); pass `nextCursor` for the next page. Without it: the newest `limit` as an array, as before." }),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Notification list",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "`cursor` is not one this list returned (INVALID_CURSOR)",
    },
  },
});

const notificationStatsRoute = createRoute({
  method: "get",
  path: "/stats",
  tags: ["Notifications"],
  summary: "Notification summary counts",
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Notification stats",
    },
  },
});

const sendNotificationRoute = createRoute({
  method: "post",
  path: "/send",
  tags: ["Notifications"],
  summary: "Send notification",
  request: {
    body: { content: { "application/json": { schema: SendNotificationSchema } } },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Notification sent",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Not configured or send failed",
    },
  },
});

const listRulesRoute = createRoute({
  method: "get",
  path: "/rules",
  tags: ["Notifications"],
  summary: "List notification rules",
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.array(z.any()) }) } },
      description: "Notification rules",
    },
  },
});

const createRuleRoute = createRoute({
  method: "post",
  path: "/rules",
  tags: ["Notifications"],
  summary: "Create notification rule",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            name: z.string().min(1),
            events: z.array(z.string().min(1)).min(1),
            channels: z.array(z.string().min(1)).optional(),
            condition: z.any().optional(),
            severity: z.enum(["info", "warning", "critical"]).optional(),
            cooldownMs: z.number().int().min(0).optional(),
            actions: z.array(z.any()).optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Rule created",
    },
    400: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Not configured",
    },
  },
});

const deleteRuleRoute = createRoute({
  method: "delete",
  path: "/rules/{ruleId}",
  tags: ["Notifications"],
  summary: "Delete notification rule",
  request: {
    params: z.object({ ruleId: z.string() }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ deleted: z.boolean() }) }) } },
      description: "Rule deleted",
    },
    404: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
      description: "Rule not found",
    },
  },
});

/* ── Handlers ──────────────────────────────────────────────────────── */

/**
 * Notification history, rules, and direct send routes.
 */
export function notificationRoutes(getDeps: () => {
  getNotificationRouter: () => any;
}): OpenAPIHono {
  const app = new OpenAPIHono();

  // GET /notifications — list notification history
  app.openapi(listNotificationsRoute, async (c) => {
    const deps = getDeps();
    const router = deps.getNotificationRouter();
    const store = router?.getStore();

    if (!store) {
      return c.json({ ok: true, data: [], message: "Notification store not configured" }, 200);
    }

    const query = c.req.valid("query");
    // paged mode reads up to the history's cap and pages it in memory (the store keeps the newest N)
    const paged = query.cursor !== undefined;
    const limit = paged ? NOTIFICATION_PAGE_SCAN : Math.min(parseInt(query.limit ?? "100", 10) || 100, 500);
    const status = query.status as "sent" | "failed" | undefined;
    const channel = query.channel;
    const rule = query.rule;

    let data;
    if (status) {
      data = await store.listByStatus(status, limit);
    } else if (channel) {
      data = await store.listByChannel(channel, limit);
    } else if (rule) {
      data = await store.listByRule(rule, limit);
    } else {
      data = await store.list(limit);
    }

    if (paged) {
      try {
        const page = paginate(data, { limit: parseLimit(query.limit), cursor: query.cursor, key: (n: any) => [String(n.timestamp ?? ""), String(n.id ?? "")] });
        return c.json({ ok: true, data: { notifications: page.items, nextCursor: page.nextCursor, hasMore: page.hasMore } }, 200);
      } catch (err) {
        if (err instanceof InvalidCursorError) return c.json(invalidCursorBody(err), 400);
        throw err;
      }
    }
    return c.json({ ok: true, data }, 200);
  });

  // GET /notifications/stats — notification summary
  app.openapi(notificationStatsRoute, async (c) => {
    const deps = getDeps();
    const router = deps.getNotificationRouter();
    const store = router?.getStore();

    if (!store) {
      return c.json({ ok: true, data: { total: 0, sent: 0, failed: 0 } });
    }

    return c.json({
      ok: true,
      data: {
        total: await store.count(),
        sent: await store.count("sent"),
        failed: await store.count("failed"),
      },
    });
  });

  // POST /notifications/send — send a notification directly (with optional delay)
  app.openapi(sendNotificationRoute, async (c) => {
    const deps = getDeps();
    const router = deps.getNotificationRouter();

    if (!router) {
      return c.json(
        { ok: false, error: "Notification system not configured", code: "NOT_CONFIGURED" },
        400,
      );
    }

    const body = c.req.valid("json");

    try {
      const result = await router.sendDirect({
        channel: body.channel,
        title: body.title,
        body: body.body,
        severity: body.severity,
        delayMs: body.delayMs,
        ...(body.throwOnError ? { throwOnError: true } : {}),
        ...(body.to || body.threadTs ? { target: { ...(body.to ? { chatId: body.to } : {}), ...(body.threadTs ? { threadTs: body.threadTs } : {}) } } : {}),
      });

      return c.json({ ok: true, data: result }, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json(
        { ok: false, error: msg, code: "SEND_FAILED" },
        400,
      );
    }
  });

  // GET /notifications/rules — list notification rules
  app.openapi(listRulesRoute, (c) => {
    const deps = getDeps();
    const router = deps.getNotificationRouter();
    if (!router) {
      return c.json({ ok: true, data: [] });
    }
    return c.json({ ok: true, data: router.getRules() });
  });

  // POST /notifications/rules — create a notification rule
  app.openapi(createRuleRoute, (c) => {
    const deps = getDeps();
    const router = deps.getNotificationRouter();
    if (!router) {
      return c.json({ ok: false, error: "Notification system not configured", code: "NOT_CONFIGURED" }, 400);
    }

    const body = c.req.valid("json");
    const ruleId = `rule-${Date.now().toString(36)}`;
    const rule = {
      id: ruleId,
      name: body.name,
      events: body.events,
      channels: body.channels ?? [],
      condition: body.condition,
      severity: body.severity ?? "info" as const,
      cooldownMs: body.cooldownMs,
      actions: body.actions,
    };

    router.addRule(rule);
    return c.json({ ok: true, data: rule }, 201);
  });

  // DELETE /notifications/rules/:ruleId — delete a notification rule
  app.openapi(deleteRuleRoute, (c) => {
    const deps = getDeps();
    const router = deps.getNotificationRouter();
    if (!router) {
      return c.json({ ok: false, error: "Notification system not configured", code: "NOT_FOUND" }, 404);
    }

    const { ruleId } = c.req.valid("param");
    const removed = router.removeRule(ruleId);
    if (!removed) {
      return c.json({ ok: false, error: `Rule "${ruleId}" not found`, code: "NOT_FOUND" }, 404);
    }
    return c.json({ ok: true, data: { deleted: true } }, 200);
  });

  return app;
}

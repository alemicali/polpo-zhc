import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";

/**
 * Lightweight counts endpoint — exposes just the cardinality of each
 * top-level collection. Lets dashboards (mobile AccountScreen, web
 * sidebar badges) render "N tasks / M missions / K agents" without
 * paying the cost of fetching the full lists.
 *
 * Each thunk runs in parallel and degrades to `null` on error so a
 * single failing store doesn't break the whole response.
 */

const countsRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Counts"],
  summary: "Cardinality of tasks/missions/agents",
  request: {
    query: z.object({
      byStatus: z.enum(["true", "false"]).optional().openapi({
        description: "`true` adds `tasksByStatus`: tasks per status (`{ pending: 3, in_progress: 1, done: 40, … }`, only statuses with tasks), counted in the store (SQL GROUP BY) without loading the tasks.",
      }),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            ok: z.boolean(),
            data: z.object({
              tasks: z.number().nullable(),
              missions: z.number().nullable(),
              agents: z.number().nullable(),
              tasksByStatus: z.record(z.string(), z.number()).nullable().optional(),
            }),
          }),
        },
      },
      description: "Counts",
    },
  },
});

export function countsRoutes(getDeps: () => {
  getAllTasks: () => Promise<any[]>;
  /** Tasks per status without loading them (SQL GROUP BY); absent → counted from getAllTasks. */
  countTasksByStatus?: () => Promise<Record<string, number>>;
  getAllMissions: () => Promise<any[]>;
  getAgents: () => Promise<any[]>;
}): OpenAPIHono {
  const app = new OpenAPIHono();

  app.openapi(countsRoute, async (c) => {
    const deps = getDeps();
    const { byStatus } = c.req.valid("query");
    // per status from the store when it can count in SQL, else from the loaded list
    const statusCounts = (): Promise<Record<string, number>> => deps.countTasksByStatus
      ? deps.countTasksByStatus()
      : deps.getAllTasks().then((all) => {
        const out: Record<string, number> = {};
        for (const t of all) { const s = String(t?.status ?? "unknown"); out[s] = (out[s] ?? 0) + 1; }
        return out;
      });
    const sum = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0);
    const [byStatusCounts, missions, agents] = await Promise.all([
      (byStatus === "true" || deps.countTasksByStatus ? statusCounts() : Promise.resolve(undefined)).catch(() => null),
      deps.getAllMissions().then(a => a.length).catch(() => null),
      deps.getAgents().then(a => a.length).catch(() => null),
    ]);
    const tasks = byStatusCounts ? sum(byStatusCounts)
      : byStatusCounts === null ? null
      : await deps.getAllTasks().then(a => a.length).catch(() => null);
    return c.json({ ok: true, data: { tasks, missions, agents, ...(byStatus === "true" ? { tasksByStatus: byStatusCounts ?? null } : {}) } });
  });

  return app;
}

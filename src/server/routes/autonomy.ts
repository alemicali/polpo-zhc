/**
 * Autonomy: what agents do alone, ask first or never do (docs/autonomy.md).
 *
 *   GET    /api/v1/autonomy                              the instance policy (with team policies), the level table, the built-in rules
 *   PUT    /api/v1/autonomy                              { ceiling?, untrustedCeiling?, rules?, teams? } — the instance policy (null: remove)
 *   GET    /api/v1/autonomy/agents/{name}                an agent's policy, its "always" answers and its effective levels
 *   PUT    /api/v1/autonomy/agents/{name}                { level?, ceiling?, rules? } (null: back to the defaults)
 *   DELETE /api/v1/autonomy/agents/{name}/always/{id}    forget one "always" answer
 *   POST   /api/v1/autonomy/simulate                     { tool, agent?, context?, args?, audience?, amount? } → the decision and why (nothing runs)
 *   GET    /api/v1/autonomy/decisions                    ?agent&decision&tool&sessionId&taskId&limit — the decision log, newest first
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  AUTONOMY_CONTEXTS, AUTONOMY_DECISIONS, AUTONOMY_LEVELS, DEFAULT_LEVELS, EFFECTS, LEVEL_NAMES, agentLevel, effectOf, levelTableRows, seedRules,
  validateAutonomyPolicy, type AutonomyContext, type AutonomyPolicy,
} from "@polpo-ai/core/autonomy";
import type { AgentConfig } from "@polpo-ai/core";
import type { AutonomyService } from "../../autonomy/service.js";

export interface AutonomyRouteDeps {
  service: () => AutonomyService | undefined;
  settings: () => AutonomyPolicy | undefined;
  saveSettings: (policy: AutonomyPolicy | undefined) => Promise<void>;
  agent: (name: string) => Promise<AgentConfig | undefined>;
  saveAgent: (name: string, policy: AutonomyPolicy | undefined) => Promise<void>;
}

const ok = z.object({ ok: z.boolean(), data: z.any() });
const err = z.object({ ok: z.boolean(), error: z.string(), code: z.string().optional() });
const ruleSchema = z.object({
  id: z.string().min(1).max(120),
  match: z.object({
    tools: z.array(z.string()).optional().openapi({ description: "Tool names or globs (mcp__gmail__send*)" }),
    effect: z.array(z.enum(EFFECTS as [string, ...string[]])).optional(),
    connector: z.string().optional(),
    audience: z.array(z.enum(["self", "known", "new", "public"])).optional(),
    amountOver: z.number().optional(),
    context: z.array(z.enum(AUTONOMY_CONTEXTS as [string, ...string[]])).optional(),
    topic: z.string().optional(),
    hours: z.string().optional().openapi({ description: "HH:MM-HH:MM, local time" }),
  }),
  decision: z.enum(AUTONOMY_DECISIONS as [string, ...string[]]),
  note: z.string().max(300).optional(),
}).openapi("AutonomyRule");
const levelSchema = z.enum(AUTONOMY_LEVELS as [string, ...string[]]);
const policySchema = z.object({
  ceiling: levelSchema.optional(),
  untrustedCeiling: levelSchema.optional(),
  level: z.union([levelSchema, z.record(z.string(), levelSchema)]).optional(),
  rules: z.array(ruleSchema).max(200).optional(),
  teams: z.record(z.string(), z.object({ ceiling: levelSchema.optional(), rules: z.array(ruleSchema).max(200).optional() })).optional(),
}).openapi("AutonomyPolicy");

const getRoute = createRoute({
  method: "get", path: "/", tags: ["Autonomy"], summary: "Autonomy policy",
  description: "The instance's autonomy policy (ceiling, ceiling for people who are not the owner, rules, team policies), the L0–L4 level table by effect, the built-in rules that keep today's behaviour and the default levels.",
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Policy" } },
});
const putRoute = createRoute({
  method: "put", path: "/", tags: ["Autonomy"], summary: "Set the autonomy policy",
  description: "Replace the instance's autonomy policy. Rules: a deny from any layer wins, the most specific rule decides, ceilings only lower.",
  request: { body: { content: { "application/json": { schema: policySchema.nullable() } } } },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Saved" }, 400: { content: { "application/json": { schema: err } }, description: "Invalid policy" } },
});
const agentGetRoute = createRoute({
  method: "get", path: "/agents/{name}", tags: ["Autonomy"], summary: "An agent's autonomy",
  description: "The agent's level (per context) and rules, the actions a person allowed always, and the level it actually gets in each context (after ceilings).",
  request: { params: z.object({ name: z.string() }) },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Agent policy" }, 404: { content: { "application/json": { schema: err } }, description: "No such agent" } },
});
const agentPutRoute = createRoute({
  method: "put", path: "/agents/{name}", tags: ["Autonomy"], summary: "Set an agent's autonomy",
  description: "Replace the agent's autonomy: level (one, or per context: chat, task, endpoint, channel_peer), ceiling and rules. null: back to the defaults (chat L2, task L3).",
  request: { params: z.object({ name: z.string() }), body: { content: { "application/json": { schema: policySchema.nullable() } } } },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Saved" }, 400: { content: { "application/json": { schema: err } }, description: "Invalid policy" }, 404: { content: { "application/json": { schema: err } }, description: "No such agent" } },
});
const alwaysDeleteRoute = createRoute({
  method: "delete", path: "/agents/{name}/always/{id}", tags: ["Autonomy"], summary: "Forget an \"always\" answer",
  description: "The agent asks again before that action.",
  request: { params: z.object({ name: z.string(), id: z.string() }) },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Removed" }, 404: { content: { "application/json": { schema: err } }, description: "Not found" } },
});
const simulateRoute = createRoute({
  method: "post", path: "/simulate", tags: ["Autonomy"], summary: "Simulate a decision",
  description: "What the gate would decide for a tool call, and why (layer and rule). Nothing runs and nothing is logged.",
  request: { body: { content: { "application/json": { schema: z.object({
    tool: z.string().min(1), agent: z.string().optional(), context: z.enum(AUTONOMY_CONTEXTS as [string, ...string[]]).optional(),
    args: z.record(z.string(), z.any()).optional(), audience: z.enum(["self", "known", "new", "public"]).optional(), amount: z.number().optional(),
    sessionId: z.string().optional(),
  }) } } } },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Decision" } },
});
const decisionsRoute = createRoute({
  method: "get", path: "/decisions", tags: ["Autonomy"], summary: "Decision log",
  description: "Every decision that was not a plain read: what ran alone, what was announced, asked or refused, with why. Newest first.",
  request: { query: z.object({
    agent: z.string().optional(), decision: z.enum(AUTONOMY_DECISIONS as [string, ...string[]]).optional(), tool: z.string().optional(),
    sessionId: z.string().optional(), taskId: z.string().optional(), limit: z.string().optional(),
  }) },
  responses: { 200: { content: { "application/json": { schema: ok } }, description: "Decisions" } },
});

const clean = (p: AutonomyPolicy | null | undefined): AutonomyPolicy | undefined => {
  if (!p) return undefined;
  const out: AutonomyPolicy = {};
  if (p.ceiling) out.ceiling = p.ceiling;
  if (p.untrustedCeiling) out.untrustedCeiling = p.untrustedCeiling;
  if (p.level) out.level = p.level;
  if (p.rules?.length) out.rules = p.rules;
  if (p.teams && Object.keys(p.teams).length) out.teams = p.teams;
  return Object.keys(out).length ? out : undefined;
};

export function autonomyRoutes(deps: AutonomyRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();

  app.openapi(getRoute, (c) => c.json({ ok: true, data: {
    policy: deps.settings() ?? {},
    levels: AUTONOMY_LEVELS.map((id) => ({ id, name: LEVEL_NAMES[id] })),
    table: levelTableRows(),
    seeded: seedRules(),
    defaults: DEFAULT_LEVELS,
    contexts: AUTONOMY_CONTEXTS,
    effects: EFFECTS,
  } }, 200));

  app.openapi(putRoute, async (c) => {
    const body = c.req.valid("json") as AutonomyPolicy | null;
    const problems = validateAutonomyPolicy(body, "instance");
    if (problems.length) return c.json({ ok: false, error: problems.join("; "), code: "INVALID" }, 400);
    await deps.saveSettings(clean(body));
    return c.json({ ok: true, data: { policy: deps.settings() ?? {} } }, 200);
  });

  const agentView = async (name: string, a: AgentConfig) => {
    const instance = deps.settings();
    const levels = Object.fromEntries(AUTONOMY_CONTEXTS.map((ctx) => {
      const want = agentLevel(a.autonomy, ctx as AutonomyContext);
      const caps = [instance?.ceiling, a.autonomy?.ceiling].filter(Boolean) as string[];
      const lowest = caps.reduce((m, l) => (AUTONOMY_LEVELS.indexOf(l as never) < AUTONOMY_LEVELS.indexOf(m as never) ? l : m), want);
      return [ctx, lowest];
    }));
    return { agent: name, policy: a.autonomy ?? {}, always: deps.service()?.alwaysRules(name) ?? [], effectiveLevels: levels };
  };

  app.openapi(agentGetRoute, async (c) => {
    const { name } = c.req.valid("param");
    const a = await deps.agent(name);
    if (!a) return c.json({ ok: false, error: `No agent "${name}"`, code: "NOT_FOUND" }, 404);
    return c.json({ ok: true, data: await agentView(name, a) }, 200);
  });

  app.openapi(agentPutRoute, async (c) => {
    const { name } = c.req.valid("param");
    if (!(await deps.agent(name))) return c.json({ ok: false, error: `No agent "${name}"`, code: "NOT_FOUND" }, 404);
    const body = c.req.valid("json") as AutonomyPolicy | null;
    const problems = validateAutonomyPolicy(body, "agent");
    if (problems.length) return c.json({ ok: false, error: problems.join("; "), code: "INVALID" }, 400);
    await deps.saveAgent(name, clean(body));
    return c.json({ ok: true, data: await agentView(name, (await deps.agent(name))!) }, 200);
  });

  app.openapi(alwaysDeleteRoute, async (c) => {
    const { name, id } = c.req.valid("param");
    const removed = deps.service()?.removeAlways(name, id) ?? false;
    if (!removed) return c.json({ ok: false, error: `No "always" answer ${id} for ${name}`, code: "NOT_FOUND" }, 404);
    return c.json({ ok: true, data: { removed: true } }, 200);
  });

  app.openapi(simulateRoute, async (c) => {
    const b = c.req.valid("json");
    const service = deps.service();
    if (!service) return c.json({ ok: true, data: { decision: "auto", reason: "the autonomy policy is not loaded", effect: effectOf(b.tool) } }, 200);
    const result = await service.decide(
      { tool: b.tool, ...(b.args ? { args: b.args } : {}), ...(b.audience ? { audience: b.audience } : {}), ...(b.amount !== undefined ? { amount: b.amount } : {}) },
      { ...(b.agent ? { agent: b.agent } : {}), context: (b.context as AutonomyContext) ?? "chat", ...(b.sessionId ? { thread: { kind: "session" as const, id: b.sessionId } } : {}), dryRun: true },
    );
    return c.json({ ok: true, data: result }, 200);
  });

  app.openapi(decisionsRoute, (c) => {
    const q = c.req.valid("query");
    const limit = Number(q.limit);
    const items = deps.service()?.decisions({
      ...(q.agent ? { agent: q.agent } : {}), ...(q.decision ? { decision: q.decision } : {}), ...(q.tool ? { tool: q.tool } : {}),
      ...(q.sessionId ? { sessionId: q.sessionId } : {}), ...(q.taskId ? { taskId: q.taskId } : {}),
      ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
    }) ?? [];
    return c.json({ ok: true, data: { decisions: items } }, 200);
  });

  return app;
}

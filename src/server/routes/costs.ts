/**
 * Costs: where the money goes (docs/costs.md).
 *
 *   GET    /api/v1/costs/summary                    ?range=today|7d|30d|month|custom&from&to → totals, daily trend, top rows, computers, budget
 *   GET    /api/v1/costs/breakdown                  ?by=agent|mission|group|playbook|phase|engine|provider|model|computer|kind|source|task|day&range…&limit
 *   GET    /api/v1/costs/by-provider                ?range…&limit → totals and the split by engine, provider and model (subscriptions, unpriced apart)
 *   GET    /api/v1/costs/computers                  ?range… → compute estimates (uptime × rate) per remote computer
 *   GET    /api/v1/costs/external                   ?range…&source&missionId&taskId&agent&limit → reported external costs, newest first
 *   POST   /api/v1/costs/external                   { source, amountUsd | units+unitCostUsd, description?, estimated?, category?, taskId?, missionId?, agent?, at? }
 *   DELETE /api/v1/costs/external/{id}              remove a mistaken report
 *   GET    /api/v1/costs/budget                     the monthly budget and the missions' budgets, with the thresholds reached
 *   PUT    /api/v1/costs/budget                     { monthlyBudgetUsd?: number | null, thresholds?: number[] | null }
 *   PUT    /api/v1/costs/budget/missions/{id}       { budgetUsd: number | null } (Mission.budgetUsd)
 *   GET    /api/v1/costs/settings                   settings.costs with the default compute rates
 *   PUT    /api/v1/costs/settings                   settings.costs (rates, per-computer rates, subscription input share, budget)
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  COST_DIMENSIONS, COST_RANGES, DEFAULT_BUDGET_THRESHOLDS, DEFAULT_COMPUTE_RATES, DEFAULT_SUBSCRIPTION_INPUT_SHARE, normalizeCostSettings,
  type CostDimension, type CostSettings,
} from "@polpo-ai/core";
import type { CostService } from "../../costs/service.js";

export interface CostRouteDeps {
  service: () => CostService | undefined;
  settings: () => CostSettings | undefined;
  /** Save settings.costs (undefined: remove it) and reload the configuration. */
  saveSettings: (costs: CostSettings | undefined) => Promise<void>;
  /** Set or clear a mission's budget; undefined when there is no such mission. */
  setMissionBudget: (id: string, budgetUsd: number | undefined) => Promise<{ id: string; name: string; budgetUsd?: number } | undefined>;
  /** Who reports an external cost (a person, Polpo, an agent, an MCP client). */
  reportedBy: (c: never) => string | undefined;
}

// ── Schemas (OpenAPI) ─────────────────────────────────────────────────

const rangeQuery = {
  range: z.enum(COST_RANGES as [string, ...string[]]).optional().openapi({ description: "today, 7d, 30d (default), month, custom (from/to)" }),
  from: z.string().optional().openapi({ description: "custom: the first day, YYYY-MM-DD (local)", example: "2026-11-01" }),
  to: z.string().optional().openapi({ description: "custom: the last day, YYYY-MM-DD (included; default today)", example: "2026-11-29" }),
};
const rowSchema = z.object({
  key: z.string(), label: z.string(), meteredUsd: z.number(), runsUsd: z.number(), chatUsd: z.number(), mediaUsd: z.number(), externalUsd: z.number(),
  tokens: z.number(), subscriptionTokens: z.number(), subscriptionListUsd: z.number(), subscriptionEntries: z.number(),
  unpricedTokens: z.number().openapi({ description: "Metered tokens without a known price (part of tokens): their cost is unknown, not $0" }), unpricedEntries: z.number(),
  entries: z.number(), billing: z.enum(["metered", "subscription", "unpriced", "mixed"]).openapi({ description: "metered (priced), subscription (a personal plan: not billed per call), unpriced (tokens, no price) or mixed" }),
  share: z.number(),
  engines: z.array(z.string()).optional().openapi({ description: "by-provider: the engines a provider's or a model's spend ran on" }),
  providers: z.array(z.string()).optional().openapi({ description: "by-provider: the providers that billed an engine's or a model's spend" }),
  missions: z.number().optional(), perMissionUsd: z.number().optional(), computeEstimateUsd: z.number().optional(), budgetUsd: z.number().optional(), status: z.string().optional(),
}).openapi("CostBreakdownRow");
const computerSchema = z.object({
  id: z.string(), name: z.string(), kind: z.string(), hours: z.number(), ratePerHourUsd: z.number(), rateSource: z.enum(["computer", "settings", "default"]),
  cpus: z.number().optional(), memoryGb: z.number().optional(), usd: z.number(), lifetimeHours: z.number(), lifetimeUsd: z.number(), partial: z.boolean(),
  status: z.string(), byDay: z.record(z.string(), z.number()),
}).openapi("ComputerCostEstimate");
const budgetStatusSchema = z.object({
  budgetUsd: z.number(), spentUsd: z.number(), used: z.number(), remainingUsd: z.number(), thresholds: z.array(z.number()), reached: z.array(z.number()),
  over: z.boolean(), period: z.string().optional(),
}).openapi("BudgetStatus");
const totalsSchema = z.object({
  meteredUsd: z.number(), runsUsd: z.number(), chatUsd: z.number(), mediaUsd: z.number(), externalUsd: z.number(), estimatedUsd: z.number(), tokens: z.number(),
  subscription: z.object({ tokens: z.number(), listUsd: z.number(), entries: z.number() }),
  unpriced: z.object({ tokens: z.number(), entries: z.number() }).openapi({ description: "Metered entries without a known price (in tokens and entries, $0 in the spend): cost unknown" }),
  computeEstimateUsd: z.number(), entries: z.number(),
  externalWorkers: z.object({ actualUsd: z.number(), equivalentUsd: z.number(), tokens: z.number(), entries: z.number() }).optional()
    .openapi({ description: "Runs of external agents' workers (in the totals above): what they actually cost and their pay-as-you-go equivalent" }),
});
const providerTotalsSchema = z.object({
  meteredUsd: z.number(), tokens: z.number(), subscriptionTokens: z.number(), subscriptionListUsd: z.number(), subscriptionEntries: z.number(),
  unpricedTokens: z.number(), unpricedEntries: z.number(), entries: z.number(),
});
const byProviderSchema = z.object({
  from: z.string(), to: z.string(), totals: providerTotalsSchema, engines: z.array(rowSchema), providers: z.array(rowSchema), models: z.array(rowSchema),
}).openapi("CostProviderBreakdown");
const daySchema = z.object({
  date: z.string(), meteredUsd: z.number(), runsUsd: z.number(), chatUsd: z.number(), mediaUsd: z.number(), externalUsd: z.number(), computeUsd: z.number(),
  subscriptionListUsd: z.number(), tokens: z.number(),
});
const summarySchema = z.object({
  currency: z.literal("USD"), range: z.string(), from: z.string(), to: z.string(), totals: totalsSchema, daily: z.array(daySchema),
  top: z.object({ agents: z.array(rowSchema), missions: z.array(rowSchema), sources: z.array(rowSchema), engines: z.array(rowSchema), providers: z.array(rowSchema) }), computers: z.array(computerSchema),
  budget: budgetStatusSchema.optional(), notes: z.array(z.string()),
}).openapi("CostSummary");
const externalSchema = z.object({
  id: z.string(), at: z.string(), source: z.string(), description: z.string().optional(), amountUsd: z.number(), units: z.number().optional(), unit: z.string().optional(),
  estimated: z.boolean().optional(), category: z.string().optional(), taskId: z.string().optional(), missionId: z.string().optional(), agent: z.string().optional(), reportedBy: z.string().optional(),
}).openapi("ExternalCost");
const reportSchema = z.object({
  source: z.string().openapi({ description: "The service (a slug): google-places, openai-images, twilio…", example: "google-places" }),
  amountUsd: z.number().optional().openapi({ description: "USD (or give units and unitCostUsd)", example: 0.17 }),
  units: z.number().optional().openapi({ description: "How many (calls, images, minutes…)", example: 5 }),
  unit: z.string().optional().openapi({ example: "call" }),
  unitCostUsd: z.number().optional().openapi({ description: "USD per unit: amountUsd = units × unitCostUsd", example: 0.034 }),
  description: z.string().optional(),
  estimated: z.boolean().optional().openapi({ description: "The amount is an estimate, not an invoice line" }),
  category: z.string().optional().openapi({ example: "api" }),
  taskId: z.string().optional(), missionId: z.string().optional(), agent: z.string().optional(),
  at: z.string().optional().openapi({ description: "When it was spent (ISO; default now)" }),
}).openapi("ExternalCostReport");
const missionBudgetSchema = z.object({
  id: z.string(), name: z.string(), status: z.string().optional(), budgetUsd: z.number(), spentUsd: z.number(), used: z.number(), reached: z.array(z.number()), over: z.boolean(),
});
const budgetViewSchema = z.object({ instance: budgetStatusSchema.optional(), thresholds: z.array(z.number()), missions: z.array(missionBudgetSchema) }).openapi("CostBudget");
const rateSchema = z.object({
  hourlyUsd: z.number().optional(), cpuHourUsd: z.number().optional(), memoryGbHourUsd: z.number().optional(), defaultCpus: z.number().optional(), defaultMemoryGb: z.number().optional(),
});
const settingsSchema = z.object({
  monthlyBudgetUsd: z.number().optional(), thresholds: z.array(z.number()).optional(),
  computeRates: z.object({ daytona: rateSchema.optional(), e2b: rateSchema.optional() }).optional(),
  computerHourlyUsd: z.record(z.string(), z.number()).optional(), subscriptionInputShare: z.number().optional(),
}).openapi("CostSettings");
const settingsViewSchema = z.object({
  settings: settingsSchema,
  defaults: z.object({ thresholds: z.array(z.number()), computeRates: z.record(z.string(), rateSchema), subscriptionInputShare: z.number() }),
});

const errorSchema = z.object({ ok: z.literal(false), error: z.string(), details: z.array(z.string()).optional() });
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const okOf = <T extends z.ZodTypeAny>(schema: T) => z.object({ ok: z.literal(true), data: schema });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ body: { content: { "application/json": { schema } } } });
const bad = { 400: json(errorSchema, "Invalid request"), 503: json(errorSchema, "Not available") };

class CostRouteError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 503, readonly details?: string[]) { super(message); }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each route's own response union
async function guard(c: any, fn: () => Promise<Response> | Response): Promise<any> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CostRouteError) return c.json({ ok: false, error: err.message, ...(err.details ? { details: err.details } : {}) }, err.status);
    const problems = (err as { problems?: string[] }).problems;
    if (problems || (err instanceof Error && /^(range|from|to|a range)/.test(err.message))) {
      return c.json({ ok: false, error: (err as Error).message, ...(problems ? { details: problems } : {}) }, 400);
    }
    throw err;
  }
}

/** Merge a change into settings.costs: null clears a field. */
function mergeSettings(cur: CostSettings | undefined, patch: Record<string, unknown>): CostSettings | undefined {
  const next: Record<string, unknown> = { ...(cur ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete next[k]; else next[k] = v;
  }
  const { value, problems } = normalizeCostSettings(next);
  if (problems.length) throw new CostRouteError(`Invalid cost settings: ${problems.join("; ")}`, 400, problems);
  return value;
}

export function costRoutes(deps: CostRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const need = () => {
    const s = deps.service();
    if (!s) throw new CostRouteError("Polpo is not initialized", 503);
    return s;
  };

  app.openapi(createRoute({
    method: "get", path: "/summary", tags: ["Costs"], summary: "Cost summary of a period",
    description: "Metered spend of a period (task runs, chats, media, external costs) with its daily trend, the top agents, missions and sources, "
      + "subscription runs apart (tokens and an estimated list-price equivalent, not billed), compute estimates per remote computer (uptime × rate, apart) "
      + "and the monthly budget against this month's spend.",
    request: { query: z.object(rangeQuery) },
    responses: { 200: json(okOf(summarySchema), "The summary"), ...bad },
  }), (c) => guard(c, async () => c.json({ ok: true as const, data: await need().summary(c.req.valid("query")) }, 200)));

  app.openapi(createRoute({
    method: "get", path: "/breakdown", tags: ["Costs"], summary: "Costs grouped by a dimension",
    description: "The period's spend grouped by agent, mission, group (the mission name's prefix before \" · \": cost per lead or site, with the number of missions and the cost per mission), "
      + "playbook, phase (the task title's numeric prefix, \"04 logo\"), engine, model, computer (with its compute estimate), kind, source, task or day. The most expensive first.",
    request: { query: z.object({ ...rangeQuery, by: z.enum(COST_DIMENSIONS as [string, ...string[]]).optional().openapi({ description: "Default agent" }), limit: z.string().optional() }) },
    responses: { 200: json(okOf(z.object({ by: z.string(), from: z.string(), to: z.string(), rows: z.array(rowSchema) })), "The rows"), ...bad },
  }), (c) => guard(c, async () => {
    const q = c.req.valid("query");
    const by = (q.by ?? "agent") as CostDimension;
    const limit = q.limit ? Math.max(1, Math.min(Number(q.limit) || 50, 500)) : undefined;
    const { range, rows } = await need().breakdown(q, by, limit);
    return c.json({ ok: true as const, data: { by, from: new Date(range.from).toISOString(), to: new Date(range.to).toISOString(), rows } }, 200);
  }));

  app.openapi(createRoute({
    method: "get", path: "/by-provider", tags: ["Costs"], summary: "Costs by engine, provider and model",
    description: "The period's spend split by engine (Polpo, Claude Code, Codex, OpenCode, the CLIs), by provider — who bills it: the API key's provider (anthropic, openai…), "
      + "amazon-bedrock, google-vertex, vercel-ai-gateway, cloudflare-workers-ai, a custom gateway, a personal plan (openai-codex, claude-subscription), the image gateway, "
      + "an external service (google-places…) — and by model, with totals. Subscription runs count tokens and an estimated list price (not billed); "
      + "runs without a known price count their tokens as unpriced (cost unknown, never $0).",
    request: { query: z.object({ ...rangeQuery, limit: z.string().optional().openapi({ description: "The most expensive rows of each split (default all)" }) }) },
    responses: { 200: json(okOf(byProviderSchema), "The split"), ...bad },
  }), (c) => guard(c, async () => {
    const { limit, ...q } = c.req.valid("query");
    const { range, ...split } = await need().byProvider(q, limit ? Math.max(1, Math.min(Number(limit) || 50, 500)) : undefined);
    return c.json({ ok: true as const, data: { from: new Date(range.from).toISOString(), to: new Date(range.to).toISOString(), ...split } }, 200);
  }));

  app.openapi(createRoute({
    method: "get", path: "/computers", tags: ["Costs"], summary: "Compute estimates",
    description: "Per remote computer: running hours in the period × its hourly rate (settings.costs.computerHourlyUsd, settings.costs.computeRates, else the documented defaults); ephemeral machines (a sandbox made for one task run): one row per provider (id \"ephemeral-daytona\"), from the runs' compute time. An ESTIMATE, not a provider invoice.",
    request: { query: z.object(rangeQuery) },
    responses: { 200: json(okOf(z.object({ computers: z.array(computerSchema), totalUsd: z.number() })), "The estimates"), ...bad },
  }), (c) => guard(c, async () => {
    const s = need();
    await s.collect(); // the ephemeral machines' rows come from the runs
    const computers = s.computers(s.range(c.req.valid("query")));
    return c.json({ ok: true as const, data: { computers, totalUsd: Math.round(computers.reduce((t, x) => t + x.usd, 0) * 1e6) / 1e6 } }, 200);
  }));

  app.openapi(createRoute({
    method: "get", path: "/external", tags: ["Costs"], summary: "External costs",
    description: "Costs agents, scripts and people reported (API calls, lookups, generated assets…), newest first, filtered.",
    request: { query: z.object({ ...rangeQuery, source: z.string().optional(), missionId: z.string().optional(), taskId: z.string().optional(), agent: z.string().optional(), limit: z.string().optional() }) },
    responses: { 200: json(okOf(z.object({ records: z.array(externalSchema), total: z.number(), totalUsd: z.number() })), "The records"), ...bad },
  }), (c) => guard(c, () => {
    const { limit, ...q } = c.req.valid("query");
    return c.json({ ok: true as const, data: need().listExternal({ ...q, ...(limit ? { limit: Number(limit) || 100 } : {}) }) }, 200);
  }));

  app.openapi(createRoute({
    method: "post", path: "/external", tags: ["Costs"], summary: "Report an external cost",
    description: "Record a cost Polpo cannot see by itself: a paid API call, a lookup, a generated video… with its service, amount in USD (or units × unitCostUsd), "
      + "whether it is an estimate, and the task or mission it belongs to. It shows on the Costs page and counts in the metered spend and budgets.",
    request: body(reportSchema),
    responses: { 201: json(okOf(externalSchema), "Recorded"), ...bad },
  }), (c) => guard(c, () => {
    const record = need().report(c.req.valid("json"), deps.reportedBy(c as never));
    return c.json({ ok: true as const, data: record }, 201);
  }));

  app.openapi(createRoute({
    method: "delete", path: "/external/{id}", tags: ["Costs"], summary: "Remove an external cost",
    request: { params: z.object({ id: z.string().openapi({ param: { name: "id", in: "path" } }) }) },
    responses: { 200: json(okOf(z.object({ id: z.string(), removed: z.literal(true) })), "Removed"), 404: json(errorSchema, "No such record"), 503: json(errorSchema, "Not available") },
  }), (c) => guard(c, () => {
    const id = c.req.valid("param").id;
    if (!need().removeExternal(id)) throw new CostRouteError(`No external cost "${id}"`, 404);
    return c.json({ ok: true as const, data: { id, removed: true as const } }, 200);
  }));

  app.openapi(createRoute({
    method: "get", path: "/budget", tags: ["Costs"], summary: "Budgets",
    description: "The instance's monthly budget against this month's metered spend, and every mission with a budget against what its tasks spent, with the alert thresholds reached.",
    responses: { 200: json(okOf(budgetViewSchema), "Budgets"), 503: json(errorSchema, "Not available") },
  }), (c) => guard(c, async () => c.json({ ok: true as const, data: await need().budget() }, 200)));

  app.openapi(createRoute({
    method: "put", path: "/budget", tags: ["Costs"], summary: "Set the monthly budget",
    description: "The instance's monthly budget (USD, metered spend) and the alert thresholds (fractions, default [0.8, 1]); null clears. "
      + "Each threshold emits costs:budget-threshold once a month, which notification rules can route.",
    request: body(z.object({ monthlyBudgetUsd: z.number().nullable().optional(), thresholds: z.array(z.number()).nullable().optional() })),
    responses: { 200: json(okOf(budgetViewSchema), "Budgets"), ...bad },
  }), (c) => guard(c, async () => {
    const b = c.req.valid("json");
    await deps.saveSettings(mergeSettings(deps.settings(), { monthlyBudgetUsd: b.monthlyBudgetUsd, thresholds: b.thresholds }));
    const s = need();
    s.invalidate();
    await s.checkBudgets().catch(() => undefined);
    return c.json({ ok: true as const, data: await s.budget() }, 200);
  }));

  app.openapi(createRoute({
    method: "put", path: "/budget/missions/{id}", tags: ["Costs"], summary: "Set a mission's budget",
    description: "Mission.budgetUsd (USD; null clears): at the budget no new task of the mission starts and it pauses; its thresholds alert before.",
    request: { params: z.object({ id: z.string().openapi({ param: { name: "id", in: "path" } }) }), ...body(z.object({ budgetUsd: z.number().nullable() })) },
    responses: { 200: json(okOf(budgetViewSchema), "Budgets"), 404: json(errorSchema, "No such mission"), ...bad },
  }), (c) => guard(c, async () => {
    const id = c.req.valid("param").id;
    const v = c.req.valid("json").budgetUsd;
    if (v !== null && !(Number.isFinite(v) && v > 0)) throw new CostRouteError("budgetUsd: a positive number of USD, or null to clear", 400);
    const m = await deps.setMissionBudget(id, v ?? undefined);
    if (!m) throw new CostRouteError(`No mission "${id}"`, 404);
    const s = need();
    s.invalidate();
    await s.checkBudgets().catch(() => undefined);
    return c.json({ ok: true as const, data: await s.budget() }, 200);
  }));

  const settingsView = () => ({
    settings: deps.settings() ?? {},
    defaults: { thresholds: [...DEFAULT_BUDGET_THRESHOLDS], computeRates: DEFAULT_COMPUTE_RATES, subscriptionInputShare: DEFAULT_SUBSCRIPTION_INPUT_SHARE },
  });

  app.openapi(createRoute({
    method: "get", path: "/settings", tags: ["Costs"], summary: "Cost settings",
    description: "settings.costs (monthly budget, thresholds, compute rates per provider and per computer, subscription input share) and the defaults (estimates).",
    responses: { 200: json(okOf(settingsViewSchema), "Settings") },
  }), (c) => c.json({ ok: true as const, data: settingsView() }, 200));

  app.openapi(createRoute({
    method: "put", path: "/settings", tags: ["Costs"], summary: "Change cost settings",
    description: "Change settings.costs: a field set to null is cleared (its default applies). Compute rates are estimates you set to your providers' real prices.",
    request: body(z.object({
      monthlyBudgetUsd: z.number().nullable().optional(), thresholds: z.array(z.number()).nullable().optional(),
      computeRates: z.object({ daytona: rateSchema.optional(), e2b: rateSchema.optional() }).nullable().optional(),
      computerHourlyUsd: z.record(z.string(), z.number()).nullable().optional(), subscriptionInputShare: z.number().nullable().optional(),
    })),
    responses: { 200: json(okOf(settingsViewSchema), "Settings"), ...bad },
  }), (c) => guard(c, async () => {
    await deps.saveSettings(mergeSettings(deps.settings(), c.req.valid("json") as Record<string, unknown>));
    deps.service()?.invalidate();
    return c.json({ ok: true as const, data: settingsView() }, 200);
  }));

  return app;
}

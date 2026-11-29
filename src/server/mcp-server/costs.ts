/**
 * Costs: where the money goes (docs/costs.md) — the summary of a period, breakdowns (agent,
 * mission, mission group, playbook, phase, engine, model, computer…), external costs (list and
 * report), budgets (the monthly one and the missions') and the cost settings (compute rates).
 *
 * Scopes: reads need read; reporting a cost needs work; budgets and settings change the instance
 * (polpo:admin). The card (polpo_costs_show, costs-cards.ts) shows the summary.
 */
import { z } from "zod";
import {
  COST_DIMENSIONS, costUsdText, describeCostRows, describeCostsByProvider, describeCostSummary,
  type CostBreakdownRow, type CostProviderBreakdown, type CostSummary, type ExternalCostRecord,
} from "@polpo-ai/core/costs";
import { READ, UPDATE, WRITE, apiError, apiGet, apiSend, dashboardLink, enc, looseObject, ok, qs, type McpDeps, type Register } from "./kit.js";

const rangeParams = {
  range: z.enum(["today", "7d", "30d", "month", "custom"]).optional().describe("The period: today, 7d, 30d (default), month (this month), custom (from/to)"),
  from: z.string().optional().describe("custom: the first day, YYYY-MM-DD"),
  to: z.string().optional().describe("custom: the last day, YYYY-MM-DD (included; default today)"),
};

type BudgetView = {
  instance?: { budgetUsd: number; spentUsd: number; used: number; reached: number[]; over: boolean; period?: string };
  thresholds: number[];
  missions: Array<{ id: string; name: string; status?: string; budgetUsd: number; spentUsd: number; used: number; reached: number[]; over: boolean }>;
};

const pct = (v: number) => `${Math.round(v * 100)}%`;

export function budgetText(b: BudgetView): string {
  const lines = [
    b.instance
      ? `monthly budget ${b.instance.period}: ${costUsdText(b.instance.spentUsd)} of ${costUsdText(b.instance.budgetUsd)} (${pct(b.instance.used)})${b.instance.over ? " · OVER BUDGET" : ""}`
      : "no monthly budget (polpo_costs_budget_set)",
    `alert thresholds: ${b.thresholds.map(pct).join(", ")} (event costs:budget-threshold, routed by notification rules)`,
  ];
  if (b.missions.length) {
    lines.push("missions with a budget:", ...b.missions.map((m) => `- ${m.name} (${m.id}): ${costUsdText(m.spentUsd)} of ${costUsdText(m.budgetUsd)} (${pct(m.used)})${m.over ? " · OVER BUDGET: paused" : ""}`));
  }
  return lines.join("\n");
}

const externalLine = (r: ExternalCostRecord) => `- ${r.id} ${r.at.slice(0, 16).replace("T", " ")} ${r.source} ${costUsdText(r.amountUsd)}${r.estimated ? " (estimate)" : ""}`
  + `${r.units !== undefined ? ` · ${r.units} ${r.unit ?? "units"}` : ""}${r.agent ? ` · ${r.agent}` : ""}${r.missionId ? ` · mission ${r.missionId}` : ""}${r.taskId ? ` · task ${r.taskId}` : ""}`
  + `${r.description ? ` · ${r.description}` : ""}`;

export function registerCostTools(tool: Register, deps: McpDeps): void {
  tool("core", "polpo_costs_summary", {
    title: "Cost summary",
    description: "Where the money goes in a period: metered spend (task runs, chats, image generation, reported external costs) with its daily trend, the top agents, missions and sources, "
      + "subscription runs apart (personal plans: tokens and an estimated list-price equivalent, not billed), compute estimates per remote computer (uptime × rate, apart) and the monthly budget. "
      + "Show it as a card with polpo_costs_show; group it with polpo_costs_breakdown.",
    inputSchema: rangeParams,
    outputSchema: { summary: looseObject },
    annotations: READ,
  }, async (args) => {
    const r = await apiGet(deps, `/costs/summary${qs(args)}`);
    if (!r.ok) return apiError(r, "Reading the costs");
    const s = r.data as CostSummary;
    return ok(`${describeCostSummary(s)}${s.notes.length ? `\nnotes: ${s.notes.join(" ")}` : ""}\nOn the dashboard: ${dashboardLink(deps, "/costs")}`, { summary: s as unknown as Record<string, unknown> });
  });

  tool("core", "polpo_costs_breakdown", {
    title: "Costs by…",
    description: "A period's spend grouped by agent, mission, group (the mission name's prefix before \" · \": cost per lead or site, with how many missions and the cost per mission), "
      + "playbook, phase (the task title's numeric prefix, \"04 logo\"), engine, provider (who bills), model, computer (with its compute estimate), kind (run, chat, media, external), source, task or day. "
      + "For the engine, provider and model split at once (subscriptions and unpriced tokens apart) use polpo_costs_by_provider.",
    inputSchema: {
      by: z.enum(COST_DIMENSIONS as unknown as [string, ...string[]]).describe("What to group by"),
      ...rangeParams,
      limit: z.number().int().min(1).max(200).optional().describe("The most expensive rows (default 20)"),
    },
    outputSchema: { by: z.string(), rows: z.array(looseObject) },
    annotations: READ,
  }, async ({ by, limit, ...range }) => {
    const r = await apiGet(deps, `/costs/breakdown${qs({ ...range, by, limit: limit ?? 20 })}`);
    if (!r.ok) return apiError(r, "Reading the costs");
    const d = r.data as { by: string; rows: CostBreakdownRow[] };
    return ok(d.rows.length ? `by ${d.by}:\n${describeCostRows(d.rows)}` : "No spend in this period.", { by: d.by, rows: d.rows as unknown as Record<string, unknown>[] });
  });

  tool("core", "polpo_costs_by_provider", {
    title: "Costs by engine, provider and model",
    description: "A period's spend split by engine (Polpo, Claude Code, Codex, OpenCode, the CLIs), by provider — who bills: the API key's provider (anthropic, openai…), amazon-bedrock, "
      + "google-vertex, vercel-ai-gateway, cloudflare-workers-ai, a custom gateway, a personal plan (openai-codex, claude-subscription), the image gateway, an external service "
      + "(google-places…) — and by model, with totals. Subscription runs show tokens and an estimated list price (not billed per call); runs without a known price show their tokens as unpriced (cost unknown, not $0).",
    inputSchema: {
      ...rangeParams,
      limit: z.number().int().min(1).max(200).optional().describe("The most expensive rows of each split (default 15)"),
    },
    outputSchema: { totals: looseObject, engines: z.array(looseObject), providers: z.array(looseObject), models: z.array(looseObject) },
    annotations: READ,
  }, async ({ limit, ...range }) => {
    const r = await apiGet(deps, `/costs/by-provider${qs({ ...range, limit: limit ?? 15 })}`);
    if (!r.ok) return apiError(r, "Reading the costs");
    const d = r.data as CostProviderBreakdown;
    return ok(`${describeCostsByProvider(d)}\nOn the dashboard: ${dashboardLink(deps, "/costs")}`, {
      totals: d.totals as unknown as Record<string, unknown>,
      engines: d.engines as unknown as Record<string, unknown>[], providers: d.providers as unknown as Record<string, unknown>[], models: d.models as unknown as Record<string, unknown>[],
    });
  });

  tool("core", "polpo_costs_external", {
    title: "External costs",
    description: "Costs agents, scripts and people reported (paid API calls, lookups, generated assets…), newest first; filter by period, source, mission, task or agent.",
    inputSchema: {
      ...rangeParams,
      source: z.string().optional().describe("Only this service (google-places…)"),
      mission_id: z.string().optional().describe("Only this mission's"),
      task_id: z.string().optional().describe("Only this task's"),
      agent: z.string().optional().describe("Only this agent's"),
      limit: z.number().int().min(1).max(200).optional().describe("Default 30"),
    },
    outputSchema: { records: z.array(looseObject), total: z.number(), totalUsd: z.number() },
    annotations: READ,
  }, async ({ mission_id, task_id, limit, ...rest }) => {
    const r = await apiGet(deps, `/costs/external${qs({ ...rest, missionId: mission_id, taskId: task_id, limit: limit ?? 30 })}`);
    if (!r.ok) return apiError(r, "Listing external costs");
    const d = r.data as { records: ExternalCostRecord[]; total: number; totalUsd: number };
    return ok(d.records.length ? `${d.total} record(s), ${costUsdText(d.totalUsd)} in all:\n${d.records.map(externalLine).join("\n")}` : "No external costs reported (polpo_cost_report).",
      { records: d.records as unknown as Record<string, unknown>[], total: d.total, totalUsd: d.totalUsd });
  });

  tool("core", "polpo_cost_report", {
    title: "Report an external cost",
    description: "Record money spent outside Polpo's own model calls — a paid API call (Google Places, a data provider), a generated video, an SMS — with the service, the amount in USD "
      + "(or units × unit cost), whether it is an estimate, and the task or mission it belongs to. It shows on the Costs page and counts in the spend and the budgets.",
    inputSchema: {
      source: z.string().min(1).describe("The service, a short name: google-places, serpapi, twilio…"),
      amount_usd: z.number().min(0).optional().describe("USD (or give units and unit_cost_usd)"),
      units: z.number().min(0).optional().describe("How many: calls, images, minutes…"),
      unit: z.string().optional().describe("The unit's name: call, image, minute…"),
      unit_cost_usd: z.number().min(0).optional().describe("USD per unit"),
      description: z.string().optional().describe("What it was for"),
      estimated: z.boolean().optional().describe("true: an estimate, not an invoiced price"),
      category: z.string().optional().describe("api, media, data, messaging, infra…"),
      task_id: z.string().optional().describe("The task it belongs to"),
      mission_id: z.string().optional().describe("The mission it belongs to"),
      agent: z.string().optional().describe("The agent that spent it"),
      at: z.string().optional().describe("When (ISO; default now)"),
    },
    outputSchema: { record: looseObject },
    annotations: WRITE,
  }, async (a) => {
    const r = await apiSend(deps, "POST", "/costs/external", {
      source: a.source, ...(a.amount_usd !== undefined ? { amountUsd: a.amount_usd } : {}), ...(a.units !== undefined ? { units: a.units } : {}),
      ...(a.unit ? { unit: a.unit } : {}), ...(a.unit_cost_usd !== undefined ? { unitCostUsd: a.unit_cost_usd } : {}), ...(a.description ? { description: a.description } : {}),
      ...(a.estimated !== undefined ? { estimated: a.estimated } : {}), ...(a.category ? { category: a.category } : {}), ...(a.task_id ? { taskId: a.task_id } : {}),
      ...(a.mission_id ? { missionId: a.mission_id } : {}), ...(a.agent ? { agent: a.agent } : {}), ...(a.at ? { at: a.at } : {}),
    });
    if (!r.ok) return apiError(r, "Reporting the cost");
    const rec = r.data as ExternalCostRecord;
    return ok(`Recorded ${externalLine(rec).slice(2)}`, { record: rec as unknown as Record<string, unknown> });
  });

  tool("core", "polpo_costs_budget_get", {
    title: "Budgets",
    description: "The instance's monthly budget against this month's metered spend, every mission with a budget against what its tasks spent, and the alert thresholds.",
    inputSchema: {},
    outputSchema: { budget: looseObject },
    annotations: READ,
  }, async () => {
    const r = await apiGet(deps, "/costs/budget");
    if (!r.ok) return apiError(r, "Reading the budgets");
    return ok(budgetText(r.data as BudgetView), { budget: r.data as Record<string, unknown> });
  });

  tool("core", "polpo_costs_budget_set", {
    title: "Set a budget",
    description: "Set or clear the instance's monthly budget (USD of metered spend) and its alert thresholds (fractions, default 0.8 and 1), or a mission's budget (mission_id: "
      + "at its budget no new task starts and it pauses). Each threshold emits costs:budget-threshold once, which notification rules route (polpo_notification_rule_save).",
    inputSchema: {
      monthly_budget_usd: z.number().positive().nullable().optional().describe("The monthly budget, USD; null clears it"),
      thresholds: z.array(z.number().positive().max(2)).nullable().optional().describe("Alert thresholds as fractions of a budget, e.g. [0.5, 0.8, 1]; null: the default [0.8, 1]"),
      mission_id: z.string().optional().describe("Set this mission's budget instead (with mission_budget_usd)"),
      mission_budget_usd: z.number().positive().nullable().optional().describe("The mission's budget, USD; null clears it"),
    },
    outputSchema: { budget: looseObject },
    annotations: UPDATE,
    scope: "polpo:admin",
  }, async (a) => {
    let r;
    if (a.mission_id) {
      if (a.mission_budget_usd === undefined) return apiError({ error: "give mission_budget_usd (a number, or null to clear)", status: 400 }, "Setting the mission's budget");
      r = await apiSend(deps, "PUT", `/costs/budget/missions/${enc(a.mission_id)}`, { budgetUsd: a.mission_budget_usd });
    } else {
      if (a.monthly_budget_usd === undefined && a.thresholds === undefined) return apiError({ error: "give monthly_budget_usd or thresholds (or mission_id with mission_budget_usd)", status: 400 }, "Setting the budget");
      r = await apiSend(deps, "PUT", "/costs/budget", {
        ...(a.monthly_budget_usd !== undefined ? { monthlyBudgetUsd: a.monthly_budget_usd } : {}), ...(a.thresholds !== undefined ? { thresholds: a.thresholds } : {}),
      });
    }
    if (!r.ok) return apiError(r, "Setting the budget");
    return ok(budgetText(r.data as BudgetView), { budget: r.data as Record<string, unknown> });
  });

  tool("core", "polpo_costs_settings_update", {
    title: "Cost settings",
    description: "Read or change how costs are estimated: compute rates per provider (daytona, e2b: hourly, or per vCPU-hour and per GiB-hour, with the default size), "
      + "a computer's own hourly rate, the input share for subscription estimates. Without arguments it shows the settings and the defaults (all estimates). null clears a field.",
    inputSchema: {
      compute_rates: z.record(z.string(), z.object({
        hourlyUsd: z.number().min(0).optional(), cpuHourUsd: z.number().min(0).optional(), memoryGbHourUsd: z.number().min(0).optional(),
        defaultCpus: z.number().min(0).optional(), defaultMemoryGb: z.number().min(0).optional(),
      })).nullable().optional().describe("Per provider (daytona, e2b): { hourlyUsd } or { cpuHourUsd, memoryGbHourUsd, defaultCpus, defaultMemoryGb }"),
      computer_hourly_usd: z.record(z.string(), z.number().min(0)).nullable().optional().describe("A computer's own hourly rate: { <computer id>: USD per hour }"),
      subscription_input_share: z.number().min(0).max(1).nullable().optional().describe("Share of input tokens assumed for subscription estimates (default 0.8)"),
    },
    outputSchema: { settings: looseObject, defaults: looseObject.optional() },
    annotations: UPDATE,
    scope: "polpo:admin",
  }, async (a) => {
    const change = {
      ...(a.compute_rates !== undefined ? { computeRates: a.compute_rates } : {}),
      ...(a.computer_hourly_usd !== undefined ? { computerHourlyUsd: a.computer_hourly_usd } : {}),
      ...(a.subscription_input_share !== undefined ? { subscriptionInputShare: a.subscription_input_share } : {}),
    };
    const r = Object.keys(change).length ? await apiSend(deps, "PUT", "/costs/settings", change) : await apiGet(deps, "/costs/settings");
    if (!r.ok) return apiError(r, "Updating the cost settings");
    const d = r.data as { settings: Record<string, unknown>; defaults: Record<string, unknown> };
    return ok(`settings.costs: ${JSON.stringify(d.settings)}\ndefaults (estimates): ${JSON.stringify(d.defaults)}`, { settings: d.settings, defaults: d.defaults });
  });
}

/**
 * Costs over REST (src/server/routes/costs.ts) and MCP (src/server/mcp-server/costs.ts, the costs
 * card): summary, breakdown, computers, external costs (report, list, remove), budgets (monthly,
 * mission), settings; the tools' scopes (reads read, report work, budgets and settings admin);
 * the agents' report_cost tool.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { CostMissionInput, CostSettings, CostTaskInput } from "@polpo-ai/core/costs";
import { CostService } from "../costs/service.js";
import { costRoutes } from "../server/routes/costs.js";
import { createCostTools } from "../tools/cost-tools.js";
import { FileExternalCostStore } from "../costs/external-store.js";
import { expectValidOutput } from "./helpers/mcp-output.js";

const at = (d: number, h = 12) => new Date(2026, 10, d, h).toISOString();
const NOW = new Date(2026, 10, 29, 15).getTime();

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

function setup() {
  dir = mkdtempSync(join(tmpdir(), "polpo-cost-routes-"));
  const polpoDir = dir;
  let settings: CostSettings | undefined = { monthlyBudgetUsd: 10 };
  const missions: CostMissionInput[] = [
    { id: "m1", name: "RM-014 · Rossi · sito", prompt: "playbook:area-02-sito (lead=RM-014)", status: "active" },
    { id: "m2", name: "MI-003 · Bar · sito", prompt: "playbook:area-02-sito (lead=MI-003)", status: "completed" },
  ];
  const tasks: CostTaskInput[] = [
    { id: "t1", title: "05 sito — home", assignTo: "dev", missionId: "m1", runs: [{ runId: "r1", startedAt: at(28, 9), endedAt: at(28, 10), status: "completed", agent: "dev", engine: "claude-code", cost: { harnessUsd: 4, tokens: 1000 }, computer: { id: "nina" } }] },
    { id: "t2", title: "04 logo", assignTo: "designer", missionId: "m2", runs: [{ runId: "r2", startedAt: at(29, 9), endedAt: at(29, 10), status: "completed", agent: "designer", engine: "codex", cost: { tokens: 50_000, costSource: "subscription" } }] },
  ];
  const events: Array<[string, Record<string, unknown>]> = [];
  const service = new CostService({
    polpoDir: () => polpoDir,
    tasks: async () => tasks,
    missions: async () => missions,
    usage: async () => [{ timestamp: at(29, 8), source: "orchestrator_chat", totalTokens: 10, cost: 0.5 }],
    media: () => [{ id: "img_1", at: at(28), model: "gw:img", costUsd: 0.25, caller: { kind: "agent", id: "designer", taskId: "t2" } }],
    harnessSessions: () => [],
    computers: () => [{ id: "nina", name: "Nina", kind: "daytona" }],
    computerRuntimes: () => ({ nina: { status: "stopped", uptimeMs: 3_600_000, activity: [{ at: at(28, 9), kind: "status", status: "running" }, { at: at(28, 10), kind: "status", status: "stopped" }] } }),
    settings: () => settings,
    emit: (e, p) => events.push([e, p]),
    now: () => NOW,
  });
  const app = costRoutes({
    service: () => service,
    settings: () => settings,
    saveSettings: async (s) => { settings = s; },
    setMissionBudget: async (id, budgetUsd) => {
      const m = missions.find((x) => x.id === id);
      if (!m) return undefined;
      if (budgetUsd === undefined) delete m.budgetUsd; else m.budgetUsd = budgetUsd;
      return { id: m.id, name: m.name, ...(m.budgetUsd ? { budgetUsd: m.budgetUsd } : {}) };
    },
    reportedBy: () => "person:a@b.c",
  });
  const root = new Hono();
  root.route("/api/v1/costs", app);
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await root.request(`/api/v1/costs${path}`, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  };
  return { service, root, req, events, settings: () => settings, missions, polpoDir };
}

describe("cost routes", () => {
  it("summary: metered spend, subscriptions and compute apart, the monthly budget; 400 on a bad range", async () => {
    const { req } = setup();
    const r = await req("GET", "/summary?range=7d");
    expect(r.status).toBe(200);
    expect(r.body.data.totals).toMatchObject({ meteredUsd: 4.75, runsUsd: 4, chatUsd: 0.5, mediaUsd: 0.25, subscription: { tokens: 50_000, entries: 1 } });
    expect(r.body.data.totals.computeEstimateUsd).toBeCloseTo(0.0666, 6);
    expect(r.body.data.daily).toHaveLength(7);
    expect(r.body.data.budget).toMatchObject({ budgetUsd: 10, spentUsd: 4.75, period: "2026-11" });
    expect((await req("GET", "/summary?range=forever")).status).toBe(400);
    expect((await req("GET", "/summary?range=custom")).status).toBe(400);
  });

  it("breakdown by group, playbook, computer; computers' estimates", async () => {
    const { req } = setup();
    const g = await req("GET", "/breakdown?by=group&range=30d");
    expect(g.body.data.rows.map((r: any) => [r.key, r.meteredUsd, r.missions])).toEqual([["RM-014", 4, 1], ["", 0.5, undefined], ["MI-003", 0.25, 1]]);
    const p = await req("GET", "/breakdown?by=playbook&range=30d");
    expect(p.body.data.rows[0]).toMatchObject({ key: "area-02-sito", missions: 2, perMissionUsd: 2.125 });
    const c = await req("GET", "/breakdown?by=computer&range=30d");
    expect(c.body.data.rows.find((r: any) => r.key === "nina")).toMatchObject({ label: "Nina", meteredUsd: 4 });
    const comp = await req("GET", "/computers?range=7d");
    expect(comp.body.data.computers[0]).toMatchObject({ id: "nina", hours: 1, rateSource: "default" });
    expect((await req("GET", "/breakdown?by=weather")).status).toBe(400);
  });

  it("by provider: totals and the split by engine, provider and model; subscriptions apart; provider as a breakdown dimension", async () => {
    const { req } = setup();
    const r = await req("GET", "/by-provider?range=7d");
    expect(r.status).toBe(200);
    expect(r.body.data.totals).toMatchObject({ meteredUsd: 4.75, subscriptionTokens: 50_000, subscriptionEntries: 1, unpricedTokens: 0, entries: 4 });
    expect(r.body.data.engines.find((x: any) => x.key === "codex")).toMatchObject({ label: "Codex Harness", billing: "subscription", subscriptionTokens: 50_000, meteredUsd: 0 });
    expect(r.body.data.providers.map((x: any) => x.key)).toEqual(["anthropic", "", "gw", "openai-codex"]);
    expect(r.body.data.providers[0]).toMatchObject({ label: "Anthropic API", meteredUsd: 4, engines: ["Claude Code Harness"] });
    expect(r.body.data.models.length).toBeGreaterThan(0);
    expect((await req("GET", "/by-provider?range=7d&limit=1")).body.data.providers).toHaveLength(1);
    expect((await req("GET", "/by-provider?range=forever")).status).toBe(400);
    const p = await req("GET", "/breakdown?by=provider&range=7d");
    expect(p.body.data.rows[0]).toMatchObject({ key: "anthropic", meteredUsd: 4, billing: "metered" });
  });

  it("external costs: report (who reported it), list, remove; invalid reports are 400 with the problems", async () => {
    const { req, events } = setup();
    const r = await req("POST", "/external", { source: "Google Places", units: 10, unitCostUsd: 0.017, missionId: "m1", estimated: true });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ source: "google-places", amountUsd: 0.17, estimated: true, reportedBy: "person:a@b.c" });
    expect(events.some(([e]) => e === "costs:reported")).toBe(true);
    const l = await req("GET", "/external?range=7d");
    expect(l.body.data).toMatchObject({ total: 1, totalUsd: 0.17 });
    expect((await req("GET", "/summary?range=7d")).body.data.totals.externalUsd).toBe(0.17);
    const bad = await req("POST", "/external", { source: "", amountUsd: -2 });
    expect(bad.status).toBe(400);
    expect(bad.body.details.length).toBe(2);
    expect((await req("DELETE", `/external/${r.body.data.id}`)).body.data.removed).toBe(true);
    expect((await req("DELETE", `/external/${r.body.data.id}`)).status).toBe(404);
  });

  it("budgets: the monthly one with thresholds (alerting), a mission's, settings with defaults; invalid ones 400", async () => {
    const { req, events, settings } = setup();
    const b = await req("PUT", "/budget", { monthlyBudgetUsd: 5, thresholds: [0.5, 0.9] });
    expect(b.status).toBe(200);
    expect(b.body.data.instance).toMatchObject({ budgetUsd: 5, thresholds: [0.5, 0.9], reached: [0.5, 0.9] });
    expect(events.filter(([e]) => e === "costs:budget-threshold")).toEqual([["costs:budget-threshold", expect.objectContaining({ scope: "instance", threshold: 0.9 })]]);
    expect(settings()).toMatchObject({ monthlyBudgetUsd: 5, thresholds: [0.5, 0.9] });
    const m = await req("PUT", "/budget/missions/m1", { budgetUsd: 4 });
    expect(m.body.data.missions[0]).toMatchObject({ id: "m1", spentUsd: 4, over: true, reached: [0.5, 0.9] });
    expect((await req("PUT", "/budget/missions/nope", { budgetUsd: 4 })).status).toBe(404);
    expect((await req("PUT", "/budget/missions/m1", { budgetUsd: -1 })).status).toBe(400);
    expect((await req("PUT", "/budget/missions/m1", { budgetUsd: null })).body.data.missions).toEqual([]);
    expect((await req("PUT", "/budget", { thresholds: [9] })).status).toBe(400);
    const cleared = await req("PUT", "/budget", { monthlyBudgetUsd: null });
    expect(cleared.body.data.instance).toBeUndefined();
    const s = await req("PUT", "/settings", { computerHourlyUsd: { nina: 0.5 } });
    expect(s.body.data.settings).toMatchObject({ computerHourlyUsd: { nina: 0.5 }, thresholds: [0.5, 0.9] });
    expect(s.body.data.defaults.computeRates.daytona).toMatchObject({ cpuHourUsd: 0.0504 });
    expect((await req("GET", "/computers?range=7d")).body.data.computers[0]).toMatchObject({ usd: 0.5, rateSource: "computer" });
    expect((await req("PUT", "/settings", { subscriptionInputShare: 3 })).status).toBe(400);
  });
});

describe("the report_cost agent tool", () => {
  it("only with report_cost in allowedTools; records the agent, task and mission", async () => {
    dir = mkdtempSync(join(tmpdir(), "polpo-cost-tool-"));
    expect(createCostTools(dir, "dev", ["read"])).toEqual([]);
    const [tool] = createCostTools(dir, "dev", ["report_cost"], { taskId: "t1", missionId: "m1" });
    const res = await tool!.execute("c1", { source: "serpapi", units: 40, unit_cost_usd: 0.01, estimated: true }) as { content: Array<{ text: string }> };
    expect(res.content[0]!.text).toMatch(/Recorded \$0\.40 \(estimate\) for serpapi · 40 units · task t1/);
    expect(new FileExternalCostStore(() => dir!).list()[0]).toMatchObject({ agent: "dev", taskId: "t1", missionId: "m1", reportedBy: "agent:dev", amountUsd: 0.4 });
    const bad = await tool!.execute("c2", { source: "serpapi" }) as { content: Array<{ text: string }> };
    expect(bad.content[0]!.text).toMatch(/^Error: Invalid cost report/);
  });
});

describe("MCP cost tools", () => {
  async function mcp(scopes: string[] = ["polpo"]) {
    const { handleMcpRequest } = await import("../server/mcp.js");
    const t = setup();
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await t.root.request(path, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
    };
    const deps = { api, version: "x", toolsets: ["core"], principal: { kind: "oauth" as const, actor: "test", scopes } };
    const rpc = async (method: string, params: Record<string, unknown> = {}) => (await (await handleMcpRequest(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }), deps)).json()).result;
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await rpc("tools/call", { name, arguments: args });
      await expectValidOutput(deps, async () => (await rpc("tools/list")).tools, name, result);
      return result;
    };
    return { t, rpc, call };
  }

  it("summary, breakdown, report, external, budget get / set, settings, and the card", { timeout: 60_000 }, async () => {
    const { call } = await mcp();
    const s = await call("polpo_costs_summary", { range: "7d" });
    expect(s.content[0].text).toMatch(/7d: metered spend \$4\.75 \(runs \$4\.00, chats \$0\.50, media \$0\.25, external \$0\)/);
    expect(s.content[0].text).toMatch(/subscriptions \(not billed\): 50,000 tokens/);
    expect(s.content[0].text).toMatch(/compute \(estimate\)/);
    const b = await call("polpo_costs_breakdown", { by: "group", range: "30d" });
    expect(b.content[0].text).toContain("- RM-014: $4.00 (84%) · 1,000 tokens · 1 mission, $4.00 each");
    const bp = await call("polpo_costs_by_provider", { range: "7d" });
    expect(bp.content[0].text).toMatch(/by provider:\n- Anthropic API: \$4\.00 \(84%\)/);
    expect(bp.content[0].text).toMatch(/- OpenAI Codex \(ChatGPT plan\): subscription \(not billed\)/);
    expect(bp.structuredContent.totals).toMatchObject({ meteredUsd: 4.75, subscriptionTokens: 50_000 });
    const r = await call("polpo_cost_report", { source: "google-places", amount_usd: 1.2, mission_id: "m2", description: "Places details" });
    expect(r.content[0].text).toMatch(/Recorded cost_[a-f0-9]+ .* google-places \$1\.20 · mission m2 · Places details/);
    const ext = await call("polpo_costs_external", { mission_id: "m2" });
    expect(ext.structuredContent).toMatchObject({ total: 1, totalUsd: 1.2 });
    expect((await call("polpo_costs_budget_set", {})).isError).toBe(true);
    const set = await call("polpo_costs_budget_set", { monthly_budget_usd: 6 });
    expect(set.content[0].text).toMatch(/monthly budget 2026-11: \$5\.95 of \$6\.00 \(99%\)/);
    const mb = await call("polpo_costs_budget_set", { mission_id: "m1", mission_budget_usd: 5 });
    expect(mb.content[0].text).toMatch(/RM-014 · Rossi · sito \(m1\): \$4\.00 of \$5\.00 \(80%\)/);
    expect((await call("polpo_costs_budget_get", {})).structuredContent.budget.missions).toHaveLength(1);
    const st = await call("polpo_costs_settings_update", { compute_rates: { daytona: { hourlyUsd: 0.1 } } });
    expect(st.structuredContent.settings).toMatchObject({ computeRates: { daytona: { hourlyUsd: 0.1 } } });
    const card = await call("polpo_costs_show", { range: "30d" });
    expect(card.structuredContent).toMatchObject({ kind: "costs", range: "30d", totals: { meteredUsd: 5.95 }, budget: { budgetUsd: 6 } });
    expect(card.content[0].text).toMatch(/Costs 30d: \$5\.95 metered/);
  });

  it("reads need polpo:read; reporting needs work; budgets and settings need admin", async () => {
    const names = async (scopes: string[]) => ((await (await mcp(scopes)).rpc("tools/list")).tools as Array<{ name: string }>).map((x) => x.name).filter((n) => n.includes("cost"));
    expect((await names(["polpo:read"])).sort()).toEqual(["polpo_costs_breakdown", "polpo_costs_budget_get", "polpo_costs_by_provider", "polpo_costs_external", "polpo_costs_show", "polpo_costs_summary"]);
    expect((await names(["polpo:work"])).sort()).toEqual(["polpo_cost_report", "polpo_costs_breakdown", "polpo_costs_budget_get", "polpo_costs_by_provider", "polpo_costs_external", "polpo_costs_show", "polpo_costs_summary"]);
    expect(await names(["polpo:admin"])).toEqual(["polpo_costs_summary", "polpo_costs_breakdown", "polpo_costs_by_provider", "polpo_costs_external", "polpo_cost_report", "polpo_costs_budget_get", "polpo_costs_budget_set", "polpo_costs_settings_update", "polpo_costs_show"]);
  });
});

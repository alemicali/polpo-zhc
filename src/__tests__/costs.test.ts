/**
 * Costs (docs/costs.md): periods, run / chat / media / external entries, metered vs subscription,
 * grouping keys (phase, mission group, playbook), breakdowns, computer estimates, budgets and their
 * thresholds, settings; the service (external store, budget alerts once per threshold).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  breakdownCosts, budgetStatus, computerCostEstimates, computerHourlyRate, costProviderLabel, costProviderOf, costsByProvider, describeCostsByProvider, enrichCostEntries, estimateListUsd, externalCostEntries, harnessChatCostEntries,
  mediaCostEntries, missionGroup, missionPlaybook, newThresholds, normalizeCostSettings, resolveCostRange, runCostEntries, runningIntervals, summarizeCosts,
  taskPhase, usageCostEntries, validateExternalCost,
  type CostMissionInput, type CostTaskInput,
} from "@polpo-ai/core/costs";
import { CostService, type CostServiceDeps } from "../costs/service.js";
import { FileExternalCostStore } from "../costs/external-store.js";
import { priceLookup } from "../costs/prices.js";

/** Local times (the periods are local days). */
const at = (d: number, h = 12, m = 0) => new Date(2026, 10, d, h, m).toISOString();
const NOW = new Date(2026, 10, 29, 15, 0).getTime();

const run = (o: Record<string, unknown>) => ({ runId: `r${Math.random()}`, startedAt: at(28, 9), endedAt: at(28, 10), status: "completed" as const, engine: "polpo" as const, ...o });

const missions: CostMissionInput[] = [
  { id: "m1", name: "RM-014 · Pasticceria Rossi · sito", prompt: "playbook:area-02-sito (lead=RM-014)", budgetUsd: 10, status: "active" },
  { id: "m2", name: "RM-014 · Pasticceria Rossi · logo", prompt: "playbook:area-01-logo (lead=RM-014)", status: "completed" },
  { id: "m3", name: "MI-003 · Bar Centrale · sito", prompt: "playbook:area-02-sito (lead=MI-003)", status: "completed" },
  { id: "m4", name: "weekly report", prompt: "write the weekly report" },
];
const tasks: CostTaskInput[] = [
  { id: "t1", title: "05 sito — home page", assignTo: "dev", missionId: "m1", runs: [run({ agent: "dev", engine: "claude-code", model: "claude-sonnet-4-5", cost: { harnessUsd: 3, tokens: 1000, costSource: "runtime" } })] },
  { id: "t2", title: "04 logo: three options", assignTo: "designer", missionId: "m2", runs: [run({ agent: "designer", cost: { modelUsd: 1, tokens: 500 } }), run({ agent: "designer", cost: { modelUsd: 0.5, tokens: 200 }, endedAt: at(27, 10) })] },
  { id: "t3", title: "05. Sito: contatti", assignTo: "dev", missionId: "m3", runs: [run({ agent: "dev", engine: "codex", model: "gpt-5.1-codex", auth: { kind: "subscription" }, cost: { tokens: 1_000_000, costSource: "subscription" } })] },
  // an older task without a mission id: its group is the mission's name
  { id: "t4", title: "draft", assignTo: "writer", group: "weekly report", runs: [run({ agent: "writer", cost: { modelUsd: 2, tokens: 300 }, computer: { id: "nina" } })] },
  { id: "t5", title: "not run yet", assignTo: "dev" },
];
const price = priceLookup(new Map([["gpt-5.1-codex", { inputPerM: 1.25, outputPerM: 10 }], ["claude-sonnet-4-5", { inputPerM: 3, outputPerM: 15 }]]));

describe("periods", () => {
  it("today, 7 and 30 days (today included), this month, custom days with to included", () => {
    expect(resolveCostRange({ range: "today" }, NOW).days).toEqual(["2026-11-29"]);
    const w = resolveCostRange({ range: "7d" }, NOW);
    expect(w.days).toHaveLength(7);
    expect(w.days[0]).toBe("2026-11-23");
    expect(resolveCostRange({}, NOW).days).toHaveLength(30);
    expect(resolveCostRange({ range: "month" }, NOW).days[0]).toBe("2026-11-01");
    const c = resolveCostRange({ from: "2026-11-02", to: "2026-11-04" }, NOW);
    expect(c.range).toBe("custom");
    expect(c.days).toEqual(["2026-11-02", "2026-11-03", "2026-11-04"]);
    expect(() => resolveCostRange({ range: "week" }, NOW)).toThrow(/range must be one of/);
    expect(() => resolveCostRange({ range: "custom" }, NOW)).toThrow(/from/);
    expect(() => resolveCostRange({ from: "2026-11-05", to: "2026-11-01" }, NOW)).toThrow(/after/);
  });
});

describe("entries", () => {
  it("runs: metered at the harness estimate or model cost; subscription runs with a list-price estimate, not billed", () => {
    const e = runCostEntries(tasks, { listPrice: price });
    expect(e).toHaveLength(5);
    const t1 = e.find((x) => x.taskId === "t1")!;
    expect(t1).toMatchObject({ kind: "run", billing: "metered", usd: 3, tokens: 1000, agent: "dev", engine: "claude-code", model: "claude-sonnet-4-5" });
    const sub = e.find((x) => x.taskId === "t3")!;
    expect(sub).toMatchObject({ billing: "subscription", usd: 0, tokens: 1_000_000 });
    // 80% input at $1.25/M + 20% output at $10/M
    expect(sub.listUsd).toBeCloseTo(0.8 * 1.25 + 0.2 * 10, 6);
    expect(e.find((x) => x.taskId === "t4")!.computer).toBe("nina");
    // a CLI engine is always a subscription
    expect(runCostEntries([{ id: "x", title: "x", runs: [run({ engine: "claude-cli", cost: { harnessUsd: 0.4, tokens: 10 } })] }])[0]).toMatchObject({ billing: "subscription", usd: 0, listUsd: 0.4 });
    // a runtime estimate behind a gateway is marked estimated
    expect(runCostEntries([{ id: "x", title: "x", runs: [run({ engine: "claude-code", cost: { harnessUsd: 1, costSource: "runtime-estimate" } })] }])[0]!.estimated).toBe(true);
    expect(estimateListUsd(0, { inputPerM: 1, outputPerM: 1 })).toBeUndefined();
  });

  it("runs: a task with dropped runs gets its harness cost back from usage records", () => {
    const runs = Array.from({ length: 20 }, () => run({ engine: "claude-code", cost: { harnessUsd: 1, tokens: 10 } }));
    const e = runCostEntries([{ id: "big", title: "big", runs }], { harnessUsage: { big: { usd: 26, tokens: 300 } } });
    expect(e).toHaveLength(21);
    expect(e.at(-1)).toMatchObject({ usd: 6, tokens: 100, source: "recovered" });
  });

  it("usage: chats priced; harness turns (in runs) and images (in the media log) skipped; CLI chats are subscriptions", () => {
    const e = usageCostEntries([
      { timestamp: at(28), source: "orchestrator_chat", provider: "anthropic", model: "claude-sonnet-4-5", totalTokens: 100, cost: 0.01 },
      { timestamp: at(28), source: "agent_harness", sessionId: "t1", totalTokens: 1000, cost: 3 },
      { timestamp: at(28), source: "image", cost: 0.04 },
      { timestamp: at(28), source: "agent_chat", provider: "codex-cli", model: "gpt-5.1-codex", inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cost: 0 },
    ], { listPrice: price });
    expect(e.map((x) => [x.source, x.billing, x.usd])).toEqual([["orchestrator_chat", "metered", 0.01], ["agent_chat", "subscription", 0]]);
    expect(e[1]!.listUsd).toBeCloseTo((1000 * 1.25 + 100 * 10) / 1e6, 8);
  });

  it("media, harness chat sessions (not priced twice) and external costs", () => {
    const media = mediaCostEntries([
      { id: "img_1", at: at(28), model: "gw:openai/gpt-image-2", costUsd: 0.04, caller: { kind: "agent", id: "designer", taskId: "t2" } },
      { id: "img_2", at: at(28), model: "gw:x", costUsd: 0, caller: { kind: "api" } },
      { id: "img_3", at: at(28), model: "gw:x", costUsd: 0.02, caller: { kind: "mission", id: "m3" } },
    ]);
    expect(media.map((m) => [m.usd, m.agent, m.taskId, m.missionId])).toEqual([[0.04, "designer", "t2", undefined], [0.02, undefined, undefined, "m3"]]);
    const chats = harnessChatCostEntries([
      { scope: "chat", agent: "dev", harness: "claude-code", chatSessionId: "s1", costUsd: 0.5, updatedAt: at(28) },
      { scope: "chat", agent: "dev", harness: "claude-code", chatSessionId: "s2", costUsd: 0.7, updatedAt: at(28) },
      { scope: "task", agent: "dev", harness: "claude-code", costUsd: 9, updatedAt: at(28) },
    ], new Set(["s2"]));
    expect(chats.map((c) => c.usd)).toEqual([0.5]);
    const ext = externalCostEntries([{ id: "cost_x", at: at(28), source: "google-places", amountUsd: 0.17, estimated: true, taskId: "t1" }]);
    expect(ext[0]).toMatchObject({ kind: "external", usd: 0.17, estimated: true, source: "google-places" });
  });

  it("external reports: units × unit cost, the source as a slug, problems listed", () => {
    expect(validateExternalCost({ source: "Google Places", units: 5, unitCostUsd: 0.034 })).toMatchObject({ source: "google-places", amountUsd: 0.17, units: 5 });
    expect(validateExternalCost({ source: "twilio", amountUsd: "1.5", estimated: true, category: "Messaging" })).toMatchObject({ amountUsd: 1.5, estimated: true, category: "messaging" });
    expect(() => validateExternalCost({ source: "", amountUsd: -1 })).toThrow(/source.*amountUsd/);
    expect(() => validateExternalCost({ source: "x" })).toThrow(/amountUsd/);
    expect(() => validateExternalCost({ source: "x", amountUsd: 1, at: "nope" })).toThrow(/at:/);
  });
});

describe("grouping keys", () => {
  it("phase from the title's numeric prefix, group from the mission name before ' · ', playbook from the prompt", () => {
    expect(taskPhase("04 logo — draft three options")).toBe("04 logo");
    expect(taskPhase("05. Sito: home")).toBe("05 sito");
    expect(taskPhase("12) SEO audit")).toBe("12 seo");
    expect(taskPhase("Write the report")).toBeUndefined();
    expect(missionGroup("RM-014 · Pasticceria Rossi · sito")).toBe("RM-014");
    expect(missionGroup("weekly report")).toBeUndefined();
    expect(missionPlaybook("playbook:area-02-sito (lead=RM-014)")).toBe("area-02-sito");
    expect(missionPlaybook("playbook:quick")).toBe("quick");
    expect(missionPlaybook("do it")).toBeUndefined();
  });

  it("entries get their mission (by id, or by group name for older tasks), playbook, group and phase", () => {
    const e = enrichCostEntries(runCostEntries(tasks, { listPrice: price }), tasks, missions);
    expect(e.find((x) => x.taskId === "t1")).toMatchObject({ mission: "RM-014 · Pasticceria Rossi · sito", playbook: "area-02-sito", group: "RM-014", phase: "05 sito" });
    expect(e.find((x) => x.taskId === "t4")).toMatchObject({ missionId: "m4", mission: "weekly report" });
    expect(e.find((x) => x.taskId === "t4")!.group).toBeUndefined();
  });
});

describe("summary and breakdowns", () => {
  const range = resolveCostRange({ range: "7d" }, NOW);
  const entries = enrichCostEntries([
    ...runCostEntries(tasks, { listPrice: price }),
    ...usageCostEntries([{ timestamp: at(29, 9), source: "orchestrator_chat", totalTokens: 100, cost: 0.25 }]),
    ...mediaCostEntries([{ id: "img_1", at: at(28), model: "gw:x", costUsd: 0.5, caller: { kind: "agent", id: "designer", taskId: "t2" } }]),
    ...externalCostEntries([{ id: "cost_a", at: at(29, 8), source: "google-places", amountUsd: 0.75, missionId: "m3", estimated: true }]),
    // outside the period
    ...externalCostEntries([{ id: "cost_old", at: at(1), source: "google-places", amountUsd: 100 }]),
  ], tasks, missions);

  it("metered spend excludes subscriptions (shown apart with their estimate) and compute (an estimate, apart)", () => {
    const computers = computerCostEstimates([{ id: "nina", kind: "daytona", resources: { cpus: 2, memoryMb: 4096 } }],
      { nina: { status: "running", runningSince: at(29, 13), uptimeMs: 0, activity: [{ at: at(29, 13), kind: "status", status: "running" }] } }, range, undefined, NOW);
    const s = summarizeCosts(entries, range, { computers, monthSpentUsd: 8.5, settings: { monthlyBudgetUsd: 10 }, now: NOW });
    expect(s.totals).toMatchObject({ meteredUsd: 8, runsUsd: 6.5, chatUsd: 0.25, mediaUsd: 0.5, externalUsd: 0.75, estimatedUsd: 0.75 });
    expect(s.totals.subscription).toMatchObject({ tokens: 1_000_000, entries: 1 });
    expect(s.totals.subscription.listUsd).toBeCloseTo(3, 6);
    // 2 h × (2 vCPU × 0.0504 + 4 GiB × 0.0162)
    expect(s.totals.computeEstimateUsd).toBeCloseTo(2 * (2 * 0.0504 + 4 * 0.0162), 6);
    expect(s.daily).toHaveLength(7);
    const d28 = s.daily.find((d) => d.date === "2026-11-28")!;
    expect(d28).toMatchObject({ runsUsd: 6, mediaUsd: 0.5, subscriptionListUsd: 3 });
    expect(s.daily.find((d) => d.date === "2026-11-27")!.runsUsd).toBe(0.5);
    expect(s.daily.find((d) => d.date === "2026-11-29")!.computeUsd).toBeGreaterThan(0);
    expect(s.budget).toMatchObject({ budgetUsd: 10, spentUsd: 8.5, reached: [0.8], over: false, period: "2026-11" });
    expect(s.top.agents[0]).toMatchObject({ label: "dev", meteredUsd: 3 });
    expect(s.notes.join(" ")).toMatch(/Subscription runs/);
    expect(s.notes.join(" ")).toMatch(/Compute is an estimate/);
  });

  it("by group: cost per lead with the missions counted and the cost per mission", () => {
    const rows = breakdownCosts(entries.filter((e) => Date.parse(e.at) >= range.from), "group");
    const rm = rows.find((r) => r.key === "RM-014")!;
    expect(rm).toMatchObject({ meteredUsd: 5, missions: 2, perMissionUsd: 2.5 });
    const mi = rows.find((r) => r.key === "MI-003")!;
    expect(mi).toMatchObject({ meteredUsd: 0.75, externalUsd: 0.75, subscriptionTokens: 1_000_000, missions: 1 });
  });

  it("by playbook, phase, mission (with its budget), engine, model and source", () => {
    const inRange = entries.filter((e) => Date.parse(e.at) >= range.from);
    expect(breakdownCosts(inRange, "playbook").map((r) => [r.key, r.meteredUsd])).toEqual([["area-02-sito", 3.75], ["", 2.25], ["area-01-logo", 2]]);
    // "05 sito" and the entries without a phase both spent 3: the subscription estimate breaks the tie
    expect(breakdownCosts(inRange, "phase").map((r) => r.key)).toEqual(["05 sito", "", "04 logo"]);
    expect(breakdownCosts(inRange, "mission", { missions }).find((r) => r.key === "m1")).toMatchObject({ budgetUsd: 10, status: "active", meteredUsd: 3 });
    expect(breakdownCosts(inRange, "engine").slice(0, 2).map((r) => [r.key, r.meteredUsd])).toEqual([["polpo", 3.75], ["claude-code", 3]]);
    expect(breakdownCosts(inRange, "source").map((r) => r.key).sort()).toEqual(["google-places", "media", "orchestrator_chat", "runs"]);
    const shares = breakdownCosts(inRange, "agent").reduce((s, r) => s + r.share, 0);
    expect(shares).toBeCloseTo(1, 3);
  });

  it("by computer: the compute estimate alongside, also for computers nothing ran on", () => {
    const computers = computerCostEstimates([{ id: "nina", kind: "daytona" }, { id: "ivo", name: "Ivo", kind: "e2b" }],
      { ivo: { status: "stopped", uptimeMs: 0, activity: [{ at: at(28, 10), kind: "status", status: "running" }, { at: at(28, 12), kind: "status", status: "stopped" }] } }, range, undefined, NOW);
    const rows = breakdownCosts(entries.filter((e) => Date.parse(e.at) >= range.from), "computer", { computers });
    expect(rows.find((r) => r.key === "nina")).toMatchObject({ meteredUsd: 2, computeEstimateUsd: 0 });
    expect(rows.find((r) => r.key === "ivo")).toMatchObject({ label: "Ivo", meteredUsd: 0 });
    expect(rows.find((r) => r.key === "ivo")!.computeEstimateUsd).toBeCloseTo(2 * (2 * 0.0504 + 0.5 * 0.0162), 6);
  });
});

describe("by engine, provider and model", () => {
  const prun = (o: Record<string, unknown>) => run({ endedAt: at(28, 10), ...o });
  const ptasks: CostTaskInput[] = [{
    id: "p1", title: "providers", assignTo: "dev", runs: [
      prun({ engine: "claude-code", model: "claude-sonnet-4-6", auth: { kind: "api-key" }, cost: { harnessUsd: 2, tokens: 1000, costSource: "runtime" } }),
      prun({ engine: "claude-code", model: "global.anthropic.claude-sonnet-4-6", auth: { kind: "bedrock", region: "eu-west-1" }, cost: { harnessUsd: 1, tokens: 400, costSource: "runtime" } }),
      prun({ engine: "codex", model: "gpt-6", auth: { kind: "subscription" }, cost: { tokens: 50_000, costSource: "subscription" } }),
      prun({ engine: "opencode", model: "polpo-gateway/@cf/meta/llama-4", auth: { kind: "gateway", provider: "polpo-gateway" }, cost: { harnessUsd: 0.02, tokens: 3000, costSource: "neurons" } }),
      // OpenCode on a gateway model without a price: tokens, no USD
      prun({ engine: "opencode", model: "polpo-gateway/mystery-model", auth: { kind: "gateway", provider: "polpo-gateway" }, cost: { tokens: 7000, costSource: "tokens-only" } }),
      prun({ engine: "opencode", model: "amazon-bedrock/global.moonshotai.kimi-k3.1", auth: { kind: "bedrock", provider: "amazon-bedrock" }, cost: { harnessUsd: 0.5, tokens: 900, costSource: "price-list" } }),
      prun({ model: "anthropic:claude-haiku-4-5", cost: { modelUsd: 0.25, tokens: 600 } }),
      // Polpo's engine on a ChatGPT plan signed in with OAuth: a subscription, not $0 of spend
      prun({ model: "openai-codex:gpt-6-luna", cost: { modelUsd: 0, tokens: 8000 } }),
      prun({ engine: "claude-cli", model: "claude-opus-5", cost: { tokens: 20_000, costSource: "subscription" } }),
    ],
  }];
  const entries = [
    ...runCostEntries(ptasks, { listPrice: price }),
    ...usageCostEntries([
      { timestamp: at(28), source: "orchestrator_chat", provider: "anthropic", model: "claude-sonnet-4-6", totalTokens: 100, cost: 0.1 },
      { timestamp: at(28), source: "agent_chat", provider: "openai-codex", model: "gpt-6-luna", totalTokens: 500, cost: 0 },
    ]),
    ...mediaCostEntries([{ id: "img", at: at(28), model: "vercel-ai-gateway:openai/gpt-image-2", costUsd: 0.04, caller: { kind: "agent", id: "dev" } }]),
    ...externalCostEntries([{ id: "c1", at: at(28), source: "google-places", amountUsd: 0.17 }]),
  ];

  it("who bills each run: the authentication, the gateway, the plan, the model id's provider", () => {
    expect(costProviderOf({ engine: "claude-code", auth: { kind: "api-key" } })).toBe("anthropic");
    expect(costProviderOf({ engine: "codex", auth: { kind: "api-key" } })).toBe("openai");
    expect(costProviderOf({ engine: "codex", auth: { kind: "subscription" } })).toBe("openai-codex");
    expect(costProviderOf({ engine: "claude-code", auth: { kind: "vertex" } })).toBe("google-vertex");
    expect(costProviderOf({ engine: "codex", auth: { kind: "ai-gateway" } })).toBe("vercel-ai-gateway");
    expect(costProviderOf({ engine: "opencode", auth: { kind: "ai-gateway", provider: "vercel" } })).toBe("vercel-ai-gateway");
    expect(costProviderOf({ engine: "opencode", model: "polpo-gateway/x", auth: { kind: "gateway", provider: "polpo-gateway" } })).toBe("gateway");
    expect(costProviderOf({ engine: "claude-code", model: "@cf/qwen/qwen3", auth: { kind: "gateway" } })).toBe("cloudflare-workers-ai");
    expect(costProviderOf({ engine: "opencode", auth: { kind: "api-key", provider: "openrouter" } })).toBe("openrouter");
    expect(costProviderOf({ engine: "codex-cli" })).toBe("openai-codex");
    expect(costProviderOf({ engine: "claude-cli" })).toBe("claude-subscription");
    expect(costProviderOf({ model: "amazon-bedrock/global.anthropic.claude-sonnet-4-6" })).toBe("amazon-bedrock");
    expect(costProviderOf({ model: "claude-sonnet-4-6" })).toBe("anthropic");
    expect(costProviderOf({ model: "gpt-6" })).toBe("openai");
    expect(costProviderOf({ engine: "polpo" })).toBeUndefined();
    expect(costProviderLabel("amazon-bedrock")).toBe("Amazon Bedrock");
    expect(costProviderLabel(undefined)).toBe("(unknown provider)");
  });

  it("subscriptions are tokens on a plan (never $0 of spend); runs without a price are unpriced with their tokens", () => {
    const polpoPlan = entries.find((e) => e.model === "openai-codex:gpt-6-luna")!;
    expect(polpoPlan).toMatchObject({ billing: "subscription", usd: 0, tokens: 8000, provider: "openai-codex" });
    expect(entries.find((e) => e.source === "agent_chat")).toMatchObject({ billing: "subscription", provider: "openai-codex", engine: "polpo" });
    const mystery = entries.find((e) => e.model === "polpo-gateway/mystery-model")!;
    expect(mystery).toMatchObject({ billing: "metered", usd: 0, unpriced: true, tokens: 7000, provider: "gateway" });
    expect(entries.find((e) => e.kind === "media")).toMatchObject({ provider: "vercel-ai-gateway" });
    expect(entries.find((e) => e.kind === "external")).toMatchObject({ provider: "google-places" });
    const s = summarizeCosts(entries, resolveCostRange({ range: "7d" }, NOW), { now: NOW });
    expect(s.totals.unpriced).toEqual({ tokens: 7000, entries: 1 });
    expect(s.notes.join(" ")).toMatch(/no known price/);
  });

  it("totals and the split by engine, provider and model, with the engines and providers each row ran on", () => {
    const b = costsByProvider(entries);
    expect(b.totals).toMatchObject({ meteredUsd: 4.08, subscriptionTokens: 78_500, subscriptionEntries: 4, unpricedTokens: 7000, unpricedEntries: 1, entries: 13 });
    expect(b.totals.tokens).toBe(1000 + 400 + 3000 + 7000 + 900 + 600 + 100);

    const engine = (k: string) => b.engines.find((r) => r.key === k)!;
    expect(engine("claude-code")).toMatchObject({ label: "Claude Code Harness", meteredUsd: 3, billing: "metered", providers: ["Amazon Bedrock", "Anthropic API"] });
    expect(engine("codex")).toMatchObject({ label: "Codex Harness", meteredUsd: 0, billing: "subscription", subscriptionTokens: 50_000 });
    expect(engine("opencode")).toMatchObject({ meteredUsd: 0.52, billing: "mixed", unpricedTokens: 7000, unpricedEntries: 1 });
    expect(engine("claude-cli")).toMatchObject({ label: "Claude Code CLI", billing: "subscription", subscriptionTokens: 20_000 });
    expect(engine("polpo")).toMatchObject({ label: "Polpo", meteredUsd: 0.35, billing: "mixed", subscriptionTokens: 8500 });
    expect(engine("media")).toMatchObject({ label: "Image generation", meteredUsd: 0.04 });
    expect(engine("external")).toMatchObject({ label: "External services", meteredUsd: 0.17 });
    expect(b.engines[0]!.key).toBe("claude-code");

    const provider = (k: string) => b.providers.find((r) => r.key === k)!;
    expect(provider("anthropic")).toMatchObject({ label: "Anthropic API", meteredUsd: 2.35, engines: ["Claude Code Harness", "Polpo"] });
    expect(provider("amazon-bedrock")).toMatchObject({ meteredUsd: 1.5, engines: ["Claude Code Harness", "OpenCode Harness"] });
    expect(provider("openai-codex")).toMatchObject({ label: "OpenAI Codex (ChatGPT plan)", billing: "subscription", subscriptionTokens: 58_500, meteredUsd: 0 });
    expect(provider("cloudflare-workers-ai")).toMatchObject({ meteredUsd: 0.02, billing: "metered" });
    expect(provider("gateway")).toMatchObject({ label: "Custom gateway", billing: "unpriced", unpricedTokens: 7000, meteredUsd: 0 });
    expect(provider("claude-subscription")).toMatchObject({ billing: "subscription", subscriptionTokens: 20_000 });
    expect(provider("vercel-ai-gateway")).toMatchObject({ meteredUsd: 0.04, mediaUsd: 0.04 });
    expect(provider("google-places")).toMatchObject({ meteredUsd: 0.17, externalUsd: 0.17 });
    expect(b.providers.reduce((s, r) => s + r.share, 0)).toBeCloseTo(1, 3);

    const model = b.models.find((r) => r.key === "claude-sonnet-4-6")!;
    expect(model).toMatchObject({ meteredUsd: 2.1, engines: ["Claude Code Harness", "Polpo"], providers: ["Anthropic API"] });
    expect(b.models.find((r) => r.key === "polpo-gateway/mystery-model")).toMatchObject({ billing: "unpriced", unpricedTokens: 7000 });
    expect(costsByProvider(entries, { limit: 2 }).providers).toHaveLength(2);
    expect(costsByProvider([]).totals.entries).toBe(0);
  });

  it("as text: subscriptions and unpriced rows never read as $0", () => {
    const text = describeCostsByProvider(costsByProvider(entries));
    expect(text).toMatch(/by engine:/);
    expect(text).toMatch(/OpenAI Codex \(ChatGPT plan\): subscription \(not billed\)/);
    expect(text).toMatch(/Custom gateway: unpriced \(cost unknown\)/);
    expect(text).toMatch(/unpriced: 7,000 tokens/);
    expect(describeCostsByProvider(costsByProvider([]))).toBe("No spend in this period.");
  });
});

describe("computer estimates", () => {
  it("rates: the computer's own, the provider's from settings, else the documented defaults by size; host is not estimated", () => {
    expect(computerHourlyRate({ id: "nina", kind: "daytona" }, { computerHourlyUsd: { nina: 0.5 } })).toEqual({ usd: 0.5, source: "computer" });
    expect(computerHourlyRate({ id: "nina", kind: "daytona" }, { computeRates: { daytona: { hourlyUsd: 0.2 } } })).toEqual({ usd: 0.2, source: "settings" });
    expect(computerHourlyRate({ id: "nina", kind: "daytona" })).toMatchObject({ usd: 0.0666, source: "default", cpus: 1, memoryGb: 1 });
    const sized = computerHourlyRate({ id: "x", kind: "e2b", resources: { cpus: 4, memoryMb: 8192 } }, { computeRates: { e2b: { cpuHourUsd: 0.1 } } })!;
    expect(sized.source).toBe("settings");
    expect(sized.usd).toBeCloseTo(4 * 0.1 + 8 * 0.0162, 6);
    expect(computerHourlyRate({ id: "host", kind: "host" })).toBeUndefined();
  });

  it("running periods from the activity and the current run, split by local day; partial when older ones rolled out", () => {
    const range = resolveCostRange({ range: "7d" }, NOW);
    const rt = {
      status: "running", runningSince: at(29, 14), uptimeMs: 2 * 3_600_000,
      activity: [
        { at: at(28, 23), kind: "status", status: "running" }, { at: at(29, 1), kind: "status", status: "stopped" },
        { at: at(29, 14), kind: "status", status: "running" },
      ],
    };
    const iv = runningIntervals(rt, NOW);
    expect(iv.intervals).toHaveLength(2);
    expect(iv.complete).toBe(true);
    const [est] = computerCostEstimates([{ id: "nina", kind: "daytona" }], { nina: rt }, range, { computerHourlyUsd: { nina: 1 } }, NOW);
    expect(est!.byDay).toEqual({ "2026-11-28": 1, "2026-11-29": 2 });
    expect(est).toMatchObject({ hours: 3, usd: 3, lifetimeHours: 3, partial: false });
    // 10 h of uptime but only the last hour in the activity, which starts inside the period: partial
    const [part] = computerCostEstimates([{ id: "nina", kind: "daytona" }], { nina: { ...rt, uptimeMs: 10 * 3_600_000, activity: [{ at: at(29, 14), kind: "status", status: "running" }] } }, range, undefined, NOW);
    expect(part!.partial).toBe(true);
  });
});

describe("budgets and settings", () => {
  it("thresholds reached, and only the new ones alert", () => {
    expect(budgetStatus(8, 10)).toMatchObject({ used: 0.8, reached: [0.8], over: false, remainingUsd: 2 });
    expect(budgetStatus(12, 10, [1, 0.5])).toMatchObject({ reached: [0.5, 1], over: true });
    expect(newThresholds([0.8, 1], [0.8])).toEqual([1]);
    expect(newThresholds([0.8], undefined)).toEqual([0.8]);
  });

  it("settings.costs: invalid parts left out and listed", () => {
    expect(normalizeCostSettings({ monthlyBudgetUsd: 500, thresholds: [1, 0.5, 0.8], computerHourlyUsd: { nina: 0.3 } })).toEqual({
      value: { monthlyBudgetUsd: 500, thresholds: [0.5, 0.8, 1], computerHourlyUsd: { nina: 0.3 } }, problems: [],
    });
    const bad = normalizeCostSettings({ monthlyBudgetUsd: -1, thresholds: [5], computeRates: { aws: {}, daytona: { cpuHourUsd: "x" } }, subscriptionInputShare: 2 });
    expect(bad.value).toBeUndefined();
    expect(bad.problems.join(" ")).toMatch(/monthlyBudgetUsd.*thresholds.*aws.*cpuHourUsd.*subscriptionInputShare/);
  });
});

describe("the cost service", () => {
  let dir: string;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  function service(o: Partial<CostServiceDeps> & { budget?: number } = {}) {
    dir = mkdtempSync(join(tmpdir(), "polpo-costs-"));
    const events: Array<[string, Record<string, unknown>]> = [];
    let ms = missions.map((m) => ({ ...m }));
    let now = NOW;
    const s = new CostService({
      polpoDir: () => dir,
      tasks: async () => tasks,
      missions: async () => ms,
      usage: async () => [],
      media: () => [],
      harnessSessions: () => [],
      computers: () => [],
      computerRuntimes: () => ({}),
      settings: () => ({ monthlyBudgetUsd: o.budget ?? 10 }),
      emit: (e, p) => events.push([e, p]),
      now: () => now,
      ...o,
    });
    return { s, events, setMissions: (next: typeof ms) => { ms = next; s.invalidate(); }, tick: (by: number) => { now += by; s.invalidate(); } };
  }

  it("reports external costs to its file (runner and server share it) and lists them newest first", async () => {
    const { s, events } = service();
    const r = s.report({ source: "google-places", units: 10, unitCostUsd: 0.017, missionId: "m3", taskId: "t3" }, "agent:dev");
    expect(r).toMatchObject({ source: "google-places", amountUsd: 0.17, reportedBy: "agent:dev" });
    expect(readFileSync(join(dir, "costs", "external.jsonl"), "utf-8")).toContain(r.id);
    expect(events[0]).toEqual(["costs:reported", expect.objectContaining({ id: r.id, amountUsd: 0.17, missionId: "m3" })]);
    new FileExternalCostStore(() => dir).add({ source: "twilio", amountUsd: 1 }, "api", new Date(NOW + 1000));
    s.invalidate();
    expect(s.listExternal({}).records.map((x) => x.source)).toEqual(["twilio", "google-places"]);
    expect(s.listExternal({ missionId: "m3" })).toMatchObject({ total: 1, totalUsd: 0.17 });
    const summary = await s.summary({ range: "7d" });
    expect(summary.totals.externalUsd).toBeCloseTo(1.17, 6);
    expect(s.removeExternal(r.id)).toBe(true);
    expect(s.removeExternal(r.id)).toBe(false);
    expect(() => s.report({ source: "x" })).toThrow(/amountUsd/);
  });

  it("budget alerts fire once per threshold: the month for the instance, the budget value for a mission", async () => {
    const { s, events, setMissions, tick } = service({ budget: 8 });
    // this month: 3 + 1.5 + 2 = 6.5 metered of 8 → 81%; mission m1 spent 3 of 10 → none
    const first = await s.checkBudgets();
    expect(first).toEqual([expect.objectContaining({ scope: "instance", threshold: 0.8, budgetUsd: 8, period: "2026-11" })]);
    expect(events.filter(([e]) => e === "costs:budget-threshold")).toHaveLength(1);
    expect(await s.checkBudgets()).toEqual([]);
    // a mission budget at 3: 100% reached → the highest threshold is the news (0.8 marked too)
    setMissions(missions.map((m) => (m.id === "m1" ? { ...m, budgetUsd: 3 } : m)));
    expect(await s.checkBudgets()).toEqual([expect.objectContaining({ scope: "mission", missionId: "m1", threshold: 1 })]);
    expect(await s.checkBudgets()).toEqual([]);
    // the budget raised to 3.6: 3/3.6 = 83% → its thresholds start over
    setMissions(missions.map((m) => (m.id === "m1" ? { ...m, budgetUsd: 3.6 } : m)));
    expect(await s.checkBudgets()).toEqual([expect.objectContaining({ scope: "mission", threshold: 0.8, budgetUsd: 3.6 })]);
    const view = await s.budget();
    expect(view.missions[0]).toMatchObject({ id: "m1", spentUsd: 3, reached: [0.8] });
    // next month: the instance's thresholds start over (no spend yet in December)
    tick(5 * 86_400_000);
    expect((await s.budget()).instance).toMatchObject({ period: "2026-12", spentUsd: 0, reached: [] });
  });

  it("breakdowns and the summary's notes; an invalid range is an error", async () => {
    const { s } = service();
    const { rows } = await s.breakdown({ range: "30d" }, "group");
    expect(rows.find((r) => r.key === "RM-014")).toMatchObject({ missions: 2 });
    await expect(s.summary({ range: "nope" })).rejects.toThrow(/range must be one of/);
  });
});

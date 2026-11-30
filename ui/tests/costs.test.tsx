/**
 * The Costs page (pages/costs.tsx): metered spend with subscriptions and compute apart, the period
 * in the URL, breakdowns (cost per group with the missions counted), budgets, external costs.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CostBreakdownRow, CostProviderBreakdown, CostSummary } from "@polpo-ai/react";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; args: unknown[] }>,
  rows: {} as Record<string, unknown[]>,
}));

const row = (o: Partial<CostBreakdownRow> & { key: string; meteredUsd: number }): CostBreakdownRow => ({
  label: o.key, runsUsd: o.meteredUsd, chatUsd: 0, mediaUsd: 0, externalUsd: 0, tokens: 0, subscriptionTokens: 0, subscriptionListUsd: 0, subscriptionEntries: 0,
  unpricedTokens: 0, unpricedEntries: 0, entries: 1, billing: "metered", share: 0.5, ...o,
});

const SUMMARY: CostSummary = {
  currency: "USD", range: "30d", from: "2026-10-31T00:00:00Z", to: "2026-11-30T00:00:00Z",
  totals: { meteredUsd: 12.5, runsUsd: 10, chatUsd: 1.5, mediaUsd: 0.5, externalUsd: 0.5, estimatedUsd: 0, tokens: 12000, subscription: { tokens: 50000, listUsd: 3.25, entries: 2 }, unpriced: { tokens: 7000, entries: 1 }, computeEstimateUsd: 4.2, entries: 9 },
  daily: [
    { date: "2026-11-28", meteredUsd: 5, runsUsd: 5, chatUsd: 0, mediaUsd: 0, externalUsd: 0, computeUsd: 1, subscriptionListUsd: 0, tokens: 10 },
    { date: "2026-11-29", meteredUsd: 7.5, runsUsd: 5, chatUsd: 1.5, mediaUsd: 0.5, externalUsd: 0.5, computeUsd: 3.2, subscriptionListUsd: 3.25, tokens: 10 },
  ],
  top: { agents: [], missions: [], sources: [] },
  computers: [{ id: "nina", name: "Nina", kind: "daytona", hours: 63, ratePerHourUsd: 0.0666, rateSource: "default", usd: 4.2, lifetimeHours: 100, lifetimeUsd: 6.66, partial: false, status: "stopped", byDay: {} }],
  budget: { budgetUsd: 20, spentUsd: 12.5, used: 0.625, remainingUsd: 7.5, thresholds: [0.8, 1], reached: [], over: false, period: "2026-11" },
  notes: ["Subscription runs (personal plans) show an estimated list-price equivalent: not billed, not in the metered spend."],
};

const SPLIT: CostProviderBreakdown = {
  from: "", to: "",
  totals: { meteredUsd: 12.5, tokens: 12000, subscriptionTokens: 50000, subscriptionListUsd: 3.25, subscriptionEntries: 2, unpricedTokens: 7000, unpricedEntries: 1, entries: 9 },
  engines: [
    row({ key: "claude-code", label: "Claude Code Harness", meteredUsd: 10, tokens: 5000, providers: ["Amazon Bedrock", "Anthropic API"] }),
    row({ key: "codex", label: "Codex Harness", meteredUsd: 0, share: 0, billing: "subscription", subscriptionTokens: 50000, subscriptionListUsd: 3.25, subscriptionEntries: 2, providers: ["OpenAI Codex (ChatGPT plan)"] }),
  ],
  providers: [
    row({ key: "anthropic", label: "Anthropic API", meteredUsd: 8, engines: ["Claude Code Harness"] }),
    row({ key: "openai-codex", label: "OpenAI Codex (ChatGPT plan)", meteredUsd: 0, share: 0, billing: "subscription", subscriptionTokens: 50000, subscriptionEntries: 2 }),
    row({ key: "gateway", label: "Custom gateway", meteredUsd: 0, share: 0, billing: "unpriced", tokens: 7000, unpricedTokens: 7000, unpricedEntries: 1, engines: ["OpenCode Harness"] }),
  ],
  models: [row({ key: "claude-sonnet-4-6", meteredUsd: 8, engines: ["Claude Code Harness"], providers: ["Anthropic API"] })],
};

vi.mock("@polpo-ai/react", () => ({
  useCostSummary: (range: unknown) => { state.calls.push({ fn: "summary", args: [range] }); return { summary: SUMMARY, isLoading: false, error: null, refetch: async () => {} }; },
  useCostBreakdown: (by: string, range: unknown) => {
    state.calls.push({ fn: "breakdown", args: [by, range] });
    return { breakdown: { by, from: "", to: "", rows: state.rows[by] ?? [] }, isLoading: false, error: null, refetch: async () => {} };
  },
  useCostsByProvider: (range: unknown) => {
    state.calls.push({ fn: "byProvider", args: [range] });
    return { split: SPLIT, isLoading: false, error: null, refetch: async () => {} };
  },
  useCostBudget: () => ({
    budget: { instance: SUMMARY.budget, thresholds: [0.8, 1], missions: [{ id: "m1", name: "RM-014 · Rossi · sito", budgetUsd: 10, spentUsd: 9, used: 0.9, reached: [0.8], over: false }],
      gateways: [{ gateway: "anthropic-api", monthlyUsd: 200, spentUsd: 210, percent: 105, reached: [{ atPercent: 80, action: "alert" }, { atPercent: 100, action: "hold-new" }], holdsNew: true }] },
    settings: { settings: {}, defaults: { thresholds: [0.8, 1], computeRates: {}, subscriptionInputShare: 0.8 } },
    isLoading: false, error: null, refetch: async () => {},
    setMonthlyBudget: async (b: unknown) => { state.calls.push({ fn: "setMonthlyBudget", args: [b] }); },
    setMissionBudget: async (...a: unknown[]) => { state.calls.push({ fn: "setMissionBudget", args: a }); },
    updateSettings: async (c: unknown) => { state.calls.push({ fn: "updateSettings", args: [c] }); },
  }),
  useExternalCosts: () => ({
    list: { records: [{ id: "cost_abcdef123456", at: "2026-11-29T10:00:00Z", source: "google-places", amountUsd: 0.5, estimated: true, units: 30, unit: "call", agent: "scout" }], total: 1, totalUsd: 0.5 },
    isLoading: false, error: null, refetch: async () => {},
    report: async (r: unknown) => { state.calls.push({ fn: "report", args: [r] }); return {}; },
    remove: async (id: string) => { state.calls.push({ fn: "remove", args: [id] }); },
  }),
}));

import { MemoryRouter } from "react-router-dom";
import { CostsPage } from "../src/pages/costs";
import { costUsd, parseUsdInput, rowAmount, tokensText } from "../src/lib/costs";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  state.calls = [];
  state.rows = {
    agent: [row({ key: "dev", meteredUsd: 10, share: 0.8 })],
    group: [row({ key: "RM-014", meteredUsd: 9, missions: 3, perMissionUsd: 3 }), row({ key: "", label: "(no group)", meteredUsd: 3.5 })],
    profile: [row({ key: "nina-sol", meteredUsd: 4 }), row({ key: "", label: "(no profile)", meteredUsd: 1 })],
    gateway: [row({ key: "anthropic-api", label: "Anthropic API", meteredUsd: 5 }), row({ key: "", label: "(no gateway)", meteredUsd: 1 })],
  };
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const render = async (path = "/costs") => {
  await act(async () => { root.render(<MemoryRouter initialEntries={[path]}><CostsPage /></MemoryRouter>); });
};
const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); };

describe("Costs page", () => {
  test("metered spend apart from subscriptions (estimate, not billed) and compute (estimate)", async () => {
    await render();
    expect(container.querySelector('[data-testid="costs-metered"]')!.textContent).toContain("$12.50");
    expect(container.querySelector('[data-testid="costs-subscription"]')!.textContent).toMatch(/≈ \$3\.25.*50,000 tokens.*not in the spend/);
    expect(container.querySelector('[data-testid="costs-compute"]')!.textContent).toMatch(/≈ \$4\.20/);
    expect(container.querySelector('[data-testid="costs-notes"]')!.textContent).toMatch(/Subscription runs/);
    expect(container.querySelector('[data-testid="costs-monthly-budget"]')!.textContent).toMatch(/\$12\.50 of \$20\.00 · 63%/);
    expect(container.querySelector('[data-computer="nina"]')!.textContent).toMatch(/63.*≈ \$4\.20/);
    expect(container.querySelector('[data-cost="cost_abcdef123456"]')!.textContent).toMatch(/google-places.*estimate.*30 call.*\$0\.50/);
  });

  test("the period comes from the URL; breakdown by group shows the missions and the cost per mission", async () => {
    await render("/costs?range=7d");
    expect(state.calls.find((c) => c.fn === "summary")!.args[0]).toEqual({ range: "7d" });
    await click(container.querySelector('[data-testid="costs-by-group"]'));
    const table = container.querySelector('[data-testid="costs-breakdown-table"]')!;
    expect(table.querySelector('[data-row="RM-014"]')!.textContent).toMatch(/RM-014\$9\.00.*3\$3\.00/);
    expect(table.textContent).toContain("(no group)");
  });

  test("breakdown by profile and by gateway, the rows without one labelled by the server", async () => {
    await render();
    await click(container.querySelector('[data-testid="costs-by-profile"]'));
    let table = container.querySelector('[data-testid="costs-breakdown-table"]')!;
    expect(table.querySelector('[data-row="nina-sol"]')!.textContent).toContain("$4.00");
    expect(table.textContent).toContain("(no profile)");
    await click(container.querySelector('[data-testid="costs-by-gateway"]'));
    table = container.querySelector('[data-testid="costs-breakdown-table"]')!;
    expect(table.querySelector('[data-row="anthropic-api"]')!.textContent).toContain("Anthropic API");
    expect(table.textContent).toContain("(no gateway)");
  });

  test("the page scrolls itself (its outlet is a fixed, overflow-hidden box)", async () => {
    await render();
    const page = container.querySelector('[data-testid="costs-page"]')!;
    expect(page.className).toMatch(/\bh-full\b/);
    expect(page.className).toMatch(/\bmin-h-0\b/);
    expect(page.className).toMatch(/\boverflow-y-auto\b/);
  });

  test("engines, providers and models: totals, subscriptions as tokens on a plan, unpriced tokens — never $0", async () => {
    await render("/costs?range=7d");
    expect(state.calls.find((c) => c.fn === "byProvider")!.args[0]).toEqual({ range: "7d" });
    const split = container.querySelector('[data-testid="costs-split"]')!;
    expect(split.querySelector('[data-testid="costs-split-totals"]')!.textContent).toMatch(/Metered \$12\.50 · 12\.0k tok.*Subscription 50\.0k tok ≈ \$3\.25 list price · not billed.*Unpriced 7,000 tok · cost unknown/);
    const engines = split.querySelector('[data-testid="costs-split-table"]')!;
    expect(engines.querySelector('[data-row="claude-code"]')!.textContent).toMatch(/Claude Code Harness.*Amazon Bedrock · Anthropic API\$10\.00/);
    const codex = engines.querySelector('[data-row="codex"]')!;
    expect(codex.querySelector('[data-billing="subscription"]')).not.toBeNull();
    expect(codex.textContent).toMatch(/subscription.*50\.0k tok ≈ \$3\.25/);
    expect(codex.textContent).not.toContain("$0");
    await click(split.querySelector('[data-testid="costs-split-providers"]'));
    const providers = split.querySelector('[data-testid="costs-split-table"]')!;
    const gateway = providers.querySelector('[data-row="gateway"]')!;
    expect(gateway.querySelector('[data-billing="unpriced"]')).not.toBeNull();
    expect(gateway.textContent).toMatch(/Custom gateway.*unpriced.*7,000.*7,000 tok/);
    expect(gateway.textContent).not.toContain("$0");
    await click(split.querySelector('[data-testid="costs-split-models"]'));
    expect(split.querySelector('[data-row="claude-sonnet-4-6"]')!.textContent).toMatch(/Claude Code Harness · Anthropic API/);
    expect(container.querySelector('[data-testid="costs-metered"]')!.textContent).toMatch(/7,000 tok unpriced/);
  });

  test("budgets: set the monthly budget with thresholds, clear a mission's", async () => {
    await render();
    const budgets = container.querySelector('[data-testid="costs-budgets"]')!;
    const set = (label: string, v: string) => {
      const input = budgets.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      act(() => { setter.call(input, v); input.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    set("Monthly budget", "500");
    set("Thresholds", "50, 90");
    await click([...budgets.querySelectorAll("button")].find((b) => b.textContent === "Save")!);
    expect(state.calls.find((c) => c.fn === "setMonthlyBudget")!.args[0]).toEqual({ monthlyBudgetUsd: 500, thresholds: [0.5, 0.9] });
    await click(budgets.querySelector('[data-mission="m1"] button'));
    expect(state.calls.find((c) => c.fn === "setMissionBudget")!.args).toEqual(["m1", null]);
  });

  test("budgets: the gateways' budgets with their bar, the levels reached and held runs", async () => {
    await render();
    const gw = container.querySelector('[data-testid="costs-gateway-budgets"] [data-gateway="anthropic-api"]')!;
    expect(gw.textContent).toContain("$210.00 of $200.00 · 105%");
    expect(gw.textContent).toContain("Reached 80% (alert), 100% (hold new runs)");
    expect(gw.textContent).toContain("new runs held, running runs continue");
  });

  test("helpers", () => {
    expect(costUsd(0)).toBe("$0");
    expect(costUsd(0.0042)).toBe("$0.0042");
    expect(costUsd(1234.4)).toBe("$1,234");
    expect(parseUsdInput("$12,50")).toBe(12.5);
    expect(parseUsdInput("0")).toBeUndefined();
    expect(parseUsdInput("0", { allowZero: true })).toBe(0);
    expect(parseUsdInput("abc")).toBeUndefined();
    expect(rowAmount({ billing: "subscription", meteredUsd: 0 })).toBe("subscription");
    expect(rowAmount({ billing: "unpriced", meteredUsd: 0 })).toBe("unpriced");
    expect(rowAmount({ billing: "mixed", meteredUsd: 1.5 })).toBe("$1.50");
    expect(tokensText(950)).toBe("950");
    expect(tokensText(12_345)).toBe("12.3k");
    expect(tokensText(2_500_000)).toBe("2.5M");
  });
});

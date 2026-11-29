/**
 * The MCP costs card (widgets/costs-card/view.ts) rendered in a DOM from the server's card
 * (src/server/mcp-costs-card.ts): metered spend with subscriptions and compute apart, the budget,
 * the trend, the top rows, period chips; Italian strings.
 */
import { describe, expect, it, vi } from "vitest";
import { renderView } from "../../widgets/costs-card/view";
import { buildCostsCard, costsCardText, costsPeriodLabel } from "../../src/server/mcp-costs-card";
import type { CostSummary } from "@polpo-ai/core/costs";

const row = (label: string, usd: number, share: number, o: Record<string, unknown> = {}) => ({
  key: label, label, meteredUsd: usd, runsUsd: usd, chatUsd: 0, mediaUsd: 0, externalUsd: 0, tokens: 0, subscriptionTokens: 0, subscriptionListUsd: 0, subscriptionEntries: 0,
  unpricedTokens: 0, unpricedEntries: 0, entries: 1, billing: "metered" as const, share, ...o,
});
const summary: CostSummary = {
  currency: "USD", range: "7d", from: "2026-11-23T00:00:00.000Z", to: "2026-11-30T00:00:00.000Z",
  totals: { meteredUsd: 12.5, runsUsd: 10, chatUsd: 1.5, mediaUsd: 0.5, externalUsd: 0.5, estimatedUsd: 0, tokens: 12000, subscription: { tokens: 50000, listUsd: 3.25, entries: 2 }, unpriced: { tokens: 7000, entries: 1 }, computeEstimateUsd: 4.2, entries: 9 },
  daily: [
    { date: "2026-11-28", meteredUsd: 5, runsUsd: 5, chatUsd: 0, mediaUsd: 0, externalUsd: 0, computeUsd: 1, subscriptionListUsd: 0, tokens: 1 },
    { date: "2026-11-29", meteredUsd: 7.5, runsUsd: 5, chatUsd: 1.5, mediaUsd: 0.5, externalUsd: 0.5, computeUsd: 3.2, subscriptionListUsd: 3.25, tokens: 1 },
  ],
  top: {
    agents: [row("dev", 10, 0.8)], missions: [row("RM-014 · Rossi · sito", 9, 0.72)], sources: [row("runs", 10, 0.8)],
    engines: [row("Claude Code Harness", 10, 0.8), row("Codex Harness", 0, 0, { billing: "subscription", subscriptionTokens: 50000, subscriptionEntries: 2 })],
    providers: [row("Anthropic API", 10, 0.8), row("Custom gateway", 0, 0, { billing: "unpriced", unpricedTokens: 7000, unpricedEntries: 1 })],
  },
  computers: [{ id: "nina", name: "Nina", kind: "daytona", hours: 63, ratePerHourUsd: 0.0666, rateSource: "default", usd: 4.2, lifetimeHours: 100, lifetimeUsd: 6.66, partial: false, status: "stopped", byDay: {} }],
  budget: { budgetUsd: 10, spentUsd: 12.5, used: 1.25, remainingUsd: -2.5, thresholds: [0.8, 1], reached: [0.8, 1], over: true, period: "2026-11" },
  notes: ["Compute is an estimate."],
};
const env = (card: unknown, extra: Record<string, unknown> = {}) => ({ card: card as never, locale: "en", full: false, canFullscreen: true, busy: false, superseded: false, ...extra });

describe("the costs card (MCP App)", () => {
  it("metered spend, subscriptions and compute apart, the budget over, the trend and top rows", () => {
    const root = document.createElement("div");
    const card = buildCostsCard(summary, { key: { createdAt: 1, seq: 1 } });
    renderView(root, env(card));
    expect(root.querySelector(".tiles")!.textContent).toMatch(/Metered spend\$12\.50.*Subscriptions \(not billed\)≈ \$3\.25.*Compute \(estimate\)≈ \$4\.20Nina 63 h/);
    expect(root.querySelector('[data-budget="over"]')!.textContent).toMatch(/\$12\.50 of \$10\.00 · 125% · Over budget/);
    expect(root.querySelectorAll(".spark-col")).toHaveLength(2);
    expect(root.querySelector('[data-row="dev"]')!.textContent).toBe("dev$10.00 · 80%");
    expect(root.querySelector(".chip-btn.on")!.getAttribute("data-range")).toBe("7d");
    expect(costsCardText(card)).toMatch(/Costs 7d: \$12\.50 metered.*\n.*50,000 tokens ≈ \$3\.25.*\ncompute \(estimate\): \$4\.20\nmonthly budget: \$12\.50 of \$10\.00 \(125%\) · OVER BUDGET/);
    expect(costsPeriodLabel({ range: "custom", from: "2026-11-01T00:00:00.000Z", to: "2026-11-30T00:00:00.000Z" })).toBe("2026-11-01 → 2026-11-29");
  });

  it("period chips change the range; an empty period says so; Italian strings", () => {
    const root = document.createElement("div");
    const onRange = vi.fn();
    const empty = buildCostsCard({ ...summary, totals: { ...summary.totals, meteredUsd: 0, subscription: { tokens: 0, listUsd: 0, entries: 0 }, computeEstimateUsd: 0 }, computers: [], daily: [], budget: undefined, top: { agents: [], missions: [], sources: [], engines: [], providers: [] } }, { key: { createdAt: 1, seq: 2 } });
    renderView(root, env(empty, { onRange, locale: "it-IT" }));
    expect(root.textContent).toContain("Nessuna spesa nel periodo");
    (root.querySelector('[data-range="month"]') as HTMLButtonElement).click();
    expect(onRange).toHaveBeenCalledWith("month");
    expect(root.querySelector(".chip-btn.on")!.textContent).toBe("7 giorni");
  });

  it("engines and providers: a plan reads subscription, tokens without a price unpriced — never $0", () => {
    const root = document.createElement("div");
    const card = buildCostsCard(summary, { key: { createdAt: 1, seq: 3 } });
    renderView(root, env(card));
    expect(root.querySelector('[data-row="Claude Code Harness"]')!.textContent).toBe("Claude Code Harness$10.00 · 80%");
    expect(root.querySelector('[data-row="Codex Harness"]')!.textContent).toBe("Codex Harnesssubscription · 50,000 tokens");
    expect(root.querySelector('[data-row="Custom gateway"]')!.textContent).toBe("Custom gatewayunpriced · 7,000 tokens");
    expect(root.querySelector(".tiles")!.textContent).toMatch(/Unpriced \(cost unknown\)7,000 tokens/);
    expect(costsCardText(card)).toMatch(/unpriced: 7,000 tokens.*\n[\s\S]*engines: Claude Code Harness \$10\.00, Codex Harness subscription\nproviders: Anthropic API \$10\.00, Custom gateway unpriced/);
    renderView(root, env(card, { locale: "it" }));
    expect(root.querySelector('[data-row="Codex Harness"]')!.textContent).toBe("Codex Harnessabbonamento · 50.000 token");
    expect(root.querySelector('[data-row="Custom gateway"]')!.textContent).toBe("Custom gatewaynon prezzato · 7000 token");
  });
});

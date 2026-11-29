/**
 * The costs card (an MCP App shown by polpo_costs_show): a period's metered spend with its daily
 * trend, subscription runs and compute estimates apart, the monthly budget, the top agents,
 * missions, sources, engines and providers (a plan reads "subscription", unpriced tokens "unpriced",
 * never $0). Built from the REST summary (GET /costs/summary); the widget
 * (widgets/costs-card) draws it, the text is for clients without MCP Apps.
 */
import type { CostSummary } from "@polpo-ai/core/costs";

/** $0, $0.0042, $12.30 (the widget imports this module: no runtime imports). */
const costUsdText = (v: number): string => (v === 0 ? "$0" : Math.abs(v) < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);

export interface CostsCardKey { createdAt: number; seq: number }
type Appearance = { light?: Record<string, string>; dark?: Record<string, string> };

export interface CostsCardRow {
  label: string; usd: number; share: number; subscriptionListUsd?: number;
  /** Engines / providers: "subscription" (a plan: tokens, not billed per call) and "unpriced" (tokens, no price) never read as $0. */
  billing?: "metered" | "subscription" | "unpriced" | "mixed";
  subscriptionTokens?: number;
  unpricedTokens?: number;
}

export interface CostsCard {
  kind: "costs";
  key: CostsCardKey;
  generatedAt: string;
  range: string;
  from: string;
  to: string;
  totals: {
    meteredUsd: number; runsUsd: number; chatUsd: number; mediaUsd: number; externalUsd: number; estimatedUsd: number; tokens: number;
    subscriptionTokens: number; subscriptionListUsd: number; computeEstimateUsd: number;
    /** Metered tokens without a known price: cost unknown. */
    unpricedTokens?: number;
  };
  /** Per day: metered USD, compute estimate, subscription list-price estimate. */
  daily: Array<{ date: string; meteredUsd: number; computeUsd: number; subscriptionListUsd: number }>;
  agents: CostsCardRow[];
  missions: CostsCardRow[];
  sources: CostsCardRow[];
  /** The top engines and providers (who bills), with their billing. */
  engines?: CostsCardRow[];
  providers?: CostsCardRow[];
  computers: Array<{ name: string; hours: number; usd: number; ratePerHourUsd: number; partial: boolean }>;
  budget?: { budgetUsd: number; spentUsd: number; used: number; over: boolean; period?: string; thresholds: number[] };
  notes: string[];
  link?: string;
  appearance?: Appearance;
}

const row = (r: { label: string; meteredUsd: number; share: number; subscriptionListUsd: number }): CostsCardRow => ({
  label: r.label, usd: r.meteredUsd, share: r.share, ...(r.subscriptionListUsd ? { subscriptionListUsd: r.subscriptionListUsd } : {}),
});
const billedRow = (r: CostSummary["top"]["engines"][number]): CostsCardRow => ({
  ...row(r), ...(r.billing && r.billing !== "metered" ? { billing: r.billing } : {}),
  ...(r.subscriptionTokens ? { subscriptionTokens: r.subscriptionTokens } : {}), ...(r.unpricedTokens ? { unpricedTokens: r.unpricedTokens } : {}),
});

export function buildCostsCard(s: CostSummary, o: { key: CostsCardKey; link?: string }): CostsCard {
  const t = s.totals;
  return {
    kind: "costs", key: o.key, generatedAt: new Date().toISOString(), range: s.range, from: s.from, to: s.to,
    totals: {
      meteredUsd: t.meteredUsd, runsUsd: t.runsUsd, chatUsd: t.chatUsd, mediaUsd: t.mediaUsd, externalUsd: t.externalUsd, estimatedUsd: t.estimatedUsd, tokens: t.tokens,
      subscriptionTokens: t.subscription.tokens, subscriptionListUsd: t.subscription.listUsd, computeEstimateUsd: t.computeEstimateUsd,
      ...(t.unpriced?.tokens ? { unpricedTokens: t.unpriced.tokens } : {}),
    },
    daily: s.daily.slice(-62).map((d) => ({ date: d.date, meteredUsd: d.meteredUsd, computeUsd: d.computeUsd, subscriptionListUsd: d.subscriptionListUsd })),
    agents: s.top.agents.map(row), missions: s.top.missions.map(row), sources: s.top.sources.map(row),
    engines: (s.top.engines ?? []).map(billedRow), providers: (s.top.providers ?? []).map(billedRow),
    computers: s.computers.slice(0, 8).map((c) => ({ name: c.name, hours: c.hours, usd: c.usd, ratePerHourUsd: c.ratePerHourUsd, partial: c.partial })),
    ...(s.budget ? { budget: { budgetUsd: s.budget.budgetUsd, spentUsd: s.budget.spentUsd, used: s.budget.used, over: s.budget.over, thresholds: s.budget.thresholds, ...(s.budget.period ? { period: s.budget.period } : {}) } } : {}),
    notes: s.notes,
    ...(o.link ? { link: o.link } : {}),
  };
}

/** The period's name: "30d", or "2026-11-01 → 2026-11-29" for a custom one. */
export function costsPeriodLabel(c: Pick<CostsCard, "range" | "from" | "to">): string {
  if (c.range !== "custom") return c.range;
  const last = new Date(Date.parse(c.to) - 1);
  return `${c.from.slice(0, 10)} → ${last.toISOString().slice(0, 10)}`;
}

/** The card as text (clients without MCP Apps). */
export function costsCardText(c: CostsCard): string {
  const t = c.totals;
  const lines = [
    `Costs ${costsPeriodLabel(c)}: ${costUsdText(t.meteredUsd)} metered (runs ${costUsdText(t.runsUsd)}, chats ${costUsdText(t.chatUsd)}, media ${costUsdText(t.mediaUsd)}, external ${costUsdText(t.externalUsd)})`,
  ];
  if (t.subscriptionTokens) lines.push(`subscriptions (not billed): ${t.subscriptionTokens.toLocaleString("en-US")} tokens ≈ ${costUsdText(t.subscriptionListUsd)} list price (estimate)`);
  if (c.computers.length) lines.push(`compute (estimate): ${costUsdText(t.computeEstimateUsd)}`);
  if (c.budget) lines.push(`monthly budget: ${costUsdText(c.budget.spentUsd)} of ${costUsdText(c.budget.budgetUsd)} (${Math.round(c.budget.used * 100)}%)${c.budget.over ? " · OVER BUDGET" : ""}`);
  if (t.unpricedTokens) lines.push(`unpriced: ${t.unpricedTokens.toLocaleString("en-US")} tokens without a known price (cost unknown)`);
  if (c.agents.length) lines.push(`agents: ${c.agents.map((r) => `${r.label} ${costUsdText(r.usd)}`).join(", ")}`);
  if (c.missions.length) lines.push(`missions: ${c.missions.map((r) => `${r.label} ${costUsdText(r.usd)}`).join(", ")}`);
  const billed = (r: CostsCardRow) => `${r.label} ${r.billing === "subscription" ? "subscription" : r.billing === "unpriced" ? "unpriced" : costUsdText(r.usd)}`;
  if (c.engines?.length) lines.push(`engines: ${c.engines.map(billed).join(", ")}`);
  if (c.providers?.length) lines.push(`providers: ${c.providers.map(billed).join(", ")}`);
  return lines.join("\n");
}

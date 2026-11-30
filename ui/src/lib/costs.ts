/** Helpers of the Costs page (pages/costs.tsx). */
import type { CostBreakdownRow, CostDimension, CostRowBilling } from "@polpo-ai/react";

export type RangeChoice = "today" | "7d" | "30d" | "month" | "custom";

const PERIOD_LABELS: Record<RangeChoice, string> = { today: "Today", "7d": "7 days", "30d": "30 days", month: "This month", custom: "Custom" };
export const periodLabel = (r: RangeChoice): string => PERIOD_LABELS[r];

/** $0, $0.0042, $12.30, $1,234. */
export function costUsd(v: number): string {
  if (!Number.isFinite(v) || v === 0) return "$0";
  if (Math.abs(v) < 0.01) return `$${v.toFixed(4)}`;
  if (Math.abs(v) >= 1000) return `$${Math.round(v).toLocaleString("en-US")}`;
  return `$${v.toFixed(2)}`;
}

/** A row's metered amount: a row billed only by a plan reads "subscription", only tokens without a price "unpriced" — never "$0". */
export function rowAmount(r: Pick<CostBreakdownRow, "billing" | "meteredUsd">): string {
  if (r.billing === "subscription") return "subscription";
  if (r.billing === "unpriced") return "unpriced";
  return costUsd(r.meteredUsd);
}

/** 1,234 · 12.3k · 4.5M (tokens). */
export function tokensText(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return n.toLocaleString("en-US");
}

/** The billing badges of the engine / provider / model split. */
export const BILLING_LABELS: Record<CostRowBilling, { label: string; hint: string }> = {
  metered: { label: "metered", hint: "Billed per call at a known price" },
  subscription: { label: "subscription", hint: "A personal plan (ChatGPT, Claude): tokens, nothing billed per call" },
  unpriced: { label: "unpriced", hint: "Tokens without a known price: the cost is unknown, not $0" },
  mixed: { label: "mixed", hint: "Part metered, part subscription or unpriced" },
};

export type SplitBy = "engines" | "providers" | "models";
export const SPLIT_TABS: Array<{ by: SplitBy; label: string; hint: string }> = [
  { by: "engines", label: "Engine", hint: "Polpo's engine, Claude Code, Codex, OpenCode and the CLI accounts, with the providers that billed them." },
  { by: "providers", label: "Provider", hint: "Who bills: an API key's provider, Amazon Bedrock, Google Vertex, Vercel AI Gateway (also images), Cloudflare Workers AI, a custom gateway, a personal plan, an external service." },
  { by: "models", label: "Model", hint: "Each model, with the engines it ran on and the providers that billed it." },
];

/** A USD amount typed by a person ("12", "12.5", "$12,50"); undefined when invalid (or ≤ 0 unless allowZero). */
export function parseUsdInput(raw: string, opts: { allowZero?: boolean } = {}): number | undefined {
  const s = raw.trim().replace(/^\$/, "").replace(",", ".");
  if (!/^\d+(\.\d+)?$/.test(s)) return undefined;
  const v = Number(s);
  return v > 0 || (opts.allowZero && v === 0) ? v : undefined;
}

export const BREAKDOWN_TABS: Array<{ by: CostDimension; label: string; hint: string }> = [
  { by: "agent", label: "Agent", hint: "The agent that ran each task (Polpo's own chats and reports without an agent have none)." },
  { by: "mission", label: "Mission", hint: "Cost per mission, with its budget." },
  { by: "group", label: "Group", hint: "Missions sharing the name's prefix before \" · \" (a lead, a site): cost per group, how many missions and the cost per mission." },
  { by: "playbook", label: "Playbook", hint: "The playbook each mission was started from, with the cost per mission." },
  { by: "phase", label: "Phase", hint: "The task title's numeric prefix, e.g. \"04 logo\", \"05 sito\"." },
  { by: "computer", label: "Computer", hint: "Where runs ran, with each remote computer's compute estimate." },
  { by: "profile", label: "Profile", hint: "The engine profile each run resolved (Settings → Engines); runs before profiles have none." },
  { by: "gateway", label: "Gateway", hint: "The model gateway each run went through (its credential, pricing and budget: Settings → Engines)." },
  { by: "source", label: "Source", hint: "Task runs, chats by kind, media, each external service." },
];

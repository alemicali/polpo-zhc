/** Helpers of the Costs page (pages/costs.tsx). */
import type { CostDimension } from "@polpo-ai/react";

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
  { by: "engine", label: "Engine", hint: "Polpo's engine, Claude Code, Codex, OpenCode, CLI accounts, chat providers." },
  { by: "model", label: "Model", hint: "The model each run or call used." },
  { by: "computer", label: "Computer", hint: "Where runs ran, with each remote computer's compute estimate." },
  { by: "source", label: "Source", hint: "Task runs, chats by kind, media, each external service." },
];

/**
 * The subscription usage card (MCP App, widgets/usage-card): each plan account (Claude Code CLI
 * accounts, ChatGPT plans used by Codex) with its windows as bars, when each resets, when it was
 * read, its rules and the agents on it — built from GET /api/v1/subscription-usage. The text form is
 * what hosts without apps (and the model) read.
 */
import type { CardAppearance } from "./mcp-server/card-appearance.js";

export interface UsageCardWindow { id: string; label: string; usedPercent: number; resetsAt?: string }
export interface UsageCardRule { threshold: number; window: string; action: string; profileId?: string; autoResume?: boolean }
export interface UsageCardCredit { id: string; status: string; expiresAt?: string; title?: string }
export interface UsageCardCredits {
  available: number; credits: UsageCardCredit[]; expiryNoticeDays: number;
  lastAttempt?: { at: string; outcome: string; by: string; error?: string };
  pending?: { startedAt: string };
}
export interface UsageCardAccount {
  account: string; kind: "cli" | "gateway"; id: string; label: string; cli: string; computer?: string;
  plan?: string; status?: "allowed" | "limited"; windows: UsageCardWindow[]; highest?: number;
  readAt?: string; source?: "read" | "run"; error?: string; resetCredits?: number; loginExpiresAt?: string;
  rules: UsageCardRule[]; defaultRules: boolean; agents: string[]; profiles: string[];
  /** Codex plans: their free reset credits. */
  credits?: UsageCardCredits;
}
export interface UsageCard {
  kind: "usage";
  key: { createdAt: number; seq: number };
  generatedAt: string;
  accounts: UsageCardAccount[];
  link?: string;
  appearance?: CardAppearance;
}

export interface UsageCardInput {
  accounts: Array<{
    account: string; kind: "cli" | "gateway"; id: string; label: string; cli: string; computer?: string;
    usage?: { windows: UsageCardWindow[]; plan?: string; status: "allowed" | "limited"; readAt: string; source: "read" | "run"; error?: string; resetCredits?: number; loginExpiresAt?: string };
    highest?: { usedPercent: number };
    rules: UsageCardRule[]; defaultRules: boolean; agents: string[]; profiles: string[];
    resetCredits?: UsageCardCredits;
  }>;
}

export function buildUsageCard(input: UsageCardInput & { key: UsageCard["key"]; link?: string; only?: string }): UsageCard {
  const accounts = input.accounts
    .filter((a) => !input.only || a.account === input.only || a.id === input.only)
    .map((a): UsageCardAccount => ({
      account: a.account, kind: a.kind, id: a.id, label: a.label, cli: a.cli, ...(a.computer ? { computer: a.computer } : {}),
      ...(a.usage?.plan ? { plan: a.usage.plan } : {}), ...(a.usage ? { status: a.usage.status, readAt: a.usage.readAt, source: a.usage.source } : {}),
      windows: a.usage?.windows ?? [], ...(a.highest ? { highest: a.highest.usedPercent } : {}),
      ...(a.usage?.error ? { error: a.usage.error } : {}), ...(a.usage?.resetCredits !== undefined ? { resetCredits: a.usage.resetCredits } : {}),
      ...(a.usage?.loginExpiresAt ? { loginExpiresAt: a.usage.loginExpiresAt } : {}),
      rules: a.rules, defaultRules: a.defaultRules, agents: a.agents, profiles: a.profiles,
      ...(a.resetCredits ? {
        credits: {
          available: a.resetCredits.available, expiryNoticeDays: a.resetCredits.expiryNoticeDays,
          credits: a.resetCredits.credits.map((c) => ({ id: c.id, status: c.status, ...(c.expiresAt ? { expiresAt: c.expiresAt } : {}), ...(c.title ? { title: c.title } : {}) })),
          ...(a.resetCredits.lastAttempt ? { lastAttempt: { at: a.resetCredits.lastAttempt.at, outcome: a.resetCredits.lastAttempt.outcome, by: a.resetCredits.lastAttempt.by, ...(a.resetCredits.lastAttempt.error ? { error: a.resetCredits.lastAttempt.error } : {}) } } : {}),
          ...(a.resetCredits.pending ? { pending: { startedAt: a.resetCredits.pending.startedAt } } : {}),
        },
      } : {}),
    }));
  return { kind: "usage", key: input.key, generatedAt: new Date().toISOString(), accounts, ...(input.link ? { link: input.link } : {}) };
}

const ACTION: Record<string, string> = { notify: "notify", continue: "continue", "pause-new": "pause new tasks", "switch-profile": "switch profile", "pause-running": "pause running tasks", "use-reset-credit": "use a reset credit" };

/** "2 reset credits (next expires 2026-12-12T22:26:23.000Z)". */
export function usageCreditsText(c: UsageCardCredits | undefined, resetCredits?: number): string {
  if (!c) return resetCredits ? `${resetCredits} free resets` : "";
  const available = c.credits.filter((x) => x.status === "available");
  const next = available.find((x) => x.expiresAt);
  const expiries = available.filter((x) => x.expiresAt).map((x) => `${x.id} expires ${x.expiresAt}`).join(", ");
  return [
    c.available ? `${c.available} reset credit${c.available === 1 ? "" : "s"}${next ? ` (next expires ${next.expiresAt})` : ""}${expiries ? ` [${expiries}]` : ""}` : "no reset credits",
    c.pending ? `an attempt since ${c.pending.startedAt} has no answer yet` : "",
    c.lastAttempt ? `last reset ${c.lastAttempt.outcome} ${c.lastAttempt.at} by ${c.lastAttempt.by}` : "",
  ].filter(Boolean).join(", ");
}

export function usageRuleText(r: UsageCardRule): string {
  return `${r.threshold}% ${r.window === "any" ? "any window" : r.window} → ${ACTION[r.action] ?? r.action}${r.profileId ? ` ${r.profileId}` : ""}${r.autoResume ? " (resume at reset)" : ""}`;
}

export function usageAccountLine(a: UsageCardAccount): string {
  const windows = a.windows.map((w) => `${w.label} ${Math.round(w.usedPercent)}%${w.resetsAt ? ` (resets ${w.resetsAt})` : ""}`).join(", ");
  return [
    `- ${a.label} [${a.account}] ${a.cli === "claude" ? "Claude Code" : "Codex"}${a.plan ? ` ${a.plan}` : ""}${a.status === "limited" ? " LIMITED" : ""}`,
    windows || "no usage read yet",
    a.readAt ? `read ${a.readAt} (${a.source === "run" ? "from a run" : "read"})` : "",
    a.error ? `last read failed: ${a.error}` : "",
    usageCreditsText(a.credits, a.resetCredits),
    `rules: ${a.defaultRules ? "default (notify at 85% and 100%)" : a.rules.map(usageRuleText).join("; ")}`,
    a.agents.length ? `agents ${a.agents.join(", ")}` : "",
  ].filter(Boolean).join(" · ");
}

export function usageCardText(c: UsageCard): string {
  if (!c.accounts.length) return "No subscription accounts (CLI accounts or ChatGPT plans) on this instance.";
  return [`${c.accounts.length} subscription accounts:`, ...c.accounts.map(usageAccountLine), ...(c.link ? [`Dashboard: ${c.link}`] : [])].join("\n");
}

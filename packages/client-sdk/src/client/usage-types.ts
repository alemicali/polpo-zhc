/**
 * Subscription usage (/api/v1/subscription-usage): how much of each plan account (Claude Code CLI
 * accounts "cli:<id>", ChatGPT plans used by Codex "gateway:<id>") is used, and its rules. Plain JSON
 * shapes of @polpo-ai/core's subscription-usage.ts (this SDK has no dependencies).
 */

export interface UsageWindow {
  /** "five_hour", "week", "week:<model>", "window:<minutes>". */
  id: string;
  label: string;
  usedPercent: number;
  resetsAt?: string;
  windowMinutes?: number;
}

export interface SubscriptionUsage {
  account: string;
  cli?: "claude" | "codex";
  windows: UsageWindow[];
  plan?: string;
  status: "allowed" | "limited";
  resetCredits?: number;
  loginExpiresAt?: string;
  readAt: string;
  source: "read" | "run";
  error?: string;
  raw?: string;
}

export type UsageRuleAction = "notify" | "continue" | "pause-new" | "switch-profile" | "pause-running";

export interface UsageRule {
  threshold: number;
  /** "any", "five_hour", "week", "week:<model>". */
  window: string;
  action: UsageRuleAction;
  profileId?: string;
  autoResume?: boolean;
}

export interface UsageAccount {
  account: string;
  kind: "cli" | "gateway";
  id: string;
  label: string;
  cli: "claude" | "codex";
  computer?: string;
  owner?: string;
  usage?: SubscriptionUsage;
  highest?: UsageWindow;
  rules: UsageRule[];
  /** No rules of its own: notify at 85% and 100%. */
  defaultRules: boolean;
  agents: string[];
  profiles: string[];
}

/** usage:updated */
export interface UsageUpdatedEvent {
  account: string;
  label?: string;
  status: "allowed" | "limited";
  usedPercent: number;
  window?: string;
  resetsAt?: string;
  source: "read" | "run";
  error?: string;
}

/** usage:threshold */
export interface UsageThresholdEvent {
  account: string;
  label?: string;
  window: string;
  windowLabel: string;
  usedPercent: number;
  threshold: number;
  action: UsageRuleAction;
  profileId?: string;
  resetsAt?: string;
  defaults: boolean;
}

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

/** A free full reset of a Codex / ChatGPT plan's limits. */
export interface UsageResetCredit {
  id: string;
  /** "available", or what the backend says otherwise. */
  status: string;
  resetType?: string;
  grantedAt?: string;
  /** When it expires unused. */
  expiresAt?: string;
  title?: string;
}

export type ResetCreditOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";

/** A Codex plan's reset credits as known, its last attempt, and an attempt with no answer yet. */
export interface UsageResetCreditsInfo {
  available: number;
  credits: UsageResetCredit[];
  /** Days before an unused one expires that it is announced (0: never). */
  expiryNoticeDays: number;
  lastAttempt?: { at: string; outcome: ResetCreditOutcome | "failed"; creditId?: string; by: string; error?: string };
  pending?: { startedAt: string; creditId?: string; by: string };
}

/** POST /subscription-usage/{account}/reset-credit */
export interface ResetCreditUseResult {
  outcome: ResetCreditOutcome;
  creditId?: string;
  /** A retry of an attempt that got no answer (same idempotency key). */
  retried: boolean;
  account: UsageAccount;
}

export interface SubscriptionUsage {
  account: string;
  cli?: "claude" | "codex";
  windows: UsageWindow[];
  plan?: string;
  status: "allowed" | "limited";
  resetCredits?: number;
  /** Codex: the reset credits one by one (available first, the soonest to expire first). */
  resetCreditList?: UsageResetCredit[];
  loginExpiresAt?: string;
  readAt: string;
  source: "read" | "run";
  error?: string;
  raw?: string;
}

export type UsageRuleAction = "notify" | "continue" | "pause-new" | "switch-profile" | "pause-running" | "use-reset-credit";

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
  /** Codex plans: their free reset credits (absent for Claude Code accounts). */
  resetCredits?: UsageResetCreditsInfo;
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

/** usage:reset-credit */
export interface UsageResetCreditEvent {
  account: string;
  label?: string;
  outcome: ResetCreditOutcome | "failed";
  creditId?: string;
  by: string;
  remaining?: number;
  usedPercent?: number;
  error?: string;
}

/** usage:reset-credit-expiring */
export interface UsageResetCreditExpiringEvent {
  account: string;
  label?: string;
  creditId: string;
  expiresAt: string;
  title?: string;
  days: number;
  available: number;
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

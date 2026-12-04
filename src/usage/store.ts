/**
 * Subscription usage as last known, per account, and which rules already fired in each window
 * cycle: .polpo/subscription-usage.json (no secret: percents, reset times, plan names, the ids of
 * reset credits). Also the reset-credit attempt in progress per account (its idempotency key, so a
 * retry never spends a second credit), the last attempt's outcome, and the credits whose expiry
 * was already announced.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SubscriptionUsage, UsageAccountKey } from "@polpo-ai/core";

/** A reset-credit attempt that has not answered yet: a retry reuses its idempotency key. */
export interface ResetCreditAttempt {
  idempotencyKey: string;
  creditId?: string;
  startedAt: string;
  by: string;
}

/** The last reset-credit attempt of an account, as it ended. */
export interface ResetCreditResult {
  at: string;
  outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed" | "failed";
  creditId?: string;
  by: string;
  error?: string;
}

export interface SubscriptionUsageState {
  version: 1;
  accounts: Record<UsageAccountKey, SubscriptionUsage>;
  /** account → rule key → the window cycle it fired in (the window's reset time, else the day). */
  fired: Record<UsageAccountKey, Record<string, string>>;
  /** account → the reset-credit attempt not answered yet. */
  attempts: Record<UsageAccountKey, ResetCreditAttempt>;
  /** account → its last reset-credit attempt. */
  lastReset: Record<UsageAccountKey, ResetCreditResult>;
  /** account → credit id → its expiry, once announced. */
  expiryNotified: Record<UsageAccountKey, Record<string, string>>;
}

const empty = (): SubscriptionUsageState => ({ version: 1, accounts: {}, fired: {}, attempts: {}, lastReset: {}, expiryNotified: {} });
const obj = <T>(v: unknown): T => (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as T;

export class FileSubscriptionUsageStore {
  private cache: SubscriptionUsageState | undefined;

  constructor(private readonly polpoDir: () => string) {}

  private path(): string { return join(this.polpoDir(), "subscription-usage.json"); }

  read(): SubscriptionUsageState {
    if (this.cache) return this.cache;
    const p = this.path();
    let state = empty();
    if (existsSync(p)) {
      try {
        const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<SubscriptionUsageState>;
        state = { version: 1, accounts: obj(raw.accounts), fired: obj(raw.fired), attempts: obj(raw.attempts), lastReset: obj(raw.lastReset), expiryNotified: obj(raw.expiryNotified) };
      } catch { /* a broken file starts over */ }
    }
    this.cache = state;
    return state;
  }

  get(account: UsageAccountKey): SubscriptionUsage | undefined {
    return this.read().accounts[account];
  }

  update(fn: (s: SubscriptionUsageState) => void): SubscriptionUsageState {
    const s = this.read();
    fn(s);
    const p = this.path();
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2));
    renameSync(tmp, p);
    return s;
  }
}

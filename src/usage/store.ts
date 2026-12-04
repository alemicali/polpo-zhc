/**
 * Subscription usage as last known, per account, and which rules already fired in each window
 * cycle: .polpo/subscription-usage.json (no secret: percents, reset times, plan names).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SubscriptionUsage, UsageAccountKey } from "@polpo-ai/core";

export interface SubscriptionUsageState {
  version: 1;
  accounts: Record<UsageAccountKey, SubscriptionUsage>;
  /** account → rule key → the window cycle it fired in (the window's reset time, else the day). */
  fired: Record<UsageAccountKey, Record<string, string>>;
}

const empty = (): SubscriptionUsageState => ({ version: 1, accounts: {}, fired: {} });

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
        state = { version: 1, accounts: raw.accounts && typeof raw.accounts === "object" ? raw.accounts : {}, fired: raw.fired && typeof raw.fired === "object" ? raw.fired : {} };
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

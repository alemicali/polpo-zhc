/**
 * Where runs report an account's usage for free (Claude Code's stream-json rate_limit_event, Codex's
 * account/rateLimits/updated): the server's usage service registers itself; without it the reports
 * are dropped.
 */
import type { SubscriptionUsage, UsageAccountKey } from "@polpo-ai/core";

type Reporter = (key: UsageAccountKey, usage: SubscriptionUsage) => void;
let reporter: Reporter | undefined;

export function setRunUsageReporter(fn: Reporter | undefined): void {
  reporter = fn;
}

export function reportRunUsage(key: UsageAccountKey, usage: SubscriptionUsage | undefined): void {
  if (!usage || !reporter) return;
  try { reporter(key, usage); } catch { /* reporting never changes the run */ }
}

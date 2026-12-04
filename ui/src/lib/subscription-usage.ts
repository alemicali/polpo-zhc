/**
 * Words and tones of the subscription usage views (components/config/subscription-usage.tsx): kept
 * apart from the components so that file only exports components (fast refresh).
 */
import type { UsageRuleAction } from "@polpo-ai/react";

export const USAGE_ACTION_LABELS: Record<UsageRuleAction, string> = {
  notify: "Notify",
  continue: "Continue (nothing)",
  "pause-new": "Pause new tasks",
  "switch-profile": "Switch profile",
  "pause-running": "Pause running tasks too",
  "use-reset-credit": "Use a reset credit",
};

/** What spending a reset credit did, in words. */
export const RESET_OUTCOME_TEXT: Record<string, string> = {
  reset: "Reset credit used: the limits are reset",
  nothingToReset: "Nothing to reset: no credit was spent",
  noCredit: "No reset credit left",
  alreadyRedeemed: "This reset was already done",
  failed: "Codex gave no answer: nothing known to be spent",
};

/** The tone of a used percent: only near the limit is it coloured. */
export function usageTone(p: number | undefined): "danger" | "warning" | undefined {
  if (p === undefined) return undefined;
  return p >= 100 ? "danger" : p >= 85 ? "warning" : undefined;
}

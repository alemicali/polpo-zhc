/**
 * A subscription usage rule reaches a person: usage:threshold becomes a notification on the
 * instance's channels, unless the instance has its own rules on usage:* (they dispatch the event
 * themselves). The service already fires each rule once per window cycle. The same for a reset
 * credit spent (usage:reset-credit) and an unused one about to expire (usage:reset-credit-expiring).
 */
import type { PolpoEventMap } from "@polpo-ai/core";
import type { BrokenNotifyRouter } from "./computer-broken-notify.js";

const FALLBACK_CHANNELS = 3;

const matches = (pattern: string, event: string) =>
  pattern === "*" || pattern === event || (pattern.endsWith("*") && event.startsWith(pattern.slice(0, -1)));

const ACTION_TEXT: Record<PolpoEventMap["usage:threshold"]["action"], string> = {
  notify: "Alert only: tasks go on.",
  continue: "Tasks go on (a rule says so).",
  "pause-new": "New tasks on this account are paused; running ones finish.",
  "switch-profile": "New tasks run on another engine profile.",
  "pause-running": "Its tasks are paused, the running ones too.",
  "use-reset-credit": "A free reset credit is spent (if one is left); otherwise the other rules decide.",
};

const OUTCOME_TEXT: Record<PolpoEventMap["usage:reset-credit"]["outcome"], string> = {
  reset: "Reset credit used: the limits are reset.",
  nothingToReset: "No reset credit spent: no limit window needed a reset.",
  noCredit: "No reset credit left: nothing was reset.",
  alreadyRedeemed: "This reset was already done (the same attempt answered before).",
  failed: "Codex could not be reached: no answer, nothing known to be spent (a retry reuses the same attempt).",
};

export class UsageThresholdNotifier {
  constructor(private readonly deps: {
    router: () => BrokenNotifyRouter | undefined;
    pageUrl?: () => string | undefined;
    log?: (level: "info" | "warn", message: string) => void;
  }) {}

  /** Whether the instance has its own notification rules on this event (then they dispatch it). */
  private ruled(router: BrokenNotifyRouter, event: string): boolean {
    return (router.getRules?.() ?? []).some((rule) => rule.enabled !== false && rule.events.some((p) => matches(p, event)));
  }

  private async send(router: BrokenNotifyRouter, account: string, title: string, body: string, severity: "info" | "warning"): Promise<boolean> {
    let sent = 0;
    for (const channel of router.getChannelIds().slice(0, FALLBACK_CHANNELS)) {
      try {
        await router.sendDirect({ channel, title, body, severity, ruleName: "subscription-usage" });
        sent++;
      } catch (err) {
        this.deps.log?.("warn", `Usage of ${account}: notifying on "${channel}" failed: ${(err as Error).message}`);
      }
    }
    return sent > 0;
  }

  /** A reset credit was spent (or the attempt ended without one). */
  async handleResetCredit(e: PolpoEventMap["usage:reset-credit"]): Promise<boolean> {
    const router = this.deps.router();
    if (!router || this.ruled(router, "usage:reset-credit")) return false;
    const name = e.label ? `${e.label} (${e.account})` : e.account;
    const where = this.deps.pageUrl?.() ?? "Settings → Engines → Usage";
    const body = [
      OUTCOME_TEXT[e.outcome],
      `Asked by ${e.by === "rule" ? "a use-reset-credit rule" : e.by}.`,
      e.usedPercent !== undefined ? `Highest window now: ${Math.round(e.usedPercent)}%.` : "",
      e.remaining !== undefined ? `Reset credits left: ${e.remaining}.` : "",
      e.error ? `Error: ${e.error}` : "",
      `Usage: ${where}.`,
    ].filter(Boolean).join("\n");
    return this.send(router, e.account, `${name}: reset credit ${e.outcome === "reset" ? "used" : e.outcome}`, body, e.outcome === "reset" || e.outcome === "nothingToReset" ? "info" : "warning");
  }

  /** An unused reset credit expires soon. */
  async handleExpiring(e: PolpoEventMap["usage:reset-credit-expiring"]): Promise<boolean> {
    const router = this.deps.router();
    if (!router || this.ruled(router, "usage:reset-credit-expiring")) return false;
    const name = e.label ? `${e.label} (${e.account})` : e.account;
    const where = this.deps.pageUrl?.() ?? "Settings → Engines → Usage";
    const when = e.days <= 0 ? "today" : e.days === 1 ? "in 1 day" : `in ${e.days} days`;
    const body = [
      `A free reset credit${e.title ? ` ("${e.title}")` : ""} of ${name} expires ${when} (${e.expiresAt}) unused.`,
      `Reset credits available: ${e.available}. Spend one from ${where} (Use a reset credit) when a limit is close, or let it expire.`,
    ].join("\n");
    return this.send(router, e.account, `${name}: a reset credit expires ${when}`, body, "info");
  }

  async handle(e: PolpoEventMap["usage:threshold"]): Promise<boolean> {
    if (e.action === "continue") return false;
    const router = this.deps.router();
    if (!router) return false;
    if (this.ruled(router, "usage:threshold")) return false;
    const name = e.label ? `${e.label} (${e.account})` : e.account;
    const title = `${name}: ${e.windowLabel} at ${Math.round(e.usedPercent)}%`;
    const where = this.deps.pageUrl?.() ?? "Settings → Engines";
    const body = [
      `The subscription account ${name} used ${Math.round(e.usedPercent)}% of its ${e.windowLabel.toLowerCase()} window (rule: ${e.threshold}%${e.defaults ? ", default alert" : ""}).`,
      e.resetsAt ? `It resets at ${e.resetsAt}.` : "",
      e.action === "switch-profile" && e.profileId ? `New tasks run on profile ${e.profileId}.` : ACTION_TEXT[e.action],
      `Usage and rules: ${where}.`,
    ].filter(Boolean).join("\n");
    return this.send(router, e.account, title, body, e.usedPercent >= 100 || e.action !== "notify" ? "warning" : "info");
  }
}

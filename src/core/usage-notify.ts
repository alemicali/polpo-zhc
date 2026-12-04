/**
 * A subscription usage rule reaches a person: usage:threshold becomes a notification on the
 * instance's channels, unless the instance has its own rules on usage:* (they dispatch the event
 * themselves). The service already fires each rule once per window cycle.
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
};

export class UsageThresholdNotifier {
  constructor(private readonly deps: {
    router: () => BrokenNotifyRouter | undefined;
    pageUrl?: () => string | undefined;
    log?: (level: "info" | "warn", message: string) => void;
  }) {}

  async handle(e: PolpoEventMap["usage:threshold"]): Promise<boolean> {
    if (e.action === "continue") return false;
    const router = this.deps.router();
    if (!router) return false;
    const ruled = (router.getRules?.() ?? []).some((rule) => rule.enabled !== false && rule.events.some((p) => matches(p, "usage:threshold")));
    if (ruled) return false;
    const name = e.label ? `${e.label} (${e.account})` : e.account;
    const title = `${name}: ${e.windowLabel} at ${Math.round(e.usedPercent)}%`;
    const where = this.deps.pageUrl?.() ?? "Settings → Engines";
    const body = [
      `The subscription account ${name} used ${Math.round(e.usedPercent)}% of its ${e.windowLabel.toLowerCase()} window (rule: ${e.threshold}%${e.defaults ? ", default alert" : ""}).`,
      e.resetsAt ? `It resets at ${e.resetsAt}.` : "",
      e.action === "switch-profile" && e.profileId ? `New tasks run on profile ${e.profileId}.` : ACTION_TEXT[e.action],
      `Usage and rules: ${where}.`,
    ].filter(Boolean).join("\n");
    let sent = 0;
    for (const channel of router.getChannelIds().slice(0, FALLBACK_CHANNELS)) {
      try {
        await router.sendDirect({ channel, title, body, severity: e.usedPercent >= 100 || e.action !== "notify" ? "warning" : "info", ruleName: "subscription-usage" });
        sent++;
      } catch (err) {
        this.deps.log?.("warn", `Usage of ${e.account}: notifying on "${channel}" failed: ${(err as Error).message}`);
      }
    }
    return sent > 0;
  }
}

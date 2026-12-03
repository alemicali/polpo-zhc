/**
 * An engine profile's safety switch reaches a person: engine:changed with action "disabled" (new runs
 * on it are paused) or "enabled" (its paused tasks resume) becomes a notification on the instance's
 * channels, unless the instance has its own rules on engine:changed (they dispatch the event themselves).
 */
import type { PolpoEventMap } from "@polpo-ai/core";
import type { BrokenNotifyRouter } from "./computer-broken-notify.js";

/** At most this many channels get the fallback notification. */
const FALLBACK_CHANNELS = 3;

const matches = (pattern: string, event: string) =>
  pattern === "*" || pattern === event || (pattern.endsWith("*") && event.startsWith(pattern.slice(0, -1)));

export class EngineProfileSwitchNotifier {
  constructor(private readonly deps: {
    router: () => BrokenNotifyRouter | undefined;
    /** Settings → Engines, for the link. */
    pageUrl?: () => string | undefined;
    log?: (level: "info" | "warn", message: string) => void;
  }) {}

  /** Handle one engine:changed event (only a profile's "disabled" / "enabled"). */
  async handle(e: PolpoEventMap["engine:changed"]): Promise<boolean> {
    if (e.kind !== "profile" || !e.id || (e.action !== "disabled" && e.action !== "enabled")) return false;
    const router = this.deps.router();
    if (!router) return false;
    const ruled = (router.getRules?.() ?? []).some((rule) => rule.enabled !== false && rule.events.some((p) => matches(p, "engine:changed")));
    if (ruled) return false;
    const name = e.label ? `${e.label} (${e.id})` : e.id;
    const by = e.by ? ` by ${e.by}` : "";
    const link = this.deps.pageUrl?.();
    const where = link ?? "Settings → Engines";
    const disabled = e.action === "disabled";
    const title = disabled ? `Engine profile ${name} disabled: new runs on it are paused` : `Engine profile ${name} enabled again`;
    const body = disabled
      ? [
        `It was disabled${by}.`,
        `New runs whose engine names it (as the default, an agent's, a mission's or a task's profile) are paused, not moved to another engine. Runs already going are not stopped.`,
        e.inUse && (e.inUse.agents || e.inUse.tasks) ? `In use by ${e.inUse.agents} agent(s) and ${e.inUse.tasks} open task(s).` : "",
        `Enable it again from ${where}: the paused tasks resume on their own.`,
      ].filter(Boolean).join("\n")
      : [
        `It was enabled${by}.`,
        e.resumed ? `${e.resumed} task(s) paused because it was disabled resumed.` : "No task was waiting on it.",
      ].join("\n");
    let sent = 0;
    for (const channel of router.getChannelIds().slice(0, FALLBACK_CHANNELS)) {
      try {
        await router.sendDirect({ channel, title, body, severity: disabled ? "warning" : "info", ruleName: "engine-profile-switch" });
        sent++;
      } catch (err) {
        this.deps.log?.("warn", `Engine profile "${e.id}": notifying on "${channel}" failed: ${(err as Error).message}`);
      }
    }
    return sent > 0;
  }
}

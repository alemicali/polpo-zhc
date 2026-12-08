/**
 * A backup that needs attention reaches a person: backup:alert (a failed run, or a newest
 * successful backup older than settings.backup.alerts.maxAgeHours) becomes a notification on the
 * instance's channels, unless the instance has its own notification rules on backup:* (they
 * dispatch the event themselves). The backup service already sends each alert once.
 */
import type { PolpoEventMap } from "@polpo-ai/core";
import type { BrokenNotifyRouter } from "./computer-broken-notify.js";

const FALLBACK_CHANNELS = 3;

const matches = (pattern: string, event: string) =>
  pattern === "*" || pattern === event || (pattern.endsWith("*") && event.startsWith(pattern.slice(0, -1)));

export class BackupAlertNotifier {
  constructor(private readonly deps: {
    router: () => BrokenNotifyRouter | undefined;
    pageUrl?: () => string | undefined;
    log?: (level: "info" | "warn", message: string) => void;
  }) {}

  async handle(e: PolpoEventMap["backup:alert"]): Promise<boolean> {
    const router = this.deps.router();
    if (!router) return false;
    if ((router.getRules?.() ?? []).some((rule) => rule.enabled !== false && rule.events.some((p) => matches(p, "backup:alert")))) return false;
    const where = this.deps.pageUrl?.() ?? "Settings → Backup";
    const title = e.reason === "stale" ? `Backup: the ${e.kind} backup is ${e.ageHours !== undefined ? `${Math.round(e.ageHours)} hours old` : "missing"}` : `Backup: the ${e.kind} backup failed`;
    const body = [
      e.message,
      e.lastOkAt ? `Newest successful ${e.kind} backup: ${e.lastOkAt}.` : "",
      `Status, runs and settings: ${where}.`,
    ].filter(Boolean).join("\n");
    let sent = 0;
    for (const channel of router.getChannelIds().slice(0, FALLBACK_CHANNELS)) {
      try {
        await router.sendDirect({ channel, title, body, severity: "warning", ruleName: "backup" });
        sent++;
      } catch (err) {
        this.deps.log?.("warn", `Backup alert: notifying on "${channel}" failed: ${(err as Error).message}`);
      }
    }
    return sent > 0;
  }
}

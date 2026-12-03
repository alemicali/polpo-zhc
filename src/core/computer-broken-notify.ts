/**
 * A broken computer (its machine cannot start any more: e.g. a Daytona v2 snapshot that failed its
 * integrity check) reaches a person: computer:changed with action "broken" is turned into a
 * notification on the instance's channels, unless the instance has its own rules on
 * computer:changed (they dispatch the event themselves). Once per computer until it is recovered.
 */
import type { PolpoEventMap } from "@polpo-ai/core";

/** The parts of the notification router this uses. */
export interface BrokenNotifyRouter {
  getChannelIds(): string[];
  getRules?(): Array<{ enabled?: boolean; events: string[] }>;
  sendDirect(opts: { channel: string; title: string; body: string; severity?: "info" | "warning" | "critical"; ruleName?: string }): Promise<unknown>;
}

/** At most this many channels get the fallback notification. */
const FALLBACK_CHANNELS = 3;

const matches = (pattern: string, event: string) =>
  pattern === "*" || pattern === event || (pattern.endsWith("*") && event.startsWith(pattern.slice(0, -1)));

export class ComputerBrokenNotifier {
  /** Computers already notified as broken (until recovered). */
  private readonly notified = new Set<string>();

  constructor(private readonly deps: {
    router: () => BrokenNotifyRouter | undefined;
    /** The computer's page, for the link. */
    pageUrl?: (id: string) => string | undefined;
    log?: (level: "info" | "warn", message: string) => void;
  }) {}

  /** Handle one computer:changed event (other actions are ignored; "recovered" re-arms it). */
  async handle(e: PolpoEventMap["computer:changed"]): Promise<boolean> {
    if (e.action === "recovered" || e.action === "deleted") { this.notified.delete(e.id); return false; }
    if (e.action !== "broken" || this.notified.has(e.id)) return false;
    this.notified.add(e.id);
    const router = this.deps.router();
    if (!router) return false;
    const ruled = (router.getRules?.() ?? []).some((rule) => rule.enabled !== false && rule.events.some((p) => matches(p, "computer:changed")));
    if (ruled) return false;
    const link = this.deps.pageUrl?.(e.id);
    const title = `Computer ${e.id} is broken: its tasks are paused`;
    const body = [
      `Its machine cannot start any more${e.error ? `: ${e.error}` : ""}.`,
      "Tasks that run on it are paused (no retries are spent) until it is recovered.",
      `Recover it from ${link ?? `Computers → ${e.id}`} → Recreate from image. Its local disk and memory state are lost; its volumes are kept. `
        + "The paused tasks resume on their own afterwards.",
    ].join("\n");
    let sent = 0;
    for (const channel of router.getChannelIds().slice(0, FALLBACK_CHANNELS)) {
      try {
        await router.sendDirect({ channel, title, body, severity: "critical", ruleName: "computer-broken" });
        sent++;
      } catch (err) {
        this.deps.log?.("warn", `Computer "${e.id}": notifying on "${channel}" failed: ${(err as Error).message}`);
      }
    }
    return sent > 0;
  }
}

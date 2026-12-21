/**
 * Browser notifications without any setup: what waits for a person (an approval, a mission's
 * decision, an agent's question, a request to take over a computer, a coding chat waiting for an
 * approval, an escalation to a person) reaches every browser that enabled notifications for this
 * instance (Web Push, the same subscriptions as the Push channel), with no channel or rule to
 * configure. A click opens the page where the action is (`webNotificationLink`).
 *
 * `settings.browserNotifications` (optional): `{ enabled?: false, events?: [...] }`. When a rule
 * already sends the same event to a configured Push channel, the built-in send is skipped (no
 * double notification).
 */
import { nanoid } from "nanoid";
import { normalizeNotificationLanguage } from "@polpo-ai/core";
import type { NotificationChannelConfig, NotificationLanguage, NotificationRule } from "../core/types.js";
import type { NotificationStore } from "../core/notification-store.js";
import { PushChannel } from "./channels/push.js";
import { browserNotificationTag, webNotificationLink } from "./web-link.js";

export { browserNotificationTag, webNotificationLink };
import { pushSubscriptionStoreFor } from "../stores/notification-device-stores.js";
import { defaultBody, defaultTitle, type NotificationNames } from "./templates.js";
import type { Notification } from "./types.js";

/** The events sent to browsers by default: things a person has to answer. */
export const BROWSER_NOTIFICATION_EVENTS = [
  "approval:requested",
  "decision:node",
  "task:question",
  "escalation:human",
  "computer:takeover",
  "coding:chat",
] as const;

export interface BrowserNotificationSettings {
  /** false turns the built-in browser notifications off (default on). */
  enabled?: boolean;
  /** The events to send (default BROWSER_NOTIFICATION_EVENTS). */
  events?: string[];
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : typeof v === "number" ? String(v) : undefined;
}

/** Whether an event of the list is one a person has to act on (not every state change of it). */
export function browserNotificationWanted(event: string, data: unknown): boolean {
  const d = rec(data);
  switch (event) {
    case "decision:node": return d.status === "awaiting";
    case "computer:takeover": return d.action === "requested" || d.action === "parked";
    case "coding:chat": return d.status === "awaiting-approval" && d.action !== "deleted";
    default: return true;
  }
}

/** The text of a browser notification: the default templates, an action approval told by its preview. */
export function browserNotificationText(
  event: string, data: unknown, language: NotificationLanguage, names?: NotificationNames,
  approval?: { gateName?: string; preview?: { title?: string; summary?: string }; origin?: { agent?: string } },
): { title: string; body: string } {
  const it = language === "it";
  const d = rec(data);
  if (event === "approval:requested" && approval?.preview?.title) {
    const agent = names?.agentName ?? str(d.agent) ?? approval.origin?.agent;
    const head = `🔔 ${it ? "Serve il tuo ok" : "Needs your OK"}${agent ? ` · ${agent}` : ""}`;
    const summary = approval.preview.summary ?? (it ? "Toccala per approvare o rifiutare." : "Tap to approve or reject.");
    return { title: head, body: `${approval.preview.title}\n${summary}` };
  }
  if (event === "decision:node") {
    const branches = Array.isArray(d.branches) ? d.branches.filter((b): b is string => typeof b === "string") : [];
    return {
      title: `🔀 ${it ? "Scegli la strada" : "Choose the branch"}: ${str(d.node) ?? ""}`.trim(),
      body: branches.length ? branches.join(" · ") : (it ? "Una missione aspetta la tua scelta." : "A mission waits for your choice."),
    };
  }
  if (event === "computer:takeover") {
    return {
      title: `🖐️ ${str(d.agent) ?? (it ? "Un agente" : "An agent")} ${it ? "chiede di prendere il controllo del computer" : "asks you to take over the computer"}`,
      body: str(d.reason) ?? "",
    };
  }
  if (event === "coding:chat") {
    return { title: `🔔 ${it ? "Chat di codice in attesa di approvazione" : "Coding chat waits for an approval"}`, body: str(d.title) ?? "" };
  }
  const ctx = { event, data, severity: "warning" as const, language, names };
  return { title: defaultTitle(ctx), body: defaultBody(ctx) };
}

type Emitter = { on(event: string, fn: (data: unknown) => void): unknown; off(event: string, fn: (data: unknown) => void): unknown };

export interface BrowserNotifierDeps {
  emitter: Emitter;
  polpoDir: string;
  /** settings.browserNotifications */
  settings: () => BrowserNotificationSettings | undefined;
  /** settings.notifications (language; rules that already send to a Push channel). */
  notifications: () => { language?: unknown; channels?: Record<string, NotificationChannelConfig>; rules?: NotificationRule[] } | undefined;
  names?: (data: unknown) => Promise<NotificationNames | undefined>;
  approval?: (id: string) => Promise<{ gateName?: string; preview?: { title?: string; summary?: string }; origin?: { agent?: string } } | undefined>;
  store?: NotificationStore;
  log?: (message: string) => void;
}

export class BrowserNotifier {
  private listeners: Array<{ event: string; fn: (data: unknown) => void }> = [];
  private channel: PushChannel | undefined;

  constructor(private deps: BrowserNotifierDeps) {}

  start(): void {
    const s = this.deps.settings();
    if (s?.enabled === false) return;
    const events = s?.events?.length ? s.events : [...BROWSER_NOTIFICATION_EVENTS];
    for (const event of events) {
      const fn = (data: unknown) => { void this.handle(event, data).catch((err) => this.deps.log?.(`[browser-notifications] ${event}: ${err instanceof Error ? err.message : String(err)}`)); };
      this.deps.emitter.on(event, fn);
      this.listeners.push({ event, fn });
    }
  }

  dispose(): void {
    for (const { event, fn } of this.listeners) this.deps.emitter.off(event, fn);
    this.listeners = [];
  }

  /** A rule already sends this event to a configured Push channel: no second notification. */
  private coveredByRule(event: string): boolean {
    const n = this.deps.notifications();
    const pushIds = new Set(Object.entries(n?.channels ?? {}).filter(([, c]) => c?.type === "push").map(([id]) => id));
    if (!pushIds.size) return false;
    return (n?.rules ?? []).some((r) => r.channels?.some((c) => pushIds.has(c)) && r.events?.some((p) => p === event || p === "*" || (p.endsWith(":*") && event.startsWith(p.slice(0, -1)))));
  }

  async handle(event: string, data: unknown): Promise<boolean> {
    if (!browserNotificationWanted(event, data) || this.coveredByRule(event)) return false;
    if ((await pushSubscriptionStoreFor(this.deps.polpoDir).count()) === 0) return false;
    const language = normalizeNotificationLanguage(this.deps.notifications()?.language) ?? "en";
    const names = this.deps.names ? await this.deps.names(data).catch(() => undefined) : undefined;
    const requestId = event === "approval:requested" ? str(rec(data).requestId) : undefined;
    const approval = requestId && this.deps.approval ? await this.deps.approval(requestId).catch(() => undefined) : undefined;
    const { title, body } = browserNotificationText(event, data, language, names, approval);
    const notification: Notification = {
      id: nanoid(), channel: "browser", title, body, severity: "warning", sourceEvent: event, sourceData: data,
      ruleId: "builtin:browser", timestamp: new Date().toISOString(),
    };
    this.channel ??= new PushChannel({ type: "push", urgency: "high" } as NotificationChannelConfig, this.deps.polpoDir);
    let status: "sent" | "failed" = "sent";
    let error: string | undefined;
    try {
      await this.channel.send(notification);
    } catch (err) {
      status = "failed";
      error = err instanceof Error ? err.message : String(err);
    }
    try {
      await this.deps.store?.append({
        id: notification.id, timestamp: notification.timestamp, ruleId: "builtin:browser", ruleName: "Browser",
        channel: "browser", channelType: "push", status, ...(error ? { error } : {}), title, body, severity: "warning", sourceEvent: event, attachmentCount: 0,
      });
    } catch { /* best effort */ }
    return status === "sent";
  }
}

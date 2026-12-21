import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sent: Array<{ endpoint: string; payload: any }> = [];
vi.mock("web-push", () => ({
  default: {
    setVapidDetails: () => undefined,
    generateVAPIDKeys: () => ({ publicKey: "BPUB", privateKey: "PRIV" }),
    sendNotification: async (sub: { endpoint: string }, payload: string) => { sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) }); return {}; },
  },
}));

import { BrowserNotifier, browserNotificationWanted, webNotificationLink, browserNotificationTag } from "../notifications/browser.js";
import { pushSubscriptionStoreFor } from "../stores/notification-device-stores.js";

describe("web links: a click opens the page where the person acts", () => {
  it("maps events to dashboard pages", () => {
    expect(webNotificationLink("approval:requested", { requestId: "r1", sessionId: "s 1" })).toBe("/chat?session=s%201");
    expect(webNotificationLink("approval:requested", { requestId: "r1", taskId: "t1" })).toBe("/approvals?request=r1");
    expect(webNotificationLink("decision:node", { status: "awaiting", node: "n", group: "m" })).toBe("/approvals");
    expect(webNotificationLink("task:question", { taskId: "t9", question: "?" })).toBe("/tasks/t9");
    expect(webNotificationLink("computer:takeover", { id: "c1", action: "requested" })).toBe("/computers/c1");
    expect(webNotificationLink("computer:takeover", { id: "c1", action: "requested", sessionId: "s2" })).toBe("/chat?session=s2");
    expect(webNotificationLink("mission:completed", { missionId: "m1" })).toBe("/missions/m1");
    expect(webNotificationLink("coding:chat", { id: "x" })).toBe("/coding");
  });
  it("one notification per thing; only the states a person acts on", () => {
    expect(browserNotificationTag("approval:requested", { requestId: "a" })).not.toBe(browserNotificationTag("approval:requested", { requestId: "b" }));
    expect(browserNotificationWanted("decision:node", { status: "deciding" })).toBe(false);
    expect(browserNotificationWanted("decision:node", { status: "awaiting" })).toBe(true);
    expect(browserNotificationWanted("computer:takeover", { action: "released" })).toBe(false);
    expect(browserNotificationWanted("coding:chat", { status: "awaiting-approval", action: "updated" })).toBe(true);
  });
});

describe("BrowserNotifier", () => {
  let dir: string;
  let emitter: EventEmitter;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "polpo-browser-notif-"));
    emitter = new EventEmitter();
    sent.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const notifier = (over: Partial<ConstructorParameters<typeof BrowserNotifier>[0]> = {}) => new BrowserNotifier({
    emitter, polpoDir: dir, settings: () => undefined, notifications: () => ({ language: "it" }),
    approval: async () => ({ gateName: "send_message", preview: { title: "Mandare l'email a Mario", summary: "Oggetto: offerta" }, origin: { agent: "Atlas" } }),
    ...over,
  });

  it("nothing is sent without a subscribed browser; with one, an approval arrives with its text and the chat link", async () => {
    const n = notifier();
    expect(await n.handle("approval:requested", { requestId: "r1", sessionId: "s1", agent: "Atlas" })).toBe(false);
    await pushSubscriptionStoreFor(dir).upsert({ endpoint: "https://push.test/1", keys: { p256dh: "p", auth: "a" } });
    expect(await n.handle("approval:requested", { requestId: "r1", sessionId: "s1", agent: "Atlas" })).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload).toMatchObject({
      title: "🔔 Serve il tuo ok · Atlas", body: "Mandare l'email a Mario\nOggetto: offerta",
      tag: "approval:requested:r1", data: { url: "/chat?session=s1" },
    });
  });

  it("listens to the events once started; off when disabled; skipped when a rule already sends it to a Push channel", async () => {
    await pushSubscriptionStoreFor(dir).upsert({ endpoint: "https://push.test/1", keys: { p256dh: "p", auth: "a" } });
    const n = notifier();
    n.start();
    emitter.emit("task:question", { taskId: "t1", question: "Quale colore?" });
    emitter.emit("decision:node", { status: "deciding", node: "x", group: "m" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.payload.data.url).toBe("/tasks/t1");
    n.dispose();
    emitter.emit("task:question", { taskId: "t2", question: "?" });
    const off = notifier({ settings: () => ({ enabled: false }) });
    off.start();
    emitter.emit("task:question", { taskId: "t3", question: "?" });
    const covered = notifier({ notifications: () => ({ channels: { web: { type: "push" } as never }, rules: [{ id: "r", name: "r", events: ["task:*"], channels: ["web"] }] as never }) });
    expect(await covered.handle("task:question", { taskId: "t4", question: "?" })).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
  });
});

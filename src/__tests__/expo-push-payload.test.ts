import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expoPushRoutes } from "../server/routes/expo-push.js";
import { Expo } from "expo-server-sdk";
import { notificationLink, pushExtras, PUSH_CHANNELS } from "../notifications/push-payload.js";
import { ExpoPushChannel } from "../notifications/channels/expo-push.js";
import type { ExpoTokenStoreLike } from "../stores/notification-device-stores.js";
import type { Notification } from "../notifications/types.js";

describe("notificationLink", () => {
  it.each([
    ["approval:requested", { requestId: "req-1", gateId: "g" }, "approvals/req-1"],
    ["approval:resolved", { requestId: "req-1", status: "approved" }, "approvals/req-1"],
    ["approval:auto-blocked", { gateId: "g", gateName: "G", hook: "h", taskId: "t1" }, "task/t1"],
    ["task:transition", { taskId: "t1", task: { id: "t1" } }, "task/t1"],
    ["task:created", { task: { id: "t2", missionId: "m1" } }, "task/t2"],
    ["agent:finished", { taskId: "t3", agentName: "dev" }, "task/t3"],
    ["agent:updated", { agentName: "dev" }, "agent/dev"],
    ["mission:completed", { missionId: "m1", group: "g" }, "mission/m1"],
    ["checkpoint:reached", { group: "launch" }, "mission/launch"],
    ["sla:violated", { entityId: "m2", entityType: "mission" }, "mission/m2"],
    ["sla:warning", { entityId: "t9", entityType: "task" }, "task/t9"],
    ["schedule:triggered", { scheduleId: "s1", missionId: "m3" }, "mission/m3"],
    ["schedule:expired", { scheduleId: "s1", missionId: "m3" }, "schedules"],
    ["trigger:delivery", { triggerId: "tr1", deliveryId: "d1" }, "triggers/tr1/delivery/d1"],
    ["trigger:changed", { id: "tr1", action: "updated" }, "triggers/tr1"],
    ["notification:failed", { ruleId: "r", channel: "c", error: "x" }, "notifications"],
    ["benchmark:progress", { benchmarkRunId: "b1" }, "benchmarks"],
    ["connector:changed", { id: "gh" }, "connectors"],
    ["data-source:changed", { sourceId: "pg main", action: "updated" }, "data/pg%20main"],
    ["artifact:changed", { artifactId: "a1" }, "artifacts/a1"],
    ["room:message", { roomId: "r1" }, "rooms/r1"],
    ["decision:made", { id: "d1" }, "decisions"],
    ["decision:node", { group: "g", node: "pick", status: "awaiting" }, "approvals/pick"],
    ["decision:node", { group: "g", missionId: "m4", node: "pick", status: "decided" }, "mission/m4"],
    ["direct:send", { origin: { kind: "agent", agent: "dev", taskId: "t5" } }, "task/t5"],
    ["direct:send", { origin: { kind: "agent", agent: "dev", sessionId: "s" } }, "chat"],
  ])("%s → %s", (event, data, link) => {
    expect(notificationLink(event, data)).toBe(link);
  });

  it("has no link without a target", () => {
    expect(notificationLink("notification:test", { test: true })).toBeUndefined();
    expect(notificationLink("task:created", {})).toBeUndefined();
    expect(notificationLink("direct:send", {})).toBeUndefined();
  });
});

describe("pushExtras", () => {
  it("makes a pending approval actionable, with the badge and the attention channel", () => {
    const x = pushExtras("approval:requested", { requestId: "req-1", gateId: "g", gateName: "G" }, { badge: 4 });
    expect(x.categoryId).toBe("approval");
    expect(x.channelId).toBe(PUSH_CHANNELS.attention);
    expect(x.badge).toBe(4);
    expect(x.data).toMatchObject({ link: "approvals/req-1", kind: "approval", approvalId: "req-1" });
    expect(x.bodySuffix).toBeUndefined();
  });

  it("gives an approval that asks to pick an option one button per option", () => {
    const x = pushExtras("approval:requested", { requestId: "req-2" }, {
      choices: [{ key: "A", label: "EC" }, { key: "B", label: "Monogram", recommended: true }],
    });
    expect(x.categoryId).toBe("approval-choice-2");
    expect(x.data.choices).toEqual([{ key: "A", label: "EC" }, { key: "B", label: "Monogram", recommended: true }]);
    expect(x.bodySuffix).toBe("A · EC\nB · Monogram (recommended)");
  });

  it("falls back to approve / reject past three options", () => {
    const choices = ["1", "2", "3", "4"].map((k) => ({ key: k, label: `opt ${k}` }));
    const x = pushExtras("approval:requested", { requestId: "req-3" }, { choices });
    expect(x.categoryId).toBe("approval");
    expect(x.bodySuffix).toBeUndefined();
  });

  it("turns a waiting decision node's branches into buttons", () => {
    const x = pushExtras("decision:node", { group: "g", node: "tone", status: "awaiting", suggested: "warm", branches: ["warm", "formal", "playful"] });
    expect(x.categoryId).toBe("decision-3");
    expect(x.data).toMatchObject({ kind: "decision", group: "g", node: "tone", suggested: "warm", link: "approvals/tone" });
    expect(x.bodySuffix).toBe("A · warm (suggested)\nB · formal\nC · playful");
  });

  it("offers the suggestion when a node has too many branches, and nothing without one", () => {
    const branches = ["a", "b", "c", "d"];
    expect(pushExtras("decision:node", { group: "g", node: "n", status: "awaiting", suggested: "b", branches }).categoryId).toBe("decision");
    expect(pushExtras("decision:node", { group: "g", node: "n", status: "awaiting", branches }).categoryId).toBeUndefined();
  });

  it("leaves other events without a category, on the default channel", () => {
    const x = pushExtras("task:transition", { taskId: "t1" }, { badge: 0 });
    expect(x.categoryId).toBeUndefined();
    expect(x.channelId).toBe(PUSH_CHANNELS.default);
    expect(x.badge).toBe(0);
    expect(x.data).toEqual({ link: "task/t1" });
    expect(pushExtras("decision:node", { group: "g", node: "n", status: "decided" }).categoryId).toBeUndefined();
  });

  it("ignores a bad badge", () => {
    expect(pushExtras("task:created", {}, { badge: Number.NaN }).badge).toBeUndefined();
    expect(pushExtras("task:created", {}, { badge: -1 }).badge).toBeUndefined();
  });
});

describe("ExpoPushChannel", () => {
  afterEach(() => vi.restoreAllMocks());

  const token = "ExponentPushToken[abcdefghijklmnop]";
  function store(): ExpoTokenStoreLike {
    return {
      saveToken: vi.fn(),
      removeToken: vi.fn(async () => true),
      removeByDevice: vi.fn(async () => 0),
      listAll: vi.fn(async () => []),
      listActive: vi.fn(async () => [{ token, platform: "ios", deviceId: "d1" } as never]),
      count: vi.fn(async () => 1),
      countActive: vi.fn(async () => 1),
      markFailed: vi.fn(async () => {}),
      markSuccess: vi.fn(async () => {}),
    };
  }
  const notification = (over: Partial<Notification> = {}): Notification => ({
    id: "n1",
    channel: "phone",
    title: "**Approval** needed",
    body: "Review the logo",
    severity: "warning",
    sourceEvent: "approval:requested",
    sourceData: { requestId: "req-9", gateId: "g", gateName: "Logo" },
    ruleId: "r1",
    timestamp: "2026-11-29T10:00:00.000Z",
    ...over,
  });

  it("sends category, badge, channel, link and the choices", async () => {
    const send = vi.spyOn(Expo.prototype, "sendPushNotificationsAsync").mockResolvedValue([{ status: "ok", id: "x" }]);
    const s = store();
    const ch = new ExpoPushChannel(s, {
      hints: async () => ({ badge: 2, choices: [{ key: "A", label: "EC" }, { key: "B", label: "Mono" }] }),
    });
    await ch.send(notification());
    const [messages] = send.mock.calls[0]!;
    const m = messages[0]!;
    expect(m).toMatchObject({
      to: token,
      title: "Approval needed",
      body: "Review the logo\nA · EC\nB · Mono",
      categoryId: "approval-choice-2",
      badge: 2,
      channelId: "attention",
    });
    expect(m.data).toMatchObject({
      event: "approval:requested",
      link: "approvals/req-9",
      kind: "approval",
      approvalId: "req-9",
      choices: [{ key: "A", label: "EC" }, { key: "B", label: "Mono" }],
      sourceData: { requestId: "req-9", gateId: "g", gateName: "Logo" },
    });
    expect(s.markSuccess).toHaveBeenCalledWith(token);
  });

  it("still sends when the hints fail, and drops a large event payload", async () => {
    const send = vi.spyOn(Expo.prototype, "sendPushNotificationsAsync").mockResolvedValue([{ status: "ok", id: "x" }]);
    const ch = new ExpoPushChannel(store(), { hints: async () => { throw new Error("boom"); } });
    await ch.send(notification({ sourceEvent: "task:transition", sourceData: { taskId: "t1", task: { id: "t1", description: "x".repeat(5000) } } }));
    const m = send.mock.calls[0]![0][0]!;
    expect(m.categoryId).toBeUndefined();
    expect(m.badge).toBeUndefined();
    expect(m.channelId).toBe("default");
    expect(m.data).toMatchObject({ link: "task/t1", sourceData: null });
  });
});

describe("POST /expo-push/test as an event", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends the test as the given event, with the instance's hints", async () => {
    const dir = mkdtempSync(join(tmpdir(), "polpo-expo-push-"));
    try {
      const send = vi.spyOn(Expo.prototype, "sendPushNotificationsAsync").mockResolvedValue([{ status: "ok", id: "x" }]);
      const app = expoPushRoutes(() => ({ polpoDir: dir, pushHints: async () => ({ badge: 3 }) }));
      const token = "ExponentPushToken[testtesttesttest]";
      const reg = await app.request("/register-token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, platform: "ios", deviceId: "dev-1" }) });
      expect(reg.status).toBe(200);
      const res = await app.request("/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "approval:requested", data: { requestId: "req-7" } }) });
      expect(res.status).toBe(200);
      const m = send.mock.calls[0]![0][0]!;
      expect(m).toMatchObject({ categoryId: "approval", badge: 3, channelId: "attention" });
      expect(m.data).toMatchObject({ event: "approval:requested", link: "approvals/req-7", approvalId: "req-7" });

      // a malformed event falls back to the plain test
      await app.request("/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "nope; rm" }) });
      expect(send.mock.calls[1]![0][0]!.data).toMatchObject({ event: "notification:test" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

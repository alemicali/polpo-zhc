import { describe, expect, it } from "vitest";
import type { WaBusinessContact } from "@polpo-ai/react";
import { activityAt, contactLabel, inboxFilter, initialsOf, shortTime, waitingForReply } from "../src/lib/whatsapp-inbox";

const base = (o: Partial<WaBusinessContact>): WaBusinessContact => ({
  channel: "shop", waId: "393331112222", optIn: null, optOut: null, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", ...o,
});

describe("the WhatsApp inbox list", () => {
  const anna = base({ waId: "1", name: "Anna Bianchi", window: { open: true }, lastMessage: { id: "a", direction: "in", type: "text", preview: "ciao", status: "received", at: "2026-12-17T09:00:00Z" } });
  const bruno = base({ waId: "2", name: "Bruno", window: { open: false }, lastMessage: { id: "b", direction: "out", type: "text", preview: "ok", status: "read", sentBy: "leo", at: "2026-12-16T09:00:00Z" } });
  const carla = base({ waId: "3", username: "carla.r", optOut: { at: "2026-12-10T00:00:00Z", keyword: "STOP" }, lastInboundAt: "2026-12-10T00:00:00Z" });

  it("orders by the latest activity and spots who waits for a reply", () => {
    expect([bruno, carla, anna].sort((a, b) => activityAt(b).localeCompare(activityAt(a))).map((c) => c.waId)).toEqual(["1", "2", "3"]);
    expect([anna, bruno, carla].filter(waitingForReply).map((c) => c.waId)).toEqual(["1"]);
  });

  it("filters by state and searches name, username and number", () => {
    const all = [anna, bruno, carla];
    expect(inboxFilter(all, "waiting", "").map((c) => c.waId)).toEqual(["1"]);
    expect(inboxFilter(all, "open", "").map((c) => c.waId)).toEqual(["1"]);
    expect(inboxFilter(all, "closed", "").map((c) => c.waId)).toEqual(["2", "3"]);
    expect(inboxFilter(all, "attention", "").map((c) => c.waId)).toEqual(["3"]);
    expect(inboxFilter(all, "all", "carla").map((c) => c.waId)).toEqual(["3"]);
    expect(inboxFilter(all, "all", "bru").map((c) => c.waId)).toEqual(["2"]);
  });

  it("labels and initials", () => {
    expect(contactLabel(anna)).toBe("Anna Bianchi");
    expect(contactLabel(carla)).toBe("@carla.r");
    expect(initialsOf(anna)).toBe("AB");
    expect(initialsOf(base({ waId: "393331112299" }))).toBe("99");
  });

  it("short times: today as a time, then Yesterday, then the date", () => {
    const now = new Date(2026, 11, 17, 15, 0);
    expect(shortTime(new Date(2026, 11, 17, 9, 5).toISOString(), now)).toMatch(/09.05|9.05/);
    expect(shortTime(new Date(2026, 11, 16, 9, 5).toISOString(), now)).toBe("Yesterday");
    expect(shortTime(undefined, now)).toBe("");
  });
});

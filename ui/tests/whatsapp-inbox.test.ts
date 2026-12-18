import { describe, expect, it } from "vitest";
import type { WaBusinessContact } from "@polpo-ai/react";
import { activityAt, contactLabel, findContactByNumber, inboxFilter, initialsOf, isKnownConversation, parseWaNumber, shortTime, waitingForReply } from "../src/lib/whatsapp-inbox";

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

describe("a new conversation's number", () => {
  it("normalises the international formats to Meta's wa_id", () => {
    expect(parseWaNumber("+39 333 123 4567")).toEqual({ ok: true, waId: "393331234567", display: "+393331234567" });
    expect(parseWaNumber("0039 333-123.4567")).toMatchObject({ ok: true, waId: "393331234567" });
    expect(parseWaNumber("393331234567", { bareWaId: true })).toMatchObject({ ok: true, waId: "393331234567" });
    expect(parseWaNumber(" +1 (415) 555-0100 ")).toMatchObject({ ok: true, waId: "14155550100" });
    expect(parseWaNumber("+39 02 1234 5678")).toMatchObject({ ok: true, waId: "390212345678" });
    expect(parseWaNumber("+44 20/7946 0958")).toMatchObject({ ok: true, waId: "442079460958" });
  });

  it("refuses what is not a number in international format", () => {
    expect(parseWaNumber("")).toEqual({ ok: false, error: expect.stringContaining("country code") });
    expect(parseWaNumber("   ")).toMatchObject({ ok: false });
    expect(parseWaNumber("333 123 4567x")).toMatchObject({ ok: false, error: expect.stringContaining("Only digits") });
    expect(parseWaNumber("mario@example.com")).toMatchObject({ ok: false });
    expect(parseWaNumber("39+3331234567")).toMatchObject({ ok: false });
    // without + or 00 the country code is a guess: "333 1234567" would be France (+33)
    expect(parseWaNumber("333 1234567")).toMatchObject({ ok: false, error: expect.stringContaining("Start with + and the country code") });
    expect(parseWaNumber("393331234567")).toMatchObject({ ok: false });
    expect(parseWaNumber("02 1234 5678", { bareWaId: true })).toMatchObject({ ok: false });
    expect(parseWaNumber("+0039 333 1234567")).toMatchObject({ ok: false, error: expect.stringContaining("cannot start with 0") });
    expect(parseWaNumber("+39 12")).toMatchObject({ ok: false, error: expect.stringContaining("Too short") });
    expect(parseWaNumber("+39 333 123 4567 8901 2")).toMatchObject({ ok: false, error: expect.stringContaining("Too long") });
    expect(parseWaNumber("+")).toMatchObject({ ok: false });
  });

  it("finds the contact that already has the number, by wa_id or phone (never a group)", () => {
    const byPhone = base({ waId: "IT.ABC123", username: "anna", phone: "393331112233" });
    const group = base({ waId: "393339990000", group: { subject: "VIP" } });
    const list = [base({ waId: "393331234567" }), byPhone, group];
    expect(findContactByNumber(list, "393331234567")?.waId).toBe("393331234567");
    expect(findContactByNumber(list, "393331112233")?.waId).toBe("IT.ABC123");
    expect(findContactByNumber(list, "393339990000")).toBeUndefined();
    expect(findContactByNumber(list, "390000000000")).toBeUndefined();
  });

  it("a conversation the server knows: messages, a window, an opt-in or opt-out, a block", () => {
    const fresh = base({});
    expect(isKnownConversation(undefined)).toBe(false);
    expect(isKnownConversation({ contact: fresh, messages: [] })).toBe(false);
    expect(isKnownConversation({ contact: fresh, messages: [{}] })).toBe(true);
    expect(isKnownConversation({ contact: base({ lastInboundAt: "2026-12-01T10:00:00Z" }), messages: [] })).toBe(true);
    expect(isKnownConversation({ contact: base({ optOut: { at: "x", keyword: "STOP" } }), messages: [] })).toBe(true);
    expect(isKnownConversation({ contact: base({ optIn: { at: "x", source: "form" } }), messages: [] })).toBe(true);
    expect(isKnownConversation({ contact: base({ blocked: { at: "x", by: "operator" } }), messages: [] })).toBe(true);
  });
});

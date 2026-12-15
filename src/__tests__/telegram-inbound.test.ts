/**
 * Telegram, phase 2: what people send besides text (places, contacts, polls, dice, stickers) and what
 * happens to messages (edits, reactions, votes): a line for the agent, an event, the REST list.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeTelegramRich, reactionEmojis, TelegramEventLog, type TelegramInboundEvent } from "../notifications/telegram-inbound.js";
import { TelegramCallbackPoller, type TelegramGatewayHandler, type TelegramMessage } from "../notifications/channels/telegram.js";
import { telegramRoutes } from "../server/routes/checks.js";

afterEach(() => vi.unstubAllGlobals());

const dm = (extra: Partial<TelegramMessage>): TelegramMessage => ({ message_id: 10, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false, first_name: "Ada" }, ...extra });

function poller() {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const method = String(url).split("/").pop();
    if (method === "sendPoll") return new Response(JSON.stringify({ ok: true, result: { message_id: 5, poll: { id: "P1" } } }));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 3 } }));
  }));
  const p = new TelegramCallbackPoller("token", "7");
  const turns: string[] = [];
  const context: string[] = [];
  const handler: TelegramGatewayHandler = {
    handleInboundMessage: vi.fn(async (_s, _c, text, _n, _id, _a, group) => {
      if (group && !group.addressed) context.push(text);
      else turns.push(text);
      return undefined;
    }),
    handleApprovalCallback: vi.fn(async () => undefined),
  };
  p.setGateway(handler);
  const events: TelegramInboundEvent[] = [];
  p.setEventSink((e) => events.push(e));
  return { p: p as any, turns, context, events };
}

describe("rich inbound content", () => {
  it("describes places, contacts, polls, dice and stickers", () => {
    expect(describeTelegramRich({ location: { latitude: 45.4642, longitude: 9.19 } })).toMatchObject({ kind: "location", text: expect.stringContaining("https://maps.google.com/?q=45.464200,9.190000") });
    expect(describeTelegramRich({ location: { latitude: 1, longitude: 2, live_period: 900 } })?.kind).toBe("live_location");
    expect(describeTelegramRich({ venue: { location: { latitude: 1, longitude: 2 }, title: "Bar", address: "Via Roma 1" }, location: { latitude: 1, longitude: 2 } }))
      .toMatchObject({ kind: "venue", data: { title: "Bar", address: "Via Roma 1" } });
    expect(describeTelegramRich({ contact: { phone_number: "+39333", first_name: "Mario", last_name: "Rossi", user_id: 9 } }))
      .toEqual({ kind: "contact", text: "[contact card: Mario Rossi, +39333]", data: { name: "Mario Rossi", phone: "+39333", telegramId: "9" } });
    expect(describeTelegramRich({ poll: { id: "x", question: "Pizza?", options: [{ text: "Sì" }, { text: "No" }], type: "quiz" } })?.text).toBe("[quiz: Pizza? — Sì / No]");
    expect(describeTelegramRich({ dice: { emoji: "🎲", value: 4 } })?.text).toBe("[threw 🎲: 4]");
    expect(describeTelegramRich({ sticker: { emoji: "😀", set_name: "cats" } })).toEqual({ kind: "sticker", text: "[sticker 😀]", data: { emoji: "😀", set: "cats" } });
    expect(describeTelegramRich({})).toBeUndefined();
    expect(reactionEmojis([{ type: "emoji", emoji: "👍" }, { type: "custom_emoji", custom_emoji_id: "1" }, { type: "paid" }])).toEqual(["👍", "custom emoji", "⭐"]);
  });

  it("a place sent in a private chat is a turn and an event", async () => {
    const { p, turns, events } = poller();
    await p.handleMessage(dm({ location: { latitude: 45.1, longitude: 9.2 } }));
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatch(/^\[location: 45\.10000, 9\.20000 https:\/\/maps/);
    expect(events[0]).toMatchObject({ kind: "location", chatId: "7", messageId: 10, from: { id: "7", name: "Ada" }, data: { latitude: 45.1, longitude: 9.2 } });
  });
});

describe("edits, reactions, votes", () => {
  it("in a private chat they are told with the next message, not answered", async () => {
    const { p, turns, events } = poller();
    await p.handleEdited(dm({ text: "a domani alle 9", edit_date: 1 }));
    await p.handleReaction({ chat: { id: 7, type: "private" }, message_id: 3, user: { id: 7, is_bot: false, first_name: "Ada" }, old_reaction: [], new_reaction: [{ type: "emoji", emoji: "👍" }] });
    expect(turns).toHaveLength(0);
    await p.handleMessage(dm({ text: "ok?" }));
    expect(turns[0]).toBe("[Since the last message: Ada edited a message to: «a domani alle 9»; Ada reacted 👍 to a message]\n\nok?");
    expect(events.map((e) => e.kind)).toEqual(["edited", "reaction"]);
    // told once
    await p.handleMessage(dm({ text: "e allora?" }));
    expect(turns[1]).toBe("e allora?");
  });

  it("a vote in a poll the bot sent finds its poll; a live location moving is only an event", async () => {
    const { p, turns, events } = poller();
    await p.sendRich("7", { type: "poll", question: "Pizza o sushi?", options: ["Pizza", "Sushi"] });
    await p.handlePollAnswer({ poll_id: "P1", user: { id: 7, is_bot: false, first_name: "Ada" }, option_ids: [1] });
    expect(events.at(-1)).toMatchObject({ kind: "poll_answer", chatId: "7", data: { choices: ["Sushi"], question: "Pizza o sushi?" } });
    await p.handleEdited(dm({ location: { latitude: 1, longitude: 2, live_period: 600 }, edit_date: 2 }));
    expect(events.at(-1)).toMatchObject({ kind: "live_location", data: { update: true } });
    await p.handleMessage(dm({ text: "allora?" }));
    expect(turns[0]).toBe("[Since the last message: Ada voted «Sushi» in the poll «Pizza o sushi?»]\n\nallora?");
  });

  it("in a group they are context, not a call", async () => {
    const { p, context, turns } = poller();
    await p.handleReaction({ chat: { id: -100, type: "supergroup", title: "Team" }, message_id: 3, user: { id: 8, is_bot: false, first_name: "Bo" }, old_reaction: [], new_reaction: [{ type: "emoji", emoji: "🔥" }] });
    expect(context).toEqual(["[reacted 🔥 to a message]"]);
    expect(turns).toHaveLength(0);
  });
});

describe("GET /telegram/events", () => {
  it("lists the log newest first, by channel and kind", async () => {
    const log = new TelegramEventLog();
    log.add("tg", { kind: "dice", chatId: "1", text: "[threw 🎲: 2]", data: {}, at: "2026-12-15T10:00:00Z" });
    log.add("tg", { kind: "reaction", chatId: "1", text: "[reacted 👍 to a message]", data: {}, at: "2026-12-15T11:00:00Z" });
    log.add("other", { kind: "dice", chatId: "2", text: "[threw 🎯: 6]", data: {}, at: "2026-12-15T12:00:00Z" });
    const app = telegramRoutes(() => ({ telegramEvents: (o) => log.list(o) }));
    const all = await (await app.request("/events")).json();
    expect(all.data.events.map((e: { kind: string; channel: string }) => `${e.channel}:${e.kind}`)).toEqual(["other:dice", "tg:reaction", "tg:dice"]);
    const dice = await (await app.request("/events?channel=tg&kind=dice")).json();
    expect(dice.data.events).toHaveLength(1);
    expect((await app.request("/events?kind=nope")).status).toBe(400);
  });
});

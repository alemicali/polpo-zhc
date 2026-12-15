/** Telegram phase 5: edit / delete own messages, pin / unpin, forum topics — on every surface. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { telegramManageProblem, telegramManageSummary } from "@polpo-ai/core/telegram-messages";
import { TelegramCallbackPoller } from "../notifications/channels/telegram.js";
import { createTelegramTools } from "../tools/telegram-tools.js";
import { telegramRoutes } from "../server/routes/checks.js";

afterEach(() => { vi.unstubAllGlobals(); });

function recordFetch(result: unknown = true) {
  const calls: Array<{ method: string; body: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ method: String(url).split("/").pop()!, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ ok: true, result }));
  }));
  return calls;
}

describe("manage actions", () => {
  it("are checked and summed up", () => {
    expect(telegramManageProblem({ action: "edit", messageId: 3, text: "Ciao" })).toBeUndefined();
    expect(telegramManageProblem({ action: "edit", messageId: 3, text: " " })).toMatch(/text/);
    expect(telegramManageProblem({ action: "delete", messageId: -1 })).toMatch(/messageId/);
    expect(telegramManageProblem({ action: "unpin" })).toBeUndefined();
    expect(telegramManageProblem({ action: "topic_create", name: "Ordini", iconColor: 0x123456 })).toMatch(/iconColor/);
    expect(telegramManageProblem({ action: "topic_close" })).toMatch(/topic/);
    expect(telegramManageProblem({ action: "ban" })).toMatch(/action/);
    expect(telegramManageSummary({ action: "topic_delete", topic: 5 })).toBe("delete topic 5 and all its messages");
  });

  it("the bot calls the right Bot API methods", async () => {
    const calls = recordFetch();
    const p = new TelegramCallbackPoller("token", "7");
    expect(await p.manage("-100", { action: "edit", messageId: 4, text: "**Nuovo** testo" })).toEqual({ ok: true });
    await p.manage("-100", { action: "delete", messageId: 4 });
    await p.manage("-100", { action: "pin", messageId: 5, silent: true });
    await p.manage("-100", { action: "unpin" });
    await p.manage("-100", { action: "topic_rename", topic: 9, name: "Prenotazioni" });
    await p.manage("-100", { action: "topic_close", topic: 9 });
    expect(calls.map((c) => c.method)).toEqual(["editMessageText", "deleteMessage", "pinChatMessage", "unpinChatMessage", "editForumTopic", "closeForumTopic"]);
    expect(calls[0]!.body).toMatchObject({ chat_id: "-100", message_id: 4, parse_mode: "HTML", text: "<b>Nuovo</b> testo" });
    expect(calls[2]!.body).toMatchObject({ message_id: 5, disable_notification: true });
    expect(calls[3]!.body).toEqual({ chat_id: "-100" });
    expect(calls[4]!.body).toMatchObject({ message_thread_id: 9, name: "Prenotazioni" });
  });

  it("creating a topic gives back its number; a refusal says why", async () => {
    recordFetch({ message_thread_id: 77, name: "Ordini" });
    const p = new TelegramCallbackPoller("token", "7");
    expect(await p.manage("-100", { action: "topic_create", name: "Ordini" })).toEqual({ ok: true, topic: 77 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, description: "Bad Request: not enough rights to manage topics" }))));
    expect(await p.manage("-100", { action: "topic_close", topic: 77 })).toEqual({ ok: false, error: "Bad Request: not enough rights to manage topics" });
  });
});

describe("topic icons", () => {
  it("an emoji becomes Telegram's icon id; another one lists them", async () => {
    expect(telegramManageProblem({ action: "topic_icon", topic: 3, icon: "🔧" })).toBeUndefined();
    expect(telegramManageProblem({ action: "topic_icon", topic: 3, icon: "wrench" })).toMatch(/icon/);
    const calls: Array<{ method: string; body: any }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = String(url).split("/").pop()!;
      calls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
      const result = method === "getForumTopicIconStickers" ? [{ emoji: "🔧", custom_emoji_id: "111" }, { emoji: "⚙️", custom_emoji_id: "222" }] : { message_thread_id: 8 };
      return new Response(JSON.stringify({ ok: true, result }));
    }));
    const p = new TelegramCallbackPoller("token", "7");
    expect(await p.manage("-100", { action: "topic_icon", topic: 4, icon: "⚙" })).toEqual({ ok: true });
    expect(calls.at(-1)).toEqual({ method: "editForumTopic", body: { chat_id: "-100", message_thread_id: 4, icon_custom_emoji_id: "222" } });
    expect(await p.manage("-100", { action: "topic_create", name: "3D", icon: "🔧" })).toEqual({ ok: true, topic: 8 });
    expect(calls.at(-1)!.body).toMatchObject({ name: "3D", icon_custom_emoji_id: "111" });
    expect(calls.filter((c) => c.method === "getForumTopicIconStickers")).toHaveLength(1);
    expect(await p.manage("-100", { action: "topic_icon", topic: 4, icon: "🍕" })).toEqual({ ok: false, error: "🍕 is not one of Telegram's topic icons: 🔧 ⚙" });
  });
});

describe("agent tools", () => {
  const origin = { channel: "tg", chatId: "-100", name: "Pizzeria", conversation: "tg:group:-100" };
  const base = () => ({
    origin, resolveChatTarget: vi.fn(), sendRichToChat: vi.fn(), noteTurnReply: vi.fn(),
    manageChat: vi.fn(async () => ({ bot: "tg", topic: 12 })),
  });

  it("edit, delete and pin a message; delete only own messages", async () => {
    const ctx = base();
    const tool = createTelegramTools(ctx).find((t) => t.name === "telegram_message")!;
    const r = await tool.execute("id", { action: "edit", message_id: 4, text: "Aggiornato" } as never);
    expect(ctx.manageChat).toHaveBeenCalledWith(origin, { action: "edit", messageId: 4, text: "Aggiornato" }, { ownOnly: true });
    expect((r.content[0] as { text: string }).text).toBe("Edited message 4 in this chat.");
    await tool.execute("id", { action: "pin", message_id: 4, silent: true } as never);
    expect(ctx.manageChat.mock.calls[1]![1]).toEqual({ action: "pin", messageId: 4, silent: true });
    expect(((await tool.execute("id", { action: "delete" } as never)).content[0] as { text: string }).text).toMatch(/message_id/);
  });

  it("topics: create gives the number to send to", async () => {
    const ctx = base();
    const tool = createTelegramTools(ctx).find((t) => t.name === "telegram_topic")!;
    const r = await tool.execute("id", { action: "create", name: "Ordini" } as never);
    expect(ctx.manageChat).toHaveBeenCalledWith(origin, { action: "topic_create", name: "Ordini" }, { ownOnly: true });
    expect((r.content[0] as { text: string }).text).toMatch(/topic 12/);
    await tool.execute("id", { action: "close", topic: 12 } as never);
    expect(ctx.manageChat.mock.calls[1]![1]).toEqual({ action: "topic_close", topic: 12 });
  });

  it("in an endpoint's chat: only edit and delete, no topics", async () => {
    const ctx = { ...base(), locked: true };
    const tools = createTelegramTools(ctx);
    expect(tools.some((t) => t.name === "telegram_topic")).toBe(false);
    const r = await tools.find((t) => t.name === "telegram_message")!.execute("id", { action: "pin", message_id: 4 } as never);
    expect((r.content[0] as { text: string }).text).toMatch(/only edit or delete/);
    expect(ctx.manageChat).not.toHaveBeenCalled();
  });

  it("without manageChat there are no manage tools", () => {
    const { manageChat: _m, ...ctx } = base();
    expect(createTelegramTools(ctx).some((t) => t.name === "telegram_message" || t.name === "telegram_topic")).toBe(false);
  });
});

describe("REST /telegram/manage", () => {
  it("resolves the chat, checks the action and returns a new topic", async () => {
    const target = { channel: "tg", chatId: "-100", name: "Pizzeria" };
    const manageChat = vi.fn(async () => ({ bot: "tg", topic: 31 }));
    const app = telegramRoutes(() => ({ chatBots: () => [{ key: "tg" }], resolveChatTarget: vi.fn(async () => target), manageChat }));
    const post = (body: unknown) => app.request("/manage", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const r = await post({ to: "Pizzeria", action: { action: "topic_create", name: "Ordini" } });
    expect(await r.json()).toEqual({ ok: true, data: { done: true, bot: "tg", topic: 31, chatId: "-100" } });
    expect(manageChat).toHaveBeenCalledWith(target, { action: "topic_create", name: "Ordini" }, undefined);
    expect((await post({ to: "Pizzeria", action: { action: "delete" } })).status).toBe(400);
  });
});

describe("errors and migrated groups", () => {
  it("a refusal for rights stops at the first bot; 'chat not found' tries the next", async () => {
    const { Orchestrator } = await import("../core/orchestrator.js");
    const poller = (error?: string) => ({ manage: vi.fn(async () => (error ? { ok: false as const, error } : { ok: true as const })) });
    const fake = (pollers: Record<string, ReturnType<typeof poller>>) => Object.assign(Object.create(Orchestrator.prototype), {
      telegramSent: new Map(), telegramPollersByChannel: new Map(Object.entries(pollers)), emit: vi.fn(),
      chatBots: () => Object.keys(pollers).map((key) => ({ key })),
    });
    const target = { channel: "a", chatId: "-100" };
    const rights = fake({ a: poller("Bad Request: not enough rights to manage pinned messages in the chat"), b: poller("Bad Request: chat not found") });
    await expect(rights.manageTelegram(target, { action: "pin", messageId: 3 })).rejects.toThrow(/^Telegram refused it \(a: Bad Request: not enough rights to manage pinned messages in the chat\)$/);
    const elsewhere = fake({ a: poller("Bad Request: chat not found"), b: poller() });
    expect(await elsewhere.manageTelegram(target, { action: "pin", messageId: 3 })).toEqual({ bot: "b" });
  });

  it("a group that became a supergroup is listed once, with its new id", async () => {
    const { buildChatDirectory } = await import("../core/chat-directory.js");
    const peers = [
      { channel: "telegram", externalId: "group:-5432", displayName: "Delta", linkedTo: "telegram:group:-1005817", lastSeenAt: "2026-12-15T20:15:00Z" },
      { channel: "telegram", externalId: "group:-1005817", displayName: "Delta", lastSeenAt: "2026-12-15T20:16:00Z" },
    ];
    const rooms = [{ id: "telegram:group:-5432", title: "Delta", updatedAt: "2026-12-15T20:15:00Z" }];
    expect(buildChatDirectory(peers as never, rooms as never).map((c) => c.chatId)).toEqual(["-1005817"]);
  });
});

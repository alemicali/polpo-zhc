/**
 * Telegram, phase 1: rich messages (core checks, the Bot API call, the poller), the agent's tools
 * (default chat, locked endpoint turns, image_generate), one answer per turn, the REST route, and
 * the agent's voice (service order, voices list).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { telegramOutboundProblem, telegramOutboundSummary, telegramOutboundFiles, type TelegramOutbound } from "@polpo-ai/core/telegram-messages";
import { telegramCall, sentIds } from "../notifications/telegram-rich.js";
import { TelegramCallbackPoller, type TelegramGatewayHandler, type TelegramMessage } from "../notifications/channels/telegram.js";
import { createTelegramTools, telegramToolsGranted } from "../tools/telegram-tools.js";
import { execSendMessage } from "../tools/conversation-check-tools.js";
import { telegramRoutes } from "../server/routes/checks.js";
import { speechProviderOrder } from "../tools/audio-tools.js";
import { listSpeechVoices } from "../tools/speech-voices.js";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const origin = { channel: "tg", chatId: "42", name: "Ada" };

describe("rich messages: checks and the Bot API call", () => {
  it("refuses what Telegram would refuse", () => {
    expect(telegramOutboundProblem({ type: "media", kind: "photo" })).toMatch(/file .* or a url/);
    expect(telegramOutboundProblem({ type: "media", kind: "photo", url: "http://x" })).toMatch(/https/);
    expect(telegramOutboundProblem({ type: "album", items: [{ kind: "photo", url: "https://a/1.jpg" }] })).toMatch(/2–10/);
    expect(telegramOutboundProblem({ type: "location", latitude: 100, longitude: 0 })).toMatch(/latitude/);
    expect(telegramOutboundProblem({ type: "poll", question: "?", options: ["a", "A"] })).toMatch(/differ/);
    expect(telegramOutboundProblem({ type: "poll", question: "?", options: ["a", "b"], quiz: { correct: 2 } })).toMatch(/quiz.correct/);
    expect(telegramOutboundProblem({ type: "buttons", text: "x", buttons: [[{ text: "go", url: "javascript:alert(1)" }]] })).toMatch(/https/);
    expect(telegramOutboundProblem({ type: "dice", emoji: "🍕" })).toMatch(/emoji/);
    expect(telegramOutboundProblem({ type: "venue", latitude: 45, longitude: 9, title: "Bar", address: "Via Roma 1" })).toBeUndefined();
  });

  it("builds each call: JSON for URLs and data, multipart for workspace files", () => {
    const photo = telegramCall("42", { type: "media", kind: "photo", url: "https://x/a.jpg", caption: "**Ciao**", spoiler: true }, undefined, { threadId: 7 });
    expect(photo).toMatchObject({ method: "sendPhoto", json: { chat_id: "42", photo: "https://x/a.jpg", caption: "<b>Ciao</b>", parse_mode: "HTML", has_spoiler: true, message_thread_id: 7 } });
    const files = new Map([["a.jpg", { data: Buffer.from("x"), filename: "a.jpg" }], ["b.mp4", { data: Buffer.from("y"), filename: "b.mp4" }]]);
    const album = telegramCall("42", { type: "album", items: [{ kind: "photo", file: "a.jpg" }, { kind: "video", file: "b.mp4", caption: "two" }] }, files);
    expect(album.method).toBe("sendMediaGroup");
    expect(JSON.parse(album.form!.get("media") as string)).toEqual([{ type: "photo", media: "attach://f0" }, { type: "video", media: "attach://f1", caption: "two", parse_mode: "HTML" }]);
    expect(album.form!.get("f0")).toBeInstanceOf(Blob);
    expect(telegramCall("42", { type: "poll", question: "Pizza?", options: ["Sì", "No"], quiz: { correct: 0 } }).json)
      .toMatchObject({ type: "quiz", correct_option_id: 0, options: [{ text: "Sì" }, { text: "No" }], is_anonymous: false });
    expect(telegramCall("42", { type: "buttons", text: "Prenota", buttons: [[{ text: "Apri", url: "https://x.it" }]] }).json)
      .toMatchObject({ reply_markup: { inline_keyboard: [[{ text: "Apri", url: "https://x.it" }]] } });
    expect(telegramCall("42", { type: "venue", latitude: 1, longitude: 2, title: "Bar", address: "Via" })).toMatchObject({ method: "sendVenue" });
    expect(() => telegramCall("42", { type: "media", kind: "photo", file: "missing.jpg" })).toThrow(/not read/);
    expect(sentIds([{ message_id: 1 }, { message_id: 2 }])).toEqual([1, 2]);
    expect(telegramOutboundFiles({ type: "album", items: [{ kind: "photo", file: "a" }, { kind: "photo", url: "https://b" }] })).toEqual(["a"]);
    expect(telegramOutboundSummary({ type: "poll", question: "Q", options: ["a", "b"] })).toBe("[poll: Q — a / b]");
  });

  it("the poller sends it and returns the ids, or Telegram's reason", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(String(url).split("/").pop()!);
      return String(url).endsWith("sendDice") ? new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }))
        : new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }));
    }));
    const p = new TelegramCallbackPoller("token", "42");
    expect(await p.sendRich("42", { type: "location", latitude: 1, longitude: 2 })).toEqual({ ok: true, ids: [9] });
    expect(await p.sendRich("42", { type: "dice" })).toEqual({ ok: false, error: "Bad Request: chat not found" });
    expect(calls).toEqual(["sendLocation", "sendDice"]);
  });
});

describe("one answer per turn", () => {
  it("the final text is not sent again when the agent answered here with its own message", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      sent.push(String(url).split("/").pop()!);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 3 } }));
    }));
    const p = new TelegramCallbackPoller("token", "7");
    const handler = {
      handleInboundMessage: vi.fn(async () => {
        p.noteTurnReply("7");
        return "Ti ho mandato il link.";
      }),
      handleApprovalCallback: vi.fn(async () => undefined),
    } satisfies TelegramGatewayHandler;
    p.setGateway(handler);
    const dm: TelegramMessage = { message_id: 31, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false, first_name: "Ada" }, text: "link?" };
    await (p as any).handleMessage(dm);
    expect(sent.filter((m) => m === "sendMessage")).toHaveLength(0);
    // the next turn answers normally
    handler.handleInboundMessage.mockResolvedValueOnce("Eccomi");
    await (p as any).handleMessage({ ...dm, message_id: 32 });
    expect(sent.filter((m) => m === "sendMessage")).toHaveLength(1);
  });

  it("send_message to the turn's own chat notes the answer; to another chat it does not", async () => {
    const noteTurnReply = vi.fn();
    const chats = { resolveChatTarget: vi.fn(async () => ({ channel: "tg", chatId: "99", name: "Team" })), sendToChat: vi.fn(async () => "tg"), listChats: vi.fn(), chatBots: vi.fn(() => []) };
    await execSendMessage({ text: "Ecco" }, { origin, chats, noteTurnReply });
    expect(noteTurnReply).toHaveBeenCalledTimes(1);
    await execSendMessage({ text: "Ciao team", to: "Team" }, { origin, chats, noteTurnReply });
    expect(noteTurnReply).toHaveBeenCalledTimes(1);
  });
});

describe("the agent's Telegram tools", () => {
  const ctx = (extra: Record<string, unknown> = {}) => {
    const sendRichToChat = vi.fn(async (_t: unknown, _m: TelegramOutbound) => ({ bot: "tg", ids: [5] }));
    const noteTurnReply = vi.fn();
    return { sendRichToChat, noteTurnReply, ctx: { origin, agent: "leo", resolveChatTarget: vi.fn(async (to: string) => ({ channel: "tg", chatId: "99", name: to })), sendRichToChat, noteTurnReply, ...extra } };
  };
  const run = async (tools: ReturnType<typeof createTelegramTools>, name: string, args: Record<string, unknown>) =>
    ((await tools.find((t) => t.name === name)!.execute("id", args as never)).content[0] as { text: string }).text;

  it("send to this chat by default, or to any chat by name; link buttons here are the answer", async () => {
    const { ctx: c, sendRichToChat, noteTurnReply } = ctx();
    const tools = createTelegramTools(c);
    expect(await run(tools, "telegram_send_poll", { question: "Pizza o sushi?", options: ["Pizza", "Sushi"] })).toMatch(/^Sent to this chat/);
    expect(sendRichToChat.mock.calls[0]![0]).toBe(origin);
    expect(await run(tools, "telegram_send_place", { to: "Team", latitude: 45, longitude: 9, title: "Bar", address: "Via Roma 1" })).toMatch(/^Sent to "Team"/);
    expect(sendRichToChat.mock.calls[1]![1]).toEqual({ type: "venue", latitude: 45, longitude: 9, title: "Bar", address: "Via Roma 1" });
    expect(noteTurnReply).not.toHaveBeenCalled();
    await run(tools, "telegram_send_buttons", { text: "Prenota", buttons: [[{ text: "Apri", url: "https://x.it" }]] });
    expect(noteTurnReply).toHaveBeenCalledWith(origin);
  });

  it("an endpoint's turn: only this chat, only URLs, and image_generate sends the image here", async () => {
    const generateImage = vi.fn(async () => [{ data: Buffer.from("img"), mimeType: "image/png", filename: "a.png" }]);
    const sendPhotos = vi.fn(async () => [11]);
    const { ctx: c } = ctx({ locked: true, generateImage, sendPhotos });
    const tools = createTelegramTools(c);
    expect(await run(tools, "telegram_send_dice", { to: "Team" })).toMatch(/only answer the person/);
    expect(await run(tools, "telegram_send_media", { kind: "photo", file: "secret.png" })).toMatch(/only https URLs/);
    expect(await run(tools, "image_generate", { prompt: "una vetrina", caption: "Eccola" })).toMatch(/^Image sent/);
    expect(sendPhotos).toHaveBeenCalledWith(origin, expect.any(Array), "Eccola");
    expect(createTelegramTools(ctx().ctx).some((t) => t.name === "image_generate")).toBe(false);
  });

  it("an allowedTools list grants only what it names", () => {
    expect(telegramToolsGranted(undefined).size).toBe(11);
    expect([...telegramToolsGranted(["telegram_send_poll"])]).toEqual(["telegram_send_poll"]);
    expect(telegramToolsGranted(["telegram_*"]).size).toBe(11);
    expect(telegramToolsGranted(["read"]).size).toBe(0);
  });
});

describe("POST /telegram/send with a rich message", () => {
  it("checks it, sends it, refuses it mixed with text", async () => {
    const sendRichToChat = vi.fn(async () => ({ bot: "tg", ids: [4] }));
    const app = telegramRoutes(() => ({
      chatBots: () => [{ key: "tg" }], resolveChatTarget: async () => ({ channel: "tg", chatId: "42", name: "Ada" }),
      sendToChat: async () => "tg", sendRichToChat,
    }));
    const post = (body: unknown) => app.request("/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const ok = await post({ to: "Ada", message: { type: "dice", emoji: "🎯" } });
    expect(await ok.json()).toMatchObject({ ok: true, data: { sent: true, ids: [4], to: { chatId: "42" } } });
    expect((await post({ to: "Ada", message: { type: "dice", emoji: "🍕" } })).status).toBe(400);
    expect((await post({ to: "Ada", text: "x", message: { type: "dice" } })).status).toBe(400);
  });
});

describe("the agent's voice", () => {
  it("tries its service first: the chosen one, else the one its voice name belongs to", () => {
    expect(speechProviderOrder()).toEqual(["openai", "elevenlabs", "edge"]);
    expect(speechProviderOrder({ name: "pNInz6obpgDQGcFmaJgB" })[0]).toBe("elevenlabs");
    expect(speechProviderOrder({ name: "it-IT-DiegoNeural" })[0]).toBe("edge");
    expect(speechProviderOrder({ name: "onyx" })[0]).toBe("openai");
    expect(speechProviderOrder({ name: "onyx", provider: "elevenlabs" })[0]).toBe("elevenlabs");
  });

  it("lists the ElevenLabs account's voices with the key, never showing it", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const fetchMock = vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
      expect(init?.headers?.["xi-api-key"]).toBe("el-key");
      return new Response(JSON.stringify({ voices: [
        { voice_id: "pNInz6obpgDQGcFmaJgB", name: "Adam", labels: { gender: "male", accent: "american" }, preview_url: "https://cdn/adam.mp3" },
        { voice_id: "XXXXXXXXXXXXXXXXXXXX", name: "Giulia", labels: { gender: "female", language: "it" } },
      ] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const vault = { getKey: (s: string) => (s === "elevenlabs" ? "el-key" : undefined) };
    const r = await listSpeechVoices(vault, { provider: "elevenlabs" });
    expect(r.providers.elevenlabs).toBe(true);
    expect(r.voices).toEqual([
      { provider: "elevenlabs", id: "pNInz6obpgDQGcFmaJgB", name: "Adam", gender: "male", description: "american", previewUrl: "https://cdn/adam.mp3" },
      { provider: "elevenlabs", id: "XXXXXXXXXXXXXXXXXXXX", name: "Giulia", gender: "female", language: "it" },
    ]);
    expect(JSON.stringify(r)).not.toContain("el-key");
    expect((await listSpeechVoices(vault, { provider: "elevenlabs", language: "it" })).voices.map((v) => v.name)).toEqual(["Adam", "Giulia"]);
  });
});

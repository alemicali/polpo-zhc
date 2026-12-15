/**
 * Telegram, phase 3: live replies (one message updated while the answer is written, then the final
 * formatted text) and reply keyboards (choices, share location / contact).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { telegramOutboundProblem, telegramOutboundSummary } from "@polpo-ai/core/telegram-messages";
import { telegramCall } from "../notifications/telegram-rich.js";
import { TelegramCallbackPoller, type TelegramGatewayHandler, type TelegramMessage } from "../notifications/channels/telegram.js";
import { readCompletionStream } from "../server/completion-stream.js";

afterEach(() => { vi.unstubAllGlobals(); });

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function recordFetch() {
  const calls: Array<{ method: string; body: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = String(url).split("/").pop()!;
    calls.push({ method, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }));
  }));
  return calls;
}

const dm: TelegramMessage = { message_id: 31, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false, first_name: "Ada" }, text: "ciao" };

describe("live replies", () => {
  it("one message grows while the answer is written, then becomes the formatted answer", async () => {
    const calls = recordFetch();
    const p = new TelegramCallbackPoller("token", "7");
    p.setGateway({
      handleInboundMessage: vi.fn(async () => {
        p.liveText("7", "Ciao Ada, sto controllando");
        await tick();
        p.liveText("7", "Ciao Ada, sto controllando gli orari");
        return "Ciao Ada, **apriamo alle 9**.";
      }),
      handleApprovalCallback: vi.fn(async () => undefined),
    } satisfies TelegramGatewayHandler);
    await (p as any).handleMessage(dm);
    const sends = calls.filter((c) => c.method === "sendMessage");
    expect(sends).toHaveLength(1);
    expect(sends[0].body.text).toMatch(/sto controllando ▍$/);
    const edits = calls.filter((c) => c.method === "editMessageText");
    const last = edits.at(-1)!;
    expect(last.body).toMatchObject({ message_id: 900, parse_mode: "HTML" });
    expect(last.body.text).toContain("<b>apriamo alle 9</b>");
    expect(calls.some((c) => c.method === "deleteMessage")).toBe(false);
  });

  it("an answer that is not plain text (buttons) replaces the draft", async () => {
    const calls = recordFetch();
    const p = new TelegramCallbackPoller("token", "7");
    p.setGateway({
      handleInboundMessage: vi.fn(async () => {
        p.liveText("7", "Scegli un orario per domani");
        await tick();
        return { text: "Scegli:", buttons: [[{ text: "9:00", data: "a" }]] };
      }),
      handleApprovalCallback: vi.fn(async () => undefined),
    } satisfies TelegramGatewayHandler);
    await (p as any).handleMessage(dm);
    expect(calls.find((c) => c.method === "deleteMessage")?.body).toMatchObject({ message_id: 900 });
    expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(2);
  });

  it("short text is not shown, and nothing is left behind without an answer", async () => {
    const calls = recordFetch();
    const p = new TelegramCallbackPoller("token", "7");
    p.setGateway({
      handleInboundMessage: vi.fn(async () => { p.liveText("7", "Ok"); await tick(); return undefined; }),
      handleApprovalCallback: vi.fn(async () => undefined),
    } satisfies TelegramGatewayHandler);
    await (p as any).handleMessage(dm);
    expect(calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText")).toHaveLength(0);
  });
});

describe("reading a streamed completion", () => {
  it("gives the text, the finish and the extras of the last choice, calling onText on each delta", async () => {
    const enc = new TextEncoder();
    const chunks = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Cia" } }] })}\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "o" } }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop", open_file: { path: "a.pdf" } }] })}\n`,
      "data: [DONE]\n",
    ];
    const body = new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } });
    const deltas: string[] = [];
    const out = await readCompletionStream(body, (d) => deltas.push(d));
    expect(deltas).toEqual(["Cia", "o"]);
    expect(out.choices[0]).toMatchObject({ message: { content: "Ciao" }, finish_reason: "stop", open_file: { path: "a.pdf" } });
  });
});

describe("reply keyboards", () => {
  it("checks them", () => {
    expect(telegramOutboundProblem({ type: "keyboard", text: "Dove sei?", buttons: [[{ text: "📍 Posizione", request: "location" }]] })).toBeUndefined();
    expect(telegramOutboundProblem({ type: "keyboard", text: "x", buttons: [] })).toMatch(/reply buttons/);
    expect(telegramOutboundProblem({ type: "keyboard", text: "x", buttons: [[{ text: "a", request: "phone" as any }]] })).toMatch(/location or contact/);
    expect(telegramOutboundProblem({ type: "keyboard", text: "Grazie", remove: true })).toBeUndefined();
  });

  it("asks for location and contact, hides once used, and can be removed", () => {
    const c = telegramCall("7", { type: "keyboard", text: "Dove sei?", placeholder: "Tocca un bottone", buttons: [[{ text: "📍 Posizione", request: "location" }, { text: "📇 Contatto", request: "contact" }], [{ text: "Più tardi" }]] });
    expect(c.method).toBe("sendMessage");
    expect((c as any).json.reply_markup).toEqual({
      keyboard: [[{ text: "📍 Posizione", request_location: true }, { text: "📇 Contatto", request_contact: true }], [{ text: "Più tardi" }]],
      resize_keyboard: true, one_time_keyboard: true, input_field_placeholder: "Tocca un bottone",
    });
    expect((telegramCall("7", { type: "keyboard", text: "Ok", remove: true }) as any).json.reply_markup).toEqual({ remove_keyboard: true });
    expect(telegramOutboundSummary({ type: "keyboard", text: "Dove sei?", buttons: [[{ text: "Posizione", request: "location" }]] })).toContain("Posizione (shares location)");
  });
});

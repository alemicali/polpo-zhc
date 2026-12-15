/**
 * Telegram, phase 4: Mini Apps (app buttons, the menu button, data sent back) and payments in Stars
 * (invoices only with starsPayments on, payment checks answered, paid and refunded as events, refunds).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { telegramOutboundProblem, telegramOutboundSummary } from "@polpo-ai/core/telegram-messages";
import { telegramCall } from "../notifications/telegram-rich.js";
import { describeTelegramRich } from "../notifications/telegram-inbound.js";
import { TelegramCallbackPoller } from "../notifications/channels/telegram.js";
import { createTelegramTools } from "../tools/telegram-tools.js";
import { telegramRoutes } from "../server/routes/checks.js";

afterEach(() => { vi.unstubAllGlobals(); });

function recordFetch(result: unknown = { message_id: 1 }) {
  const calls: Array<{ method: string; body: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ method: String(url).split("/").pop()!, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ ok: true, result }));
  }));
  return calls;
}

describe("Mini Apps", () => {
  it("a button opens an https page as a Mini App, in link and reply buttons", () => {
    expect(telegramOutboundProblem({ type: "buttons", text: "x", buttons: [[{ text: "Apri", app: "http://x" }]] })).toMatch(/https/);
    expect(telegramOutboundProblem({ type: "buttons", text: "x", buttons: [[{ text: "Apri", app: "https://x", url: "https://y" }]] })).toMatch(/not both/);
    const links = telegramCall("7", { type: "buttons", text: "Menu", buttons: [[{ text: "Ordina", app: "https://app.example/menu" }, { text: "Sito", url: "https://example.it" }]] }) as any;
    expect(links.json.reply_markup.inline_keyboard[0]).toEqual([{ text: "Ordina", web_app: { url: "https://app.example/menu" } }, { text: "Sito", url: "https://example.it" }]);
    const keys = telegramCall("7", { type: "keyboard", text: "Scegli", buttons: [[{ text: "Apri", app: "https://app.example" }]] }) as any;
    expect(keys.json.reply_markup.keyboard[0][0]).toEqual({ text: "Apri", web_app: { url: "https://app.example" } });
  });

  it("what the app sends back is a line the agent reads", () => {
    expect(describeTelegramRich({ web_app_data: { data: "{\"size\":\"L\"}", button_text: "Apri" } })).toMatchObject({ kind: "app_data", text: "[from the app \"Apri\": {\"size\":\"L\"}]" });
  });

  it("the menu button opens the Mini App, or goes back to the commands", async () => {
    const calls = recordFetch(true);
    const p = new TelegramCallbackPoller("token", "7");
    await p.setMiniApp({ text: "Ordina", url: "https://app.example" });
    await p.setMiniApp(undefined);
    expect(calls.map((c) => c.body.menu_button)).toEqual([{ type: "web_app", text: "Ordina", web_app: { url: "https://app.example" } }, { type: "commands" }]);
  });
});

describe("payments in Stars", () => {
  it("an invoice is checked and asks for stars (XTR)", () => {
    expect(telegramOutboundProblem({ type: "invoice", title: "Torta", description: "Al cioccolato", stars: 0 })).toMatch(/stars/);
    expect(telegramOutboundProblem({ type: "invoice", title: "x".repeat(33), description: "d", stars: 5 })).toMatch(/title/);
    const c = telegramCall("7", { type: "invoice", title: "Torta", description: "Al cioccolato", stars: 50, payload: "order-12" }) as any;
    expect(c.method).toBe("sendInvoice");
    expect(c.json).toMatchObject({ chat_id: "7", currency: "XTR", payload: "order-12", prices: [{ label: "Torta", amount: 50 }] });
    expect(telegramOutboundSummary({ type: "invoice", title: "Torta", description: "d", stars: 50 })).toBe("[asked ⭐ 50 for Torta]");
  });

  it("with payments off an invoice is refused and a payment check is declined; on, both go", async () => {
    const calls = recordFetch();
    const p = new TelegramCallbackPoller("token", "7");
    const invoice = { type: "invoice" as const, title: "Torta", description: "d", stars: 5 };
    expect(await p.sendRich("7", invoice)).toMatchObject({ ok: false, error: expect.stringMatching(/off/) });
    await (p as any).answerPreCheckout({ id: "q1", from: { id: 7, is_bot: false, first_name: "Ada" }, currency: "XTR", total_amount: 5, invoice_payload: "Torta" });
    expect(calls.at(-1)).toMatchObject({ method: "answerPreCheckoutQuery", body: { pre_checkout_query_id: "q1", ok: false } });
    p.setStarsPayments(true);
    expect(await p.sendRich("7", invoice)).toMatchObject({ ok: true });
    await (p as any).answerPreCheckout({ id: "q2", from: { id: 7, is_bot: false, first_name: "Ada" }, currency: "XTR", total_amount: 5, invoice_payload: "Torta" });
    expect(calls.at(-1)).toMatchObject({ method: "answerPreCheckoutQuery", body: { pre_checkout_query_id: "q2", ok: true } });
  });

  it("a paid and a refunded invoice are lines and events", () => {
    const paid = { currency: "XTR", total_amount: 50, invoice_payload: "order-12", telegram_payment_charge_id: "ch_1" };
    expect(describeTelegramRich({ successful_payment: paid })).toMatchObject({ kind: "payment", text: "[paid ⭐ 50 for \"order-12\"]", data: { stars: 50, chargeId: "ch_1", payload: "order-12" } });
    expect(describeTelegramRich({ refunded_payment: paid })).toMatchObject({ kind: "refund", text: "[refunded ⭐ 50 for \"order-12\"]" });
  });

  it("refund: the poller asks Telegram, the route checks what it gets", async () => {
    const calls = recordFetch(true);
    const p = new TelegramCallbackPoller("token", "7");
    expect(await p.refundStars("7", "ch_1")).toEqual({ ok: true });
    expect(calls[0]).toMatchObject({ method: "refundStarPayment", body: { user_id: 7, telegram_payment_charge_id: "ch_1" } });
    const refundStars = vi.fn(async () => undefined);
    const app = telegramRoutes(() => ({ refundStars }));
    const post = (body: unknown) => app.request("/refund", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect(await (await post({ channel: "tg", userId: "7", chargeId: "ch_1" })).json()).toEqual({ ok: true, data: { refunded: true } });
    expect(refundStars).toHaveBeenCalledWith("tg", "7", "ch_1");
    expect((await post({ channel: "tg", userId: "Ada", chargeId: "ch_1" })).status).toBe(400);
  });

  it("agents get the invoice tool only where payments are on", async () => {
    const base = { origin: { channel: "tg", chatId: "42", name: "Ada" }, resolveChatTarget: vi.fn(), sendRichToChat: vi.fn(async () => ({ bot: "tg", ids: [9] })), noteTurnReply: vi.fn() };
    expect(createTelegramTools(base).some((t) => t.name === "telegram_send_invoice")).toBe(false);
    const tools = createTelegramTools({ ...base, starsPayments: true });
    await tools.find((t) => t.name === "telegram_send_invoice")!.execute("id", { title: "Torta", description: "d", stars: 50, payload: "order-12" } as never);
    expect(base.sendRichToChat.mock.calls[0]).toEqual([base.origin, { type: "invoice", title: "Torta", description: "d", stars: 50, payload: "order-12" }, undefined]);
    expect(base.noteTurnReply).toHaveBeenCalled();
  });
});

/**
 * Telegram, what people send besides text and files: a place, a contact card, a poll, a dice, a
 * sticker; and what happens to messages: an edit, a reaction, a vote. Each becomes a line the agent
 * reads ("[location: …]") and a structured event (channel:telegram-event) for rules and hooks.
 */

export type TelegramInboundKind = "location" | "live_location" | "venue" | "contact" | "poll" | "dice" | "sticker" | "edited" | "reaction" | "poll_answer"
  | "payment" | "refund" | "app_data";

export interface TelegramInboundEvent {
  kind: TelegramInboundKind;
  chatId: string;
  threadId?: number;
  messageId?: number;
  /** Who: Telegram user id and name. */
  from?: { id: string; name?: string };
  /** The line the agent reads. */
  text: string;
  data: Record<string, unknown>;
  at: string;
}

export interface TelegramRichFields {
  location?: { latitude: number; longitude: number; live_period?: number; horizontal_accuracy?: number };
  venue?: { location: { latitude: number; longitude: number }; title: string; address: string };
  contact?: { phone_number: string; first_name: string; last_name?: string; user_id?: number };
  poll?: { id: string; question: string; options: Array<{ text: string; voter_count?: number }>; type?: string; allows_multiple_answers?: boolean };
  dice?: { emoji: string; value: number };
  sticker?: { emoji?: string; set_name?: string };
  /** A paid invoice (Stars: currency XTR, total_amount = stars). */
  successful_payment?: { currency: string; total_amount: number; invoice_payload: string; telegram_payment_charge_id: string };
  refunded_payment?: { currency: string; total_amount: number; invoice_payload: string; telegram_payment_charge_id: string };
  /** Data a Mini App opened from a reply button sent back. */
  web_app_data?: { data: string; button_text: string };
}

const maps = (lat: number, lng: number) => `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
const coords = (lat: number, lng: number) => `${lat.toFixed(5)}, ${lng.toFixed(5)}`;

/** The rich content of a message, as a line and data (undefined: plain text or a file). */
export function describeTelegramRich(m: TelegramRichFields): { kind: TelegramInboundKind; text: string; data: Record<string, unknown> } | undefined {
  if (m.successful_payment) {
    const p = m.successful_payment;
    const amount = p.currency === "XTR" ? `⭐ ${p.total_amount}` : `${p.total_amount} ${p.currency}`;
    return { kind: "payment", text: `[paid ${amount} for "${p.invoice_payload}"]`,
      data: { currency: p.currency, amount: p.total_amount, ...(p.currency === "XTR" ? { stars: p.total_amount } : {}), payload: p.invoice_payload, chargeId: p.telegram_payment_charge_id } };
  }
  if (m.refunded_payment) {
    const p = m.refunded_payment;
    return { kind: "refund", text: `[refunded ${p.currency === "XTR" ? `⭐ ${p.total_amount}` : `${p.total_amount} ${p.currency}`} for "${p.invoice_payload}"]`,
      data: { currency: p.currency, amount: p.total_amount, payload: p.invoice_payload, chargeId: p.telegram_payment_charge_id } };
  }
  if (m.web_app_data) {
    const data = m.web_app_data.data.length > 4000 ? m.web_app_data.data.slice(0, 4000) + "…" : m.web_app_data.data;
    return { kind: "app_data", text: `[from the app "${m.web_app_data.button_text}": ${data}]`, data: { button: m.web_app_data.button_text, data: m.web_app_data.data } };
  }
  if (m.venue) {
    const { latitude, longitude } = m.venue.location;
    return { kind: "venue", text: `[place: ${m.venue.title}, ${m.venue.address} (${coords(latitude, longitude)}) ${maps(latitude, longitude)}]`,
      data: { title: m.venue.title, address: m.venue.address, latitude, longitude } };
  }
  if (m.location) {
    const { latitude, longitude, live_period } = m.location;
    const live = !!live_period;
    return { kind: live ? "live_location" : "location",
      text: `[${live ? "live location" : "location"}: ${coords(latitude, longitude)} ${maps(latitude, longitude)}]`,
      data: { latitude, longitude, ...(live ? { livePeriod: live_period } : {}), ...(m.location.horizontal_accuracy ? { accuracy: m.location.horizontal_accuracy } : {}) } };
  }
  if (m.contact) {
    const name = [m.contact.first_name, m.contact.last_name].filter(Boolean).join(" ");
    return { kind: "contact", text: `[contact card: ${name}, ${m.contact.phone_number}]`,
      data: { name, phone: m.contact.phone_number, ...(m.contact.user_id ? { telegramId: String(m.contact.user_id) } : {}) } };
  }
  if (m.poll) {
    const options = m.poll.options.map((o) => o.text);
    return { kind: "poll", text: `[${m.poll.type === "quiz" ? "quiz" : "poll"}: ${m.poll.question} — ${options.join(" / ")}]`,
      data: { pollId: m.poll.id, question: m.poll.question, options, quiz: m.poll.type === "quiz", multiple: !!m.poll.allows_multiple_answers } };
  }
  if (m.dice) return { kind: "dice", text: `[threw ${m.dice.emoji}: ${m.dice.value}]`, data: { emoji: m.dice.emoji, value: m.dice.value } };
  if (m.sticker) return { kind: "sticker", text: `[sticker${m.sticker.emoji ? ` ${m.sticker.emoji}` : ""}]`, data: { ...(m.sticker.emoji ? { emoji: m.sticker.emoji } : {}), ...(m.sticker.set_name ? { set: m.sticker.set_name } : {}) } };
  return undefined;
}

/** A reaction's emoji list (custom emoji and paid reactions by name). */
export function reactionEmojis(list: Array<{ type: string; emoji?: string; custom_emoji_id?: string }> | undefined): string[] {
  return (list ?? []).map((r) => (r.type === "emoji" ? r.emoji ?? "" : r.type === "paid" ? "⭐" : "custom emoji")).filter(Boolean);
}

/** The latest structured events per channel, for the dashboard, REST and MCP. */
export class TelegramEventLog {
  private readonly byChannel = new Map<string, TelegramInboundEvent[]>();
  constructor(private readonly max = 200) {}
  add(channel: string, e: TelegramInboundEvent): void {
    const list = this.byChannel.get(channel) ?? [];
    list.push(e);
    if (list.length > this.max) list.splice(0, list.length - this.max);
    this.byChannel.set(channel, list);
  }
  list(opts: { channel?: string; kind?: string; chatId?: string; limit?: number } = {}): Array<TelegramInboundEvent & { channel: string }> {
    const all = [...this.byChannel.entries()]
      .filter(([c]) => !opts.channel || c === opts.channel)
      .flatMap(([channel, list]) => list.map((e) => ({ ...e, channel })))
      .filter((e) => (!opts.kind || e.kind === opts.kind) && (!opts.chatId || e.chatId === opts.chatId))
      .sort((a, b) => b.at.localeCompare(a.at));
    return all.slice(0, Math.min(opts.limit ?? 50, this.max));
  }
}

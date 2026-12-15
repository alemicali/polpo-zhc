/**
 * The Bot API call for a rich Telegram message (core/telegram-messages.ts): which method, and its
 * JSON body or multipart form when workspace files are uploaded. Pure: the poller sends it.
 */
import { TELEGRAM_LIMITS, type TelegramOutbound, type TelegramMediaKind } from "@polpo-ai/core/telegram-messages";
import { markdownToTelegramHtml } from "./telegram-format.js";

export interface TelegramUpload { data: Buffer; filename: string; mimeType?: string }
export interface TelegramCall { method: string; json?: Record<string, unknown>; form?: FormData }
export interface TelegramWhere { threadId?: number; replyTo?: number }

const METHOD: Record<TelegramMediaKind, string> = {
  photo: "sendPhoto", video: "sendVideo", audio: "sendAudio", document: "sendDocument",
  animation: "sendAnimation", sticker: "sendSticker", voice: "sendVoice",
};

/** A caption in Telegram HTML, cut to the limit. */
function caption(text: string | undefined): Record<string, unknown> {
  if (!text?.trim()) return {};
  const html = markdownToTelegramHtml(text);
  return html.length <= TELEGRAM_LIMITS.caption ? { caption: html, parse_mode: "HTML" } : { caption: text.slice(0, TELEGRAM_LIMITS.caption) };
}

function where(chatId: string, w?: TelegramWhere): Record<string, unknown> {
  return {
    chat_id: chatId,
    ...(w?.threadId !== undefined ? { message_thread_id: w.threadId } : {}),
    ...(w?.replyTo !== undefined ? { reply_parameters: { message_id: w.replyTo, allow_sending_without_reply: true } } : {}),
  };
}

/** JSON fields as a multipart form (objects as JSON strings), plus the uploads under their attach names. */
function toForm(fields: Record<string, unknown>, uploads: Array<{ name: string; file: TelegramUpload }>): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, typeof v === "string" ? v : JSON.stringify(v));
  for (const u of uploads) form.append(u.name, new Blob([new Uint8Array(u.file.data)], u.file.mimeType ? { type: u.file.mimeType } : {}), u.file.filename);
  return form;
}

/**
 * The call for `m` to `chatId`. `files` holds the workspace files the message names (read by the
 * caller, only from the agents' workspace).
 */
export function telegramCall(chatId: string, m: TelegramOutbound, files: Map<string, TelegramUpload> = new Map(), w?: TelegramWhere): TelegramCall {
  const base = where(chatId, w);
  const need = (path: string) => {
    const f = files.get(path);
    if (!f) throw new Error(`${path} was not read`);
    return f;
  };
  switch (m.type) {
    case "media": {
      const fields = { ...base, ...caption(m.caption), ...(m.spoiler && (m.kind === "photo" || m.kind === "video" || m.kind === "animation") ? { has_spoiler: true } : {}) };
      if (m.url) return { method: METHOD[m.kind], json: { ...fields, [m.kind]: m.url } };
      return { method: METHOD[m.kind], form: toForm(fields, [{ name: m.kind, file: need(m.file!) }]) };
    }
    case "album": {
      const uploads: Array<{ name: string; file: TelegramUpload }> = [];
      const media = m.items.map((it, i) => {
        let ref = it.url;
        if (!ref) {
          uploads.push({ name: `f${i}`, file: need(it.file!) });
          ref = `attach://f${i}`;
        }
        return { type: it.kind, media: ref, ...caption(it.caption) };
      });
      return uploads.length ? { method: "sendMediaGroup", form: toForm({ ...base, media }, uploads) } : { method: "sendMediaGroup", json: { ...base, media } };
    }
    case "location":
      return { method: "sendLocation", json: { ...base, latitude: m.latitude, longitude: m.longitude, ...(m.livePeriod ? { live_period: m.livePeriod } : {}) } };
    case "venue":
      return { method: "sendVenue", json: { ...base, latitude: m.latitude, longitude: m.longitude, title: m.title, address: m.address } };
    case "contact":
      return { method: "sendContact", json: { ...base, phone_number: m.phone, first_name: m.firstName, ...(m.lastName ? { last_name: m.lastName } : {}) } };
    case "poll":
      return {
        method: "sendPoll",
        json: {
          ...base, question: m.question, options: m.options.map((text) => ({ text })),
          is_anonymous: m.anonymous ?? false,
          ...(m.quiz ? { type: "quiz", correct_option_id: m.quiz.correct, ...(m.quiz.explanation ? { explanation: m.quiz.explanation } : {}) } : { type: "regular", allows_multiple_answers: !!m.multiple }),
        },
      };
    case "buttons":
      return {
        method: "sendMessage",
        json: { ...base, text: markdownToTelegramHtml(m.text), parse_mode: "HTML", reply_markup: { inline_keyboard: m.buttons.map((row) => row.map((b) => (b.app ? { text: b.text, web_app: { url: b.app } } : { text: b.text, url: b.url }))) } },
      };
    case "dice":
      return { method: "sendDice", json: { ...base, ...(m.emoji ? { emoji: m.emoji } : {}) } };
    case "invoice":
      return {
        method: "sendInvoice",
        json: {
          ...base, title: m.title, description: m.description, payload: m.payload ?? m.title, currency: "XTR",
          prices: [{ label: m.title, amount: m.stars }], ...(m.photoUrl ? { photo_url: m.photoUrl } : {}),
        },
      };
    case "keyboard":
      return {
        method: "sendMessage",
        json: {
          ...base, text: markdownToTelegramHtml(m.text), parse_mode: "HTML",
          reply_markup: m.remove ? { remove_keyboard: true } : {
            keyboard: (m.buttons ?? []).map((row) => row.map((b) => ({
              text: b.text, ...(b.request === "location" ? { request_location: true } : b.request === "contact" ? { request_contact: true } : b.app ? { web_app: { url: b.app } } : {}),
            }))),
            resize_keyboard: true, one_time_keyboard: m.once ?? true, ...(m.placeholder ? { input_field_placeholder: m.placeholder } : {}),
          },
        },
      };
  }
}

/** The message ids of a Bot API result (one message, or an album's). */
export function sentIds(result: unknown): number[] {
  const one = (r: unknown) => (r && typeof r === "object" && typeof (r as { message_id?: unknown }).message_id === "number" ? [(r as { message_id: number }).message_id] : []);
  return Array.isArray(result) ? result.flatMap(one) : one(result);
}

/**
 * Rich Telegram messages an agent, Polpo or the API can send to a chat (Bot API): media and albums,
 * places, contact cards, polls and quizzes, link buttons, dice. Pure data and checks, shared by the
 * server (channels/telegram.ts builds the Bot API call), the tools, REST and MCP.
 */

export type TelegramMediaKind = "photo" | "video" | "audio" | "document" | "animation" | "sticker" | "voice";

/** A file: a path in the agents' workspace, or an https URL Telegram fetches itself. */
export interface TelegramFileRef {
  file?: string;
  url?: string;
}

export type TelegramOutbound =
  | { type: "media"; kind: TelegramMediaKind; caption?: string; spoiler?: boolean } & TelegramFileRef
  | { type: "album"; items: Array<{ kind: "photo" | "video"; caption?: string } & TelegramFileRef> }
  | { type: "location"; latitude: number; longitude: number; livePeriod?: number }
  | { type: "venue"; latitude: number; longitude: number; title: string; address: string }
  | { type: "contact"; phone: string; firstName: string; lastName?: string }
  | { type: "poll"; question: string; options: string[]; multiple?: boolean; anonymous?: boolean; quiz?: { correct: number; explanation?: string } }
  /** Link buttons: `url` opens a page, `app` opens it as a Telegram Mini App (private chats). */
  | { type: "buttons"; text: string; buttons: Array<Array<{ text: string; url?: string; app?: string }>> }
  | { type: "dice"; emoji?: TelegramDice }
  /**
   * Reply buttons under the typing box: a tap sends the button's text, or the person's location or
   * contact card (`request`). `remove: true` takes the keyboard away. Shown until used (`once`, default) or removed.
   */
  | { type: "keyboard"; text: string; buttons?: Array<Array<{ text: string; request?: "location" | "contact"; app?: string }>>; placeholder?: string; once?: boolean; remove?: boolean }
  /**
   * A payment request in Telegram Stars (the channel's starsPayments must be on). `payload` comes back
   * with the payment, to know what was paid for.
   */
  | { type: "invoice"; title: string; description: string; stars: number; payload?: string; photoUrl?: string };

export const TELEGRAM_DICE = ["🎲", "🎯", "🏀", "⚽", "🎳", "🎰"] as const;
export type TelegramDice = (typeof TELEGRAM_DICE)[number];

/** Bot API limits. */
export const TELEGRAM_LIMITS = {
  text: 4096, caption: 1024, albumMin: 2, albumMax: 10,
  pollQuestion: 300, pollOptionsMin: 2, pollOptionsMax: 12, pollOption: 100, quizExplanation: 200,
  buttonText: 64, buttonsMax: 100, venueTitle: 256, liveMin: 60, liveMax: 86400,
} as const;

const KINDS: readonly TelegramMediaKind[] = ["photo", "video", "audio", "document", "animation", "sticker", "voice"];

function fileProblem(f: TelegramFileRef, where: string): string | undefined {
  const file = f.file?.trim();
  const url = f.url?.trim();
  if (!file && !url) return `${where}: give a file (a path in the workspace) or a url`;
  if (file && url) return `${where}: a file or a url, not both`;
  if (url && !/^https:\/\/[^\s]+$/i.test(url)) return `${where}: the url must be https`;
  return undefined;
}

const finite = (n: unknown) => typeof n === "number" && Number.isFinite(n);

/** What is wrong with a rich message (undefined: it can be sent). */
export function telegramOutboundProblem(m: unknown): string | undefined {
  if (!m || typeof m !== "object") return "a message: { type, … }";
  const o = m as TelegramOutbound;
  const L = TELEGRAM_LIMITS;
  switch (o.type) {
    case "media":
      if (!KINDS.includes(o.kind)) return `kind: one of ${KINDS.join(", ")}`;
      if (o.caption && o.caption.length > L.caption) return `caption: at most ${L.caption} characters`;
      if (o.caption && (o.kind === "sticker")) return "a sticker has no caption";
      return fileProblem(o, "media");
    case "album": {
      if (!Array.isArray(o.items) || o.items.length < L.albumMin || o.items.length > L.albumMax) return `an album holds ${L.albumMin}–${L.albumMax} photos or videos`;
      for (const [i, it] of o.items.entries()) {
        if (it.kind !== "photo" && it.kind !== "video") return `items[${i}].kind: photo or video`;
        if (it.caption && it.caption.length > L.caption) return `items[${i}].caption: at most ${L.caption} characters`;
        const p = fileProblem(it, `items[${i}]`);
        if (p) return p;
      }
      return undefined;
    }
    case "location":
    case "venue":
      if (!finite(o.latitude) || Math.abs(o.latitude) > 90) return "latitude: −90…90";
      if (!finite(o.longitude) || Math.abs(o.longitude) > 180) return "longitude: −180…180";
      if (o.type === "location") {
        if (o.livePeriod !== undefined && (!Number.isInteger(o.livePeriod) || o.livePeriod < L.liveMin || o.livePeriod > L.liveMax)) return `livePeriod: ${L.liveMin}–${L.liveMax} seconds`;
        return undefined;
      }
      if (!o.title?.trim() || o.title.length > L.venueTitle) return `title: 1–${L.venueTitle} characters`;
      if (!o.address?.trim() || o.address.length > L.venueTitle) return `address: 1–${L.venueTitle} characters`;
      return undefined;
    case "contact":
      if (!/^\+?[0-9 ()-]{5,32}$/.test(o.phone ?? "")) return "phone: a phone number";
      if (!o.firstName?.trim() || o.firstName.length > 64) return "firstName: 1–64 characters";
      if (o.lastName && o.lastName.length > 64) return "lastName: at most 64 characters";
      return undefined;
    case "poll": {
      if (!o.question?.trim() || o.question.length > L.pollQuestion) return `question: 1–${L.pollQuestion} characters`;
      if (!Array.isArray(o.options) || o.options.length < L.pollOptionsMin || o.options.length > L.pollOptionsMax) return `options: ${L.pollOptionsMin}–${L.pollOptionsMax}`;
      if (o.options.some((x) => typeof x !== "string" || !x.trim() || x.length > L.pollOption)) return `each option: 1–${L.pollOption} characters`;
      if (new Set(o.options.map((x) => x.trim().toLowerCase())).size !== o.options.length) return "options must differ";
      if (o.quiz) {
        if (!Number.isInteger(o.quiz.correct) || o.quiz.correct < 0 || o.quiz.correct >= o.options.length) return "quiz.correct: the index of the right option";
        if (o.quiz.explanation && o.quiz.explanation.length > L.quizExplanation) return `quiz.explanation: at most ${L.quizExplanation} characters`;
        if (o.multiple) return "a quiz has one right answer (no multiple)";
      }
      return undefined;
    }
    case "buttons": {
      if (!o.text?.trim() || o.text.length > L.text) return `text: 1–${L.text} characters`;
      const all = Array.isArray(o.buttons) ? o.buttons.flat() : [];
      if (!all.length || all.length > L.buttonsMax) return `buttons: 1–${L.buttonsMax} link buttons in rows`;
      for (const b of all) {
        if (!b?.text?.trim() || b.text.length > L.buttonText) return `button text: 1–${L.buttonText} characters`;
        if (b.app !== undefined) {
          if (b.url !== undefined) return `button "${b.text}": url or app, not both`;
          if (!/^https:\/\/[^\s]+$/i.test(b.app)) return `button "${b.text}": app is an https:// page`;
        } else if (!/^(https:\/\/|tg:\/\/)[^\s]+$/i.test(b.url ?? "")) return `button "${b.text}": an https:// or tg:// link`;
      }
      return undefined;
    }
    case "dice":
      if (o.emoji !== undefined && !(TELEGRAM_DICE as readonly string[]).includes(o.emoji)) return `emoji: one of ${TELEGRAM_DICE.join(" ")}`;
      return undefined;
    case "keyboard": {
      if (!o.text?.trim() || o.text.length > L.text) return `text: 1–${L.text} characters`;
      if (o.placeholder !== undefined && o.placeholder.length > 64) return "placeholder: up to 64 characters";
      if (o.remove) return o.buttons?.length ? "remove: true takes the keyboard away, give no buttons" : undefined;
      const all = Array.isArray(o.buttons) ? o.buttons.flat() : [];
      if (!all.length || all.length > L.buttonsMax) return `buttons: 1–${L.buttonsMax} reply buttons in rows`;
      for (const b of all) {
        if (!b?.text?.trim() || b.text.length > L.buttonText) return `button text: 1–${L.buttonText} characters`;
        if (b.request !== undefined && b.request !== "location" && b.request !== "contact") return `button "${b.text}": request is location or contact`;
        if (b.app !== undefined && (b.request !== undefined || !/^https:\/\/[^\s]+$/i.test(b.app))) return `button "${b.text}": app is an https:// page, without request`;
      }
      return undefined;
    }
    case "invoice": {
      if (!o.title?.trim() || o.title.length > 32) return "title: 1–32 characters";
      if (!o.description?.trim() || o.description.length > 255) return "description: 1–255 characters";
      if (!Number.isInteger(o.stars) || o.stars < 1 || o.stars > 10000) return "stars: a whole number, 1–10000";
      if (o.payload !== undefined && new TextEncoder().encode(o.payload).length > 128) return "payload: up to 128 bytes";
      if (o.photoUrl !== undefined && !/^https:\/\//i.test(o.photoUrl)) return "photoUrl: an https:// image";
      return undefined;
    }
    default:
      return "type: media, album, location, venue, contact, poll, buttons, dice, keyboard or invoice";
  }
}

/** The workspace files a message needs uploaded. */
export function telegramOutboundFiles(m: TelegramOutbound): string[] {
  if (m.type === "media") return m.file ? [m.file] : [];
  if (m.type === "album") return m.items.flatMap((i) => (i.file ? [i.file] : []));
  return [];
}

/** One line for transcripts and tool results ("[poll: Pizza o sushi? — Pizza / Sushi]"). */
export function telegramOutboundSummary(m: TelegramOutbound): string {
  switch (m.type) {
    case "media": return `[${m.kind}${m.caption ? `: ${m.caption}` : ""}]`;
    case "album": return `[album: ${m.items.length} ${m.items.every((i) => i.kind === "photo") ? "photos" : "items"}]`;
    case "location": return `[${m.livePeriod ? "live " : ""}location: ${m.latitude}, ${m.longitude}]`;
    case "venue": return `[place: ${m.title}, ${m.address}]`;
    case "contact": return `[contact: ${[m.firstName, m.lastName].filter(Boolean).join(" ")}]`;
    case "poll": return `[${m.quiz ? "quiz" : "poll"}: ${m.question} — ${m.options.join(" / ")}]`;
    case "buttons": return `${m.text}\n[links: ${m.buttons.flat().map((b) => (b.app ? `${b.text} (app)` : b.text)).join(", ")}]`;
    case "dice": return `[${m.emoji ?? "🎲"}]`;
    case "invoice": return `[asked ⭐ ${m.stars} for ${m.title}]`;
    case "keyboard": return m.remove ? `${m.text}\n[keyboard removed]` : `${m.text}\n[reply buttons: ${(m.buttons ?? []).flat().map((b) => (b.request ? `${b.text} (shares ${b.request})` : b.text)).join(", ")}]`;
  }
}

/**
 * Managing what is already in a Telegram chat: a bot's own message (edit its text, delete it),
 * pinned messages, and a forum group's topics. Sent by a bot that is in the chat; pinning and
 * topics need the bot to be an admin with those rights.
 */
export type TelegramManageAction =
  | { action: "edit"; messageId: number; text: string }
  | { action: "delete"; messageId: number }
  | { action: "pin"; messageId: number; silent?: boolean }
  | { action: "unpin"; messageId?: number }
  | { action: "topic_create"; name: string; iconColor?: number; icon?: string }
  | { action: "topic_rename"; topic: number; name: string }
  /** The topic's icon: one of Telegram's topic emoji (🔧 💡 ⚙️ 🎮 …). */
  | { action: "topic_icon"; topic: number; icon: string }
  | { action: "topic_close"; topic: number }
  | { action: "topic_reopen"; topic: number }
  | { action: "topic_delete"; topic: number };

export const TELEGRAM_MANAGE_ACTIONS = ["edit", "delete", "pin", "unpin", "topic_create", "topic_rename", "topic_icon", "topic_close", "topic_reopen", "topic_delete"] as const;
/** The colours Telegram allows for a new topic's icon. */
export const TELEGRAM_TOPIC_COLORS = [0x6FB9F0, 0xFFD67E, 0xCB86DB, 0x8EEE98, 0xFF93B2, 0xFB6F5F] as const;

/** Why an action cannot be done as given, or undefined. */
export function telegramManageProblem(a: unknown): string | undefined {
  if (!a || typeof a !== "object") return "action: an object";
  const o = a as Record<string, unknown>;
  if (!TELEGRAM_MANAGE_ACTIONS.includes(o.action as never)) return `action: ${TELEGRAM_MANAGE_ACTIONS.join(", ")}`;
  const id = (k: string, required: boolean) => {
    const v = o[k];
    if (v === undefined) return required ? `${k}: required` : undefined;
    return Number.isInteger(v) && (v as number) > 0 ? undefined : `${k}: a positive integer`;
  };
  switch (o.action) {
    case "edit":
      return id("messageId", true) ?? (typeof o.text === "string" && o.text.trim() && o.text.length <= 4096 ? undefined : "text: 1–4096 characters");
    case "delete": case "pin": return id("messageId", true);
    case "unpin": return id("messageId", false);
    case "topic_create":
      if (typeof o.name !== "string" || !o.name.trim() || o.name.length > 128) return "name: 1–128 characters";
      if (o.icon !== undefined && !emojiOk(o.icon)) return "icon: one emoji";
      return o.iconColor === undefined || TELEGRAM_TOPIC_COLORS.includes(o.iconColor as never) ? undefined
        : `iconColor: one of ${TELEGRAM_TOPIC_COLORS.map((c) => `0x${c.toString(16).toUpperCase()}`).join(", ")}`;
    case "topic_rename":
      return id("topic", true) ?? (typeof o.name === "string" && o.name.trim() && o.name.length <= 128 ? undefined : "name: 1–128 characters");
    case "topic_icon": return id("topic", true) ?? (emojiOk(o.icon) ? undefined : "icon: one emoji (Telegram's topic icons)");
    default: return id("topic", true);
  }
}

const emojiOk = (v: unknown) => typeof v === "string" && v.trim().length > 0 && v.trim().length <= 16 && !/[A-Za-z0-9\s]/.test(v.trim());

/** One line for logs and confirmations ("delete message 42"). */
export function telegramManageSummary(a: TelegramManageAction): string {
  switch (a.action) {
    case "edit": return `edit message ${a.messageId} to: ${a.text.length > 120 ? `${a.text.slice(0, 117)}…` : a.text}`;
    case "delete": return `delete message ${a.messageId}`;
    case "pin": return `pin message ${a.messageId}${a.silent ? " (silently)" : ""}`;
    case "unpin": return a.messageId ? `unpin message ${a.messageId}` : "unpin the latest pinned message";
    case "topic_create": return `create the topic "${a.name}"${a.icon ? ` (icon ${a.icon})` : ""}`;
    case "topic_icon": return `set topic ${a.topic}'s icon to ${a.icon}`;
    case "topic_rename": return `rename topic ${a.topic} to "${a.name}"`;
    case "topic_close": return `close topic ${a.topic}`;
    case "topic_reopen": return `reopen topic ${a.topic}`;
    case "topic_delete": return `delete topic ${a.topic} and all its messages`;
  }
}

/**
 * Rich Telegram messages from an agent: photos, videos, files and albums, places, contact cards,
 * polls and quizzes, link buttons, dice. By default to the chat the turn came from; with `to`, any
 * chat the bots know (list_chats). In an endpoint's turn (locked) only to that chat, and only from
 * URLs (the workspace is not the user's); there image_generate makes an image and sends it.
 *
 *   telegram_send_media     a photo, video, audio, file, GIF, sticker or voice note (workspace file or https URL)
 *   telegram_send_album     2–10 photos or videos in one message
 *   telegram_send_place     a map pin, a live location, or a place with its name and address
 *   telegram_send_contact   a contact card
 *   telegram_send_poll      a poll (one or more answers) or a quiz
 *   telegram_send_buttons   a message with link buttons
 *   telegram_send_dice      an animated dice, darts, ball… emoji
 *   telegram_send_keyboard  reply buttons under the typing box (choices; share location / contact; open a Mini App)
 *   telegram_send_invoice   a payment request in Telegram Stars (only where the channel's starsPayments is on)
 *   telegram_message        edit or delete a message you sent, pin or unpin a message
 *   telegram_topic          create, rename, close, reopen or delete a forum group's topic
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { ConversationCheckTarget, TelegramManageAction, TelegramOutbound } from "@polpo-ai/core";

export interface TelegramToolContext {
  /** Where this turn came from (a Telegram chat or topic). */
  origin?: ConversationCheckTarget;
  /** The agent sending; absent for Polpo. */
  agent?: string;
  resolveChatTarget(to: string, opts?: { agent?: string; topic?: number }): Promise<ConversationCheckTarget>;
  sendRichToChat(target: ConversationCheckTarget, message: TelegramOutbound, agent?: string): Promise<{ bot: string; ids: number[] }>;
  /** Edit, delete, pin, topics (orchestrator.manageTelegram); absent: no telegram_message / telegram_topic. */
  manageChat?(target: ConversationCheckTarget, action: TelegramManageAction, opts: { agent?: string; ownOnly?: boolean }): Promise<{ bot: string; topic?: number }>;
  /** The turn's chat was answered with an own message (link buttons): the final text is not sent again. */
  noteTurnReply?(target: ConversationCheckTarget): void;
  /** Stars payments are on (the turn's channel, or any channel for a turn elsewhere): the invoice tool. */
  starsPayments?: boolean;
  /** An endpoint's turn: only the turn's chat, never workspace files. */
  locked?: boolean;
  /** The agent's image generation (its image model): image_generate in a locked turn. */
  generateImage?: (req: { prompt: string; size?: string }) => Promise<Array<{ data: Buffer; mimeType: string; filename: string }>>;
  /** Send generated images (bytes) to the turn's chat. */
  sendPhotos?(target: ConversationCheckTarget, photos: Array<{ data: Buffer; mimeType: string; filename: string }>, caption?: string): Promise<number[]>;
}

export const TELEGRAM_TOOL_NAMES = [
  "telegram_send_media", "telegram_send_album", "telegram_send_place", "telegram_send_contact",
  "telegram_send_poll", "telegram_send_buttons", "telegram_send_dice", "telegram_send_keyboard", "telegram_send_invoice",
  "telegram_message", "telegram_topic",
] as const;

/** Which of them an agent gets: all without an allowedTools list, else those it names (telegram_* works). */
export function telegramToolsGranted(allowedTools: readonly string[] | undefined): Set<string> {
  if (!allowedTools) return new Set(TELEGRAM_TOOL_NAMES);
  const matches = (pattern: string, name: string) => {
    const p = pattern.toLowerCase();
    return p === "*" || p === name || (p.endsWith("*") && name.startsWith(p.slice(0, -1)));
  };
  return new Set(TELEGRAM_TOOL_NAMES.filter((n) => allowedTools.some((a) => matches(a, n))));
}

const where = {
  to: Type.Optional(Type.String({ description: "A group, topic or person (name or id from list_chats); empty: this chat" })),
  topic: Type.Optional(Type.Number({ description: "A forum topic of the group" })),
};
const fileRef = {
  file: Type.Optional(Type.String({ description: "A file of your workspace (path), or a media image by ref (img_…#0: an image a connector tool returned)" })),
  url: Type.Optional(Type.String({ description: "Or an https URL Telegram downloads itself" })),
};

const text = (t: string, details: Record<string, unknown> = {}) => ({ content: [{ type: "text" as const, text: t }], details });

async function targetOf(p: { to?: string; topic?: number }, ctx: TelegramToolContext): Promise<ConversationCheckTarget> {
  const to = p.to?.trim();
  const here = !to || ["here", "this chat", "this group"].includes(to.toLowerCase());
  if (ctx.locked) {
    if (!ctx.origin) throw new Error("This conversation is not a Telegram chat");
    if (!here) throw new Error("You can only answer the person you are talking to");
    return ctx.origin;
  }
  if (here) {
    if (!ctx.origin) throw new Error("Say where to send it (`to`: a group, topic or person from list_chats)");
    if (p.topic !== undefined && ctx.origin.conversation) {
      const group = ctx.origin.conversation.replace(/:topic:\d+$/, "");
      return { ...ctx.origin, threadId: p.topic, conversation: `${group}:topic:${p.topic}` };
    }
    return ctx.origin;
  }
  return ctx.resolveChatTarget(to!, { ...(ctx.agent ? { agent: ctx.agent } : {}), ...(p.topic !== undefined ? { topic: p.topic } : {}) });
}

const sameChat = (a: ConversationCheckTarget, b?: ConversationCheckTarget) => !!b && a.chatId === b.chatId && a.threadId === b.threadId;
const shown = (t: ConversationCheckTarget, origin?: ConversationCheckTarget) => (sameChat(t, origin) ? "this chat" : t.name ? `"${t.name}"` : t.chatId);

export function createTelegramTools(ctx: TelegramToolContext, granted?: Set<string>): AgentTool<any>[] {
  const send = async (p: { to?: string; topic?: number }, message: TelegramOutbound, answers = false) => {
    try {
      if (ctx.locked && (message.type === "media" ? !!message.file : message.type === "album" && message.items.some((i) => i.file))) {
        throw new Error("Here only https URLs can be sent, not workspace files");
      }
      const target = await targetOf(p, ctx);
      const r = await ctx.sendRichToChat(target, message, ctx.agent);
      // link buttons carry an answer of their own: the turn's final text would repeat it
      if (answers && sameChat(target, ctx.origin)) ctx.noteTurnReply?.(target);
      return text(`Sent to ${shown(target, ctx.origin)} (bot ${r.bot}, message ${r.ids.join(", ")}).`, { ids: r.ids, bot: r.bot });
    } catch (err) {
      return text(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const all: AgentTool<any>[] = [
    {
      name: "telegram_send_media",
      label: "Telegram: send a photo, video or file",
      description: "Send a photo, video, audio, file (document), GIF (animation), sticker or voice note on Telegram, with an optional caption (Markdown, up to 1024 characters). "
        + "From your workspace (file) or an https URL. Then say a word about it in your reply, without repeating the caption.",
      parameters: Type.Object({
        ...where,
        kind: Type.Union(["photo", "video", "audio", "document", "animation", "sticker", "voice"].map((k) => Type.Literal(k)), { description: "What it is" }),
        ...fileRef,
        caption: Type.Optional(Type.String()),
        spoiler: Type.Optional(Type.Boolean({ description: "Photo / video / GIF hidden under a spoiler" })),
      }),
      execute: (_id: string, p: any) => send(p, { type: "media", kind: p.kind, ...(p.file ? { file: p.file } : {}), ...(p.url ? { url: p.url } : {}), ...(p.caption ? { caption: p.caption } : {}), ...(p.spoiler ? { spoiler: true } : {}) }),
    },
    {
      name: "telegram_send_album",
      label: "Telegram: send an album",
      description: "Send 2–10 photos or videos as one album on Telegram (each from your workspace or an https URL, each with an optional caption).",
      parameters: Type.Object({
        ...where,
        items: Type.Array(Type.Object({ kind: Type.Union([Type.Literal("photo"), Type.Literal("video")]), ...fileRef, caption: Type.Optional(Type.String()) }), { minItems: 2, maxItems: 10 }),
      }),
      execute: (_id: string, p: any) => send(p, { type: "album", items: p.items }),
    },
    {
      name: "telegram_send_place",
      label: "Telegram: send a place",
      description: "Send a place on Telegram: a map pin (latitude, longitude), a live location that follows for `live_minutes`, or a named place (title and address: a shop, a meeting point).",
      parameters: Type.Object({
        ...where,
        latitude: Type.Number(), longitude: Type.Number(),
        title: Type.Optional(Type.String({ description: "The place's name (with address)" })),
        address: Type.Optional(Type.String()),
        live_minutes: Type.Optional(Type.Number({ description: "A live location for this long (1–1440 minutes)" })),
      }),
      execute: (_id: string, p: any) => send(p, p.title || p.address
        ? { type: "venue", latitude: p.latitude, longitude: p.longitude, title: p.title ?? "", address: p.address ?? "" }
        : { type: "location", latitude: p.latitude, longitude: p.longitude, ...(p.live_minutes ? { livePeriod: Math.round(p.live_minutes * 60) } : {}) }),
    },
    {
      name: "telegram_send_contact",
      label: "Telegram: send a contact",
      description: "Send a contact card on Telegram (a phone number with a name): the person can call or save it with a tap.",
      parameters: Type.Object({ ...where, phone: Type.String({ description: "With country code, e.g. +39 333 1234567" }), first_name: Type.String(), last_name: Type.Optional(Type.String()) }),
      execute: (_id: string, p: any) => send(p, { type: "contact", phone: p.phone, firstName: p.first_name, ...(p.last_name ? { lastName: p.last_name } : {}) }),
    },
    {
      name: "telegram_send_poll",
      label: "Telegram: send a poll",
      description: "Send a poll on Telegram (2–12 options; multiple: several answers; anonymous: votes not shown) or a quiz (quiz_correct: the right option's index from 0, "
        + "explanation shown after answering). Votes arrive to you as messages.",
      parameters: Type.Object({
        ...where,
        question: Type.String(), options: Type.Array(Type.String(), { minItems: 2, maxItems: 12 }),
        multiple: Type.Optional(Type.Boolean()), anonymous: Type.Optional(Type.Boolean()),
        quiz_correct: Type.Optional(Type.Number()), explanation: Type.Optional(Type.String()),
      }),
      execute: (_id: string, p: any) => send(p, {
        type: "poll", question: p.question, options: p.options,
        ...(p.multiple ? { multiple: true } : {}), ...(p.anonymous ? { anonymous: true } : {}),
        ...(p.quiz_correct !== undefined ? { quiz: { correct: p.quiz_correct, ...(p.explanation ? { explanation: p.explanation } : {}) } } : {}),
      }),
    },
    {
      name: "telegram_send_buttons",
      label: "Telegram: send link buttons",
      description: "Send a message with link buttons on Telegram (rows of { text, url }: https or tg:// links: a site, a booking page, a map). "
        + "In this chat it is your answer: do not repeat it in your reply.",
      parameters: Type.Object({
        ...where,
        text: Type.String({ description: "The message (Markdown)" }),
        buttons: Type.Array(Type.Array(Type.Object({
          text: Type.String(),
          url: Type.Optional(Type.String({ description: "The link (https:// or tg://)" })),
          app: Type.Optional(Type.String({ description: "Or an https page opened as a Telegram Mini App (private chats)" })),
        }))),
      }),
      execute: (_id: string, p: any) => send(p, { type: "buttons", text: p.text, buttons: p.buttons }, true),
    },
    {
      name: "telegram_send_dice",
      label: "Telegram: roll a dice",
      description: "Send an animated emoji with a random result on Telegram: 🎲 dice (default), 🎯 darts, 🏀 basketball, ⚽ football, 🎳 bowling, 🎰 slot machine. Fun for games and draws.",
      parameters: Type.Object({ ...where, emoji: Type.Optional(Type.Union(["🎲", "🎯", "🏀", "⚽", "🎳", "🎰"].map((e) => Type.Literal(e)))) }),
      execute: (_id: string, p: any) => send(p, { type: "dice", ...(p.emoji ? { emoji: p.emoji } : {}) }),
    },
    {
      name: "telegram_send_keyboard",
      label: "Telegram: reply buttons",
      description: "Ask with buttons under the person's typing box on Telegram: a tap answers with the button's text, or shares their location "
        + "(request: location) or contact card with phone number (request: contact) — e.g. [[{ text: \"📍 Send my position\", request: \"location\" }]]. "
        + "The keyboard hides once used; remove: true takes it away. In this chat it is your answer: do not repeat it in your reply.",
      parameters: Type.Object({
        ...where,
        text: Type.String({ description: "The question (Markdown)" }),
        buttons: Type.Optional(Type.Array(Type.Array(Type.Object({
          text: Type.String(),
          request: Type.Optional(Type.Union([Type.Literal("location"), Type.Literal("contact")], { description: "Share the location or the contact card" })),
          app: Type.Optional(Type.String({ description: "Or an https page opened as a Mini App; what it sends back arrives as [from the app …]" })),
        })))),
        placeholder: Type.Optional(Type.String({ description: "Hint in the typing box (up to 64 characters)" })),
        keep: Type.Optional(Type.Boolean({ description: "Keep the keyboard after a tap (default: it hides)" })),
        remove: Type.Optional(Type.Boolean({ description: "Take the keyboard away" })),
      }),
      execute: (_id: string, p: any) => send(p, {
        type: "keyboard", text: p.text, ...(p.buttons ? { buttons: p.buttons } : {}), ...(p.placeholder ? { placeholder: p.placeholder } : {}),
        ...(p.keep ? { once: false } : {}), ...(p.remove ? { remove: true } : {}),
      }, true),
    },
  ];
  if (ctx.starsPayments) all.push({
    name: "telegram_send_invoice",
    label: "Telegram: ask for a payment in Stars",
    description: "Ask for a payment in Telegram Stars: a title, a description and the price in stars; payload says what it is for (it comes back with the payment). "
      + "When it is paid you get [paid ⭐ N for \"payload\"]: then deliver what was bought. In this chat it is your answer: do not repeat it in your reply.",
    parameters: Type.Object({
      ...where,
      title: Type.String({ description: "What is sold (up to 32 characters)" }),
      description: Type.String({ description: "Up to 255 characters" }),
      stars: Type.Number({ description: "The price in Telegram Stars (1–10000)" }),
      payload: Type.Optional(Type.String({ description: "What it is for, up to 128 bytes (default the title)" })),
      photo_url: Type.Optional(Type.String({ description: "An https image of the product" })),
    }),
    execute: (_id: string, p: any) => send(p, {
      type: "invoice", title: p.title, description: p.description, stars: p.stars,
      ...(p.payload ? { payload: p.payload } : {}), ...(p.photo_url ? { photoUrl: p.photo_url } : {}),
    }, true),
  });
  if (ctx.manageChat) {
    const manage = ctx.manageChat;
    const run = async (p: { to?: string; topic?: number }, action: TelegramManageAction, done: (r: { bot: string; topic?: number }, where: string) => string) => {
      try {
        const target = await targetOf(p, ctx);
        const r = await manage(target, action, { ...(ctx.agent ? { agent: ctx.agent } : {}), ownOnly: true });
        return text(done(r, shown(target, ctx.origin)), { bot: r.bot, ...(r.topic !== undefined ? { topic: r.topic } : {}) });
      } catch (err) {
        return text(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    all.push({
      name: "telegram_message",
      label: "Telegram: edit, delete or pin a message",
      description: "Change a message already in a Telegram chat, by its id (the message number a telegram_send_* tool returned, or one you read): "
        + "edit — replace the text of a message you sent (Markdown); delete — remove a message you sent; pin / unpin — pin a message at the top of the chat "
        + "(in groups the bot must be an admin allowed to pin; unpin without an id takes away the latest pin). "
        + (ctx.locked ? "Here only edit and delete, of your own messages in this chat." : "Only your own messages can be edited or deleted."),
      parameters: Type.Object({
        ...(ctx.locked ? {} : where),
        action: ctx.locked ? Type.Union([Type.Literal("edit"), Type.Literal("delete")]) : Type.Union([Type.Literal("edit"), Type.Literal("delete"), Type.Literal("pin"), Type.Literal("unpin")]),
        message_id: Type.Optional(Type.Number({ description: "The message's id (required except for unpin)" })),
        text: Type.Optional(Type.String({ description: "edit: the new text (Markdown)" })),
        silent: Type.Optional(Type.Boolean({ description: "pin: without notifying the members" })),
      }),
      execute: (_id: string, p: any) => {
        if (ctx.locked && p.action !== "edit" && p.action !== "delete") return Promise.resolve(text("Error: here you can only edit or delete your own messages"));
        if (p.action !== "unpin" && !p.message_id) return Promise.resolve(text("Error: message_id is required"));
        const action: TelegramManageAction = p.action === "edit" ? { action: "edit", messageId: p.message_id, text: p.text ?? "" }
          : p.action === "delete" ? { action: "delete", messageId: p.message_id }
          : p.action === "pin" ? { action: "pin", messageId: p.message_id, ...(p.silent ? { silent: true } : {}) }
          : { action: "unpin", ...(p.message_id ? { messageId: p.message_id } : {}) };
        const verb = { edit: "Edited", delete: "Deleted", pin: "Pinned", unpin: "Unpinned" }[p.action as "edit"];
        return run(p, action, (_r, w) => `${verb} ${p.message_id ? `message ${p.message_id}` : "the latest pinned message"} in ${w}.`);
      },
    });
    if (!ctx.locked) all.push({
      name: "telegram_topic",
      label: "Telegram: manage a group's topics",
      description: "Manage the topics of a Telegram group with topics on (a forum): create a topic (you get its number: send to it with `topic`), rename, "
        + "set its icon (one of Telegram's topic emoji, e.g. 🔧 💡 ⚙️ 🎮 📰; a wrong one lists them), close (no new messages), reopen, or delete one with all its messages. "
        + "The bot must be an admin allowed to manage topics.",
      parameters: Type.Object({
        to: where.to,
        action: Type.Union([Type.Literal("create"), Type.Literal("rename"), Type.Literal("icon"), Type.Literal("close"), Type.Literal("reopen"), Type.Literal("delete")]),
        topic: Type.Optional(Type.Number({ description: "The topic's number (all but create)" })),
        name: Type.Optional(Type.String({ description: "create / rename: the topic's name (up to 128 characters)" })),
        icon: Type.Optional(Type.String({ description: "create / icon: the topic's icon, one emoji of Telegram's topic icons" })),
      }),
      execute: (_id: string, p: any) => {
        if (p.action !== "create" && !p.topic) return Promise.resolve(text("Error: topic is required"));
        const action: TelegramManageAction = p.action === "create" ? { action: "topic_create", name: p.name ?? "", ...(p.icon ? { icon: p.icon } : {}) }
          : p.action === "rename" ? { action: "topic_rename", topic: p.topic, name: p.name ?? "" }
          : p.action === "icon" ? { action: "topic_icon", topic: p.topic, icon: p.icon ?? "" }
          : { action: `topic_${p.action}` as "topic_close", topic: p.topic };
        // the group itself, not one of its topics: the topic is the subject here
        return run({ to: p.to }, action, (r, w) => p.action === "create"
          ? `Created the topic "${p.name}" in ${w}${r.topic !== undefined ? ` (topic ${r.topic}: send to it with topic: ${r.topic})` : ""}.`
          : `Topic ${p.topic} ${{ rename: `renamed to "${p.name}"`, icon: `now has the icon ${p.icon}`, close: "closed", reopen: "reopened", delete: "deleted" }[p.action as "close"]} in ${w}.`);
      },
    });
  }
  const tools = granted ? all.filter((t) => granted.has(t.name)) : all;
  if (ctx.locked && ctx.generateImage && ctx.sendPhotos && ctx.origin) {
    const gen = ctx.generateImage;
    const sendPhotos = ctx.sendPhotos;
    const origin = ctx.origin;
    tools.push({
      name: "image_generate",
      label: "Make an image and send it",
      description: "Make an image from a description and send it to the person you are talking to on Telegram (it arrives as a photo). "
        + "Describe the subject, style and setting in detail; size e.g. 1024x1024 or 1536x1024. Then say a word about it in your reply.",
      parameters: Type.Object({
        prompt: Type.String({ description: "What the image shows, in detail" }),
        size: Type.Optional(Type.String({ description: "WIDTHxHEIGHT, e.g. 1024x1024 (default), 1536x1024, 1024x1536" })),
        caption: Type.Optional(Type.String({ description: "A short caption under the photo" })),
      }),
      execute: async (_id: string, p: { prompt: string; size?: string; caption?: string }) => {
        try {
          const images = await gen({ prompt: p.prompt, ...(p.size ? { size: p.size } : {}) });
          if (!images.length) return text("Error: no image came back");
          const ids = await sendPhotos(origin, images, p.caption?.slice(0, 1024));
          return text(`Image sent to this chat (message ${ids.join(", ")}).`, { ids });
        } catch (err) {
          return text(`Error: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    } as AgentTool<any>);
  }
  return tools;
}

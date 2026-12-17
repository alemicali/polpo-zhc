import { markdownToTelegramHtml, splitMarkdown } from "../telegram-format.js";
import { reactionOf } from "../telegram-reactions.js";
import { sentIds, telegramCall, type TelegramUpload } from "../telegram-rich.js";
import { describeTelegramRich, reactionEmojis, type TelegramInboundEvent, type TelegramRichFields } from "../telegram-inbound.js";
import type { TelegramManageAction, TelegramOutbound } from "@polpo-ai/core/telegram-messages";
import type { NotificationChannel, Notification, OutcomeAttachment } from "../types.js";
import type { NotificationChannelConfig } from "../../core/types.js";
import { basename } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  botJoined,
  groupAddressing,
  isGroupChat,
  mediaLabel,
  topicOf,
  type InboundGroup,
  type TelegramChatType,
  type TelegramGroupEvent,
  type TelegramIdentity,
} from "../telegram-groups.js";

/**
 * Telegram notification channel — sends messages via Bot API.
 *
 * Uses HTML parse_mode (much more reliable than MarkdownV2).
 * Converts standard Markdown from templates to Telegram HTML.
 *
 * Supports outcome attachments via sendDocument/sendPhoto/sendAudio.
 * Supports inline keyboard buttons for approval workflows.
 *
 * Configuration:
 *   botToken: Telegram Bot token (from @BotFather)
 *   chatId: Chat/Group/Channel ID to send to
 */
export class TelegramChannel implements NotificationChannel {
  readonly type = "telegram";
  private botToken: string;
  private chatId: string;

  constructor(config: NotificationChannelConfig) {
    this.botToken = resolveEnvVar(config.botToken ?? "");
    this.chatId = resolveEnvVar(config.chatId ?? "");
    if (!this.botToken) throw new Error("Telegram channel requires botToken");
    if (!this.chatId) throw new Error("Telegram channel requires chatId");
  }

  getBotToken(): string { return this.botToken; }
  getChatId(): string { return this.chatId; }

  async send(notification: Notification): Promise<void> {
    const text = this.formatMessage(notification);
    const keyboard = this.buildApprovalKeyboard(notification);
    await this.sendMessage(text, keyboard);
  }

  async sendWithAttachments(notification: Notification, attachments: OutcomeAttachment[]): Promise<void> {
    const keyboard = this.buildApprovalKeyboard(notification);

    // If there's a single image attachment, send it with the text as caption + keyboard
    const imageAtt = attachments.find(a => a.content && a.mimeType?.startsWith("image/"));
    if (imageAtt && imageAtt.content && imageAtt.filePath) {
      const caption = this.formatMessage(notification);
      // Telegram caption limit is 1024 chars
      const truncatedCaption = caption.length > 1000
        ? caption.slice(0, 1000) + "..."
        : caption;
      await this.sendPhotoWithKeyboard(imageAtt, truncatedCaption, keyboard);

      // Send remaining non-image attachments
      for (const att of attachments) {
        if (att === imageAtt) continue;
        try {
          if (att.content && att.filePath) {
            await this.sendFile(att);
          } else if (att.text) {
            const truncated = att.text.length > 3800
              ? att.text.slice(0, 3800) + "\n\n... (truncated)"
              : att.text;
            const label = escapeHtml(att.label);
            await this.sendMessage(`<b>${label}</b>\n\n<pre>${escapeHtml(truncated)}</pre>`);
          }
        } catch {
          // Best-effort
        }
      }
      return;
    }

    // No image attachment — send text message with keyboard, then attachments
    const text = this.formatMessage(notification);
    await this.sendMessage(text, keyboard);

    for (const att of attachments) {
      try {
        if (att.content && att.filePath) {
          await this.sendFile(att);
        } else if (att.text) {
          const truncated = att.text.length > 3800
            ? att.text.slice(0, 3800) + "\n\n... (truncated)"
            : att.text;
          const label = escapeHtml(att.label);
          await this.sendMessage(`<b>${label}</b>\n\n<pre>${escapeHtml(truncated)}</pre>`);
        }
      } catch {
        // Best-effort
      }
    }
  }

  async test(): Promise<boolean> {
    try {
      const url = `https://api.telegram.org/bot${this.botToken}/getMe`;
      const response = await fetch(url);
      return response.ok;
    } catch {
      return false;
    }
  }

  // ─── Private helpers ─────────────────────

  /**
   * Build inline keyboard for approval notifications.
   * Only applies to approval:requested events — detected via the notification metadata.
   */
  private buildApprovalKeyboard(notification: Notification): InlineKeyboard | undefined {
    // Check if this is an approval notification by looking at sourceEvent
    if (notification.sourceEvent !== "approval:requested") return undefined;

    // Extract requestId from the event payload
    const data = notification.sourceData as Record<string, unknown> | undefined;
    const requestId = data?.requestId as string | undefined;
    if (!requestId) return undefined;

    // an agent's action (docs/autonomy.md §4): once, always for this tool, or no
    if (data?.kind === "action") {
      return {
        inline_keyboard: [
          [
            { text: "✅ Once", callback_data: `approve:${requestId}` },
            { text: "♾️ Always", callback_data: `always:${requestId}` },
            { text: "❌ No", callback_data: `reject:${requestId}` },
          ],
        ],
      };
    }
    return {
      inline_keyboard: [
        [
          { text: "✅ Approve", callback_data: `approve:${requestId}` },
          { text: "❌ Reject", callback_data: `reject:${requestId}` },
        ],
      ],
    };
  }

  private formatMessage(notification: Notification): string {
    const severityEmoji: Record<string, string> = {
      info: "ℹ️",
      warning: "⚠️",
      critical: "🚨",
    };

    const emoji = severityEmoji[notification.severity] ?? "ℹ️";
    const title = escapeHtml(notification.title);
    const body = markdownToHtml(notification.body);
    const event = escapeHtml(notification.sourceEvent);

    return [
      `${emoji} <b>${title}</b>`,
      "",
      body,
      "",
      `<i>${event}</i>`,
    ].join("\n");
  }

  private async sendMessage(text: string, replyMarkup?: InlineKeyboard): Promise<void> {
    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    const body: Record<string, unknown> = {
      chat_id: this.chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    };
    if (replyMarkup) {
      body.reply_markup = replyMarkup;
    }

    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const respBody = await response.text();
      throw new Error(`Telegram API failed: ${response.status} — ${respBody}`);
    }
  }

  /**
   * Send a photo with caption and optional inline keyboard.
   */
  private async sendPhotoWithKeyboard(
    att: OutcomeAttachment,
    caption: string,
    keyboard?: InlineKeyboard,
  ): Promise<void> {
    const filename = att.filePath ? basename(att.filePath) : "photo.png";
    const blob = new Blob([att.content! as BlobPart], { type: att.mimeType ?? "image/png" });

    const form = new FormData();
    form.append("chat_id", this.chatId);
    form.append("photo", blob, filename);
    form.append("caption", caption);
    form.append("parse_mode", "HTML");
    if (keyboard) {
      form.append("reply_markup", JSON.stringify(keyboard));
    }

    const url = `https://api.telegram.org/bot${this.botToken}/sendPhoto`;
    const response = await fetch(url, { method: "POST", body: form });

    if (!response.ok) {
      const respBody = await response.text();
      throw new Error(`Telegram sendPhoto failed: ${response.status} — ${respBody}`);
    }
  }

  /**
   * Send a file attachment via Telegram Bot API.
   */
  private async sendFile(att: OutcomeAttachment): Promise<void> {
    const mime = att.mimeType ?? "";
    let method: string;
    let fileField: string;

    if (mime.startsWith("image/")) {
      method = "sendPhoto";
      fileField = "photo";
    } else if (mime.startsWith("audio/")) {
      method = "sendAudio";
      fileField = "audio";
    } else {
      method = "sendDocument";
      fileField = "document";
    }

    const filename = att.filePath ? basename(att.filePath) : "attachment";
    const blob = new Blob([att.content! as BlobPart], { type: mime || "application/octet-stream" });

    const form = new FormData();
    form.append("chat_id", this.chatId);
    form.append(fileField, blob, filename);
    form.append("caption", att.label);

    const url = `https://api.telegram.org/bot${this.botToken}/${method}`;
    const response = await fetch(url, { method: "POST", body: form });

    if (!response.ok) {
      const respBody = await response.text();
      throw new Error(`Telegram ${method} failed: ${response.status} — ${respBody}`);
    }
  }
}

// ─── Telegram Inline Keyboard types ────────

interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

interface InlineKeyboard {
  inline_keyboard: InlineKeyboardButton[][];
}

// ─── Telegram Callback Poller ──────────────

/**
 * Polls Telegram Bot API for callback_query updates (inline button presses).
 * Routes approval actions to the provided resolver callback.
 *
 * Supports three actions:
 *   - approve:REQUEST_ID → approves the request
 *   - reject:REQUEST_ID  → rejects the request
 *   - revise:REQUEST_ID  → prompts for feedback, then revises
 *
 * For revise: after the user presses the button, the bot asks for feedback
 * via a reply. The next text message from the same chat is used as feedback.
 */
export class TelegramCallbackPoller {
  private botToken: string;
  private chatId: string;
  private offset = 0;
  private timer?: ReturnType<typeof setInterval>;
  private pendingRevise = new Map<string, string>(); // chatId → requestId (waiting for feedback text)
  private resolver?: ApprovalCallbackResolver;
  private gateway?: TelegramGatewayHandler;
  private menuCommands?: { command: string; description: string }[];
  private groupMenuCommands?: { command: string; description: string }[];
  private identity?: TelegramIdentity;
  private identityCheckedAt = 0;
  private polling = false;
  /** Updates of one chat run in order; different chats do not wait for each other. */
  private chatQueues = new Map<string, Promise<void>>();

  constructor(botToken: string, chatId: string) {
    this.botToken = botToken;
    this.chatId = chatId;
  }

  setResolver(resolver: ApprovalCallbackResolver): void {
    this.resolver = resolver;
  }

  /** Attach a ChannelGateway handler for full inbound message routing.
   *  When set, non-approval messages are forwarded to the gateway instead of being ignored. */
  setGateway(handler: TelegramGatewayHandler): void {
    this.gateway = handler;
  }

  /**
   * Commands shown in the bot's menu; registered with setMyCommands when polling starts.
   * Groups get their own list when given (commands that make sense in a shared chat).
   */
  setMenuCommands(commands: { command: string; description: string }[], groupCommands?: { command: string; description: string }[]): void {
    this.menuCommands = commands;
    this.groupMenuCommands = groupCommands;
    if (this.timer) void this.registerMenuCommands(); // already polling: register now
  }

  private async registerMenuCommands(): Promise<void> {
    if (!this.menuCommands) return;
    const lists: { commands: { command: string; description: string }[]; scope?: { type: string } }[] = [{ commands: this.menuCommands }];
    if (this.groupMenuCommands) lists.push({ commands: this.groupMenuCommands, scope: { type: "all_group_chats" } });
    for (const body of lists) {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/setMyCommands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).catch((err) => { console.error(`[polpo/telegram] setMyCommands failed: ${err}`); return undefined; });
      if (res && !res.ok) console.error(`[polpo/telegram] setMyCommands failed (${res.status})`);
    }
  }

  /** Member counts of groups (getChatMemberCount), kept for a while: who is in the room matters for intent. */
  private memberCounts = new Map<string, { n: number; at: number }>();

  /** How many members a group has, bots included; undefined when Telegram does not say. */
  async memberCount(chatId: string): Promise<number | undefined> {
    const hit = this.memberCounts.get(chatId);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.n;
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/getChatMemberCount?chat_id=${encodeURIComponent(chatId)}`);
      const body = await res.json() as { ok?: boolean; result?: number };
      if (body.ok && typeof body.result === "number") {
        this.memberCounts.set(chatId, { n: body.result, at: Date.now() });
        return body.result;
      }
    } catch { /* unknown: the classifier does without */ }
    return hit?.n;
  }

  /** The bot's own id and username (getMe): needed to tell which group messages are for it. */
  async getIdentity(): Promise<TelegramIdentity | undefined> {
    if (this.identity || Date.now() - this.identityCheckedAt < 30_000) return this.identity;
    this.identityCheckedAt = Date.now();
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/getMe`);
      const body = await res.json() as { ok?: boolean; result?: { id: number; username?: string; can_read_all_group_messages?: boolean } };
      if (body.ok && body.result) {
        this.identity = { id: body.result.id, username: body.result.username, canReadAllGroupMessages: body.result.can_read_all_group_messages };
      }
    } catch { /* retried on a later group message */ }
    return this.identity;
  }

  start(intervalMs = 2000): void {
    if (this.timer) return;
    void this.registerMenuCommands();
    void this.getIdentity();
    this.timer = setInterval(() => this.poll(), intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private lastPollError: { key: string; at: number } | undefined;

  /**
   * A failed getUpdates, at most once every 10 minutes per error. 409 means another program reads this
   * bot's updates (another instance, a dev server, a webhook): Telegram gives each message to one of
   * them, so here some messages never arrive.
   */
  private reportPollError(status: number, body: string): void {
    let description = body.slice(0, 200);
    try { description = (JSON.parse(body) as { description?: string }).description ?? description; } catch { /* not JSON */ }
    const key = `${status}:${description}`;
    if (this.lastPollError?.key === key && Date.now() - this.lastPollError.at < 10 * 60_000) return;
    this.lastPollError = { key, at: Date.now() };
    const hint = status === 409
      ? " Another program reads this bot's messages (another Polpo instance, a dev server or a webhook): each message goes to only one of them, so some never reach this one. Stop the other, or give it its own bot."
      : "";
    console.error(`[polpo/telegram] getUpdates failed (${status}): ${description}.${hint}`);
  }

  private async poll(): Promise<void> {
    // A slow request must not let the next tick fetch the same updates again.
    if (this.polling) return;
    this.polling = true;
    try {
      const url = `https://api.telegram.org/bot${this.botToken}/getUpdates`;
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          offset: this.offset,
          timeout: 1,
          allowed_updates: ["callback_query", "message", "edited_message", "message_reaction", "poll_answer", "pre_checkout_query"],
        }),
      });

      if (!response.ok) {
        this.reportPollError(response.status, await response.text().catch(() => ""));
        return;
      }

      const data = await response.json() as TelegramUpdateResponse;
      if (!data.ok || !data.result) return;

      for (const update of data.result) {
        this.offset = Math.max(this.offset, update.update_id + 1);

        const query = update.callback_query;
        const msg = update.message;
        if (update.pre_checkout_query) {
          // answered at once (Telegram waits 10 seconds): only with payments on
          void this.answerPreCheckout(update.pre_checkout_query);
        } else if (update.edited_message) {
          const edited = update.edited_message;
          this.enqueue(String(edited.chat.id), () => this.handleEdited(edited));
        } else if (update.message_reaction) {
          const reaction = update.message_reaction;
          this.enqueue(String(reaction.chat.id), () => this.handleReaction(reaction));
        } else if (update.poll_answer) {
          const answer = update.poll_answer;
          this.enqueue(this.polls.get(answer.poll_id)?.chatId ?? String(answer.user?.id ?? ""), () => this.handlePollAnswer(answer));
        } else if (query) {
          this.enqueue(String(query.message?.chat?.id ?? this.chatId), () => this.handleCallback(query));
        } else if (msg) {
          // Message text is not logged: in groups it is other people's conversation.
          const msgKeys = Object.keys(msg).filter(k => !["message_id", "chat", "from", "date", "text", "entities"].includes(k));
          console.error(`[polpo/telegram] update ${update.update_id}: ${msg.chat.type ?? "chat"}${msgKeys.length ? ` keys=[${msgKeys.join(",")}]` : ""}`);
          this.enqueue(String(msg.chat.id), () => this.handleMessage(msg));
        }
      }
    } catch (err) {
      console.error(`[polpo/telegram] Poll error: ${err instanceof Error ? err.stack : String(err)}`);
    } finally {
      this.polling = false;
    }
  }

  /** Run `work` after the earlier updates of the same chat. */
  private enqueue(chatKey: string, work: () => Promise<void>): void {
    const next = (this.chatQueues.get(chatKey) ?? Promise.resolve())
      .then(work)
      .catch((err) => console.error(`[polpo/telegram] Update error: ${err instanceof Error ? err.stack : String(err)}`));
    this.chatQueues.set(chatKey, next);
    void next.finally(() => { if (this.chatQueues.get(chatKey) === next) this.chatQueues.delete(chatKey); });
  }

  private async handleCallback(query: TelegramCallbackQuery): Promise<void> {
    if (!query.data) return;

    const [action, requestId] = query.data.split(":", 2);
    if (!action || !requestId) return;

    // Answer the callback query first (removes loading spinner)
    await this.answerCallback(query.id);

    const chatId = String(query.message?.chat?.id ?? this.chatId);
    const senderId = String(query.from?.id ?? query.message?.chat?.id ?? this.chatId);
    const senderName = query.from?.first_name;
    const group: InboundGroup | undefined = query.message && isGroupChat(query.message.chat)
      ? { title: query.message.chat.title, threadId: topicOf(query.message), addressed: true }
      : undefined;
    const target: TelegramSendTarget | undefined = group ? { threadId: group.threadId } : undefined;

    // Menu buttons (e.g. agent picker) are not approvals
    if (action === "agent") {
      const reply = await this.gateway?.handleMenuCallback?.(action, requestId, chatId, senderId, senderName, group);
      if (reply) await this.sendMarkdown(chatId, reply, undefined, undefined, target);
      return;
    }

    // If gateway is available, route through it for identity tracking
    if (this.gateway) {
      // The configured chat is the owner's: buttons pressed there are trusted without pairing.
      const response = await this.gateway.handleApprovalCallback(
        action, requestId, chatId, senderId, senderName, { trusted: senderId === this.chatId, group },
      );
      if (response) await this.sendMarkdown(chatId, response, undefined, undefined, target);
      return;
    }

    // Fallback: original approval-only logic
    if (!this.resolver) return;

    if (action === "approve" || action === "always") {
      const result = action === "always" ? await this.resolver.approve(requestId, "telegram-user", "always") : await this.resolver.approve(requestId, "telegram-user");
      const msg = result.ok
        ? "✅ Approved successfully"
        : `❌ Error: ${result.error}`;
      await this.sendReply(chatId, msg);
    } else if (action === "reject") {
      this.pendingRevise.set(chatId, requestId);
      await this.sendForceReply(chatId,
        "❌ <b>Rejected — tell the agent why</b>\n\nReply with your feedback. The task will be re-executed with your notes.",
      );
    }
  }

  private async handleMessage(message: TelegramMessage): Promise<void> {
    const chatId = String(message.chat.id);
    const senderId = String(message.from?.id ?? message.chat.id);
    const senderName = message.from?.first_name;

    const text = message.text ?? message.caption;

    // ── Gateway mode: route ALL messages (text and media) through the ChannelGateway ──
    if (this.gateway) {
      if (isGroupChat(message.chat)) return this.handleGroupMessage(message);
      // a reply to a voice note, photo or file ("what does this say?") brings that media along
      const own = inboundMediaOf(message);
      const media = own.length > 0 ? own : repliedMediaOf(message);
      // a place, a contact card, a poll, a dice, a sticker: a line the agent reads, and an event
      const rich = describeTelegramRich(message);
      if (rich) this.emitEvent({ ...rich, chatId, messageId: message.message_id, from: { id: senderId, ...(senderName ? { name: senderName } : {}) } });
      const body = [rich?.text, text].filter(Boolean).join(" ");
      if (!body && media.length === 0) return;
      await this.respond(chatId, undefined, this.withNotes(chatId, body), media, senderId, senderName, String(message.message_id));
      return;
    }

    // ── Legacy mode: only handle pending rejection feedback ──
    if (!text || !this.resolver) return;

    const requestId = this.pendingRevise.get(chatId);
    if (!requestId) return;

    this.pendingRevise.delete(chatId);

    const result = await this.resolver.reject(requestId, text, "telegram-user");
    const msg = result.ok
      ? `❌ Rejected — task will retry with your feedback:\n<i>${escapeHtml(text)}</i>`
      : `❌ Error: ${result.error}`;
    await this.sendReply(chatId, msg);
  }

  /**
   * A message in a group or supergroup. Only messages addressed to the bot get an answer; the rest
   * reaches the gateway as context. Photos, voice notes and files are downloaded and described once
   * (voice notes transcribed), so they are part of that context for every agent.
   */
  private async handleGroupMessage(message: TelegramMessage): Promise<void> {
    const gateway = this.gateway!;
    const chatId = String(message.chat.id);
    const title = message.chat.title;
    const threadId = topicOf(message);

    // A group upgraded to supergroup gets a new id: carry its activation over.
    if (message.migrate_from_chat_id) {
      await gateway.handleGroupEvent?.({ kind: "migrated", chatId, fromChatId: String(message.migrate_from_chat_id), title });
      return;
    }

    // Other bots and the group's linked channel are not part of the conversation; anonymous admins are.
    const anonymousAdmin = !!message.sender_chat && message.sender_chat.id === message.chat.id;
    if (!anonymousAdmin && (message.sender_chat || message.from?.is_bot)) return;
    const senderId = anonymousAdmin ? `admin${chatId}` : String(message.from?.id ?? "");
    if (!senderId) return;
    const senderName = anonymousAdmin
      ? "Group admin"
      : [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") || message.from?.username;

    const me = await this.getIdentity();
    if (botJoined(message, me)) {
      const reply = await gateway.handleGroupEvent?.({ kind: "joined", chatId, title, senderId, senderName });
      if (reply) await this.sendMarkdown(chatId, reply, undefined, undefined, { threadId });
      return;
    }

    const { addressed, forOtherBot, text } = groupAddressing(message, me);
    if (forOtherBot) return;
    const group: InboundGroup = { title, threadId, addressed };
    const rich = describeTelegramRich(message);
    if (rich) this.emitEvent({ ...rich, chatId, ...(threadId !== undefined ? { threadId } : {}), messageId: message.message_id, from: { id: senderId, ...(senderName ? { name: senderName } : {}) } });
    // Called in a reply to someone's voice note, photo or file ("@bot what did she say?"): that media comes
    // along. A group message the bot did not receive at the time (privacy mode) is still in the reply.
    const own = inboundMediaOf(message);
    const replied = own.length === 0 && addressed ? repliedMediaOf(message) : [];
    const refs = own.length > 0 ? own : replied;
    const mediaMessageId = own.length > 0 ? message.message_id : message.reply_to_message?.message_id ?? message.message_id;
    const media = refs.length > 0 ? await this.groupMedia(chatId, mediaMessageId, refs) : undefined;
    // What the agent gets with its turn: images and files; a transcribed voice note is in the text already
    const forAgent = media && { ...media, attachments: media.attachments.filter(a => !media.transcribed.includes(a)) };
    const target = { threadId, replyTo: message.message_id };
    if (!addressed) {
      const line = [media?.text || mediaLabel(message), text].filter(Boolean).join(" ").trim();
      if (!line) return;
      // groupReplies "intent": the agent may join in, then it answers as if it had been called
      if ((text.trim() || media?.text) && gateway.joinsByIntent
        && await gateway.joinsByIntent(senderId, chatId, line, senderName, String(message.message_id), { ...group, members: await this.memberCount(chatId) })) {
        await this.respond(chatId, target, line, refs, senderId, senderName, String(message.message_id), { ...group, addressed: true }, forAgent);
        return;
      }
      await gateway.handleInboundMessage(senderId, chatId, line, senderName, String(message.message_id), [], group);
      return;
    }
    // A bare mention ("@bot") is still a call: pass it on as written.
    const body = [rich?.text, text.trim() || (refs.length === 0 ? (message.text ?? message.caption ?? "") : "")].filter(Boolean).join(" ");
    if (!body && refs.length === 0) return;
    // the media line goes into the group's transcript with the message (commands stay as written)
    const turn = media?.text && !body.startsWith("/") ? [media.text, body].filter(Boolean).join(" ") : body;
    await this.respond(chatId, target, turn, refs, senderId, senderName, String(message.message_id), group, forAgent);
  }

  /**
   * Download and describe a group message's media once: every bot of the instance in the group gets
   * the same update, the first one does the work (with its own token, file ids are per bot).
   */
  private groupMedia(chatId: string, messageId: number, refs: InboundMediaRef[]): Promise<GroupMedia> {
    const key = `${chatId}:${messageId}`;
    let pending = sharedGroupMedia.get(key);
    if (!pending) {
      pending = (async () => {
        const downloaded = await this.downloadMedia(refs);
        const described = downloaded.attachments.length > 0 && this.gateway?.describeGroupMedia
          ? await this.gateway.describeGroupMedia(chatId, String(messageId), downloaded.attachments).catch((err: unknown) => {
            console.error(`[polpo/telegram] group media: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
          })
          : undefined;
        return { ...downloaded, text: described?.text ?? "", transcribed: described?.transcribed ?? [] };
      })();
      sharedGroupMedia.set(key, pending);
      // the other bots read it within a poll or two; do not keep the bytes around
      setTimeout(() => sharedGroupMedia.delete(key), GROUP_MEDIA_TTL_MS).unref?.();
    }
    return pending;
  }

  /** Typing while the gateway works, then the reply (text, buttons, files) in the right chat and topic. */
  private async respond(
    chatId: string,
    target: TelegramSendTarget | undefined,
    text: string,
    media: InboundMediaRef[],
    senderId: string,
    senderName: string | undefined,
    messageId: string,
    group?: InboundGroup,
    /** Media already downloaded (groups); otherwise `media` is downloaded here. */
    prepared?: { attachments: InboundAttachment[]; skipped: string[] },
  ): Promise<void> {
    const gateway = this.gateway!;
    // Send typing immediately and keep refreshing every 4s until we respond
    await this.sendChatAction(chatId, "typing", target?.threadId);
    const typingInterval = setInterval(() => {
      this.sendChatAction(chatId, "typing", target?.threadId).catch(() => {});
    }, 4000);

    try {
      const { attachments, skipped } = prepared ?? await this.downloadMedia(media);
      // nothing could be downloaded (a voice note already transcribed into the text is not missing)
      if (media.length > 0 && attachments.length === 0 && skipped.length > 0) {
        await this.sendReply(chatId, escapeHtml(skipped[0] ?? "Could not download the attachment."), undefined, undefined, true, target);
        return;
      }
      const wroteVoice = media.some((ref) => ref.kind === "voice" || ref.kind === "audio");
      const turnKey = `${chatId}|${target?.threadId ?? ""}`;
      this.turnReplies.delete(turnKey);
      let response = await gateway.handleInboundMessage(senderId, chatId, text, senderName, messageId, attachments, group, wroteVoice);
      // the agent already answered here with its own messages (send_message, link buttons…): its final
      // text reports that ("I sent you the link"), it is not a second answer; its files still go
      if (response && this.turnReplies.delete(turnKey)) {
        const files = typeof response === "string" ? undefined : response.files;
        response = files?.length ? { text: "", files } : undefined;
      }
      // a reply that is a single emoji is a reaction on the message it answers (text if Telegram refuses it)
      const plain = typeof response === "string" ? response
        : response && !response.buttons && !response.forceReply && !response.files?.length ? response.text : undefined;
      const reaction = plain !== undefined ? reactionOf(plain) : undefined;
      if (reaction && await this.react(chatId, Number(messageId), reaction)) return;
      // live replies: the message being written becomes the answer when it is plain text
      if (plain !== undefined && plain.trim() && !(typeof response === "object" && response.voice)
        && await this.finalizeDraft(chatId, turnKey, plain)) return;
      await this.discardDraft(turnKey);
      if (typeof response === "string") await this.sendMarkdown(chatId, response, undefined, undefined, target);
      else if (response) {
        // a voice reply carries the text as caption when it fits; a longer one is said, not written again
        // (the same words twice would be a second answer): the text goes only when the voice fails
        const caption = response.voice ? markdownToTelegramHtml(response.text) : "";
        const fits = caption.length <= TELEGRAM_CAPTION_LIMIT;
        const voiceSent = !!response.voice && await this.sendVoice(chatId, response.voice, fits ? caption : undefined, target);
        // (a reply with buttons or a reply prompt never becomes a voice: channel-gateway withVoice)
        if (!voiceSent && (response.text.trim() || response.buttons || response.forceReply)) {
          await this.sendMarkdown(chatId, response.text, response.buttons, response.forceReply, target);
        }
        for (const file of response.files ?? []) await this.sendDocument(chatId, file.path, file.filename, target);
      }
    } finally {
      clearInterval(typingInterval);
      await this.discardDraft(`${chatId}|${target?.threadId ?? ""}`);
    }
  }

  // ─── Events: edits, reactions, votes, rich messages ───

  private eventSink?: (e: TelegramInboundEvent) => void;
  /** Where channel:telegram-event goes (the orchestrator: event bus and the channel's log). */
  setEventSink(sink: (e: TelegramInboundEvent) => void): void {
    this.eventSink = sink;
  }
  private emitEvent(e: Omit<TelegramInboundEvent, "at">): void {
    try { this.eventSink?.({ ...e, at: new Date().toISOString() }); } catch { /* a listener never breaks the chat */ }
  }

  /** Polls this bot sent (poll id → where and what), so the votes find their chat. */
  private readonly polls = new Map<string, { chatId: string; threadId?: number; question: string; options: string[] }>();
  private rememberPoll(id: string, poll: { chatId: string; threadId?: number; question: string; options: string[] }): void {
    this.polls.set(id, poll);
    if (this.polls.size > 500) this.polls.delete(this.polls.keys().next().value!);
  }

  /** What happened in a private chat since its last turn (edits, reactions, votes): told with the next message. */
  private readonly notes = new Map<string, string[]>();
  private addNote(chatId: string, line: string): void {
    const list = (this.notes.get(chatId) ?? []).concat(line).slice(-10);
    this.notes.set(chatId, list);
  }
  private withNotes(chatId: string, text: string): string {
    const list = this.notes.get(chatId);
    if (!list?.length) return text;
    this.notes.delete(chatId);
    return `[Since the last message: ${list.join("; ")}]\n\n${text}`;
  }

  /** A group's line that is context, not a call (reactions, edits, votes). */
  private async groupContext(chatId: string, threadId: number | undefined, title: string | undefined, senderId: string, senderName: string | undefined, line: string, messageId: number): Promise<void> {
    await this.gateway?.handleInboundMessage(senderId, chatId, line, senderName, `${messageId}:${Date.now()}`, [], { title, threadId, addressed: false });
  }

  /** An edited message: an event; a live location moving is only an event. */
  private async handleEdited(message: TelegramMessage): Promise<void> {
    if (message.from?.is_bot || message.sender_chat) return;
    const chatId = String(message.chat.id);
    const senderId = String(message.from?.id ?? chatId);
    const senderName = message.from?.first_name;
    const threadId = topicOf(message);
    const from = { id: senderId, ...(senderName ? { name: senderName } : {}) };
    if (message.location) {
      const rich = describeTelegramRich(message)!;
      this.emitEvent({ ...rich, chatId, ...(threadId !== undefined ? { threadId } : {}), messageId: message.message_id, from, data: { ...rich.data, update: true } });
      return;
    }
    const text = (message.text ?? message.caption ?? "").trim();
    if (!text) return;
    this.emitEvent({ kind: "edited", chatId, ...(threadId !== undefined ? { threadId } : {}), messageId: message.message_id, from, text: `[edited a message: ${text.slice(0, 500)}]`, data: { text } });
    if (!this.gateway) return;
    if (isGroupChat(message.chat)) await this.groupContext(chatId, threadId, message.chat.title, senderId, senderName, `[edited a message] ${text}`, message.message_id);
    else this.addNote(chatId, `${senderName ?? "they"} edited a message to: «${text.slice(0, 500)}»`);
  }

  /** A reaction to a message (Telegram sends them to bots in private chats, and in groups where the bot is admin). */
  private async handleReaction(r: TelegramMessageReaction): Promise<void> {
    if (!r.user || r.user.is_bot) return;
    const chatId = String(r.chat.id);
    const added = reactionEmojis(r.new_reaction).filter((e) => !reactionEmojis(r.old_reaction).includes(e));
    const removed = reactionEmojis(r.old_reaction).filter((e) => !reactionEmojis(r.new_reaction).includes(e));
    if (!added.length && !removed.length) return;
    const senderId = String(r.user.id);
    const senderName = r.user.first_name;
    const what = added.length ? `reacted ${added.join(" ")}` : `removed the reaction ${removed.join(" ")}`;
    this.emitEvent({ kind: "reaction", chatId, messageId: r.message_id, from: { id: senderId, name: senderName }, text: `[${what} to a message]`,
      data: { added, removed, reactions: reactionEmojis(r.new_reaction) } });
    if (!this.gateway || !added.length) return;
    if (isGroupChat(r.chat)) await this.groupContext(chatId, undefined, r.chat.title, senderId, senderName, `[${what} to a message]`, r.message_id);
    else this.addNote(chatId, `${senderName} ${what} to a message`);
  }

  /** A vote in a poll this bot sent (non-anonymous polls). */
  // ─── Mini Apps and Stars payments (off by default) ───

  private starsPayments = false;

  /** Payments in Stars (gateway.starsPayments): invoices go out, payment checks are accepted. */
  setStarsPayments(on: boolean): void {
    this.starsPayments = on;
  }

  get paymentsOn(): boolean {
    return this.starsPayments;
  }

  /** The menu button: a Mini App (gateway.miniApp) or, without one, the usual command list. */
  async setMiniApp(app: { text: string; url: string } | undefined): Promise<boolean> {
    const menu_button = app ? { type: "web_app", text: app.text, web_app: { url: app.url } } : { type: "commands" };
    const r = await this.api("setChatMenuButton", { menu_button });
    if (!r.ok) console.error(`[polpo/telegram] menu button: ${r.description ?? "refused"}`);
    return r.ok;
  }

  private async answerPreCheckout(q: TelegramPreCheckoutQuery): Promise<void> {
    const ok = this.starsPayments && q.currency === "XTR";
    await this.api("answerPreCheckoutQuery", { pre_checkout_query_id: q.id, ok, ...(ok ? {} : { error_message: "Payments are not active for this bot." }) });
  }

  private topicIcons?: Map<string, string>;

  /** A topic icon by its emoji: Telegram allows only its own set (getForumTopicIconStickers), read once. */
  private async topicIcon(emoji: string): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
    if (!this.topicIcons?.size) {
      const r = await this.api("getForumTopicIconStickers", {});
      if (!r.ok) return { ok: false, error: r.description ?? "Telegram did not give its topic icons" };
      const stickers = (r.result ?? []) as Array<{ emoji?: string; custom_emoji_id?: string }>;
      this.topicIcons = new Map(stickers.filter((s) => s.emoji && s.custom_emoji_id).map((s) => [s.emoji!.replace(/\uFE0F/g, ""), s.custom_emoji_id!]));
    }
    const id = this.topicIcons.get(emoji.trim().replace(/\uFE0F/g, ""));
    return id ? { ok: true, id } : { ok: false, error: `${emoji} is not one of Telegram's topic icons: ${[...this.topicIcons.keys()].join(" ")}` };
  }

  /**
   * Manage what is already in a chat: edit or delete one of this bot's messages, pin or unpin,
   * create, rename, close, reopen or delete a forum topic. `topic` is set for topic_create.
   */
  async manage(chatId: string, a: TelegramManageAction): Promise<{ ok: true; topic?: number } | { ok: false; error: string }> {
    const chat = { chat_id: chatId };
    const call = async (method: string, body: Record<string, unknown>, what: string) => {
      const r = await this.api(method, { ...chat, ...body });
      return r.ok ? { ok: true as const, result: r.result } : { ok: false as const, error: r.description ?? `Telegram refused to ${what}` };
    };
    let r: { ok: true; result?: unknown } | { ok: false; error: string };
    switch (a.action) {
      case "edit": r = await call("editMessageText", { message_id: a.messageId, text: markdownToTelegramHtml(a.text), parse_mode: "HTML" }, "edit the message"); break;
      case "delete": r = await call("deleteMessage", { message_id: a.messageId }, "delete the message"); break;
      case "pin": r = await call("pinChatMessage", { message_id: a.messageId, ...(a.silent ? { disable_notification: true } : {}) }, "pin the message"); break;
      case "unpin": r = await call("unpinChatMessage", a.messageId ? { message_id: a.messageId } : {}, "unpin"); break;
      case "topic_create": {
        const icon = a.icon ? await this.topicIcon(a.icon) : undefined;
        if (icon && !icon.ok) return icon;
        r = await call("createForumTopic", { name: a.name, ...(a.iconColor ? { icon_color: a.iconColor } : {}), ...(icon?.ok ? { icon_custom_emoji_id: icon.id } : {}) }, "create the topic");
        if (!r.ok) return r;
        const topic = (r.result as { message_thread_id?: number } | undefined)?.message_thread_id;
        return { ok: true, ...(topic !== undefined ? { topic } : {}) };
      }
      case "topic_rename": r = await call("editForumTopic", { message_thread_id: a.topic, name: a.name }, "rename the topic"); break;
      case "topic_icon": {
        const icon = await this.topicIcon(a.icon);
        if (!icon.ok) return icon;
        r = await call("editForumTopic", { message_thread_id: a.topic, icon_custom_emoji_id: icon.id }, "change the topic's icon");
        break;
      }
      case "topic_close": r = await call("closeForumTopic", { message_thread_id: a.topic }, "close the topic"); break;
      case "topic_reopen": r = await call("reopenForumTopic", { message_thread_id: a.topic }, "reopen the topic"); break;
      case "topic_delete": r = await call("deleteForumTopic", { message_thread_id: a.topic }, "delete the topic"); break;
    }
    return r.ok ? { ok: true } : r;
  }

  /** Give back a Stars payment (the person's Telegram id and the payment's charge id, from the payment event). */
  async refundStars(userId: string, chargeId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const r = await this.api("refundStarPayment", { user_id: Number(userId), telegram_payment_charge_id: chargeId });
    return r.ok ? { ok: true } : { ok: false, error: r.description ?? "Telegram refused the refund" };
  }

  private async handlePollAnswer(a: TelegramPollAnswer): Promise<void> {
    if (!a.user || a.user.is_bot) return;
    const poll = this.polls.get(a.poll_id);
    const chatId = poll?.chatId ?? String(a.user.id);
    const choices = poll ? a.option_ids.map((i) => poll.options[i]).filter((x): x is string => !!x) : a.option_ids.map(String);
    const senderId = String(a.user.id);
    const senderName = a.user.first_name;
    const line = choices.length
      ? `voted «${choices.join("», «")}»${poll ? ` in the poll «${poll.question}»` : ""}`
      : `withdrew the vote${poll ? ` in the poll «${poll.question}»` : ""}`;
    this.emitEvent({ kind: "poll_answer", chatId, ...(poll?.threadId !== undefined ? { threadId: poll.threadId } : {}), from: { id: senderId, name: senderName }, text: `[${line}]`,
      data: { pollId: a.poll_id, optionIds: a.option_ids, choices, ...(poll ? { question: poll.question } : {}) } });
    if (!this.gateway || !poll) return;
    if (chatId === senderId) this.addNote(chatId, `${senderName} ${line}`);
    else await this.groupContext(chatId, poll.threadId, undefined, senderId, senderName, `[${line}]`, 0);
  }

  /** Chats whose agent answered with its own messages during the running turn (chatId|threadId). */
  private readonly turnReplies = new Set<string>();

  /** The agent answered this chat with its own tools (send_message, telegram_send_buttons…): its final text is not sent again. */
  noteTurnReply(chatId: string, threadId?: number): void {
    this.turnReplies.add(`${chatId}|${threadId ?? ""}`);
  }

  /**
   * A rich message (media, album, place, contact, poll, link buttons, dice). `files`: the workspace
   * files it names, already read. Returns the sent message ids, or the reason Telegram refused it.
   */
  async sendRich(chatId: string, message: TelegramOutbound, files?: Map<string, TelegramUpload>, target?: TelegramSendTarget): Promise<{ ok: true; ids: number[] } | { ok: false; error: string }> {
    if (message.type === "invoice" && !this.starsPayments) return { ok: false, error: "Stars payments are off for this bot (turn on starsPayments in the channel's settings)" };
    let call;
    try {
      call = telegramCall(chatId, message, files, target);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/${call.method}`, call.form
        ? { method: "POST", body: call.form }
        : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(call.json) });
      const data = await res.json().catch(() => null) as { ok?: boolean; result?: unknown; description?: string } | null;
      if (data?.ok) {
        const poll = (data.result as { poll?: { id?: string } } | undefined)?.poll;
        if (message.type === "poll" && poll?.id) this.rememberPoll(poll.id, { chatId, ...(target?.threadId !== undefined ? { threadId: target.threadId } : {}), question: message.question, options: message.options });
        return { ok: true, ids: sentIds(data.result) };
      }
      return { ok: false, error: data?.description ?? `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** A voice message (Ogg/Opus, MP3 or M4A), with an HTML caption; false when Telegram refuses it. */
  async sendVoice(chatId: string, voice: { data: Buffer; mimeType: string; filename: string }, captionHtml?: string, target?: TelegramSendTarget): Promise<boolean> {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("voice", new Blob([new Uint8Array(voice.data)], { type: voice.mimeType }), voice.filename);
    if (captionHtml) {
      form.append("caption", captionHtml);
      form.append("parse_mode", "HTML");
    }
    if (target?.threadId !== undefined) form.append("message_thread_id", String(target.threadId));
    if (target?.replyTo !== undefined) form.append("reply_parameters", JSON.stringify({ message_id: target.replyTo, allow_sending_without_reply: true }));
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/sendVoice`, { method: "POST", body: form });
      const data = await res.json() as { ok?: boolean; description?: string };
      if (!data.ok) console.warn(`[polpo/telegram] sendVoice refused: ${data.description ?? res.status}`);
      return !!data.ok;
    } catch (err) {
      console.warn(`[polpo/telegram] sendVoice failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** React to a message with an emoji; false when Telegram refuses it (reactions off in the chat, emoji not allowed). */
  async react(chatId: string, messageId: number, emoji: string): Promise<boolean> {
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/setMessageReaction`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId, reaction: [{ type: "emoji", emoji }] }),
      });
      const data = await res.json() as { ok?: boolean; description?: string };
      if (!data.ok) console.warn(`[polpo/telegram] reaction ${emoji} refused: ${data.description ?? res.status}`);
      return !!data.ok;
    } catch (err) {
      console.warn(`[polpo/telegram] reaction failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Download inbound media via getFile. Oversized or failed files are reported, not thrown. */
  private async downloadMedia(media: InboundMediaRef[]): Promise<{ attachments: InboundAttachment[]; skipped: string[] }> {
    const attachments: InboundAttachment[] = [];
    const skipped: string[] = [];
    for (const ref of media) {
      if ((ref.fileSize ?? 0) > TELEGRAM_MAX_DOWNLOAD_BYTES) {
        skipped.push(`${ref.filename} is too large (Telegram bots can receive up to 20 MB).`);
        continue;
      }
      try {
        const info = await fetch(`https://api.telegram.org/bot${this.botToken}/getFile?file_id=${encodeURIComponent(ref.fileId)}`)
          .then(r => r.json()) as { ok: boolean; result?: { file_path?: string } };
        if (!info.ok || !info.result?.file_path) throw new Error("getFile failed");
        const res = await fetch(`https://api.telegram.org/file/bot${this.botToken}/${info.result.file_path}`);
        if (!res.ok) throw new Error(`download failed (${res.status})`);
        attachments.push({ kind: ref.kind, filename: ref.filename, mimeType: ref.mimeType, data: Buffer.from(await res.arrayBuffer()) });
      } catch (err) {
        console.error(`[polpo/telegram] media download error (${ref.kind}): ${err instanceof Error ? err.message : String(err)}`);
        skipped.push(`Could not download ${ref.filename}.`);
      }
    }
    return { attachments, skipped };
  }

  private async answerCallback(callbackQueryId: string): Promise<void> {
    const url = `https://api.telegram.org/bot${this.botToken}/answerCallbackQuery`;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackQueryId }),
    }).catch(() => {});
  }

  /** Send typing indicator to a chat (and topic). */
  async sendTyping(chatId: string, target?: TelegramSendTarget): Promise<void> {
    await this.sendChatAction(chatId, "typing", target?.threadId);
  }

  /** Send a partial response as a separate message (for multi-turn tool loops). */
  async sendPartial(chatId: string, text: string, target?: TelegramSendTarget): Promise<void> {
    // a live draft of this text becomes the message; the next part starts a new draft
    // (tool progress lines are other messages: the draft goes on)
    const key = `${chatId}|${target?.threadId ?? ""}`;
    const draft = this.drafts.get(key);
    if (draft && draft.text.trim() === text.trim() && await this.finalizeDraft(chatId, key, text)) return;
    await this.sendMarkdown(chatId, text, undefined, undefined, target);
  }

  // ─── Live replies: one message updated while the answer is written ───

  private readonly drafts = new Map<string, LiveDraft>();

  /** The answer so far (gateway.liveReplies): shown in one message, updated about every second. */
  liveText(chatId: string, text: string, target?: TelegramSendTarget): void {
    const key = `${chatId}|${target?.threadId ?? ""}`;
    let d = this.drafts.get(key);
    if (!d) {
      d = { chatId, target, text: "", shown: "", last: 0 };
      this.drafts.set(key, d);
    }
    if (d.closed) return;
    d.text = text;
    if (d.timer || d.busy) return;
    const wait = Math.max(0, LIVE_EDIT_MS - (Date.now() - d.last));
    d.timer = setTimeout(() => { d!.timer = undefined; d!.busy = this.flushDraft(d!); }, wait);
    d.timer.unref?.();
  }

  private async flushDraft(d: LiveDraft): Promise<void> {
    try {
      const body = d.text.trim();
      if (d.closed || body.length < LIVE_MIN_CHARS || body === d.shown) return;
      // plain text while it grows (half-written Markdown is not valid HTML), with a cursor
      const preview = (body.length > 4000 ? body.slice(0, 4000) + "…" : body) + " ▍";
      if (d.id === undefined) {
        const r = await this.api("sendMessage", {
          chat_id: d.chatId, text: preview, ...(d.target?.threadId !== undefined ? { message_thread_id: d.target.threadId } : {}),
          ...(d.target?.replyTo !== undefined ? { reply_parameters: { message_id: d.target.replyTo, allow_sending_without_reply: true } } : {}),
        });
        if (r.ok) d.id = (r.result as { message_id?: number }).message_id;
      } else {
        await this.api("editMessageText", { chat_id: d.chatId, message_id: d.id, text: preview });
      }
      d.shown = body;
      d.last = Date.now();
    } finally {
      d.busy = undefined;
      // more text arrived while sending: show it at the next tick
      if (!d.closed && d.text.trim() !== d.shown && !d.timer) this.liveText(d.chatId, d.text, d.target);
    }
  }

  /** Stop updating a draft; returns its message id (undefined: nothing was shown). */
  private async takeDraft(key: string): Promise<number | undefined> {
    const d = this.drafts.get(key);
    if (!d) return undefined;
    d.closed = true;
    if (d.timer) clearTimeout(d.timer);
    await d.busy;
    this.drafts.delete(key);
    return d.id;
  }

  /** The draft becomes the final text (formatted); false when there was none or it does not fit. */
  private async finalizeDraft(chatId: string, key: string, markdown: string): Promise<boolean> {
    const id = await this.takeDraft(key);
    if (id === undefined) return false;
    const html = markdownToTelegramHtml(markdown);
    if (html.length <= 4096) {
      if ((await this.api("editMessageText", { chat_id: chatId, message_id: id, text: html, parse_mode: "HTML" })).ok) return true;
      if (markdown.length <= 4096 && (await this.api("editMessageText", { chat_id: chatId, message_id: id, text: markdown })).ok) return true;
    }
    await this.api("deleteMessage", { chat_id: chatId, message_id: id });
    return false;
  }

  /** The answer is not plain text (voice, buttons, files) or there is none: the draft goes away. */
  private async discardDraft(key: string): Promise<void> {
    const d = this.drafts.get(key);
    const id = await this.takeDraft(key);
    if (id !== undefined && d) await this.api("deleteMessage", { chat_id: d.chatId, message_id: id });
  }

  /** One Bot API call; never throws. */
  private async api(method: string, body: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; description?: string }> {
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null) as { ok?: boolean; result?: unknown; description?: string } | null;
      return { ok: !!data?.ok, result: data?.result, ...(data?.description ? { description: data.description } : {}) };
    } catch (err) {
      return { ok: false, description: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Upload a local file as a document; failures are reported to the chat instead of being lost. */
  async sendDocument(chatId: string, path: string, filename: string, target?: TelegramSendTarget): Promise<boolean> {
    try {
      const { readFile, stat } = await import("node:fs/promises");
      const size = (await stat(path)).size;
      if (size > TELEGRAM_MAX_UPLOAD_BYTES) {
        await this.sendReply(chatId, `${escapeHtml(filename)} is too large to send on Telegram (max 50 MB).`, undefined, undefined, true, target);
        return false;
      }
      const form = new FormData();
      form.append("chat_id", chatId);
      if (target?.threadId !== undefined) form.append("message_thread_id", String(target.threadId));
      form.append("document", new Blob([new Uint8Array(await readFile(path))]), filename);
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/sendDocument`, { method: "POST", body: form });
      if (res.ok) return true;
      const body = await res.json().catch(() => null) as { description?: string } | null;
      console.error(`[polpo/telegram] sendDocument rejected (${res.status}): ${body?.description ?? ""}`);
    } catch (err) {
      console.error(`[polpo/telegram] sendDocument failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await this.sendReply(chatId, `Could not send ${escapeHtml(filename)}.`, undefined, undefined, true, target);
    return false;
  }

  /**
   * Send Markdown as one or more HTML messages (Telegram's 4096-char limit).
   * Markup (buttons / reply prompt) goes on the last message. If Telegram
   * rejects the HTML, the chunk is resent as plain text instead of being lost.
   * In a group the first message quotes the one it answers (target.replyTo), in its topic.
   * Returns false when Telegram refused a chunk (e.g. the bot is not in that chat).
   */
  async sendMarkdown(
    chatId: string,
    markdown: string,
    buttons?: { text: string; data: string }[][],
    forceReply?: { placeholder?: string },
    target?: TelegramSendTarget,
  ): Promise<boolean> {
    const chunks = splitMarkdown(markdown);
    for (let i = 0; i < chunks.length; i++) {
      const last = i === chunks.length - 1;
      const where = i === 0 ? target : target && { threadId: target.threadId };
      const sent = await this.sendReply(chatId, markdownToTelegramHtml(chunks[i]), last ? buttons : undefined, last ? forceReply : undefined, true, where);
      if (!sent && !await this.sendReply(chatId, chunks[i], last ? buttons : undefined, last ? forceReply : undefined, false, where)) return false;
    }
    return true;
  }

  private async sendChatAction(chatId: string, action: "typing" | "upload_photo" | "upload_document" = "typing", threadId?: number): Promise<void> {
    const url = `https://api.telegram.org/bot${this.botToken}/sendChatAction`;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action, ...(threadId !== undefined ? { message_thread_id: threadId } : {}) }),
    }).catch(() => {});
  }

  /** Send one message; returns false when Telegram rejects it (e.g. invalid HTML). */
  private async sendReply(
    chatId: string,
    text: string,
    buttons?: { text: string; data: string }[][],
    forceReply?: { placeholder?: string },
    html = true,
    target?: TelegramSendTarget,
  ): Promise<boolean> {
    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        ...(html ? { parse_mode: "HTML" } : {}),
        ...(target?.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
        ...(target?.replyTo !== undefined ? { reply_parameters: { message_id: target.replyTo, allow_sending_without_reply: true } } : {}),
        ...(buttons ? { reply_markup: { inline_keyboard: buttons.map(row => row.map(b => ({ text: b.text, callback_data: b.data }))) } } : {}),
        // selective: in a group, only the person being answered gets the reply prompt.
        ...(forceReply ? { reply_markup: { force_reply: true, ...(target?.replyTo !== undefined ? { selective: true } : {}), ...(forceReply.placeholder ? { input_field_placeholder: forceReply.placeholder } : {}) } } : {}),
      }),
    }).catch((err) => {
      console.error(`[polpo/telegram] sendMessage failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    });
    if (!res) return false;
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { description?: string } | null;
      console.error(`[polpo/telegram] sendMessage rejected (${res.status}): ${body?.description ?? ""}`);
      return false;
    }
    return true;
  }

  /** Send a message with ForceReply — opens the reply input automatically in the Telegram client. */
  private async sendForceReply(chatId: string, text: string): Promise<void> {
    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        reply_markup: {
          force_reply: true,
          selective: true,
          input_field_placeholder: "Describe what needs to change...",
        },
      }),
    }).catch(() => {});
  }
}

/**
 * Gateway handler interface — bridges TelegramCallbackPoller to ChannelGateway.
 * This decouples the Telegram polling logic from the gateway routing logic.
 */
export interface TelegramGatewayHandler {
  handleInboundMessage(
    senderId: string,
    chatId: string,
    text: string,
    senderName?: string,
    messageId?: string,
    attachments?: InboundAttachment[],
    /** Set for group messages; unaddressed ones are context only. */
    group?: InboundGroup,
    /** The person wrote with a voice message. */
    voice?: boolean,
  ): Promise<string | TelegramReply | undefined>;

  /**
   * A group message nobody addressed: should this bot answer it anyway (groupReplies "intent")?
   * Asked before the message is kept as context.
   */
  joinsByIntent?(senderId: string, chatId: string, text: string, senderName: string | undefined, messageId: string, group: InboundGroup): Promise<boolean>;

  /** Non-approval inline buttons (e.g. "agent:<name>"). */
  handleMenuCallback?(action: string, value: string, chatId: string, senderId: string, senderName?: string, group?: InboundGroup): Promise<string | undefined>;

  handleApprovalCallback(
    action: string,
    requestId: string,
    chatId: string,
    senderId: string,
    senderName?: string,
    /** trusted: pressed in the channel's own (owner) chat. */
    opts?: { trusted?: boolean; group?: InboundGroup },
  ): Promise<string | undefined>;

  /** The bot joined a group, or a group became a supergroup. Returns a message for the group. */
  handleGroupEvent?(event: TelegramGroupEvent): Promise<string | undefined>;

  /** A group message's photo, voice note or file in one transcript line (voice notes transcribed). */
  describeGroupMedia?(chatId: string, messageId: string, attachments: InboundAttachment[]): Promise<{ text: string; transcribed: InboundAttachment[] }>;
}

/** Where a message goes inside a chat: a forum topic, as a reply to a message. */
export interface TelegramSendTarget {
  threadId?: number;
  replyTo?: number;
}

// ─── Types for callback resolver ───────────

export interface ApprovalCallbackResult {
  ok: boolean;
  error?: string;
}

export interface ApprovalCallbackResolver {
  /** `answer`: an agent's action (kind "action") — once, or always for this tool. */
  approve(requestId: string, resolvedBy: string, answer?: "once" | "always"): Promise<ApprovalCallbackResult>;
  reject(requestId: string, feedback: string, resolvedBy: string): Promise<ApprovalCallbackResult>;
}

// ─── Telegram API types ────────────────────

interface TelegramUpdateResponse {
  ok: boolean;
  result?: TelegramUpdate[];
}

interface TelegramUpdate {
  update_id: number;
  callback_query?: TelegramCallbackQuery;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  message_reaction?: TelegramMessageReaction;
  poll_answer?: TelegramPollAnswer;
  pre_checkout_query?: TelegramPreCheckoutQuery;
}

export interface TelegramPreCheckoutQuery {
  id: string;
  from: TelegramUser;
  currency: string;
  total_amount: number;
  invoice_payload: string;
}

type TelegramReactionType = { type: string; emoji?: string; custom_emoji_id?: string };

export interface TelegramMessageReaction {
  chat: { id: number; type?: TelegramChatType; title?: string };
  message_id: number;
  user?: TelegramUser;
  old_reaction: TelegramReactionType[];
  new_reaction: TelegramReactionType[];
}

export interface TelegramPollAnswer {
  poll_id: string;
  user?: TelegramUser;
  option_ids: number[];
}

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

interface TelegramCallbackQuery {
  id: string;
  data?: string;
  message?: TelegramMessage;
  from?: TelegramUser;
}

export interface TelegramFile {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  duration?: number;
  mime_type?: string;
}

export interface TelegramEntity {
  type: string;
  offset: number;
  length: number;
  user?: TelegramUser;
}

export interface TelegramMessage extends TelegramRichFields {
  message_id: number;
  /** Set on edited messages. */
  edit_date?: number;
  chat: { id: number; type?: TelegramChatType; title?: string };
  from?: TelegramUser;
  /** Anonymous group admin (the group itself) or a linked channel. */
  sender_chat?: { id: number; title?: string };
  /** Forum topic, when is_topic_message is set. */
  message_thread_id?: number;
  is_topic_message?: boolean;
  text?: string;
  entities?: TelegramEntity[];
  caption_entities?: TelegramEntity[];
  reply_to_message?: TelegramMessage;
  /** Service message opening a forum topic. */
  forum_topic_created?: unknown;
  new_chat_members?: TelegramUser[];
  group_chat_created?: boolean;
  supergroup_chat_created?: boolean;
  /** In the new supergroup: the id the group had before. */
  migrate_from_chat_id?: number;
  /** File attachment (document). */
  document?: TelegramFile & { file_name?: string };
  /** Photo sizes, smallest first. */
  photo?: TelegramFile[];
  voice?: TelegramFile;
  audio?: TelegramFile & { file_name?: string };
  video?: TelegramFile & { file_name?: string };
  video_note?: TelegramFile;
  /** Caption text (on media messages) */
  caption?: string;
}

/** Bot API getFile only serves files up to 20 MB. */
const TELEGRAM_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

// ─── Utility functions ─────────────────────

/** Escape HTML special characters for Telegram HTML parse mode. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Convert Markdown to Telegram HTML (see telegram-format.ts). */
const markdownToHtml = markdownToTelegramHtml;

function resolveEnvVar(value: string): string {
  if (value.startsWith("${") && value.endsWith("}")) {
    const envKey = value.slice(2, -1);
    return process.env[envKey] ?? "";
  }
  return value;
}

// ─── Replies with inline buttons ───────────

export interface TelegramReply {
  text: string;
  buttons?: { text: string; data: string }[][];
  forceReply?: { placeholder?: string };
  /** Local files sent as documents after the text. */
  files?: { path: string; filename: string }[];
  /** The reply spoken: sent as a voice message, the text as its caption. */
  voice?: { data: Buffer; mimeType: string; filename: string };
}

/** A live reply being written: one message, edited as the text grows. */
interface LiveDraft {
  chatId: string;
  target?: TelegramSendTarget;
  id?: number;
  text: string;
  shown: string;
  last: number;
  timer?: ReturnType<typeof setTimeout>;
  busy?: Promise<void>;
  closed?: boolean;
}
/** Telegram allows about one edit a second per chat. */
const LIVE_EDIT_MS = 1100;
/** A draft starts once there is something to read. */
const LIVE_MIN_CHARS = 12;

/** Bot API limit for media captions (characters). */
const TELEGRAM_CAPTION_LIMIT = 1024;

/** Bot API sendDocument upload limit. */
const TELEGRAM_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

// ─── Inbound media ─────────────────────────

/** A file received from a channel, downloaded and ready to attach to a chat turn. */
export interface InboundAttachment {
  kind: "photo" | "document" | "voice" | "audio" | "video";
  filename: string;
  mimeType: string;
  data: Buffer;
}

/** A group message's media, downloaded and described once for all the bots of the instance. */
interface GroupMedia {
  attachments: InboundAttachment[];
  skipped: string[];
  /** One transcript line ("[photo: …]", "[voice message, transcribed: …]"), empty if not described. */
  text: string;
  transcribed: InboundAttachment[];
}
const sharedGroupMedia = new Map<string, Promise<GroupMedia>>();
const GROUP_MEDIA_TTL_MS = 60_000;

interface InboundMediaRef {
  kind: InboundAttachment["kind"];
  fileId: string;
  fileSize?: number;
  filename: string;
  mimeType: string;
}

/** The media of the message this one replies to (not a bot's own: its voice replies are its own words). */
export function repliedMediaOf(message: TelegramMessage): InboundMediaRef[] {
  const replied = message.reply_to_message;
  if (!replied || replied.from?.is_bot) return [];
  return inboundMediaOf(replied);
}

/** Media carried by a Telegram message (largest photo size only). */
export function inboundMediaOf(message: TelegramMessage): InboundMediaRef[] {
  const refs: InboundMediaRef[] = [];
  const photo = message.photo?.[message.photo.length - 1];
  if (photo) refs.push({ kind: "photo", fileId: photo.file_id, fileSize: photo.file_size, filename: "photo.jpg", mimeType: "image/jpeg" });
  if (message.document) {
    const d = message.document;
    refs.push({ kind: "document", fileId: d.file_id, fileSize: d.file_size, filename: d.file_name ?? "file", mimeType: d.mime_type ?? "application/octet-stream" });
  }
  if (message.voice) {
    refs.push({ kind: "voice", fileId: message.voice.file_id, fileSize: message.voice.file_size, filename: "voice.ogg", mimeType: message.voice.mime_type ?? "audio/ogg" });
  }
  if (message.audio) {
    const a = message.audio;
    refs.push({ kind: "audio", fileId: a.file_id, fileSize: a.file_size, filename: a.file_name ?? "audio.mp3", mimeType: a.mime_type ?? "audio/mpeg" });
  }
  const video = message.video ?? message.video_note;
  if (video) {
    refs.push({ kind: "video", fileId: video.file_id, fileSize: video.file_size, filename: (video as { file_name?: string }).file_name ?? "video.mp4", mimeType: video.mime_type ?? "video/mp4" });
  }
  return refs;
}

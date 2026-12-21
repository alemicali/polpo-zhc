/**
 * Channels: where the instance talks to people (notification channels, Telegram bots and the chats
 * they reach, WhatsApp, email, Slack, WhatsApp Business, webhooks, push), sending a message or a file
 * now, the notification history and the notification rules. The
 * vault: which credentials each agent has (names and metadata, never values).
 *
 * Secrets never pass through here: bot tokens, SMTP passwords and API keys are entered in the
 * dashboard (setup_url). Changing the notification rules needs polpo:admin; sending a message (or a
 * test) polpo:messages, and confirm: true; the vault, reads too, polpo:vault.
 */
import { z } from "zod";
import {
  BAD_CURSOR, DESTRUCTIVE, READ, UPDATE, apiError, apiGet, apiSend, confirmParam, cursorParam, dashboardLink, enc, fail, limitParam, looseObject, ok,
  page, pageOutput, qs, short,
  type McpDeps, type Register,
} from "./kit.js";
import { unknownAgents } from "./tasks.js";

type Rule = { id: string; name?: string; events: string[]; channels: string[]; severity?: string; template?: string; cooldownMs?: number };

const channelItem = z.object({ name: z.string(), type: z.string() });
/** Every channel polpo_message_send can send on. */
const SEND_CHANNELS = ["telegram", "whatsapp", "email", "slack", "whatsapp-business", "webhook", "push", "expo-push"] as const;
/** The ones sent through the notification router (POST /notifications/send), by configured channel name. */
const ROUTER_CHANNELS = ["slack", "whatsapp-business", "webhook", "push", "expo-push"] as const;
const ruleItem = z.object({ id: z.string(), name: z.string().optional(), events: z.array(z.string()), channels: z.array(z.string()), severity: z.string().optional() });

export function registerChannelTools(tool: Register, deps: McpDeps): void {
  const setupUrl = () => dashboardLink(deps, "/config?section=channels");

  tool("channels", "polpo_channels_list", {
    title: "List channels",
    description: "Where the instance reaches people: notification channels (Telegram, Slack, email, webhooks…; name and type only, never their tokens), "
      + "notification rules, the Telegram bots and the groups, topics and people they can write to, WhatsApp profiles and whether they are signed in, "
      + "Slack apps and their Socket Mode connection. "
      + "Use a chat's id or name as `to` in polpo_message_send.",
    inputSchema: {},
    outputSchema: {
      channels: z.array(channelItem), rules: z.array(ruleItem),
      telegram: z.object({ bots: z.array(z.object({ key: z.string(), agent: z.string().optional() })), chats: z.array(z.object({ id: z.string(), kind: z.string(), name: z.string() })) }),
      whatsapp: z.array(z.object({ profile: z.string(), status: z.string() })),
      slack: z.array(z.object({ channel: z.string(), state: z.string(), inbound: z.boolean() })),
      browser: z.object({ enabled: z.boolean(), browsers: z.number(), events: z.array(z.string()) }),
      setup_url: z.string(),
    },
    annotations: READ,
  }, async () => {
    const [cfg, tg, wa, push] = await Promise.all([apiGet(deps, "/config"), apiGet(deps, "/telegram/chats"), apiGet(deps, "/whatsapp/profiles"), apiGet(deps, "/push/status")]);
    if (!cfg.ok) return apiError(cfg, "Reading the channels");
    const n = (cfg.data as { settings?: { notifications?: { channels?: Record<string, { type?: string }>; rules?: Rule[] } } })?.settings?.notifications;
    // the Slack apps' connection, only when there is one (each call counts against the API's rate limit)
    const sl = Object.values(n?.channels ?? {}).some((c) => c?.type === "slack") ? await apiGet(deps, "/slack") : undefined;
    const channels = Object.entries(n?.channels ?? {}).map(([name, c]) => ({ name, type: c?.type ?? "unknown" }));
    const rules = (n?.rules ?? []).map((r) => ({ id: r.id, ...(r.name ? { name: r.name } : {}), events: r.events ?? [], channels: r.channels ?? [], ...(r.severity ? { severity: r.severity } : {}) }));
    const tgd = (tg.ok ? tg.data : {}) as { bots?: Array<{ key: string; agent?: string }>; chats?: Array<{ id: string; kind: string; name: string }> };
    const telegram = {
      bots: (tgd.bots ?? []).map((b) => ({ key: b.key, ...(b.agent ? { agent: b.agent } : {}) })),
      chats: (tgd.chats ?? []).map((c) => ({ id: c.id, kind: c.kind, name: c.name })),
    };
    const whatsapp = ((wa.ok ? (wa.data as { profiles?: Array<{ profileDir: string; status: string }> })?.profiles : []) ?? []).map((p) => ({ profile: p.profileDir, status: p.status }));
    const slack = ((sl?.ok ? (sl.data as { channels?: Array<{ channel: string; state: string; inbound: boolean }> })?.channels : []) ?? []).map((s) => ({ channel: s.channel, state: s.state, inbound: s.inbound }));
    const pd = (push.ok ? push.data : {}) as { subscriptions?: number; builtin?: { enabled?: boolean; events?: string[] } };
    const browser = { enabled: pd.builtin?.enabled !== false, browsers: pd.subscriptions ?? 0, events: pd.builtin?.events ?? [] };
    const text = [
      `notification channels: ${channels.map((c) => `${c.name} (${c.type})`).join(", ") || "none"}`,
      `browser notifications (built in, what waits for a person; test with polpo_channel_test name "browser"): ${browser.enabled ? "on" : "off"}, ${browser.browsers} browser(s) subscribed`,
      `rules: ${rules.map((r) => `${r.name ?? r.id} [${r.events.join(", ")} → ${r.channels.join(", ")}]`).join("; ") || "none"}`,
      `Telegram bots: ${telegram.bots.map((b) => `${b.key}${b.agent ? ` (as ${b.agent})` : " (as Polpo)"}`).join(", ") || "none"}`,
      ...(telegram.chats.length ? ["Telegram chats:", ...telegram.chats.slice(0, 50).map((c) => `- ${c.id} (${c.kind}) ${c.name}`)] : []),
      `WhatsApp: ${whatsapp.map((w) => `${w.profile} (${w.status})`).join(", ") || "not set up"}`,
      ...(slack.length ? [`Slack: ${slack.map((s) => `${s.channel} (${s.inbound ? s.state : "notifications only"})`).join(", ")}`] : []),
      `To set up a channel: polpo_channel_save (its tokens and keys: ${setupUrl()})`,
    ].join("\n");
    return ok(text, { channels, rules, telegram, whatsapp, slack, browser, setup_url: setupUrl() });
  });

  tool("channels", "polpo_channel_test", {
    title: "Test a notification channel",
    description: "Send a test notification on a channel (polpo_channels_list) and say whether it arrived; name \"browser\" tests the built-in browser notifications.",
    inputSchema: { name: z.string().min(1).describe("The channel's name, or \"browser\"") },
    outputSchema: { name: z.string(), success: z.boolean(), error: z.string().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    scope: "polpo:messages",
  }, async ({ name }) => {
    if (name === "browser") {
      // the built-in browser notifications: a test to every subscribed browser
      const t = await apiSend(deps, "POST", "/push/test", {});
      if (!t.ok) return ok(`The browser test was not sent: ${t.error ?? "error"}. A person turns browser notifications on in the dashboard (Notifications).`, { name, success: false, error: t.error ?? "error" });
      return ok("A test notification was sent to the subscribed browsers (a click opens the approvals).", { name, success: true });
    }
    const r = await apiSend(deps, "POST", `/config/channels/${enc(name)}/test`);
    if (!r.ok) return r.status === 404 ? fail(`There is no channel "${name}" running. List them with polpo_channels_list; set one up with polpo_channel_save (its secrets: ${setupUrl()}).`) : apiError(r, `Testing channel ${name}`);
    const d = r.data as { success?: boolean; error?: string };
    // the link opens this channel's sheet (?channel=)
    const channelUrl = dashboardLink(deps, `/config?section=channels&channel=${enc(name)}`);
    return ok(d.success ? `The test on ${name} was sent.` : `The test on ${name} failed: ${d.error ?? "unknown error"}. Check the channel in the dashboard (${channelUrl}).`,
      { name, success: !!d.success, ...(d.error ? { error: d.error } : {}) });
  });

  tool("channels", "polpo_message_send", {
    title: "Send a message",
    description: "Send a message now, as Polpo or an agent, on any channel: Telegram (to a group, topic or person by name or id from polpo_channels_list; "
      + "with files from the workspace), WhatsApp (to a phone number or chat; text, or one file with a caption), email (with the agent's mail account; "
      + "attachments from the workspace), Slack (to a channel id like C0123 or a DM, optionally in a thread: thread_ts; default the channel's own), "
      + "WhatsApp Business (to a contact: free-form only inside the 24-hour window and never to someone who opted out — templates go with "
      + "polpo_wabiz_send_template; without `to`, a notification to the operators), a webhook (POSTs to its URL), browser push or the mobile app "
      + "(expo-push: every registered device). `name` picks the configured channel when there are several of that type. "
      + "It is real and cannot be undone: show the person the message, then call with confirm: true.",
    inputSchema: {
      channel: z.enum(SEND_CHANNELS).describe("How to send it"),
      name: z.string().min(1).optional().describe("Slack, webhook, push, expo-push, WhatsApp Business: the configured channel's name (default: the only one of that type)"),
      to: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional()
        .describe("Telegram: a chat's name or id; WhatsApp: a phone number (+39…) or chat; email: one address or a list; Slack: a channel id (default: the channel's); WhatsApp Business: the contact (+39…)"),
      text: z.string().max(20_000).optional().describe("The message (email: the body)"),
      title: z.string().max(200).optional().describe("Slack, webhook, push, expo-push: the notification's title"),
      subject: z.string().max(500).optional().describe("Email: the subject"),
      html: z.boolean().optional().describe("Email: the body is HTML"),
      cc: z.array(z.string()).optional().describe("Email: cc"),
      files: z.array(z.string().min(1)).max(10).optional().describe("Telegram, WhatsApp, email: paths in the workspace to send (WhatsApp: one file, text is its caption)"),
      agent: z.string().optional().describe("The agent it is sent as (its Telegram bot, its mail account); omit for Polpo"),
      topic: z.number().int().optional().describe("Telegram: a forum topic inside the group"),
      thread_ts: z.string().regex(/^\d{1,10}\.\d{6}$/, "a Slack message ts like 1712345678.123456").optional().describe("Slack: reply in this thread (the parent message's ts)"),
      confirm: confirmParam("send it (after the person saw it and agreed)"),
    },
    outputSchema: { sent: z.boolean(), channel: z.string(), name: z.string().optional(), message_id: z.string().optional(), to: z.unknown().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    scope: "polpo:messages",
  }, async ({ channel, name, to, text, title, subject, html, cc, files, agent, topic, thread_ts, confirm }) => {
    const missing = await unknownAgents(deps, [agent]);
    if (missing) return fail(missing);
    const recipients = to === undefined ? [] : Array.isArray(to) ? to : [to];
    const viaRouter = ROUTER_CHANNELS.includes(channel as (typeof ROUTER_CHANNELS)[number]);
    if (!viaRouter && recipients.length === 0) return fail(`${channel} needs \`to\`.`);
    if (channel !== "email" && recipients.length > 1) return fail(`${channel} sends to one chat at a time: call once per recipient.`);
    if (channel === "email" && (!subject?.trim() || !text?.trim())) return fail("An email needs subject and text (the body).");
    if (channel === "whatsapp" && (files?.length ?? 0) > 1) return fail("WhatsApp sends one file at a time: call once per file.");
    if (viaRouter && files?.length) return fail(`${channel} sends text only here: send files on Telegram, WhatsApp or email.`);
    if ((channel === "webhook" || channel === "push" || channel === "expo-push") && recipients.length) return fail(`${channel} has no recipient: it goes to the channel's URL or every subscribed device. Leave \`to\` out.`);
    if (thread_ts && channel !== "slack") return fail("thread_ts is for Slack.");
    if (!text?.trim() && !files?.length) return fail("Nothing to send: give text or files.");

    // the configured channel, for the channels sent through the notification router
    let channelName: string | undefined;
    if (viaRouter) {
      const cfg = await apiGet(deps, "/config");
      if (!cfg.ok) return apiError(cfg, "Reading the channels");
      const all = Object.entries((cfg.data as { settings?: { notifications?: { channels?: Record<string, { type?: string }> } } })?.settings?.notifications?.channels ?? {});
      const ofType = all.filter(([, c]) => c?.type === channel).map(([n]) => n);
      if (name) {
        const c = all.find(([n]) => n === name)?.[1];
        if (!c) return fail(`There is no channel "${name}". ${ofType.length ? `${channel} channels: ${ofType.join(", ")}.` : `Set one up with polpo_channel_save (type ${channel}).`}`);
        if (c.type !== channel) return fail(`${name} is a ${String(c.type)} channel, not ${channel}.`);
        channelName = name;
      } else if (ofType.length === 1) channelName = ofType[0];
      else return fail(ofType.length ? `Say which ${channel} channel (name): ${ofType.join(", ")}.` : `There is no ${channel} channel: set one up with polpo_channel_save (its secrets: ${setupUrl()}).`);
    }

    if (confirm !== true) {
      const where = channelName ? `${channel} (${channelName})` : channel;
      const preview = channel === "email"
        ? `Email to ${recipients.join(", ")}: "${subject}"\n${short(text, 600)}`
        : `${where}${recipients[0] ? ` to ${recipients[0]}` : ""}${topic !== undefined ? ` (topic ${topic})` : ""}${thread_ts ? ` (thread ${thread_ts})` : ""}: ${title ? `${title} — ` : ""}${short(text ?? "", 600)}`;
      return fail(`Ready to send, not sent:\n${preview}${files?.length ? `\nfiles: ${files.join(", ")}` : ""}\nShow it to the person; if they agree, call again with confirm: true.`);
    }
    let r;
    if (channel === "telegram") {
      r = await apiSend(deps, "POST", "/telegram/send", { to: recipients[0], ...(text ? { text } : {}), ...(files?.length ? { files } : {}), ...(agent ? { agent } : {}), ...(topic !== undefined ? { topic } : {}) });
    } else if (channel === "whatsapp") {
      r = files?.length
        ? await apiSend(deps, "POST", "/whatsapp/send-file", { to: recipients[0], path: files[0], ...(text ? { caption: text } : {}) })
        : await apiSend(deps, "POST", "/whatsapp/send", { to: recipients[0], message: text });
    } else if (channel === "email") {
      r = await apiSend(deps, "POST", "/email/send", {
        to: recipients.length === 1 ? recipients[0] : recipients, subject, body: text, ...(html ? { html } : {}), ...(cc?.length ? { cc } : {}),
        ...(files?.length ? { attachments: files.map((path) => ({ path })) } : {}), ...(agent ? { agent } : {}),
      });
    } else if (channel === "whatsapp-business" && recipients[0]) {
      // a contact: the service checks the 24-hour window and the opt-out
      r = await apiSend(deps, "POST", `/whatsapp-business/${enc(channelName!)}/send`, { to: recipients[0], text, by: agent ?? "polpo" });
    } else {
      // the notification router: the channel applies its own rules (Slack's target, the business number's window and caps)
      r = await apiSend(deps, "POST", "/notifications/send", {
        channel: channelName, title: title ?? (agent ? `Message from ${agent}` : "Message"), body: text, throwOnError: true,
        ...(recipients[0] ? { to: recipients[0] } : {}), ...(thread_ts ? { threadTs: thread_ts } : {}),
      });
    }
    if (!r.ok) {
      if (r.status === 503) return fail(`${channel} is not set up on this instance: the person sets it up in the dashboard (${setupUrl()}).`);
      return apiError(r, `Sending on ${channelName ?? channel}`, "Nothing was sent. Check the recipient (polpo_channels_list), the channel's setup (polpo_channel_test) and the files' paths.");
    }
    const d = r.data as { id?: string; to?: unknown; bot?: string; ids?: string[] };
    const id = d.id ?? d.ids?.[0];
    return ok(`Sent on ${channelName ? `${channel} (${channelName})` : channel}${recipients.length ? ` to ${recipients.join(", ")}` : ""}${id ? ` (id ${id})` : ""}.`,
      { sent: true, channel, ...(channelName ? { name: channelName } : {}), ...(id ? { message_id: String(id) } : {}), ...(d.to ? { to: d.to } : recipients[0] ? { to: recipients[0] } : {}) });
  });

  const tgFile = { file: z.string().min(1).optional().describe("A file of the agents' workspace"), url: z.string().url().optional().describe("Or an https URL Telegram downloads") };
  tool("channels", "polpo_telegram_events", {
    title: "Telegram events",
    description: "What people sent on Telegram besides text and files, and what happened to messages, newest first: places and live locations (with their moves), contact cards, "
      + "polls, dice, stickers, edited messages, reactions (in private chats, and in groups where the bot is admin), votes in polls the bot sent. Each has the line the agent read and the structured data. "
      + "The same arrive live as channel:telegram-event (notification rules can act on them).",
    inputSchema: {
      channel: z.string().optional().describe("The Telegram channel (default: all)"),
      kind: z.enum(["location", "live_location", "venue", "contact", "poll", "dice", "sticker", "edited", "reaction", "poll_answer", "payment", "refund", "app_data"]).optional().describe("Only this kind"),
      chat: z.string().optional().describe("Only this chat id"),
      limit: z.number().int().min(1).max(200).optional().describe("How many (default 50)"),
    },
    outputSchema: { events: z.array(looseObject) },
    annotations: READ,
  }, async ({ channel, kind, chat, limit }) => {
    const r = await apiGet(deps, `/telegram/events${qs({ channel, kind, chat, limit })}`);
    if (!r.ok) return apiError(r, "Reading the Telegram events");
    const events = (r.data as { events: Array<{ channel: string; kind: string; chatId: string; from?: { name?: string; id: string }; text: string; at: string }> }).events;
    const lines = events.map((e) => `- ${e.at.slice(0, 16).replace("T", " ")} ${e.channel} chat ${e.chatId}${e.from ? ` ${e.from.name ?? e.from.id}` : ""}: ${e.text}`);
    return ok(events.length ? `${events.length} events:\n${lines.join("\n")}` : "No Telegram events yet.", { events });
  });

  tool("channels", "polpo_telegram_refund", {
    title: "Refund a Telegram Stars payment",
    description: "Give back a payment in Telegram Stars made to a bot: the channel, the payer's Telegram id and the charge id, from the payment event (polpo_telegram_events kind payment). "
      + "The Stars go back to the person; it cannot be undone. Show the person what will be refunded, then call with confirm: true.",
    inputSchema: {
      channel: z.string().min(1).describe("The Telegram channel whose bot was paid"),
      user_id: z.string().min(1).describe("The payer's Telegram id (the event's from.id)"),
      charge_id: z.string().min(1).describe("The payment's charge id (the event's data.chargeId)"),
      confirm: confirmParam("the refund"),
    },
    outputSchema: { refunded: z.boolean() },
    annotations: { ...UPDATE, idempotentHint: false },
  }, async ({ channel, user_id, charge_id, confirm }) => {
    if (confirm !== true) return fail(`Ready to refund, not refunded: Stars payment ${charge_id} to user ${user_id} on ${channel}.\nShow it to the person; if they agree, call again with confirm: true.`);
    const r = await apiSend(deps, "POST", "/telegram/refund", { channel, userId: user_id, chargeId: charge_id });
    if (!r.ok) return apiError(r, "Refunding on Telegram");
    return ok(`Refunded: the Stars of payment ${charge_id} went back to user ${user_id}.`, { refunded: true });
  });

  tool("channels", "polpo_telegram_manage", {
    title: "Manage a Telegram chat",
    description: "Change what is already in a Telegram chat or group, as Polpo or an agent's bot: edit the text of a message the bot sent, delete a message, "
      + "pin or unpin a message (message ids come from polpo_telegram_send and from the events), or manage a forum group's topics: create one (its number comes back: "
      + "send to it with polpo_telegram_send topic), rename, set its icon (one of Telegram's topic emoji), close, reopen, delete with all its messages. Pinning and topics need the bot to be an admin with those rights. "
      + "Deleting a message or a topic cannot be undone: show the person what will be removed, then call with confirm: true.",
    inputSchema: {
      to: z.string().min(1).describe("The group or person: name or id (polpo_channels_list)"),
      agent: z.string().optional().describe("Use this agent's bot (default: the bot that sent the message, else Polpo's)"),
      action: z.discriminatedUnion("action", [
        z.object({ action: z.literal("edit"), messageId: z.number().int().positive(), text: z.string().min(1).max(4096).describe("The new text (Markdown)") }),
        z.object({ action: z.literal("delete"), messageId: z.number().int().positive() }),
        z.object({ action: z.literal("pin"), messageId: z.number().int().positive(), silent: z.boolean().optional().describe("Without notifying the members") }),
        z.object({ action: z.literal("unpin"), messageId: z.number().int().positive().optional().describe("Default: the latest pinned message") }),
        z.object({ action: z.literal("topic_create"), name: z.string().min(1).max(128), iconColor: z.number().int().optional().describe("0x6FB9F0, 0xFFD67E, 0xCB86DB, 0x8EEE98, 0xFF93B2 or 0xFB6F5F"),
          icon: z.string().optional().describe("One of Telegram's topic emoji (🔧 💡 ⚙️ 🎮 …)") }),
        z.object({ action: z.literal("topic_icon"), topic: z.number().int().positive(), icon: z.string().min(1).describe("One of Telegram's topic emoji; a wrong one lists them") }),
        z.object({ action: z.literal("topic_rename"), topic: z.number().int().positive(), name: z.string().min(1).max(128) }),
        z.object({ action: z.literal("topic_close"), topic: z.number().int().positive() }),
        z.object({ action: z.literal("topic_reopen"), topic: z.number().int().positive() }),
        z.object({ action: z.literal("topic_delete"), topic: z.number().int().positive() }),
      ]).describe("What to do"),
      confirm: z.boolean().optional().describe("Required (true) to delete a message or a topic"),
    },
    outputSchema: { done: z.boolean(), bot: z.string().optional(), topic: z.number().optional() },
    annotations: { ...UPDATE, idempotentHint: false },
  }, async ({ to, agent, action, confirm }) => {
    if (agent) {
      const unknown = await unknownAgents(deps, [agent]);
      if (unknown) return fail(unknown);
    }
    const { telegramManageSummary } = await import("@polpo-ai/core/telegram-messages");
    if ((action.action === "delete" || action.action === "topic_delete") && confirm !== true) {
      return fail(`Ready, not done: on Telegram in ${to}, ${telegramManageSummary(action as never)}. It cannot be undone.\nShow it to the person; if they agree, call again with confirm: true.`);
    }
    const r = await apiSend(deps, "POST", "/telegram/manage", { to, action, ...(agent ? { agent } : {}) });
    if (!r.ok) return apiError(r, "Managing the Telegram chat");
    const d = r.data as { bot?: string; topic?: number };
    return ok(`Done on Telegram in ${to}: ${telegramManageSummary(action as never)}${d.topic !== undefined ? ` (topic ${d.topic})` : ""}.`,
      { done: true, ...(d.bot ? { bot: d.bot } : {}), ...(d.topic !== undefined ? { topic: d.topic } : {}) });
  });

  tool("channels", "polpo_telegram_send", {
    title: "Send a rich Telegram message",
    description: "Send a rich message on Telegram to a group, topic or person (name or id from polpo_channels_list), as Polpo or an agent's bot: "
      + "media (photo, video, audio, document, animation, sticker, voice; a workspace file or an https URL, with a caption), an album (2–10 photos or videos), "
      + "a location (live for live_period seconds), a venue (title and address), a contact card, a poll or quiz (2–12 options), a message with link buttons, "
      + "a dice (🎲 🎯 🏀 ⚽ 🎳 🎰), reply buttons (share location / contact, open a Mini App) or, when the channel's Stars payments are on, an invoice in Stars. Plain text and files: polpo_message_send. It is real and cannot be undone: show the person the message, then call with confirm: true.",
    inputSchema: {
      to: z.string().min(1).describe("A group, topic or person: name or id"),
      topic: z.number().int().optional().describe("A forum topic of the group"),
      agent: z.string().optional().describe("Send as this agent's bot (default Polpo's)"),
      message: z.discriminatedUnion("type", [
        z.object({ type: z.literal("media"), kind: z.enum(["photo", "video", "audio", "document", "animation", "sticker", "voice"]), ...tgFile, caption: z.string().max(1024).optional(), spoiler: z.boolean().optional() }),
        z.object({ type: z.literal("album"), items: z.array(z.object({ kind: z.enum(["photo", "video"]), ...tgFile, caption: z.string().max(1024).optional() })).min(2).max(10) }),
        z.object({ type: z.literal("location"), latitude: z.number(), longitude: z.number(), livePeriod: z.number().int().optional().describe("Seconds, 60–86400: a live location") }),
        z.object({ type: z.literal("venue"), latitude: z.number(), longitude: z.number(), title: z.string().min(1), address: z.string().min(1) }),
        z.object({ type: z.literal("contact"), phone: z.string(), firstName: z.string().min(1), lastName: z.string().optional() }),
        z.object({ type: z.literal("poll"), question: z.string().min(1).max(300), options: z.array(z.string().min(1).max(100)).min(2).max(12), multiple: z.boolean().optional(), anonymous: z.boolean().optional(),
          quiz: z.object({ correct: z.number().int().min(0), explanation: z.string().max(200).optional() }).optional() }),
        z.object({ type: z.literal("buttons"), text: z.string().min(1), buttons: z.array(z.array(z.object({ text: z.string().min(1).max(64), url: z.string().optional(), app: z.string().optional().describe("Open this https page as a Mini App (private chats)") })).min(1)).min(1) }),
        z.object({ type: z.literal("dice"), emoji: z.enum(["🎲", "🎯", "🏀", "⚽", "🎳", "🎰"]).optional() }),
        z.object({
          type: z.literal("keyboard"), text: z.string().min(1),
          buttons: z.array(z.array(z.object({ text: z.string().min(1).max(64), request: z.enum(["location", "contact"]).optional(), app: z.string().optional() })).min(1)).optional(),
          placeholder: z.string().max(64).optional(), once: z.boolean().optional(), remove: z.boolean().optional(),
        }).describe("Reply buttons under the typing box: a tap sends the text, or shares the location / contact card"),
        z.object({
          type: z.literal("invoice"), title: z.string().min(1).max(32), description: z.string().min(1).max(255),
          stars: z.number().int().min(1).max(10000), payload: z.string().optional(), photoUrl: z.string().optional(),
        }).describe("A payment request in Telegram Stars (the channel's starsPayments must be on)"),
      ]).describe("What to send"),
      confirm: confirmParam("the message"),
    },
    outputSchema: { sent: z.boolean(), bot: z.string().optional(), ids: z.array(z.number()).optional() },
    annotations: { ...UPDATE, idempotentHint: false },
  }, async ({ to, topic, agent, message, confirm }) => {
    if (agent) {
      const unknown = await unknownAgents(deps, [agent]);
      if (unknown) return fail(unknown);
    }
    if (confirm !== true) {
      const { telegramOutboundSummary } = await import("@polpo-ai/core/telegram-messages");
      return fail(`Ready to send, not sent:\nTelegram to ${to}${topic !== undefined ? ` (topic ${topic})` : ""}${agent ? ` as ${agent}` : ""}: ${short(telegramOutboundSummary(message as never), 600)}\nShow it to the person; if they agree, call again with confirm: true.`);
    }
    const r = await apiSend(deps, "POST", "/telegram/send", { to, message, ...(agent ? { agent } : {}), ...(topic !== undefined ? { topic } : {}) });
    if (!r.ok) return apiError(r, "Sending on Telegram");
    const d = r.data as { bot?: string; ids?: number[] };
    return ok(`Sent on Telegram to ${to}${d.ids?.length ? ` (message ${d.ids.join(", ")})` : ""}.`, { sent: true, ...(d.bot ? { bot: d.bot } : {}), ...(d.ids ? { ids: d.ids } : {}) });
  });

  // ── Notification history ──

  tool("channels", "polpo_notifications_list", {
    title: "List sent notifications",
    description: "The notification history, newest first: what each rule (or a direct send) sent, on which channel, when, and whether it was sent or "
      + "failed (with the error). Filter by status, channel or rule.",
    inputSchema: {
      status: z.enum(["sent", "failed"]).optional().describe("Only sent or only failed ones"),
      channel: z.string().min(1).optional().describe("Only this channel"),
      rule: z.string().min(1).optional().describe("Only this rule's id (direct sends: direct)"),
      limit: z.number().int().min(1).max(500).optional().describe("How many (default 50)"),
    },
    outputSchema: { notifications: z.array(looseObject) },
    annotations: READ,
  }, async ({ status, channel, rule, limit }) => {
    const filters = [status, channel, rule].filter(Boolean).length;
    if (filters > 1) return fail("Filter by one of status, channel or rule at a time.");
    const r = await apiGet(deps, `/notifications${qs({ limit: String(limit ?? 50), status, channel, rule })}`);
    if (!r.ok) return apiError(r, "Reading the notification history");
    const list = (Array.isArray(r.data) ? r.data : []) as Array<{ id: string; timestamp: string; ruleName?: string; ruleId?: string; channel: string; status: string; title?: string; error?: string }>;
    return ok(list.map((n) => `- ${n.timestamp} ${n.status} ${n.channel} [${n.ruleName ?? n.ruleId ?? "?"}] ${short(n.title ?? "", 120)}${n.error ? ` — ${short(n.error, 200)}` : ""}`).join("\n") || "No notifications yet.",
      { notifications: list as unknown as Array<Record<string, unknown>> });
  });

  tool("channels", "polpo_notifications_stats", {
    title: "Notification counts",
    description: "How many notifications were sent and how many failed, in total.",
    inputSchema: {},
    outputSchema: { total: z.number(), sent: z.number(), failed: z.number() },
    annotations: READ,
  }, async () => {
    const r = await apiGet(deps, "/notifications/stats");
    if (!r.ok) return apiError(r, "Reading the notification counts");
    const d = r.data as { total?: number; sent?: number; failed?: number };
    const out = { total: d.total ?? 0, sent: d.sent ?? 0, failed: d.failed ?? 0 };
    return ok(`${out.total} notifications: ${out.sent} sent, ${out.failed} failed.`, out);
  });

  tool("channels", "polpo_notification_rule_save", {
    title: "Save a notification rule",
    description: "Create or replace a notification rule: when events happen (e.g. task:failed, mission:completed, approval:requested), "
      + "notify on channels (polpo_channels_list). Same id replaces the rule.",
    inputSchema: {
      id: z.string().min(1).max(80).regex(/^[A-Za-z0-9_.-]+$/, "letters, digits, '.', '_' and '-'").describe("The rule's id (an existing one to replace it)"),
      name: z.string().min(1).max(120).optional().describe("A readable name"),
      events: z.array(z.string().min(1)).min(1).describe("Events, e.g. ['task:failed', 'mission:completed'] (wildcards like 'task:*' allowed)"),
      channels: z.array(z.string().min(1)).min(1).describe("Channel names to notify"),
      severity: z.enum(["info", "warning", "critical"]).optional().describe("How important"),
      template: z.string().max(4000).optional().describe("The message, with {{placeholders}} of the event"),
      cooldown_minutes: z.number().min(0).max(24 * 60).optional().describe("At most one notification per this many minutes"),
      condition: z.object({ expression: z.string().min(1).max(2000) }).passthrough().optional().describe("Only when this expression on the event holds"),
      include_outcomes: z.boolean().optional().describe("Attach the task's outcomes (files, reports)"),
      outcome_filter: z.object({ types: z.array(z.string()).optional(), tags: z.array(z.string()).optional() }).strict().optional().describe("Which outcomes to attach"),
      max_attachment_size: z.number().int().min(0).optional().describe("Largest attachment in bytes"),
      actions: z.array(z.object({}).passthrough()).optional().describe("Actions to run as well (as in the dashboard's rule editor)"),
    },
    outputSchema: { rule: ruleItem, created: z.boolean() },
    annotations: UPDATE,
  }, async ({ id, name, events, channels, severity, template, cooldown_minutes, condition, include_outcomes, outcome_filter, max_attachment_size, actions }) => {
    const cfg = await apiGet(deps, "/config");
    if (!cfg.ok) return apiError(cfg, "Reading the configuration");
    const n = (cfg.data as { settings?: { notifications?: { channels?: Record<string, unknown>; rules?: Rule[] } } })?.settings?.notifications;
    const known = Object.keys(n?.channels ?? {});
    const unknown = channels.filter((c) => !known.includes(c));
    if (unknown.length) return fail(`No channel ${unknown.map((c) => `"${c}"`).join(", ")}. Channels: ${known.join(", ") || "none"} (set one up with polpo_channel_save).`);
    const existed = (n?.rules ?? []).some((r) => r.id === id);
    const rule = {
      id, ...(name ? { name } : {}), events, channels, ...(severity ? { severity } : {}), ...(template ? { template } : {}),
      ...(cooldown_minutes !== undefined ? { cooldownMs: Math.round(cooldown_minutes * 60_000) } : {}),
      ...(condition ? { condition } : {}), ...(include_outcomes !== undefined ? { includeOutcomes: include_outcomes } : {}),
      ...(outcome_filter ? { outcomeFilter: outcome_filter } : {}), ...(max_attachment_size !== undefined ? { maxAttachmentSize: max_attachment_size } : {}),
      ...(actions ? { actions } : {}),
    };
    const r = await apiSend(deps, "PUT", `/config/rules/${enc(id)}`, rule);
    if (!r.ok) return apiError(r, `Saving rule ${id}`);
    return ok(`${existed ? "Replaced" : "Created"} rule ${id}: ${events.join(", ")} → ${channels.join(", ")}.`, { rule: { id, ...(name ? { name } : {}), events, channels, ...(severity ? { severity } : {}) }, created: !existed });
  });

  tool("channels", "polpo_notification_rule_delete", {
    title: "Delete a notification rule",
    description: "Delete a notification rule (polpo_channels_list lists them). Needs confirm: true.",
    inputSchema: { id: z.string().min(1).describe("The rule's id"), confirm: confirmParam("delete the rule") },
    outputSchema: { id: z.string(), deleted: z.boolean() },
    annotations: DESTRUCTIVE,
  }, async ({ id, confirm }) => {
    if (confirm !== true) return fail(`Deleting rule ${id} stops its notifications: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/config/rules/${enc(id)}`);
    if (!r.ok) return r.status === 404 ? fail(`There is no rule "${id}". List them with polpo_channels_list.`) : apiError(r, `Deleting rule ${id}`);
    return ok(`Deleted rule ${id}.`, { id, deleted: true });
  });
}

type Provenance = { kind: "agent" | "person"; agent?: string; taskId?: string; sessionId?: string; runId?: string; by?: string };
type MaskedCard = {
  label?: string; brand: string; last4: string; expiry?: string; cardholder?: string; expired?: boolean; billingAddress?: string;
  approval: "always" | "threshold"; autoApproveBelow?: { amount: number; currency: string };
};
type VaultEntry = {
  service: string; type: string; label?: string; account?: string; keys?: string[]; sharedFrom?: string; readOnly?: boolean; allowedAgents?: string[];
  createdBy?: Provenance; createdAt?: string; rotatedAt?: string;
  card?: MaskedCard; address?: Record<string, string>;
};

const BRAND_NAMES: Record<string, string> = {
  visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", diners: "Diners Club", jcb: "JCB", unionpay: "UnionPay", maestro: "Maestro",
};
/** Only the masked fields of a card, whatever the API returns: never a number or CVV. */
function maskedCardOf(c: MaskedCard | undefined): MaskedCard | undefined {
  if (!c || typeof c !== "object") return undefined;
  return {
    ...(c.label ? { label: c.label } : {}), brand: String(c.brand ?? "unknown"), last4: String(c.last4 ?? "").replace(/\D/g, "").slice(-4),
    ...(c.expiry ? { expiry: c.expiry } : {}), ...(c.cardholder ? { cardholder: c.cardholder } : {}), ...(c.expired ? { expired: true } : {}),
    ...(c.billingAddress ? { billingAddress: c.billingAddress } : {}), approval: c.approval === "threshold" ? "threshold" : "always",
    ...(c.autoApproveBelow ? { autoApproveBelow: { amount: Number(c.autoApproveBelow.amount), currency: String(c.autoApproveBelow.currency) } } : {}),
  };
}
/** "Visa •••• 4242 (exp 12/28)". */
function cardLine(c: MaskedCard): string {
  return `${BRAND_NAMES[c.brand] ?? "Card"} •••• ${c.last4 || "????"}${c.expiry ? ` (exp ${c.expiry}${c.expired ? ", EXPIRED" : ""})` : ""}${c.cardholder ? `, ${c.cardholder}` : ""}`
    + `, approval ${c.approval === "threshold" && c.autoApproveBelow ? `automatic below ${c.autoApproveBelow.amount.toFixed(2)} ${c.autoApproveBelow.currency}` : "always"}`;
}
const ADDRESS_FIELDS = ["fullName", "company", "line1", "line2", "postalCode", "city", "province", "country", "phone", "email", "vatNumber", "taxCode", "pec", "sdiCode"] as const;
/** "Mario Rossi, Via Roma 1, 20100 Milano (MI), IT, P.IVA …". */
function addressLine(a: Record<string, string>): string {
  const who = [a.fullName, a.company].filter(Boolean).join(" · ");
  const city = `${[a.postalCode, a.city].filter(Boolean).join(" ")}${a.province ? ` (${a.province})` : ""}`;
  const fiscal = [a.vatNumber && `P.IVA ${a.vatNumber}`, a.taxCode && `CF ${a.taxCode}`, a.pec && `PEC ${a.pec}`, a.sdiCode && `SDI ${a.sdiCode}`].filter(Boolean);
  return [who, [a.line1, a.line2].filter(Boolean).join(", "), city.trim(), a.country, ...fiscal].filter((x) => x && String(x).trim()).join(", ");
}

/** "created by agent coach (task t1)" / "added by a person" — the provenance in a line. */
function provenanceLine(e: { createdBy?: Provenance; createdAt?: string; rotatedAt?: string }): string {
  const who = e.createdBy?.kind === "agent" ? `created by agent ${e.createdBy.agent ?? "?"}${e.createdBy.taskId ? ` (task ${e.createdBy.taskId})` : ""}`
    : e.createdBy?.kind === "person" ? `added by ${e.createdBy.by ?? "a person"}` : "";
  const parts = [who && `${who}${e.createdAt ? ` on ${e.createdAt.slice(0, 10)}` : ""}`, e.rotatedAt ? `rotated ${e.rotatedAt.slice(0, 10)}` : ""].filter(Boolean);
  return parts.join(", ");
}

export function registerVaultTools(tool: Register, deps: McpDeps): void {
  const entryItem = z.object({
    agent: z.string(), service: z.string(), type: z.string(), label: z.string().optional(), account: z.string().optional(),
    fields: z.array(z.string()).describe("The names of its fields, never their values"), shared_from: z.string().optional(),
    created_by: z.object({
      kind: z.enum(["agent", "person"]), agent: z.string().optional(), task_id: z.string().optional(), session_id: z.string().optional(), by: z.string().optional(),
    }).optional().describe("Who created it: an agent (vault_create_login) or a person"),
    created_at: z.string().optional(), rotated_at: z.string().optional(),
    card: looseObject.optional().describe("type card: the masked view only (brand, last4, expiry, cardholder, label, approval rule, billing address): never the number or CVV"),
    address: looseObject.optional().describe("type address: its fields (name, company, street, CAP, city, province, country, phone, email, P.IVA, codice fiscale, PEC, SDI)"),
  });
  /** Only names and metadata: whatever the API returns, values are never copied. */
  const view = (agent: string, e: VaultEntry) => ({
    agent, service: e.service, type: e.type, ...(e.label ? { label: e.label } : {}), ...(e.account ? { account: e.account } : {}),
    fields: Array.isArray(e.keys) ? e.keys.filter((k) => typeof k === "string") : [], ...(e.sharedFrom ? { shared_from: e.sharedFrom } : {}),
    ...(e.createdBy && (e.createdBy.kind === "agent" || e.createdBy.kind === "person") ? {
      created_by: {
        kind: e.createdBy.kind, ...(e.createdBy.agent ? { agent: e.createdBy.agent } : {}), ...(e.createdBy.taskId ? { task_id: e.createdBy.taskId } : {}),
        ...(e.createdBy.sessionId ? { session_id: e.createdBy.sessionId } : {}), ...(e.createdBy.by ? { by: e.createdBy.by } : {}),
      },
    } : {}),
    ...(typeof e.createdAt === "string" ? { created_at: e.createdAt } : {}),
    ...(typeof e.rotatedAt === "string" ? { rotated_at: e.rotatedAt } : {}),
    ...(e.type === "card" && maskedCardOf(e.card) ? { card: maskedCardOf(e.card) } : {}),
    ...(e.type === "address" && e.address && typeof e.address === "object"
      ? { address: Object.fromEntries(ADDRESS_FIELDS.filter((f) => typeof e.address![f] === "string" && e.address![f]).map((f) => [f, e.address![f]!])) }
      : {}),
  });

  tool("vault", "polpo_vault_list", {
    title: "List vault entries",
    description: "The credentials agents have in the vault (mail accounts, API keys, logins, addresses, payment cards…): service, type, label and the names of the fields, "
      + "who created each (an agent or a person) and when, never their values. Payment cards show only their masked view (brand, last 4 digits, expiry, cardholder, "
      + "approval rule); addresses show their fields. Secret values are added or changed only in the dashboard (setup_url), "
      + "never through this connector; polpo_vault_generate makes a login whose password nobody here sees.",
    inputSchema: {
      agent: z.string().optional().describe("One agent's entries (default: every agent's)"),
      limit: limitParam(50, 200),
      cursor: cursorParam(),
    },
    outputSchema: { ...pageOutput(entryItem), setup_url: z.string() },
    annotations: READ,
  }, async ({ agent, limit, cursor }) => {
    let agents: string[];
    if (agent) agents = [agent];
    else {
      const a = await apiGet(deps, "/agents");
      if (!a.ok) return apiError(a, "Listing agents");
      agents = ((a.data as Array<{ name: string }>) ?? []).map((x) => x.name);
    }
    const all: Array<ReturnType<typeof view>> = [];
    for (const name of agents) {
      const r = await apiGet(deps, `/vault/entries/${enc(name)}`);
      if (!r.ok) {
        if (agent) return r.status === 503 ? fail("The vault is not available on this instance.") : apiError(r, `Listing ${name}'s vault`);
        continue;
      }
      for (const e of (r.data as VaultEntry[]) ?? []) all.push(view(name, e));
    }
    const p = page(all, limit ?? 50, cursor);
    if (!p) return fail(BAD_CURSOR);
    const setup = dashboardLink(deps, agent ? `/agents/${enc(agent)}?tab=credentials` : "/agents");
    const prov = (e: ReturnType<typeof view>) => provenanceLine({
      ...(e.created_by ? { createdBy: { kind: e.created_by.kind, agent: e.created_by.agent, taskId: e.created_by.task_id, by: e.created_by.by } } : {}),
      createdAt: e.created_at, rotatedAt: e.rotated_at,
    });
    const detail = (e: ReturnType<typeof view>) => (e.card ? cardLine(e.card as MaskedCard) : e.address ? addressLine(e.address as Record<string, string>) : e.fields.join(", ") || "no fields");
    return ok(`${p.items.map((e) => `- ${e.agent}/${e.service} (${e.type}${e.label ? `, ${e.label}` : ""}): ${detail(e)}${e.shared_from ? ` (shared from ${e.shared_from})` : ""}${prov(e) ? ` · ${prov(e)}` : ""}`).join("\n") || "No vault entries."}`
      + `${p.next_cursor ? `\n(more: cursor ${p.next_cursor})` : ""}\nTo add or change a secret: ${setup}`, { ...p, setup_url: setup });
  });

  tool("vault", "polpo_vault_generate", {
    title: "Generate a login",
    description: "Create a login in an agent's vault with a strong password Polpo generates, for an account the agent will use on a site. "
      + "The password is never returned (not to you, not to the agent): the agent fills it with browser_fill { from_vault: \"<service>.password\" }; "
      + "a person reads it only in the dashboard. An existing entry is refused unless rotate: true (then only the password changes).",
    inputSchema: {
      agent: z.string().min(1).describe("The agent whose vault gets the login"),
      service: z.string().min(1).describe("A slug for the site (letters, digits, _ or -), e.g. \"sitoinchat\""),
      username: z.string().optional(),
      email: z.string().optional(),
      url: z.string().optional().describe("The site (https://…)"),
      label: z.string().optional().describe("Default: \"<Service> – <agent display name>\""),
      length: z.number().int().min(16).max(64).optional().describe("Default 24"),
      symbols: z.boolean().optional().describe("Include symbols (default true); false for sites that reject them"),
      rotate: z.boolean().optional().describe("Replace the password of an existing login"),
    },
    outputSchema: {
      agent: z.string(), service: z.string(), action: z.enum(["created", "rotated"]), fields: z.array(z.string()).describe("Field names, never values"),
      fill: z.string(), setup_url: z.string(),
    },
    annotations: UPDATE,
  }, async ({ agent, service, ...rest }) => {
    const body = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
    const r = await apiSend(deps, "POST", `/vault/entries/${enc(agent)}/${enc(service)}/generate`, body);
    if (!r.ok) {
      if (r.status === 503) return fail("The vault is not available on this instance.");
      if (r.status === 409) return fail(`${agent} already has a vault entry "${service}". Pick another service name, or pass rotate: true to replace its password.`);
      return apiError(r, `Generating ${agent}'s ${service} login`);
    }
    const d = r.data as { service: string; action: "created" | "rotated"; keys: string[]; fill: string };
    const setup = dashboardLink(deps, `/agents/${enc(agent)}?tab=credentials`);
    return ok(`${d.action === "rotated" ? "Rotated the password of" : "Created"} ${agent}'s ${d.service} login (${d.keys.join(", ")}). `
      + `The password is not shown: ${agent} fills it with ${d.fill}. In the dashboard: ${setup}`,
    { agent, service: d.service, action: d.action, fields: d.keys, fill: d.fill, setup_url: setup });
  });

  tool("vault", "polpo_vault_address_save", {
    title: "Save an address",
    description: "Create or update an address in an agent's vault (billing, shipping, invoicing): the agent fills checkout and invoicing forms with it "
      + "(browser_autofill { entry, kind: \"address\" }). Addresses are low sensitivity: their fields are shown in listings. Italian invoicing fields: "
      + "vatNumber (P.IVA), taxCode (codice fiscale), pec, sdiCode (codice destinatario). Updating merges the given fields; an empty string clears one.",
    inputSchema: {
      agent: z.string().min(1).describe("The agent whose vault holds the address"),
      service: z.string().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/).describe("A slug for it, e.g. \"billing\", \"shipping-milano\""),
      label: z.string().optional().describe("A label for people (e.g. \"Billing – Acme Srl\")"),
      ...Object.fromEntries(ADDRESS_FIELDS.map((f) => [f, z.string().optional().describe(f === "country" ? "ISO 3166 two-letter code, e.g. IT" : f === "province" ? "Province / region (e.g. MI)" : f)])),
      allowed_agents: z.array(z.string()).optional().describe("Other agents that may use it (replaces the list)"),
    },
    outputSchema: { agent: z.string(), service: z.string(), action: z.enum(["created", "updated"]), address: looseObject, setup_url: z.string() },
    annotations: UPDATE,
  }, async (args) => {
    const { agent, service, label, allowed_agents } = args as { agent: string; service: string; label?: string; allowed_agents?: string[] };
    const fields = Object.fromEntries(ADDRESS_FIELDS.filter((f) => typeof (args as Record<string, unknown>)[f] === "string").map((f) => [f, String((args as Record<string, unknown>)[f])]));
    const list = await apiGet(deps, `/vault/entries/${enc(agent)}`);
    if (!list.ok) return list.status === 503 ? fail("The vault is not available on this instance.") : apiError(list, `Listing ${agent}'s vault`);
    const existing = ((list.data as VaultEntry[]) ?? []).find((e) => e.service === service);
    if (existing && (existing.readOnly || existing.sharedFrom)) return fail(`${service} is shared with ${agent} by ${existing.sharedFrom ?? "another agent"}: change it there.`);
    if (existing && existing.type !== "address") return fail(`${agent} already has a ${existing.type} entry "${service}": pick another service name.`);
    const r = existing
      ? await apiSend(deps, "PATCH", `/vault/entries/${enc(agent)}/${enc(service)}`, { ...(label !== undefined ? { label } : {}), ...(allowed_agents ? { allowedAgents: allowed_agents } : {}), credentials: fields })
      : await apiSend(deps, "POST", "/vault/entries", { agent, service, type: "address", ...(label ? { label } : {}), ...(allowed_agents?.length ? { allowedAgents: allowed_agents } : {}), credentials: fields });
    if (!r.ok) return r.status === 503 ? fail("The vault is not available on this instance.") : apiError(r, `Saving ${agent}'s ${service} address`);
    const address = ((r.data as { address?: Record<string, string> })?.address) ?? fields;
    const setup = dashboardLink(deps, `/agents/${enc(agent)}?tab=credentials`);
    return ok(`${existing ? "Updated" : "Saved"} ${agent}'s address ${service}: ${addressLine(address)}. ${agent} fills forms with it via browser_autofill { entry: "${service}", kind: "address" }.`,
      { agent, service, action: existing ? "updated" : "created", address, setup_url: setup });
  });

  tool("vault", "polpo_vault_card_settings", {
    title: "Change a card's approval rule",
    description: "Change the settings of a payment card in an agent's vault: when a payment needs a person's approval (approval \"always\", the default, or "
      + "\"threshold\": amounts below auto_approve_below in that currency are approved automatically), its billing address (an address entry of the same agent) and label. "
      + "The card's number, expiry and CVV are entered only in the dashboard (setup_url), never through this connector.",
    inputSchema: {
      agent: z.string().min(1).describe("The card's owner"),
      service: z.string().min(1).describe("The card's vault entry (polpo_vault_list)"),
      approval: z.enum(["always", "threshold"]).optional(),
      auto_approve_below: z.number().positive().optional().describe("With threshold: the automatic limit (strictly below it)"),
      currency: z.string().length(3).optional().describe("With threshold: the limit's currency (ISO 4217, e.g. EUR)"),
      billing_address: z.string().optional().describe("An address entry of the same agent; empty string removes it"),
      label: z.string().optional(),
    },
    outputSchema: { agent: z.string(), service: z.string(), card: looseObject, setup_url: z.string() },
    annotations: UPDATE,
  }, async ({ agent, service, approval, auto_approve_below, currency, billing_address, label }) => {
    const list = await apiGet(deps, `/vault/entries/${enc(agent)}`);
    if (!list.ok) return list.status === 503 ? fail("The vault is not available on this instance.") : apiError(list, `Listing ${agent}'s vault`);
    const existing = ((list.data as VaultEntry[]) ?? []).find((e) => e.service === service);
    if (!existing || existing.type !== "card") return fail(`${agent} has no card "${service}". List them with polpo_vault_list.`);
    if (existing.readOnly || existing.sharedFrom) return fail(`${service} is shared with ${agent} by ${existing.sharedFrom ?? "another agent"}: change it there.`);
    if (approval === "threshold" && (auto_approve_below === undefined || !currency) && !existing.card?.autoApproveBelow) {
      return fail("With approval \"threshold\" give auto_approve_below and currency.");
    }
    const credentials: Record<string, string> = {
      ...(approval ? { approval } : {}),
      ...(auto_approve_below !== undefined ? { autoApproveBelow: String(auto_approve_below) } : {}),
      ...(currency ? { autoApproveCurrency: currency.toUpperCase() } : {}),
      ...(billing_address !== undefined ? { billingAddress: billing_address } : {}),
    };
    const r = await apiSend(deps, "PATCH", `/vault/entries/${enc(agent)}/${enc(service)}`, { ...(label !== undefined ? { label } : {}), credentials });
    if (!r.ok) return apiError(r, `Changing ${agent}'s card ${service}`);
    const card = maskedCardOf((r.data as { card?: MaskedCard })?.card) ?? maskedCardOf(existing.card)!;
    const setup = dashboardLink(deps, `/agents/${enc(agent)}?tab=credentials&service=${enc(service)}`);
    return ok(`${agent}'s card ${service}: ${cardLine(card)}${card.billingAddress ? `, billing address ${card.billingAddress}` : ""}.`, { agent, service, card, setup_url: setup });
  });

  tool("vault", "polpo_vault_card_spending", {
    title: "Card spending log",
    description: "Payments agents made or tried with vault cards (browser_autofill), newest first: when, agent, task, site, amount, approval and outcome "
      + "(pending, approved, filled, fill_failed, rejected, expired). Pending ones wait in polpo_approvals_list. Never card numbers or CVVs.",
    inputSchema: {
      agent: z.string().optional().describe("The agent that paid"),
      owner: z.string().optional().describe("The card's owner"),
      service: z.string().optional().describe("The card's vault entry"),
      outcome: z.enum(["pending", "approved", "filled", "fill_failed", "rejected", "expired"]).optional(),
      limit: limitParam(20, 200),
    },
    outputSchema: { payments: z.array(looseObject), setup_url: z.string() },
    annotations: READ,
  }, async ({ agent, owner, service, outcome, limit }) => {
    const r = await apiGet(deps, `/vault/cards/spending${qs({ agent, owner, service, outcome, limit: String(limit ?? 20) })}`);
    if (!r.ok) return r.status === 503 ? fail("The card spending log is not available on this instance.") : apiError(r, "Reading the card spending log");
    type Row = { at: string; agent: string; owner: string; service: string; card: MaskedCard; amount?: number; currency?: string; origin?: string; outcome: string; approvedBy?: string; approvalId?: string; taskId?: string; reason?: string };
    const rows = ((r.data as Row[]) ?? []).map((x) => ({ ...x, card: maskedCardOf(x.card) ?? x.card }));
    const setup = dashboardLink(deps, agent ? `/agents/${enc(agent)}?tab=credentials` : "/agents");
    const text = rows.length
      ? rows.map((x) => `- ${x.at.slice(0, 16).replace("T", " ")} · ${x.agent} · ${BRAND_NAMES[x.card?.brand] ?? "Card"} •••• ${x.card?.last4 ?? "????"} · `
        + `${x.amount !== undefined ? `${x.amount.toFixed(2)} ${x.currency ?? ""}`.trim() : "no amount"} · ${x.origin ?? "unknown site"} · ${x.outcome}${x.approvedBy === "auto" ? " (auto)" : ""}`
        + `${x.approvalId ? ` · approval ${x.approvalId}` : ""}${x.taskId ? ` · task ${x.taskId}` : ""}`).join("\n")
      : "No card payments recorded.";
    return ok(text, { payments: rows, setup_url: setup });
  });

  tool("vault", "polpo_vault_delete", {
    title: "Delete a vault entry",
    description: "Delete one of an agent's vault entries (its credentials for a service): the agent can no longer use that account. It cannot be undone. Needs confirm: true.",
    inputSchema: {
      agent: z.string().min(1).describe("The agent's name"),
      service: z.string().min(1).describe("The entry's service (polpo_vault_list)"),
      confirm: confirmParam("delete the entry"),
    },
    outputSchema: { agent: z.string(), service: z.string(), removed: z.boolean() },
    annotations: DESTRUCTIVE,
  }, async ({ agent, service, confirm }) => {
    const list = await apiGet(deps, `/vault/entries/${enc(agent)}`);
    if (!list.ok) return list.status === 503 ? fail("The vault is not available on this instance.") : apiError(list, `Listing ${agent}'s vault`);
    const entry = ((list.data as VaultEntry[]) ?? []).find((e) => e.service === service);
    if (!entry) return fail(`${agent} has no vault entry "${service}". List them with polpo_vault_list.`);
    if (entry.readOnly || entry.sharedFrom) return fail(`${service} is shared with ${agent} by ${entry.sharedFrom ?? "another agent"}: delete it there.`);
    if (confirm !== true) return fail(`Deleting ${agent}'s ${service} credentials cannot be undone: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/vault/entries/${enc(agent)}/${enc(service)}`);
    if (!r.ok) return apiError(r, `Deleting ${agent}/${service}`);
    const removed = !!(r.data as { removed?: boolean })?.removed;
    return ok(removed ? `Deleted ${agent}'s ${service} credentials.` : `Nothing was deleted (${agent}/${service} was not found).`, { agent, service, removed });
  });
}

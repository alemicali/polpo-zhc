/**
 * Recurring checks and reminders (what schedule_check makes in a chat), and the Telegram chats the
 * instance's bots can write to: the same managers Polpo's and agents' tools use.
 *
 *   GET    /checks?session=&agent=&state=    checks, newest first
 *   POST   /checks                           a new check { sessionId?, agent?, prompt?, message?, everyMinutes?, cron?, timezone?, at?, to?, maxRuns?, endsAt?, title? }
 *                                            (no sessionId: a new chat session is made for its reports)
 *   PATCH  /checks/:id                       change it { prompt?, message?, everyMinutes?, cron?, timezone?, maxRuns?, endsAt?, confirm? }
 *   DELETE /checks/:id                       cancel it (it stays listed as cancelled); ?purge=true: delete it for good (its record goes)
 *
 *   GET    /telegram/chats                   the groups, topics and people the bots can write to, and the bots
 *   POST   /telegram/send                    { to, text?, files?, agent?, topic? }: send now
 */
import { telegramManageProblem, telegramOutboundProblem, type TelegramManageAction, type TelegramOutbound } from "@polpo-ai/core/telegram-messages";
import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { ConversationCheckTarget, SessionStore } from "@polpo-ai/core";
import type { ConversationCheckManager } from "../../core/conversation-check-manager.js";
import { parseCheckTime } from "../../core/conversation-check-manager.js";
import type { ChatBot, ReachableChat } from "../../core/chat-directory.js";

export interface CheckRoutesDeps {
  checks?: ConversationCheckManager;
  sessions?: SessionStore;
  agentNames: () => Promise<string[]>;
  /** Where `to` goes (a chat name or id from /telegram/chats); absent without Telegram bots. */
  resolveChatTarget?: (to: string, opts?: { agent?: string; topic?: number }) => Promise<ConversationCheckTarget>;
}

const STATES = ["active", "proposed", "ended", "cancelled"] as const;

const CreateSchema = z.object({
  sessionId: z.string().min(1).optional(),
  title: z.string().max(120).optional(),
  agent: z.string().min(1).optional(),
  prompt: z.string().max(20_000).optional(),
  message: z.string().max(20_000).optional(),
  everyMinutes: z.number().min(0).optional(),
  cron: z.string().max(200).optional(),
  timezone: z.string().max(100).optional(),
  at: z.string().optional(),
  to: z.string().max(300).optional(),
  topic: z.number().int().optional(),
  maxRuns: z.number().int().min(1).optional(),
  endsAt: z.string().optional(),
  createdBy: z.string().max(200).optional(),
}).strict();

const PatchSchema = z.object({
  prompt: z.string().min(1).max(20_000).optional(),
  message: z.string().max(20_000).nullable().optional(),
  everyMinutes: z.number().min(0).optional(),
  cron: z.string().max(200).nullable().optional(),
  timezone: z.string().max(100).nullable().optional(),
  maxRuns: z.number().int().min(1).nullable().optional(),
  endsAt: z.string().nullable().optional(),
  confirm: z.literal(true).optional(),
}).strict();

export function checkRoutes(getDeps: () => CheckRoutesDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const fail = (c: any, status: number, error: string) => c.json({ ok: false, error }, status);
  const manager = (c: any): ConversationCheckManager | Response => getDeps().checks ?? fail(c, 503, "Scheduled checks are not available on this instance");

  app.get("/", async (c) => {
    const m = manager(c);
    if (m instanceof Response) return m;
    const state = c.req.query("state");
    const checks = await m.list({
      ...(c.req.query("session") ? { sessionId: c.req.query("session") } : {}),
      ...(c.req.query("agent") ? { agent: c.req.query("agent") } : {}),
      ...(state && (STATES as readonly string[]).includes(state) ? { states: [state as (typeof STATES)[number]] } : {}),
    });
    return c.json({ ok: true, data: checks });
  });

  app.post("/", async (c) => {
    const m = manager(c);
    if (m instanceof Response) return m;
    const parsed = CreateSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, parsed.error.issues[0]?.message ?? "Invalid check");
    const b = parsed.data;
    const deps = getDeps();
    if (b.agent && !(await deps.agentNames()).includes(b.agent)) return fail(c, 400, `Unknown agent "${b.agent}"`);
    if (!b.prompt?.trim() && !b.message?.trim()) return fail(c, 400, "Say what to do at every run (prompt), or the message to send");
    let sessionId = b.sessionId;
    if (sessionId) {
      if (deps.sessions && !(await deps.sessions.getSession(sessionId))) return fail(c, 404, `Chat session "${sessionId}" not found`);
    } else if (!deps.sessions) {
      return fail(c, 400, "Give the chat session the reports go to (sessionId)");
    }
    let firstRunAt: string | undefined;
    if (b.at) {
      const at = parseCheckTime(b.at, b.timezone);
      if (!at) return fail(c, 400, "at must be a date (\"2026-10-14T09:00\" or ISO)");
      // refused before anything is made (a past time never runs, and its chat would be left behind)
      if (at.getTime() < Date.now() - 60_000) return fail(c, 400, `at ${at.toISOString()} has already passed (now ${new Date().toISOString()}): give a future time`);
      firstRunAt = at.toISOString();
    }
    let target: ConversationCheckTarget | undefined;
    if (b.to) {
      if (!deps.resolveChatTarget) return fail(c, 400, "Sending to a chat needs a Telegram bot on this instance");
      try {
        target = await deps.resolveChatTarget(b.to, { ...(b.agent ? { agent: b.agent } : {}), ...(b.topic !== undefined ? { topic: b.topic } : {}) });
      } catch (err) {
        return fail(c, 400, err instanceof Error ? err.message : String(err));
      }
    }
    // its own chat for the reports is made only now that the input checked out, and deleted again
    // when the check is refused (a bad cron, too many checks): a failed create leaves nothing behind
    const ownSession = !sessionId;
    if (!sessionId) sessionId = await deps.sessions!.create(b.title ?? `Check: ${(b.prompt ?? b.message ?? "").trim().slice(0, 60)}`, b.agent);
    try {
      const check = await m.create({
        sessionId, ...(b.agent ? { agent: b.agent } : {}), prompt: b.prompt ?? "", ...(b.message ? { message: b.message } : {}),
        everyMinutes: b.cron ? 0 : b.everyMinutes ?? 0, ...(b.cron ? { cron: b.cron, ...(b.timezone ? { timezone: b.timezone } : {}) } : {}),
        ...(target ? { target } : {}), ...(b.maxRuns !== undefined ? { maxRuns: b.maxRuns } : {}), ...(b.endsAt ? { endsAt: b.endsAt } : {}),
        ...(firstRunAt ? { firstRunAt } : {}), ...(b.createdBy ? { createdBy: b.createdBy } : {}),
      });
      return c.json({ ok: true, data: check }, 201);
    } catch (err) {
      if (ownSession) await deps.sessions!.deleteSession(sessionId).catch(() => undefined);
      return fail(c, 400, err instanceof Error ? err.message : String(err));
    }
  });

  app.patch("/:id", async (c) => {
    const m = manager(c);
    if (m instanceof Response) return m;
    const parsed = PatchSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, parsed.error.issues[0]?.message ?? "Invalid change");
    const { confirm, ...patch } = parsed.data;
    const id = c.req.param("id");
    try {
      let check = await m.update(id, patch);
      if (!check) return fail(c, 404, "Check not found");
      if (confirm) check = await m.confirm(id) ?? check;
      return c.json({ ok: true, data: check });
    } catch (err) {
      return fail(c, 400, err instanceof Error ? err.message : String(err));
    }
  });

  app.delete("/:id", async (c) => {
    const m = manager(c);
    if (m instanceof Response) return m;
    if (c.req.query("purge") === "true") {
      try {
        const check = await m.delete(c.req.param("id"));
        return check ? c.json({ ok: true, data: { ...check, deleted: true } }) : fail(c, 404, "Check not found");
      } catch (err) {
        return fail(c, 409, err instanceof Error ? err.message : String(err));
      }
    }
    const check = await m.cancel(c.req.param("id"));
    return check ? c.json({ ok: true, data: check }) : fail(c, 404, "Check not found");
  });

  return app;
}

export interface TelegramRoutesDeps {
  listChats?: () => Promise<ReachableChat[]>;
  chatBots?: () => ChatBot[];
  resolveChatTarget?: (to: string, opts?: { agent?: string; topic?: number }) => Promise<ConversationCheckTarget>;
  sendToChat?: (target: ConversationCheckTarget, text: string, agent?: string, files?: string[]) => Promise<string>;
  sendRichToChat?: (target: ConversationCheckTarget, message: TelegramOutbound, agent?: string) => Promise<{ bot: string; ids: number[] }>;
  /** Places, contacts, polls, dice, stickers, edits, reactions, votes (newest first). */
  telegramEvents?: (opts: { channel?: string; kind?: string; chatId?: string; limit?: number }) => unknown[];
  /** Edit, delete, pin, topics: orchestrator.manageTelegram. */
  manageChat?: (target: ConversationCheckTarget, action: TelegramManageAction, agent?: string) => Promise<{ bot: string; topic?: number }>;
  /** Give back a Stars payment (from a payment event: its channel, the payer's id and the charge id). */
  refundStars?: (channel: string, userId: string, chargeId: string) => Promise<void>;
}

const RefundSchema = z.object({ channel: z.string().min(1), userId: z.string().regex(/^\d+$/, "a Telegram user id"), chargeId: z.string().min(1).max(300) }).strict();

const EVENT_KINDS = ["location", "live_location", "venue", "contact", "poll", "dice", "sticker", "edited", "reaction", "poll_answer", "payment", "refund", "app_data"];

const ManageSchema = z.object({
  to: z.string().min(1).max(300),
  agent: z.string().min(1).optional(),
  /** core/telegram-messages.ts TelegramManageAction */
  action: z.record(z.string(), z.unknown()),
}).strict();

const SendSchema = z.object({
  to: z.string().min(1).max(300),
  text: z.string().max(20_000).optional(),
  files: z.array(z.string().min(1)).max(10).optional(),
  /** A rich message (media, album, location, venue, contact, poll, buttons, dice): core/telegram-messages.ts. */
  message: z.record(z.string(), z.unknown()).optional(),
  agent: z.string().min(1).optional(),
  topic: z.number().int().optional(),
}).strict();

export function telegramRoutes(getDeps: () => TelegramRoutesDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const fail = (c: any, status: number, error: string) => c.json({ ok: false, error }, status);

  app.get("/chats", async (c) => {
    const d = getDeps();
    const bots = (d.chatBots?.() ?? []).map((b) => ({ key: b.key, ...(b.agent ? { agent: b.agent } : {}) }));
    return c.json({ ok: true, data: { bots, chats: bots.length && d.listChats ? await d.listChats() : [] } });
  });

  app.get("/events", (c) => {
    const kind = c.req.query("kind");
    if (kind && !EVENT_KINDS.includes(kind)) return fail(c, 400, `kind: ${EVENT_KINDS.join(", ")}`);
    const limit = Number(c.req.query("limit") ?? 50);
    const events = getDeps().telegramEvents?.({
      ...(c.req.query("channel") ? { channel: c.req.query("channel")! } : {}),
      ...(kind ? { kind } : {}),
      ...(c.req.query("chat") ? { chatId: c.req.query("chat")! } : {}),
      limit: Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 50,
    }) ?? [];
    return c.json({ ok: true, data: { events } });
  });

  app.post("/refund", async (c) => {
    const d = getDeps();
    if (!d.refundStars) return fail(c, 503, "There is no Telegram bot on this instance");
    const parsed = RefundSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    try {
      await d.refundStars(parsed.data.channel, parsed.data.userId, parsed.data.chargeId);
      return c.json({ ok: true, data: { refunded: true } });
    } catch (err) {
      return fail(c, 400, err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/manage", async (c) => {
    const d = getDeps();
    if (!d.resolveChatTarget || !d.manageChat || !(d.chatBots?.() ?? []).length) return fail(c, 503, "There is no Telegram bot on this instance");
    const parsed = ManageSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    const b = parsed.data;
    const problem = telegramManageProblem(b.action);
    if (problem) return fail(c, 400, problem);
    try {
      // topics are the group's own: the group itself is the target
      const target = await d.resolveChatTarget(b.to, { ...(b.agent ? { agent: b.agent } : {}) });
      const r = await d.manageChat(target, b.action as unknown as TelegramManageAction, b.agent);
      return c.json({ ok: true, data: { done: true, bot: r.bot, ...(r.topic !== undefined ? { topic: r.topic } : {}), chatId: target.chatId } });
    } catch (err) {
      return fail(c, 400, err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/send", async (c) => {
    const d = getDeps();
    if (!d.resolveChatTarget || !d.sendToChat || !(d.chatBots?.() ?? []).length) return fail(c, 503, "There is no Telegram bot on this instance");
    const parsed = SendSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, parsed.error.issues[0]?.message ?? "Invalid message");
    const b = parsed.data;
    if (b.message) {
      if (b.text || b.files?.length) return fail(c, 400, "A rich message goes alone (no text or files with it)");
      const problem = telegramOutboundProblem(b.message);
      if (problem) return fail(c, 400, problem);
      if (!d.sendRichToChat) return fail(c, 503, "Rich messages are not available here");
    } else if (!b.text?.trim() && !b.files?.length) return fail(c, 400, "Nothing to send (text, files or message)");
    try {
      const target = await d.resolveChatTarget(b.to, { ...(b.agent ? { agent: b.agent } : {}), ...(b.topic !== undefined ? { topic: b.topic } : {}) });
      if (b.message) {
        const r = await d.sendRichToChat!(target, b.message as unknown as TelegramOutbound, b.agent);
        return c.json({ ok: true, data: { sent: true, bot: r.bot, ids: r.ids, to: { chatId: target.chatId, ...(target.name ? { name: target.name } : {}), ...(target.threadId !== undefined ? { threadId: target.threadId } : {}) } } });
      }
      const bot = await d.sendToChat(target, b.text ?? "", b.agent, b.files ?? []);
      return c.json({ ok: true, data: { sent: true, bot, to: { chatId: target.chatId, ...(target.name ? { name: target.name } : {}), ...(target.threadId !== undefined ? { threadId: target.threadId } : {}) } } });
    } catch (err) {
      return fail(c, 400, err instanceof Error ? err.message : String(err));
    }
  });

  return app;
}

/**
 * Chat sessions (the dashboard's conversations with Polpo and with agents): list, read, rename,
 * star, delete. Talking in one is polpo_ask / polpo_agent_chat with its session_id.
 */
import { z } from "zod";
import {
  BAD_CURSOR, DESTRUCTIVE, READ, UPDATE, apiError, apiGet, apiSend, confirmParam, cursorParam, decodeCursor, enc, encodeCursor, fail,
  limitParam, ok, orchestratorLabel, pageBackwards, pageOutput, short,
  type McpDeps, type Register,
} from "./kit.js";

type Session = { id: string; title?: string; createdAt: string; updatedAt: string; messageCount: number; agent?: string | null; starred?: boolean; scope?: string; parentSessionId?: string; channel?: string };
type Message = { id: string; role: string; content: unknown; ts: string; toolCalls?: Array<{ name: string; state?: string }>; attachments?: Array<{ filename?: string; path?: string }> };

const sessionItem = z.object({
  id: z.string(), title: z.string().optional(), agent: z.string().optional(), starred: z.boolean().optional(),
  message_count: z.number().int(), updated_at: z.string(), created_at: z.string(), scope: z.string().optional(),
  channel: z.string().optional(),
});
const messageItem = z.object({ id: z.string(), role: z.string(), ts: z.string(), text: z.string(), tools: z.array(z.string()).optional(), attachments: z.array(z.string()).optional() });

const sessionView = (s: Session) => ({
  id: s.id, ...(s.title ? { title: s.title } : {}), ...(s.agent ? { agent: s.agent } : {}), ...(s.starred ? { starred: true } : {}),
  message_count: s.messageCount ?? 0, updated_at: s.updatedAt, created_at: s.createdAt, ...(s.scope ? { scope: s.scope } : {}),
  ...(s.channel ? { channel: s.channel } : {}),
});
const sessionLine = (polpo: string) => (s: ReturnType<typeof sessionView>) => `- ${s.id}${s.starred ? " ★" : ""} "${short(s.title ?? "(untitled)", 80)}" with ${s.agent ?? polpo}${s.channel ? ` on ${s.channel}` : ""}, ${s.message_count} messages, ${s.updated_at.slice(0, 16).replace("T", " ")}`;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : "")).filter(Boolean).join("\n");
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

/** A message as the model reads it: its text (cut), the tools it used, its attachments; never tool arguments. */
const messageView = (m: Message, full: boolean) => ({
  id: m.id, role: m.role, ts: m.ts, text: full ? textOf(m.content) : short(textOf(m.content), 2000),
  ...(m.toolCalls?.length ? { tools: m.toolCalls.map((t) => t.name) } : {}),
  ...(m.attachments?.length ? { attachments: m.attachments.map((a) => a.filename ?? a.path ?? "file") } : {}),
});

async function loadSessions(deps: McpDeps) {
  const r = await apiGet(deps, "/chat/sessions");
  return r.ok ? { ok: true as const, sessions: ((r.data as { sessions?: Session[] })?.sessions ?? []) } : r;
}

const notFound = (id: string) => fail(`There is no chat session ${id}. Find the id with polpo_chat_sessions_list.`);

export function registerChatTools(tool: Register, deps: McpDeps): void {
  tool("chat", "polpo_chat_sessions_list", {
    title: "List chat sessions",
    description: "Conversations with Polpo and with agents, most recent first (starred first with starred: true): id, title, agent, channel (telegram, whatsapp... for a channel conversation), messages. "
      + "Continue one with polpo_ask or polpo_agent_chat and its session_id; read it with polpo_chat_messages.",
    inputSchema: {
      agent: z.string().optional().describe("Only conversations with this agent ('polpo' for Polpo's own)"),
      starred: z.boolean().optional().describe("true: only starred ones"),
      channel: z.string().optional().describe("Only conversations from this channel (telegram, whatsapp, whatsapp-business, slack...; 'web' for chats in Polpo)"),
      text: z.string().optional().describe("Words in the title"),
      limit: limitParam(20, 100),
      cursor: cursorParam(),
    },
    outputSchema: pageOutput(sessionItem),
    annotations: READ,
  }, async ({ agent, starred, channel, text, limit, cursor }) => {
    const c = decodeCursor(cursor);
    if (!c) return fail(BAD_CURSOR);
    const r = await loadSessions(deps);
    if (!r.ok) return apiError(r, "Listing chat sessions");
    const words = (text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const all = r.sessions
      .filter((s) => (agent === undefined || (agent === "polpo" ? !s.agent : s.agent === agent))
        && (starred === undefined || !!s.starred === starred)
        && (channel === undefined || (channel === "web" ? !s.channel : s.channel === channel))
        && words.every((w) => (s.title ?? "").toLowerCase().includes(w)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(sessionView);
    const n = limit ?? 20;
    const start = c.o ?? 0;
    const items = all.slice(start, start + n);
    const next = start + n < all.length ? encodeCursor({ o: start + n }) : null;
    return ok(`${items.map(sessionLine(await orchestratorLabel(deps))).join("\n") || "No conversations match."}${next ? `\n(more: cursor ${next})` : ""}`, { items, next_cursor: next, total: all.length });
  });

  tool("chat", "polpo_chat_messages", {
    title: "Read a chat session",
    description: "The messages of a conversation, oldest first within the page: the latest page first, older ones with cursor. "
      + "Each message has its text, the tools it used and its attachments (never tool arguments or secrets).",
    inputSchema: {
      id: z.string().min(1).describe("The session's id (polpo_chat_sessions_list, or session_id of polpo_ask / polpo_agent_chat)"),
      full_text: z.boolean().optional().describe("true: whole messages (default: long ones are cut at 2000 characters)"),
      limit: limitParam(20, 100),
      cursor: cursorParam(),
    },
    outputSchema: { ...pageOutput(messageItem), session: sessionItem },
    annotations: READ,
  }, async ({ id, full_text, limit, cursor }) => {
    const r = await apiGet(deps, `/chat/sessions/${enc(id)}/messages`);
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Reading chat session ${id}`);
    const data = r.data as { session: Session; messages: Message[] };
    const p = pageBackwards((data.messages ?? []).map((m) => messageView(m, !!full_text)), limit ?? 20, cursor);
    if (!p) return fail(BAD_CURSOR);
    const session = sessionView(data.session);
    const lines = p.items.map((m) => `[${m.id}] ${m.ts.slice(0, 16).replace("T", " ")} ${m.role}${m.tools ? ` (tools: ${m.tools.join(", ")})` : ""}: ${m.text}`);
    return ok(`${sessionLine(await orchestratorLabel(deps))(session).slice(2)}\n\n${lines.join("\n\n") || "No messages."}${p.next_cursor ? `\n(older: cursor ${p.next_cursor})` : ""}`, { ...p, session });
  });

  // Thread state (docs/autonomy.md §8): where a conversation stands, for a chat or a task
  const threadKind = z.enum(["session", "task"]).optional().describe("session (a chat, default) or task (a task run)");
  const threadText = (d: { header?: string }) => d.header || "This conversation has no thread state yet.";
  tool("chat", "polpo_thread_get", {
    title: "Get a conversation's thread state",
    description: "Where a chat or a task stands: its goal, the topics touched (current, paused, closed, with summaries), the intents being pursued, "
      + "what waits for a person and the facts settled. It is what the agent sees at the top of every turn.",
    inputSchema: { id: z.string().min(1).describe("The chat session's id or the task's id"), kind: threadKind },
    outputSchema: { thread: z.object({ kind: z.string(), id: z.string() }), state: z.any(), header: z.string() },
    annotations: READ,
  }, async ({ id, kind }) => {
    const r = await apiGet(deps, `/threads/${kind ?? "session"}/${enc(id)}`);
    if (!r.ok) return r.status === 404 ? fail(`There is no ${kind === "task" ? "task" : "chat session"} ${id}.`) : apiError(r, `Reading the thread of ${id}`);
    const d = r.data as { thread: { kind: string; id: string }; state: unknown; header: string };
    return ok(threadText(d), d as unknown as Record<string, unknown>);
  });

  tool("chat", "polpo_thread_update", {
    title: "Update a conversation's thread state",
    description: "Change where a chat or a task stands, as the person: its goal (and status), the current topic (opening or switching to one, with its goal, "
      + "summary and entities), closing a topic, settled facts (set or unset) and a note. The agent sees it from its next turn.",
    inputSchema: {
      id: z.string().min(1).describe("The chat session's id or the task's id"),
      kind: threadKind,
      goal: z.string().max(500).nullable().optional().describe("The conversation's goal (null clears it)"),
      goal_status: z.enum(["open", "done", "dropped"]).optional().describe("Mark the goal done or dropped (or open again)"),
      topic: z.string().max(120).optional().describe("Switch to this topic (opened if new)"),
      topic_goal: z.string().max(300).optional().describe("What the current topic aims at"),
      topic_summary: z.string().max(1000).optional().describe("Where the current topic got"),
      close_topic: z.union([z.boolean(), z.string()]).optional().describe("true closes the current topic, or the topic's id or title"),
      facts: z.record(z.string(), z.string()).optional().describe("Settled facts, key → value"),
      unset_facts: z.array(z.string()).optional().describe("Facts to drop, by key"),
      note: z.string().max(500).optional().describe("A short note for the agent"),
    },
    outputSchema: { thread: z.object({ kind: z.string(), id: z.string() }), state: z.any(), header: z.string() },
    annotations: UPDATE,
  }, async ({ id, kind, ...update }) => {
    const fields = Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined));
    if (!Object.keys(fields).length) return fail("Nothing to change: give at least one field.");
    const r = await apiSend(deps, "POST", `/threads/${kind ?? "session"}/${enc(id)}`, { update: fields });
    if (!r.ok) return r.status === 404 ? fail(`There is no ${kind === "task" ? "task" : "chat session"} ${id}.`) : apiError(r, `Updating the thread of ${id}`);
    const d = r.data as { thread: { kind: string; id: string }; state: unknown; header: string };
    return ok(`Updated.\n${threadText(d)}`, { thread: d.thread, state: d.state, header: d.header });
  });

  tool("chat", "polpo_chat_session_update", {
    title: "Rename or star a chat session",
    description: "Rename a conversation, or star / unstar it (starred ones are shown first in the dashboard).",
    inputSchema: {
      id: z.string().min(1).describe("The session's id"),
      title: z.string().trim().min(1).max(200).optional().describe("The new title"),
      starred: z.boolean().optional().describe("true to star it, false to unstar it"),
    },
    outputSchema: { session: sessionItem },
    annotations: UPDATE,
  }, async ({ id, title, starred }) => {
    if (title === undefined && starred === undefined) return fail("Nothing to change: give title or starred.");
    const r = await apiSend(deps, "PATCH", `/chat/sessions/${enc(id)}`, { ...(title !== undefined ? { title } : {}), ...(starred !== undefined ? { starred } : {}) });
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Updating chat session ${id}`);
    const all = await loadSessions(deps);
    const s = all.ok ? all.sessions.find((x) => x.id === id) : undefined;
    const session = s ? sessionView(s) : { id, ...(title ? { title } : {}), ...(starred ? { starred } : {}), message_count: 0, updated_at: "", created_at: "" };
    return ok(`Updated ${id}${title ? `: "${title}"` : ""}${starred !== undefined ? (starred ? " (starred)" : " (unstarred)") : ""}.`, { session });
  });

  tool("chat", "polpo_chat_session_delete", {
    title: "Delete a chat session",
    description: "Delete a conversation and its messages (a reply still running in it is dropped), and by default its files: the attachments uploaded in it "
      + "(a file another conversation also uses stays) and the images it generated or edited. delete_files: false keeps them. It cannot be undone. Needs confirm: true.",
    inputSchema: {
      id: z.string().min(1).describe("The session's id"),
      delete_files: z.boolean().optional().describe("Also delete its attachments and the images it made (default true)"),
      confirm: confirmParam("delete the conversation"),
    },
    outputSchema: { id: z.string(), deleted: z.boolean(), attachments: z.number().optional(), media: z.number().optional() },
    annotations: DESTRUCTIVE,
  }, async ({ id, confirm, delete_files }) => {
    const all = await loadSessions(deps);
    if (!all.ok) return apiError(all, "Listing chat sessions");
    const s = all.sessions.find((x) => x.id === id);
    if (!s) return notFound(id);
    const files = delete_files !== false;
    if (confirm !== true) return fail(`Deleting "${s.title ?? id}" (${s.messageCount} messages with ${s.agent ?? await orchestratorLabel(deps)})${files ? " and its files (attachments, images it made)" : " (its files stay)"} cannot be undone: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/chat/sessions/${enc(id)}${files ? "?files=1" : ""}`);
    if (!r.ok) return apiError(r, `Deleting chat session ${id}`);
    const d = (r.data ?? {}) as { attachments?: number; media?: number };
    return ok(`Deleted chat session ${id}${files ? ` with ${d.attachments ?? 0} attachment(s) and ${d.media ?? 0} image request(s)` : " (its files kept)"}.`,
      { id, deleted: true, ...(files ? { attachments: d.attachments ?? 0, media: d.media ?? 0 } : {}) });
  });
}

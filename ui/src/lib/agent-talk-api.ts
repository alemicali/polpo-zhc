/**
 * Agent conversations — how agents talked to each other (ask_agent / message_agent).
 *
 * Thin client for GET /api/v1/agent-talk plus the pair transcripts (chat sessions of the
 * receiving agent). Same envelope ({ ok, data } / { ok, error }) and auth conventions as the
 * other page-level clients (rooms-api, use-apps): the key goes in a header, never in the URL.
 */
import { apiUrl, config } from "@/lib/config";

/** One exchange between two agents (mirrors AgentExchange in src/server/agent-talk.ts). */
export interface AgentExchange {
  id: string;
  from: string;
  to: string;
  kind: "question" | "handoff" | "escalation";
  message: string;
  status: "working" | "answered" | "failed";
  answer?: string;
  error?: string;
  /** The conversation the writer was in (the answer goes back there). */
  fromSessionId?: string;
  /** The task the writer was working, when it wrote from a task run. */
  fromTaskId?: string;
  /** The pair's conversation (a session of the receiving agent). */
  dmSessionId?: string;
  /** While it is being answered: the turn to follow live (useLiveTurn). */
  turnId?: string;
  startedAt: string;
  answeredAt?: string;
}

/** A pair's conversation: one per direction. */
export interface AgentPair {
  from: string;
  to: string;
  sessionId: string;
  /** Its last message, when known. */
  lastAt?: string;
}

export interface AgentTalkOverview {
  conversations: AgentPair[];
  /** Newest first. */
  recent: AgentExchange[];
}

export interface TranscriptMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  ts: string;
}

async function request<T>(path: string): Promise<T> {
  const headers = new Headers();
  if (config.apiKey) headers.set("authorization", `Bearer ${config.apiKey}`);
  let response: Response;
  try {
    response = await fetch(apiUrl(`/api/v1${path}`), { headers, credentials: "include" });
  } catch {
    throw new Error("Could not reach the Polpo server");
  }
  const body = await response.json().catch(() => null) as { ok?: boolean; data?: unknown; error?: unknown } | null;
  if (!response.ok || !body?.ok) {
    const error = typeof body?.error === "string"
      ? body.error
      : (body?.error as { message?: string } | undefined)?.message;
    throw new Error(error || `Request failed (${response.status})`);
  }
  return body.data as T;
}

export const agentTalkApi = {
  overview: async (): Promise<AgentTalkOverview> => {
    const data = await request<Partial<AgentTalkOverview> | null>("/agent-talk");
    return {
      conversations: Array.isArray(data?.conversations) ? data.conversations : [],
      recent: Array.isArray(data?.recent) ? data.recent : [],
    };
  },
  /** The exchanges going on now. */
  working: async (): Promise<AgentExchange[]> => {
    const data = await request<Partial<AgentTalkOverview> | null>("/agent-talk?working=1");
    return Array.isArray(data?.recent) ? data.recent.filter((x) => x.status === "working") : [];
  },
  /** The newest `limit` messages of a conversation, oldest first; `more`: there are older ones. */
  transcript: async (sessionId: string, limit = 60): Promise<{ messages: TranscriptMessage[]; more: boolean }> => {
    const data = await request<{ messages?: TranscriptMessage[]; hasMore?: boolean } | null>(
      `/chat/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}`,
    );
    return { messages: Array.isArray(data?.messages) ? data.messages : [], more: data?.hasMore === true };
  },
};

export function isAgentExchange(value: unknown): value is AgentExchange {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && typeof v.from === "string" && typeof v.to === "string"
    && typeof v.status === "string";
}

function time(value: string | undefined): number {
  const t = value ? Date.parse(value) : NaN;
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Merge exchanges by id (later copies win: a status update reuses the id) and keep them newest
 * first. Returns `current` itself when nothing changed, so callers can skip a re-render.
 */
export function mergeExchanges(current: AgentExchange[], incoming: AgentExchange[]): AgentExchange[] {
  if (incoming.length === 0) return current;
  const byId = new Map<string, AgentExchange>();
  for (const exchange of current) byId.set(exchange.id, exchange);
  let changed = false;
  for (const exchange of incoming) {
    const existing = byId.get(exchange.id);
    if (existing && JSON.stringify(existing) === JSON.stringify(exchange)) continue;
    // Events trim long texts: keep what the merged copy does not carry.
    byId.set(exchange.id, existing ? { ...existing, ...exchange } : exchange);
    changed = true;
  }
  if (!changed) return current;
  return [...byId.values()].sort((a, b) => time(b.startedAt) - time(a.startedAt));
}

/** Add the pair an exchange belongs to when it is not listed yet. */
export function mergePairs(current: AgentPair[], exchange: AgentExchange): AgentPair[] {
  if (!exchange.dmSessionId) return current;
  if (current.some((p) => p.sessionId === exchange.dmSessionId)) return current;
  return [{ from: exchange.from, to: exchange.to, sessionId: exchange.dmSessionId }, ...current];
}

/** The agents who talk to each other, whoever starts: one entry for both directions. */
export interface AgentCouple {
  key: string;
  /** On the left of the conversation, and on the right. */
  a: string;
  b: string;
  pairs: AgentPair[];
  /** Newest first. */
  exchanges: AgentExchange[];
  lastAt?: string;
}

/** Group the pairs (one per direction) and their exchanges by the two agents, latest first. */
export function groupCouples(pairs: AgentPair[], recent: AgentExchange[]): AgentCouple[] {
  const couples = new Map<string, AgentCouple>();
  const of = (from: string, to: string) => {
    const [a, b] = [from, to].sort((x, y) => x.localeCompare(y)) as [string, string];
    const key = `${a}\n${b}`;
    let couple = couples.get(key);
    if (!couple) couples.set(key, couple = { key, a, b, pairs: [], exchanges: [] });
    return couple;
  };
  const later = (couple: AgentCouple, at: string | undefined) => {
    if (time(at) > time(couple.lastAt)) couple.lastAt = at;
  };
  for (const pair of pairs) {
    const couple = of(pair.from, pair.to);
    couple.pairs.push(pair);
    later(couple, pair.lastAt);
  }
  for (const x of recent) {
    const couple = of(x.from, x.to);
    couple.exchanges.push(x);
    later(couple, x.answeredAt ?? x.startedAt);
  }
  return [...couples.values()].sort((x, y) => time(y.lastAt) - time(x.lastAt));
}

/** What an agent wrote to another at the start of an exchange, and why. */
export interface AgentAsk {
  from: string;
  kind: AgentExchange["kind"];
  text: string;
}

const ASK_INTROS: Array<[RegExp, AgentExchange["kind"]]> = [
  [/^\[([^\]\n]+?) asks you, in the middle of their work[^\]\n]*\]\s*\n?/, "question"],
  [/^\[([^\]\n]+?), who reports to you, escalates this to you[^\]\n]*\]\s*\n?/, "escalation"],
  [/^\[([^\]\n]+?) hands this to you[^\]\n]*\]\s*\n?/, "handoff"],
];

/** A message of an agent to another agent (its first line says who wrote it), or null. */
export function parseAgentAsk(content: string): AgentAsk | null {
  if (!content.startsWith("[")) return null;
  for (const [intro, kind] of ASK_INTROS) {
    const match = intro.exec(content);
    if (match) return { from: match[1]!, kind, text: content.slice(match[0].length) };
  }
  return null;
}

export interface AgentReply {
  agent: string;
  kind: AgentExchange["kind"];
  text: string;
}

/** An answer another agent sent back into a chat (ask_agent / message_agent / escalate), or null. */
const AGENT_REPLY = /^\[([^\]\n]+?) (answered your question|answered your escalation|replied to what you handed them)\]\n?/;

export function parseAgentReply(content: string): AgentReply | null {
  const match = AGENT_REPLY.exec(content);
  if (!match) return null;
  const kind = match[2]!.endsWith("escalation") ? "escalation" : match[2]!.startsWith("answered") ? "question" : "handoff";
  return { agent: match[1]!, kind, text: content.slice(match[0].length) };
}

/** One message of two agents' conversation. */
export interface TalkItem {
  id: string;
  /** Who writes, and to whom. */
  from: string;
  to: string;
  ts: string;
  text: string;
  /** Set on what starts an exchange; an answer has none. */
  kind?: AgentExchange["kind"];
  exchange?: AgentExchange;
}

/** The two directions' messages in one conversation, oldest first. */
export function talkItems(couple: AgentCouple, transcripts: Record<string, TranscriptMessage[]>): TalkItem[] {
  const items: TalkItem[] = [];
  for (const pair of couple.pairs) {
    const exchanges = couple.exchanges.filter((x) => x.dmSessionId === pair.sessionId);
    let current: AgentExchange | undefined;
    for (const m of transcripts[pair.sessionId] ?? []) {
      if (m.role === "user") {
        const ask = parseAgentAsk(m.content);
        // a message without the agent's opening line is a person's, written in this conversation
        current = ask ? exchanges.find((x) => ask.text.startsWith(x.message.slice(0, 1500)) && Math.abs(Date.parse(x.startedAt) - Date.parse(m.ts)) < 15 * 60_000) : undefined;
        items.push({ id: m.id, from: ask ? pair.from : "You", to: pair.to, ts: m.ts, text: ask?.text ?? m.content, kind: ask?.kind ?? "question", ...(current ? { exchange: current } : {}) });
      } else if (m.role === "assistant" && m.content.trim() && current?.status !== "working") {
        items.push({ id: m.id, from: pair.to, to: pair.from, ts: m.ts, text: m.content, ...(current ? { exchange: current } : {}) });
      }
    }
  }
  return items.sort((x, y) => Date.parse(x.ts) - Date.parse(y.ts));
}

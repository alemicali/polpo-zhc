/**
 * Thread state: the small ledger every conversation keeps — its goal, the topics touched (and the
 * one in progress), the intents being pursued, what waits for a person and the facts settled so
 * far. It is an append-only log of events; the current state is a fold of them (docs/autonomy.md §8).
 *
 * A thread is a chat session or a task run. Writers: the system (intents, approvals, task
 * lifecycle), the model (`thread_update`), a post-turn review and the person (the Contesto panel).
 */

export type ThreadKind = "session" | "task";
export interface ThreadRef { kind: ThreadKind; id: string }

export type ThreadEventSource = "model" | "system" | "review" | "person";

export type ThreadEventType =
  | "goal.set" | "goal.status"
  | "topic.open" | "topic.switch" | "topic.update" | "topic.close" | "topic.merge"
  | "fact.set" | "fact.unset"
  | "intent.link" | "intent.progress"
  | "approval.pending" | "approval.resolved"
  | "note";

export const THREAD_EVENT_TYPES: readonly ThreadEventType[] = [
  "goal.set", "goal.status", "topic.open", "topic.switch", "topic.update", "topic.close", "topic.merge",
  "fact.set", "fact.unset", "intent.link", "intent.progress", "approval.pending", "approval.resolved", "note",
];

export interface ThreadEvent {
  id: string;
  thread: ThreadRef;
  /** 1-based, strictly increasing per thread. */
  seq: number;
  ts: string;
  source: ThreadEventSource;
  type: ThreadEventType;
  payload: Record<string, unknown>;
}

/** An event before the store numbers it. */
export type NewThreadEvent = Pick<ThreadEvent, "source" | "type" | "payload">;

export type TopicStatus = "active" | "paused" | "closed";
export interface TopicSpan { fromMessageId?: string; toMessageId?: string; from: string; to?: string }
export interface Topic {
  id: string;
  title: string;
  status: TopicStatus;
  goal?: string;
  summary?: string;
  entities?: string[];
  /** When it was discussed (message ids when known, times always), in order. */
  spans: TopicSpan[];
}
export interface ThreadGoal { text: string; criteria?: string; status: "open" | "done" | "dropped"; planItemId?: string }
export interface ThreadIntentRef { intentId: string; title?: string; topicId?: string; status: string; step?: number; of?: number }
export interface ThreadPending { approvalId: string; title: string; topicId?: string }
export interface ThreadFact { key: string; value: string; topicId?: string }
export interface ThreadNote { ts: string; text: string; topicId?: string; source: ThreadEventSource }

export interface ThreadState {
  goal?: ThreadGoal;
  topics: Topic[];
  currentTopicId?: string;
  intents: ThreadIntentRef[];
  pending: ThreadPending[];
  facts: ThreadFact[];
  /** The latest notes (at most 20). */
  notes: ThreadNote[];
  seq: number;
  updatedAt?: string;
}

export interface ThreadStateStore {
  /** Events after `afterSeq` (all when omitted), oldest first. */
  events(thread: ThreadRef, afterSeq?: number): Promise<ThreadEvent[]>;
  /** Appends events, numbering them after the thread's last one; returns them as stored. */
  append(thread: ThreadRef, events: NewThreadEvent[]): Promise<ThreadEvent[]>;
  /** Copies the events of `from` to `to` (a forked chat keeps its context), up to `untilTs` when given. */
  copy(from: ThreadRef, to: ThreadRef, opts?: { untilTs?: string }): Promise<number>;
  /** Removes the thread's events. */
  remove(thread: ThreadRef): Promise<void>;
}

export const MAX_TOPICS = 40;
export const MAX_FACTS = 60;
const MAX_NOTES = 20;
const MAX_TEXT = 2000;

export function emptyThreadState(): ThreadState {
  return { topics: [], intents: [], pending: [], facts: [], notes: [], seq: 0 };
}

const str = (v: unknown, max = MAX_TEXT): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;

export function topicIdFor(title: string): string {
  const slug = title.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug || "topic";
}

function closeSpan(topic: Topic, ts: string, messageId?: string): void {
  const last = topic.spans[topic.spans.length - 1];
  if (last && !last.to) { last.to = ts; if (messageId) last.toMessageId = messageId; }
}

function openSpan(topic: Topic, ts: string, messageId?: string): void {
  const last = topic.spans[topic.spans.length - 1];
  if (last && !last.to) return;
  topic.spans.push({ from: ts, ...(messageId ? { fromMessageId: messageId } : {}) });
}

/** Applies one event to the state (in place). Unknown or malformed events are skipped. */
export function applyThreadEvent(state: ThreadState, e: ThreadEvent): ThreadState {
  const p = e.payload ?? {};
  const messageId = str(p.messageId, 100);
  const findTopic = (id?: string) => (id ? state.topics.find((t) => t.id === id) : undefined);
  const current = () => findTopic(state.currentTopicId);
  switch (e.type) {
    case "goal.set": {
      const text = str(p.text);
      if (text) state.goal = { text, status: "open", ...(str(p.criteria) ? { criteria: str(p.criteria)! } : {}), ...(str(p.planItemId, 100) ? { planItemId: str(p.planItemId, 100)! } : {}) };
      else if (p.text === null) delete state.goal;
      break;
    }
    case "goal.status": {
      if (state.goal && (p.status === "open" || p.status === "done" || p.status === "dropped")) state.goal.status = p.status;
      break;
    }
    case "topic.open":
    case "topic.switch": {
      const title = str(p.title, 120);
      const id = str(p.id, 60) ?? (title ? topicIdFor(title) : undefined);
      if (!id) break;
      let topic = findTopic(id);
      if (!topic) {
        if (!title) break;
        if (state.topics.length >= MAX_TOPICS) {
          const oldest = state.topics.findIndex((t) => t.status === "closed");
          if (oldest < 0) break;
          state.topics.splice(oldest, 1);
        }
        topic = { id, title, status: "active", spans: [] };
        state.topics.push(topic);
      }
      const prev = current();
      if (prev && prev.id !== topic.id) {
        closeSpan(prev, e.ts, messageId);
        if (prev.status === "active") prev.status = "paused";
      }
      topic.status = "active";
      if (str(p.goal)) topic.goal = str(p.goal);
      if (title && title !== topic.title && e.type === "topic.open") topic.title = title;
      openSpan(topic, e.ts, messageId);
      state.currentTopicId = topic.id;
      break;
    }
    case "topic.update": {
      const topic = findTopic(str(p.id, 60)) ?? current();
      if (!topic) break;
      if (str(p.title, 120)) topic.title = str(p.title, 120)!;
      if (str(p.goal)) topic.goal = str(p.goal);
      if (str(p.summary, 4000)) topic.summary = str(p.summary, 4000);
      if (Array.isArray(p.entities)) topic.entities = [...new Set([...(topic.entities ?? []), ...p.entities.filter((x): x is string => typeof x === "string").map((x) => x.slice(0, 120))])].slice(-30);
      break;
    }
    case "topic.close": {
      const topic = findTopic(str(p.id, 60)) ?? current();
      if (!topic) break;
      closeSpan(topic, e.ts, messageId);
      topic.status = "closed";
      if (str(p.summary, 4000)) topic.summary = str(p.summary, 4000);
      if (state.currentTopicId === topic.id) delete state.currentTopicId;
      break;
    }
    case "topic.merge": {
      const into = findTopic(str(p.into, 60));
      const from = findTopic(str(p.id, 60));
      if (!into || !from || into === from) break;
      into.spans = [...into.spans, ...from.spans].sort((a, b) => a.from.localeCompare(b.from));
      into.entities = [...new Set([...(into.entities ?? []), ...(from.entities ?? [])])];
      if (!into.summary && from.summary) into.summary = from.summary;
      state.topics = state.topics.filter((t) => t !== from);
      for (const f of state.facts) if (f.topicId === from.id) f.topicId = into.id;
      for (const i of state.intents) if (i.topicId === from.id) i.topicId = into.id;
      for (const a of state.pending) if (a.topicId === from.id) a.topicId = into.id;
      if (state.currentTopicId === from.id) state.currentTopicId = into.id;
      break;
    }
    case "fact.set": {
      const key = str(p.key, 120);
      const value = str(p.value, 1000);
      if (!key || !value) break;
      const topicId = str(p.topicId, 60) ?? state.currentTopicId;
      const existing = state.facts.find((f) => f.key.toLowerCase() === key.toLowerCase());
      if (existing) { existing.value = value; if (topicId) existing.topicId = topicId; }
      else {
        state.facts.push({ key, value, ...(topicId ? { topicId } : {}) });
        if (state.facts.length > MAX_FACTS) state.facts.shift();
      }
      break;
    }
    case "fact.unset": {
      const key = str(p.key, 120)?.toLowerCase();
      if (key) state.facts = state.facts.filter((f) => f.key.toLowerCase() !== key);
      break;
    }
    case "intent.link":
    case "intent.progress": {
      const intentId = str(p.intentId, 100);
      if (!intentId) break;
      let ref = state.intents.find((i) => i.intentId === intentId);
      if (!ref) {
        if (e.type !== "intent.link") break;
        ref = { intentId, status: str(p.status, 30) ?? "proposed" };
        const topicId = str(p.topicId, 60) ?? state.currentTopicId;
        if (topicId) ref.topicId = topicId;
        state.intents.push(ref);
      }
      if (str(p.title, 200)) ref.title = str(p.title, 200);
      if (str(p.status, 30)) ref.status = str(p.status, 30)!;
      if (typeof p.step === "number") ref.step = p.step;
      if (typeof p.of === "number") ref.of = p.of;
      break;
    }
    case "approval.pending": {
      const approvalId = str(p.approvalId, 100);
      if (!approvalId || state.pending.some((a) => a.approvalId === approvalId)) break;
      const topicId = str(p.topicId, 60) ?? state.currentTopicId;
      state.pending.push({ approvalId, title: str(p.title, 200) ?? "approval", ...(topicId ? { topicId } : {}) });
      break;
    }
    case "approval.resolved": {
      const approvalId = str(p.approvalId, 100);
      if (approvalId) state.pending = state.pending.filter((a) => a.approvalId !== approvalId);
      break;
    }
    case "note": {
      const text = str(p.text, 1000);
      if (!text) break;
      state.notes.push({ ts: e.ts, text, source: e.source, ...(state.currentTopicId ? { topicId: state.currentTopicId } : {}) });
      if (state.notes.length > MAX_NOTES) state.notes.shift();
      break;
    }
    default:
      break;
  }
  state.seq = Math.max(state.seq, e.seq);
  state.updatedAt = e.ts;
  return state;
}

export function foldThreadEvents(events: readonly ThreadEvent[], base: ThreadState = emptyThreadState()): ThreadState {
  const state = structuredClone(base);
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) applyThreadEvent(state, e);
  return state;
}

export function isThreadStateEmpty(s: ThreadState): boolean {
  return !s.goal && !s.topics.length && !s.intents.length && !s.pending.length && !s.facts.length;
}

/**
 * The compact header added at the end of the system prompt every turn: where the conversation
 * stands. Empty when there is nothing to say (a new conversation).
 */
export function renderThreadHeader(s: ThreadState, opts: { maxChars?: number } = {}): string {
  if (isThreadStateEmpty(s)) return "";
  const max = opts.maxChars ?? 2500;
  const lines: string[] = ["## This conversation so far (thread state)"];
  if (s.goal) lines.push(`- Goal (${s.goal.status}): ${s.goal.text}${s.goal.criteria ? ` — done when: ${s.goal.criteria}` : ""}`);
  const cur = s.topics.find((t) => t.id === s.currentTopicId);
  if (cur) lines.push(`- Topic now: ${cur.title} [${cur.id}]${cur.goal ? ` — aim: ${cur.goal}` : ""}`);
  // where the current topic got (its summary): coming back to a topic brings it back
  if (cur?.summary) lines.push(`  Where it stands: ${cur.summary.replace(/\s*\n\s*/g, " / ").slice(0, 500)}`);
  const others = s.topics.filter((t) => t.id !== s.currentTopicId && t.status !== "closed");
  if (others.length) lines.push(`- Paused topics: ${others.map((t) => `${t.title} [${t.id}]`).join(", ")}`);
  const closed = s.topics.filter((t) => t.status === "closed").length;
  if (closed) lines.push(`- Closed topics: ${closed}`);
  const intents = s.intents.filter((i) => !["completed", "rejected", "expired", "revoked"].includes(i.status));
  if (intents.length) lines.push(`- Intents: ${intents.map((i) => `${i.title ?? i.intentId} (${i.status}${i.step ? `, step ${i.step}${i.of ? `/${i.of}` : ""}` : ""})`).join("; ")}`);
  if (s.pending.length) lines.push(`- Waiting for the person: ${s.pending.map((a) => a.title).join("; ")}`);
  if (s.facts.length) lines.push(`- Facts: ${s.facts.slice(-15).map((f) => `${f.key}: ${f.value}`).join("; ")}`);
  lines.push("Keep it current with thread_update when the goal or topic changes, or a fact is settled.");
  let out = lines.join("\n");
  if (out.length > max) out = `${out.slice(0, max - 1)}…`;
  return out;
}

/** Validates events coming from outside (REST, tools): known type and an object payload. */
export function parseNewThreadEvents(input: unknown, source: ThreadEventSource): NewThreadEvent[] {
  const list = Array.isArray(input) ? input : [input];
  const out: NewThreadEvent[] = [];
  for (const raw of list) {
    const r = raw as { type?: unknown; payload?: unknown } | null;
    if (!r || typeof r.type !== "string" || !THREAD_EVENT_TYPES.includes(r.type as ThreadEventType)) continue;
    const payload = r.payload && typeof r.payload === "object" && !Array.isArray(r.payload) ? (r.payload as Record<string, unknown>) : {};
    out.push({ source, type: r.type as ThreadEventType, payload });
  }
  return out.slice(0, 50);
}

export function isValidThreadEvent(v: unknown): v is ThreadEvent {
  const e = v as Partial<ThreadEvent> | null;
  return !!e && typeof e.id === "string" && typeof e.seq === "number" && typeof e.ts === "string"
    && typeof e.type === "string" && THREAD_EVENT_TYPES.includes(e.type as ThreadEventType)
    && !!e.thread && (e.thread.kind === "session" || e.thread.kind === "task") && typeof e.thread.id === "string";
}

/** What the model passes to `thread_update`: plain fields, turned into events. */
export interface ThreadUpdateArgs {
  goal?: string | null;
  goal_criteria?: string;
  goal_status?: "open" | "done" | "dropped";
  /** Switch to this topic (opened when new): a short title, or the [id] of a known one. */
  topic?: string;
  topic_goal?: string;
  topic_summary?: string;
  entities?: string[];
  /** Close the current topic (or the one named), with a final summary when given. */
  close_topic?: boolean | string;
  facts?: Record<string, string>;
  unset_facts?: string[];
  note?: string;
}

export const THREAD_UPDATE_DESCRIPTION =
  "Keep this conversation's thread state current: its overall goal, the topic you are on (switching "
  + "when the person changes subject, and back), what each topic aims at and where it got (summary), "
  + "the facts settled (prices, names, dates, decisions) and short notes. It is shown to you at the top "
  + "of every turn and to the person in the chat's Context panel. Call it when the goal or the topic changes, "
  + "a fact is settled or a topic is done — not every turn. Only the fields you pass change.";

export function threadUpdateToEvents(a: ThreadUpdateArgs, state: ThreadState, messageId?: string): NewThreadEvent[] {
  const out: NewThreadEvent[] = [];
  const ev = (type: ThreadEventType, payload: Record<string, unknown>) => out.push({ source: "model", type, payload: { ...payload, ...(messageId ? { messageId } : {}) } });
  if (a.goal === null) ev("goal.set", { text: null });
  else if (typeof a.goal === "string" && a.goal.trim()) ev("goal.set", { text: a.goal, ...(a.goal_criteria ? { criteria: a.goal_criteria } : {}) });
  if (a.goal_status) ev("goal.status", { status: a.goal_status });
  if (typeof a.topic === "string" && a.topic.trim()) {
    const raw = a.topic.trim();
    const byId = /^\[?([a-z0-9-]+)\]?$/.exec(raw);
    const known = state.topics.find((t) => t.id === (byId?.[1] ?? "") || t.title.toLowerCase() === raw.toLowerCase())
      ?? state.topics.find((t) => t.id === topicIdFor(raw));
    if (known) ev("topic.switch", { id: known.id, ...(a.topic_goal ? { goal: a.topic_goal } : {}) });
    else ev("topic.open", { title: raw.replace(/^\[|\]$/g, ""), ...(a.topic_goal ? { goal: a.topic_goal } : {}) });
  } else if (a.topic_goal) ev("topic.update", { goal: a.topic_goal });
  if (a.topic_summary || a.entities?.length) ev("topic.update", { ...(a.topic_summary ? { summary: a.topic_summary } : {}), ...(a.entities?.length ? { entities: a.entities } : {}) });
  for (const [key, value] of Object.entries(a.facts ?? {})) if (typeof value === "string") ev("fact.set", { key, value });
  for (const key of a.unset_facts ?? []) ev("fact.unset", { key });
  if (a.note) ev("note", { text: a.note });
  if (a.close_topic) {
    const id = typeof a.close_topic === "string" ? (state.topics.find((t) => t.id === a.close_topic || t.title.toLowerCase() === String(a.close_topic).toLowerCase())?.id) : undefined;
    ev("topic.close", { ...(id ? { id } : {}), ...(a.topic_summary ? { summary: a.topic_summary } : {}) });
  }
  return out;
}

/** JSON schema of `thread_update`'s parameters (shared by the chat tool, task tool and harness host tool). */
export const THREAD_UPDATE_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    goal: { type: ["string", "null"], description: "The conversation's overall goal, in one sentence (null clears it)." },
    goal_criteria: { type: "string", description: "When the goal counts as reached." },
    goal_status: { type: "string", enum: ["open", "done", "dropped"] },
    topic: { type: "string", description: "The topic you are on now: a short title (e.g. \"Vinted · giacca di pelle\") or the [id] of a known topic to go back to it." },
    topic_goal: { type: "string", description: "What this topic aims at." },
    topic_summary: { type: "string", description: "Where this topic got: decisions, what is done, what is left." },
    entities: { type: "array", items: { type: "string" }, description: "Things this topic is about (items, people, listings, files)." },
    close_topic: { type: ["boolean", "string"], description: "true closes the current topic; a title or id closes that one." },
    facts: { type: "object", additionalProperties: { type: "string" }, description: "Facts settled, as key: value (\"prezzo minimo\": \"40 €\")." },
    unset_facts: { type: "array", items: { type: "string" } },
    note: { type: "string", description: "A short note worth keeping." },
  },
} as const;

// ── Post-turn review (docs/autonomy.md §8) ─────────────────────────────────

/**
 * The prompt of the cheap review run after a chat turn in which the model did not call
 * thread_update: it fills in a missed topic switch, the topic's summary and settled facts.
 */
export function buildThreadReviewPrompt(state: ThreadState, userText: string, assistantText: string): { systemPrompt: string; prompt: string } {
  const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);
  const topics = state.topics.filter((t) => t.status !== "closed").map((t) => `- ${t.title} [${t.id}]${t.id === state.currentTopicId ? " (current)" : ""}${t.summary ? `: ${cut(t.summary.replace(/\s+/g, " "), 200)}` : ""}`).join("\n") || "(none)";
  const facts = state.facts.slice(-15).map((f) => `- ${f.key}: ${f.value}`).join("\n") || "(none)";
  return {
    systemPrompt: "You keep a conversation's thread state current: the topic it is on, where that topic stands, and settled facts. You read the latest exchange and answer with JSON only. Do NOT answer the user.",
    prompt: `<thread-state>\nGoal: ${state.goal?.text ?? "(none)"}\nTopics:\n${topics}\nFacts:\n${facts}\n</thread-state>\n\n<latest-exchange>\nUSER: ${cut(userText, 4000)}\n\nASSISTANT: ${cut(assistantText, 4000)}\n</latest-exchange>\n\n`
      + "Answer with one JSON object and nothing else, with only the fields that changed:\n"
      + "{\"topic\": \"title of the topic now, or the [id] of a known one\", \"topic_summary\": \"where this topic stands in 1-3 short lines\", \"facts\": {\"key\": \"value\"}, \"goal\": \"the overall goal, only when there is none yet\"}\n"
      + "Rules: set \"topic\" only when the person moved to a different subject (small talk is not a topic). Facts are settled things (names, prices, dates, decisions), not guesses. Same language as the conversation. Nothing changed: {}.",
  };
}

/** The review's answer as thread_update arguments (only the fields it may set); undefined when empty or not JSON. */
export function parseThreadReview(text: string): ThreadUpdateArgs | undefined {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return undefined;
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(m[0]); } catch { return undefined; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const str = (v: unknown, n: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
  const out: ThreadUpdateArgs = {};
  const topic = str(raw.topic, 120); if (topic) out.topic = topic;
  const summary = str(raw.topic_summary, 1000); if (summary) out.topic_summary = summary;
  const goal = str(raw.goal, 300); if (goal) out.goal = goal;
  if (raw.facts && typeof raw.facts === "object" && !Array.isArray(raw.facts)) {
    const facts = Object.fromEntries(Object.entries(raw.facts as Record<string, unknown>)
      .filter(([k, v]) => k.trim() && typeof v === "string" && v.trim()).slice(0, 10)
      .map(([k, v]) => [k.trim().slice(0, 60), (v as string).trim().slice(0, 300)]));
    if (Object.keys(facts).length) out.facts = facts;
  }
  return Object.keys(out).length ? out : undefined;
}


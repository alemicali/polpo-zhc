/**
 * Chat session storage — persists conversation threads across TUI restarts.
 * Nomenclature aligned with OpenCode: Session, Message, SessionStore.
 */

export type MessageRole = "user" | "assistant";

export type ToolCallState = "preparing" | "calling" | "completed" | "error" | "interrupted";

/** An image a tool returned in a chat (a connector's camera snapshot…), saved in the media log. */
export interface ToolCallImage {
  /** The media log entry (img_…). */
  mediaId: string;
  index: number;
  /** Its API path (GET, authenticated): /api/v1/media/images/<mediaId>/<index>. */
  url: string;
  mimeType: string;
}

export interface ToolCallInfo {
  /** Tool call ID from the LLM */
  id: string;
  /** Tool name (e.g. "create_task", "get_status") */
  name: string;
  /** Tool input arguments (present when state was "calling") */
  arguments?: Record<string, unknown>;
  /** Tool execution result (present when state is "completed" or "error") */
  result?: string;
  /** Final state of the tool call */
  state: ToolCallState;
  /** Images the tool returned, shown to the person in the chat. */
  images?: ToolCallImage[];
}

/** Ordered assistant render timeline. Tool segments reference toolCalls by id. */
export type MessageSegment =
  | { type: "text"; content: string }
  | { type: "thinking"; content: string }
  | { type: "tool"; toolId: string };

export interface Message {
  id: string;              // nanoid(10)
  role: MessageRole;
  content: string;
  ts: string;              // ISO timestamp
  /** Tool calls executed during this assistant message (only for role=assistant) */
  toolCalls?: ToolCallInfo[];
  /** Ordered render timeline preserving text/reasoning/tool interleaving. */
  segments?: MessageSegment[];
}

export interface Session {
  id: string;              // nanoid(10)
  title?: string;          // first 60 chars of first message
  createdAt: string;       // ISO timestamp
  updatedAt: string;       // ISO timestamp
  messageCount: number;
  /** Agent name when this session targets a specific agent (agent-direct mode). Null/undefined for orchestrator sessions. */
  agent?: string;
  /** Whether the session is starred. When true, the UI surfaces it in a dedicated section above the normal list. */
  starred?: boolean;
  /**
   * Channel conversation the session belongs to (e.g. "telegram:group:-100…" for a Telegram group).
   * Scoped sessions are never resumed as someone's "latest" chat: what is said there stays there.
   */
  scope?: string;
  /** Session this one was branched from ("fork from here"). */
  parentSessionId?: string;
  /** Message of the parent session the branch starts after (the last message copied). */
  forkMessageId?: string;
}

/** Sessions of agent endpoints' users (docs/agent-endpoints.md): theirs, not the instance's chats. */
export const ENDPOINT_SCOPE_PREFIX = "endpoint:";
export const isEndpointScope = (scope: string | undefined | null): boolean => !!scope && scope.startsWith(ENDPOINT_SCOPE_PREFIX);

/**
 * Where the scheduled checks of a chat do their work: one session per chat, shared by all its
 * checks, so their runs (and the "nothing to report" answers) stay out of the chat and out of the
 * chat list. The UI shows it under the chat it reports to; deleting the chat deletes it.
 */
export const CHECK_RUNS_SCOPE_PREFIX = "check-runs:";
export const checkRunsScope = (sessionId: string): string => `${CHECK_RUNS_SCOPE_PREFIX}${sessionId}`;
/** The chat a check-runs session reports to (undefined for any other session). */
export const checkRunsParent = (scope: string | undefined | null): string | undefined =>
  scope && scope.startsWith(CHECK_RUNS_SCOPE_PREFIX) ? scope.slice(CHECK_RUNS_SCOPE_PREFIX.length) || undefined : undefined;

export interface CreateSessionOptions {
  scope?: string;
}

export interface ForkSessionOptions {
  /** Title of the new session (defaults to the parent's title). */
  title?: string;
}

export interface ForkSessionResult {
  session: Session;
  /** Parent message id → id of its copy in the new session, for every copied message. */
  messageIds: Record<string, string>;
}

/** A full-text search over the messages of every session (SessionStore.searchMessages). */
export interface MessageSearchQuery {
  /**
   * Words to find, already folded (lowercase, no diacritics, light stemming): a message matches
   * when it contains every word, each as a word prefix ("agent" finds "agente", "agenti").
   */
  terms: string[];
  /** Most hits (default 50), newest first. */
  limit?: number;
}

export interface MessageSearchHit {
  sessionId: string;
  messageId: string;
  role: MessageRole;
  /** The message text (may be clipped by the store to a few kilobytes). */
  content: string;
  ts: string;
}

export interface SessionStore {
  create(title?: string, agent?: string, opts?: CreateSessionOptions): Promise<string>;
  addMessage(sessionId: string, role: MessageRole, content: string, toolCalls?: ToolCallInfo[], segments?: MessageSegment[]): Promise<Message>;
  /** Update the content of an existing message (e.g. finalize a streaming response). */
  updateMessage(sessionId: string, messageId: string, content: string, toolCalls?: ToolCallInfo[], segments?: MessageSegment[]): Promise<boolean>;
  getMessages(sessionId: string): Promise<Message[]>;
  getRecentMessages(sessionId: string, limit: number): Promise<Message[]>;
  /**
   * Messages after `messageId` in getMessages() order, or undefined when that message is not in
   * the session. Optional: callers fall back to getMessages().
   */
  getMessagesAfter?(sessionId: string, messageId: string): Promise<Message[] | undefined>;
  listSessions(): Promise<Session[]>;
  getSession(sessionId: string): Promise<Session | undefined>;
  /**
   * Get the most recent unscoped session, optionally filtered by agent name. Pass `null` to match
   * only orchestrator sessions. Sessions with a scope (group conversations) are skipped.
   */
  getLatestSession(agent?: string | null): Promise<Session | undefined>;
  /** Rename (update the title of) an existing session. */
  renameSession(sessionId: string, title: string): Promise<boolean>;
  /** Star or unstar a session. Does NOT bump updatedAt (preserves recent ordering). */
  setStarred(sessionId: string, starred: boolean): Promise<boolean>;
  deleteSession(sessionId: string): Promise<boolean>;
  /**
   * Branch a conversation: a new session (same agent and scope) holding copies of every message
   * up to and including `messageId`, with new ids and the original timestamps, written at once.
   * Returns undefined when the session or the message does not exist. Optional for custom stores.
   */
  forkSession?(sessionId: string, messageId: string, opts?: ForkSessionOptions): Promise<ForkSessionResult | undefined>;
  prune(keepSessions: number): Promise<number>;
  /**
   * Messages of any session that contain every term (word prefixes), newest first. Optional: the
   * SQL stores use the database's full-text index (SQLite FTS5, PostgreSQL tsvector); callers fall
   * back to a bounded scan when it is missing.
   */
  searchMessages?(query: MessageSearchQuery): Promise<MessageSearchHit[]>;
  close(): Promise<void> | void;
}

// ── Chat queue ─────────────────────────────────────────────────────────

/** A prompt waiting to be sent to a chat session after the running turn. */
export interface ChatQueueItem {
  id: string;
  sessionId: string;
  content: string;
  /**
   * Set on a message that must go out next whatever auto-send says: a steer that missed its turn
   * (the id the client knows it by) or a prompt the user asked to send now while busy.
   */
  steerId?: string;
  createdAt: string;
}

export interface ChatQueueState {
  /** Items in send order (head first). */
  items: ChatQueueItem[];
  /** Send the head automatically when a turn completes (default true). */
  autoSend: boolean;
  /**
   * Auto-send is held because the last turn did not complete normally ("error", "aborted",
   * "interactive", "max_turns"): queued prompts wait until a turn completes or the user resumes.
   */
  hold?: string;
}

/**
 * Per-session prompt queue, kept on the server so it survives reloads and is shared by every
 * device looking at the session.
 */
export interface ChatQueueStore {
  get(sessionId: string): Promise<ChatQueueState>;
  /** Append (or, with `front`, prepend) an item; `steerId` marks it to be sent next (see ChatQueueItem). */
  add(sessionId: string, content: string, opts?: { front?: boolean; steerId?: string }): Promise<ChatQueueItem>;
  update(sessionId: string, id: string, content: string): Promise<ChatQueueItem | undefined>;
  remove(sessionId: string, id: string): Promise<ChatQueueItem | undefined>;
  /** Reorder: `ids` lists the items in their new order; ids not listed keep their relative order after them. */
  reorder(sessionId: string, ids: string[]): Promise<ChatQueueItem[]>;
  clear(sessionId: string): Promise<number>;
  /** Remove and return the head, if any. */
  shift(sessionId: string): Promise<ChatQueueItem | undefined>;
  /** Turn auto-send on/off; either way it clears a hold. */
  setAutoSend(sessionId: string, autoSend: boolean): Promise<void>;
  /** Hold auto-send after a turn that did not complete (reason), or release it (null). */
  setHold?(sessionId: string, reason: string | null): Promise<void>;
  /** Drop the queue and its settings (the session was deleted). */
  deleteSession(sessionId: string): Promise<void>;
  /** Sessions that have queued prompts (to resume auto-send after a restart). */
  sessionsWithItems?(): Promise<string[]>;
}

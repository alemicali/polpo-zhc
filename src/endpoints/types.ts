/**
 * Agent endpoints: a public API for one agent (docs/agent-endpoints.md).
 *
 * An app's backend (or its users' browsers, with a short-lived user token) calls
 * `POST /a/{id}/runs`; the endpoint runs its agent in a **user context** — the run sees only that
 * user's conversation, memory and files, never the instance's — either as one chat **turn**
 * (answered in the same request, streamed) or as a Polpo **task** on a fresh remote machine
 * (answered with a run to watch). Runs are watched reactively: `GET /a/{id}/runs/{run}/watch` is
 * a snapshot followed by versioned JSON Patch operations.
 */
import type { EngineSelection } from "@polpo-ai/core";

/** How an endpoint runs its agent: one chat turn, or a task on a fresh remote machine. */
export type EndpointMode = "turn" | "task";
export const ENDPOINT_MODES: readonly EndpointMode[] = ["turn", "task"];

/**
 * How an endpoint can be called (one or more, chosen by its owner):
 *   runs    the endpoint's own API (POST /a/{id}/runs, reactive watch): every mode
 *   openai  OpenAI Chat Completions compatible (POST /a/{id}/v1/chat/completions): turn mode only
 *   voice   a realtime voice conversation (ElevenLabs Agents does speech, turn-taking and voice;
 *           the agent answers through the openai protocol): turn mode only, needs openai
 */
export type EndpointProtocol = "runs" | "openai" | "voice";
export const ENDPOINT_PROTOCOLS: readonly EndpointProtocol[] = ["runs", "openai", "voice"];
export const DEFAULT_PROTOCOLS: readonly EndpointProtocol[] = ["runs"];
export const protocolsOf = (e: { protocols?: EndpointProtocol[] }): EndpointProtocol[] => e.protocols?.length ? e.protocols : [...DEFAULT_PROTOCOLS];

/** The voice protocol: an ElevenLabs agent that speaks with the endpoint's agent as its brain. */
export interface EndpointVoice {
  provider: "elevenlabs";
  /** The ElevenLabs agent Polpo created for this endpoint (it keeps it in sync, deletes it with the endpoint). */
  agentId?: string;
  /** ElevenLabs voice id (absent: ElevenLabs' default voice). */
  voiceId?: string;
  /** Language of speech recognition and voice (ISO 639-1, e.g. "it"). */
  language: string;
  /** What the agent says when the call starts (absent: it waits for the user). */
  firstMessage?: string;
  /** ElevenLabs TTS model (absent: ElevenLabs' default for the language). */
  ttsModel?: string;
  /** Said at once when the agent starts a tool before answering (absent: silence until the answer). */
  toolFiller?: string;
  /** Longest call (seconds). */
  maxDurationSeconds: number;
  /** Last sync with ElevenLabs, and why it failed. */
  syncedAt?: string;
  syncError?: string;
}

export const VOICE_LIMITS = {
  defaultMaxDurationSeconds: 15 * 60,
  maxMaxDurationSeconds: 2 * 60 * 60,
  maxFirstMessageChars: 500,
  maxFillerChars: 200,
} as const;

export type EndpointRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export const TERMINAL_RUN_STATUSES: readonly EndpointRunStatus[] = ["completed", "failed", "cancelled"];
export const isTerminalRunStatus = (s: EndpointRunStatus): boolean => TERMINAL_RUN_STATUSES.includes(s);

export const ENDPOINT_LIMITS = {
  /** Turn mode: how long POST /runs waits for the answer before replying 202 (seconds). */
  defaultSyncTimeoutSeconds: 60,
  maxSyncTimeoutSeconds: 300,
  /** Turn mode: tool-loop steps. */
  defaultMaxSteps: 10,
  maxMaxSteps: 50,
  /** Per key (customer), and per user of a key. */
  defaultRateLimitPerMinute: 60,
  maxRateLimitPerMinute: 6000,
  defaultUserRateLimitPerMinute: 20,
  /** Runs not yet ended, per user. */
  defaultMaxActiveRunsPerUser: 3,
  maxMaxActiveRunsPerUser: 50,
  /** The request body of POST /runs. */
  defaultMaxInputBytes: 64 * 1024,
  maxMaxInputBytes: 1024 * 1024,
  /** Runs kept per endpoint (newest first). */
  defaultRunRetention: 2000,
  maxRunRetention: 50_000,
  /** Task mode: the task's time limit. */
  defaultTaskTimeoutMinutes: 30,
  maxTaskTimeoutMinutes: 24 * 60,
  /** User tokens. */
  defaultTokenTtlSeconds: 15 * 60,
  maxTokenTtlSeconds: 24 * 60 * 60,
  /** Key rotation: how long the previous secret keeps working. */
  defaultOverlapSeconds: 24 * 60 * 60,
  maxOverlapSeconds: 7 * 24 * 60 * 60,
  /** What a run keeps (the live state stays small enough to watch). */
  maxTextChars: 100_000,
  maxSteps: 200,
  maxStoredInputBytes: 64 * 1024,
  maxKeys: 200,
  maxAllowedOrigins: 20,
  maxInstructionsChars: 20_000,
  /** Output schema: how many times the agent is asked again for an answer that does not match. */
  outputRepairs: 1,
} as const;

/** The app's id for its user, and a conversation id: what reaches paths, scopes and logs. */
export const USER_ID_PATTERN = /^[A-Za-z0-9._:@+-]{1,200}$/;
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,120}$/;
/** Runs without a user (a backend that has none): one shared "user". */
export const ANONYMOUS_USER = "_";
export const DEFAULT_SESSION = "default";

export interface EndpointBudget {
  /** USD per UTC day; absent: no cap. */
  dailyUsd?: number;
  /** USD per UTC month; absent: no cap. */
  monthlyUsd?: number;
}

/** An app (customer) that may call the endpoint. The secret is shown once; only its hash is kept. */
export interface EndpointKey {
  id: string;
  name: string;
  /** SHA-256 of the secret (hex). */
  hash: string;
  /** "pak_Ab12…": enough to recognise it. */
  hint: string;
  /** After a rotation: the previous secret works until previousUntil. */
  previousHash?: string;
  previousUntil?: string;
  budget?: EndpointBudget;
  createdAt: string;
  createdBy?: string;
  lastUsedAt?: string;
  revokedAt?: string;
  /**
   * A messaging channel answered by this endpoint (notifications.channels key): the key is the
   * channel's, made at its first message; it has no secret (never valid as a bearer), its people are
   * the endpoint's users. Budgets, usage and revoking work as for an app's key.
   */
  channel?: string;
}

export interface EndpointTaskOptions {
  /** The provider of the fresh machine every task run gets (one VM per run: users never share files). */
  provider: "daytona" | "e2b";
  /** The task's reasoning effort over the agent's. */
  effort?: "low" | "medium" | "high" | "xhigh";
  timeoutMinutes: number;
}

export interface EndpointLimits {
  syncTimeoutSeconds: number;
  maxSteps: number;
  rateLimitPerMinute: number;
  userRateLimitPerMinute: number;
  maxActiveRunsPerUser: number;
  maxInputBytes: number;
  runRetention: number;
}

export interface AgentEndpoint {
  /** Slug with a random suffix: not guessable. */
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  /** The agent that answers. */
  agent: string;
  /** A published version of it (absent: its production version at each run). */
  agentVersion?: string;
  mode: EndpointMode;
  /**
   * The engine its runs use, over the agent's (the "endpoint" level of the engine cascade,
   * docs/engine-profiles.md): an engine profile and / or harness, gateway, model, params (effort…).
   * Absent: the agent's engine. Turn mode runs on Polpo's engine, so it must resolve to it; task
   * mode takes a profile, a model and params.effort (the task's engine override).
   */
  engine?: EngineSelection;
  /** How it can be called (absent: ["runs"]). */
  protocols?: EndpointProtocol[];
  /** The voice protocol's settings (present when it is or was enabled). */
  voice?: EndpointVoice;
  /** What the agent is told for this endpoint, before the caller's data. */
  instructions?: string;
  /** JSON Schema the caller's `input` must match (400 otherwise). */
  inputSchema?: Record<string, unknown>;
  /** JSON Schema the agent's answer must match: the run's `output` is that JSON. */
  outputSchema?: Record<string, unknown>;
  /**
   * Turn mode: the tools the agent may use for a user (names, "prefix*"), only among the ones that
   * are safe in a user context (USER_CONTEXT_TOOLS) and connectors' tools (mcp__<id>__*). [] = none.
   */
  tools: string[];
  /** Task mode: the connectors the task may use (they only narrow what the agent has). */
  connectors?: string[];
  task?: EndpointTaskOptions;
  limits: EndpointLimits;
  /** Browser origins allowed to call with a user token (CORS). Empty: none (server to server only). */
  allowedOrigins: string[];
  keys: EndpointKey[];
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
}

/** What an endpoint shows: never a key's hash. */
export type EndpointKeyView = Omit<EndpointKey, "hash" | "previousHash"> & { status: "active" | "revoked" };
export type AgentEndpointView = Omit<AgentEndpoint, "keys"> & {
  keys: EndpointKeyView[];
  /** POST <url>/runs. */
  url: string;
  /** The enabled protocols' addresses. */
  urls: { runs?: string; openai?: string; voice?: string };
  stats: EndpointStats;
};

export interface EndpointStats {
  runs: number;
  active: number;
  users: number;
  todayUsd: number;
  monthUsd: number;
  lastRunAt?: string;
}

export interface EndpointRunStep {
  at: string;
  kind: "tool" | "status" | "note" | "file";
  label: string;
  state?: "running" | "done" | "error";
  /** Tool call id (turn mode): its "running" step becomes "done" / "error". */
  ref?: string;
  /** A tool step's one safe detail: a URL's host, a search query or a file name. */
  detail?: string;
}

export interface EndpointRunFile {
  id: string;
  name: string;
  mimeType?: string;
  size?: number;
}

/**
 * One call. Its live state is what watchers see: every change bumps `version`.
 * `text` is the agent's reply so far (turn mode: streamed); `output` the JSON answer when the
 * endpoint has an output schema.
 */
export interface EndpointRun {
  id: string;
  endpointId: string;
  keyId: string;
  user: string;
  session: string;
  mode: EndpointMode;
  status: EndpointRunStatus;
  input: unknown;
  /** The stored input was cut (over ENDPOINT_LIMITS.maxStoredInputBytes). */
  inputTruncated?: boolean;
  text: string;
  output?: unknown;
  /** Why the answer did not match the output schema (the run failed, `text` has the answer). */
  outputErrors?: string[];
  error?: string;
  steps: EndpointRunStep[];
  files: EndpointRunFile[];
  taskId?: string;
  chatSessionId?: string;
  agentVersion?: string;
  costUsd?: number;
  idempotencyKey?: string;
  version: number;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  /** Dashboard test runs (no key). */
  test?: boolean;
  /** Where a turn's time went (turn mode). */
  timings?: EndpointRunTimings;
}

/**
 * Where a turn's time went, in milliseconds (turn mode). `interruptMs`: a spoken turn stopping the
 * reply still being said (`cancelled` runs). `prepareMs`: start → the turn sent to the agent
 * (conversation, history). `setupMs`: sent → the agent answering (the conversation's lock, engine
 * and context). `modelMs`: then → the first text. `firstTextMs`: the run created → the first
 * text. `totalMs`: the run created → its end.
 */
export interface EndpointRunTimings {
  interruptMs?: number;
  cancelled?: number;
  prepareMs?: number;
  setupMs?: number;
  modelMs?: number;
  firstTextMs?: number;
  totalMs?: number;
}

export type EndpointRunSummary = Omit<EndpointRun, "input" | "text" | "output" | "steps" | "files"> & {
  /** The first characters of the reply. */
  preview?: string;
  files: number;
};

export interface EndpointRunPage {
  runs: EndpointRunSummary[];
  nextCursor?: string;
  hasMore: boolean;
}

/** A conversation of a user (a chat session in user context). */
export interface EndpointSession {
  keyId: string;
  user: string;
  session: string;
  chatSessionId?: string;
  runs: number;
  costUsd: number;
  createdAt: string;
  lastRunAt: string;
}

export interface EndpointUserSummary {
  keyId: string;
  user: string;
  sessions: number;
  runs: number;
  costUsd: number;
  lastRunAt: string;
}

/**
 * Tools an agent may use for a user (turn mode): they reach nothing of the instance. Memory tools
 * write the user's memory there; files, shell, browser, messaging, other agents and the vault are
 * not here (task mode runs them on a machine of the run's own).
 */
export const USER_CONTEXT_TOOLS: readonly string[] = [
  "memory_get", "memory_save", "memory_append", "memory_update",
  "http_fetch", "search_web", "search_find_similar",
  // only in a turn from a WhatsApp Business chat answered by the endpoint, and only towards that person
  "wabiz_send", "wabiz_send_media", "wabiz_send_interactive", "wabiz_send_flow", "wabiz_send_products", "wabiz_react",
  // the same chat: an image made with the agent's image model, sent to that person
  "image_generate",
  // only in a turn from a Telegram chat answered by the endpoint, and only to that chat (https URLs, no workspace)
  "telegram_send_media", "telegram_send_album", "telegram_send_place", "telegram_send_contact",
  "telegram_send_poll", "telegram_send_buttons", "telegram_send_dice", "telegram_send_keyboard", "telegram_send_invoice",
];

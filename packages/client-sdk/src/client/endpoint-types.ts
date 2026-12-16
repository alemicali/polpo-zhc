/**
 * Agent endpoints (docs/agent-endpoints.md): a public API for one agent. These mirror the server's
 * src/endpoints/types.ts (views only: a key's hash never leaves the server).
 */
import type { EngineSelection } from "./engine-types.js";

/**
 * How an endpoint answers: "turn" (one chat turn in the user's context, answered in the request)
 * or "task" (a Polpo task for that user alone, isolated: their memory only, no vault, only the
 * endpoint's tools, on a fresh Daytona/E2B machine per run; the run answers 202 to watch).
 */
export type EndpointMode = "turn" | "task";
/** How an endpoint can be called: runs (POST /runs + watch), openai (Chat Completions at /v1), voice (ElevenLabs Agents call). */
export type EndpointProtocol = "runs" | "openai" | "voice";
export const ENDPOINT_PROTOCOLS: readonly EndpointProtocol[] = ["runs", "openai", "voice"];

/** The voice protocol's settings: Polpo keeps an ElevenLabs agent (agentId) whose brain is the endpoint. */
export interface EndpointVoice {
  provider: "elevenlabs";
  agentId?: string;
  voiceId?: string;
  /** ISO 639-1. */
  language: string;
  firstMessage?: string;
  ttsModel?: string;
  /** Said at once when the agent uses a tool before answering. */
  toolFiller?: string;
  maxDurationSeconds: number;
  syncedAt?: string;
  syncError?: string;
}

/** Credentials for one voice call: open it with the ElevenLabs client SDK (signedUrl or conversationToken, plus dynamicVariables). */
export interface EndpointVoiceSession {
  agentId: string;
  /** WebSocket, short-lived. */
  signedUrl: string;
  /** WebRTC, short-lived. */
  conversationToken: string;
  conversationId?: string;
  dynamicVariables: Record<string, string>;
  user: string;
  session: string;
  expiresAt: string;
}
export type EndpointRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export const ENDPOINT_TERMINAL_STATUSES: readonly EndpointRunStatus[] = ["completed", "failed", "cancelled"];
export const isEndpointRunEnded = (s: EndpointRunStatus | undefined): boolean => !!s && ENDPOINT_TERMINAL_STATUSES.includes(s);

/**
 * Tools an agent may use for a user (turn mode): exactly these names, no patterns (http_fetch
 * reaches the public internet only). Besides them, one named connector's tools
 * (ENDPOINT_CONNECTOR_TOOL: mcp__<id>__<tool> or mcp__<id>__*), never every connector (mcp__*):
 * a connector uses the agent's own account, so its data reaches the app's users.
 */
export const ENDPOINT_USER_TOOLS: readonly string[] = [
  "memory_get", "memory_save", "memory_append", "memory_update",
  "http_fetch", "search_web", "search_find_similar",
];

/**
 * Tools a task-mode run may use for a user: files and shell inside its own fresh machine, the
 * public internet, web search (the user's memory is in the run's prompt). Besides them, one named
 * connector's tools (ENDPOINT_CONNECTOR_TOOL).
 */
export const ENDPOINT_TASK_TOOLS: readonly string[] = [
  "read", "write", "edit", "bash", "glob", "grep", "ls",
  "http_fetch", "search_web", "search_find_similar",
];

/** One named connector's tools (the server's check, isUserContextTool). */
export const ENDPOINT_CONNECTOR_TOOL = /^mcp__[A-Za-z0-9][A-Za-z0-9-]*(?:_[A-Za-z0-9-]+)*__(?:\*|[A-Za-z0-9][A-Za-z0-9_.-]*)$/;

/** A tool an endpoint may give its agent in a user context, in that mode (default turn). */
export const isEndpointUserTool = (name: string, mode: EndpointMode = "turn"): boolean =>
  name.startsWith("mcp__") ? ENDPOINT_CONNECTOR_TOOL.test(name) : (mode === "task" ? ENDPOINT_TASK_TOOLS : ENDPOINT_USER_TOOLS).includes(name);

export interface EndpointBudget {
  /** USD per UTC day; absent: no cap. */
  dailyUsd?: number;
  /** USD per UTC month; absent: no cap. */
  monthlyUsd?: number;
}

/** An app (customer) that may call the endpoint: its secret is shown once, at creation or rotation. */
export interface EndpointKeyView {
  id: string;
  name: string;
  /** "pak_Ab12…": enough to recognise it. */
  hint: string;
  status: "active" | "revoked";
  /** After a rotation: the previous secret works until then. */
  previousUntil?: string;
  budget?: EndpointBudget;
  createdAt: string;
  createdBy?: string;
  lastUsedAt?: string;
  revokedAt?: string;
  /** A messaging channel answered by the endpoint (its own key, no secret): its people are users. */
  channel?: string;
}

export interface EndpointTaskOptions {
  /** The provider of the fresh machine every task run gets. */
  provider: "daytona" | "e2b";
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

export interface EndpointStats {
  runs: number;
  active: number;
  users: number;
  todayUsd: number;
  monthUsd: number;
  lastRunAt?: string;
}

export interface AgentEndpoint {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  agent: string;
  /** A published version (absent: the agent's production version at each run). */
  agentVersion?: string;
  mode: EndpointMode;
  /**
   * The engine its runs use, over the agent's (the "endpoint" level of the engine cascade): a
   * profile and / or harness, gateway, model, params (effort…). Absent: the agent's engine.
   */
  engine?: Exclude<EngineSelection, string>;
  instructions?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** User-safe tools only, per mode (ENDPOINT_USER_TOOLS / ENDPOINT_TASK_TOOLS, and one named connector's: mcp__<id>__<tool> or mcp__<id>__*). */
  tools: string[];
  /** Task mode: connectors the task may use (also given as mcp__<id>__* in tools). */
  connectors?: string[];
  task?: EndpointTaskOptions;
  limits: EndpointLimits;
  /** Browser origins allowed to call with a user token (CORS). */
  allowedOrigins: string[];
  keys: EndpointKeyView[];
  /** POST <url>/runs. */
  url: string;
  /** How it can be called (default ["runs"]). */
  protocols: EndpointProtocol[];
  /** The enabled protocols' addresses. */
  urls: { runs?: string; openai?: string; voice?: string };
  voice?: EndpointVoice;
  stats: EndpointStats;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
}

/** Create / change an endpoint: only the fields given change; null clears an optional one. */
export interface AgentEndpointInput {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  agent?: string;
  agentVersion?: string | null;
  mode?: EndpointMode;
  /** The engine over the agent's: a profile id or a selection (null: the agent's). Turn mode must resolve to Polpo's engine; task mode takes profile, model, params.effort. */
  engine?: EngineSelection | null;
  instructions?: string | null;
  inputSchema?: Record<string, unknown> | null;
  outputSchema?: Record<string, unknown> | null;
  tools?: string[];
  connectors?: string[] | null;
  task?: Partial<EndpointTaskOptions> | null;
  limits?: Partial<EndpointLimits>;
  allowedOrigins?: string[];
  protocols?: EndpointProtocol[];
  voice?: Partial<Pick<EndpointVoice, "language" | "maxDurationSeconds">> & {
    voiceId?: string | null; firstMessage?: string | null; ttsModel?: string | null; toolFiller?: string | null;
  } | null;
}

export interface EndpointRunStep {
  at: string;
  kind: "tool" | "status" | "note" | "file";
  label: string;
  state?: "running" | "done" | "error";
  /** Tool call id (turn mode): its "running" step becomes "done" / "error". */
  ref?: string;
}

export interface EndpointRunFile {
  id: string;
  name: string;
  mimeType?: string;
  size?: number;
}

/** One call, as its watchers see it: every change bumps `version`. */
export interface EndpointRun {
  id: string;
  endpointId: string;
  keyId: string;
  user: string;
  session: string;
  mode: EndpointMode;
  status: EndpointRunStatus;
  input: unknown;
  inputTruncated?: boolean;
  /** The agent's reply so far (turn mode: streamed). */
  text: string;
  /** The JSON answer when the endpoint has an output schema. */
  output?: unknown;
  outputErrors?: string[];
  error?: string;
  /** The failure's details (admin views only: callers never see it). */
  errorDetail?: string;
  steps: EndpointRunStep[];
  files: EndpointRunFile[];
  taskId?: string;
  chatSessionId?: string;
  agentVersion?: string;
  costUsd?: number;
  version: number;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  /** Where a turn's time went (turn mode). */
  timings?: EndpointRunTimings;
  /** A dashboard test run (no key). */
  test?: boolean;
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

export interface EndpointRunFilters {
  user?: string;
  session?: string;
  /** One status or several, comma separated. */
  status?: EndpointRunStatus | EndpointRunStatus[];
  limit?: number;
  cursor?: string;
}

/** A conversation of a user (a chat session in user context). */
export interface EndpointSession {
  keyId: string;
  user: string;
  session: string;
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

/** POST /a/{id}/runs (and the dashboard's test run). */
export interface EndpointRunRequest {
  /** What the user says (a chat message). */
  message?: string;
  /** Structured data, validated against the endpoint's input schema. */
  input?: unknown;
  /** The app's id for its user (server keys only; a user token carries its own). */
  user?: string;
  /** The user's conversation (default "default"). */
  session?: string;
}

/** A short-lived token for one user (POST /a/{id}/tokens, server keys only). */
export interface EndpointUserToken {
  token: string;
  expiresAt: string;
  user: string;
  session?: string;
}

/** A user's conversation message (turn mode). */
export interface EndpointMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  ts: string;
}

/** Instance events about endpoints. */
export interface EndpointChangedEvent { id: string; action: string; keyId?: string }
export interface EndpointRunEvent { id: string; runId: string; status: EndpointRunStatus; keyId: string; user: string }

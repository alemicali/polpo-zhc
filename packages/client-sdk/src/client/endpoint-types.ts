/**
 * Agent endpoints (docs/agent-endpoints.md): a public API for one agent. These mirror the server's
 * src/endpoints/types.ts (views only: a key's hash never leaves the server).
 */

/** How an endpoint runs its agent: one chat turn, or a task on a fresh remote machine. */
/**
 * How an endpoint answers. Only "turn" is available: "task" is kept in the types for later, but
 * the server refuses it today — creating or switching an endpoint to "task" is a 400, and runs of
 * an existing task endpoint answer 503 with code "task_mode_unavailable" (a task would reach the
 * agent's own memory, vault and tools, so it needs an isolation profile for app users first).
 */
export type EndpointMode = "turn" | "task";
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

/** One named connector's tools (the server's check, isUserContextTool). */
export const ENDPOINT_CONNECTOR_TOOL = /^mcp__[A-Za-z0-9][A-Za-z0-9-]*(?:_[A-Za-z0-9-]+)*__(?:\*|[A-Za-z0-9][A-Za-z0-9_.-]*)$/;

/** A tool an endpoint may give its agent in a user context (turn mode). */
export const isEndpointUserTool = (name: string): boolean =>
  name.startsWith("mcp__") ? ENDPOINT_CONNECTOR_TOOL.test(name) : ENDPOINT_USER_TOOLS.includes(name);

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
  instructions?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** Turn mode: user-safe tools only (ENDPOINT_USER_TOOLS, and one named connector's: mcp__<id>__<tool> or mcp__<id>__*). */
  tools: string[];
  /** Task mode (not available yet: see EndpointMode): the connectors the task may use. */
  connectors?: string[];
  task?: EndpointTaskOptions;
  limits: EndpointLimits;
  /** Browser origins allowed to call with a user token (CORS). */
  allowedOrigins: string[];
  keys: EndpointKeyView[];
  /** POST <url>/runs. */
  url: string;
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
  instructions?: string | null;
  inputSchema?: Record<string, unknown> | null;
  outputSchema?: Record<string, unknown> | null;
  tools?: string[];
  connectors?: string[] | null;
  task?: Partial<EndpointTaskOptions> | null;
  limits?: Partial<EndpointLimits>;
  allowedOrigins?: string[];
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
  /** A dashboard test run (no key). */
  test?: boolean;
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

/**
 * The public API of one agent endpoint (`<instance>/a/{id}`), for an app: its backend with a
 * server key (`pak_…`), or its users' browsers with a short-lived user token (`put_…`, minted by
 * the backend with `mintToken`). Runs are watched live (snapshot + JSON Patch, see live.ts).
 */
import { watchLive, apiErrorOf, type LiveState, type LiveConnectionStatus, type LiveWatch } from "./live.js";
import type {
  EndpointMessage, EndpointRun, EndpointRunFilters, EndpointRunPage, EndpointRunRequest, EndpointRunSummary, EndpointSession, EndpointUserToken, EndpointVoiceSession,
} from "./endpoint-types.js";

export interface AgentEndpointClientConfig {
  /** The endpoint's URL, `https://<instance>/a/<id>` (the dashboard shows it; AgentEndpoint.url). */
  url: string;
  /** A server key (backends) or a user token (browsers). */
  token: string;
  fetch?: typeof globalThis.fetch;
}

export interface WatchHandlers<T> {
  onState: (state: LiveState<T>) => void;
  onStatus?: (status: LiveConnectionStatus, error?: Error) => void;
}

/** `https://host/a/<id>` from an endpoint URL, a run URL or a watch URL. */
export function endpointBaseOf(url: string): string {
  const m = /^(.*\/a\/[^/?#]+)/.exec(url);
  return (m ? m[1]! : url).replace(/\/$/, "");
}

const runsQuery = (f: EndpointRunFilters = {}) => {
  const q = new URLSearchParams();
  if (f.user) q.set("user", f.user);
  if (f.session) q.set("session", f.session);
  if (f.status) q.set("status", Array.isArray(f.status) ? f.status.join(",") : f.status);
  if (f.limit) q.set("limit", String(f.limit));
  if (f.cursor) q.set("cursor", f.cursor);
  const s = q.toString();
  return s ? `?${s}` : "";
};

export class AgentEndpointClient {
  readonly url: string;
  private readonly token: string;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(config: AgentEndpointClientConfig) {
    this.url = endpointBaseOf(config.url);
    this.token = config.token;
    this.fetchFn = config.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private get auth(): Record<string, string> {
    return { Authorization: `Bearer ${this.token}` };
  }

  private async call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const res = await this.fetchFn(`${this.url}${path}`, {
      method,
      headers: { ...this.auth, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      credentials: "omit",
    });
    if (!res.ok) throw await apiErrorOf(res, `${method} ${path} failed`);
    return (await res.json()) as T;
  }

  /** A run's URL (`<endpoint>/runs/<runId>`). */
  runUrl(runId: string): string {
    return `${this.url}/runs/${encodeURIComponent(runId)}`;
  }

  /**
   * Start a run. Turn mode answers with the ended run when it ends within the endpoint's sync
   * timeout (else, and in task mode, the run to watch); `wait: false` answers at once.
   */
  run(req: EndpointRunRequest, o: { wait?: boolean; idempotencyKey?: string } = {}): Promise<EndpointRun> {
    return this.call("POST", `/runs${o.wait === false ? "?wait=0" : ""}`, req, o.idempotencyKey ? { "idempotency-key": o.idempotencyKey } : {});
  }

  getRun(runId: string): Promise<EndpointRun> {
    return this.call("GET", `/runs/${encodeURIComponent(runId)}`);
  }

  /** Runs, newest first (a user token: only its user's). */
  listRuns(filters?: EndpointRunFilters): Promise<EndpointRunPage> {
    return this.call("GET", `/runs${runsQuery(filters)}`);
  }

  cancel(runId: string): Promise<EndpointRun> {
    return this.call("POST", `/runs/${encodeURIComponent(runId)}/cancel`);
  }

  /** Task runs: steer the running task, or continue a finished one. */
  sendMessage(runId: string, message: string): Promise<EndpointRun> {
    return this.call("POST", `/runs/${encodeURIComponent(runId)}/messages`, { message });
  }

  /** The user's conversations (a server key: `user` picks one, else every user's). */
  async sessions(user?: string): Promise<EndpointSession[]> {
    return (await this.call<{ sessions: EndpointSession[] }>("GET", `/sessions${user ? `?user=${encodeURIComponent(user)}` : ""}`)).sessions;
  }

  /** A conversation's messages (turn mode). */
  async messages(session: string, user?: string): Promise<EndpointMessage[]> {
    return (await this.call<{ messages: EndpointMessage[] }>("GET", `/sessions/${encodeURIComponent(session)}/messages${user ? `?user=${encodeURIComponent(user)}` : ""}`)).messages;
  }

  /** A user token for a browser (server keys only). */
  mintToken(o: { user: string; session?: string; ttlSeconds?: number }): Promise<EndpointUserToken> {
    return this.call("POST", "/tokens", o);
  }

  /**
   * Start a voice call (the endpoint's voice protocol): with a server key, for `user`; with a
   * user token, for its user. Open it with the ElevenLabs client SDK:
   * `Conversation.startSession({ conversationToken, connectionType: "webrtc", dynamicVariables })`
   * (or `{ signedUrl, dynamicVariables }` for WebSocket). The credentials expire in minutes.
   */
  startVoiceSession(o: { user?: string; session?: string } = {}): Promise<EndpointVoiceSession> {
    return this.call("POST", "/voice/session", o);
  }

  /** The endpoint's OpenAI-compatible base URL (protocol openai): give it to any OpenAI client with this token as API key. */
  get openAiBaseUrl(): string {
    return `${this.url}/v1`;
  }

  /** Erase a user: conversations, memory, runs, files (server keys only). */
  eraseUser(user: string): Promise<{ erased: true; runs: number; sessions: number }> {
    return this.call("DELETE", `/users/${encodeURIComponent(user)}`);
  }

  /** Watch a run live: its state at every change until it ends. */
  watchRun(runId: string, handlers: WatchHandlers<EndpointRun>): LiveWatch {
    return watchLive<EndpointRun>({ url: `${this.runUrl(runId)}/watch`, headers: this.auth, fetch: this.fetchFn, ...handlers });
  }

  /** Watch a conversation's runs (newest first, summaries). */
  watchSession(o: { user?: string; session?: string }, handlers: WatchHandlers<EndpointRunSummary[]>): LiveWatch {
    const q = new URLSearchParams();
    if (o.user) q.set("user", o.user);
    if (o.session) q.set("session", o.session);
    const qs = q.toString();
    return watchLive<EndpointRunSummary[]>({ url: `${this.url}/watch${qs ? `?${qs}` : ""}`, headers: this.auth, fetch: this.fetchFn, ...handlers });
  }
}

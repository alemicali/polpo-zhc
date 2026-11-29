import { POLPO_EVENT_NAMES } from "./event-names.js";
import type { SSEEvent } from "./types.js";

export type ConnectionStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "error";

export interface EventSourceConfig {
  url: string;
  onEvent: (event: SSEEvent) => void;
  onStatusChange: (status: ConnectionStatus) => void;
  reconnectDelay?: number;
  maxReconnectDelay?: number;
  /**
   * Headers for the stream request (an API key: `Authorization: Bearer …`). With headers the stream
   * is read over fetch, since a browser EventSource cannot send them; without, a native EventSource
   * authenticates with the session cookie. The key never goes in the URL (the server refuses it there).
   */
  headers?: Record<string, string>;
  /** The fetch used with `headers` (default: globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
}

const NAMED_EVENTS: ReadonlySet<string> = new Set(POLPO_EVENT_NAMES);

/** One parsed Server-Sent Events frame. */
interface SSEFrame { event: string; data: string; id?: string }

/** The frames of an SSE text block (the lines between two blank lines). */
function parseFrame(block: string): SSEFrame | undefined {
  let event = "message";
  let id: string | undefined;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id") id = value;
  }
  if (!data.length && id === undefined) return undefined;
  return { event, data: data.join("\n"), ...(id !== undefined ? { id } : {}) };
}

export class EventSourceManager {
  private es: EventSource | null = null;
  private abort: AbortController | null = null;
  private lastEventId: string | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private currentDelay: number;
  private status: ConnectionStatus = "disconnected";
  private disposed = false;

  private readonly config: EventSourceConfig;
  private readonly maxDelay: number;
  private readonly initialDelay: number;

  constructor(config: EventSourceConfig) {
    this.config = config;
    this.initialDelay = config.reconnectDelay ?? 1000;
    this.maxDelay = config.maxReconnectDelay ?? 30000;
    this.currentDelay = this.initialDelay;
  }

  connect(): void {
    if (this.disposed) return;
    this.cleanup();
    this.setStatus("connecting");
    if (this.config.headers && Object.keys(this.config.headers).length > 0) {
      void this.connectWithFetch(this.config.headers);
      return;
    }

    let url = this.config.url;
    if (this.lastEventId) {
      const sep = url.includes("?") ? "&" : "?";
      url += `${sep}lastEventId=${encodeURIComponent(this.lastEventId)}`;
    }

    const es = new EventSource(url, { withCredentials: true });
    this.es = es;

    es.onopen = () => {
      this.currentDelay = this.initialDelay;
      this.setStatus("connected");
    };

    es.onmessage = (e) => {
      this.handleMessage(e);
    };

    // Listen for named events (Polpo sends typed event names): the whole bus
    for (const name of POLPO_EVENT_NAMES) {
      es.addEventListener(name, (e) => this.handleMessage(e as MessageEvent));
    }

    es.onerror = () => {
      this.scheduleReconnect();
    };
  }

  disconnect(): void {
    this.disposed = true;
    this.cleanup();
    this.setStatus("disconnected");
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  /** The stream over fetch, with the auth headers (and Last-Event-ID to replay what was missed). */
  private async connectWithFetch(headers: Record<string, string>): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    const fetchFn = this.config.fetch ?? globalThis.fetch.bind(globalThis);
    try {
      const res = await fetchFn(this.config.url, {
        headers: {
          ...headers,
          accept: "text/event-stream",
          ...(this.lastEventId ? { "last-event-id": this.lastEventId } : {}),
        },
        credentials: "include",
        cache: "no-store",
        signal: abort.signal,
      });
      if (!res.ok || !res.body) throw new Error(`Event stream failed (${res.status})`);
      if (abort.signal.aborted) return;
      this.currentDelay = this.initialDelay;
      this.setStatus("connected");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
        let i: number;
        while ((i = buffer.indexOf("\n\n")) >= 0) {
          const frame = parseFrame(buffer.slice(0, i));
          buffer = buffer.slice(i + 2);
          if (frame) this.handleFrame(frame);
        }
      }
    } catch {
      if (abort.signal.aborted) return;
    }
    // the stream ended or failed: reconnect (unless it was closed on purpose)
    if (this.abort === abort && !abort.signal.aborted) this.scheduleReconnect();
  }

  private handleFrame(frame: SSEFrame): void {
    if (frame.id) this.lastEventId = frame.id;
    // as a native EventSource with its listeners: unnamed messages and the bus's events
    if (frame.event !== "message" && !NAMED_EVENTS.has(frame.event)) return;
    this.dispatch(frame.event, frame.data, frame.id ?? "");
  }

  private handleMessage(e: MessageEvent): void {
    if (e.lastEventId) {
      this.lastEventId = e.lastEventId;
    }
    this.dispatch(e.type, e.data as string, e.lastEventId ?? "");
  }

  private dispatch(type: string, raw: string, id: string): void {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }

    const event: SSEEvent = {
      id,
      event: type === "message" ? "message" : type,
      data,
      timestamp: new Date().toISOString(),
    };

    this.config.onEvent(event);
  }

  private scheduleReconnect(): void {
    this.cleanup();
    if (this.disposed) return;

    this.setStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.currentDelay = Math.min(this.currentDelay * 2, this.maxDelay);
      this.connect();
    }, this.currentDelay);
  }

  private cleanup(): void {
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    if (this.abort) {
      this.abort.abort();
      this.abort = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status !== status) {
      this.status = status;
      this.config.onStatusChange(status);
    }
  }
}

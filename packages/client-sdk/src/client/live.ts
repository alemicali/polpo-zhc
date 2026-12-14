/**
 * Reactive views over Server-Sent Events (docs/agent-endpoints.md → Watching).
 *
 * A watched view (an endpoint run, the runs of a conversation) arrives as its whole state once
 * (`event: snapshot`, `id: <version>`), then only what changed (`event: patch`, data
 * `{ base, ops }`: RFC 6902 JSON Patch from version `base` to `id`), and `event: end` when it is
 * over. The client never rebuilds state from events: it applies what it is sent. A patch that does
 * not apply on the version it has (a missed message) makes it reconnect for a new snapshot; a
 * dropped connection reconnects with Last-Event-ID, and the server sends a snapshot only when the
 * version moved meanwhile.
 *
 * The stream is read over fetch: a browser EventSource cannot send an Authorization header.
 */
import { PolpoApiError } from "./errors.js";
import type { ErrorCode } from "./types.js";

// ── JSON Patch (RFC 6902: add / remove / replace) ──

export type JsonPatchOp =
  | { op: "add"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "replace"; path: string; value: unknown };

export class JsonPatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonPatchError";
  }
}

/** A JSON Pointer's reference tokens ("" is the whole document). */
export function parseJsonPointer(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) throw new JsonPatchError(`Not a JSON Pointer: "${path}"`);
  return path.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
}

const isContainer = (v: unknown): v is Record<string, unknown> | unknown[] => !!v && typeof v === "object";

function arrayIndex(token: string, max: number, path: string): number {
  if (!/^(0|[1-9]\d*)$/.test(token)) throw new JsonPatchError(`Not an array index at "${path}"`);
  const i = Number(token);
  if (i > max) throw new JsonPatchError(`Index out of range at "${path}"`);
  return i;
}

/**
 * Apply JSON Patch operations to a document without changing it: the containers along each
 * changed path are copied (the rest is shared), so the result works as new React state. `add` on
 * an array inserts (`/-` appends), `replace` and `remove` need the target to exist. Throws
 * JsonPatchError when an operation does not apply (the caller asks for a new snapshot).
 */
export function applyPatch<T>(doc: T, ops: readonly JsonPatchOp[]): T {
  let root: unknown = doc;
  const copied = new WeakSet<object>();
  const own = <C extends Record<string, unknown> | unknown[]>(v: C): C => {
    if (copied.has(v)) return v;
    const c = (Array.isArray(v) ? v.slice() : { ...v }) as C;
    copied.add(c);
    return c;
  };
  for (const op of ops) {
    if (op.op !== "add" && op.op !== "remove" && op.op !== "replace") throw new JsonPatchError(`Unsupported op "${(op as { op: string }).op}"`);
    const segs = parseJsonPointer(op.path);
    if (!segs.length) {
      root = op.op === "remove" ? undefined : op.value;
      continue;
    }
    if (!isContainer(root)) throw new JsonPatchError(`No "${op.path}": the document is not an object`);
    root = own(root);
    let parent = root as Record<string, unknown> | unknown[];
    for (const seg of segs.slice(0, -1)) {
      if (Array.isArray(parent)) {
        const i = arrayIndex(seg, parent.length - 1, op.path);
        const child = parent[i];
        if (!isContainer(child)) throw new JsonPatchError(`No "${op.path}"`);
        parent = parent[i] = own(child);
      } else {
        const child = Object.prototype.hasOwnProperty.call(parent, seg) ? parent[seg] : undefined;
        if (!isContainer(child)) throw new JsonPatchError(`No "${op.path}"`);
        parent = parent[seg] = own(child);
      }
    }
    const last = segs[segs.length - 1]!;
    if (Array.isArray(parent)) {
      if (op.op === "add") {
        if (last === "-") parent.push(op.value);
        else parent.splice(arrayIndex(last, parent.length, op.path), 0, op.value);
      } else {
        const i = arrayIndex(last, parent.length - 1, op.path);
        if (op.op === "remove") parent.splice(i, 1);
        else parent[i] = op.value;
      }
    } else {
      if (op.op !== "add" && !Object.prototype.hasOwnProperty.call(parent, last)) throw new JsonPatchError(`No "${op.path}"`);
      if (op.op === "remove") delete parent[last];
      else parent[last] = op.value;
    }
  }
  return root as T;
}

// ── Messages and their reducer ──

export type LiveMessage =
  | { type: "snapshot"; version: number; data: unknown }
  | { type: "patch"; version: number; base: number; ops: JsonPatchOp[] }
  | { type: "end"; version: number };

export interface LiveState<T> {
  /** The view (undefined until the first snapshot). */
  data: T | undefined;
  /** The version `data` is at. */
  version: number | undefined;
  /** The server said the view is over (a run ended): no more changes. */
  ended: boolean;
  /** A patch did not apply on what we have: reconnect without a version for a new snapshot. */
  stale: boolean;
}

export function initialLiveState<T>(): LiveState<T> {
  return { data: undefined, version: undefined, ended: false, stale: false };
}

/** The state after one message: a snapshot replaces, a patch applies on its base version only. */
export function reduceLive<T>(state: LiveState<T>, m: LiveMessage): LiveState<T> {
  switch (m.type) {
    case "snapshot":
      return { data: m.data as T, version: m.version, ended: false, stale: false };
    case "patch": {
      if (state.stale) return state;
      if (state.version === undefined || m.base !== state.version) return { ...state, stale: true };
      try {
        return { ...state, data: applyPatch(state.data, m.ops), version: m.version };
      } catch {
        return { ...state, stale: true };
      }
    }
    case "end":
      // an end on a version we do not have: we missed the last change(s)
      return { ...state, ended: true, stale: state.stale || state.version !== m.version };
    default:
      return state;
  }
}

// ── Server-Sent Events ──

export interface SSEFrame { event: string; data: string; id?: string }

/** One SSE block (the lines between two blank lines), or undefined for a comment / keepalive. */
export function parseSSEFrame(block: string): SSEFrame | undefined {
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

/** Splits a byte stream's text into SSE frames (chunks may cut a frame anywhere). */
export class SSEParser {
  private buffer = "";

  push(text: string): SSEFrame[] {
    this.buffer += text.replace(/\r\n?/g, "\n");
    const frames: SSEFrame[] = [];
    let i: number;
    while ((i = this.buffer.indexOf("\n\n")) >= 0) {
      const f = parseSSEFrame(this.buffer.slice(0, i));
      this.buffer = this.buffer.slice(i + 2);
      if (f) frames.push(f);
    }
    return frames;
  }
}

/** A live view's frame as a message (undefined: another event, or unreadable). */
export function liveMessageOf(frame: SSEFrame): LiveMessage | undefined {
  const version = Number(frame.id);
  if (!Number.isInteger(version)) return undefined;
  try {
    if (frame.event === "snapshot") return { type: "snapshot", version, data: JSON.parse(frame.data) };
    if (frame.event === "patch") {
      const d = JSON.parse(frame.data) as { base?: number; ops?: JsonPatchOp[] };
      if (typeof d.base !== "number" || !Array.isArray(d.ops)) return undefined;
      return { type: "patch", version, base: d.base, ops: d.ops };
    }
    if (frame.event === "end") return { type: "end", version };
  } catch { /* unreadable */ }
  return undefined;
}

// ── Watching ──

export type LiveConnectionStatus = "connecting" | "open" | "reconnecting" | "ended" | "closed" | "error";

export interface WatchLiveOptions<T> {
  /** The SSE URL (…/runs/{runId}/watch, …/watch?user&session). */
  url: string;
  /** Sent with every request (Authorization: Bearer <key or user token>). */
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  /** "include" for the dashboard's session cookie; default "omit" (a token in the header). */
  credentials?: RequestCredentials;
  /** Every new state (after each snapshot or patch). */
  onState: (state: LiveState<T>) => void;
  onStatus?: (status: LiveConnectionStatus, error?: Error) => void;
  /** First reconnect delay (ms, default 1000), doubled up to maxReconnectDelay (default 30000). */
  reconnectDelay?: number;
  maxReconnectDelay?: number;
}

export interface LiveWatch {
  readonly state: LiveState<unknown>;
  readonly status: LiveConnectionStatus;
  /** Stop watching. */
  close(): void;
  /** Reconnect for a new snapshot. */
  resync(): void;
}

const errorCodeOf = (status: number): ErrorCode =>
  status === 401 ? "AUTH_REQUIRED" : status === 403 ? "FORBIDDEN" : status === 404 ? "NOT_FOUND" : status === 409 ? "CONFLICT" : status >= 400 && status < 500 ? "VALIDATION_ERROR" : "INTERNAL_ERROR";

/** The error of a failed response ({ error: { message } } or { ok: false, error }). */
export async function apiErrorOf(res: Response, fallback: string): Promise<PolpoApiError> {
  const body = (await res.json().catch(() => null)) as { error?: string | { message?: string; code?: string; details?: unknown }; code?: string; details?: unknown } | null;
  const err = body?.error;
  const message = typeof err === "string" ? err : err?.message ?? `${fallback} (${res.status})`;
  const details = typeof err === "object" && err ? err.details : body?.details;
  return new PolpoApiError(message, errorCodeOf(res.status), res.status, details);
}

/** Failures that will not go away by retrying (a bad token, no such run). */
const permanent = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

/**
 * Watch a live view: snapshot, then patches, reconnecting (Last-Event-ID) when the connection
 * drops and resyncing (a new snapshot) when a patch does not apply. Stops at `end`, on close(),
 * or on a permanent error (401, 403, 404…).
 */
export function watchLive<T>(o: WatchLiveOptions<T>): LiveWatch {
  const fetchFn = o.fetch ?? globalThis.fetch.bind(globalThis);
  const initialDelay = o.reconnectDelay ?? 1000;
  const maxDelay = o.maxReconnectDelay ?? 30_000;
  let state = initialLiveState<T>();
  let status: LiveConnectionStatus = "connecting";
  let delay = initialDelay;
  let abort: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  /** Resyncs after an end on a version we do not have (bounded: the run is over). */
  let endResyncs = 0;

  const setStatus = (s: LiveConnectionStatus, error?: Error) => {
    if (s === status && !error) return;
    status = s;
    o.onStatus?.(s, error);
  };

  const stopTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };

  const connect = () => {
    if (closed) return;
    stopTimer();
    abort?.abort();
    const ctl = new AbortController();
    abort = ctl;
    void run(ctl);
  };

  const retry = () => {
    if (closed) return;
    setStatus("reconnecting");
    stopTimer();
    timer = setTimeout(() => { timer = null; delay = Math.min(delay * 2, maxDelay); connect(); }, delay);
  };

  async function run(ctl: AbortController): Promise<void> {
    const have = !state.stale && state.version !== undefined ? String(state.version) : undefined;
    let res: Response;
    try {
      res = await fetchFn(o.url, {
        headers: { ...(o.headers ?? {}), accept: "text/event-stream", ...(have ? { "last-event-id": have } : {}) },
        credentials: o.credentials ?? "omit",
        cache: "no-store",
        signal: ctl.signal,
      });
    } catch {
      if (ctl.signal.aborted || closed) return;
      retry();
      return;
    }
    if (ctl.signal.aborted || closed) return;
    if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const err = await apiErrorOf(res, "Watch failed");
      if (permanent(res.status) || (res.ok && !res.body)) { closed = true; setStatus("error", err); return; }
      retry();
      return;
    }
    if (state.stale) state = { ...state, stale: false };
    delay = initialDelay;
    setStatus("open");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SSEParser();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
          const m = liveMessageOf(frame);
          if (!m) continue;
          state = reduceLive(state, m);
          if (m.type !== "end") o.onState(state);
          if (state.stale && (m.type !== "end" || endResyncs++ < 1)) {
            // missed something: a new snapshot (the stream is dropped and opened again)
            ctl.abort();
            if (!closed) connect();
            return;
          }
          if (m.type === "end") {
            o.onState(state);
            closed = true;
            ctl.abort();
            setStatus("ended");
            return;
          }
        }
      }
    } catch {
      if (ctl.signal.aborted || closed) return;
    }
    if (ctl.signal.aborted || closed) return;
    // the stream ended without `end` (a restart, a proxy timeout): reconnect where we are
    retry();
  }

  connect();

  return {
    get state() { return state as LiveState<unknown>; },
    get status() { return status; },
    close() {
      closed = true;
      stopTimer();
      abort?.abort();
      abort = null;
      if (status !== "ended" && status !== "error" && status !== "closed") setStatus("closed");
    },
    resync() {
      closed = false;
      endResyncs = 0;
      state = { ...state, stale: true };
      setStatus("connecting");
      connect();
    },
  };
}

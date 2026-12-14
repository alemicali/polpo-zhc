/**
 * Reactive endpoint runs (docs/agent-endpoints.md → Watching): a run, or a conversation's runs,
 * kept up to date from the server's live view — a snapshot, then JSON Patch operations — over a
 * fetch-based SSE stream (a browser EventSource cannot send the Authorization header).
 *
 * For app developers calling an endpoint's public API from a browser with a user token:
 *
 *   const { text, status, output, steps, cancel } = useRun({ url: runUrl, token });
 *   const { runs } = useRuns({ url: endpointUrl, token, session: "support" });
 *
 * Without a token, inside a <PolpoProvider>, `useRun({ endpointId, runId })` watches through the
 * instance's API instead (the dashboard: any key's run, with the session cookie or API key).
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AgentEndpointClient, endpointBaseOf, initialLiveState } from "@polpo-ai/sdk";
import type {
  EndpointRun, EndpointRunFile, EndpointRunStatus, EndpointRunStep, EndpointRunSummary, LiveConnectionStatus, LiveState, LiveWatch, WatchHandlers,
} from "@polpo-ai/sdk";
import { PolpoContext } from "../provider/polpo-context.js";

/** A live view's state, and its watch (closed when the key changes or the component goes). */
function useLiveWatch<T>(key: string | undefined, open: (h: WatchHandlers<T>) => LiveWatch) {
  const [state, setState] = useState<LiveState<T>>(() => initialLiveState<T>());
  const [connection, setConnection] = useState<LiveConnectionStatus>(key ? "connecting" : "closed");
  const [error, setError] = useState<Error | null>(null);
  const watch = useRef<LiveWatch | null>(null);
  const opener = useRef(open);
  opener.current = open;
  useEffect(() => {
    setState(initialLiveState<T>());
    setError(null);
    if (!key) { setConnection("closed"); return; }
    let active = true;
    setConnection("connecting");
    const w = opener.current({
      onState: (s) => { if (active) setState(s); },
      onStatus: (s, err) => {
        if (!active) return;
        setConnection(s);
        if (err) setError(err);
        else if (s === "open") setError(null);
      },
    });
    watch.current = w;
    return () => { active = false; w.close(); if (watch.current === w) watch.current = null; };
  }, [key]);
  const resync = useCallback(() => { watch.current?.resync(); }, []);
  return { state, connection, error, resync };
}

export interface UseRunOptions {
  /** The run's URL (`https://host/a/<endpoint>/runs/<run>`, e.g. the Location header); `/watch` may be included. */
  url?: string;
  /** Or the endpoint and the run (with `baseUrl`, or the PolpoProvider's instance URL). */
  endpointId?: string;
  runId?: string;
  /** The instance's URL for endpointId + runId with a token (default: the PolpoProvider's). */
  baseUrl?: string;
  /** A user token (put_…) or a server key: the public API. Without one, inside a PolpoProvider: the instance's API. */
  token?: string;
  fetch?: typeof globalThis.fetch;
  /** false: do not watch yet (no run id yet). Default true. */
  enabled?: boolean;
}

export interface UseRunReturn {
  /** The run as the server sees it (undefined until the first snapshot). */
  run: EndpointRun | undefined;
  status: EndpointRunStatus | undefined;
  /** The agent's reply so far (streamed in turn mode). */
  text: string;
  /** The JSON answer (an endpoint with an output schema). */
  output: unknown;
  steps: EndpointRunStep[];
  files: EndpointRunFile[];
  /** The run's error, or why it cannot be watched (a bad token, no such run). */
  error: string | undefined;
  /** The run ended (completed, failed, cancelled): nothing more will change. */
  ended: boolean;
  /** Waiting for the first snapshot. */
  isLoading: boolean;
  connection: LiveConnectionStatus;
  cancel: () => Promise<EndpointRun>;
  /** Task runs: steer the running task, or continue a finished one (public API only). */
  sendMessage: (message: string) => Promise<EndpointRun>;
  /** Ask for a new snapshot. */
  resync: () => void;
}

const EMPTY_STEPS: EndpointRunStep[] = [];
const EMPTY_FILES: EndpointRunFile[] = [];

/** Where a run is: the public API (a token) or the instance's admin API (the provider's client). */
function useRunTarget(o: UseRunOptions) {
  const ctx = useContext(PolpoContext);
  const enabled = o.enabled !== false;
  return useMemo(() => {
    if (!enabled) return undefined;
    if (o.token) {
      let runUrl: string | undefined;
      if (o.url) runUrl = o.url.replace(/\/watch\/?$/, "").replace(/\/$/, "");
      else if (o.endpointId && o.runId) {
        const base = (o.baseUrl ?? ctx?.client.getBaseUrl() ?? "").replace(/\/$/, "");
        runUrl = `${base}/a/${encodeURIComponent(o.endpointId)}/runs/${encodeURIComponent(o.runId)}`;
      }
      if (!runUrl) return undefined;
      const runId = decodeURIComponent(runUrl.slice(runUrl.lastIndexOf("/") + 1));
      const client = new AgentEndpointClient({ url: endpointBaseOf(runUrl), token: o.token, ...(o.fetch ? { fetch: o.fetch } : {}) });
      return { kind: "public" as const, key: `public|${runUrl}|${o.token}`, client, runId };
    }
    if (ctx && o.endpointId && o.runId) {
      return { kind: "admin" as const, key: `admin|${o.endpointId}|${o.runId}`, client: ctx.client, endpointId: o.endpointId, runId: o.runId };
    }
    return undefined;
  }, [enabled, o.token, o.url, o.endpointId, o.runId, o.baseUrl, o.fetch, ctx]);
}

/** Watch one endpoint run live. */
export function useRun(o: UseRunOptions): UseRunReturn {
  const target = useRunTarget(o);
  const { state, connection, error, resync } = useLiveWatch<EndpointRun>(target?.key, (h) => {
    if (target?.kind === "public") return target.client.watchRun(target.runId, h);
    if (target?.kind === "admin") return target.client.watchEndpointRun(target.endpointId, target.runId, h);
    throw new Error("No run to watch");
  });
  const cancel = useCallback(async () => {
    if (target?.kind === "public") return target.client.cancel(target.runId);
    if (target?.kind === "admin") return target.client.cancelEndpointRun(target.endpointId, target.runId);
    throw new Error("No run");
  }, [target]);
  const sendMessage = useCallback(async (message: string) => {
    if (target?.kind === "public") return target.client.sendMessage(target.runId, message);
    throw new Error(target ? "Messages go through the endpoint's public API (a token)" : "No run");
  }, [target]);
  const run = state.data;
  return {
    run,
    status: run?.status,
    text: run?.text ?? "",
    output: run?.output,
    steps: run?.steps ?? EMPTY_STEPS,
    files: run?.files ?? EMPTY_FILES,
    error: error?.message ?? run?.error,
    ended: state.ended || (!!run && ["completed", "failed", "cancelled"].includes(run.status)),
    isLoading: !!target && !run && !error,
    connection,
    cancel,
    sendMessage,
    resync,
  };
}

export interface UseRunsOptions {
  /** The endpoint's URL (`https://host/a/<endpoint>`). */
  url?: string;
  /** Or the endpoint's id (with `baseUrl`, or the PolpoProvider's instance URL). */
  endpointId?: string;
  baseUrl?: string;
  /** A user token (its user, and its conversation if the token names one) or a server key (with `user`). */
  token: string;
  user?: string;
  /** The conversation (default "default"). */
  session?: string;
  fetch?: typeof globalThis.fetch;
  enabled?: boolean;
}

export interface UseRunsReturn {
  /** The conversation's runs, newest first (summaries: watch one with useRun for its text). */
  runs: EndpointRunSummary[];
  isLoading: boolean;
  error: string | undefined;
  connection: LiveConnectionStatus;
  resync: () => void;
}

const EMPTY_RUNS: EndpointRunSummary[] = [];

/** Watch a conversation's runs live (GET /a/{id}/watch?user&session). */
export function useRuns(o: UseRunsOptions): UseRunsReturn {
  const ctx = useContext(PolpoContext);
  const enabled = o.enabled !== false;
  const target = useMemo(() => {
    if (!enabled || !o.token) return undefined;
    const url = o.url
      ? endpointBaseOf(o.url)
      : o.endpointId ? `${(o.baseUrl ?? ctx?.client.getBaseUrl() ?? "").replace(/\/$/, "")}/a/${encodeURIComponent(o.endpointId)}` : undefined;
    if (!url) return undefined;
    const client = new AgentEndpointClient({ url, token: o.token, ...(o.fetch ? { fetch: o.fetch } : {}) });
    return { key: `${url}|${o.token}|${o.user ?? ""}|${o.session ?? ""}`, client };
  }, [enabled, o.token, o.url, o.endpointId, o.baseUrl, o.fetch, o.user, o.session, ctx]);
  const { user, session } = o;
  const { state, connection, error, resync } = useLiveWatch<EndpointRunSummary[]>(target?.key, (h) => {
    if (!target) throw new Error("No endpoint");
    return target.client.watchSession({ ...(user ? { user } : {}), ...(session ? { session } : {}) }, h);
  });
  return {
    runs: state.data ?? EMPTY_RUNS,
    isLoading: !!target && state.data === undefined && !error,
    error: error?.message,
    connection,
    resync,
  };
}

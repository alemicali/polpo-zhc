import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type {
  AgentEndpoint, AgentEndpointInput, EndpointKeyView, EndpointRun, EndpointRunFilters, EndpointRunPage, EndpointRunRequest, EndpointRunSummary, EndpointVoiceSession,
  EndpointSession, EndpointUserSummary,
} from "@polpo-ai/sdk";

/** Live: an endpoint changed (definition, keys, tokens) or one of its runs moved on. */
const ENDPOINT_EVENTS = ["endpoint:changed", "endpoint:run"];

/** Refetch when one of the events arrives (after the first load); with `id`, only that endpoint's. */
function useRefetchOn(refetch: () => void, id?: string, events: string[] = ENDPOINT_EVENTS) {
  const { events: seen } = useEvents(events, 1);
  const last = seen.at(-1);
  const handled = useRef(last?.id);
  useEffect(() => {
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    const of = (last.data as { id?: string } | undefined)?.id;
    if (!id || !of || of === id) refetch();
  }, [last, refetch, id]);
}

export interface UseEndpointsReturn {
  endpoints: AgentEndpoint[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  createEndpoint: (input: AgentEndpointInput & { name: string; agent: string }) => Promise<AgentEndpoint>;
  updateEndpoint: (id: string, input: AgentEndpointInput) => Promise<AgentEndpoint>;
  deleteEndpoint: (id: string) => Promise<void>;
}

/** The agent endpoints (public APIs at /a/{id}), live: changes and runs refresh them. */
export function useEndpoints(): UseEndpointsReturn {
  const { client } = usePolpoContext();
  const [endpoints, setEndpoints] = useState<AgentEndpoint[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      setEndpoints(await client.getEndpoints());
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useRefetchOn(() => { void refetch(); });
  const createEndpoint = useCallback(async (input: AgentEndpointInput & { name: string; agent: string }) => {
    const e = await client.createEndpoint(input);
    await refetch();
    return e;
  }, [client, refetch]);
  const updateEndpoint = useCallback(async (id: string, input: AgentEndpointInput) => {
    const e = await client.updateEndpoint(id, input);
    await refetch();
    return e;
  }, [client, refetch]);
  const deleteEndpoint = useCallback(async (id: string) => {
    await client.deleteEndpoint(id);
    await refetch();
  }, [client, refetch]);
  return { endpoints, isLoading, error, refetch, createEndpoint, updateEndpoint, deleteEndpoint };
}

export interface UseEndpointReturn {
  endpoint: AgentEndpoint | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  update: (input: AgentEndpointInput) => Promise<AgentEndpoint>;
  /** Delete the endpoint, its keys, runs and its users' data. */
  remove: () => Promise<void>;
  /** `secret` (pak_…) is returned this once. */
  createKey: (o: { name: string; dailyUsd?: number; monthlyUsd?: number }) => Promise<{ key: EndpointKeyView; secret: string }>;
  /** A new secret (returned this once); the previous one works for overlapSeconds (0: stops now). */
  rotateKey: (keyId: string, overlapSeconds?: number) => Promise<{ key: EndpointKeyView; secret: string }>;
  revokeKey: (keyId: string) => Promise<EndpointKeyView>;
  /** Rename a key or change its budgets (null: no cap). */
  updateKey: (keyId: string, o: { name?: string; dailyUsd?: number | null; monthlyUsd?: number | null }) => Promise<EndpointKeyView>;
  /** Every user token issued so far stops working. */
  revokeTokens: () => Promise<void>;
  /** A run from the dashboard (no key, marked test). */
  test: (req: EndpointRunRequest) => Promise<EndpointRun>;
  /** A test voice call (voice protocol): credentials for the ElevenLabs client SDK. */
  startVoiceSession: (o?: { user?: string; session?: string }) => Promise<EndpointVoiceSession>;
  cancelRun: (runId: string) => Promise<EndpointRun>;
  /** Erase a user of an app (key): conversations, memory, runs, files. */
  eraseUser: (user: string, keyId: string) => Promise<{ runs: number; sessions: number }>;
}

/** One endpoint with its actions, live. */
export function useEndpoint(id: string | undefined): UseEndpointReturn {
  const { client } = usePolpoContext();
  const [endpoint, setEndpoint] = useState<AgentEndpoint | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(!!id);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    if (!id) return;
    try {
      setEndpoint(await client.getEndpoint(id));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client, id]);
  useEffect(() => {
    if (!id) { setEndpoint(undefined); setIsLoading(false); return; }
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch, id]);
  useRefetchOn(() => { void refetch(); }, id);
  const need = useCallback(() => {
    if (!id) throw new Error("No endpoint");
    return id;
  }, [id]);
  const after = useCallback(async <T,>(p: Promise<T>): Promise<T> => {
    const r = await p;
    await refetch();
    return r;
  }, [refetch]);
  const update = useCallback(async (input: AgentEndpointInput) => after(client.updateEndpoint(need(), input)), [client, need, after]);
  const remove = useCallback(async () => { await client.deleteEndpoint(need()); setEndpoint(undefined); }, [client, need]);
  const createKey = useCallback(async (o: { name: string; dailyUsd?: number; monthlyUsd?: number }) => after(client.createEndpointKey(need(), o)), [client, need, after]);
  const rotateKey = useCallback(async (keyId: string, overlapSeconds?: number) => after(client.rotateEndpointKey(need(), keyId, overlapSeconds)), [client, need, after]);
  const revokeKey = useCallback(async (keyId: string) => after(client.revokeEndpointKey(need(), keyId)), [client, need, after]);
  const updateKey = useCallback(async (keyId: string, o: { name?: string; dailyUsd?: number | null; monthlyUsd?: number | null }) => after(client.updateEndpointKey(need(), keyId, o)), [client, need, after]);
  const revokeTokens = useCallback(async () => { await after(client.revokeEndpointTokens(need())); }, [client, need, after]);
  const test = useCallback(async (req: EndpointRunRequest) => after(client.testEndpoint(need(), req)), [client, need, after]);
  const startVoiceSession = useCallback(async (o: { user?: string; session?: string } = {}) => client.startEndpointVoiceSession(need(), o), [client, need]);
  const cancelRun = useCallback(async (runId: string) => after(client.cancelEndpointRun(need(), runId)), [client, need, after]);
  const eraseUser = useCallback(async (user: string, keyId: string) => after(client.eraseEndpointUser(need(), user, keyId)), [client, need, after]);
  return { endpoint, isLoading, error, refetch, update, remove, createKey, rotateKey, revokeKey, updateKey, revokeTokens, test, startVoiceSession, cancelRun, eraseUser };
}

export interface UseEndpointRunsReturn {
  runs: EndpointRunSummary[];
  hasMore: boolean;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** The next page (appended). */
  loadMore: () => Promise<void>;
}

/** An endpoint's runs (newest first; every key's, test runs included), live: run events refresh the first page. */
export function useEndpointRuns(id: string | undefined, filters: Omit<EndpointRunFilters, "cursor"> = {}): UseEndpointRunsReturn {
  const { client } = usePolpoContext();
  const [page, setPage] = useState<EndpointRunPage | undefined>(undefined);
  const [more, setMore] = useState<EndpointRunSummary[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(!!id);
  const [error, setError] = useState<Error | null>(null);
  const status = Array.isArray(filters.status) ? filters.status.join(",") : filters.status ?? "";
  const { user, session, limit } = filters;
  const refetch = useCallback(async () => {
    if (!id) return;
    try {
      const p = await client.getEndpointRuns(id, { ...(user ? { user } : {}), ...(session ? { session } : {}), ...(status ? { status: status.split(",") as EndpointRunFilters["status"] } : {}), ...(limit ? { limit } : {}) });
      setPage(p);
      setMore([]);
      setCursor(p.nextCursor);
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client, id, user, session, status, limit]);
  useEffect(() => {
    if (!id) { setPage(undefined); setMore([]); setIsLoading(false); return; }
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch, id]);
  useRefetchOn(() => { void refetch(); }, id, ["endpoint:run"]);
  const loadMore = useCallback(async () => {
    if (!id || !cursor) return;
    try {
      const p = await client.getEndpointRuns(id, { ...(user ? { user } : {}), ...(session ? { session } : {}), ...(status ? { status: status.split(",") as EndpointRunFilters["status"] } : {}), ...(limit ? { limit } : {}), cursor });
      setMore((m) => [...m, ...p.runs]);
      setCursor(p.nextCursor);
      setPage((cur) => (cur ? { ...cur, hasMore: p.hasMore } : p));
    } catch (err) {
      setError(err as Error);
    }
  }, [client, id, cursor, user, session, status, limit]);
  const first = page?.runs ?? [];
  const seen = new Set(first.map((r) => r.id));
  return { runs: [...first, ...more.filter((r) => !seen.has(r.id))], hasMore: !!page?.hasMore, isLoading, error, refetch, loadMore };
}

export interface UseEndpointUsersReturn {
  users: EndpointUserSummary[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

/** An endpoint's users (per app key), newest activity first, live. */
export function useEndpointUsers(id: string | undefined, o: { keyId?: string } = {}): UseEndpointUsersReturn {
  const { client } = usePolpoContext();
  const [users, setUsers] = useState<EndpointUserSummary[]>([]);
  const [isLoading, setIsLoading] = useState(!!id);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    if (!id) return;
    try {
      setUsers(await client.getEndpointUsers(id, o.keyId ? { keyId: o.keyId } : {}));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client, id, o.keyId]);
  useEffect(() => {
    if (!id) { setUsers([]); setIsLoading(false); return; }
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch, id]);
  useRefetchOn(() => { void refetch(); }, id);
  return { users, isLoading, error, refetch };
}

export interface UseEndpointSessionsReturn {
  sessions: EndpointSession[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

/** The users' conversations of an endpoint (optionally one user's), live. */
export function useEndpointSessions(id: string | undefined, o: { user?: string } = {}): UseEndpointSessionsReturn {
  const { client } = usePolpoContext();
  const [sessions, setSessions] = useState<EndpointSession[]>([]);
  const [isLoading, setIsLoading] = useState(!!id);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    if (!id) return;
    try {
      setSessions(await client.getEndpointSessions(id, o.user ? { user: o.user } : {}));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client, id, o.user]);
  useEffect(() => {
    if (!id) { setSessions([]); setIsLoading(false); return; }
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch, id]);
  useRefetchOn(() => { void refetch(); }, id, ["endpoint:run"]);
  return { sessions, isLoading, error, refetch };
}

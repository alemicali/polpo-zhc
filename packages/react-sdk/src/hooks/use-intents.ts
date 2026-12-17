import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type { Intent, IntentCreate, IntentStatus } from "@polpo-ai/sdk";

export interface UseIntentsOptions {
  agent?: string;
  status?: IntentStatus | "open";
  sessionId?: string;
  taskId?: string;
  limit?: number;
  /** Do not load (e.g. no session yet). */
  skip?: boolean;
}

export interface UseIntentsReturn {
  intents: Intent[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  create: (body: IntentCreate) => Promise<Intent>;
  update: (id: string, body: Parameters<ReturnType<typeof usePolpoContext>["client"]["updateIntent"]>[1]) => Promise<Intent>;
  revoke: (id: string) => Promise<Intent>;
}

/** Agents' intents (docs/autonomy.md §5), live on intent:updated. */
export function useIntents(opts: UseIntentsOptions = {}): UseIntentsReturn {
  const { client } = usePolpoContext();
  const [intents, setIntents] = useState<Intent[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const { agent, status, sessionId, taskId, limit, skip } = opts;

  const refetch = useCallback(async () => {
    if (skip) { setIntents([]); return; }
    setIsLoading(true);
    try {
      const r = await client.getIntents({
        ...(agent ? { agent } : {}), ...(status ? { status } : {}), ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}), ...(limit ? { limit } : {}),
      });
      setIntents(r.intents);
      setError(null);
    } catch (err) {
      setError(err as Error);
    } finally {
      setIsLoading(false);
    }
  }, [client, agent, status, sessionId, taskId, limit, skip]);
  useEffect(() => { void refetch(); }, [refetch]);

  const { events } = useEvents(["intent:updated"], 5);
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    const last = events.at(-1);
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    const d = last.data as { agent?: string; sessionId?: string; taskId?: string } | undefined;
    if (agent && d?.agent && d.agent !== agent) return;
    void refetch();
  }, [events, agent, refetch]);

  const create = useCallback(async (body: IntentCreate) => {
    const r = await client.createIntent(body);
    await refetch();
    return r.intent;
  }, [client, refetch]);
  const update = useCallback<UseIntentsReturn["update"]>(async (id, body) => {
    const r = await client.updateIntent(id, body);
    await refetch();
    return r.intent;
  }, [client, refetch]);
  const revoke = useCallback(async (id: string) => {
    const r = await client.revokeIntent(id);
    await refetch();
    return r.intent;
  }, [client, refetch]);

  return { intents, isLoading, error, refetch, create, update, revoke };
}

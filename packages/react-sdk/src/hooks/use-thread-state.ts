import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type { ThreadKind, ThreadUpdate, ThreadView } from "@polpo-ai/sdk";

export interface UseThreadStateReturn {
  /** The state, the header the agent sees, the thread; undefined until loaded (or with no id). */
  view: ThreadView | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Change it as the person (thread_update fields and/or raw events). */
  update: (body: { update?: ThreadUpdate; events?: Array<{ type: string; payload?: Record<string, unknown> }> }) => Promise<ThreadView>;
}

/** A chat's (kind "session") or a task's thread state, live on thread:updated. */
export function useThreadState(kind: ThreadKind, id: string | undefined | null): UseThreadStateReturn {
  const { client } = usePolpoContext();
  const [view, setView] = useState<ThreadView | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    if (!id) { setView(undefined); return; }
    setIsLoading(true);
    try {
      setView(await client.getThreadState(kind, id));
      setError(null);
    } catch (err) {
      setError(err as Error);
    } finally {
      setIsLoading(false);
    }
  }, [client, kind, id]);
  useEffect(() => { setView(undefined); void refetch(); }, [refetch]);

  const { events } = useEvents(["thread:updated"], 5);
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    const last = events.at(-1);
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    const data = last.data as { kind?: string; id?: string } | undefined;
    if (data?.kind === kind && data.id === id) void refetch();
  }, [events, kind, id, refetch]);

  const update = useCallback<UseThreadStateReturn["update"]>(async (body) => {
    if (!id) throw new Error("no conversation");
    const r = await client.updateThreadState(kind, id, body);
    setView({ thread: r.thread, state: r.state, header: r.header });
    return r;
  }, [client, kind, id]);

  return { view, isLoading, error, refetch, update };
}

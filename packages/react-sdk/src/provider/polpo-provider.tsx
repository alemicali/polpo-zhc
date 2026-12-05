import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useStableValue } from "../hooks/use-stable-value.js";
import { PolpoClient } from "@polpo-ai/sdk";
import { EventSourceManager } from "@polpo-ai/sdk";
import type { SSEEvent } from "@polpo-ai/sdk";
import { PolpoStore } from "@polpo-ai/sdk";
import { PolpoContext } from "./polpo-context.js";
import { catchUpSince, catchUpTasks } from "./task-catch-up.js";

export interface PolpoProviderProps {
  baseUrl: string;
  /** @deprecated No longer used. Kept for backwards compatibility. */
  projectId?: string;
  apiKey?: string;
  children: ReactNode;
  autoConnect?: boolean;
  eventFilter?: string[];
}

export function PolpoProvider({
  baseUrl,
  apiKey,
  children,
  autoConnect = true,
  eventFilter,
}: PolpoProviderProps) {
  const configKey = `${baseUrl}|${apiKey ?? ""}`;
  const storeRef = useRef<PolpoStore>(null as unknown as PolpoStore);
  const clientRef = useRef<PolpoClient>(null as unknown as PolpoClient);
  const lastConfigKey = useRef("");

  if (lastConfigKey.current !== configKey) {
    lastConfigKey.current = configKey;
    clientRef.current = new PolpoClient({ baseUrl, apiKey });
    storeRef.current = new PolpoStore();
  }

  const client = clientRef.current!;
  const store = storeRef.current!;
  const stableEventFilter = useStableValue(eventFilter);

  // SSE connection lifecycle
  useEffect(() => {
    if (!autoConnect) return;

    let pendingEvents: SSEEvent[] = [];
    let batchScheduled = false;
    let hasConnected = false;
    /** When the latest event was received: a reconnect catches up on tasks from there. */
    let lastEventAt: string | undefined;
    /** Client time the stream was last known up (fallback when no event carried a timestamp). */
    let connectedUntil = Date.now();
    let connected = false;

    const flushBatch = () => {
      if (pendingEvents.length > 0) {
        store.applyEventBatch(pendingEvents);
        pendingEvents = [];
      }
      batchScheduled = false;
    };

    const es = new EventSourceManager({
      // URL + auth headers (an API key goes in a header, never in the URL) + the client's fetch
      ...client.getEventsConnection(stableEventFilter),
      onEvent: (event) => {
        if (event.timestamp && (!lastEventAt || event.timestamp > lastEventAt)) lastEventAt = event.timestamp;
        pendingEvents.push(event);
        if (!batchScheduled) {
          batchScheduled = true;
          queueMicrotask(flushBatch);
        }
      },
      onStatusChange: (status) => {
        store.setConnectionStatus(status);
        if (connected && status !== "connected") connectedUntil = Date.now();
        connected = status === "connected";
        if (status === "connected") {
          if (hasConnected) {
            // Re-fetch after reconnect to fill SSE gaps. On the first
            // connection the resource hooks already issue these requests;
            // repeating all four here doubled cold-start network traffic.
            // Tasks: only those updated while the stream was down, merged into
            // the store (the whole list is thousands of ~10 KB tasks).
            Promise.all([
              catchUpTasks(client, store, catchUpSince(lastEventAt, connectedUntil)),
              client.getMissions().then((m) => store.setMissions(m)),
              client.getAgents().then((a) => store.setAgents(a)),
              client.getProcesses().then((p) => store.setProcesses(p)),
            ]).catch(() => {
              /* individual errors handled by hooks */
            });
          }
          hasConnected = true;
        }
      },
    });

    es.connect();
    return () => es.disconnect();
  }, [configKey, autoConnect, stableEventFilter]);

  const value = useMemo(() => ({ client, store }), [client, store]);

  return (
    <PolpoContext.Provider value={value}>
      {children}
    </PolpoContext.Provider>
  );
}

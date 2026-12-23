import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpo } from "./use-polpo.js";
import { useEvents } from "./use-events.js";
import type { ApprovalContext } from "@polpo-ai/sdk";

export interface UseApprovalContextReturn {
  /** The request with its task, mission, agent, decision and attachments; null until loaded. */
  context: ApprovalContext | null;
  isLoading: boolean;
  error: Error | null;
  refetch: () => void;
}

const APPROVAL_EVENTS = ["approval:resolved", "approval:rejected", "approval:timeout", "approval:withdrawn"];

/**
 * One approval request with what a person needs to decide it (GET /approvals/:id/context).
 * Refetches when an approval is resolved, so a card shows the new status. `null` id: nothing.
 */
export function useApprovalContext(requestId: string | null | undefined): UseApprovalContextReturn {
  const { client } = usePolpo();
  const [context, setContext] = useState<ApprovalContext | null>(null);
  const [isLoading, setIsLoading] = useState(!!requestId);
  const [error, setError] = useState<Error | null>(null);
  const [fetchCount, setFetchCount] = useState(0);
  const refetch = useCallback(() => setFetchCount((c) => c + 1), []);

  useEffect(() => {
    if (!client || !requestId) { setContext(null); setIsLoading(false); return; }
    let cancelled = false;
    setIsLoading((was) => was || fetchCount === 0);
    client
      .getApprovalContext(requestId)
      .then((ctx) => { if (!cancelled) { setContext(ctx); setError(null); } })
      .catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e : new Error(String(e))); })
      .finally(() => { if (!cancelled) setIsLoading(false); });
    return () => { cancelled = true; };
  }, [client, requestId, fetchCount]);

  const { events } = useEvents(APPROVAL_EVENTS, 1);
  const latest = events.at(-1);
  const handled = useRef(latest?.id);
  useEffect(() => {
    if (!latest?.id || handled.current === latest.id) return;
    handled.current = latest.id;
    const data = latest.data as { requestId?: string } | undefined;
    if (!data?.requestId || data.requestId === requestId) refetch();
  }, [latest, requestId, refetch]);

  return { context, isLoading, error, refetch };
}

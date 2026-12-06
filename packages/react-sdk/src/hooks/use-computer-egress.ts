import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type { ComputerEgressFailurePolicy, ComputerEgressMode, ComputerEgressStatus, ComputerSummary } from "@polpo-ai/sdk";

export interface UseComputerEgressReturn {
  /** What its VM sees now: tailnet, proxy reachable, egress mode, failure policy, tunnel state and exit address. */
  status: ComputerEgressStatus | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Change its egress mode, failure policy and / or direct destinations (null: back to the default / none). */
  update: (patch: { egressMode?: ComputerEgressMode | null; egressFailurePolicy?: ComputerEgressFailurePolicy | null; egressDirect?: string[] | null }) => Promise<ComputerSummary>;
}

/**
 * A remote computer's egress (GET /computers/:id/egress), live: fetched again when the computer
 * changes (`computer:changed`, including action "egress": its tunnel changed state). Never starts it.
 */
export function useComputerEgress(id: string | undefined): UseComputerEgressReturn {
  const { client } = usePolpoContext();
  const [status, setStatus] = useState<ComputerEgressStatus>();
  const [isLoading, setLoading] = useState(!!id);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    if (!id) return;
    try {
      setStatus(await client.getComputerEgress(id));
      setError(null);
    } catch (err) {
      setError(err as Error);
    } finally {
      setLoading(false);
    }
  }, [client, id]);
  useEffect(() => { void refetch(); }, [refetch]);
  const { events } = useEvents(["computer:changed"], 5);
  const last = events.at(-1);
  const handled = useRef(last?.id);
  useEffect(() => {
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    if ((last.data as { id?: string } | undefined)?.id === id) void refetch();
  }, [last, refetch, id]);
  const update = useCallback(async (patch: { egressMode?: ComputerEgressMode | null; egressFailurePolicy?: ComputerEgressFailurePolicy | null; egressDirect?: string[] | null }) => {
    if (!id) throw new Error("No computer");
    const c = await client.updateComputer(id, patch);
    void refetch();
    return c;
  }, [client, id, refetch]);
  return { status, isLoading, error, refetch, update };
}

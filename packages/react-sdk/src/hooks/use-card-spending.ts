import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpo } from "./use-polpo.js";
import { useEvents } from "./use-events.js";
import type { CardSpendQuery, CardSpendRecord } from "@polpo-ai/sdk";

export interface UseCardSpendingReturn {
  payments: CardSpendRecord[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => void;
}

const CARD_EVENTS = ["card-payment:changed", "approval:requested", "approval:resolved"];

/**
 * The card spending log: payments agents made or tried with vault cards (browser_autofill),
 * newest first, filtered by agent / owner / card / task / outcome. Refetches when a payment changes
 * (SSE "card-payment:changed") or an approval is asked or resolved. Never card numbers or CVVs.
 */
export function useCardSpending(query: CardSpendQuery = {}): UseCardSpendingReturn {
  const { client } = usePolpo();
  const [payments, setPayments] = useState<CardSpendRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [fetchCount, setFetchCount] = useState(0);
  const key = JSON.stringify(query);
  const { events } = useEvents(CARD_EVENTS, 1);

  const refetch = useCallback(() => setFetchCount((c) => c + 1), []);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    client
      .listCardSpending(JSON.parse(key) as CardSpendQuery)
      .then((list) => { if (!cancelled) { setPayments(list); setError(null); } })
      .catch((err: unknown) => { if (!cancelled) setError(err as Error); })
      .finally(() => { if (!cancelled) setIsLoading(false); });
    return () => { cancelled = true; };
  }, [client, key, fetchCount]);

  const latestEventId = events.at(-1)?.id;
  const handled = useRef(latestEventId);
  useEffect(() => {
    if (!latestEventId || handled.current === latestEventId) return;
    handled.current = latestEventId;
    refetch();
  }, [latestEventId, refetch]);

  return { payments, isLoading, error, refetch };
}

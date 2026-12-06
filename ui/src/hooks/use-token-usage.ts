import { useCallback, useEffect, useRef, useState } from "react";
import { useEvents } from "@polpo-ai/react";
import { apiUrl, config } from "@/lib/config";

export type TokenUsageRange = "today" | "yesterday" | "24h" | "7d" | "30d" | "all";

/** An explicit window (epoch millis; `until` exclusive), sent as the route's `since` / `until`. */
export interface TokenUsageWindow {
  since: number;
  until?: number;
}

export interface TokenUsageStats {
  range: TokenUsageRange;
  /** The window the server counted (ISO): its start, and its end for a closed one. */
  since?: string;
  until?: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  taskTokens: number;
  cost: number;
  calls: number;
}

/**
 * The route's query: the range, plus the window's bounds when given (the server's "today" and
 * "yesterday" are its own time zone's days; the viewer's calendar day comes as explicit bounds).
 */
export function tokenUsageQuery(range: TokenUsageRange, bounds?: TokenUsageWindow): string {
  const params = new URLSearchParams({ range });
  if (bounds) {
    params.set("since", new Date(bounds.since).toISOString());
    if (bounds.until !== undefined) params.set("until", new Date(bounds.until).toISOString());
  }
  return params.toString();
}

/** Token usage in the range; `bounds` pins its exact window (the dashboard's "Yesterday", in the viewer's time zone). */
export function useTokenUsage(range: TokenUsageRange, bounds?: TokenUsageWindow) {
  const { events } = useEvents(["token-usage:recorded", "agent:finished", "task:transition"], 1);
  const [usage, setUsage] = useState<TokenUsageStats | null>(null);
  const [loading, setLoading] = useState(true);
  const query = tokenUsageQuery(range, bounds);

  const refresh = useCallback(async () => {
    try {
      const headers = config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : undefined;
      const response = await fetch(apiUrl(`/api/v1/token-usage?${query}`), {
        headers,
        credentials: "include",
      });
      const payload = await response.json();
      if (response.ok && payload.ok) setUsage(payload.data);
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    setLoading(true);
    void refresh();
    const timer = window.setInterval(() => void refresh(), 60_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const latestEventId = events.at(-1)?.id;
  const handledEventRef = useRef(latestEventId);
  useEffect(() => {
    if (!latestEventId || handledEventRef.current === latestEventId) return;
    handledEventRef.current = latestEventId;
    void refresh();
  }, [latestEventId, refresh]);

  return { usage, loading, refresh };
}

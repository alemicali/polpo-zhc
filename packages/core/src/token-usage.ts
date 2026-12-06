/** LLM usage of one model call (chat turns and background continuations), for cost reporting. */
export interface TokenUsageRecord {
  timestamp: string;
  source: "orchestrator_chat" | "agent_chat" | "background_wait" | "agent_harness" | "search_ask" | "decision" | "image";
  provider?: string;
  model?: string;
  sessionId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cost: number;
}

export type TokenUsageRange = "1h" | "today" | "yesterday" | "24h" | "7d" | "30d" | "all";
export const TOKEN_USAGE_RANGES: readonly TokenUsageRange[] = ["1h", "today", "yesterday", "24h", "7d", "30d", "all"];

const RANGE_MS: Record<Exclude<TokenUsageRange, "all" | "today" | "yesterday">, number> = {
  "1h": 60 * 60 * 1_000,
  "24h": 24 * 60 * 60 * 1_000,
  "7d": 7 * 24 * 60 * 60 * 1_000,
  "30d": 30 * 24 * 60 * 60 * 1_000,
};

/** A time window in epoch millis: from `start` (inclusive) to `end` (exclusive; absent: up to now). */
export interface TokenUsageWindow {
  start: number;
  end?: number;
}

/** Local midnight of the day `now` falls in. */
function startOfDay(now: number): number {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start.getTime();
}

/**
 * Epoch millis of the start of a range ("today" = local midnight, "yesterday" = the local midnight
 * before it, "all" = 0). Local is the server process's time zone: a client in another one passes
 * its own bounds (GET /token-usage `since` / `until`).
 */
export function tokenUsageRangeStart(range: TokenUsageRange, now = Date.now()): number {
  if (range === "all") return 0;
  if (range === "today") return startOfDay(now);
  if (range === "yesterday") {
    const start = new Date(startOfDay(now));
    start.setDate(start.getDate() - 1);
    return start.getTime();
  }
  return now - RANGE_MS[range];
}

/** Epoch millis of the end of a range (exclusive): "yesterday" ends at today's local midnight; the others run to now (undefined). */
export function tokenUsageRangeEnd(range: TokenUsageRange, now = Date.now()): number | undefined {
  return range === "yesterday" ? startOfDay(now) : undefined;
}

/** A range, or an explicit window, as a window. */
export function tokenUsageWindow(range: TokenUsageRange | TokenUsageWindow, now = Date.now()): TokenUsageWindow {
  if (typeof range !== "string") return range;
  const end = tokenUsageRangeEnd(range, now);
  return { start: tokenUsageRangeStart(range, now), ...(end !== undefined ? { end } : {}) };
}

/** Is an instant (epoch millis) inside the window? */
export function inTokenUsageWindow(at: number, window: TokenUsageWindow): boolean {
  return at >= window.start && (window.end === undefined || at < window.end);
}

export interface TokenUsageStore {
  record(record: TokenUsageRecord): Promise<void>;
  /** Records in the range (or the explicit window), oldest first. */
  list(range: TokenUsageRange | TokenUsageWindow): Promise<TokenUsageRecord[]>;
}

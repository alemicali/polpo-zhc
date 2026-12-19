/**
 * Chat history — the pure parts of the history list (no React): sorting, the time buckets of
 * "By chat" (Today, Yesterday, Previous 7 days, Previous 30 days, then months), the per-agent
 * sections of "By agent", pinned chats and the search filter.
 *
 * "Pinned" is the UI name of the thread's `starred` flag (API, SDK, MCP and storage keep
 * `starred`; only the copy changed).
 */

/** The orchestrator's section key (threads with no agent). */
export const ORCHESTRATOR_KEY = "__orchestrator__";

export interface HistorySession {
  id: string;
  title?: string;
  createdAt?: string;
  updatedAt: string;
  messageCount: number;
  agent?: string;
  /** Pinned (the API field is `starred`). */
  starred?: boolean;
  parentSessionId?: string;
  forkMessageId?: string;
  /** "check-runs:<chat id>": where that chat's scheduled checks work (shown under it, not as a chat). */
  scope?: string;
  /** The channel a channel conversation comes from (telegram, whatsapp...); none for chats in Polpo. */
  channel?: string;
}

/** Same prefix as the server's CHECK_RUNS_SCOPE_PREFIX (@polpo-ai/core session-store). */
const CHECK_RUNS_PREFIX = "check-runs:";

/**
 * The chats of the list, without the sessions where checks work: those come back by the id of
 * the chat they report to (a run whose chat is gone stays out of the list).
 */
export function splitCheckRuns<T extends Pick<HistorySession, "id" | "scope">>(sessions: readonly T[]): { chats: T[]; runsOf: Map<string, T> } {
  const chats: T[] = [];
  const runsOf = new Map<string, T>();
  for (const s of sessions) {
    if (s.scope?.startsWith(CHECK_RUNS_PREFIX)) runsOf.set(s.scope.slice(CHECK_RUNS_PREFIX.length), s);
    else chats.push(s);
  }
  return { chats, runsOf };
}

export interface HistorySection<T> {
  key: string;
  label: string;
  items: T[];
}

function timeOf(iso: string): number {
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/** Most recently updated first (stable for equal times). */
export function sortByRecent<T extends Pick<HistorySession, "updatedAt">>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index, t: timeOf(item.updatedAt) }))
    .sort((a, b) => b.t - a.t || a.index - b.index)
    .map((e) => e.item);
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * The time bucket of a date, relative to `now` (local calendar days, like Claude's sidebar):
 * today, yesterday, the previous 7 days, the previous 30 days, then one bucket per month
 * ("October", or "October 2025" in another year). Future dates count as today.
 */
export function dateBucketOf(iso: string, now: Date): { key: string; label: string } {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return { key: "older", label: "Older" };
  const today = startOfDay(now);
  const day = startOfDay(date);
  // calendar days between (rounded: DST days are 23 or 25 hours long)
  const days = Math.round((today - day) / DAY);
  if (days <= 0) return { key: "today", label: "Today" };
  if (days === 1) return { key: "yesterday", label: "Yesterday" };
  if (days <= 7) return { key: "week", label: "Previous 7 days" };
  if (days <= 30) return { key: "month", label: "Previous 30 days" };
  const month = date.toLocaleString("en-US", { month: "long" });
  const sameYear = date.getFullYear() === now.getFullYear();
  return {
    key: `m-${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`,
    label: sameYear ? month : `${month} ${date.getFullYear()}`,
  };
}

/** "By chat": the chats in time buckets, most recent first. */
export function groupByDate<T extends Pick<HistorySession, "updatedAt">>(
  items: readonly T[],
  now: Date,
): HistorySection<T>[] {
  const sections: HistorySection<T>[] = [];
  const byKey = new Map<string, HistorySection<T>>();
  for (const item of sortByRecent(items)) {
    const bucket = dateBucketOf(item.updatedAt, now);
    let section = byKey.get(bucket.key);
    if (!section) {
      section = { key: bucket.key, label: bucket.label, items: [] };
      byKey.set(bucket.key, section);
      sections.push(section);
    }
    section.items.push(item);
  }
  return sections;
}

/** The section key of a chat in "By agent". */
export function agentKeyOf(session: Pick<HistorySession, "agent">): string {
  return session.agent || ORCHESTRATOR_KEY;
}

/**
 * "By agent": one section per agent, the orchestrator first, then the agents by their most
 * recent chat; chats most recent first inside each. `labelOf` names a section.
 */
export function groupByAgent<T extends Pick<HistorySession, "updatedAt" | "agent">>(
  items: readonly T[],
  labelOf: (key: string) => string = (key) => key,
): HistorySection<T>[] {
  const byKey = new Map<string, T[]>();
  for (const item of sortByRecent(items)) {
    const key = agentKeyOf(item);
    const list = byKey.get(key) ?? [];
    list.push(item);
    byKey.set(key, list);
  }
  return [...byKey.entries()]
    .sort(([ka, a], [kb, b]) => {
      if (ka === ORCHESTRATOR_KEY) return -1;
      if (kb === ORCHESTRATOR_KEY) return 1;
      return timeOf(b[0].updatedAt) - timeOf(a[0].updatedAt);
    })
    .map(([key, list]) => ({ key, label: labelOf(key), items: list }));
}

/** Pinned chats, most recent first. */
export function pinnedOf<T extends Pick<HistorySession, "updatedAt" | "starred">>(items: readonly T[]): T[] {
  return sortByRecent(items.filter((s) => !!s.starred));
}

/** The chats that are not pinned (pinning moves a chat out of Recents into Pinned). */
export function unpinnedOf<T extends Pick<HistorySession, "starred">>(items: readonly T[]): T[] {
  return items.filter((s) => !s.starred);
}

/** Lowercased, accents stripped, trimmed. */
export function normalizeQuery(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
}

/**
 * The search: every word of the query must appear in the chat's title or in its agent's name
 * (`agentLabel` gives the display name, e.g. the orchestrator's). An empty query keeps all.
 */
export function filterSessions<T extends Pick<HistorySession, "title" | "agent">>(
  items: readonly T[],
  query: string,
  agentLabel: (key: string) => string = (key) => key,
): T[] {
  const words = normalizeQuery(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...items];
  return items.filter((s) => {
    const key = agentKeyOf(s);
    const hay = normalizeQuery(`${s.title ?? "Untitled"} ${s.agent ?? ""} ${agentLabel(key)}`);
    return words.every((w) => hay.includes(w));
  });
}

/** True when a group title matches the search (same rules as the chats). */
export function matchesQuery(text: string, query: string): boolean {
  const words = normalizeQuery(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = normalizeQuery(text);
  return words.every((w) => hay.includes(w));
}

// ── the view: filters, sorting and the other groupings ──

/** The channel key of a chat: its channel, or "web" for a chat in Polpo (web and app). */
export const WEB_CHANNEL = "web";
export function channelKeyOf(session: Pick<HistorySession, "channel">): string {
  return session.channel || WEB_CHANNEL;
}

const CHANNEL_LABELS: Record<string, string> = {
  web: "Polpo (web and app)",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  "whatsapp-business": "WhatsApp Business",
  slack: "Slack",
  discord: "Discord",
  email: "Email",
  voice: "Voice",
  sms: "SMS",
  webhook: "Webhook",
};

export function channelLabel(key: string): string {
  return CHANNEL_LABELS[key] ?? key.charAt(0).toUpperCase() + key.slice(1);
}

/** A channel group's conversation (its scope names the group); check runs are not chats. */
export function isChannelGroup(session: Pick<HistorySession, "scope">): boolean {
  return !!session.scope && !session.scope.startsWith(CHECK_RUNS_PREFIX);
}

export interface HistoryFilters {
  channels: readonly string[];
  agents: readonly string[];
  status: "all" | "running";
  kind: "all" | "direct" | "groups";
}

/** The chats the filters keep (an empty list of channels or agents keeps them all). */
export function applyFilters<T extends Pick<HistorySession, "id" | "agent" | "channel" | "scope">>(
  items: readonly T[],
  filters: HistoryFilters,
  running: ReadonlySet<string>,
): T[] {
  const channels = new Set(filters.channels);
  const agents = new Set(filters.agents);
  return items.filter((s) =>
    (channels.size === 0 || channels.has(channelKeyOf(s)))
    && (agents.size === 0 || agents.has(agentKeyOf(s)))
    && (filters.status === "all" || running.has(s.id))
    && (filters.kind === "all" || (filters.kind === "groups") === isChannelGroup(s)));
}

/**
 * Most recent first, by title (A→Z, untitled last; the most recent first among equals), or the
 * person's own order ("manual": chats not placed yet come first, most recent first, then the
 * placed ones in their order).
 */
export function sortSessions<T extends Pick<HistorySession, "id" | "updatedAt" | "title">>(
  items: readonly T[],
  sort: "recent" | "name" | "manual",
  order: readonly string[] = [],
): T[] {
  const recent = sortByRecent(items);
  if (sort === "recent") return recent;
  if (sort === "manual") {
    const rank = new Map(order.map((id, i) => [id, i]));
    const unplaced = recent.filter((s) => !rank.has(s.id));
    const placed = recent.filter((s) => rank.has(s.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
    return [...unplaced, ...placed];
  }
  const title = (s: T) => normalizeQuery(s.title ?? "");
  return recent
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const ta = title(a.item);
      const tb = title(b.item);
      if (!ta !== !tb) return ta ? -1 : 1;
      return ta.localeCompare(tb) || a.index - b.index;
    })
    .map((e) => e.item);
}

/** Sections by a key, in the order the (already sorted) chats first show each key, unless `order` ranks them. */
function sectionsBy<T>(items: readonly T[], keyOf: (item: T) => string, labelOf: (key: string) => string, order?: (a: string, b: string) => number): HistorySection<T>[] {
  const byKey = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    byKey.set(key, [...(byKey.get(key) ?? []), item]);
  }
  const keys = [...byKey.keys()];
  if (order) keys.sort(order);
  return keys.map((key) => ({ key, label: labelOf(key), items: byKey.get(key)! }));
}

/** "By channel": Polpo's own chats first, then each channel by its most recent chat. */
export function groupByChannel<T extends Pick<HistorySession, "updatedAt" | "channel">>(items: readonly T[]): HistorySection<T>[] {
  return sectionsBy(items, channelKeyOf, channelLabel, (a, b) => (a === WEB_CHANNEL ? -1 : b === WEB_CHANNEL ? 1 : 0));
}

/** "By status": the chats an agent is working in now, then the others. */
export function groupByStatus<T extends Pick<HistorySession, "id">>(items: readonly T[], running: ReadonlySet<string>): HistorySection<T>[] {
  return sectionsBy(items, (s) => (running.has(s.id) ? "running" : "idle"), (k) => (k === "running" ? "Working now" : "Idle"),
    (a, b) => (a === "running" ? -1 : b === "running" ? 1 : 0));
}

/** The ungrouped section's key in "By group". */
export const UNGROUPED_KEY = "__ungrouped__";

/**
 * "By group": the chats in no group of the person's first (no title), then each of their groups
 * in order — empty ones too, so a chat can be moved there — unless `hideEmpty` (a search or
 * filter is on). The chats keep the order they come in.
 */
export function groupByCustom<T extends Pick<HistorySession, "id">>(
  items: readonly T[],
  groups: ReadonlyArray<{ id: string; name: string }>,
  groupOf: Readonly<Record<string, string>>,
  hideEmpty = false,
): HistorySection<T>[] {
  const known = new Set(groups.map((g) => g.id));
  const byGroup = new Map<string, T[]>();
  const loose: T[] = [];
  for (const item of items) {
    const g = groupOf[item.id];
    if (g && known.has(g)) byGroup.set(g, [...(byGroup.get(g) ?? []), item]);
    else loose.push(item);
  }
  const sections: HistorySection<T>[] = [];
  if (loose.length > 0) sections.push({ key: UNGROUPED_KEY, label: "", items: loose });
  for (const g of groups) {
    const list = byGroup.get(g.id) ?? [];
    if (list.length > 0 || !hideEmpty) sections.push({ key: g.id, label: g.name, items: list });
  }
  return sections;
}

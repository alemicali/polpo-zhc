/**
 * How the chat history is shown: grouped by date (the default), agent, channel, status or not at
 * all; sorted by most recent or name; filtered by channel, agent, status and kind. This person's
 * choice, kept in this browser.
 *
 * Storage may be unavailable (private mode, blocked): every read and write is guarded and the
 * in-memory copy keeps working for the visit. Every mounted history (the drill-in sidebar, the
 * chat page's panel) follows the same value.
 *
 * The older "organize" switch (By chat / By agent) is the `group` of the view: "chat" is date,
 * "agent" is agent. A value saved by it is read once and carried into the view.
 */

import { useSyncExternalStore } from "react";

export type ChatHistoryGroup = "date" | "agent" | "channel" | "status" | "none";
export type ChatHistorySort = "recent" | "name";
/** all, or only the chats an agent is working in now. */
export type ChatHistoryStatusFilter = "all" | "running";
/** all, the person's direct chats (web or a channel's private chat), or channel groups. */
export type ChatHistoryKind = "all" | "direct" | "groups";

export interface ChatHistoryView {
  group: ChatHistoryGroup;
  sort: ChatHistorySort;
  /** Channels shown ("web" for chats in Polpo); empty: every channel. */
  channels: string[];
  /** Agents shown (their names, the orchestrator's key for Polpo); empty: every agent. */
  agents: string[];
  status: ChatHistoryStatusFilter;
  kind: ChatHistoryKind;
}

export const CHAT_HISTORY_VIEW_KEY = "polpo-chat-history-view";
/** The older switch's key: read once, when no view is saved. */
export const CHAT_HISTORY_ORGANIZE_KEY = "polpo-chat-history-organize";

export const DEFAULT_CHAT_HISTORY_VIEW: ChatHistoryView = {
  group: "date", sort: "recent", channels: [], agents: [], status: "all", kind: "all",
};

const GROUPS: readonly ChatHistoryGroup[] = ["date", "agent", "channel", "status", "none"];
const SORTS: readonly ChatHistorySort[] = ["recent", "name"];

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === "string" && v.length > 0))].slice(0, 100) : [];

/** A saved value made safe: unknown fields dropped, missing ones from the default. */
export function normalizeChatHistoryView(value: unknown): ChatHistoryView {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    group: GROUPS.includes(v.group as ChatHistoryGroup) ? v.group as ChatHistoryGroup : DEFAULT_CHAT_HISTORY_VIEW.group,
    sort: SORTS.includes(v.sort as ChatHistorySort) ? v.sort as ChatHistorySort : DEFAULT_CHAT_HISTORY_VIEW.sort,
    channels: strings(v.channels),
    agents: strings(v.agents),
    status: v.status === "running" ? "running" : "all",
    kind: v.kind === "direct" || v.kind === "groups" ? v.kind : "all",
  };
}

/** Filters narrow the list (grouping and sorting do not). */
export function viewHasFilters(view: ChatHistoryView): boolean {
  return view.channels.length > 0 || view.agents.length > 0 || view.status !== "all" || view.kind !== "all";
}

function read(): ChatHistoryView {
  try {
    const stored = localStorage.getItem(CHAT_HISTORY_VIEW_KEY);
    if (stored) return normalizeChatHistoryView(JSON.parse(stored));
    const organize = localStorage.getItem(CHAT_HISTORY_ORGANIZE_KEY);
    return organize === "agent" ? { ...DEFAULT_CHAT_HISTORY_VIEW, group: "agent" } : DEFAULT_CHAT_HISTORY_VIEW;
  } catch {
    return DEFAULT_CHAT_HISTORY_VIEW;
  }
}

let current: ChatHistoryView = read();
const listeners = new Set<() => void>();

function emit(next: ChatHistoryView) {
  current = next;
  listeners.forEach((cb) => cb());
}

let watching = false;
function subscribe(cb: () => void) {
  listeners.add(cb);
  if (!watching && typeof window !== "undefined") {
    watching = true;
    // another tab changed it
    window.addEventListener("storage", (event) => {
      if (event.key === CHAT_HISTORY_VIEW_KEY || event.key === CHAT_HISTORY_ORGANIZE_KEY || event.key === null) emit(read());
    });
  }
  return () => { listeners.delete(cb); };
}

function getSnapshot(): ChatHistoryView {
  return current;
}

export function useChatHistoryView(): ChatHistoryView {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Change part of the view (the rest stays). */
export function setChatHistoryView(patch: Partial<ChatHistoryView>): void {
  const next = normalizeChatHistoryView({ ...current, ...patch });
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  try { localStorage.setItem(CHAT_HISTORY_VIEW_KEY, JSON.stringify(next)); } catch { /* storage unavailable: memory carries the visit */ }
  emit(next);
}

/** Back to every chat (grouping and sorting stay). */
export function clearChatHistoryFilters(): void {
  setChatHistoryView({ channels: [], agents: [], status: "all", kind: "all" });
}

// ── the older switch (By chat / By agent), kept for its callers ──

export type ChatHistoryOrganize = "chat" | "agent";
export const DEFAULT_CHAT_HISTORY_ORGANIZE: ChatHistoryOrganize = "chat";

export function isChatHistoryOrganize(value: unknown): value is ChatHistoryOrganize {
  return value === "chat" || value === "agent";
}

export function useChatHistoryOrganize(): ChatHistoryOrganize {
  return useChatHistoryView().group === "agent" ? "agent" : "chat";
}

export function setChatHistoryOrganize(value: ChatHistoryOrganize): void {
  setChatHistoryView({ group: value === "agent" ? "agent" : "date" });
}

/** Tests: re-read storage. */
export function resetChatHistoryOrganizeForTests(): void {
  emit(read());
}

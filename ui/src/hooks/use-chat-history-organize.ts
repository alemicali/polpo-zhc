/**
 * How the chat history is shown: grouped by date (the default), agent, channel, status, the
 * person's own groups or not at all; sorted by most recent, name or the person's own order;
 * filtered by channel, agent, status and kind.
 *
 * The person's choice follows them across devices: the server keeps it in their preferences
 * (`chatList`, GET/PATCH /api/v1/preferences, saved shortly after each change) and this browser
 * keeps a copy for the first paint and for when the server can't be reached. Storage may be
 * unavailable (private mode, blocked): every read and write is guarded and the in-memory copy
 * keeps working for the visit. Every mounted history follows the same value.
 *
 * The older "organize" switch (By chat / By agent) is the `group` of the view: "chat" is date,
 * "agent" is agent. A value saved by it is read once and carried into the view.
 */

import { useSyncExternalStore } from "react";
import type { ChatListPreferences } from "@polpo-ai/react";

export type ChatHistoryGroup = "date" | "agent" | "channel" | "status" | "custom" | "none";
export type ChatHistorySort = "recent" | "name" | "manual";
/** all, or only the chats an agent is working in now. */
export type ChatHistoryStatusFilter = "all" | "running";
/** all, the person's direct chats (web or a channel's private chat), or channel groups. */
export type ChatHistoryKind = "all" | "direct" | "groups";

export interface ChatGroup {
  id: string;
  name: string;
}

export interface ChatHistoryView {
  group: ChatHistoryGroup;
  sort: ChatHistorySort;
  /** Channels shown ("web" for chats in Polpo); empty: every channel. */
  channels: string[];
  /** Agents shown (their names, the orchestrator's key for Polpo); empty: every agent. */
  agents: string[];
  status: ChatHistoryStatusFilter;
  kind: ChatHistoryKind;
  /** Chat ids in the person's own order (sort "manual"). */
  order: string[];
  /** The person's own groups, in order. */
  groups: ChatGroup[];
  /** Chat id → custom group id. */
  groupOf: Record<string, string>;
}

export const CHAT_HISTORY_VIEW_KEY = "polpo-chat-history-view";
/** The older switch's key: read once, when no view is saved. */
export const CHAT_HISTORY_ORGANIZE_KEY = "polpo-chat-history-organize";
/** Most chats kept in the manual order or in groups (same cap as the server). */
export const MAX_CHAT_LIST_ITEMS = 2000;
export const MAX_CHAT_GROUPS = 100;

export const DEFAULT_CHAT_HISTORY_VIEW: ChatHistoryView = {
  group: "date", sort: "recent", channels: [], agents: [], status: "all", kind: "all", order: [], groups: [], groupOf: {},
};

const GROUPS: readonly ChatHistoryGroup[] = ["date", "agent", "channel", "status", "custom", "none"];
const SORTS: readonly ChatHistorySort[] = ["recent", "name", "manual"];

const strings = (value: unknown, max = 100): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === "string" && v.length > 0))].slice(0, max) : [];

function chatGroups(value: unknown): ChatGroup[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: ChatGroup[] = [];
  for (const g of value) {
    if (!g || typeof g !== "object") continue;
    const { id, name } = g as Record<string, unknown>;
    if (typeof id !== "string" || !id || seen.has(id) || typeof name !== "string") continue;
    seen.add(id);
    out.push({ id, name: name.trim().slice(0, 80) || "Group" });
  }
  return out.slice(0, MAX_CHAT_GROUPS);
}

/** A saved value made safe: unknown fields dropped, missing ones from the default. */
export function normalizeChatHistoryView(value: unknown): ChatHistoryView {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const groups = chatGroups(v.groups);
  const ids = new Set(groups.map((g) => g.id));
  const groupOf: Record<string, string> = {};
  if (v.groupOf && typeof v.groupOf === "object") {
    for (const [chat, group] of Object.entries(v.groupOf as Record<string, unknown>).slice(-MAX_CHAT_LIST_ITEMS)) {
      if (typeof group === "string" && ids.has(group)) groupOf[chat] = group;
    }
  }
  return {
    group: GROUPS.includes(v.group as ChatHistoryGroup) ? v.group as ChatHistoryGroup : DEFAULT_CHAT_HISTORY_VIEW.group,
    sort: SORTS.includes(v.sort as ChatHistorySort) ? v.sort as ChatHistorySort : DEFAULT_CHAT_HISTORY_VIEW.sort,
    channels: strings(v.channels),
    agents: strings(v.agents, 200),
    status: v.status === "running" ? "running" : "all",
    kind: v.kind === "direct" || v.kind === "groups" ? v.kind : "all",
    order: strings(v.order, MAX_CHAT_LIST_ITEMS),
    groups,
    groupOf,
  };
}

/** Filters narrow the list (grouping, sorting and the person's groups do not). */
export function viewHasFilters(view: ChatHistoryView): boolean {
  return view.channels.length > 0 || view.agents.length > 0 || view.status !== "all" || view.kind !== "all";
}

function readLocal(): ChatHistoryView {
  try {
    const stored = localStorage.getItem(CHAT_HISTORY_VIEW_KEY);
    if (stored) return normalizeChatHistoryView(JSON.parse(stored));
    const organize = localStorage.getItem(CHAT_HISTORY_ORGANIZE_KEY);
    return organize === "agent" ? { ...DEFAULT_CHAT_HISTORY_VIEW, group: "agent" } : DEFAULT_CHAT_HISTORY_VIEW;
  } catch {
    return DEFAULT_CHAT_HISTORY_VIEW;
  }
}

function writeLocal(view: ChatHistoryView): void {
  try { localStorage.setItem(CHAT_HISTORY_VIEW_KEY, JSON.stringify(view)); } catch { /* storage unavailable: memory carries the visit */ }
}

let current: ChatHistoryView = readLocal();
const listeners = new Set<() => void>();

function emit(next: ChatHistoryView) {
  current = next;
  listeners.forEach((cb) => cb());
}

// ── the server copy ──

type Saver = (prefs: Omit<ChatListPreferences, "updatedAt">) => Promise<unknown>;
let saver: Saver | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** How long after the last change the view is sent to the server. */
export const CHAT_LIST_SAVE_DELAY_MS = 800;

function scheduleSave() {
  if (!saver) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saver?.(toPreferences(current))?.catch?.(() => { /* the local copy keeps it; the next change retries */ });
  }, CHAT_LIST_SAVE_DELAY_MS);
}

export function toPreferences(view: ChatHistoryView): Omit<ChatListPreferences, "updatedAt"> {
  return {
    group: view.group, sort: view.sort, channels: view.channels, agents: view.agents, status: view.status, kind: view.kind,
    order: view.order, groups: view.groups, groupOf: view.groupOf,
  };
}

/** The server's save function (null: offline). Set by the chat provider. */
export function setChatListSaver(next: Saver | null): void {
  saver = next;
  if (!next && saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
}

const isDefault = (view: ChatHistoryView) => JSON.stringify(view) === JSON.stringify(DEFAULT_CHAT_HISTORY_VIEW);

/**
 * The server's copy arrived: it wins (it follows the person across devices). With none on the
 * server yet, what this browser has is sent up once.
 */
export function hydrateChatList(prefs: ChatListPreferences | undefined | null): void {
  if (prefs && Object.keys(prefs).some((k) => k !== "updatedAt")) {
    const next = normalizeChatHistoryView(prefs);
    writeLocal(next);
    if (JSON.stringify(next) !== JSON.stringify(current)) emit(next);
    return;
  }
  if (!isDefault(current)) scheduleSave();
}

let watching = false;
function subscribe(cb: () => void) {
  listeners.add(cb);
  if (!watching && typeof window !== "undefined") {
    watching = true;
    // another tab changed it
    window.addEventListener("storage", (event) => {
      if (event.key === CHAT_HISTORY_VIEW_KEY || event.key === CHAT_HISTORY_ORGANIZE_KEY || event.key === null) emit(readLocal());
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

export function getChatHistoryView(): ChatHistoryView {
  return current;
}

/** Change part of the view (the rest stays). */
export function setChatHistoryView(patch: Partial<ChatHistoryView>): void {
  const next = normalizeChatHistoryView({ ...current, ...patch });
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  writeLocal(next);
  emit(next);
  scheduleSave();
}

/** Back to every chat (grouping, sorting and the person's groups stay). */
export function clearChatHistoryFilters(): void {
  setChatHistoryView({ channels: [], agents: [], status: "all", kind: "all" });
}

// ── the person's own order ──

/**
 * Moves a chat before another one (null: to the end). `visible` is the order on screen: the
 * manual order starts from what the person sees, and the list switches to it.
 */
export function moveChat(id: string, beforeId: string | null, visible: readonly string[]): void {
  if (id === beforeId) return;
  const base = [...new Set([...visible, ...current.order])].filter((x) => x !== id);
  const at = beforeId ? base.indexOf(beforeId) : -1;
  if (at >= 0) base.splice(at, 0, id); else base.push(id);
  setChatHistoryView({ order: base.slice(0, MAX_CHAT_LIST_ITEMS), sort: "manual" });
}

/** Moves a chat one place up (-1) or down (+1) among `visible`. */
export function moveChatBy(id: string, delta: -1 | 1, visible: readonly string[]): void {
  const i = visible.indexOf(id);
  if (i < 0) return;
  const j = i + delta;
  if (j < 0 || j >= visible.length) return;
  // before the next-but-one when moving down, before the previous one when moving up
  const before = delta < 0 ? visible[j] : visible[j + 1] ?? null;
  moveChat(id, before, visible);
}

// ── the person's own groups ──

function newGroupId(): string {
  return `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** A new group (with a chat in it, when given); the list shows the person's groups. Returns its id. */
export function createChatGroup(name: string, withChat?: string): string | null {
  if (current.groups.length >= MAX_CHAT_GROUPS) return null;
  const id = newGroupId();
  setChatHistoryView({
    groups: [...current.groups, { id, name: name.trim() || "New group" }],
    groupOf: withChat ? { ...current.groupOf, [withChat]: id } : current.groupOf,
    group: "custom",
  });
  return id;
}

export function renameChatGroup(id: string, name: string): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  setChatHistoryView({ groups: current.groups.map((g) => (g.id === id ? { ...g, name: trimmed } : g)) });
}

/** Removes a group: its chats go back among the others (nothing is deleted). */
export function deleteChatGroup(id: string): void {
  setChatHistoryView({
    groups: current.groups.filter((g) => g.id !== id),
    groupOf: Object.fromEntries(Object.entries(current.groupOf).filter(([, g]) => g !== id)),
  });
}

/** Moves a group one place up (-1) or down (+1). */
export function moveChatGroupBy(id: string, delta: -1 | 1): void {
  const list = [...current.groups];
  const i = list.findIndex((g) => g.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  setChatHistoryView({ groups: list });
}

/** Puts a chat in a group (null: out of any group). */
export function setChatGroup(chatId: string, groupId: string | null): void {
  const groupOf = { ...current.groupOf };
  if (groupId) groupOf[chatId] = groupId; else delete groupOf[chatId];
  setChatHistoryView({ groupOf });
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

/** Tests: re-read storage, forget the server. */
export function resetChatHistoryOrganizeForTests(): void {
  setChatListSaver(null);
  emit(readLocal());
}

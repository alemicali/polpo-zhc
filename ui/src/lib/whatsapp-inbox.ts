/** The WhatsApp page's inbox: ordering, filters, labels and times of the conversations list. */
import type { WaBusinessContact } from "@polpo-ai/react";

export type InboxFilter = "all" | "waiting" | "open" | "closed" | "attention";

export const INBOX_FILTERS: Array<{ id: InboxFilter; label: string; hint: string }> = [
  { id: "all", label: "All", hint: "Every conversation" },
  { id: "waiting", label: "Waiting", hint: "They wrote last: nobody answered yet" },
  { id: "open", label: "Open window", hint: "Wrote in the last 24 hours: free-form replies allowed" },
  { id: "closed", label: "Closed", hint: "More than 24 hours: only templates can be sent" },
  { id: "attention", label: "Opt-out / blocked", hint: "Opted out, blocked, or answered by another app" },
];

/** When the conversation last moved: its latest message, else their last message, else the contact's update. */
export function activityAt(c: WaBusinessContact): string {
  return c.lastMessage?.at ?? c.lastInboundAt ?? c.updatedAt ?? c.createdAt;
}

/** They wrote last and no answer went out (a queued or failed send is not an answer). */
export function waitingForReply(c: WaBusinessContact): boolean {
  return c.lastMessage?.direction === "in" && !c.blocked && !c.optOut;
}

export function contactLabel(c: Pick<WaBusinessContact, "name" | "group" | "username" | "waId">): string {
  return c.name ?? c.group?.subject ?? (c.username ? `@${c.username}` : c.waId);
}

export function initialsOf(c: Pick<WaBusinessContact, "name" | "username" | "waId">): string {
  const base = (c.name ?? c.username ?? "").trim();
  if (!base) return c.waId.slice(-2);
  const parts = base.split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1]![0] : "")).toUpperCase();
}

export function inboxFilter(list: WaBusinessContact[], filter: InboxFilter, query: string): WaBusinessContact[] {
  const q = query.trim().toLowerCase();
  return list.filter((c) => {
    if (filter === "waiting" && !waitingForReply(c)) return false;
    if (filter === "open" && !c.window?.open) return false;
    if (filter === "closed" && c.window?.open) return false;
    if (filter === "attention" && !(c.optOut || c.blocked || c.thread?.owner === "other")) return false;
    if (!q) return true;
    return [c.name, c.username, c.waId, c.phone, c.group?.subject].some((v) => v?.toLowerCase().includes(q));
  });
}

/** 14:05 today, "Yesterday", a weekday within the week, else the date. */
export function shortTime(iso: string | undefined, now = new Date()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (days <= 0) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (days === 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { day: "numeric", month: "short", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}

/**
 * "Novità" — what changed in the app, newest first.
 *
 * The entries live in src/changelog/entries.ts (shared with the server, which serves them at
 * GET /api/v1/changelog): add new entries there, at the top. This module re-exports them with the
 * helpers the UI uses. Shown on /changelog and, for `highlight` entries the person has not seen
 * yet, in the What's new bar at the top. Seen state is kept per entry id (see
 * hooks/use-whats-new.ts), so ids must never change once shipped.
 */

import { CHANGELOG, type ChangelogEntry, type ChangelogKind } from "../../../src/changelog/entries";

export { CHANGELOG };
export type { ChangelogEntry, ChangelogKind };

export const CHANGELOG_KIND_LABEL: Record<ChangelogKind, string> = {
  new: "Nuovo",
  improved: "Migliorato",
  fixed: "Corretto",
};

/** Entries the person has not seen yet, newest first. */
export function unseenEntries(entries: ChangelogEntry[], seen: ReadonlySet<string>): ChangelogEntry[] {
  return entries.filter((entry) => !seen.has(entry.id));
}

/** Highlighted entries the person has not seen yet, newest first. */
export function unseenHighlights(entries: ChangelogEntry[], seen: ReadonlySet<string>): ChangelogEntry[] {
  return entries.filter((entry) => entry.highlight && !seen.has(entry.id));
}

/** "2026-10-06" → a local Date (no timezone shift). */
export function changelogDate(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return y && m && d ? new Date(y, m - 1, d) : new Date(iso);
}

const DATE_FORMAT = new Intl.DateTimeFormat("it-IT", { day: "numeric", month: "long", year: "numeric" });

/** "6 ottobre 2026" */
export function formatChangelogDate(iso: string): string {
  const date = changelogDate(iso);
  return Number.isNaN(date.getTime()) ? iso : DATE_FORMAT.format(date);
}

const LONG_DAY_FORMAT = new Intl.DateTimeFormat("it-IT", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

/** "Sabato 22 novembre 2026": the day headers of the timeline. */
export function formatChangelogDayLong(iso: string): string {
  const date = changelogDate(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const text = LONG_DAY_FORMAT.format(date);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** id → ISO datetime the entry went online on this instance (recorded by the UI server). */
export type ChangelogPublishedAt = Readonly<Record<string, string>>;

/**
 * When the entry went online: the time this instance's UI server recorded, else the entry's own
 * `publishedAt`, else undefined (entries deployed before times were recorded show the day only).
 */
export function changelogPublishedAt(entry: ChangelogEntry, recorded: ChangelogPublishedAt = {}): Date | undefined {
  for (const value of [recorded[entry.id], entry.publishedAt]) {
    if (typeof value !== "string" || !value) continue;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return undefined;
}

const SHORT_DATE_FORMAT = new Intl.DateTimeFormat("it-IT", { day: "numeric", month: "short", year: "numeric" });
const SHORT_DAY_FORMAT = new Intl.DateTimeFormat("it-IT", { day: "numeric", month: "short" });
const TIME_FORMAT = new Intl.DateTimeFormat("it-IT", { hour: "2-digit", minute: "2-digit" });

/** "22 nov 2026 · 18:52" (local time zone). */
export function formatChangelogDateTime(date: Date): string {
  return `${SHORT_DATE_FORMAT.format(date).replace(/\./g, "")} · ${TIME_FORMAT.format(date)}`;
}

/** "18:52" (local time zone). */
export function formatChangelogTime(date: Date): string {
  return TIME_FORMAT.format(date);
}

/** "online alle 18:52" today, else "online il 21 nov alle 18:52". */
export function formatChangelogOnline(date: Date, now: Date = new Date()): string {
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const time = TIME_FORMAT.format(date);
  if (sameDay) return `online alle ${time}`;
  const day = date.getFullYear() === now.getFullYear()
    ? SHORT_DAY_FORMAT.format(date)
    : SHORT_DATE_FORMAT.format(date);
  return `online il ${day.replace(/\./g, "")} alle ${time}`;
}

/**
 * Entries grouped by date, newest date first. Inside a day, entries with a known online time come
 * first, newest first; the others keep their order (newest first, as written).
 */
export function groupChangelogByDate(
  entries: ChangelogEntry[],
  recorded: ChangelogPublishedAt = {},
): { date: string; entries: ChangelogEntry[] }[] {
  const order = new Map(entries.map((entry, index) => [entry.id, index]));
  const time = (entry: ChangelogEntry) => changelogPublishedAt(entry, recorded)?.getTime();
  const sorted = [...entries].sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    const ta = time(a);
    const tb = time(b);
    if (ta !== undefined && tb !== undefined && ta !== tb) return tb - ta;
    if (ta !== undefined && tb === undefined) return -1;
    if (ta === undefined && tb !== undefined) return 1;
    return order.get(a.id)! - order.get(b.id)!;
  });
  const groups: { date: string; entries: ChangelogEntry[] }[] = [];
  for (const entry of sorted) {
    const last = groups.at(-1);
    if (last?.date === entry.date) last.entries.push(entry);
    else groups.push({ date: entry.date, entries: [entry] });
  }
  return groups;
}

/**
 * Entries newest first by when they went online: by day, then by recorded time inside a day (the
 * order the timeline shows). For the bar, so "the newest" is the one that arrived last.
 */
export function sortChangelogByOnline(entries: ChangelogEntry[], recorded: ChangelogPublishedAt = {}): ChangelogEntry[] {
  return groupChangelogByDate(entries, recorded).flatMap((day) => day.entries);
}

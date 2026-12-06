export type TimeField = "createdAt" | "updatedAt";
export type TimeRange = "today" | "yesterday" | "7d" | "30d";

export interface TimeFilterState {
  field: TimeField;
  range: TimeRange;
  /** The window's start (epoch millis, inclusive). */
  after: number;
  /** The window's end (epoch millis, exclusive): a closed window such as yesterday. Absent: up to now. */
  before?: number;
}

export const timeRangePresets: { value: TimeRange; label: string; days: number }[] = [
  { value: "today", label: "Today", days: 1 },
  { value: "yesterday", label: "Yesterday", days: 2 },
  { value: "7d", label: "Last 7 days", days: 7 },
  { value: "30d", label: "Last 30 days", days: 30 },
];

/** Local midnight of the day `now` falls in. */
function startOfDay(now: Date): Date {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start;
}

/** The preset's start: local midnight, `days - 1` days back (yesterday: the midnight before today's). */
export function getTimeRangeAfter(range: TimeRange, now = new Date()): number {
  const preset = timeRangePresets.find((item) => item.value === range);
  const start = startOfDay(now);
  start.setDate(start.getDate() - ((preset?.days ?? 1) - 1));
  return start.getTime();
}

/** The preset's end (exclusive): yesterday ends at today's local midnight; the others run to now (undefined). */
export function getTimeRangeBefore(range: TimeRange, now = new Date()): number | undefined {
  return range === "yesterday" ? startOfDay(now).getTime() : undefined;
}

/** A preset's window as a filter on `field`. */
export function timeFilterForRange(range: TimeRange, field: TimeField = "updatedAt", now = new Date()): TimeFilterState {
  const before = getTimeRangeBefore(range, now);
  return { field, range, after: getTimeRangeAfter(range, now), ...(before !== undefined ? { before } : {}) };
}

/** Is an instant (epoch millis) inside the filter's window? */
export function inTimeFilter(at: number, filter: TimeFilterState): boolean {
  return at >= filter.after && (filter.before === undefined || at < filter.before);
}

export function createDefaultTimeFilter(field: TimeField = "updatedAt"): TimeFilterState {
  return timeFilterForRange("today", field);
}

export function getTimeRangeLabel(range: TimeRange): string {
  return timeRangePresets.find((preset) => preset.value === range)?.label ?? range;
}

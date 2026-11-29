/**
 * How many tasks the Tasks page asks for per page. A desktop gets the lot at once (the list is
 * virtualized and the rows are the slim projection, ~1 KB each), a phone a few screens; further
 * pages load on scroll either way. The server caps a page at 500 (MAX_TASKS_PAGE).
 */
export const TASKS_PAGE_SIZE = { desktop: 500, narrow: 50 } as const;

/** Viewports that count as narrow (phones). */
export const TASKS_PAGE_NARROW_QUERY = "(max-width: 767px)";

/** The page size for this viewport (read once per mount: a resize does not refetch the list). */
export function tasksPageSize(): number {
  try {
    if (typeof window !== "undefined" && window.matchMedia?.(TASKS_PAGE_NARROW_QUERY).matches) return TASKS_PAGE_SIZE.narrow;
  } catch { /* no matchMedia: desktop */ }
  return TASKS_PAGE_SIZE.desktop;
}

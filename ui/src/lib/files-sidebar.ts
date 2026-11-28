/**
 * Files → the Volumes sidebar is open by default. Closing (or reopening) it is a per-person
 * preference kept on this device; the default stays open for a first visit and when storage is
 * blocked. On a narrow screen the inline sidebar would take most of the width, so without a saved
 * choice it starts closed there (as before).
 */
export const FILES_SIDEBAR_KEY = "polpo-files-sidebar";
export const FILES_SIDEBAR_NARROW_QUERY = "(max-width: 767px)";

export function parseFilesSidebar(value: string | null | undefined): boolean | undefined {
  return value === "open" ? true : value === "closed" ? false : undefined;
}

function isNarrow(): boolean {
  try { return typeof window !== "undefined" && !!window.matchMedia?.(FILES_SIDEBAR_NARROW_QUERY).matches; } catch { return false; }
}

/** True when the sidebar starts open: the saved choice, else open (closed on a narrow screen). */
export function readFilesSidebarOpen(narrow: boolean = isNarrow()): boolean {
  let saved: boolean | undefined;
  try { saved = parseFilesSidebar(localStorage.getItem(FILES_SIDEBAR_KEY)); } catch { saved = undefined; }
  return saved ?? !narrow;
}

export function writeFilesSidebarOpen(open: boolean): void {
  try {
    localStorage.setItem(FILES_SIDEBAR_KEY, open ? "open" : "closed");
  } catch {
    // storage blocked (private mode, policy): the choice lasts for this page only
  }
}

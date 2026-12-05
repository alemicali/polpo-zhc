/**
 * Tasks page filters in the URL: ?status=…&period=…&from=… (the dashboard's links) become the
 * list's server filters on load, and a tab or time change writes back to the URL (replacing the
 * entry, so Back leaves the page). The Missions page reads ?status= and the window the same way.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { useEffect, type ReactNode } from "react";

const calls = vi.hoisted(() => ({ infinite: [] as Array<Record<string, unknown>> }));
const counts = vi.hoisted(() => ({
  value: {
    total: 9,
    byStatus: { in_progress: 2, review: 1, done: 3, failed: 2, pending: 1 } as Record<string, number>,
    notReached: 1,
    byGroup: {},
    byAssignTo: {},
    buckets: [],
  },
}));

vi.mock("@polpo-ai/react", () => ({
  useTasksInfinite: (opts: Record<string, unknown>) => {
    calls.infinite.push(opts);
    return { tasks: [], total: 0, counts: counts.value, hasMore: false, isLoading: false, isLoadingMore: false, fetchNextPage: async () => {}, refresh: async () => {}, error: null };
  },
  usePolpo: () => ({ client: {} }),
  useProcesses: () => ({ processes: [] }),
  useMissions: () => ({ missions: [], isLoading: false, refetch: async () => {}, executeMission: async () => {}, resumeMission: async () => {}, abortMission: async () => {} }),
  useTasks: () => ({ tasks: [], isLoading: false }),
  useTaskFacets: () => ({ counts: null, total: null, isLoading: false, error: null, refresh: async () => {} }),
  useAgents: () => ({ agents: [], teams: [], isLoading: false }),
  useEvents: () => {},
  useSessions: () => ({}),
}));

import { statusTabCounts, useTasksPageState } from "../src/hooks/use-tasks-page";

const probe: { location: ReturnType<typeof useLocation> | null; navigate: ReturnType<typeof useNavigate> | null } = { location: null, navigate: null };
function LocationProbe() {
  const loc = useLocation();
  const nav = useNavigate();
  useEffect(() => {
    probe.location = loc;
    probe.navigate = nav;
  });
  return null;
}

function wrapper(url: string) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <MemoryRouter initialEntries={["/", url]} initialIndex={1}>
        <LocationProbe />
        {children}
      </MemoryRouter>
    );
  };
}

const last = () => calls.infinite[calls.infinite.length - 1];

beforeEach(() => {
  calls.infinite = [];
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  probe.location = null;
  probe.navigate = null;
});

describe("Tasks page reads its filters from the URL", () => {
  test("a dashboard status link filters the list server side, on the same window", () => {
    const from = "2026-11-24T15:00:00.000Z";
    const { result } = renderHook(() => useTasksPageState(), { wrapper: wrapper(`/tasks?status=failed&period=7d&from=${from}`) });
    expect(result.current.statusTab).toBe("failed");
    expect(result.current.customStatuses).toBeNull();
    expect(result.current.timeFilter).toEqual({ field: "updatedAt", range: "7d", after: Date.parse(from) });
    expect(last().status).toEqual(["failed"]);
    expect(last().updatedSince).toBe(from);
    expect(last().createdSince).toBeUndefined();
  });

  test("Cancelled is its own tab: status=cancelled filters it, Failed leaves the cancelled ones out", () => {
    const prev = counts.value.byStatus;
    counts.value.byStatus = { ...prev, cancelled: 4 };
    try {
      const { result } = renderHook(() => useTasksPageState(), { wrapper: wrapper("/tasks?status=cancelled&period=today") });
      expect(result.current.statusTab).toBe("cancelled");
      expect(result.current.customStatuses).toBeNull();
      expect(last().status).toEqual(["cancelled"]);
      act(() => result.current.setStatusTab("failed"));
      expect(last().status).toEqual(["failed"]);
      expect(statusTabCounts(counts.value as never)).toMatchObject({ failed: 2, cancelled: 4, all: 13 });
    } finally {
      counts.value.byStatus = prev;
    }
  });

  test("a status set that is no tab's (Running = in_progress + review) is a custom filter with its own count", () => {
    const { result } = renderHook(() => useTasksPageState(), { wrapper: wrapper("/tasks?status=in_progress,review&period=today") });
    expect(result.current.customStatuses).toEqual(["in_progress", "review"]);
    expect(last().status).toEqual(["in_progress", "review"]);
    expect(last().notReached).toBeUndefined();
    expect(result.current.customCount).toBe(3);
  });

  test("done is what ran: the not-reached tasks stay out of the list and the count", () => {
    const { result } = renderHook(() => useTasksPageState(), { wrapper: wrapper("/tasks?status=done,failed") });
    expect(last().status).toEqual(["done", "failed"]);
    expect(last().notReached).toBe(false);
    expect(result.current.customCount).toBe(3 - 1 + 2);
  });

  test("period=all means no time filter; no period keeps the page's default (today)", () => {
    const all = renderHook(() => useTasksPageState(), { wrapper: wrapper("/tasks?status=all&period=all") });
    expect(all.result.current.timeFilter).toBeNull();
    expect(last().updatedSince).toBeUndefined();
    expect(last().status).toBeUndefined();
    all.unmount();
    const none = renderHook(() => useTasksPageState(), { wrapper: wrapper("/tasks") });
    expect(none.result.current.timeFilter?.range).toBe("today");
    expect(last().updatedSince).toBeDefined();
  });

  test("a status link opens the list view even when the board was the last view", () => {
    localStorage.setItem("polpo-tasks-view", "kanban");
    const { result } = renderHook(() => useTasksPageState(), { wrapper: wrapper("/tasks?status=failed") });
    expect(result.current.viewMode).toBe("list");
    expect(last().status).toEqual(["failed"]);
  });

  test("changing the tab or the window writes the URL, replacing the entry", () => {
    const { result } = renderHook(() => useTasksPageState(), { wrapper: wrapper("/tasks?status=failed&period=today") });
    act(() => result.current.setStatusTab("pending"));
    expect(new URLSearchParams(probe.location!.search).get("status")).toBe("pending,assigned");
    expect(last().status).toEqual(["pending", "assigned"]);
    act(() => result.current.setStatusTab("all"));
    expect(new URLSearchParams(probe.location!.search).has("status")).toBe(false);
    act(() => result.current.setTimeFilter(null));
    expect(new URLSearchParams(probe.location!.search).get("period")).toBe("all");
    expect(last().updatedSince).toBeUndefined();
    // replace, not push: Back leaves the Tasks page (to the dashboard) instead of undoing a filter
    act(() => { void probe.navigate!(-1); });
    expect(probe.location!.pathname).toBe("/");
  });
});

describe("Missions page reads its filters from the URL", () => {
  test("?status=active&period=… pre-selects the status and the window", async () => {
    const { MissionsPage } = await import("../src/pages/missions");
    const { TooltipProvider } = await import("@/components/ui/tooltip");
    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={["/missions?status=active&period=30d"]}>
          <MissionsPage />
        </MemoryRouter>
      </TooltipProvider>,
    );
    expect(screen.getByText("Filtering by:")).toBeTruthy();
    expect(screen.getAllByText("Running").length).toBeGreaterThan(0); // active's label
    expect(screen.getAllByText("Last 30 days").length).toBeGreaterThan(0);
  });
});

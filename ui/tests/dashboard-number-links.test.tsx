/**
 * Dashboard numbers as links: the Tasks / Active Missions cards and every task-status number open
 * the page behind them, filtered to the same statuses and the same window (period on updatedAt), and
 * the Agents Online card scrolls to the Active Agents section. The link helpers (lib/dashboard-links,
 * lib/url-filters) are checked here too.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Mission, Task } from "@polpo-ai/react";

const data = vi.hoisted(() => ({
  tasks: [] as unknown[],
  missions: [] as unknown[],
  processes: [] as unknown[],
  facetQueries: [] as (string | undefined)[],
  facetEnds: [] as (string | undefined)[],
}));

// The dashboard never loads every task: its numbers are the server's aggregates of the window
// (useTaskFacets, mocked here as the server computes them), its rows the window's newest tasks.
vi.mock("@polpo-ai/react", () => {
  type T = { status: string; updatedAt: string; result?: { skipped?: unknown } };
  type W = { updatedSince?: string; updatedBefore?: string };
  const inWindow = (w?: W) => (data.tasks as T[]).filter((t) => (!w?.updatedSince || Date.parse(t.updatedAt) >= Date.parse(w.updatedSince))
    && (!w?.updatedBefore || Date.parse(t.updatedAt) < Date.parse(w.updatedBefore)));
  const facetsOf = (tasks: T[]) => {
    const byStatus: Record<string, number> = {};
    for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
    const notReached = tasks.filter((t) => t.status === "done" && t.result?.skipped).length;
    return { total: tasks.length, byStatus, notReached, byGroup: {}, byAssignTo: {}, buckets: [] };
  };
  return {
    useTasks: (_filter?: unknown, opts?: W) => ({ tasks: inWindow(opts), isLoading: false }),
    useTasksInfinite: (opts?: W) => ({ tasks: inWindow(opts), isLoading: false }),
    useTaskFacets: (opts?: W) => {
      data.facetQueries.push(opts?.updatedSince);
      data.facetEnds.push(opts?.updatedBefore);
      return { counts: facetsOf(inWindow(opts)), isLoading: false };
    },
    useTasksByIds: () => ({ tasks: new Map(), isLoading: false }),
    useMissions: () => ({ missions: data.missions }),
    useProcesses: () => ({ processes: data.processes }),
    useAgents: () => ({ agents: [] }),
  };
});
vi.mock("@/hooks/use-token-usage", () => ({ useTokenUsage: () => ({ usage: null, loading: false }) }));

import { DashboardPage } from "../src/pages/dashboard";
import {
  DASHBOARD_STATUS_GROUPS,
  dashboardAgentsLabel,
  dashboardMissionsHref,
  dashboardMissionsLabel,
  dashboardRangeEnd,
  dashboardRangeStart,
  dashboardStatusCounts,
  dashboardTasksHref,
  dashboardTasksLabel,
  dashboardTimeFilter,
} from "../src/lib/dashboard-links";
import {
  missionStatusesFromParam,
  statusTabParam,
  taskStatusSelectionFromParam,
  timeFilterFromParams,
  writeTimeFilterParams,
} from "../src/lib/url-filters";
import { getTimeRangeAfter, getTimeRangeBefore, inTimeFilter, timeFilterForRange } from "../src/lib/time-filter";

const NOW = new Date("2026-12-01T15:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

function task(id: string, status: Task["status"], updatedAt = hoursAgo(1), over: Partial<Task> = {}): Task {
  return {
    id, title: id, description: "", assignTo: "claudio", status, retries: 0, maxRetries: 2,
    createdAt: updatedAt, updatedAt, ...over,
  } as Task;
}

function mission(id: string, status: Mission["status"], updatedAt = hoursAgo(1)): Mission {
  return { id, name: id, data: "{}", status, createdAt: updatedAt, updatedAt } as Mission;
}

function Where() {
  const loc = useLocation();
  return <p data-testid="where">{loc.pathname + loc.search}</p>;
}

function renderDashboard() {
  return render(
    <TooltipProvider>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );
}

const hrefOf = (testId: string) => new URL(screen.getByTestId(testId).getAttribute("href")!, "http://x");

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  data.tasks = [];
  data.missions = [];
  data.processes = [];
  data.facetQueries = [];
  data.facetEnds = [];
});

describe("dashboard link helpers", () => {
  test("a status link carries the statuses and the dashboard's window", () => {
    const cutoff = NOW.getTime() - 7 * 86_400_000;
    const url = new URL(dashboardTasksHref(DASHBOARD_STATUS_GROUPS.failed, "7d", cutoff, NOW), "http://x");
    expect(url.pathname).toBe("/tasks");
    expect(url.searchParams.get("status")).toBe("failed");
    expect(url.searchParams.get("period")).toBe("7d");
    // the dashboard's 7 days are 7×24h back, not the Tasks page's preset (midnight 6 days ago)
    expect(url.searchParams.get("from")).toBe(new Date(cutoff).toISOString());
    expect(url.searchParams.get("field")).toBeNull();
  });

  test("today needs no instant (same start as the Tasks page), all time is period=all", () => {
    const today = new URL(dashboardTasksHref(["done"], "today", getTimeRangeAfter("today", NOW), NOW), "http://x");
    expect(today.searchParams.get("status")).toBe("done");
    expect(today.searchParams.get("period")).toBe("today");
    expect(today.searchParams.has("from")).toBe(false);
    // open statuses are counted as they are now: their link has no window
    const running = new URL(dashboardTasksHref(["in_progress", "review"], "today", getTimeRangeAfter("today", NOW), NOW), "http://x");
    expect(running.searchParams.get("status")).toBe("in_progress,review");
    expect(running.searchParams.get("period")).toBe("all");
    const all = new URL(dashboardTasksHref("all", "all", 0, NOW), "http://x");
    expect(all.searchParams.get("status")).toBe("all");
    expect(all.searchParams.get("period")).toBe("all");
  });

  test("the missions link filters to the active missions as they are now (open, no window)", () => {
    const url = new URL(dashboardMissionsHref("30d", NOW.getTime() - 30 * 86_400_000, NOW), "http://x");
    expect(url.pathname).toBe("/missions");
    expect(url.searchParams.get("status")).toBe("active");
    expect(url.searchParams.get("period")).toBe("all");
    expect(url.searchParams.get("from")).toBeNull();
  });

  test("open tasks count as they are now in the periods that run to now; yesterday counts only closed ones", () => {
    const windowed = { done: 2, failed: 1, pending: 1, paused: 1 };
    const openNow = { done: 50, failed: 9, pending: 7, paused: 3, in_progress: 2 };
    expect(dashboardStatusCounts(windowed, openNow, "today")).toEqual({ done: 2, failed: 1, pending: 7, paused: 3, in_progress: 2 });
    expect(dashboardStatusCounts(windowed, null, "today")).toEqual(windowed);
    expect(dashboardStatusCounts(windowed, openNow, "yesterday")).toEqual({ done: 2, failed: 1 });
  });

  test("yesterday: the previous local day, a closed window; its links open the same window", () => {
    const today = new Date(NOW); today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
    const start = dashboardRangeStart("yesterday", NOW);
    expect(start).toBe(yesterday.getTime());
    expect(dashboardRangeEnd("yesterday", start)).toBe(today.getTime());
    // the other periods run to now
    expect(dashboardRangeEnd("today", dashboardRangeStart("today", NOW))).toBeUndefined();
    expect(dashboardRangeEnd("7d", dashboardRangeStart("7d", NOW))).toBeUndefined();
    expect(dashboardTimeFilter("yesterday", start)).toEqual({ field: "updatedAt", range: "yesterday", after: yesterday.getTime(), before: today.getTime() });
    // the window is the Tasks page's Yesterday preset: no instants in the URL
    const url = new URL(dashboardTasksHref(DASHBOARD_STATUS_GROUPS.done, "yesterday", start, NOW), "http://x");
    expect(url.searchParams.get("period")).toBe("yesterday");
    expect(url.searchParams.has("from")).toBe(false);
    expect(url.searchParams.has("to")).toBe(false);
    expect(timeFilterFromParams(url.searchParams, NOW)).toEqual({ field: "updatedAt", range: "yesterday", after: yesterday.getTime(), before: today.getTime() });
    const missions = new URL(dashboardMissionsHref("yesterday", start, NOW), "http://x");
    expect(missions.searchParams.get("period")).toBe("yesterday");
    expect(dashboardTasksLabel(2, "failed", "yesterday")).toBe("Vedi i 2 task falliti nel periodo: ieri");
    expect(dashboardMissionsLabel(1, "yesterday")).toBe("Vedi 1 missione attiva nel periodo: ieri");
  });

  test("accessible names say the count, the statuses and the period", () => {
    expect(dashboardTasksLabel(12, "failed", "7d")).toBe("Vedi i 12 task falliti nel periodo: ultimi 7 giorni");
    expect(dashboardTasksLabel(1, "done", "today")).toBe("Vedi 1 task completato nel periodo: oggi");
    expect(dashboardTasksLabel(0, "running", "all")).toBe("Nessun task in esecuzione nel periodo: da sempre");
    expect(dashboardTasksLabel(5, "all", "30d")).toBe("Vedi i 5 task nel periodo: ultimi 30 giorni");
    expect(dashboardMissionsLabel(3, "today")).toBe("Vedi le 3 missioni attive nel periodo: oggi");
    expect(dashboardAgentsLabel(2)).toBe("Vai ai 2 agenti online, più in basso");
    expect(dashboardTasksLabel(8, "failed", "today")).toBe("Vedi gli 8 task falliti nel periodo: oggi");
    expect(dashboardAgentsLabel(11)).toBe("Vai agli 11 agenti online, più in basso");
  });
});

describe("URL filters", () => {
  test("a status value is a tab when it is exactly a tab's statuses, else a custom set", () => {
    expect(taskStatusSelectionFromParam(null)).toEqual({ tab: "all", custom: null });
    expect(taskStatusSelectionFromParam("all")).toEqual({ tab: "all", custom: null });
    expect(taskStatusSelectionFromParam("failed")).toEqual({ tab: "failed", custom: null });
    expect(taskStatusSelectionFromParam("assigned,pending")).toEqual({ tab: "pending", custom: null });
    expect(taskStatusSelectionFromParam("not_reached")).toEqual({ tab: "not_reached", custom: null });
    expect(taskStatusSelectionFromParam("review,in_progress")).toEqual({ tab: "all", custom: ["in_progress", "review"] });
    expect(taskStatusSelectionFromParam("bogus,failed")).toEqual({ tab: "failed", custom: null });
    expect(taskStatusSelectionFromParam("bogus")).toEqual({ tab: "all", custom: null });
    expect(statusTabParam("pending")).toBe("pending,assigned");
    expect(statusTabParam("all")).toBeNull();
  });

  test("the time window round-trips through the URL", () => {
    const params = new URLSearchParams();
    const after = NOW.getTime() - 7 * 86_400_000;
    writeTimeFilterParams(params, { field: "createdAt", range: "7d", after }, NOW);
    expect(timeFilterFromParams(params, NOW)).toEqual({ field: "createdAt", range: "7d", after });
    writeTimeFilterParams(params, null, NOW);
    expect(params.toString()).toBe("period=all");
    expect(timeFilterFromParams(params, NOW)).toBeNull();
    expect(timeFilterFromParams(new URLSearchParams(), NOW)).toBeUndefined();
    // a preset without an instant starts where the page's preset starts
    expect(timeFilterFromParams(new URLSearchParams("period=30d"), NOW)).toEqual({
      field: "updatedAt", range: "30d", after: getTimeRangeAfter("30d", NOW),
    });
  });

  test("a closed window's end round-trips: the preset's own end needs no `to`, another one does", () => {
    const today = new Date(NOW); today.setHours(0, 0, 0, 0);
    expect(getTimeRangeBefore("yesterday", NOW)).toBe(today.getTime());
    expect(getTimeRangeBefore("today", NOW)).toBeUndefined();
    expect(timeFilterForRange("yesterday", "createdAt", NOW)).toEqual({
      field: "createdAt", range: "yesterday", after: getTimeRangeAfter("yesterday", NOW), before: today.getTime(),
    });
    const params = new URLSearchParams();
    const before = today.getTime() - 3_600_000;
    writeTimeFilterParams(params, { field: "updatedAt", range: "yesterday", after: getTimeRangeAfter("yesterday", NOW), before }, NOW);
    expect(params.get("to")).toBe(new Date(before).toISOString());
    expect(timeFilterFromParams(params, NOW)?.before).toBe(before);
    // switching to an open preset drops the end
    writeTimeFilterParams(params, timeFilterForRange("7d", "updatedAt", NOW), NOW);
    expect(params.has("to")).toBe(false);
    expect(timeFilterFromParams(params, NOW)?.before).toBeUndefined();
    expect(inTimeFilter(before - 1, { field: "updatedAt", range: "yesterday", after: 0, before })).toBe(true);
    expect(inTimeFilter(before, { field: "updatedAt", range: "yesterday", after: 0, before })).toBe(false);
  });

  test("the token usage query carries the viewer's bounds when given", async () => {
    const { tokenUsageQuery } = await vi.importActual<typeof import("../src/hooks/use-token-usage")>("../src/hooks/use-token-usage");
    expect(tokenUsageQuery("today")).toBe("range=today");
    const since = new Date("2026-11-30T23:00:00.000Z").getTime();
    const until = new Date("2026-12-01T23:00:00.000Z").getTime();
    const q = new URLSearchParams(tokenUsageQuery("yesterday", { since, until }));
    expect(q.get("range")).toBe("yesterday");
    expect(q.get("since")).toBe("2026-11-30T23:00:00.000Z");
    expect(q.get("until")).toBe("2026-12-01T23:00:00.000Z");
  });

  test("mission statuses drop unknown values", () => {
    expect([...missionStatusesFromParam("active,nope,paused")]).toEqual(["active", "paused"]);
  });
});

describe("DashboardPage numbers", () => {
  beforeEach(() => {
    data.tasks = [
      task("f1", "failed"), task("f2", "failed"),
      task("d1", "done"),
      task("skipped", "done", hoursAgo(1), { result: { skipped: { reason: "decision", node: "route", branch: "billing" } } } as Partial<Task>),
      task("r1", "in_progress"), task("r2", "review"),
      task("q1", "assigned"), task("q2", "awaiting_approval"),
      task("p1", "pending"), task("p2", "paused"), task("p3", "draft"),
      task("old", "failed", hoursAgo(24 * 40)),
    ];
    data.missions = [mission("m1", "active"), mission("m2", "completed"), mission("m3", "active", hoursAgo(24 * 40))];
    data.processes = [];
  });

  test("the stat cards link to the Tasks and Missions pages with the dashboard's window", () => {
    renderDashboard();
    const tasksCard = screen.getByTestId("stat-tasks");
    expect(tasksCard.tagName).toBe("A");
    const tasksUrl = hrefOf("stat-tasks");
    expect(tasksUrl.pathname).toBe("/tasks");
    expect(tasksUrl.searchParams.get("status")).toBe("all");
    expect(tasksUrl.searchParams.get("period")).toBe("today");
    // 11 tasks updated today (the not-reached one included, as the Tasks page's All tab counts it)
    expect(tasksCard.getAttribute("aria-label")).toBe("Vedi gli 11 task nel periodo: oggi");

    const missionsUrl = hrefOf("stat-missions");
    expect(missionsUrl.pathname).toBe("/missions");
    expect(missionsUrl.searchParams.get("status")).toBe("active");
    // active missions are open: the one last updated 40 days ago counts too
    expect(screen.getByTestId("stat-missions").getAttribute("aria-label")).toBe("Vedi le 2 missioni attive nel periodo: oggi");
  });

  test("Today: an open task last changed days ago counts now; a closed one only on its day", () => {
    data.tasks = [
      task("p-old", "paused", hoursAgo(48)), task("q-old", "pending", hoursAgo(30)),
      task("d-old", "done", hoursAgo(48)), task("d-today", "done"),
    ];
    renderDashboard();
    expect(screen.getByTestId("progress-legend-paused").textContent).toContain("1");
    expect(screen.getByTestId("ticker-pending").textContent).toContain("2");
    expect(screen.getByTestId("ticker-done").textContent).toContain("1");
    expect(hrefOf("ticker-pending").searchParams.get("period")).toBe("all");
    expect(hrefOf("ticker-done").searchParams.get("period")).toBe("today");
    fireEvent.click(screen.getByRole("radio", { name: /yesterday/i }));
    expect(screen.getByTestId("ticker-pending").textContent).toContain("0");
  });

  test("every ticker number links to its statuses; the count matches its label", () => {
    renderDashboard();
    const expected: Record<string, [string, number]> = {
      pending: ["pending,draft,paused", 3],
      queued: ["awaiting_approval,assigned", 2],
      running: ["in_progress,review", 2],
      done: ["done", 1],
      failed: ["failed", 2],
    };
    for (const [key, [status, count]] of Object.entries(expected)) {
      const link = screen.getByTestId(`ticker-${key}`);
      expect(link.tagName).toBe("A");
      const url = hrefOf(`ticker-${key}`);
      expect(url.searchParams.get("status")?.split(",").sort()).toEqual(status.split(",").sort());
      // open statuses are counted as they are now (no window), closed ones on the day they closed
      expect(url.searchParams.get("period")).toBe(["done", "failed"].includes(key) ? "today" : "all");
      expect(link.textContent).toContain(String(count));
      expect(link.getAttribute("aria-label")).toContain(`${count} task`);
    }
  });

  test("the Task Progress legend and throughput link to their statuses", () => {
    renderDashboard();
    expect(hrefOf("progress-legend-done").searchParams.get("status")).toBe("done");
    expect(hrefOf("progress-legend-failed").searchParams.get("status")).toBe("failed");
    expect(hrefOf("progress-legend-running").searchParams.get("status")).toBe("in_progress,review");
    // the legend's Queued is the Tasks page's Queued tab: pending + assigned
    expect(hrefOf("progress-legend-queued").searchParams.get("status")).toBe("pending,assigned");
    expect(screen.getByTestId("progress-legend-queued").textContent).toContain("2");
    // paused tasks have their own legend entry, linking to the paused ones
    expect(hrefOf("progress-legend-paused").searchParams.get("status")).toBe("paused");
    expect(screen.getByTestId("progress-legend-paused").getAttribute("aria-label")).toContain("in pausa");
    expect(hrefOf("throughput-link").searchParams.get("status")).toBe("done");
  });

  test("the numbers are the server's aggregates of the window (no full task list)", () => {
    renderDashboard();
    const midnight = new Date(NOW);
    midnight.setHours(0, 0, 0, 0);
    expect(data.facetQueries.at(-1)).toBe(midnight.toISOString());
    fireEvent.click(screen.getByRole("radio", { name: /7d/i }));
    expect(data.facetQueries.at(-1)).toBe(new Date(NOW.getTime() - 7 * 86_400_000).toISOString());
  });

  test("a different period moves every link's window", () => {
    renderDashboard();
    fireEvent.click(screen.getByRole("radio", { name: /7d/i }));
    const url = hrefOf("ticker-failed");
    expect(url.searchParams.get("period")).toBe("7d");
    expect(url.searchParams.get("from")).toBe(new Date(NOW.getTime() - 7 * 86_400_000).toISOString());
    expect(screen.getByTestId("ticker-failed").getAttribute("aria-label")).toBe("Vedi i 2 task falliti nel periodo: ultimi 7 giorni");
  });

  test("Yesterday: right after Today; every number counts only yesterday, 00:00 to 24:00", () => {
    const today = new Date(NOW); today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
    const at = (base: Date, ms: number) => new Date(base.getTime() + ms).toISOString();
    data.tasks = [
      task("y-first", "failed", at(yesterday, 0)),
      task("y-last", "done", at(today, -1)),
      task("today", "failed", at(today, 0)),
      task("before", "failed", at(yesterday, -1)),
    ];
    data.missions = [mission("m-y", "active", at(yesterday, 3_600_000)), mission("m-today", "active", at(today, 60_000))];
    renderDashboard();
    const radios = screen.getAllByRole("radio").map((r) => r.textContent);
    expect(radios.slice(0, 2)).toEqual(["Today", "Yesterday"]);
    fireEvent.click(screen.getByRole("radio", { name: /yesterday/i }));
    expect(data.facetQueries.at(-1)).toBe(yesterday.toISOString());
    expect(data.facetEnds.at(-1)).toBe(today.toISOString());
    expect(screen.getByTestId("ticker-failed").textContent).toContain("1");
    expect(screen.getByTestId("ticker-done").textContent).toContain("1");
    expect(screen.getByTestId("stat-tasks").getAttribute("aria-label")).toBe("Vedi i 2 task nel periodo: ieri");
    expect(screen.getByTestId("stat-missions").getAttribute("aria-label")).toBe("Vedi 1 missione attiva nel periodo: ieri");
    expect(hrefOf("ticker-failed").searchParams.get("period")).toBe("yesterday");
    expect(hrefOf("throughput-link").searchParams.get("period")).toBe("yesterday");
    // the open periods ask for no end
    fireEvent.click(screen.getByRole("radio", { name: /7d/i }));
    expect(data.facetEnds.at(-1)).toBeUndefined();
  });

  test("no cancelled tasks: no Cancelled number (the ticker and legend stay as they were)", () => {
    renderDashboard();
    expect(screen.queryByTestId("ticker-cancelled")).toBeNull();
    expect(screen.queryByTestId("progress-legend-cancelled")).toBeNull();
  });

  test("cancelled tasks are counted apart from failed: own ticker and legend number, out of the success rate", () => {
    data.tasks = [
      task("f1", "failed"),
      task("d1", "done"), task("d2", "done"), task("d3", "done"),
      task("c1", "cancelled"), task("c2", "cancelled"), task("c3", "cancelled"),
    ];
    renderDashboard();
    // failed counts only the real failure
    expect(screen.getByTestId("ticker-failed").textContent).toContain("1");
    const cancelled = screen.getByTestId("ticker-cancelled");
    expect(cancelled.textContent).toContain("Cancelled");
    expect(cancelled.textContent).toContain("3");
    expect(hrefOf("ticker-cancelled").searchParams.get("status")).toBe("cancelled");
    expect(cancelled.getAttribute("aria-label")).toBe("Vedi i 3 task annullati nel periodo: oggi");
    expect(hrefOf("progress-legend-cancelled").searchParams.get("status")).toBe("cancelled");
    expect(screen.getByTestId("progress-legend-cancelled").textContent).toContain("3");
    expect(screen.getByTestId("progress-legend-failed").textContent).toContain("1");
    // success rate: 3 done of 4 finished (done + failed), the cancelled ones left out
    expect(screen.getAllByText("75%").length).toBeGreaterThan(0);
    expect(screen.getByText("75% success rate")).toBeTruthy();
    // 3 of 4 to complete (cancelled ones are not work left to do)
    expect(screen.getByText(/3 of 4 completed · 3 cancelled/)).toBeTruthy();
    expect(screen.getByText(/3 completed, 1 failed, 3 cancelled/)).toBeTruthy();
  });

  test("clicking a number opens the filtered Tasks page", () => {
    renderDashboard();
    fireEvent.click(screen.getByTestId("ticker-failed"));
    expect(screen.getByTestId("where").textContent).toBe("/tasks?status=failed&period=today");
  });

  test("Agents Online scrolls to the Active Agents section and focuses it, without a route change", () => {
    renderDashboard();
    const section = document.getElementById("active-agents")!;
    expect(section).toBeTruthy();
    expect(section.getAttribute("tabindex")).toBe("-1");
    const scroll = vi.fn();
    section.scrollIntoView = scroll;
    const card = screen.getByTestId("stat-agents");
    expect(card.getAttribute("href")).toBe("#active-agents");
    expect(card.getAttribute("aria-label")).toBe("Vai alla sezione agenti online, più in basso");
    fireEvent.click(card);
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
    expect(document.activeElement).toBe(section);
    expect(screen.queryByTestId("where")).toBeNull();
  });
});

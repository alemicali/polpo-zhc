import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useTasksInfinite, countsMayMove } from "../hooks/use-tasks-infinite.js";
import { createMockClient, createMockStore, createWrapper, fakeTask } from "./helpers.js";
import type { PolpoClient, PolpoStore, Task } from "@polpo-ai/sdk";

const facets = { total: 2, byStatus: { pending: 2 }, byGroup: {}, byAgent: {}, notReached: 0 };

describe("countsMayMove", () => {
  const a = fakeTask({ id: "a", status: "in_progress", updatedAt: "2026-11-29T08:00:00.000Z" });
  const map = (...ts: Task[]) => new Map(ts.map((t) => [t.id, t]));

  it("ignores progress on a task (same status, group, agent)", () => {
    expect(countsMayMove(map(a), map({ ...a, updatedAt: "2026-11-29T09:00:00.000Z", sessionId: "s" }), {})).toBe(false);
  });
  it("sees new and removed tasks and status / group / agent moves", () => {
    expect(countsMayMove(map(a), map(a, fakeTask({ id: "b" })), {})).toBe(true);
    expect(countsMayMove(map(a, fakeTask({ id: "b" })), map(a), {})).toBe(true);
    expect(countsMayMove(map(a), map({ ...a, status: "done" }), {})).toBe(true);
    expect(countsMayMove(map(a), map({ ...a, group: "m" }), {})).toBe(true);
    expect(countsMayMove(map(a), map({ ...a, assignTo: "other" }), {})).toBe(true);
  });
  it("sees a task entering the updatedSince window, and text changes under a search", () => {
    const later = { ...a, updatedAt: "2026-11-29T10:00:00.000Z" };
    expect(countsMayMove(map(a), map(later), { updatedSince: "2026-11-29T09:00:00.000Z" })).toBe(true);
    expect(countsMayMove(map(a), map(later), { updatedSince: "2026-11-29T07:00:00.000Z" })).toBe(false);
    expect(countsMayMove(map(a), map(later), { updatedSince: "24h" })).toBe(true);
    expect(countsMayMove(map(a), map({ ...a, title: "new" }), { q: "x" })).toBe(true);
    expect(countsMayMove(map(a), map({ ...a, title: "new" }), {})).toBe(false);
  });
});

describe("useTasksInfinite: counts re-reads on live task changes", () => {
  let client: PolpoClient;
  let store: PolpoStore;
  let getTasksPage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    getTasksPage = vi.fn().mockResolvedValue({ tasks: [fakeTask({ id: "a" })], nextCursor: null, hasMore: false, total: 2, counts: facets });
    client = createMockClient({ getTasksPage });
    store = createMockStore();
  });
  afterEach(() => vi.useRealTimers());

  const countsCalls = () => getTasksPage.mock.calls.filter(([req]) => req.limit === 1 && req.counts).length;

  it("does not re-read for progress events, coalesces a burst of moves into one request", async () => {
    renderHook(() => useTasksInfinite({ limit: 50 }), { wrapper: createWrapper(client, store) });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(getTasksPage).toHaveBeenCalledTimes(1); // the first page, with the counts

    const running = fakeTask({ id: "a", status: "in_progress" });
    act(() => store.setTasks([running]));
    await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
    const afterFirst = countsCalls(); // a task appeared in the store: one re-read
    expect(afterFirst).toBe(1);

    // 20 progress events: no re-read
    for (let i = 0; i < 20; i++) act(() => store.setTasks([{ ...running, updatedAt: `2026-11-29T09:00:${String(i).padStart(2, "0")}.000Z` }]));
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(countsCalls()).toBe(afterFirst);

    // 10 status moves within half a second: one re-read
    for (let i = 0; i < 10; i++) {
      act(() => store.setTasks([{ ...running, status: i % 2 ? "in_progress" : "review", updatedAt: `2026-11-29T09:01:0${i}.000Z` }]));
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(countsCalls()).toBe(afterFirst + 1);
  });

  it("never starves under a steady stream of moves (at most one re-read every 3 s)", async () => {
    renderHook(() => useTasksInfinite({ limit: 50 }), { wrapper: createWrapper(client, store) });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    for (let i = 0; i < 30; i++) {
      act(() => store.setTasks([fakeTask({ id: "a", status: i % 2 ? "in_progress" : "review" })]));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    // 15 s of changes every 0.5 s (+4 s): between 4 and 7 re-reads, not 30 and not 0
    expect(countsCalls()).toBeGreaterThanOrEqual(4);
    expect(countsCalls()).toBeLessThanOrEqual(7);
  });
});

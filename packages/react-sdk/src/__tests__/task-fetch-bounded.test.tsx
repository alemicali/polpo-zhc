import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { useTaskFacets } from "../hooks/use-task-facets.js";
import { useTasksByIds } from "../hooks/use-tasks-by-ids.js";
import { catchUpTasks, catchUpSince, CATCH_UP_MARGIN_MS } from "../provider/task-catch-up.js";
import { createMockClient, createMockStore, createWrapper, fakeTask } from "./helpers.js";
import type { PolpoClient } from "@polpo-ai/sdk";

const facets = { total: 3, byStatus: { done: 2, failed: 1 }, notReached: 0, byGroup: { m1: 3 }, byAssignTo: { nina: 3 }, buckets: [] };

describe("useTaskFacets", () => {
  it("reads the aggregates with a one-row slim page, filters passed through", async () => {
    const getTasksPage = vi.fn().mockResolvedValue({ tasks: [], nextCursor: null, hasMore: false, total: 3, counts: facets });
    const client = createMockClient({ getTasksPage });
    const { result } = renderHook(() => useTaskFacets({ updatedSince: "2026-12-01T00:00:00.000Z", assignTo: ["nina", "kimi"] }), {
      wrapper: createWrapper(client, createMockStore()),
    });
    await waitFor(() => expect(result.current.total).toBe(3));
    expect(result.current.counts?.byStatus.done).toBe(2);
    expect(getTasksPage).toHaveBeenCalledWith({ limit: 1, slim: true, counts: true, assignTo: "nina,kimi", updatedSince: "2026-12-01T00:00:00.000Z" });
  });

  it("enabled: false asks nothing", () => {
    const client = createMockClient();
    const { result } = renderHook(() => useTaskFacets({ enabled: false }), { wrapper: createWrapper(client, createMockStore()) });
    expect(result.current.isLoading).toBe(false);
    expect(client.getTasksPage).not.toHaveBeenCalled();
  });
});

describe("useTasksByIds", () => {
  it("uses the store's copies and fetches only the missing ids, once each", async () => {
    const store = createMockStore();
    store.setTasks([fakeTask({ id: "a", title: "A" })]);
    const getTask = vi.fn(async (id: string) => fakeTask({ id, title: id.toUpperCase() }));
    const client = createMockClient({ getTask });
    const { result, rerender } = renderHook(({ ids }) => useTasksByIds(ids), {
      wrapper: createWrapper(client, store),
      initialProps: { ids: ["a", "b", "b", undefined] as (string | undefined)[] },
    });
    await waitFor(() => expect(result.current.tasks.get("b")?.title).toBe("B"));
    expect(result.current.tasks.get("a")?.title).toBe("A");
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(getTask).toHaveBeenCalledWith("b");
    rerender({ ids: ["b", "a"] });
    expect(getTask).toHaveBeenCalledTimes(1);
  });

  it("does not ask again for an id that failed", async () => {
    const getTask = vi.fn().mockRejectedValue(new Error("not found"));
    const client = createMockClient({ getTask });
    const { result, rerender } = renderHook(({ ids }) => useTasksByIds(ids), {
      wrapper: createWrapper(client, createMockStore()),
      initialProps: { ids: ["x"] },
    });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    rerender({ ids: ["x", "x"] });
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(result.current.tasks.size).toBe(0);
  });
});

describe("catchUpTasks (SSE reconnect)", () => {
  it("fetches only tasks updated since, page by page, and merges them", async () => {
    const store = createMockStore();
    store.setTasks([fakeTask({ id: "held" })]);
    const getTasksPage = vi.fn()
      .mockResolvedValueOnce({ tasks: [fakeTask({ id: "u1" })], nextCursor: "c1", hasMore: true })
      .mockResolvedValueOnce({ tasks: [fakeTask({ id: "u2" })], nextCursor: null, hasMore: false });
    const client = createMockClient({ getTasksPage }) as PolpoClient;
    const n = await catchUpTasks(client, store, "2026-12-05T10:00:00.000Z", { pageSize: 1 });
    expect(n).toBe(2);
    expect(client.getTasks).not.toHaveBeenCalled();
    expect(getTasksPage).toHaveBeenNthCalledWith(1, { updatedSince: "2026-12-05T10:00:00.000Z", limit: 1 });
    expect(getTasksPage).toHaveBeenNthCalledWith(2, { updatedSince: "2026-12-05T10:00:00.000Z", limit: 1, cursor: "c1" });
    expect([...store.getSnapshot().tasks.keys()].sort()).toEqual(["held", "u1", "u2"]);
  });

  it("stops at the page cap", async () => {
    const store = createMockStore();
    store.setTasks([fakeTask({ id: "held" })]);
    const getTasksPage = vi.fn(async () => ({ tasks: [fakeTask({ id: `t${Math.random()}` })], nextCursor: "more", hasMore: true }));
    const client = createMockClient({ getTasksPage }) as PolpoClient;
    await catchUpTasks(client, store, "2026-12-05T10:00:00.000Z", { pageSize: 1, maxPages: 3 });
    expect(getTasksPage).toHaveBeenCalledTimes(3);
  });

  it("does nothing when the store holds no task", async () => {
    const client = createMockClient();
    expect(await catchUpTasks(client, createMockStore(), "2026-12-05T10:00:00.000Z")).toBe(0);
    expect(client.getTasksPage).not.toHaveBeenCalled();
  });

  it("starts from the earlier of the last event and the drop, minus the margin", () => {
    const drop = Date.parse("2026-12-05T10:00:00.000Z");
    expect(catchUpSince(undefined, drop)).toBe(new Date(drop - CATCH_UP_MARGIN_MS).toISOString());
    expect(catchUpSince("2026-12-05T09:00:00.000Z", drop)).toBe(new Date(Date.parse("2026-12-05T09:00:00.000Z") - CATCH_UP_MARGIN_MS).toISOString());
    expect(catchUpSince("2026-12-05T11:00:00.000Z", drop)).toBe(new Date(drop - CATCH_UP_MARGIN_MS).toISOString());
  });
});

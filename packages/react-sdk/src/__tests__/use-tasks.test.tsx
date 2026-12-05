import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useTasks } from "../hooks/use-tasks.js";
import {
  createMockClient,
  createMockStore,
  createWrapper,
  fakeTask,
} from "./helpers.js";
import type { PolpoClient } from "@polpo-ai/sdk";
import type { PolpoStore, Task } from "@polpo-ai/sdk";

const page = (tasks: Task[], more: { hasMore?: boolean; nextCursor?: string | null } = {}) =>
  ({ tasks, nextCursor: more.nextCursor ?? null, hasMore: more.hasMore ?? false });

describe("useTasks", () => {
  let client: PolpoClient;
  let store: PolpoStore;
  let wrapper: React.ComponentType<{ children: React.ReactNode }>;

  beforeEach(() => {
    localStorage.clear();
    const tasks = [
      fakeTask({ id: "t1", title: "Task 1" }),
      fakeTask({ id: "t2", title: "Task 2" }),
    ];
    client = createMockClient({
      getTasksPage: vi.fn().mockResolvedValue(page(tasks)),
    });
    store = createMockStore();
    wrapper = createWrapper(client, store);
  });

  it("returns tasks from the store after fetch", async () => {
    const { result } = renderHook(() => useTasks(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.tasks).toHaveLength(2);
    expect(result.current.tasks[0].id).toBe("t1");
    expect(result.current.error).toBe(null);
  });

  it("isLoading starts true, becomes false after fetch", async () => {
    const { result } = renderHook(() => useTasks(), { wrapper });

    // Initially loading
    expect(result.current.isLoading).toBe(true);

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
  });

  it("createTask sets isCreating to true while pending", async () => {
    let resolveCreate!: (task: ReturnType<typeof fakeTask>) => void;
    (client.createTask as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((r) => { resolveCreate = r; }),
    );

    const { result } = renderHook(() => useTasks(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let createPromise: Promise<unknown>;
    act(() => {
      createPromise = result.current.createTask({ title: "New", description: "desc" });
    });

    expect(result.current.isCreating).toBe(true);

    const newTask = fakeTask({ id: "t3", title: "New" });
    await act(async () => {
      resolveCreate(newTask);
      await createPromise;
    });

    expect(result.current.isCreating).toBe(false);
  });

  it("deleteTask sets isDeleting to true while pending", async () => {
    let resolveDelete!: (v: unknown) => void;
    (client.deleteTask as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((r) => { resolveDelete = r; }),
    );

    const { result } = renderHook(() => useTasks(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let deletePromise: Promise<unknown>;
    act(() => {
      deletePromise = result.current.deleteTask("t1");
    });

    expect(result.current.isDeleting).toBe(true);

    await act(async () => {
      resolveDelete({ removed: true });
      await deletePromise;
    });

    expect(result.current.isDeleting).toBe(false);
  });

  it("retryTask sets isRetrying to true while pending", async () => {
    let resolveRetry!: (v: unknown) => void;
    (client.retryTask as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((r) => { resolveRetry = r; }),
    );

    const { result } = renderHook(() => useTasks(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let retryPromise: Promise<unknown>;
    act(() => {
      retryPromise = result.current.retryTask("t1");
    });

    expect(result.current.isRetrying).toBe(true);

    await act(async () => {
      resolveRetry({ retried: true });
      await retryPromise;
    });

    expect(result.current.isRetrying).toBe(false);
  });

  it("refetch re-fetches data", async () => {
    const { result } = renderHook(() => useTasks(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    // Update mock to return new data
    const newTasks = [fakeTask({ id: "t3", title: "Task 3" })];
    (client.getTasksPage as ReturnType<typeof vi.fn>).mockResolvedValue(page(newTasks));

    await act(async () => {
      await result.current.refetch();
    });

    expect(result.current.tasks).toHaveLength(1);
    expect(result.current.tasks[0].id).toBe("t3");
  });

  it("invalidate is an alias for refetch", async () => {
    const { result } = renderHook(() => useTasks(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    const newTasks = [fakeTask({ id: "t4", title: "Task 4" })];
    (client.getTasksPage as ReturnType<typeof vi.fn>).mockResolvedValue(page(newTasks));

    await act(async () => {
      await result.current.invalidate();
    });

    expect(result.current.tasks).toHaveLength(1);
    expect(result.current.tasks[0].id).toBe("t4");
  });

  it("error is set when fetch fails", async () => {
    const fetchError = new Error("network error");
    client = createMockClient({
      getTasksPage: vi.fn().mockRejectedValue(fetchError),
    });
    wrapper = createWrapper(client, store);

    const { result } = renderHook(() => useTasks(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.error).toBe(fetchError);
  });
  it("never asks for the whole list: a bounded page, the filter applied server side", async () => {
    const { result } = renderHook(() => useTasks({ group: "m1", status: ["in_progress", "review"] }, { limit: 500 }), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(client.getTasks).not.toHaveBeenCalled();
    expect(client.getTasksPage).toHaveBeenCalledWith({ limit: 500, group: "m1", status: ["in_progress", "review"] });
    // the unfiltered default is a page too
    renderHook(() => useTasks(), { wrapper });
    await waitFor(() => expect(client.getTasksPage).toHaveBeenCalledWith({ limit: 100 }));
  });

  it("refetch keeps the filter", async () => {
    const { result } = renderHook(() => useTasks({ assignTo: "nina" }), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    (client.getTasksPage as ReturnType<typeof vi.fn>).mockClear();
    await act(async () => { await result.current.refetch(); });
    expect(client.getTasksPage).toHaveBeenCalledTimes(1);
    expect(client.getTasksPage).toHaveBeenCalledWith({ limit: 100, assignTo: "nina" });
  });

  it("a filtered page merges into the store: other views keep their tasks", async () => {
    store.setTasks([fakeTask({ id: "other", group: "m2" })]);
    (client.getTasksPage as ReturnType<typeof vi.fn>).mockResolvedValue(page([fakeTask({ id: "a", group: "m1" })]));
    const { result } = renderHook(() => useTasks({ group: "m1" }), { wrapper });
    await waitFor(() => expect(result.current.tasks.map((t) => t.id)).toEqual(["a"]));
    expect([...store.getSnapshot().tasks.keys()].sort()).toEqual(["a", "other"]);
  });

  it("a complete page prunes the filter's tasks no longer there; a partial one does not", async () => {
    store.setTasks([fakeTask({ id: "gone", group: "m1" }), fakeTask({ id: "other", group: "m2" })]);
    (client.getTasksPage as ReturnType<typeof vi.fn>).mockResolvedValue(page([fakeTask({ id: "a", group: "m1" })], { hasMore: true, nextCursor: "c1" }));
    const { result, unmount } = renderHook(() => useTasks({ group: "m1" }), { wrapper });
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    expect(store.getSnapshot().tasks.has("gone")).toBe(true);
    unmount();

    (client.getTasksPage as ReturnType<typeof vi.fn>).mockResolvedValue(page([fakeTask({ id: "a", group: "m1" })]));
    const second = renderHook(() => useTasks({ group: "m1" }), { wrapper });
    await waitFor(() => expect(second.result.current.isRefreshing).toBe(false));
    expect([...store.getSnapshot().tasks.keys()].sort()).toEqual(["a", "other"]);
  });

  it("fetchMore pages with the cursor", async () => {
    (client.getTasksPage as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(page([fakeTask({ id: "a", updatedAt: "2026-01-02T00:00:00Z" })], { hasMore: true, nextCursor: "c1" }))
      .mockResolvedValueOnce(page([fakeTask({ id: "b", updatedAt: "2026-01-01T00:00:00Z" })]));
    const { result } = renderHook(() => useTasks(undefined, { limit: 1 }), { wrapper });
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    await act(async () => { await result.current.fetchMore(); });
    expect(client.getTasksPage).toHaveBeenLastCalledWith({ limit: 1, cursor: "c1" });
    expect(result.current.tasks.map((t) => t.id)).toEqual(["a", "b"]);
    expect(result.current.hasMore).toBe(false);
  });

  it("enabled: false makes no request and shows the store's tasks", async () => {
    store.setTasks([fakeTask({ id: "x", status: "in_progress" }), fakeTask({ id: "y", status: "done" })]);
    const { result } = renderHook(() => useTasks({ status: "in_progress" }, { enabled: false }), { wrapper });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.tasks.map((t) => t.id)).toEqual(["x"]);
    expect(client.getTasksPage).not.toHaveBeenCalled();
  });

  it("updatedSince goes to the server and narrows the tasks", async () => {
    store.setTasks([fakeTask({ id: "old", updatedAt: "2026-01-01T00:00:00Z" })]);
    (client.getTasksPage as ReturnType<typeof vi.fn>).mockResolvedValue(page([fakeTask({ id: "new", updatedAt: "2026-03-01T00:00:00Z" })]));
    const { result } = renderHook(() => useTasks(undefined, { updatedSince: "2026-02-01T00:00:00.000Z" }), { wrapper });
    await waitFor(() => expect(result.current.tasks.map((t) => t.id)).toEqual(["new"]));
    expect(client.getTasksPage).toHaveBeenCalledWith({ limit: 100, updatedSince: "2026-02-01T00:00:00.000Z" });
  });
});

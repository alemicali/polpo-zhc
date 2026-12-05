/**
 * Numbers from the server's task aggregates (lib/task-facets): the Missions page's per-mission
 * progress and the dashboard's per-status counts, without loading the tasks.
 */
import { describe, expect, test } from "vitest";
import type { TaskFacets } from "@polpo-ai/react";
import { ranByStatus, taskStatsByGroup } from "../src/lib/task-facets";

const facets = (buckets: TaskFacets["buckets"], over: Partial<TaskFacets> = {}): TaskFacets => ({
  total: buckets.reduce((n, b) => n + b.count, 0), byStatus: {}, notReached: 0, byGroup: {}, byAssignTo: {}, buckets, ...over,
});

describe("taskStatsByGroup", () => {
  test("sums each mission's buckets as countTaskOutcomes would on its tasks", () => {
    const stats = taskStatsByGroup(facets([
      { status: "done", group: "m1", assignTo: "a", notReached: false, count: 3 },
      { status: "done", group: "m1", assignTo: "b", notReached: true, count: 1 },
      { status: "failed", group: "m1", assignTo: "a", notReached: false, count: 2 },
      { status: "cancelled", group: "m1", assignTo: "a", notReached: false, count: 1 },
      { status: "in_progress", group: "m1", assignTo: "a", notReached: false, count: 1 },
      { status: "review", group: "m1", assignTo: "b", notReached: false, count: 1 },
      { status: "pending", group: "m1", assignTo: "b", notReached: false, count: 4 },
      { status: "done", group: "m2", assignTo: "a", notReached: false, count: 5 },
      { status: "done", group: null, assignTo: "a", notReached: false, count: 9 },
    ]));
    expect(stats.get("m1")).toEqual({ done: 3, notReached: 1, failed: 2, cancelled: 1, running: 2, total: 13 });
    expect(stats.get("m2")).toEqual({ done: 5, notReached: 0, failed: 0, cancelled: 0, running: 0, total: 5 });
    expect(stats.has("")).toBe(false);
    expect(taskStatsByGroup(null).size).toBe(0);
  });
});

describe("ranByStatus", () => {
  test("the not-reached tasks leave the done count", () => {
    expect(ranByStatus(facets([], { byStatus: { done: 5, failed: 1 }, notReached: 2 }))).toEqual({ done: 3, failed: 1 });
    expect(ranByStatus(facets([], { byStatus: { failed: 1 } }))).toEqual({ failed: 1 });
  });
});

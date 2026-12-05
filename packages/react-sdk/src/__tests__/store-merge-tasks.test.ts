import { describe, it, expect, vi } from "vitest";
import { PolpoStore, taskMatchesFilter } from "@polpo-ai/sdk";
import { fakeTask } from "./helpers.js";

describe("PolpoStore.mergeTasks", () => {
  it("upserts without dropping the other views' tasks", () => {
    const store = new PolpoStore();
    store.setTasks([fakeTask({ id: "a", group: "m1" }), fakeTask({ id: "b", group: "m2" })]);
    store.mergeTasks([fakeTask({ id: "a", group: "m1", title: "new" }), fakeTask({ id: "c", group: "m1" })]);
    const tasks = store.getSnapshot().tasks;
    expect([...tasks.keys()].sort()).toEqual(["a", "b", "c"]);
    expect(tasks.get("a")?.title).toBe("new");
  });

  it("prune drops only the matching tasks not in the page", () => {
    const store = new PolpoStore();
    store.setTasks([fakeTask({ id: "gone", group: "m1" }), fakeTask({ id: "b", group: "m2" })]);
    store.mergeTasks([fakeTask({ id: "a", group: "m1" })], { prune: (t) => taskMatchesFilter(t, { group: "m1" }) });
    expect([...store.getSnapshot().tasks.keys()].sort()).toEqual(["a", "b"]);
  });

  it("does not notify when nothing changed", () => {
    const store = new PolpoStore();
    const t = fakeTask({ id: "a" });
    store.setTasks([t]);
    const listener = vi.fn();
    store.subscribe(listener);
    const before = store.getSnapshot().tasks;
    store.mergeTasks([t]);
    expect(listener).not.toHaveBeenCalled();
    expect(store.getSnapshot().tasks).toBe(before);
  });
});

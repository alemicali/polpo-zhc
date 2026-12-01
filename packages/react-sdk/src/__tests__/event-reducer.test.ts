import { describe, it, expect } from "vitest";
import { reduceEvent } from "@polpo-ai/sdk";
import type { Mission, StoreState } from "@polpo-ai/sdk";
import { createMockStore, fakeMission, fakeTask } from "./helpers.js";

function stateWith(mission: Mission): StoreState {
  const store = createMockStore();
  store.upsertMission(mission);
  return store.getSnapshot();
}

const event = (name: string, data: unknown) => ({ id: "1", event: name, data, timestamp: new Date().toISOString() });

describe("reduceEvent: mission status from checkpoints and abort", () => {
  it("pauses the mission when its checkpoint is reached, and marks missions stale", () => {
    const next = reduceEvent(stateWith(fakeMission({ id: "m1", status: "active" })), event("checkpoint:reached", { missionId: "m1", group: "g", checkpointName: "review" }));
    expect(next.missions.get("m1")?.status).toBe("paused");
    expect(next.missionsStale).toBe(true);
  });

  it("makes the mission active again when the checkpoint is resumed", () => {
    const next = reduceEvent(stateWith(fakeMission({ id: "m1", status: "paused" })), event("checkpoint:resumed", { missionId: "m1", group: "g", checkpointName: "review" }));
    expect(next.missions.get("m1")?.status).toBe("active");
    expect(next.missionsStale).toBe(true);
  });

  it("marks missions stale when one is aborted", () => {
    const next = reduceEvent(stateWith(fakeMission({ id: "m1", status: "paused" })), event("mission:aborted", { missionId: "m1", group: "g", killedTasks: 1 }));
    expect(next.missionsStale).toBe(true);
  });
});

describe("reduceEvent: task:queued", () => {
  it("sets why a task waits for a slot, and clears it when it no longer waits", () => {
    const store = createMockStore();
    store.setTasks([fakeTask({ id: "t1", status: "pending" })]);
    const queue = { reason: "computer" as const, agent: "nina", computer: "ms-nina-01", running: 2, max: 2, since: "2026-12-01T10:00:00.000Z", message: "Queued: computer ms-nina-01 is full (2/2)" };
    const queued = reduceEvent(store.getSnapshot(), event("task:queued", { taskId: "t1", queue }));
    expect(queued.tasks.get("t1")?.queue).toEqual(queue);
    const cleared = reduceEvent(queued, event("task:queued", { taskId: "t1", queue: null }));
    expect(cleared.tasks.get("t1")).not.toHaveProperty("queue");
    // an unknown task: nothing changes
    expect(reduceEvent(store.getSnapshot(), event("task:queued", { taskId: "zz", queue })).tasks.has("zz")).toBe(false);
  });
});

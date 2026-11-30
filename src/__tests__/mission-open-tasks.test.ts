/**
 * A mission is not finished while it has open tasks. Seen live (2026-11-30): 13 missions were
 * "completed" with pending QA (06.1/06.2), upload (05.4) and fix (06.6b) steps. The tick skips the
 * pending tasks of a completed mission, so their chains stalled silently for hours.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync, existsSync } from "node:fs";
import { Orchestrator } from "../core/orchestrator.js";
import { InMemoryTaskStore, InMemoryRunStore, InMemoryTaskControlStore, createTestAgent } from "./fixtures.js";
import type { Mission, Task } from "../core/types.js";

const WORK_DIR = "/tmp/polpo-test-mission-open-tasks";

/** The in-memory task store with missions (copies out, as a real store). */
class MissionTaskStore extends InMemoryTaskStore {
  missions = new Map<string, Mission>();
  async saveMission(m: Omit<Mission, "id" | "createdAt" | "updatedAt">): Promise<Mission> {
    const now = new Date().toISOString();
    const saved: Mission = { ...m, id: `m${this.missions.size + 1}`, createdAt: now, updatedAt: now };
    this.missions.set(saved.id, saved);
    return { ...saved };
  }
  async getMission(id: string): Promise<Mission | undefined> {
    const m = this.missions.get(id);
    return m ? { ...m } : undefined;
  }
  async getMissionByName(name: string): Promise<Mission | undefined> {
    const m = [...this.missions.values()].find((x) => x.name === name);
    return m ? { ...m } : undefined;
  }
  async getAllMissions(): Promise<Mission[]> { return [...this.missions.values()].map((m) => ({ ...m })); }
  async updateMission(id: string, updates: Partial<Omit<Mission, "id">>): Promise<Mission> {
    const m = this.missions.get(id);
    if (!m) throw new Error("Mission not found");
    Object.assign(m, updates, { updatedAt: new Date().toISOString() });
    return { ...m };
  }
  async deleteMission(id: string): Promise<boolean> { return this.missions.delete(id); }
  async nextMissionName(): Promise<string> { return `mission-${this.missions.size + 1}`; }
}

describe("a mission with open tasks is not finished", () => {
  let store: MissionTaskStore;
  let runStore: InMemoryRunStore;
  let controls: InMemoryTaskControlStore;
  let orchestrator: Orchestrator;
  let spawned: Array<{ taskId: string; runId: string }>;
  let logs: string[];

  const makeOrchestrator = async (): Promise<Orchestrator> => {
    const o = new Orchestrator({
      workDir: WORK_DIR,
      store,
      runStore,
      taskControlStore: controls,
      spawner: {
        spawn: async (config: { taskId: string; runId: string }) => {
          spawned.push({ taskId: config.taskId, runId: config.runId });
          return { pid: 4242, configPath: "/tmp/run.json" };
        },
        isAlive: () => true,
        kill: () => {},
      } as never,
      assessFn: async () => ({ passed: true, checks: [], metrics: [], timestamp: new Date().toISOString() }),
    });
    o.on("log", (e) => logs.push(e.message));
    await o.initInteractive("test-project", { name: "team", agents: [createTestAgent({ name: "agent-1" })] });
    return o;
  };

  beforeEach(async () => {
    store = new MissionTaskStore();
    runStore = new InMemoryRunStore();
    controls = new InMemoryTaskControlStore();
    spawned = [];
    logs = [];
    orchestrator = await makeOrchestrator();
  });

  afterEach(() => {
    if (existsSync(WORK_DIR)) rmSync(WORK_DIR, { recursive: true, force: true });
  });

  /** A mission with the given steps (06.1 depends on 05.4), executed. */
  async function startMission(titles = ["05.4 Upload", "06.1 QA"]): Promise<{ missionId: string; tasks: Task[] }> {
    const mission = await orchestrator.saveMission({
      name: "Lead Milano · sito",
      data: JSON.stringify({ tasks: titles.map((title, i) => ({ title, description: title, assignTo: "agent-1", ...(i > 0 ? { dependsOn: [titles[i - 1]] } : {}) })) }),
    });
    const { tasks } = await orchestrator.executeMission(mission.id);
    return { missionId: mission.id, tasks };
  }

  /** The task's run ends (from wherever it is: pending, or started by a tick). */
  async function finish(taskId: string, status: "done" | "failed" = "done"): Promise<void> {
    const now = (await store.getTask(taskId))!.status;
    if (now === "pending") await store.transition(taskId, "assigned");
    if (now === "pending" || now === "assigned") await store.transition(taskId, "in_progress");
    if (status === "done") await store.transition(taskId, "review");
    await store.transition(taskId, status);
  }

  const missionStatus = async (id: string) => (await orchestrator.getMission(id))?.status;
  const statusOf = async (id: string) => (await store.getTask(id))?.status;

  it("a done task set back to pending by hand (PATCH status, escalation) reopens its completed mission and runs", async () => {
    const { missionId, tasks } = await startMission(["06.6b Fix"]);
    await finish(tasks[0]!.id);
    await orchestrator.tick();
    expect(await missionStatus(missionId)).toBe("completed");

    // what PATCH /tasks/:id { status: "pending" } and the escalation manager do: no mission reopen
    await store.unsafeSetStatus(tasks[0]!.id, "pending", "manual status update via API");
    await orchestrator.tick();
    // before the fix: skipped for ever (mission completed), the chain stalled
    expect(await missionStatus(missionId)).toBe("active");
    expect(spawned.map((s) => s.taskId)).toEqual([tasks[0]!.id]);
    expect(logs.some((l) => l.includes(`Mission "Lead Milano · sito" reopened (completed → active)`))).toBe(true);

    await finish(tasks[0]!.id);
    await orchestrator.tick();
    expect(await missionStatus(missionId)).toBe("completed");
  });

  it("a pending task of a failed mission reopens it, and the mission completes when it passes", async () => {
    const { missionId, tasks } = await startMission(["06.2 QA"]);
    await finish(tasks[0]!.id, "failed");
    await orchestrator.tick();
    expect(await missionStatus(missionId)).toBe("failed");
    await store.unsafeSetStatus(tasks[0]!.id, "pending", "manual status update via API");
    await orchestrator.tick();
    expect(await missionStatus(missionId)).toBe("active");
    await finish(tasks[0]!.id);
    await orchestrator.tick();
    expect(await missionStatus(missionId)).toBe("completed");
  });

  it("a task of the mission under another group (renamed, added later) keeps it open", async () => {
    const { missionId, tasks } = await startMission(["05.4 Upload", "06.1 QA"]);
    const [upload, qa] = tasks;
    // same mission, other group: before the fix its run was closed alone and the mission completed
    await store.updateTask(qa!.id, { group: "Lead Milano · sito (old name)", dependsOn: [] });
    await finish(upload!.id);
    await orchestrator.tick();
    expect(await missionStatus(missionId)).toBe("active");
    expect(spawned.map((s) => s.taskId)).toContain(qa!.id);
    expect(await statusOf(qa!.id)).not.toBe("failed");
  });

  it("a paused task keeps its mission open; resuming it runs it", async () => {
    const { missionId, tasks } = await startMission(["05.4 Upload", "06.1 QA"]);
    const [upload, qa] = tasks;
    await store.updateTask(qa!.id, { dependsOn: [] });
    await orchestrator.pauseTask(qa!.id, { reason: "waiting for the logo" });
    await finish(upload!.id);
    await orchestrator.tick();
    expect(await missionStatus(missionId)).toBe("active");
    await orchestrator.resumeTask(qa!.id);
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toContain(qa!.id);
  });

  it("resuming a paused task of a mission that was closed anyway reopens it at once", async () => {
    const { missionId, tasks } = await startMission(["06.1 QA"]);
    await orchestrator.pauseTask(tasks[0]!.id, { reason: "hold" });
    // as old data left it: completed while a task was paused
    await store.updateMission(missionId, { status: "completed" });
    await orchestrator.resumeTask(tasks[0]!.id);
    expect(await missionStatus(missionId)).toBe("active");
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toEqual([tasks[0]!.id]);
  });

  it("at startup, finished missions with open tasks are reopened; ones without open tasks are left alone", async () => {
    const done = await startMission(["07 Done"]);
    await finish(done.tasks[0]!.id);
    await orchestrator.tick();
    expect(await missionStatus(done.missionId)).toBe("completed");

    const stalled = await startMission(["05.4 Upload", "06.1 QA"]);
    await finish(stalled.tasks[0]!.id);
    await store.updateMission(stalled.missionId, { status: "completed" }); // the live state: QA still pending
    const waiting = await orchestrator.saveMission({ name: "Lead Roma · sito", data: JSON.stringify({ tasks: [{ title: "06.2 QA", description: "x", assignTo: "agent-1", sideEffects: true }] }) });
    const { tasks: [approval] } = await orchestrator.executeMission(waiting.id);
    await store.transition(approval!.id, "awaiting_approval");
    await store.updateMission(waiting.id, { status: "failed" });

    logs = [];
    orchestrator = await makeOrchestrator(); // a restart over the same store
    expect(await missionStatus(stalled.missionId)).toBe("active");
    expect(await missionStatus(waiting.id)).toBe("active");
    expect(await missionStatus(done.missionId)).toBe("completed");
    expect(logs.filter((l) => l.includes("reopened") && l.includes("startup check"))).toHaveLength(2);

    // and the stalled chain goes on
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toContain(stalled.tasks[1]!.id);
  });

  it("resumeMission reopens a completed mission that still has pending tasks", async () => {
    const { missionId, tasks } = await startMission(["05.4 Upload", "06.1 QA"]);
    await finish(tasks[0]!.id);
    await store.updateMission(missionId, { status: "completed" });
    expect((await orchestrator.getResumableMissions()).map((m) => m.id)).toContain(missionId);
    await orchestrator.resumeMission(missionId);
    expect(await missionStatus(missionId)).toBe("active");
  });

  it("a cancelled mission is never reopened", async () => {
    const { missionId, tasks } = await startMission(["06.1 QA"]);
    await store.updateMission(missionId, { status: "cancelled" });
    await orchestrator.tick();
    expect(await missionStatus(missionId)).toBe("cancelled");
    expect(spawned.map((s) => s.taskId)).not.toContain(tasks[0]!.id);
  });
});

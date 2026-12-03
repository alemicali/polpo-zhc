/**
 * «Annullato» is not «fallito»: a task stopped on purpose is `cancelled`, not `failed`.
 *
 * - Aborting a mission cancels its unfinished tasks (who, when, why on Task.cancellation) and the
 *   mission; nothing is failed.
 * - Killing a task cancels it: its run is stopped, and the run's end is no failure (no review, no
 *   automatic retry, retries untouched).
 * - A task waiting on a cancelled one is cancelled too (cause "dependency"), never failed, and is
 *   not a deadlock for the resolver.
 * - Retry runs a cancelled task again (back to pending, not counted as a retry); one of an aborted
 *   mission reopens the mission.
 * - Counts keep cancelled apart from failed (countTaskOutcomes, tick stats, Polpo's tools).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync, existsSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { Orchestrator } from "../core/orchestrator.js";
import { withEventOrigin } from "../core/events.js";
import { executeOrchestratorTool } from "../llm/orchestrator-tools.js";
import { countTaskOutcomes } from "@polpo-ai/core/task-skip";
import { VALID_TRANSITIONS, isTerminalTaskStatus } from "@polpo-ai/core/state-machine";
import { InMemoryTaskStore, InMemoryRunStore, InMemoryTaskControlStore, createTestAgent } from "./fixtures.js";
import type { Mission, Task, TaskStatus } from "../core/types.js";

const WORK_DIR = "/tmp/polpo-test-task-cancelled";

/** The in-memory task store with missions (copies out, as a real store). */
class MissionTaskStore extends InMemoryTaskStore {
  private missions = new Map<string, Mission>();
  async getTask(id: string): Promise<Task | undefined> {
    const t = await super.getTask(id);
    return t ? structuredClone(t) : undefined;
  }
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

describe("cancelled tasks (not failed)", () => {
  let store: MissionTaskStore;
  let runStore: InMemoryRunStore;
  let controls: InMemoryTaskControlStore;
  let orchestrator: Orchestrator;
  let spawned: Array<{ taskId: string; runId: string; pid: number }>;
  let assessed: string[];
  let children: ChildProcess[];
  let transitions: Array<{ taskId: string; to: TaskStatus }>;

  beforeEach(async () => {
    store = new MissionTaskStore();
    runStore = new InMemoryRunStore();
    controls = new InMemoryTaskControlStore();
    spawned = [];
    assessed = [];
    children = [];
    transitions = [];
    orchestrator = new Orchestrator({
      workDir: WORK_DIR,
      store,
      runStore,
      taskControlStore: controls,
      spawner: {
        // a real (harmless) process stands for the runner: the kill's SIGTERM must reach it
        spawn: async (config: { taskId: string; runId: string }) => {
          const child = spawn("sleep", ["30"], { stdio: "ignore" });
          children.push(child);
          spawned.push({ taskId: config.taskId, runId: config.runId, pid: child.pid! });
          return { pid: child.pid!, configPath: "/tmp/run.json" };
        },
        isAlive: () => true,
        kill: () => {},
      } as never,
      assessFn: async (task: Task) => {
        assessed.push(task.id);
        return { passed: true, checks: [], metrics: [], timestamp: new Date().toISOString() };
      },
    });
    await orchestrator.initInteractive("test-project", { name: "team", agents: [createTestAgent({ name: "agent-1" })] });
    orchestrator.on("task:transition", (e) => transitions.push({ taskId: e.taskId, to: e.to }));
  });

  afterEach(() => {
    for (const c of children) { try { c.kill("SIGKILL"); } catch { /* gone */ } }
    if (existsSync(WORK_DIR)) rmSync(WORK_DIR, { recursive: true, force: true });
  });

  const statusOf = async (taskId: string) => (await store.getTask(taskId))?.status;
  const exited = (c: ChildProcess) => new Promise<NodeJS.Signals | null>((resolve) => {
    if (c.exitCode !== null || c.signalCode !== null) return resolve(c.signalCode);
    c.once("exit", (_code, signal) => resolve(signal));
  });

  /** The runner of `runId` ends (killed by the signal). */
  async function endRunKilled(runId: string): Promise<void> {
    const run = (await runStore.getRun(runId))!;
    await runStore.upsertRun({ ...run, status: "killed", result: { exitCode: 1, stdout: "", stderr: "Killed by SIGTERM", duration: 10 } });
  }

  async function missionOf(titles: Array<{ title: string; dependsOn?: string[] }>, name = "Lancio · test") {
    const mission = await orchestrator.saveMission({
      name,
      data: JSON.stringify({ tasks: titles.map((t) => ({ title: t.title, description: `Do ${t.title}`, assignTo: "agent-1", ...(t.dependsOn ? { dependsOn: t.dependsOn } : {}) })) }),
    });
    const { tasks } = await orchestrator.executeMission(mission.id);
    return { mission, tasks };
  }

  it("the state machine: cancelled is terminal, reachable from every unfinished status, and retried to pending", () => {
    expect(isTerminalTaskStatus("cancelled")).toBe(true);
    expect(VALID_TRANSITIONS.cancelled).toEqual(["pending"]);
    for (const s of ["draft", "pending", "awaiting_approval", "assigned", "in_progress", "review", "paused"] as TaskStatus[]) {
      expect(VALID_TRANSITIONS[s]).toContain("cancelled");
    }
    expect(VALID_TRANSITIONS.done).not.toContain("cancelled");
    expect(VALID_TRANSITIONS.failed).not.toContain("cancelled");
  });

  it("aborting a mission cancels its unfinished tasks (who, when, why) and the mission: nothing fails", async () => {
    const { mission, tasks } = await missionOf([{ title: "Copy" }, { title: "Logo" }, { title: "Site", dependsOn: ["Copy", "Logo"] }]);
    const [copy, logo, site] = tasks;
    // Copy is done, Logo runs, Site waits
    await store.transition(copy!.id, "assigned");
    await store.transition(copy!.id, "in_progress");
    await store.transition(copy!.id, "review");
    await store.transition(copy!.id, "done");
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toEqual([logo!.id]);
    const cancelledEvents: Array<{ cause: string; by?: string }> = [];
    orchestrator.on("task:cancelled", (e) => cancelledEvents.push({ cause: e.cause, by: e.cancelledBy }));

    const n = await withEventOrigin({ source: "api", by: "anna@acme.com" }, () => orchestrator.abortGroup(mission.name, mission.id, { reason: "client changed the brief" }));
    expect(n).toBe(2);
    // the running one got SIGTERM
    expect(await exited(children[0]!)).toBe("SIGTERM");

    expect(await statusOf(copy!.id)).toBe("done");
    for (const t of [logo!, site!]) {
      const after = (await store.getTask(t.id))!;
      expect(after.status).toBe("cancelled");
      expect(after.cancellation).toMatchObject({ cause: "mission_abort", by: "anna@acme.com", reason: "client changed the brief" });
      expect(Date.parse(after.cancellation!.at)).not.toBeNaN();
    }
    expect((await store.getTask(logo!.id))!.cancellation!.from).toBe("in_progress");
    expect((await store.getTask(site!.id))!.cancellation!.from).toBe("pending");
    expect((await orchestrator.getMission(mission.id))?.status).toBe("cancelled");
    expect(cancelledEvents).toEqual([{ cause: "mission_abort", by: "anna@acme.com" }, { cause: "mission_abort", by: "anna@acme.com" }]);

    // the stopped run ends: no review, no retry, still cancelled; never a failure
    await endRunKilled(spawned[0]!.runId);
    for (let i = 0; i < 3; i++) await orchestrator.tick();
    expect(await statusOf(logo!.id)).toBe("cancelled");
    expect((await store.getTask(logo!.id))!.retries).toBe(0);
    expect(assessed).toEqual([]);
    expect(spawned).toHaveLength(1);
    expect(transitions.some((t) => t.to === "failed")).toBe(false);
    expect((await orchestrator.getMission(mission.id))?.status).toBe("cancelled");
  });

  it("an abort without a reason says which mission was aborted", async () => {
    const { mission, tasks } = await missionOf([{ title: "Only" }], "Report · test");
    await orchestrator.abortGroup(mission.name, mission.id);
    expect((await store.getTask(tasks[0]!.id))!.cancellation).toMatchObject({ cause: "mission_abort", reason: 'Mission "Report · test" aborted' });
  });

  it("killing a running task cancels it; the run's end is not a failure, and its dependents are cancelled too", async () => {
    const write = await orchestrator.addTask({ title: "Write", description: "w", assignTo: "agent-1" });
    const review = await orchestrator.addTask({ title: "Review", description: "r", assignTo: "agent-1", dependsOn: [write.id] });
    const publish = await orchestrator.addTask({ title: "Publish", description: "p", assignTo: "agent-1", dependsOn: [review.id] });
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toEqual([write.id]);

    // the chain goes with it at once, and the answer says which tasks
    expect(await orchestrator.killTask(write.id, { by: "bob@acme.com", reason: "wrong brief" })).toEqual({
      killed: true, cascade: true, waiting: [],
      cascaded: [{ id: review.id, title: "Review" }, { id: publish.id, title: "Publish" }],
    });
    expect(await statusOf(publish.id)).toBe("cancelled");
    expect(await exited(children[0]!)).toBe("SIGTERM");
    expect((await store.getTask(write.id))!.cancellation).toMatchObject({ cause: "kill", by: "bob@acme.com", reason: "wrong brief", from: "in_progress" });

    await endRunKilled(spawned[0]!.runId);
    await orchestrator.tick();
    expect(await statusOf(write.id)).toBe("cancelled");
    // the chain is cancelled down to the end, attributed to who cancelled the first one
    expect((await store.getTask(review.id))!).toMatchObject({ status: "cancelled", cancellation: { cause: "dependency", dependencyId: write.id, by: "bob@acme.com" } });
    expect((await store.getTask(publish.id))!).toMatchObject({ status: "cancelled", cancellation: { cause: "dependency", dependencyId: review.id } });
    expect((await store.getTask(review.id))!.cancellation!.reason).toContain('"Write" was cancelled');
    expect(assessed).toEqual([]);
    expect(transitions.some((t) => t.to === "failed")).toBe(false);
    expect((await store.getTask(write.id))!.retries).toBe(0);
  });

  it("a killed task's dependents are cancelled, while a failed task's dependents are not", async () => {
    const a = await orchestrator.addTask({ title: "A", description: "a", assignTo: "agent-1" });
    const afterA = await orchestrator.addTask({ title: "After A", description: "x", assignTo: "agent-1", dependsOn: [a.id] });
    const b = await orchestrator.addTask({ title: "B", description: "b", assignTo: "agent-1" });
    const afterB = await orchestrator.addTask({ title: "After B", description: "y", assignTo: "agent-1", dependsOn: [b.id] });
    await orchestrator.killTask(a.id);
    await orchestrator.forceFailTask(b.id, "really broken");
    await orchestrator.tick();
    expect(await statusOf(afterA.id)).toBe("cancelled");
    expect(await statusOf(b.id)).toBe("failed");
    expect(await statusOf(afterB.id)).not.toBe("cancelled");
  });

  it("killing a finished task changes nothing", async () => {
    const t = await orchestrator.addTask({ title: "Done", description: "d", assignTo: "agent-1" });
    await store.transition(t.id, "assigned");
    await store.transition(t.id, "in_progress");
    await store.transition(t.id, "failed");
    expect(await orchestrator.killTask(t.id)).toMatchObject({ killed: true, cascaded: [] });
    expect(await statusOf(t.id)).toBe("failed");
    expect((await store.getTask(t.id))!.cancellation).toBeUndefined();
    expect(await orchestrator.killTask("nope")).toBe(false);
  });

  it("cascade false: only that task is cancelled; its dependents stay pending (no deadlock), and run once it is retried and done or re-pointed", async () => {
    const draft = await orchestrator.addTask({ title: "Draft", description: "d", assignTo: "agent-1" });
    const edit = await orchestrator.addTask({ title: "Edit", description: "e", assignTo: "agent-1", dependsOn: [draft.id] });
    const ship = await orchestrator.addTask({ title: "Ship", description: "s", assignTo: "agent-1", dependsOn: [edit.id] });
    const deadlocks: unknown[] = [];
    orchestrator.on("deadlock:detected", (e) => deadlocks.push(e));
    const r = await orchestrator.killTask(draft.id, { cascade: false, reason: "replacing it" });
    expect(r).toEqual({ killed: true, cascade: false, cascaded: [], waiting: [{ id: edit.id, title: "Edit" }, { id: ship.id, title: "Ship" }] });
    expect((await store.getTask(draft.id))!.cancellation).toMatchObject({ cause: "kill", keepDependents: true, reason: "replacing it" });
    for (let i = 0; i < 3; i++) await orchestrator.tick();
    expect(await statusOf(edit.id)).toBe("pending");
    expect(await statusOf(ship.id)).toBe("pending");
    expect(deadlocks).toEqual([]);
    expect(spawned).toEqual([]);
    expect(await orchestrator.taskWaitingFor((await store.getTask(edit.id))!)).toMatch(/"Draft" \(cancelled without its dependents: retry it, or point dependsOn at another task\)/);
    // re-pointed at a replacement that is done: it runs
    const replacement = await orchestrator.addTask({ title: "Draft v2", description: "d2", assignTo: "agent-1" });
    await store.transition(replacement.id, "assigned");
    await store.transition(replacement.id, "in_progress");
    await store.transition(replacement.id, "review");
    await store.transition(replacement.id, "done");
    await store.updateTask(edit.id, { dependsOn: [replacement.id] });
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toEqual([edit.id]);
    // a later kill of the same task with the default cascade does take what still waits on it
    const other = await orchestrator.addTask({ title: "Other", description: "o", assignTo: "agent-1", dependsOn: [draft.id] });
    expect(await orchestrator.killTask(draft.id)).toMatchObject({ cascaded: [{ id: other.id, title: "Other" }] });
  });

  it("retry on a paused task is refused with a clear message (resume it), not retried", async () => {
    const t = await orchestrator.addTask({ title: "Held", description: "h", assignTo: "agent-1" });
    await orchestrator.pauseTask(t.id, { reason: "waiting for the client" });
    await expect(orchestrator.retryTask(t.id)).rejects.toThrow(/Cannot retry task in "paused" state: it did not fail, it is paused \(waiting for the client\)\. Resume it instead/);
    expect(await statusOf(t.id)).toBe("paused");
  });

  it("Polpo's kill_task says which dependents went with it, or stayed pending with cascade false", async () => {
    const a = await orchestrator.addTask({ title: "Step A", description: "a", assignTo: "agent-1" });
    await orchestrator.addTask({ title: "Step B", description: "b", assignTo: "agent-1", dependsOn: [a.id] });
    const out = await executeOrchestratorTool("kill_task", { taskId: a.id }, orchestrator);
    expect(out).toMatch(/Cancelled with it \(they depended on it\): "Step B"/);
    const c = await orchestrator.addTask({ title: "Step C", description: "c", assignTo: "agent-1" });
    const d = await orchestrator.addTask({ title: "Step D", description: "d", assignTo: "agent-1", dependsOn: [c.id] });
    const kept = await executeOrchestratorTool("kill_task", { taskId: c.id, cascade: false }, orchestrator);
    expect(kept).toMatch(/Its dependents stay pending \(not cancelled\): "Step D"/);
    expect(await statusOf(d.id)).toBe("pending");
  });

  it("retry runs a cancelled task again: pending, not counted as a retry", async () => {
    const t = await orchestrator.addTask({ title: "Again", description: "a", assignTo: "agent-1" });
    await orchestrator.killTask(t.id);
    expect(await statusOf(t.id)).toBe("cancelled");
    const events: string[] = [];
    orchestrator.on("task:retried", (e) => events.push(e.taskId));
    await orchestrator.retryTask(t.id);
    const after = (await store.getTask(t.id))!;
    expect(after.status).toBe("pending");
    expect(after.retries).toBe(0);
    expect(events).toEqual([t.id]);
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toEqual([t.id]);
  });

  it("retrying a cancelled task of an aborted mission reopens the mission", async () => {
    const { mission, tasks } = await missionOf([{ title: "One" }], "Riprova · test");
    await orchestrator.abortGroup(mission.name, mission.id);
    expect((await orchestrator.getMission(mission.id))?.status).toBe("cancelled");
    await orchestrator.retryTask(tasks[0]!.id);
    expect(await statusOf(tasks[0]!.id)).toBe("pending");
    expect((await orchestrator.getMission(mission.id))?.status).toBe("active");
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toEqual([tasks[0]!.id]);
  });

  it("a mission whose tasks are done or killed (none failed) closes as cancelled, not failed", async () => {
    const { mission, tasks } = await missionOf([{ title: "Copy" }, { title: "Extra" }], "Misto · test");
    const [copy, extra] = tasks;
    await orchestrator.killTask(extra!.id, { reason: "not needed" });
    await store.transition(copy!.id, "assigned");
    await store.transition(copy!.id, "in_progress");
    await store.transition(copy!.id, "review");
    await store.transition(copy!.id, "done");
    for (let i = 0; i < 4; i++) await orchestrator.tick();
    expect((await orchestrator.getMission(mission.id))?.status).toBe("cancelled");
  });

  it("counts keep cancelled apart from failed", async () => {
    const rows = [
      { status: "done" }, { status: "failed" }, { status: "cancelled" }, { status: "cancelled" }, { status: "in_progress" }, { status: "pending" },
    ];
    expect(countTaskOutcomes(rows)).toEqual({ total: 6, done: 1, failed: 1, cancelled: 2, notReached: 0, active: 1 });

    const t = await orchestrator.addTask({ title: "Tick", description: "t", assignTo: "agent-1" });
    await orchestrator.killTask(t.id);
    const ticks: Array<{ failed: number; cancelled?: number }> = [];
    orchestrator.on("orchestrator:tick", (e) => ticks.push(e));
    await orchestrator.addTask({ title: "Other", description: "o", assignTo: "agent-1" });
    await orchestrator.tick();
    expect(ticks.at(-1)).toMatchObject({ failed: 0, cancelled: 1 });
  });

  it("Polpo's tools: kill_task cancels (with the reason, as Polpo), list_tasks/get_task say cancelled, not failed", async () => {
    const t = await orchestrator.addTask({ title: "Chat kill", description: "c", assignTo: "agent-1" });
    const out = await withEventOrigin({ source: "polpo" }, () => executeOrchestratorTool("kill_task", { taskId: t.id, reason: "duplicate" }, orchestrator));
    expect(out).toContain("cancelled (not failed)");
    expect((await store.getTask(t.id))!.cancellation).toMatchObject({ cause: "kill", by: "Polpo", reason: "duplicate" });
    const list = await executeOrchestratorTool("list_tasks", { status: "cancelled" }, orchestrator);
    expect(list).toContain("Chat kill");
    expect(list).toContain("not a failure");
    const got = await executeOrchestratorTool("get_task", { id: t.id }, orchestrator);
    expect(got).toContain("never call it failed");
    const retried = await executeOrchestratorTool("retry_task", { taskId: t.id }, orchestrator);
    expect(retried).not.toMatch(/^Error/);
    expect(await statusOf(t.id)).toBe("pending");
  });

  it("Polpo's abort_mission cancels its tasks", async () => {
    const { mission, tasks } = await missionOf([{ title: "X" }, { title: "Y" }], "Chat · test");
    const out = await executeOrchestratorTool("abort_mission", { missionId: mission.id, reason: "stop" }, orchestrator);
    expect(out).toContain("2 tasks cancelled (not failed)");
    for (const t of tasks) expect((await store.getTask(t.id))!).toMatchObject({ status: "cancelled", cancellation: { cause: "mission_abort", reason: "stop" } });
  });
});

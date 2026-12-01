/**
 * External agents (agent.engine "external"): Polpo never runs their tasks; an outside worker
 * claims a ready task, completes it with its usage (recorded as the task's run, engine external)
 * or releases it. The scheduler skips them, the claim follows dependencies and mission gates, a
 * completion goes through the assessment and unblocks dependents, the costs count it.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync, existsSync } from "node:fs";
import { Orchestrator } from "../core/orchestrator.js";
import {
  computeTaskCost, runCostEntries, summarizeCosts, resolveCostRange, parseAgentEngineSetting, agentEngineIdOf, engineMarkLabel,
  ExternalWorkError, externalRunCost, isSubscriptionRun,
} from "@polpo-ai/core";
import { InMemoryTaskStore, InMemoryRunStore, InMemoryTaskControlStore, createTestAgent } from "./fixtures.js";
import type { Mission, Task } from "../core/types.js";

const WORK_DIR = "/tmp/polpo-test-external-agents";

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
  async getMission(id: string): Promise<Mission | undefined> { const m = this.missions.get(id); return m ? { ...m } : undefined; }
  async getMissionByName(name: string): Promise<Mission | undefined> { const m = [...this.missions.values()].find((x) => x.name === name); return m ? { ...m } : undefined; }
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

describe("external agents", () => {
  let store: MissionTaskStore;
  let runStore: InMemoryRunStore;
  let orchestrator: Orchestrator;
  let spawned: Array<{ taskId: string; runId: string }>;
  let assessed: string[];

  beforeEach(async () => {
    store = new MissionTaskStore();
    runStore = new InMemoryRunStore();
    spawned = [];
    assessed = [];
    orchestrator = new Orchestrator({
      workDir: WORK_DIR,
      store,
      runStore,
      taskControlStore: new InMemoryTaskControlStore(),
      spawner: {
        spawn: async (config: { taskId: string; runId: string }) => {
          spawned.push({ taskId: config.taskId, runId: config.runId });
          return { pid: 0, configPath: "/tmp/run.json" };
        },
        isAlive: () => true,
        kill: () => {},
      } as never,
      assessFn: async (task: Task) => {
        assessed.push(task.id);
        return { passed: true, checks: [], metrics: [], timestamp: new Date().toISOString() };
      },
    });
    await orchestrator.initInteractive("test-project", {
      name: "team",
      agents: [createTestAgent({ name: "inside" }), createTestAgent({ name: "outside", engine: "external", model: "claude-opus-4-5" })],
    });
  });

  afterEach(() => {
    if (existsSync(WORK_DIR)) rmSync(WORK_DIR, { recursive: true, force: true });
  });

  const statusOf = async (taskId: string) => (await store.getTask(taskId))?.status;
  const work = () => orchestrator.getExternalWork();
  async function until(check: () => Promise<boolean>, max = 60): Promise<void> {
    for (let i = 0; i < max; i++) {
      if (await check()) return;
      await orchestrator.tick();
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`condition never reached (tasks: ${(await store.getAllTasks()).map((t) => `${t.title}:${t.status}`).join(", ")})`);
  }

  it("engine \"external\" is a valid agent engine, labelled as an external worker", async () => {
    expect(parseAgentEngineSetting("external")).toBe("external");
    expect(parseAgentEngineSetting("polpo")).toBeUndefined();
    expect(() => parseAgentEngineSetting("nope")).toThrow(/"external"/);
    expect(agentEngineIdOf("external")).toBe("external");
    expect(engineMarkLabel("external")).toBe("External worker");
    expect((await orchestrator.getAgents()).find((a) => a.name === "outside")?.engine).toBe("external");
    // an agent can be switched to external and back
    await orchestrator.updateAgent("inside", { engine: "external" });
    expect((await orchestrator.getAgents()).find((a) => a.name === "inside")?.engine).toBe("external");
    await orchestrator.updateAgent("inside", { engine: "polpo" });
    expect((await orchestrator.getAgents()).find((a) => a.name === "inside")?.engine).toBeUndefined();
  });

  it("the scheduler never starts an external agent's task: it waits, claimable", async () => {
    const ext = await orchestrator.addTask({ title: "Outside job", description: "Do it outside", assignTo: "outside" });
    const own = await orchestrator.addTask({ title: "Inside job", description: "Do it here", assignTo: "inside" });
    for (let i = 0; i < 3; i++) await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toEqual([own.id]);
    expect(await statusOf(ext.id)).toBe("pending");
    const claimable = await work().list();
    expect(claimable.map((t) => t.id)).toEqual([ext.id]);
    expect(claimable[0]).toMatchObject({ state: "claimable", agent: "outside" });
  });

  it("claim → heartbeat → complete records a run like an internal one, then the task is done and its dependents start", async () => {
    const a = await orchestrator.addTask({ title: "Research", description: "Find the facts", assignTo: "outside" });
    const b = await orchestrator.addTask({ title: "Write", description: "Write it up", assignTo: "inside", dependsOn: [a.id] });
    const c = await orchestrator.addTask({ title: "Review", description: "Review it", assignTo: "outside", dependsOn: [a.id] });
    const events: string[] = [];
    orchestrator.on("task:claimed", (e) => events.push(`claimed:${e.worker}`));

    // dependents are not claimable before their dependency is done
    expect((await work().list({ state: "waiting" })).map((t) => [t.id, t.waitingFor])).toEqual([[c.id, 'its dependency "Research"']]);
    await expect(work().claim(c.id, { worker: "w" })).rejects.toMatchObject({ status: 409, code: "NOT_READY" });

    const { claimId, task } = await work().claim(a.id, { worker: "claude-code@laptop", note: "starting" });
    expect(task.state).toBe("claimed");
    expect(task.claim).toMatchObject({ claimId, worker: "claude-code@laptop", note: "starting" });
    expect(await statusOf(a.id)).toBe("in_progress");
    expect(events).toEqual(["claimed:claude-code@laptop"]);
    // a second worker cannot take it
    await expect(work().claim(a.id, { worker: "other" })).rejects.toMatchObject({ status: 409, code: "ALREADY_CLAIMED" });
    // in progress outside Polpo: the tick neither runs nor recovers it
    for (let i = 0; i < 3; i++) await orchestrator.tick();
    expect(spawned).toEqual([]);
    expect(await orchestrator.recoverOrphanedTasks()).toBe(0);
    expect(await statusOf(a.id)).toBe("in_progress");

    const hb = await work().heartbeat(a.id, { claimId, note: "half way" });
    expect(hb.heartbeatAt).toBeTruthy();
    await expect(work().heartbeat(a.id, { claimId: "ext-wrong" })).rejects.toMatchObject({ status: 409, code: "CLAIM_MISMATCH" });
    await expect(work().heartbeat(a.id, {})).rejects.toMatchObject({ status: 400 });

    const { run } = await work().complete(a.id, {
      claimId, status: "done", result: "Three facts found.",
      outcomes: [{ id: "o1", type: "text", label: "Facts", text: "1, 2, 3", producedAt: new Date().toISOString() }],
      usage: { tokens: { input: 1200, output: 300, cacheRead: 5000, cacheWrite: 100 }, model: "claude-opus-4-5", durationMs: 90_000, costUsd: 0, equivalentCostUsd: 0.42, note: "on the Max plan" },
    });
    expect(run).toMatchObject({
      status: "completed", engine: "external", worker: "claude-code@laptop", model: "claude-opus-4-5", durationMs: 90_000, exitCode: 0, note: "on the Max plan",
      cost: { harnessUsd: 0, tokens: 1500, cachedTokens: 5100, costSource: "external", equivalentUsd: 0.42, tokenDetail: { input: 1200, output: 300, cacheRead: 5000, cacheWrite: 100 } },
    });
    await until(async () => (await statusOf(a.id)) === "done");
    const done = (await store.getTask(a.id))!;
    expect(done.result).toMatchObject({ exitCode: 0, stdout: "Three facts found.", duration: 90_000 });
    expect(done.outcomes?.map((o) => o.label)).toEqual(["Facts"]);
    expect(done.runs).toHaveLength(1);

    // its internal dependent starts, its external dependent becomes claimable
    await until(async () => spawned.some((s) => s.taskId === b.id));
    expect((await work().list()).map((t) => t.id)).toEqual([c.id]);

    // the task's cost: actual $0, pay-as-you-go equivalent $0.42
    const cost = computeTaskCost(done);
    expect(cost).toMatchObject({ usd: 0, tokens: 1500, runs: 1, equivalentUsd: 0.42 });
    expect(cost.perRun[0]).toMatchObject({ engine: "external", worker: "claude-code@laptop", usd: 0, equivalentUsd: 0.42 });
  });

  it("the costs count external runs under provider \"external\": actual and pay-as-you-go equivalent", () => {
    const at = new Date().toISOString();
    const runs = [
      { runId: "r1", startedAt: at, endedAt: at, status: "completed" as const, agent: "outside", engine: "external" as const, model: "claude-opus-4-5", cost: externalRunCost({ tokens: { input: 1000, output: 500 }, costUsd: 0, equivalentCostUsd: 0.3 }) },
      { runId: "r2", startedAt: at, endedAt: at, status: "completed" as const, agent: "outside", engine: "external" as const, model: "gpt-6", cost: externalRunCost({ tokens: { input: 100, output: 100 }, costUsd: 0.05 }) },
    ];
    expect(isSubscriptionRun(runs[0]!)).toBe(true);
    expect(isSubscriptionRun(runs[1]!)).toBe(false);
    const entries = runCostEntries([{ id: "t1", title: "T", assignTo: "outside", runs }]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ provider: "external", agent: "outside", engine: "external", billing: "subscription", usd: 0, listUsd: 0.3, tokens: 1500 });
    expect(entries[1]).toMatchObject({ provider: "external", billing: "metered", usd: 0.05, tokens: 200 });
    expect(entries[1]!.unpriced).toBeUndefined();
    const summary = summarizeCosts(entries, resolveCostRange({ range: "today" }));
    expect(summary.totals.externalWorkers).toEqual({ actualUsd: 0.05, equivalentUsd: 0.35, tokens: 1700, entries: 2 });
    expect(summary.totals.meteredUsd).toBe(0.05);
    // with no equivalent given, the list price estimates it
    const estimated = externalRunCost({ tokens: { input: 1_000_000, output: 1_000_000 }, model: "m" }, () => ({ inputPerM: 3, outputPerM: 15 }));
    expect(estimated.equivalentUsd).toBe(18);
  });

  it("release gives the task back: pending, claimable again, the run closed as released (no cost)", async () => {
    const t = await orchestrator.addTask({ title: "Job", description: "x", assignTo: "outside" });
    const { claimId } = await work().claim(t.id, { worker: "w1" });
    const back = await work().release(t.id, { claimId, reason: "need a brief" });
    expect(back).toMatchObject({ state: "claimable", status: "pending" });
    const task = (await store.getTask(t.id))!;
    expect(task.retries).toBe(0);
    expect(task.runs?.[0]).toMatchObject({ status: "released", worker: "w1", note: "need a brief" });
    expect(computeTaskCost(task).usd).toBe(0);
    await expect(work().complete(t.id, { claimId, status: "done" })).rejects.toMatchObject({ status: 409, code: "NOT_CLAIMED" });
    // another worker takes it
    const second = await work().claim(t.id, { worker: "w2" });
    expect(second.task.claim?.worker).toBe("w2");
  });

  it("a failed completion goes through retries like an internal failure: pending again, claimable", async () => {
    const t = await orchestrator.addTask({ title: "Flaky", description: "x", assignTo: "outside", maxRetries: 2 });
    const { claimId } = await work().claim(t.id, { worker: "w" });
    await work().complete(t.id, { claimId, status: "failed", result: "the site was down", usage: { tokens: { input: 10, output: 5 }, costUsd: 0.01 } });
    await until(async () => (await store.getTask(t.id))!.retries === 1 && (await statusOf(t.id)) === "pending");
    const task = (await store.getTask(t.id))!;
    expect(task.runs?.[0]).toMatchObject({ status: "failed", exitCode: 1 });
    expect((await work().list()).map((x) => x.id)).toEqual([t.id]);
  });

  it("refuses claims on tasks Polpo runs, and unknown tasks", async () => {
    const own = await orchestrator.addTask({ title: "Inside", description: "x", assignTo: "inside" });
    await expect(work().claim(own.id, { worker: "w" })).rejects.toMatchObject({ status: 409, code: "NOT_EXTERNAL" });
    await expect(work().claim("nope", { worker: "w" })).rejects.toBeInstanceOf(ExternalWorkError);
    await expect(work().list({ agent: "inside" })).rejects.toMatchObject({ status: 409 });
  });

  it("reassigning a claimed task to an internal agent ends the claim; Polpo then runs it", async () => {
    const t = await orchestrator.addTask({ title: "Move me", description: "x", assignTo: "outside" });
    const { claimId } = await work().claim(t.id, { worker: "w" });
    await orchestrator.updateTaskAssignment(t.id, "inside");
    const task = (await store.getTask(t.id))!;
    expect(task.status).toBe("pending");
    expect(task.runs?.[0]).toMatchObject({ status: "released", note: "reassigned to inside" });
    await expect(work().complete(t.id, { claimId, status: "done" })).rejects.toMatchObject({ status: 409 });
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toEqual([t.id]);
    // and an internal task given to the external agent becomes claimable
    const other = await orchestrator.addTask({ title: "To outside", description: "y", assignTo: "inside" });
    await orchestrator.updateTaskAssignment(other.id, "outside");
    expect((await work().list()).map((x) => x.id)).toContain(other.id);
  });

  it("pausing or killing a claimed task closes the claim", async () => {
    const p = await orchestrator.addTask({ title: "Pause", description: "x", assignTo: "outside" });
    const pc = await work().claim(p.id, { worker: "w" });
    await orchestrator.pauseTask(p.id, { reason: "hold" });
    expect((await store.getTask(p.id))!.runs?.[0]).toMatchObject({ status: "paused" });
    await expect(work().complete(p.id, { claimId: pc.claimId, status: "done" })).rejects.toMatchObject({ status: 409 });
    await orchestrator.resumeTask(p.id);
    expect((await work().list()).map((x) => x.id)).toContain(p.id);

    const k = await orchestrator.addTask({ title: "Kill", description: "x", assignTo: "outside" });
    const kc = await work().claim(k.id, { worker: "w" });
    await orchestrator.killTask(k.id, { reason: "not needed" });
    expect(await statusOf(k.id)).toBe("cancelled");
    expect((await store.getTask(k.id))!.runs?.[0]).toMatchObject({ status: "killed", note: "cancelled: not needed" });
    // the worker's claim is gone: its heartbeat and completion are refused
    await expect(work().heartbeat(k.id, { claimId: kc.claimId })).rejects.toMatchObject({ status: 409, code: "NOT_CLAIMED" });
    await expect(work().complete(k.id, { claimId: kc.claimId, status: "done" })).rejects.toMatchObject({ status: 409, code: "NOT_CLAIMED" });
    expect((await work().list()).map((x) => x.id)).not.toContain(k.id);
    expect((await work().get(k.id)).state).toBe("finished");
    // retry from cancelled: pending, claimable again
    await orchestrator.retryTask(k.id);
    expect(await statusOf(k.id)).toBe("pending");
    expect((await work().list()).map((x) => x.id)).toContain(k.id);
    const again = await work().claim(k.id, { worker: "w2" });
    expect(again.task.claim?.worker).toBe("w2");
  });

  it("a scheduler tick gives a ready external task the queue reason \"external\" (no slot)", async () => {
    const ext = await orchestrator.addTask({ title: "Outside", description: "x", assignTo: "outside" });
    await orchestrator.tick();
    expect(orchestrator.getTaskQueueReason(ext.id)).toMatchObject({ reason: "external", agent: "outside" });
    await work().claim(ext.id, { worker: "w" });
    await orchestrator.tick();
    expect(orchestrator.getTaskQueueReason(ext.id)).toBeUndefined();
  });

  it("mission gates hold a claim like a run: a checkpoint, then dependencies", async () => {
    const mission = await orchestrator.saveMission({
      name: "Sito · test",
      data: JSON.stringify({
        tasks: [
          { title: "Draft", description: "draft", assignTo: "outside" },
          { title: "Publish", description: "publish", assignTo: "outside", dependsOn: ["Draft"] },
        ],
        checkpoints: [{ name: "Client OK", afterTasks: ["Draft"], blocksTasks: ["Publish"] }],
      }),
    });
    const { tasks } = await orchestrator.executeMission(mission.id);
    const [draft, publish] = tasks;
    expect((await work().list()).map((t) => t.id)).toEqual([draft!.id]);
    const { claimId } = await work().claim(draft!.id, { worker: "w" });
    await work().complete(draft!.id, { claimId, status: "done", result: "ok" });
    await until(async () => (await statusOf(draft!.id)) === "done");
    // the checkpoint holds Publish until a person resumes it
    await orchestrator.tick();
    const waiting = (await work().list({ state: "waiting" })).find((t) => t.id === publish!.id);
    expect(waiting?.waitingFor).toMatch(/checkpoint "Client OK"/);
    await expect(work().claim(publish!.id, { worker: "w" })).rejects.toMatchObject({ code: "NOT_READY" });
    await orchestrator.resumeCheckpointByMissionId(mission.id, "Client OK");
    await until(async () => (await work().list()).some((t) => t.id === publish!.id));
  });
});

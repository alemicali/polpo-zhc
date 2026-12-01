/**
 * Two-level concurrency: the agent's cap (maxConcurrency) and the computer's cap
 * (settings.computers[].maxConcurrentRuns). The scheduler starts a task only when both have a free
 * slot; a computer's load counts every agent's runs and live harness sessions on it; an agent with
 * several capped computers gets the least loaded one; a task pinned to a full computer waits. The
 * reason a ready task waits is published (task:queued, getQueueReason).
 */
import { describe, it, expect, vi } from "vitest";
import {
  OrchestratorEngine, computerLoads, computerQueueReason, parseComputer, pickComputer, sessionKeyTaskId, taskComputerTarget, taskSandboxLevels,
  type ComputerConfig, type TaskQueueReason,
} from "@polpo-ai/core";
import type { AgentConfig, Mission, RunRecord, Task } from "../core/types.js";
import { TypedEmitter } from "../core/events.js";
import { InMemoryTaskStore, InMemoryRunStore } from "./fixtures.js";

const pc = (id: string, max?: number): ComputerConfig => ({ id, name: id, kind: "daytona", ...(max ? { maxConcurrentRuns: max } : {}) });

const NINA_PCS = ["ms-nina-01", "ms-nina-02", "ms-nina-03", "ms-nina-04"];

class MissionTaskStore extends InMemoryTaskStore {
  missions = new Map<string, Mission>();
  async getMission(id: string): Promise<Mission | undefined> { return this.missions.get(id); }
  async getMissionByName(name: string): Promise<Mission | undefined> { return [...this.missions.values()].find((m) => m.name === name); }
}

let runSeq = 0;
function runOn(taskId: string, agentName: string, computer?: string): RunRecord {
  const now = new Date().toISOString();
  return {
    id: `run-${++runSeq}`, taskId, pid: 1, agentName, status: "running", startedAt: now, updatedAt: now,
    activity: { filesCreated: [], filesEdited: [], toolCalls: 0, totalTokens: 0, lastUpdate: now },
    config: { sandbox: computer ? { computer: { id: computer, name: computer, kind: "daytona" } } : {} } as never,
    configPath: "",
  };
}

function setup(opts: { computers: ComputerConfig[]; agents: AgentConfig[]; sessions?: Array<{ computerId: string; agent: string; taskId?: string }>; maxConcurrency?: number }) {
  const emitter = new TypedEmitter();
  const store = new MissionTaskStore();
  const runStore = new InMemoryRunStore();
  const spawned: Array<{ task: Task; computer?: string }> = [];
  const agents = new Map(opts.agents.map((a) => [a.name, a]));
  // the run lands where the runner resolves it: the pick, else the task's pin, else the agent's default
  const spawnForTask = vi.fn(async (task: Task, o?: { computer?: string }) => {
    const agent = agents.get(task.assignTo)!;
    const lands = o?.computer ?? (task.sandbox as { computer?: string } | undefined)?.computer ?? agent.defaultComputer;
    spawned.push({ task, ...(o?.computer ? { computer: o.computer } : {}) });
    await store.transition(task.id, "assigned");
    await store.transition(task.id, "in_progress");
    await runStore.upsertRun(runOn(task.id, agent.name, lands));
  });
  const ctx = {
    emitter, registry: store, runStore,
    config: { project: "p", teams: [], settings: { maxRetries: 2, logLevel: "quiet", computers: opts.computers, ...(opts.maxConcurrency ? { maxConcurrency: opts.maxConcurrency } : {}) } },
    liveComputerSessions: () => opts.sessions ?? [],
  };
  const engine = new OrchestratorEngine({
    ctx: ctx as never,
    taskManager: {} as never,
    agentManager: { getAgents: async () => [...agents.values()], findAgent: async (n: string) => agents.get(n) } as never,
    missionExecutor: {
      cleanupCompletedGroups: async () => {}, getQualityGates: () => [], getCheckpoints: () => [], getDelays: () => [],
      restoreCheckpointDefinitions: async () => [], getActiveCheckpoints: () => [], getActiveDelays: () => [],
    } as never,
    taskRunner: {
      collectResults: async () => {}, enforceHealthChecks: async () => {}, spawnForTask,
      syncProcessesFromRunStore: async () => {}, recoverOrphanedTasks: async () => 0,
    },
    assessmentOrchestrator: { handleResult: () => {}, retryOrFail: async () => {} },
  });
  const queued: Array<{ taskId: string; queue: TaskQueueReason | null }> = [];
  emitter.on("task:queued", (p) => queued.push(p));
  const add = (assignTo: string, extra: Partial<Task> = {}) =>
    store.addTask({ title: `t${++runSeq}`, description: "d", assignTo, dependsOn: [], expectations: [], metrics: [], maxRetries: 2, ...extra });
  /** A task already running on a computer (its run in the run store). */
  const running = async (assignTo: string, computer: string) => {
    const t = await add(assignTo);
    await store.transition(t.id, "assigned");
    await store.transition(t.id, "in_progress");
    await runStore.upsertRun(runOn(t.id, assignTo, computer));
    return t;
  };
  return { engine, store, runStore, spawned, spawnForTask, queued, add, running, emitter };
}

const nina = (extra: Partial<AgentConfig> = {}): AgentConfig => ({ name: "nina", maxConcurrency: 8, computers: NINA_PCS, defaultComputer: "ms-nina-01", ...extra } as AgentConfig);

describe("computer caps: config", () => {
  it("parses maxConcurrentRuns (1–100) and rejects anything else", () => {
    expect(parseComputer({ id: "pc", kind: "daytona", maxConcurrentRuns: 2 }).maxConcurrentRuns).toBe(2);
    expect(parseComputer({ id: "pc", kind: "host", maxConcurrentRuns: 3 }).maxConcurrentRuns).toBe(3);
    expect(parseComputer({ id: "pc", kind: "daytona", maxConcurrentRuns: null }).maxConcurrentRuns).toBeUndefined();
    expect(parseComputer({ id: "pc", kind: "daytona" }).maxConcurrentRuns).toBeUndefined();
    for (const bad of [0, -1, 1.5, 101, "2"]) {
      expect(() => parseComputer({ id: "pc", kind: "daytona", maxConcurrentRuns: bad })).toThrow(/maxConcurrentRuns must be a whole number from 1 to 100/);
    }
  });
});

describe("computer caps: load and pick (pure)", () => {
  it("counts runs and live sessions per computer across agents, a task's session once with its run", () => {
    const loads = computerLoads(
      [runOn("a", "nina", "ms-nina-01"), runOn("b", "bruno", "ms-nina-01"), runOn("c", "nina", undefined)],
      [{ computerId: "ms-nina-01", agent: "nina", taskId: "a" }, { computerId: "ms-nina-01", agent: "bruno" }, { computerId: "ms-nina-02", agent: "nina" }],
    );
    expect(loads.get("ms-nina-01")).toEqual({ running: 3, byAgent: { nina: 1, bruno: 2 } });
    expect(loads.get("ms-nina-02")).toEqual({ running: 1, byAgent: { nina: 1 } });
    expect(sessionKeyTaskId("task:t-1")).toBe("t-1");
    expect(sessionKeyTaskId("cli:task:t-2")).toBe("t-2");
    expect(sessionKeyTaskId("chat:nina:s-1")).toBeUndefined();
  });

  it("targets: pinned task / mission computer, the pool of capped computers, nothing for an uncapped default or an ephemeral run", () => {
    const pcs = NINA_PCS.map((id) => pc(id, 2));
    expect(taskComputerTarget({ task: { computer: "ms-nina-03" } }, nina(), pcs)).toEqual({ kind: "pinned", computer: "ms-nina-03" });
    expect(taskComputerTarget({ mission: { computer: "ms-nina-02" } }, nina(), pcs)).toEqual({ kind: "pinned", computer: "ms-nina-02" });
    expect(taskComputerTarget({ task: { computer: "ephemeral" } }, nina(), pcs)).toEqual({ kind: "free" });
    expect(taskComputerTarget({}, nina(), pcs)).toEqual({ kind: "pool", computers: NINA_PCS });
    // the default's cap only: it is pinned there
    expect(taskComputerTarget({}, nina({ computers: [] }), pcs)).toEqual({ kind: "pinned", computer: "ms-nina-01" });
    // an uncapped default always has room: unchanged behaviour
    expect(taskComputerTarget({}, nina(), [pc("ms-nina-01"), ...NINA_PCS.slice(1).map((id) => pc(id, 2))])).toEqual({ kind: "free" });
    // no caps anywhere
    expect(taskComputerTarget({}, nina(), NINA_PCS.map((id) => pc(id)))).toEqual({ kind: "free" });
  });

  it("picks the least loaded computer with a free slot (ties: the default, then list order)", () => {
    const pcs = NINA_PCS.map((id) => pc(id, 2));
    const target = { kind: "pool" as const, computers: NINA_PCS };
    const load = (counts: number[]) => new Map(counts.map((n, i) => [NINA_PCS[i]!, { running: n, byAgent: { nina: n } }]));
    expect(pickComputer(target, load([0, 0, 0, 0]), pcs)).toEqual({ ok: true, computer: "ms-nina-01" });
    expect(pickComputer(target, load([2, 1, 0, 1]), pcs)).toEqual({ ok: true, computer: "ms-nina-03" });
    expect(pickComputer(target, load([2, 1, 2, 1]), pcs)).toEqual({ ok: true, computer: "ms-nina-02" });
    const full = pickComputer(target, load([2, 2, 2, 2]), pcs);
    expect(full.ok).toBe(false);
    expect(computerQueueReason("nina", (full as { full: never[] }).full, "now").message).toBe(
      "Queued: all of nina's computers are full (ms-nina-01 2/2, ms-nina-02 2/2, ms-nina-03 2/2, ms-nina-04 2/2)");
  });

  it("reads the mission document's sandbox levels", () => {
    const mission = { data: JSON.stringify({ sandbox: { computer: "ms-nina-02" }, tasks: [{ title: "x", sandbox: { computer: "ms-nina-04" } }] }) };
    expect(taskSandboxLevels({ title: "x" }, mission)).toEqual({ task: { computer: "ms-nina-04" }, mission: { computer: "ms-nina-02" } });
    expect(taskSandboxLevels({ title: "y", sandbox: { computer: "ms-nina-03" } }, mission)).toEqual({ task: { computer: "ms-nina-03" }, mission: { computer: "ms-nina-02" } });
  });
});

describe("why a task waits: REST and MCP", () => {
  const reason = computerQueueReason("nina", [{ id: "ms-nina-01", running: 2, max: 2 }], "2026-12-01T10:00:00.000Z");
  const tasks = [
    { id: "t-1", title: "Scrape", description: "", status: "pending", assignTo: "nina", retries: 0, createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z" },
    { id: "t-2", title: "Done", description: "", status: "done", assignTo: "nina", retries: 0, createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z" },
  ];

  it("GET /tasks and /tasks/:id carry `queue` on a pending task that waits for a slot (full and slim rows, the list's ETag follows it)", async () => {
    const { taskRoutes } = await import("@polpo-ai/server");
    let current: TaskQueueReason | undefined = reason;
    const app = taskRoutes((() => ({
      taskStore: { getAllTasks: async () => tasks, getTask: async (id: string) => tasks.find((t) => t.id === id) },
      getTaskQueueReason: (id: string) => (id === "t-1" || id === "t-2" ? current : undefined),
    })) as never);
    const one = (await (await app.request("/t-1")).json()).data;
    expect(one.queue).toMatchObject({ reason: "computer", computer: "ms-nina-01", running: 2, max: 2, message: "Queued: computer ms-nina-01 is full (2/2)" });
    // only pending tasks wait
    expect((await (await app.request("/t-2")).json()).data.queue).toBeUndefined();
    const list = await app.request("/?slim=true");
    const rows = (await list.json()).data;
    expect(rows.find((t: { id: string }) => t.id === "t-1").queue.reason).toBe("computer");
    expect(rows.find((t: { id: string }) => t.id === "t-2").queue).toBeUndefined();
    const etag = list.headers.get("etag");
    current = undefined;
    const after = await app.request("/?slim=true", { headers: etag ? { "if-none-match": etag } : {} });
    expect(after.status).toBe(200);
    expect((await after.json()).data.find((t: { id: string }) => t.id === "t-1").queue).toBeUndefined();
  });

  it("MCP task lines say why it waits", async () => {
    const { taskLine, queueText } = await import("../server/mcp-server/tasks.js");
    const row = { ...tasks[0]!, queue: reason } as never;
    expect(queueText(row)).toBe("queued: computer ms-nina-01 is full (2/2) since 2026-12-01T10:00:00.000Z");
    expect(taskLine(row)).toContain("· queued: computer ms-nina-01 is full (2/2)");
    expect(queueText({ ...tasks[1]!, queue: reason } as never)).toBe("");
  });
});

describe("computer caps: the scheduler", () => {
  it("spreads an agent's tasks over its capped computers, least loaded first, until every computer is full", async () => {
    const s = setup({ computers: NINA_PCS.map((id) => pc(id, 2)), agents: [nina()] });
    for (let i = 0; i < 10; i++) await s.add("nina");

    await s.engine.tick();

    // 8 = 4 computers × 2 (the agent's cap is 8 too); spread one by one over the least loaded
    expect(s.spawned.map((x) => x.computer)).toEqual([
      "ms-nina-01", "ms-nina-02", "ms-nina-03", "ms-nina-04", "ms-nina-01", "ms-nina-02", "ms-nina-03", "ms-nina-04",
    ]);
    const waiting = [...s.engine.getQueueReasons().values()];
    expect(waiting).toHaveLength(2);
    // the agent's cap (8/8) is reached first: it is the reason
    expect(waiting[0]).toMatchObject({ reason: "agent", agent: "nina", running: 8, max: 8 });
    expect(waiting[0]!.message).toBe("Queued: agent nina is at its limit (8/8 running)");
  });

  it("the computer's cap holds a task even when its agent has free slots", async () => {
    const s = setup({ computers: NINA_PCS.map((id) => pc(id, 2)), agents: [nina({ maxConcurrency: 20 })] });
    for (let i = 0; i < 10; i++) await s.add("nina");

    await s.engine.tick();

    expect(s.spawned).toHaveLength(8);
    const [first] = [...s.engine.getQueueReasons().values()];
    expect(first).toMatchObject({ reason: "computer", agent: "nina", running: 2, max: 2 });
    expect(first!.computers).toHaveLength(4);
  });

  it("the agent's cap holds a task even when its computer has room", async () => {
    const s = setup({ computers: [pc("ms-nina-01", 5)], agents: [nina({ maxConcurrency: 2, computers: [] })] });
    for (let i = 0; i < 3; i++) await s.add("nina");

    await s.engine.tick();

    expect(s.spawned).toHaveLength(2);
    expect([...s.engine.getQueueReasons().values()][0]).toMatchObject({ reason: "agent", running: 2, max: 2 });
  });

  it("two agents sharing a computer share its cap", async () => {
    const bruno = { name: "bruno", maxConcurrency: 4, computers: ["ms-nina-01"], defaultComputer: "ms-nina-01" } as AgentConfig;
    const s = setup({ computers: [pc("ms-nina-01", 2)], agents: [nina({ computers: [] }), bruno] });
    await s.running("nina", "ms-nina-01");
    const t = await s.add("bruno");
    const u = await s.add("bruno");

    await s.engine.tick();

    // nina's run + one of bruno's fill ms-nina-01 (2/2): bruno's other task waits for the computer
    expect(s.spawned.map((x) => x.task.id)).toEqual([t.id]);
    const reason = s.engine.getQueueReason(u.id);
    expect(reason).toMatchObject({ reason: "computer", agent: "bruno", computer: "ms-nina-01", running: 2, max: 2 });
    expect(reason!.message).toBe("Queued: computer ms-nina-01 is full (2/2)");
  });

  it("a live chat session on the computer takes a slot", async () => {
    const s = setup({ computers: [pc("ms-nina-01", 1)], agents: [nina({ computers: [] })], sessions: [{ computerId: "ms-nina-01", agent: "bruno" }] });
    const t = await s.add("nina");

    await s.engine.tick();

    expect(s.spawned).toHaveLength(0);
    expect(s.engine.getQueueReason(t.id)).toMatchObject({ reason: "computer", computer: "ms-nina-01", running: 1, max: 1 });
  });

  it("a task pinned to a full computer waits, even when the agent's other computers have room", async () => {
    const s = setup({ computers: NINA_PCS.map((id) => pc(id, 2)), agents: [nina()] });
    await s.running("nina", "ms-nina-03");
    await s.running("nina", "ms-nina-03");
    const pinned = await s.add("nina", { sandbox: { computer: "ms-nina-03" } } as Partial<Task>);
    const free = await s.add("nina");

    await s.engine.tick();

    expect(s.spawned.map((x) => x.task.id)).toEqual([free.id]);
    // the unpinned one went to the least loaded (the default first on a tie)
    expect(s.spawned[0]!.computer).toBe("ms-nina-01");
    expect(s.engine.getQueueReason(pinned.id)).toMatchObject({ reason: "computer", computer: "ms-nina-03", running: 2, max: 2 });
    expect(s.engine.getQueueReason(pinned.id)!.computers).toBeUndefined();
  });

  it("a task pinned by its mission waits for that computer", async () => {
    const s = setup({ computers: NINA_PCS.map((id) => pc(id, 1)), agents: [nina()] });
    await s.running("nina", "ms-nina-02");
    s.store.missions.set("m1", { id: "m1", name: "zona-01", data: JSON.stringify({ sandbox: { computer: "ms-nina-02" }, tasks: [] }), status: "active", createdAt: "", updatedAt: "" } as Mission);
    const t = await s.add("nina", { group: "zona-01", missionId: "m1" });

    await s.engine.tick();

    expect(s.spawned).toHaveLength(0);
    expect(s.engine.getQueueReason(t.id)).toMatchObject({ reason: "computer", computer: "ms-nina-02" });
  });

  it("picks the least loaded computer with room, counting the other agents' runs", async () => {
    const bruno = { name: "bruno", maxConcurrency: 4, computers: ["ms-nina-01", "ms-nina-02"], defaultComputer: "ms-nina-01" } as AgentConfig;
    const s = setup({ computers: NINA_PCS.map((id) => pc(id, 3)), agents: [nina(), bruno] });
    await s.running("bruno", "ms-nina-01");
    await s.running("bruno", "ms-nina-01");
    await s.running("bruno", "ms-nina-02");
    await s.running("nina", "ms-nina-04");
    await s.add("nina");
    await s.add("nina");

    await s.engine.tick();

    // ms-nina-03 is empty, then ms-nina-02 / ms-nina-03 / ms-nina-04 have 1 each: the earliest in nina's list
    expect(s.spawned.map((x) => x.computer)).toEqual(["ms-nina-03", "ms-nina-02"]);
  });

  it("no computer cap anywhere: unchanged (no pick, no computer reason)", async () => {
    const s = setup({ computers: NINA_PCS.map((id) => pc(id)), agents: [nina({ maxConcurrency: 2 })] });
    for (let i = 0; i < 3; i++) await s.add("nina");

    await s.engine.tick();

    expect(s.spawned).toHaveLength(2);
    expect(s.spawnForTask.mock.calls.every((c) => c[1] === undefined)).toBe(true);
    expect([...s.engine.getQueueReasons().values()].map((r) => r.reason)).toEqual(["agent"]);
  });

  it("external agents: never launched, never counted against a computer's cap; they wait for an outside worker", async () => {
    const outside = { name: "outside", engine: "external", computers: ["ms-nina-01"], defaultComputer: "ms-nina-01" } as AgentConfig;
    const s = setup({ computers: [pc("ms-nina-01", 1)], agents: [nina({ computers: [] }), outside] });
    // a claimed external task (in progress, no Polpo run) takes no slot of the shared computer
    const claimed = await s.add("outside");
    await s.store.transition(claimed.id, "assigned");
    await s.store.transition(claimed.id, "in_progress");
    const ext = await s.add("outside");
    const own = await s.add("nina");

    await s.engine.tick();

    expect(s.spawned.map((x) => x.task.id)).toEqual([own.id]);
    expect(s.engine.getQueueReason(own.id)).toBeUndefined();
    expect(s.engine.getQueueReason(ext.id)).toMatchObject({ reason: "external", agent: "outside", running: 0, max: 0 });
    expect(s.engine.getQueueReason(ext.id)!.message).toMatch(/external worker/);
    expect([...s.engine.getQueueReasons().values()].map((r) => r.reason)).toEqual(["external"]);
  });

  it("announces a queue reason when it appears and when it goes (task:queued)", async () => {
    const s = setup({ computers: [pc("ms-nina-01", 1)], agents: [nina({ computers: [] })] });
    const busy = await s.running("nina", "ms-nina-01");
    const t = await s.add("nina");

    await s.engine.tick();
    await s.engine.tick();
    expect(s.queued).toEqual([{ taskId: t.id, queue: expect.objectContaining({ reason: "computer", computer: "ms-nina-01" }) }]);
    const since = s.engine.getQueueReason(t.id)!.since;

    // the busy run ends: the slot frees, the task starts and its reason goes
    const run = await s.runStore.getRunByTaskId(busy.id);
    await s.runStore.completeRun(run!.id, "completed", { exitCode: 0, stdout: "", stderr: "", duration: 1 });
    await s.engine.tick();
    expect(s.spawned.map((x) => x.task.id)).toEqual([t.id]);
    expect(s.queued.at(-1)).toEqual({ taskId: t.id, queue: null });
    expect(s.engine.getQueueReason(t.id)).toBeUndefined();
    expect(since).toBeTruthy();
  });
});

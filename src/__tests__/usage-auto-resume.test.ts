/**
 * Subscription usage at run time: the automatic resume of paused tasks (one timer, the check first),
 * the usage service (reading, run reports, rules fired once per window cycle, the gate before a
 * run, the auto-resume check) and the task runner's gate (pause / switch profile / run).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskRunner, buildEngineCatalog, type AgentConfig, type SubscriptionGateDecision, type Task } from "@polpo-ai/core";
import { AutoResumeScheduler } from "../core/auto-resume.js";
import { SubscriptionUsageService } from "../usage/service.js";
import { TypedEmitter } from "../core/events.js";

const paused = (id: string, autoResume?: NonNullable<Task["pause"]>["autoResume"]): Task => ({
  id, title: id, description: "", assignTo: "a", status: "paused", dependsOn: [], expectations: [], metrics: [], retries: 0, maxRetries: 2,
  createdAt: "", updatedAt: "", pause: { at: "2026-12-04T08:00:00.000Z", from: "pending", ...(autoResume ? { autoResume } : {}) },
} as unknown as Task);

describe("AutoResumeScheduler", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-04T08:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it("one timer to the earliest due task; at the time it resumes it (no check)", async () => {
    const tasks = [paused("t1", { at: "2026-12-04T10:00:00.000Z" }), paused("t2", { at: "2026-12-04T09:00:00.000Z" }), paused("t3")];
    const resumed: string[] = [];
    const s = new AutoResumeScheduler({
      tasks: async () => tasks, savePause: async () => undefined,
      resume: async (id) => { resumed.push(id); const t = tasks.find((x) => x.id === id)!; t.status = "pending"; },
    });
    await s.refresh();
    expect(new Date(s.nextDueAt!).toISOString()).toBe("2026-12-04T09:00:00.000Z");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(resumed).toEqual(["t2"]);
    expect(new Date(s.nextDueAt!).toISOString()).toBe("2026-12-04T10:00:00.000Z");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(resumed).toEqual(["t2", "t1"]);
    expect(s.nextDueAt).toBeUndefined();
    s.stop();
  });

  it("with a check still over the threshold: moved to the next reset, not resumed; under it: resumed", async () => {
    const check = { kind: "usage" as const, account: "cli:a", window: "week", threshold: 95 };
    const t = paused("t1", { at: "2026-12-04T09:00:00.000Z", check });
    let over = true;
    const resumed: string[] = [];
    const s = new AutoResumeScheduler({
      tasks: async () => [t],
      savePause: async (_id, pause) => { t.pause = pause; },
      resume: async (id) => { resumed.push(id); t.status = "pending"; },
      check: async () => (over ? { resume: false, nextAt: "2026-12-05T09:00:00.000Z", reason: "still 97%" } : { resume: true, message: "back under" }),
    });
    await s.refresh();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(resumed).toEqual([]);
    expect(t.pause!.autoResume).toMatchObject({ at: "2026-12-05T09:00:00.000Z", attempts: 1, check });
    over = false;
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(resumed).toEqual(["t1"]);
    s.stop();
  });

  it("a task resumed by hand meanwhile is skipped", async () => {
    const t = paused("t1", { at: "2026-12-04T08:30:00.000Z" });
    const resume = vi.fn(async () => undefined);
    const s = new AutoResumeScheduler({ tasks: async () => [t], savePause: async () => undefined, resume });
    await s.refresh();
    t.status = "pending";
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(resume).not.toHaveBeenCalled();
    s.stop();
  });
});

// ── the usage service ─────────────────────────────────────────────────

const CLAUDE_OUT = (week: number) => JSON.stringify({ result: `Current session: 10% used · resets Dec 4, 12:40pm (UTC)\nCurrent week (all models): ${week}% used · resets Dec 5, 3pm (UTC)`, credential_expires_at: "2026-12-24T04:55:12.289Z" });

function service(o: { week: () => number; settings?: Record<string, unknown>; tasks?: Task[]; agents?: AgentConfig[]; now?: () => number; down?: () => boolean; out?: () => string }) {
  const dir = mkdtempSync(join(tmpdir(), "polpo-usage-"));
  const events: Array<[string, Record<string, unknown>]> = [];
  const paused: Array<[string, unknown]> = [];
  let settings: Record<string, unknown> = {
    harnesses: { cli: { accounts: [{ id: "claude-max-01", cli: "claude", computer: "fy-cmax-01", configDir: "~/.polpo-cli/claude/claude-max-01", owner: "instance" }] } },
    ...(o.settings ?? {}),
  };
  const commands: string[] = [];
  const agents = o.agents ?? [{ name: "claudio", role: "x", engine: { type: "cli", cli: "claude", account: "claude-max-01" } } as unknown as AgentConfig];
  const svc = new SubscriptionUsageService({
    polpoDir: () => dir,
    settings: () => settings as never,
    agents: async () => agents,
    tasks: async () => o.tasks ?? [],
    catalog: async (agent) => buildEngineCatalog({ settings: settings as never, agents: agent ? [agent] : agents }),
    onComputer: async (_id, command) => { if (o.down?.()) return undefined; commands.push(command); return { exitCode: 0, stdout: o.out ? o.out() : CLAUDE_OUT(o.week()), stderr: "" }; },
    hostEnv: () => ({}),
    remotePrefix: () => "export CLAUDE_CONFIG_DIR=x; ",
    saveSettings: async (v) => { settings = { ...settings, subscriptionUsage: v }; },
    emit: (e, p) => events.push([e, p]),
    pauseTask: async (id, opts) => { paused.push([id, opts]); },
    now: o.now ?? (() => Date.parse("2026-12-04T08:00:00.000Z")),
  });
  return { svc, events, paused, commands, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("SubscriptionUsageService", () => {
  it("reads a CLI account on its computer with claude -p /usage, keeps it, announces it", async () => {
    const s = service({ week: () => 40 });
    const u = await s.svc.refresh("cli:claude-max-01");
    expect(s.commands[0]).toContain("claude -p /usage --output-format json");
    expect(u.windows.find((w) => w.id === "week")!.usedPercent).toBe(40);
    const list = await s.svc.list();
    expect(list[0]).toMatchObject({ account: "cli:claude-max-01", kind: "cli", agents: ["claudio"], defaultRules: true, highest: { id: "week", usedPercent: 40 } });
    expect(s.events.some(([e]) => e === "usage:updated")).toBe(true);
    s.cleanup();
  });

  it("default rules notify once per window cycle (85%), never pause", async () => {
    let week = 90;
    const s = service({ week: () => week });
    await s.svc.refresh("cli:claude-max-01");
    await s.svc.refresh("cli:claude-max-01");
    await new Promise((r) => setTimeout(r, 10));
    const fired = s.events.filter(([e]) => e === "usage:threshold");
    expect(fired).toHaveLength(1);
    expect(fired[0]![1]).toMatchObject({ threshold: 85, action: "notify", defaults: true, usedPercent: 90 });
    week = 100;
    await s.svc.refresh("cli:claude-max-01");
    await new Promise((r) => setTimeout(r, 10));
    expect(s.events.filter(([e]) => e === "usage:threshold").map(([, p]) => p.threshold)).toEqual([85, 100]);
    const agent = { name: "claudio", role: "x", engine: { type: "cli", cli: "claude", account: "claude-max-01" } } as unknown as AgentConfig;
    expect((await s.svc.gate({ task: {} as Task, agent })).action).toBe("run");
    s.cleanup();
  });

  it("the gate: a pause rule reached pauses with the reason, the window and auto-resume; under it, the run goes on", async () => {
    let week = 97;
    const s = service({ week: () => week });
    await s.svc.setRules("cli:claude-max-01", [{ threshold: 95, window: "week", action: "pause-new", autoResume: true }]);
    const agent = { name: "claudio", role: "x", engine: { type: "cli", cli: "claude", account: "claude-max-01" } } as unknown as AgentConfig;
    const d = await s.svc.gate({ task: {} as Task, agent }) as Extract<SubscriptionGateDecision, { action: "pause" }>;
    expect(d).toMatchObject({ action: "pause", account: "cli:claude-max-01", window: "week", usedPercent: 97, threshold: 95, autoResume: true, resetsAt: "2026-12-05T15:00:00.000Z" });
    expect(d.reason).toMatch(/97% \(rule 95%: pause new tasks\)/);
    // the auto-resume check: still over → next reset; under → resume
    expect(await s.svc.autoResumeCheck({ account: "cli:claude-max-01", window: "week", threshold: 95 })).toMatchObject({ resume: false, nextAt: "2026-12-05T15:00:00.000Z" });
    week = 20;
    expect(await s.svc.autoResumeCheck({ account: "cli:claude-max-01", window: "week", threshold: 95 })).toMatchObject({ resume: true });
    expect((await s.svc.gate({ task: {} as Task, agent })).action).toBe("run");
    // a profile switch
    await expect(s.svc.setRules("cli:claude-max-01", [{ threshold: 10, action: "switch-profile", profileId: "nope" }])).rejects.toThrow(/Unknown engine profile/);
    s.cleanup();
  });

  it("a computer that is not running keeps its last reading: once the window has reset, the gate runs and the auto-resume resumes", async () => {
    // Claude Code's reset dates are read against the real clock: the reading resets two days from now
    let now = Date.now();
    const reset = new Date(now + 2 * 86_400_000);
    const month = reset.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    const out = () => JSON.stringify({ result: `Current session: 10% used · resets ${month} ${reset.getUTCDate()}, 3pm (UTC)\nCurrent week (all models): 99% used · resets ${month} ${reset.getUTCDate()}, 3pm (UTC)` });
    let down = false;
    const s = service({
      week: () => 99, now: () => now, down: () => down, out,
      settings: { subscriptionUsage: { accounts: { "cli:claude-max-01": { rules: [{ threshold: 95, window: "any", action: "pause-new", autoResume: true }] } } } },
    });
    const agent = { name: "claudio", role: "x", engine: { type: "cli", cli: "claude", account: "claude-max-01" } } as unknown as AgentConfig;
    expect((await s.svc.gate({ task: {} as Task, agent })).action).toBe("pause");
    // when the week window resets, as Claude Code's reading says (its date is read against the real clock)
    const weekReset = Date.parse((await s.svc.refresh("cli:claude-max-01")).windows.find((w) => w.id === "week")!.resetsAt!);
    // the computer hibernates: its usage cannot be read again, the 99% reading is kept
    down = true;
    expect(await s.svc.autoResumeCheck({ account: "cli:claude-max-01", window: "week", threshold: 95 })).toMatchObject({ resume: false });
    expect((await s.svc.gate({ task: {} as Task, agent })).action).toBe("pause");
    // past the week window's reset: the saved reading has reset
    now = weekReset + 30 * 60_000;
    expect(await s.svc.autoResumeCheck({ account: "cli:claude-max-01", window: "week", threshold: 95 })).toMatchObject({ resume: true });
    expect((await s.svc.gate({ task: {} as Task, agent })).action).toBe("run");
    s.cleanup();
  });

  it("pause-running pauses the account's running tasks once, with the usage and its check", async () => {
    const running = { id: "t9", assignTo: "claudio", status: "in_progress" } as unknown as Task;
    const s = service({ week: () => 99, tasks: [running] });
    await s.svc.setRules("cli:claude-max-01", [{ threshold: 98, action: "pause-running", autoResume: true }]);
    await s.svc.refresh("cli:claude-max-01");
    await new Promise((r) => setTimeout(r, 20));
    expect(s.paused).toHaveLength(1);
    expect(s.paused[0]![0]).toBe("t9");
    expect(s.paused[0]![1]).toMatchObject({ by: "Polpo", usage: { account: "cli:claude-max-01", window: "week", threshold: 98 }, autoResume: { check: { account: "cli:claude-max-01", window: "week", threshold: 98 } } });
    s.cleanup();
  });

  it("a run's report (free) is merged and kept", async () => {
    const s = service({ week: () => 10 });
    await s.svc.refresh("cli:claude-max-01");
    s.svc.report("cli:claude-max-01", { account: "cli:claude-max-01", windows: [{ id: "week", label: "Week", usedPercent: 33 }], status: "allowed", readAt: "2026-12-04T08:05:00.000Z", source: "run" });
    const a = await s.svc.get("cli:claude-max-01");
    expect(a.usage!.windows.find((w) => w.id === "week")!.usedPercent).toBe(33);
    expect(a.usage!.windows.find((w) => w.id === "five_hour")!.usedPercent).toBe(10);
    expect(a.usage!.source).toBe("run");
    s.cleanup();
  });
});

// ── the task runner's gate ────────────────────────────────────────────

describe("task runner: the subscription gate", () => {
  const agent = { name: "nina", role: "Builder", engine: { harness: "claude-code" } } as unknown as AgentConfig;
  function runner(task: any, gate: (x: any) => Promise<SubscriptionGateDecision | undefined>) {
    const spawned: any[] = [];
    const events: any[] = [];
    const emitter = new TypedEmitter();
    emitter.on("task:paused", (e: any) => events.push(e));
    const settings = {
      harnesses: { enabled: ["claude-code"], "claude-code": { auth: "api-key", credentialRef: { owner: "o", service: "anthropic" } } },
      gateways: [{ id: "anthropic", kind: "provider-api", provider: "anthropic", credentialRef: { owner: "o", service: "anthropic" } }],
      engineProfiles: [{ id: "sonnet", harness: "claude-code", gateway: "anthropic", model: "claude-sonnet-4-5" }, { id: "opus", harness: "claude-code", gateway: "anthropic", model: "claude-opus-4-6" }],
    };
    const ctx = {
      emitter, polpoDir: "/tmp/polpo-test", agentWorkDir: "/tmp/polpo-test/work",
      config: { project: "p", settings },
      hooks: { runBeforeSync: () => ({ cancelled: false }) },
      agentStore: { getAgent: async () => agent, getAgents: async () => [agent] },
      memoryStore: { get: async () => "" },
      sandboxProviders: () => new Set(["local"]),
      spawner: { spawn: async (cfg: any) => { spawned.push(cfg); return { pid: 1, configPath: "/tmp/c.json" }; }, isAlive: () => true, kill: () => {} },
      runStore: { upsertRun: async () => {}, getActiveRuns: async () => [], getTerminalRuns: async () => [], deleteRun: async () => {} },
      taskControlStore: { listDirections: async () => [] },
      subscriptionGate: gate,
      registry: {
        transition: async (_id: string, to: string) => { task.status = to; },
        unsafeSetStatus: async (_id: string, to: string) => { task.status = to; },
        updateTask: async (_id: string, patch: any) => { Object.assign(task, patch); return task; },
        getTask: async () => task, getAllTasks: async () => [task], setState: async () => {},
      },
    } as never;
    return { runner: new TaskRunner(ctx), spawned, events };
  }
  const task = (extra: Record<string, unknown> = {}) => ({ id: "t1", title: "Build", description: "x", assignTo: "nina", status: "pending", phase: "execution", dependsOn: [], engineOverride: { profile: "sonnet" }, ...extra }) as any;

  it("pause: the task is paused before any run, with pause.usage and its automatic resume", async () => {
    const t = task();
    const r = runner(t, async () => ({
      action: "pause", account: "cli:claude-max-01", window: "week", windowLabel: "Week", usedPercent: 97, threshold: 95,
      resetsAt: "2099-01-01T00:00:00.000Z", autoResume: true, reason: "over",
    }));
    await r.runner.spawnForTask(t);
    expect(r.spawned).toHaveLength(0);
    expect(t.status).toBe("paused");
    expect(t.pause).toMatchObject({ by: "Polpo", reason: "over", usage: { account: "cli:claude-max-01", window: "week", usedPercent: 97, threshold: 95 }, autoResume: { at: "2099-01-01T00:00:00.000Z", check: { kind: "usage", account: "cli:claude-max-01", window: "week", threshold: 95 } } });
    expect(r.events).toHaveLength(1);
  });

  it("switch-profile: this run uses the other profile; run: nothing changes", async () => {
    const t = task();
    const r = runner(t, async () => ({ action: "switch-profile", account: "cli:x", profileId: "opus", reason: "x at 99%" }));
    await r.runner.spawnForTask(t);
    expect(r.spawned).toHaveLength(1);
    expect(r.spawned[0].agent.engine).toMatchObject({ harness: "claude-code", model: "claude-opus-4-6" });
    const t2 = task();
    const r2 = runner(t2, async () => ({ action: "run" }));
    await r2.runner.spawnForTask(t2);
    expect(r2.spawned[0].agent.engine).toMatchObject({ model: "claude-sonnet-4-5" });
  });
});

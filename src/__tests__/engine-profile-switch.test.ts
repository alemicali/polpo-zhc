/**
 * An engine profile's safety switch end to end on a running orchestrator: a task whose agent runs on
 * a disabled profile is paused before any run (with the reason, no retry spent, not rerouted), stays
 * paused across ticks, and resumes (then runs) when the profile is enabled again through the engine
 * configuration service (the one REST, MCP and Polpo's chat share). Plus the notifier.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "../core/orchestrator.js";
import { EngineConfigService } from "../server/engine-config.js";
import { FileEngineChangeStore } from "../stores/engine-change-store.js";
import { EngineProfileSwitchNotifier } from "../core/engine-profile-notify.js";
import { InMemoryRunStore, InMemoryTaskControlStore, InMemoryTaskStore, createTestAgent } from "./fixtures.js";

const WORK_DIR = "/tmp/polpo-test-engine-profile-switch";

describe("a disabled engine profile pauses its tasks; enabling it resumes them", () => {
  let orchestrator: Orchestrator;
  let store: InMemoryTaskStore;
  let spawned: string[];
  let changesDir: string;

  beforeEach(async () => {
    store = new InMemoryTaskStore();
    spawned = [];
    changesDir = mkdtempSync(join(tmpdir(), "polpo-engine-switch-"));
    orchestrator = new Orchestrator({
      workDir: WORK_DIR,
      store,
      runStore: new InMemoryRunStore(),
      taskControlStore: new InMemoryTaskControlStore(),
      spawner: {
        spawn: async (config: { taskId: string }) => { spawned.push(config.taskId); return { pid: 999_999, configPath: "/tmp/run.json" }; },
        isAlive: () => true,
        kill: () => {},
      } as never,
      assessFn: async () => ({ passed: true, checks: [], metrics: [], timestamp: new Date().toISOString() }),
    });
    await orchestrator.initInteractive("test-project", { name: "team", agents: [createTestAgent({ name: "agent-1", engineProfile: "safe" } as never)] });
    orchestrator.getConfig()!.settings.engineProfiles = [{ id: "safe", label: "Safe", harness: "polpo", enabled: false }] as never;
  });

  afterEach(() => {
    if (existsSync(WORK_DIR)) rmSync(WORK_DIR, { recursive: true, force: true });
    rmSync(changesDir, { recursive: true, force: true });
  });

  function service(): EngineConfigService {
    const o = orchestrator;
    return new EngineConfigService({
      settings: () => o.getConfig()?.settings,
      catalog: () => o.engineCatalog(),
      saveSettingsKey: async (key, value) => { (o.getConfig()!.settings as Record<string, unknown>)[key] = structuredClone(value); },
      changes: new FileEngineChangeStore(() => changesDir),
      agents: () => o.getAgents(),
      missions: () => o.getAllMissions(),
      tasks: () => o.getStore().getAllTasks(),
      vault: () => undefined,
      emit: (event, payload) => o.emit(event, payload as never),
      resumePausedFor: (id) => o.resumeTasksPausedForEngineProfile(id),
    });
  }

  it("paused with the reason (no run, no retry, no other engine); enabled again it resumes and runs", async () => {
    const paused: Array<{ taskId: string; reason?: string; pausedBy?: string }> = [];
    const resumed: string[] = [];
    const changed: Array<{ action: string; resumed?: number }> = [];
    orchestrator.on("task:paused", (e) => paused.push(e));
    orchestrator.on("task:resumed", (e) => resumed.push(e.taskId));
    orchestrator.on("engine:changed", (e) => changed.push(e));

    const task = await orchestrator.addTask({ title: "Write", description: "Write it", assignTo: "agent-1" });
    await orchestrator.tick();
    await new Promise((r) => setTimeout(r, 20));
    let t = (await store.getTask(task.id))!;
    expect(t.status).toBe("paused");
    expect(t.pause).toMatchObject({ by: "Polpo", from: "pending", engineProfile: { id: "safe" } });
    expect(t.pause!.reason).toMatch(/Engine profile "safe" is disabled/);
    expect(t.retries).toBe(0);
    expect(spawned).toEqual([]);
    expect(paused).toEqual([expect.objectContaining({ taskId: task.id, pausedBy: "Polpo" })]);

    // ticks leave it paused; the view counts it
    for (let i = 0; i < 3; i++) await orchestrator.tick();
    expect((await store.getTask(task.id))!.status).toBe("paused");
    const svc = service();
    expect(await svc.getProfile("safe")).toMatchObject({ enabled: false, pausedTasks: 1, usage: { agents: ["agent-1"] } });

    const r = await svc.setProfileEnabled("safe", true, { by: "person:anna@acme.com" });
    expect(r.resumed).toEqual([task.id]);
    expect(resumed).toEqual([task.id]);
    expect(changed.at(-1)).toMatchObject({ kind: "profile", id: "safe", action: "enabled", resumed: 1, by: "person:anna@acme.com" });
    t = (await store.getTask(task.id))!;
    expect(t.status).toBe("pending");
    expect(t.pause).toMatchObject({ resumedBy: "Polpo" });
    expect(svc.history({ id: "safe" })[0]).toMatchObject({ action: "enable", by: "person:anna@acme.com" });

    await orchestrator.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(spawned).toEqual([task.id]);
  });
});

describe("EngineProfileSwitchNotifier", () => {
  const router = (rules: Array<{ events: string[]; enabled?: boolean }> = []) => ({
    sent: [] as any[],
    getChannelIds: () => ["telegram", "slack", "email", "push"],
    getRules: () => rules,
    async sendDirect(o: any) { this.sent.push(o); },
  });

  it("disabled and enabled reach the first channels; other engine changes do not", async () => {
    const r = router();
    const n = new EngineProfileSwitchNotifier({ router: () => r, pageUrl: () => "https://polpo.test/config?section=engines" });
    expect(await n.handle({ kind: "profile", id: "glm", label: "GLM", action: "disabled", by: "person:anna@acme.com", inUse: { agents: 2, tasks: 3 } })).toBe(true);
    expect(r.sent.map((s) => s.channel)).toEqual(["telegram", "slack", "email"]);
    expect(r.sent[0]).toMatchObject({ severity: "warning", ruleName: "engine-profile-switch", title: "Engine profile GLM (glm) disabled: new runs on it are paused" });
    expect(r.sent[0].body).toMatch(/disabled by person:anna@acme\.com[\s\S]*not moved to another engine[\s\S]*not stopped[\s\S]*2 agent\(s\) and 3 open task\(s\)[\s\S]*https:\/\/polpo\.test\/config\?section=engines/);
    expect(await n.handle({ kind: "profile", id: "glm", action: "enabled", resumed: 3 })).toBe(true);
    expect(r.sent.at(-1)).toMatchObject({ severity: "info", title: "Engine profile glm enabled again" });
    expect(r.sent.at(-1).body).toMatch(/3 task\(s\) paused because it was disabled resumed/);
    expect(await n.handle({ kind: "profile", id: "glm", action: "updated" })).toBe(false);
    expect(await n.handle({ kind: "gateway", id: "cf", action: "created" })).toBe(false);
  });

  it("the instance's own rules on engine:changed dispatch it themselves; a failing channel is logged", async () => {
    const r = router([{ events: ["engine:*"] }]);
    expect(await new EngineProfileSwitchNotifier({ router: () => r }).handle({ kind: "profile", id: "x", action: "disabled" })).toBe(false);
    expect(r.sent).toEqual([]);
    const failing = { ...router(), sendDirect: vi.fn().mockRejectedValue(new Error("down")) };
    const log = vi.fn();
    expect(await new EngineProfileSwitchNotifier({ router: () => failing, log }).handle({ kind: "profile", id: "y", action: "disabled" })).toBe(false);
    expect(log).toHaveBeenCalledWith("warn", expect.stringMatching(/notifying on "telegram" failed: down/));
  });
});

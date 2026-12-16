/**
 * Engine profiles at run time (engine-runtime.ts, task-runner.ts): the catalog (settings + derived),
 * the cascade levels (agent.engineProfile, mission engineProfile / agentEngineProfiles, task
 * engineOverride.profile, the next run), the materialized agent config, the run's recorded snapshot,
 * preferred computers, gateway budgets (hold-new), costs by profile / gateway, and the golden check
 * that a live-like configuration with no profile runs exactly as before.
 */
import { describe, expect, it } from "vitest";
import {
  TaskRunner, breakdownCosts, buildEngineCatalog, computerContext, computerSelection, engineLevelsFor, gatewayBudgetStatus, gatewaySpendFromRuns,
  materializeRunAgent, readEngineSettings, resolveRunEngine, runCostEntries, taskEngineOverrideProblem, normalizeTaskEngineOverride,
  type AgentConfig, type EngineCatalog,
} from "@polpo-ai/core";
import { TypedEmitter } from "../core/events.js";

const harnesses = {
  enabled: ["claude-code", "codex", "opencode"],
  "claude-code": { auth: "api-key", credentialRef: { owner: "polpo-infra", service: "anthropic-api" }, model: "claude-sonnet-4-5" },
  codex: { auth: "chatgpt", credentialRef: { owner: "nina", service: "codex-chatgpt" }, model: "gpt-6.2-sol" },
  opencode: {
    auth: "gateway",
    gateway: {
      preset: "cloudflare", format: "openai-chat", baseUrl: "https://gateway.ai.cloudflare.com/v1/acc123/polpo/workers-ai/v1", authScheme: "bearer",
      credentialRef: { owner: "polpo-infra", service: "cloudflare-workers-ai" }, models: { main: "@cf/zai-org/glm-5.3" },
    },
  },
};

const gateways = [
  {
    id: "cf-workers-ai", label: "Cloudflare Workers AI", kind: "custom", format: "openai-chat", preset: "cloudflare",
    baseUrl: "https://gateway.ai.cloudflare.com/v1/acc123/polpo/workers-ai/v1", authScheme: "bearer",
    credentialRef: { owner: "polpo-infra", service: "cloudflare-workers-ai" },
    budget: { monthlyUsd: 100, levels: [{ atPercent: 50, action: "alert" }, { atPercent: 100, action: "hold-new" }] },
  },
  { id: "anthropic", label: "Anthropic API", kind: "provider-api", provider: "anthropic", credentialRef: { owner: "polpo-infra", service: "anthropic-api" } },
];
const engineProfiles = [
  { id: "nina-sol", label: "GPT-6.2 Sol (ChatGPT plan)", harness: "codex", gateway: "chatgpt-nina", model: "gpt-6.2-sol", params: { effort: "high" } },
  { id: "deepseek-flash", label: "DeepSeek Flash (Workers AI)", harness: "opencode", gateway: "cf-workers-ai", model: "@cf/deepseek/deepseek-flash", params: { loopGuardSteps: 6 }, computers: ["studio", "elsewhere"] },
  { id: "glm", harness: "opencode", gateway: "cf-workers-ai", model: "@cf/zai-org/glm-5.3" },
  { id: "claude-api", harness: "claude-code", gateway: "anthropic", model: "claude-opus-4-6", params: { effort: "max", maxBudgetUsd: 8 } },
  { id: "broken", harness: "claude-code", gateway: "cf-workers-ai" },
];

const nina: AgentConfig = {
  name: "nina", role: "Builder", skills: ["design"], computers: ["studio", "mac-mini"], browserProfile: "nina",
  engine: { harness: "claude-code", effort: "medium", maxBudgetUsd: 5 },
} as AgentConfig;
const writer: AgentConfig = { name: "writer", role: "Writer", model: "anthropic:claude-sonnet-4-5", reasoning: "low" } as AgentConfig;
const bare: AgentConfig = { name: "bare", role: "Bare" } as AgentConfig;

const settings = { harnesses, gateways, engineProfiles, computers: [{ id: "studio", name: "Studio", kind: "host" }, { id: "mac-mini", name: "Mac mini", kind: "host" }] };

function catalog(extra: Record<string, unknown> = {}, agents: AgentConfig[] = [nina, writer, bare]): EngineCatalog {
  return buildEngineCatalog({ settings: { ...settings, ...extra } as never, agents });
}

describe("catalog: settings + derived", () => {
  it("settings gateways and profiles come first; derived ones (harness settings, env) are read-only and shadowed by id", () => {
    const c = buildEngineCatalog({ settings: settings as never, agents: [nina] }, { detected: [{ name: "anthropic", source: "env", envVar: "ANTHROPIC_API_KEY" }] });
    expect(c.warnings).toEqual([]);
    expect(c.origin.gateways["cf-workers-ai"]).toBe("settings");
    expect(c.origin.gateways["chatgpt-nina"]).toBe("derived");
    expect(c.origin.gateways["env-anthropic"]).toBe("derived");
    expect(c.origin.profiles["nina-sol"]).toBe("settings");
    expect(c.origin.profiles["claude-code"]).toBe("derived");
  });

  it("invalid settings entries are dropped with a warning (inline secrets are never read)", () => {
    const r = readEngineSettings({ gateways: [{ id: "x", kind: "provider-api", provider: "openai", apiKey: "sk-123" }], engineProfiles: [{ id: "p" }] });
    expect(r.gateways).toEqual([]);
    expect(r.profiles).toEqual([]);
    expect(r.warnings.join(" ")).toMatch(/secrets never go in a gateway/);
    expect(r.warnings.join(" ")).toMatch(/harness is required/);
  });
});

describe("golden: no profile in the cascade runs exactly as before", () => {
  const c = catalog();
  for (const a of [nina, writer, bare]) {
    it(`agent ${a.name}: not profile-driven, the same agent object, a snapshot recorded`, () => {
      const r = resolveRunEngine({ catalog: c, agent: a });
      expect(r.profileDriven).toBe(false);
      expect(r.agent).toBe(a);
      expect(r.problem).toBeUndefined();
      expect(r.snapshot.trace.length).toBeGreaterThan(0);
    });
  }
  it("a task override with effort / model only stays on the legacy path", () => {
    const r = resolveRunEngine({ catalog: c, agent: nina, task: { engineOverride: { effort: "high" } } });
    expect(r.profileDriven).toBe(false);
    expect(r.agent).toBe(nina);
    expect(r.resolved.params.effort).toBe("high");
  });
  it("the snapshot of a legacy harness agent names its derived gateway", () => {
    const r = resolveRunEngine({ catalog: c, agent: nina });
    expect(r.snapshot).toMatchObject({ harness: "claude-code", profile: "claude-code", gateway: "anthropic-api", gatewayInfo: { kind: "provider-api", source: "settings" } });
  });
});

describe("cascade at run time", () => {
  const c = catalog();
  it("task profile: Nina runs GPT-6.2 Sol on the ChatGPT plan; identity, skills, computers, browser stay hers", () => {
    const r = resolveRunEngine({ catalog: c, agent: nina, task: { engineOverride: { profile: "nina-sol" } } });
    expect(r.profileDriven).toBe(true);
    expect(r.problem).toBeUndefined();
    // the instance's codex setting is the same ChatGPT sign-in: no own upstream needed
    expect(r.agent.engine).toEqual({ harness: "codex", effort: "high" });
    expect(r.agent).toMatchObject({ name: "nina", role: "Builder", skills: ["design"], computers: ["studio", "mac-mini"], browserProfile: "nina" });
    // the profile reset the agent's own effort / budget
    expect((r.agent.engine as { maxBudgetUsd?: number }).maxBudgetUsd).toBeUndefined();
    expect(r.snapshot).toMatchObject({ profile: "nina-sol", gateway: "chatgpt-nina", profileInfo: { id: "nina-sol" } });
    expect(r.resolved.trace.map((t) => t.level)).toEqual(["instance", "agent", "task"]);
  });

  it("a gateway other than the instance's becomes the agent's own upstream", () => {
    const r = resolveRunEngine({ catalog: c, agent: nina, task: { engineOverride: { profile: "deepseek-flash" } } });
    expect(r.agent.engine).toMatchObject({ harness: "opencode", model: "@cf/deepseek/deepseek-flash", loopGuardSteps: 6 });
    // the settings gateway differs from the instance's OpenCode setting (no main model): its own upstream
    expect((r.agent.engine as { openCode?: unknown }).openCode).toMatchObject({ auth: "gateway", gateway: { baseUrl: expect.stringContaining("workers-ai"), credentialRef: { owner: "polpo-infra", service: "cloudflare-workers-ai" } } });
    // a gateway equal to the instance's Claude Code setting: no upstream
    const claude = resolveRunEngine({ catalog: c, agent: writer, task: { engineOverride: { profile: "claude-api" } } });
    expect(claude.agent.engine).toEqual({ harness: "claude-code", model: "claude-opus-4-6", effort: "max", maxBudgetUsd: 8 });
    expect(claude.agent.model).toBe("anthropic:claude-sonnet-4-5");
  });

  it("an endpoint's engine: over the agent's (model and effort for this endpoint only), under a task's", () => {
    const r = resolveRunEngine({ catalog: c, agent: writer, endpoint: { model: "openai-codex:gpt-6.2-sol", params: { effort: "medium" } } });
    expect(r.profileDriven).toBe(true);
    expect(r.problem).toBeUndefined();
    expect(r.agent).toMatchObject({ name: "writer", role: "Writer", model: "openai-codex:gpt-6.2-sol", reasoning: "medium" });
    expect(r.resolved.trace.map((t) => t.level)).toContain("endpoint");
    // a profile named by the endpoint runs that profile; a task's choice still wins over it
    const p = resolveRunEngine({ catalog: c, agent: nina, endpoint: { profile: "nina-sol" }, task: { engineOverride: { effort: "low" } } });
    expect(p.agent.engine).toEqual({ harness: "codex", effort: "low" });
    expect(p.resolved.profile).toBe("nina-sol");
  });

  it("partial override on the same profile (the common case): mission profile, task effort", () => {
    const r = resolveRunEngine({ catalog: c, agent: nina, mission: { engineProfile: "nina-sol" }, task: { engineOverride: { effort: "low" } } });
    expect(r.agent.engine).toEqual({ harness: "codex", effort: "low" });
    expect(r.resolved.trace.map((t) => t.level)).toEqual(["instance", "agent", "mission", "task"]);
    // only the effort changed: still the mission's profile, in the resolution and the snapshot
    expect(r.resolved.profile).toBe("nina-sol");
    expect(r.snapshot).toMatchObject({ profile: "nina-sol", profileInfo: { id: "nina-sol" } });
  });

  it("an agent engine with no profile over the instance's profile: no stale profile in the resolution or the snapshot", () => {
    // the instance level names "polpo"; the agent picks OpenCode, a gateway and a model without a profile
    const kimi = { name: "kimi", role: "Coder", engineProfile: { harness: "opencode", gateway: "cf-workers-ai", model: "@cf/zai-org/glm-5.3", params: { effort: "high" } } } as AgentConfig;
    const r = resolveRunEngine({ catalog: c, agent: kimi });
    expect(r.profileDriven).toBe(true);
    expect(r.resolved.trace[0]).toMatchObject({ level: "instance", profile: "polpo" });
    expect(r.resolved).toMatchObject({ harness: "opencode", gateway: "cf-workers-ai", model: "@cf/zai-org/glm-5.3" });
    expect(r.resolved.profile).toBeUndefined();
    expect(r.snapshot.profile).toBeUndefined();
    expect(r.snapshot.profileInfo).toBeUndefined();
    expect(r.agent.engine).toMatchObject({ harness: "opencode" });
  });

  it("mission per-agent wins over the mission default; a task profile resets both", () => {
    let r = resolveRunEngine({ catalog: c, agent: nina, mission: { engineProfile: "glm", agentEngineProfiles: { nina: "nina-sol", other: "glm" } } });
    expect(r.resolved.profile).toBe("nina-sol");
    r = resolveRunEngine({ catalog: c, agent: nina, mission: { engineProfile: "glm", agentEngineProfiles: { nina: { profile: "nina-sol", params: { effort: "xhigh" } } } }, task: { engineOverride: { profile: "claude-api" } } });
    expect(r.resolved.profile).toBe("claude-api");
    expect(r.resolved.params.effort).toBe("max");
  });

  it("agent.engineProfile is the agent level; the next run (engineOverride.run) wins over the task", () => {
    const agent = { ...nina, engineProfile: "glm" } as AgentConfig;
    let r = resolveRunEngine({ catalog: c, agent });
    expect(r.profileDriven).toBe(true);
    expect(r.agent.engine).toMatchObject({ harness: "opencode" });
    expect((r.agent as { engineProfile?: unknown }).engineProfile).toBeUndefined();
    r = resolveRunEngine({ catalog: c, agent, task: { engineOverride: { profile: "nina-sol", run: { profile: "claude-api" } } } });
    expect(r.resolved.profile).toBe("claude-api");
    expect(r.resolved.trace.at(-1)).toMatchObject({ level: "run", profile: "claude-api" });
  });

  it("Polpo's engine profile: model, reasoning and maxTurns, harness engine dropped", () => {
    const agent = materializeRunAgent(nina, { harness: "polpo", model: "claude-sonnet-4-5", gateway: "anthropic", params: { effort: "high", maxTurns: 40 }, trace: [], warnings: [] }, c);
    expect(agent.engine).toBeUndefined();
    expect(agent).toMatchObject({ model: "anthropic:claude-sonnet-4-5", reasoning: "high", maxTurns: 40, skills: ["design"] });
  });

  it("the instance default applies only to agents with no engine and no model", () => {
    const c2 = catalog({ defaultEngineProfile: "glm" });
    expect(engineLevelsFor({ catalog: c2, agent: bare }).profileDriven).toBe(true);
    expect(resolveRunEngine({ catalog: c2, agent: bare }).agent.engine).toMatchObject({ harness: "opencode" });
    expect(resolveRunEngine({ catalog: c2, agent: writer }).profileDriven).toBe(false);
    expect(resolveRunEngine({ catalog: c2, agent: nina }).profileDriven).toBe(false);
  });

  it("a profile that cannot run is a problem (unknown profile, incompatible gateway)", () => {
    expect(resolveRunEngine({ catalog: c, agent: nina, task: { engineOverride: { profile: "nope" } } }).problem).toMatch(/unknown engine profile "nope"/);
    expect(resolveRunEngine({ catalog: c, agent: nina, task: { engineOverride: { profile: "broken" } } }).problem).toMatch(/Anthropic format/);
  });

  it("preferred computers: narrowed to the agent's, used when task, mission and agent name none", () => {
    const r = resolveRunEngine({ catalog: c, agent: nina, task: { engineOverride: { profile: "deepseek-flash" } } });
    expect(r.computers).toEqual(["studio"]);
    expect(r.resolved.warnings.join(" ")).toMatch(/elsewhere ignored/);
    const ctx = computerContext(nina, settings, r.computers)!;
    expect(computerSelection({}, ctx).computer?.id).toBe("studio");
    expect(computerSelection({ task: { computer: "mac-mini" } }, ctx).computer?.id).toBe("mac-mini");
    expect(computerSelection({}, computerContext({ ...nina, defaultComputer: "mac-mini" }, settings, r.computers)!).computer?.id).toBe("mac-mini");
  });
});

describe("task override validation with profiles", () => {
  it("profile and run are accepted; effort / model with a profile are left to the profile's engine", () => {
    expect(taskEngineOverrideProblem(nina, { profile: "nina-sol", model: "gpt-6.2-sol" })).toBeNull();
    expect(taskEngineOverrideProblem(nina, { profile: "nope" }, { profileProblem: (id) => (id === "nope" ? "unknown engine profile" : null) })).toMatch(/engineOverride.profile "nope": unknown/);
    expect(taskEngineOverrideProblem(nina, { run: { profile: "Bad Id" } })).toMatch(/run.profile must be an engine profile id/);
    expect(normalizeTaskEngineOverride({ profile: "inherit", effort: "", run: { profile: "glm" } })).toEqual({ run: { profile: "glm" } });
  });
});

describe("budgets and costs by profile / gateway", () => {
  const runs = [
    { runId: "a", startedAt: new Date().toISOString(), status: "completed", engine: "opencode", profile: "glm", gateway: { id: "cf-workers-ai", label: "Cloudflare Workers AI", kind: "custom" }, cost: { harnessUsd: 30, tokens: 1000 } },
    { runId: "b", startedAt: new Date().toISOString(), status: "completed", engine: "opencode", profile: "deepseek-flash", gateway: { id: "cf-workers-ai", kind: "custom" }, cost: { harnessUsd: 25, tokens: 900 } },
    { runId: "c", startedAt: "2020-01-01T00:00:00.000Z", status: "completed", engine: "opencode", gateway: { id: "cf-workers-ai", kind: "custom" }, cost: { harnessUsd: 500 } },
  ];
  it("this month's spend per gateway and the levels reached", () => {
    const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    const spend = gatewaySpendFromRuns([{ runs: runs as never }], month);
    expect(spend["cf-workers-ai"]).toBe(55);
    const s = gatewayBudgetStatus(catalog().gateways.find((g) => g.id === "cf-workers-ai")!, 55)!;
    expect(s).toMatchObject({ percent: 55, holdsNew: false, reached: [{ atPercent: 50, action: "alert" }] });
    expect(gatewayBudgetStatus(catalog().gateways.find((g) => g.id === "cf-workers-ai")!, 100)!.holdsNew).toBe(true);
  });
  it("cost breakdown by profile and by gateway", () => {
    const entries = runCostEntries([{ id: "t1", title: "T", assignTo: "nina", runs: runs.slice(0, 2) as never }]);
    expect(breakdownCosts(entries, "profile").map((r) => [r.key, r.meteredUsd])).toEqual([["glm", 30], ["deepseek-flash", 25]]);
    expect(breakdownCosts(entries, "gateway").map((r) => [r.key, r.label, r.meteredUsd])).toEqual([["cf-workers-ai", "Cloudflare Workers AI", 55]]);
  });
});

// ── spawnForTask ────────────────────────────────────────────────────────

function runner(task: any, agent: AgentConfig, opts: { settings?: Record<string, unknown>; spend?: number; mission?: unknown } = {}) {
  const spawned: any[] = [];
  const logs: any[] = [];
  const events: Array<[string, any]> = [];
  const emitter = new TypedEmitter();
  emitter.on("log", (l: any) => logs.push(l));
  emitter.on("costs:gateway-hold", (e: any) => events.push(["costs:gateway-hold", e]));
  const ctx = {
    emitter,
    polpoDir: "/tmp/polpo-test",
    agentWorkDir: "/tmp/polpo-test/work",
    config: { project: "p", settings: opts.settings ?? settings },
    hooks: { runBeforeSync: () => ({ cancelled: false }) },
    agentStore: { getAgent: async () => agent, getAgents: async () => [agent] },
    memoryStore: { get: async () => "" },
    sandboxProviders: () => new Set(["local"]),
    spawner: { spawn: async (cfg: any) => { spawned.push(cfg); return { pid: 4242, configPath: "/tmp/c.json" }; }, isAlive: () => true, kill: () => {} },
    runStore: { upsertRun: async () => {}, getActiveRuns: async () => [], getTerminalRuns: async () => [], deleteRun: async () => {} },
    taskControlStore: { listDirections: async () => [] },
    ...(opts.spend !== undefined ? { gatewayBudget: async (g: any) => gatewayBudgetStatus(g, opts.spend!) } : {}),
    registry: {
      transition: async (_id: string, to: string) => { task.status = to; },
      updateTask: async (_id: string, patch: any) => { Object.assign(task, patch); return task; },
      getTask: async () => task,
      getAllTasks: async () => [task],
      setState: async () => {},
      ...(opts.mission ? { getMission: async () => ({ id: "m1", name: "M", data: JSON.stringify(opts.mission) }) } : {}),
    },
  } as never;
  return { runner: new TaskRunner(ctx), spawned, logs, events };
}

const task = (extra: Record<string, unknown> = {}) => ({ id: "t1", title: "Build it", description: "x", assignTo: "nina", status: "pending", phase: "execution", dependsOn: [], ...extra }) as any;

describe("spawnForTask with profiles", () => {
  it("runs the resolved engine and records profile, gateway, trace and snapshot on the run", async () => {
    const t = task({ engineOverride: { profile: "deepseek-flash", run: { effort: "low" } } });
    const r = runner(t, nina);
    await r.runner.spawnForTask(t);
    expect(r.spawned[0].agent.engine).toMatchObject({ harness: "opencode", model: "@cf/deepseek/deepseek-flash", effort: "low" });
    expect(r.spawned[0].agent.skills).toEqual(["design"]);
    expect(t.runs[0]).toMatchObject({
      engine: "opencode", profile: "deepseek-flash", gateway: { id: "cf-workers-ai", kind: "custom", label: "Cloudflare Workers AI" },
      engineSnapshot: { profile: "deepseek-flash", gateway: "cf-workers-ai", profileInfo: { id: "deepseek-flash" } },
    });
    expect(t.runs[0].selectionTrace.map((s: any) => s.level)).toEqual(["instance", "agent", "task", "run"]);
    // the next-run choice is consumed
    expect(t.engineOverride).toEqual({ profile: "deepseek-flash" });
    // the preferred computer
    expect(r.spawned[0].sandbox.computer?.id).toBe("studio");
  });

  it("a custom agent engine records no profile on the run (no stale instance profile)", async () => {
    const kimi = { name: "kimi", role: "Coder", engineProfile: { harness: "opencode", gateway: "cf-workers-ai", model: "@cf/zai-org/glm-5.3" } } as AgentConfig;
    const t = task({ assignTo: "kimi" });
    const r = runner(t, kimi);
    await r.runner.spawnForTask(t);
    expect(r.spawned[0].agent.engine).toMatchObject({ harness: "opencode" });
    expect(t.runs[0]).toMatchObject({ engine: "opencode", gateway: { id: "cf-workers-ai" } });
    expect(t.runs[0].profile).toBeUndefined();
    expect(t.runs[0].engineSnapshot.profile).toBeUndefined();
    expect(t.runs[0].engineSnapshot.profileInfo).toBeUndefined();
    expect(t.runs[0].selectionTrace[0]).toMatchObject({ level: "instance", profile: "polpo" });
  });

  it("a mission's per-agent profile reaches the run", async () => {
    const t = task({ missionId: "m1", group: "M" });
    const r = runner(t, nina, { mission: { tasks: [{ title: "Build it" }], agentEngineProfiles: { nina: "nina-sol" } } });
    await r.runner.spawnForTask(t);
    expect(r.spawned[0].agent.engine).toEqual({ harness: "codex", effort: "high" });
    expect(t.runs[0]).toMatchObject({ profile: "nina-sol", gateway: { id: "chatgpt-nina" } });
  });

  it("legacy runs keep their engine and still record the gateway (costs by gateway)", async () => {
    const t = task();
    const r = runner(t, nina);
    await r.runner.spawnForTask(t);
    expect(r.spawned[0].agent).toBe(nina);
    expect(t.runs[0]).toMatchObject({ engine: "claude-code", profile: "claude-code", gateway: { id: "anthropic-api" } });
  });

  it("an engine that cannot run fails the task before any run, with the reason", async () => {
    const t = task({ engineOverride: { profile: "broken" } });
    const r = runner(t, nina);
    await r.runner.spawnForTask(t);
    expect(r.spawned).toHaveLength(0);
    expect(t.status).toBe("failed");
    expect(t.result.stderr).toMatch(/Engine profile: .*Anthropic format/);
  });

  it("a disabled profile pauses the task before any run (not failed, not rerouted), with the reason", async () => {
    const off = { ...settings, engineProfiles: engineProfiles.map((p) => (p.id === "glm" ? { ...p, enabled: false } : p)) };
    const paused: any[] = [];
    // at the agent level, and at the task level over an enabled agent profile
    for (const [t, agent] of [
      [task(), { ...nina, engineProfile: "glm" } as AgentConfig],
      [task({ engineOverride: { profile: "glm" } }), { ...nina, engineProfile: "claude-api" } as AgentConfig],
    ] as const) {
      const r = runner(t, agent, { settings: off });
      (r.runner as any).ctx.emitter.on("task:paused", (e: any) => paused.push(e));
      await r.runner.spawnForTask(t);
      expect(r.spawned).toHaveLength(0);
      expect(t.status).toBe("paused");
      expect(t.pause).toMatchObject({ from: "pending", by: "Polpo", engineProfile: { id: "glm" } });
      expect(t.pause.reason).toMatch(/Engine profile "glm" is disabled/);
      expect(t.result).toBeUndefined();
    }
    expect(paused.map((e) => e.taskId)).toEqual(["t1", "t1"]);
    // enabled again: the same task runs
    const t = task({ engineOverride: { profile: "glm" } });
    const r = runner(t, nina);
    await r.runner.spawnForTask(t);
    expect(r.spawned).toHaveLength(1);
  });

  it("a gateway at a hold-new level: the task waits (pending), announced once; running runs are not touched", async () => {
    const t = task({ engineOverride: { profile: "glm" } });
    const r = runner(t, nina, { spend: 120 });
    await r.runner.spawnForTask(t);
    await r.runner.spawnForTask(t);
    expect(r.spawned).toHaveLength(0);
    expect(t.status).toBe("pending");
    expect(r.events).toHaveLength(1);
    expect(r.events[0][1]).toMatchObject({ taskId: "t1", gateway: "cf-workers-ai", percent: 120 });
    // under the hold level: it starts
    const t2 = task({ engineOverride: { profile: "glm" } });
    const r2 = runner(t2, nina, { spend: 60 });
    await r2.runner.spawnForTask(t2);
    expect(r2.spawned).toHaveLength(1);
  });
});

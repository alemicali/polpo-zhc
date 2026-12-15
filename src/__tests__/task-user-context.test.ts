/**
 * A task run for a user of an app (agent endpoint task mode, Task.userContext): it works for that
 * user alone. Nothing the agent has as the owner's worker reaches the run: not the shared or the
 * agent's memory, not the vault, not its tools beyond the list, not its computers, image, egress or
 * volumes; never this server.
 */
import { afterAll, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskRunner, isUserTaskTool, userContextProblem, userContextSandbox, userTaskAllows } from "@polpo-ai/core";
import { TypedEmitter } from "../core/events.js";
import { buildAgentToolset, spawnEngine } from "../adapters/engine.js";
import type { AgentConfig } from "../core/types.js";

const SCOPE = "endpoint:support-1:0123456789abcdef0123456789abcdef";
const userContext = { memoryScope: SCOPE, tools: ["read", "write", "bash", "http_fetch"], endpointId: "support-1" };

const settings = {
  sandbox: { providers: { daytona: { api: "v2" } } },
  computers: [{ id: "agent-box", name: "Agent box", kind: "daytona", egress: "home" }],
  egressProxies: { home: "socks5://100.101.102.103:1080", office: "http://proxy.example.com:3128" },
  tailscale: { authKey: { owner: "ops", service: "tailscale" } },
};

// an agent with everything that must not reach an app's user: its own computer (default), an egress
// proxy for its browser, a sandbox egress, the memory and vault below
const agent = { name: "helper", model: "anthropic:claude-sonnet-4-6", browserEgress: "office", computers: ["agent-box"], defaultComputer: "agent-box", sandbox: { egress: "home" } };

function orchestrator(o: { agent?: any; task?: any; providers?: string[] } = {}) {
  const task: any = {
    id: "t1", title: "Support: hi", description: "A user asked: summarise this.", assignTo: "helper", status: "pending", phase: "execution", dependsOn: [],
    sandbox: { provider: "daytona", computer: "ephemeral", isolation: "fresh" },
    userContext, ...o.task,
  };
  const runs = new Map<string, any>();
  const spawned: any[] = [];
  const appended: Array<{ line: string; scope?: string }> = [];
  const memory: Record<string, string> = {
    "": "SHARED-SECRET-MAPLE",
    "agent:helper": "AGENT-SECRET-ORCHID",
    [SCOPE]: "Prefers short answers. Colour: TEAL-ALICE-77",
  };
  const ctx = {
    emitter: new TypedEmitter(),
    polpoDir: "/tmp/polpo-test",
    agentWorkDir: "/tmp/polpo-test/work",
    config: { project: "p", settings },
    hooks: { runBeforeSync: () => ({ cancelled: false }) },
    agentStore: { getAgent: async () => o.agent ?? agent },
    memoryStore: {
      get: async (scope?: string) => memory[scope ?? ""] ?? "",
      append: async (line: string, scope?: string) => { appended.push({ line, scope }); },
    },
    sandboxProviders: () => new Set(o.providers ?? ["local", "bwrap", "daytona", "e2b"]),
    spawner: { spawn: async (cfg: any) => { spawned.push(cfg); return { pid: 4242, configPath: "/tmp/c.json" }; }, isAlive: () => true, kill: () => {} },
    runStore: {
      upsertRun: async (r: any) => { runs.set(r.id, r); },
      getActiveRuns: async () => [...runs.values()].filter((r) => r.status === "running"),
      getTerminalRuns: async () => [...runs.values()].filter((r) => r.status !== "running"),
      deleteRun: async (id: string) => { runs.delete(id); },
    },
    taskControlStore: { listDirections: async () => [] },
    registry: {
      transition: async (_id: string, to: string) => { task.status = to; },
      updateTask: async (_id: string, patch: any) => { Object.assign(task, patch); return task; },
      getTask: async () => task,
      getAllTasks: async () => [task],
      setState: async () => {},
    },
  } as never;
  return { runner: new TaskRunner(ctx), task, runs, spawned, appended };
}

describe("the user context's rules", () => {
  test("tools: only user-safe names, connectors by name; outcomes always", () => {
    for (const t of ["read", "bash", "http_fetch", "search_web", "mcp__crm__*", "mcp__crm__lookup"]) expect(isUserTaskTool(t)).toBe(true);
    for (const t of ["vault_get", "browser_click", "send_notification", "ask_agent", "memory_save", "mcp__*", "search_*", "http_download", "ink_add", "data_query"]) expect(isUserTaskTool(t)).toBe(false);
    const ctx = { memoryScope: SCOPE, tools: ["read", "mcp__crm__*"] };
    expect(userTaskAllows(ctx, "read")).toBe(true);
    expect(userTaskAllows(ctx, "mcp__crm__lookup")).toBe(true);
    expect(userTaskAllows(ctx, "mcp__crmx__lookup")).toBe(false);
    expect(userTaskAllows(ctx, "register_outcome")).toBe(true);
    expect(userTaskAllows(ctx, "bash")).toBe(false);
    expect(userTaskAllows(ctx, "vault_get")).toBe(false);
  });

  test("a context is checked: an endpoint user's scope, user-safe tools", () => {
    expect(userContextProblem(userContext)).toBeUndefined();
    expect(userContextProblem({ memoryScope: "agent:helper", tools: [] })).toMatch(/scope/);
    expect(userContextProblem({ memoryScope: "", tools: [] })).toMatch(/scope/);
    expect(userContextProblem({ memoryScope: SCOPE, tools: ["vault_get"] })).toMatch(/tools/);
  });

  test("the machine: a fresh remote one with nothing of the agent's; anything else is refused", () => {
    const fresh = userContextSandbox({ provider: "daytona", network: "full", resources: {}, providerOptions: {}, denied: [], egress: "home", egressScope: "all", volumes: [{ name: "drive" }] } as any);
    expect("sandbox" in fresh && fresh.sandbox).toMatchObject({ provider: "daytona" });
    expect("sandbox" in fresh && fresh.sandbox.egress).toBeUndefined();
    expect("sandbox" in fresh && fresh.sandbox.volumes).toBeUndefined();
    expect(userContextSandbox({ provider: "bwrap", network: "full", resources: {}, providerOptions: {}, denied: [], fallback: { from: "daytona", reason: "unavailable" } } as any)).toMatchObject({ problem: expect.stringMatching(/not available/) });
    expect(userContextSandbox({ provider: "local", network: "full", resources: {}, providerOptions: {}, denied: [] } as any)).toMatchObject({ problem: expect.stringMatching(/fresh Daytona or E2B/) });
    expect(userContextSandbox({ provider: "daytona", network: "full", resources: {}, providerOptions: {}, denied: [], computer: { id: "agent-box", kind: "daytona" } } as any)).toMatchObject({ problem: expect.any(String) });
  });
});

describe("a user's task run", () => {
  test("gets that user's memory only, a fresh Daytona machine, no egress, no agent computer", async () => {
    const o = orchestrator();
    await o.runner.spawnForTask(o.task);
    expect(o.spawned).toHaveLength(1);
    const cfg = o.spawned[0];
    expect(cfg.task.description).toContain("TEAL-ALICE-77");
    expect(cfg.task.description).not.toContain("SHARED-SECRET-MAPLE");
    expect(cfg.task.description).not.toContain("AGENT-SECRET-ORCHID");
    expect(cfg.sandbox.provider).toBe("daytona");
    expect(cfg.sandbox.computer).toBeUndefined();
    expect(cfg.sandbox.egress).toBeUndefined();
    expect(cfg.sandbox.volumes).toBeUndefined();
    expect(cfg.browserEgress).toBeUndefined();
    expect(cfg.volumes).toBeUndefined();
    expect(o.task.runs[0]).toMatchObject({ sandbox: { provider: "daytona", ephemeral: true } });
    expect(o.task.runs[0].egress?.proxy).toBeUndefined();
  });

  test("the same agent's owner task still gets its memory, computer and egress (the profile is only for users)", async () => {
    const o = orchestrator({ task: { userContext: undefined, sandbox: undefined } });
    await o.runner.spawnForTask(o.task);
    const cfg = o.spawned[0];
    expect(cfg.task.description).toContain("AGENT-SECRET-ORCHID");
    expect(cfg.sandbox.computer?.id).toBe("agent-box");
  });

  test("no remote provider on the instance: it fails with the reason, nothing runs here", async () => {
    const o = orchestrator({ providers: ["local", "bwrap"] });
    await o.runner.spawnForTask(o.task);
    expect(o.spawned).toHaveLength(0);
    expect(o.task.status).toBe("failed");
    expect(o.task.result.stderr).toMatch(/never runs on this server|fresh Daytona or E2B/);
  });

  test("an agent on a harness engine cannot serve it", async () => {
    const o = orchestrator({ agent: { ...agent, engine: { harness: "claude-code" } } });
    await o.runner.spawnForTask(o.task);
    expect(o.spawned).toHaveLength(0);
    expect(o.task.status).toBe("failed");
    expect(o.task.result.stderr).toMatch(/Polpo's own engine/);
  });

  test("a malformed context is refused before the run", async () => {
    const o = orchestrator({ task: { userContext: { memoryScope: "agent:helper", tools: ["bash"] } } });
    await o.runner.spawnForTask(o.task);
    expect(o.spawned).toHaveLength(0);
    expect(o.task.status).toBe("failed");
  });

  test("facts a long run compacts go to the user's memory, never the agent's", async () => {
    const o = orchestrator();
    await o.runner.spawnForTask(o.task);
    const run = [...o.runs.values()][0];
    run.activity = { ...run.activity, compactions: 1, lastCompaction: { at: new Date().toISOString(), tokensBefore: 10, tokensAfter: 5, durableFacts: ["The user's order is 1234"] } };
    await o.runner.syncProcessesFromRunStore();
    expect(o.appended).toEqual([{ line: "The user's order is 1234", scope: SCOPE }]);
  });
});

describe("the engine for a user's task run", () => {
  const dir = mkdtempSync(join(tmpdir(), "polpo-user-task-"));
  writeFileSync(join(dir, "polpo.json"), JSON.stringify({ project: "t", team: { name: "t", agents: [{ name: "helper" }] }, settings: {} }));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const vaultStore = { getAllForAgent: async () => ({ crm: { type: "custom", credentials: { token: "VAULT-SECRET-TOPAZ" } } }) } as any;
  const helper = { name: "helper", allowedTools: ["read", "write", "bash", "browser_*", "email_*", "vault_*", "send_notification", "decide"] } as unknown as AgentConfig;
  const task: any = { id: "t1", title: "x", description: "x", assignTo: "helper", status: "in_progress", dependsOn: [], userContext };

  test("builds only the listed tools: no vault, browser, email, notify, data, ink; a public-only http_fetch", async () => {
    const ts = await buildAgentToolset({ agentConfig: helper, cwd: dir, ctx: { polpoDir: dir, vaultStore }, sandboxProvider: "local", browserProfileDir: join(dir, "bp"), hasExtendedTools: true, task });
    const names = ts.tools.map((t) => t.name).sort();
    expect(names).toEqual(["bash", "http_fetch", "read", "register_outcome", "write"]);
    expect(ts.vault.list?.() ?? []).toHaveLength(0);
    expect(JSON.stringify(ts.vault)).not.toContain("VAULT-SECRET-TOPAZ");
    const fetch = ts.tools.find((t) => t.name === "http_fetch")!;
    const out = await fetch.execute("1", { url: "http://127.0.0.1:1/api/v1/memory" } as any);
    expect(JSON.stringify(out)).toMatch(/not a public address|Blocked/);
  });

  test("the owner's run of the same agent keeps its own tools (contrast)", async () => {
    const ts = await buildAgentToolset({ agentConfig: helper, cwd: dir, ctx: { polpoDir: dir, vaultStore }, sandboxProvider: "local", browserProfileDir: join(dir, "bp"), hasExtendedTools: false, task: { ...task, userContext: undefined } });
    expect(ts.tools.map((t) => t.name)).toContain("vault_get");
  });

  test("never starts on this server: without a remote machine the engine refuses", () => {
    expect(() => spawnEngine({ ...helper, model: "anthropic:claude-sonnet-4-6" } as AgentConfig, task, dir, { polpoDir: dir } as any)).toThrow(/fresh remote machine/);
  });
});

/**
 * Per-task engine override (Task.engineOverride { effort?, model? }): inherit by default, override
 * effort only / model only / both, validation, the run (Polpo's engine, harness, CLI; agentVersion
 * pin + override), the harness receiving the overridden effort and model, retries keeping it,
 * REST / missions / playbook {{param}} templating, and the MCP effort / model / inherit_engine args.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import {
  TaskRunner, applyTaskEngineOverride, describeTaskEngineOverride, normalizeTaskEngineOverride, requireTaskEngineOverride,
  taskEngineOverrideProblem, taskEngineOverrideShapeProblems, TaskEngineOverrideError, buildRunContext, describeTaskRun,
} from "@polpo-ai/core";
import { TypedEmitter } from "../core/events.js";
import type { Orchestrator } from "../core/orchestrator.js";
import { handleMcpRequest, type ApiResponse, type McpDeps } from "../server/mcp.js";
import { engineOverrideFromArgs, engineOverrideLine } from "../server/mcp-server/tasks.js";
import { spawnHarnessEngine } from "../adapters/harness-engine.js";
import { remoteHarnessMachine } from "../harness/sandbox-session.js";
import type { RemoteDriver } from "../sandbox/remote-adapters.js";

const polpoAgent = { name: "writer", role: "Writer", model: "openai:gpt-5", reasoning: "low" } as const;
const harnessAgent = { name: "nina", role: "Builder", engine: { harness: "claude-code", model: "claude-sonnet-4-6", effort: "medium", permissionMode: "allow-edits", maxBudgetUsd: 5 } } as const;
const cliAgent = { name: "cli", role: "Coder", engine: { type: "cli", cli: "codex", model: "gpt-5-codex", effort: "low" } } as const;

describe("core: shape, normalization, application", () => {
  test("no field: inherit (nothing applied, the same agent object)", () => {
    expect(normalizeTaskEngineOverride(undefined)).toBeUndefined();
    expect(normalizeTaskEngineOverride({})).toBeUndefined();
    // a playbook parameter left empty or "inherit": the agent's own
    expect(normalizeTaskEngineOverride({ effort: "", model: "inherit" })).toBeUndefined();
    expect(applyTaskEngineOverride(polpoAgent as any, undefined)).toBe(polpoAgent);
  });

  test("shape: the effort enum, a model id, no other field", () => {
    expect(taskEngineOverrideShapeProblems({ effort: "high", model: "openai:gpt-5" })).toEqual([]);
    expect(taskEngineOverrideShapeProblems({ effort: "ultra" })).toEqual(["engineOverride.effort must be one of low, medium, high, xhigh, max"]);
    expect(taskEngineOverrideShapeProblems({ model: "has spaces" })).toEqual(["engineOverride.model must be a model id"]);
    expect(taskEngineOverrideShapeProblems({ temperature: 1 })[0]).toMatch(/unknown field "temperature"/);
    expect(taskEngineOverrideShapeProblems("high")[0]).toMatch(/must be an object/);
  });

  test("Polpo's engine: model → agent.model, effort → agent.reasoning; only the overridden fields change", () => {
    expect(applyTaskEngineOverride(polpoAgent as any, { effort: "high" })).toMatchObject({ model: "openai:gpt-5", reasoning: "high" });
    expect(applyTaskEngineOverride(polpoAgent as any, { model: "anthropic:claude-opus-4-6" })).toMatchObject({ model: "anthropic:claude-opus-4-6", reasoning: "low" });
    expect(applyTaskEngineOverride(polpoAgent as any, { effort: "max", model: "openai:gpt-5-mini" })).toMatchObject({ model: "openai:gpt-5-mini", reasoning: "max" });
    // the stored agent is never mutated
    expect(polpoAgent.reasoning).toBe("low");
  });

  test("harness and CLI engines: engine.model / engine.effort; permission mode, budget and the rest stay", () => {
    expect(applyTaskEngineOverride(harnessAgent as any, { effort: "xhigh" }).engine).toEqual({ ...harnessAgent.engine, effort: "xhigh" });
    expect(applyTaskEngineOverride(harnessAgent as any, { model: "claude-opus-4-6" }).engine).toEqual({ ...harnessAgent.engine, model: "claude-opus-4-6" });
    expect(applyTaskEngineOverride(cliAgent as any, { effort: "high", model: "gpt-5" }).engine).toEqual({ ...cliAgent.engine, effort: "high", model: "gpt-5" });
    // an engine given as a bare harness id
    expect(applyTaskEngineOverride({ name: "x", engine: "codex" } as any, { effort: "low" }).engine).toEqual({ harness: "codex", effort: "low" });
  });

  test("validation against the agent's engine (the agent engine rules), with clear errors", () => {
    expect(taskEngineOverrideProblem(polpoAgent, { effort: "high", model: "openai:gpt-5-mini" })).toBeNull();
    expect(taskEngineOverrideProblem(polpoAgent, { model: "mystery-model" })).toMatch(/Cannot infer provider for model "mystery-model"/);
    expect(taskEngineOverrideProblem(polpoAgent, { model: "anthropic:claude-opus-4-6" }, { missingProviderKeys: () => [{ provider: "anthropic", modelSpec: "anthropic:claude-opus-4-6" }] }))
      .toMatch(/no credentials for provider anthropic/);
    expect(taskEngineOverrideProblem(harnessAgent, { effort: "max", model: "claude-opus-4-6" })).toBeNull();
    // a bare runtime model id is fine on a harness (parseAgentEngine's rules), not on Polpo's engine
    expect(taskEngineOverrideProblem(harnessAgent, { model: "sonnet" })).toBeNull();
    expect(taskEngineOverrideProblem(polpoAgent, { model: "sonnet" })).toMatch(/Cannot infer provider/);
    expect(taskEngineOverrideProblem(cliAgent, { effort: "ultra" })).toMatch(/effort must be one of/);
    expect(taskEngineOverrideProblem(undefined, { effort: "high" }, { agentName: "ghost" })).toMatch(/Agent "ghost" does not exist/);
    expect(() => requireTaskEngineOverride(polpoAgent, { model: "mystery-model" })).toThrow(TaskEngineOverrideError);
    expect(requireTaskEngineOverride(polpoAgent, { effort: "high", model: "" })).toEqual({ effort: "high" });
    expect(describeTaskEngineOverride({ effort: "high", model: "openai:gpt-5" })).toBe("effort high, model openai:gpt-5");
  });

  test("run records: the effective model and effort, and the override the run had", () => {
    const polpo = buildRunContext({ runId: "r1", agent: applyTaskEngineOverride(polpoAgent as any, { effort: "high" }), engineOverride: { effort: "high" } });
    expect(polpo).toMatchObject({ engine: "polpo", model: "openai:gpt-5", effort: "high", engineOverride: { effort: "high" } });
    expect(describeTaskRun(polpo)).toMatch(/effort high \(task override\)/);
    const inherited = buildRunContext({ runId: "r2", agent: polpoAgent as any });
    expect(inherited).toMatchObject({ model: "openai:gpt-5", effort: "low" });
    expect(inherited.engineOverride).toBeUndefined();
    const harness = buildRunContext({ runId: "r3", agent: applyTaskEngineOverride(harnessAgent as any, { model: "claude-opus-4-6" }), engineOverride: { model: "claude-opus-4-6" } });
    expect(harness).toMatchObject({ engine: "claude-code", model: "claude-opus-4-6", effort: "medium", permissionMode: "allow-edits", budgetUsd: 5 });
  });
});

/** Just enough of the orchestrator for spawnForTask: what it records and what the runner gets. */
function runner(task: any, agent: any, opts: { pinned?: any } = {}) {
  const spawned: any[] = [];
  const logs: any[] = [];
  const emitter = new TypedEmitter();
  emitter.on("log", (l: any) => logs.push(l));
  const ctx = {
    emitter,
    polpoDir: "/tmp/polpo-test",
    agentWorkDir: "/tmp/polpo-test/work",
    config: { project: "p", settings: {} },
    hooks: { runBeforeSync: () => ({ cancelled: false }) },
    agentStore: { getAgent: async () => agent },
    ...(opts.pinned ? { agentVersions: { resolve: async (_n: string, v?: string) => (v ? { agent: opts.pinned, version: v } : { agent, version: "1.0.0" }) } } : {}),
    memoryStore: { get: async () => "" },
    sandboxProviders: () => new Set(["local"]),
    spawner: { spawn: async (cfg: any) => { spawned.push(cfg); return { pid: 4242, configPath: "/tmp/c.json" }; }, isAlive: () => true, kill: () => {} },
    runStore: { upsertRun: async () => {}, getActiveRuns: async () => [], getTerminalRuns: async () => [], deleteRun: async () => {} },
    taskControlStore: { listDirections: async () => [] },
    registry: {
      transition: async (_id: string, to: string) => { task.status = to; },
      updateTask: async (_id: string, patch: any) => { Object.assign(task, patch); return task; },
      getTask: async () => task,
      getAllTasks: async () => [task],
      setState: async () => {},
    },
  } as never;
  return { runner: new TaskRunner(ctx), spawned, logs };
}

const baseTask = (extra: Record<string, unknown> = {}) => ({ id: "t1", title: "Write it", description: "x", assignTo: "writer", status: "pending", phase: "execution", dependsOn: [], ...extra }) as any;

async function run(task: any, agent: any, opts: { pinned?: any } = {}) {
  const r = runner(task, agent, opts);
  await r.runner.spawnForTask(task);
  return { cfgAgent: r.spawned[0]?.agent, runCtx: task.runs?.[0], logs: r.logs };
}

describe("the run applies the override on top of the resolved agent config", () => {
  test("inherit by default: exactly the agent's model and reasoning", async () => {
    const { cfgAgent, runCtx } = await run(baseTask(), polpoAgent);
    expect(cfgAgent).toMatchObject({ model: "openai:gpt-5", reasoning: "low" });
    expect(runCtx).toMatchObject({ model: "openai:gpt-5", effort: "low" });
    expect(runCtx.engineOverride).toBeUndefined();
  });

  test("Polpo's engine: effort only, model only, both", async () => {
    let r = await run(baseTask({ engineOverride: { effort: "high" } }), polpoAgent);
    expect(r.cfgAgent).toMatchObject({ model: "openai:gpt-5", reasoning: "high" });
    expect(r.runCtx).toMatchObject({ model: "openai:gpt-5", effort: "high", engineOverride: { effort: "high" } });
    r = await run(baseTask({ engineOverride: { model: "openai:gpt-5-mini" } }), polpoAgent);
    expect(r.cfgAgent).toMatchObject({ model: "openai:gpt-5-mini", reasoning: "low" });
    expect(r.runCtx).toMatchObject({ model: "openai:gpt-5-mini", effort: "low" });
    r = await run(baseTask({ engineOverride: { effort: "max", model: "openai:gpt-5-mini" } }), polpoAgent);
    expect(r.cfgAgent).toMatchObject({ model: "openai:gpt-5-mini", reasoning: "max" });
  });

  test("harness and CLI engines: the runner config carries the overridden engine effort / model", async () => {
    let r = await run(baseTask({ assignTo: "nina", engineOverride: { effort: "xhigh", model: "claude-opus-4-6" } }), harnessAgent);
    expect(r.cfgAgent.engine).toEqual({ ...harnessAgent.engine, effort: "xhigh", model: "claude-opus-4-6" });
    expect(r.runCtx).toMatchObject({ engine: "claude-code", model: "claude-opus-4-6", effort: "xhigh", permissionMode: "allow-edits" });
    r = await run(baseTask({ assignTo: "cli", engineOverride: { effort: "high" } }), cliAgent);
    expect(r.cfgAgent.engine).toEqual({ ...cliAgent.engine, effort: "high" });
    expect(r.runCtx).toMatchObject({ engine: "codex-cli", model: "gpt-5-codex", effort: "high" });
  });

  test("agentVersion pin + override: the pinned config, with the override winning on its fields only", async () => {
    const pinned = { name: "writer", role: "Writer v1", model: "openai:gpt-4.1", reasoning: "medium", systemPrompt: "v1" };
    const r = await run(baseTask({ agentVersion: "1.2.0", engineOverride: { effort: "high" } }), polpoAgent, { pinned });
    // model and the rest from the pinned version, effort from the override
    expect(r.cfgAgent).toMatchObject({ model: "openai:gpt-4.1", reasoning: "high", systemPrompt: "v1", role: "Writer v1" });
    expect(r.runCtx).toMatchObject({ agentVersion: "1.2.0", model: "openai:gpt-4.1", effort: "high" });
  });

  test("a field the agent's engine no longer accepts (e.g. reassigned) is dropped with a warning, the rest applies", async () => {
    const r = await run(baseTask({ engineOverride: { effort: "high", model: "sonnet" } }), polpoAgent);
    expect(r.cfgAgent).toMatchObject({ model: "openai:gpt-5", reasoning: "high" });
    expect(r.logs.some((l) => l.level === "warn" && /engine override/.test(l.message))).toBe(true);
  });
});

describe("the harness receives the overridden effort and model", () => {
  test("spawnHarnessEngine passes engine.effort / engine.model of the applied config to the runtime", async () => {
    const root = mkdtempSync(join(tmpdir(), "polpo-engine-override-"));
    try {
      const polpoDir = join(root, ".polpo");
      mkdirSync(polpoDir, { recursive: true });
      const settings = { harnesses: { enabled: ["claude-code"], allowHost: true, "claude-code": { auth: "bedrock", credentialRef: { owner: "ops", service: "bedrock" }, bedrock: { region: "us-east-1" } } } } as any;
      const vault = {
        get: async () => ({ type: "api_key", credentials: { apiKey: "bedrock-secret" } }), set: async () => {}, remove: async () => true,
        getAllForAgent: async () => ({}), list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
      } as any;
      const driver: RemoteDriver = {
        remoteId: "sbx_box",
        exec: async (command) => ({ exitCode: 0, stdout: command.startsWith("for p in") ? "4001" : "", stderr: "" }),
        readFile: async () => new Uint8Array(), writeFile: async () => {}, suspend: async () => {}, resume: async () => {}, destroy: async () => {},
        spawn: async () => ({ id: "p1", stdout: new ReadableStream({ start(c) { c.close(); } }), stderr: new ReadableStream({ start(c) { c.close(); } }), wait: () => new Promise(() => {}), kill: async () => {}, detach: () => {} }),
      } as any;
      const specs: any[] = [];
      const agent = applyTaskEngineOverride({ name: "nina", role: "r", engine: { harness: "claude-code", model: "claude-sonnet-4-6", effort: "low" } } as any, { effort: "max", model: "claude-opus-4-6" });
      const handle = spawnHarnessEngine(agent, { id: "t1", title: "t", description: "d", expectations: [], status: "in_progress" } as any, root,
        { polpoDir, outputDir: join(polpoDir, "output", "t1"), vaultStore: vault } as any, {
          settings: () => settings,
          openMachine: async () => ({ machine: remoteHarnessMachine({ driver: async () => driver, workDir: root, label: "box" }), computerId: "box", hold: () => () => {} }),
          runtimeFactory: (spec: any) => { specs.push(spec); return { harness: "claude-code", createSession: async () => { throw new Error("stop here"); } } as any; },
          recordUsage: async () => {},
          sleep: async () => {},
        } as any);
      await vi.waitFor(() => expect(specs.length).toBe(1), { timeout: 10_000 });
      expect(specs[0].effort).toBe("max");
      expect(specs[0].model).toBe("claude-opus-4-6");
      await handle.kill?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("REST, missions, playbooks, retries", () => {
  let tmpDir: string;
  let app: Hono;
  let orchestrator: Orchestrator;
  const savedKey = process.env.OPENAI_API_KEY;
  const api = (path: string) => `/api/v1${path}`;
  const jsonReq = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  beforeAll(async () => {
    // the OpenAI provider has credentials here; Mistral does not (an override to it is refused)
    process.env.OPENAI_API_KEY = "sk-test";
    delete process.env.MISTRAL_API_KEY;
    tmpDir = await mkdtemp(join(tmpdir(), "polpo-task-engine-"));
    await mkdir(join(tmpDir, ".polpo"), { recursive: true });
    const team = { name: "team", agents: [{ name: "writer", role: "Writer", model: "openai:gpt-5", reasoning: "low" }] };
    await writeFile(join(tmpDir, ".polpo", "polpo.json"), JSON.stringify({ project: "task-engine", team, settings: { maxRetries: 2, logLevel: "quiet" } }));
    const { Orchestrator: OrchestratorClass } = await import("../core/orchestrator.js");
    const { SSEBridge } = await import("../server/sse-bridge.js");
    const { createApp } = await import("../server/app.js");
    orchestrator = new OrchestratorClass(tmpDir);
    await orchestrator.initInteractive("task-engine", team as never);
    const sseBridge = new SSEBridge(orchestrator);
    sseBridge.start();
    app = createApp(orchestrator, sseBridge);
  }, 30_000);

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = savedKey;
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  test("POST /tasks: no field inherits; engineOverride is kept and returned", async () => {
    let res = await app.request(api("/tasks"), jsonReq("POST", { title: "Plain", description: "x", assignTo: "writer", draft: true }));
    expect(res.status).toBe(201);
    expect((await res.json()).data.engineOverride).toBeUndefined();
    res = await app.request(api("/tasks"), jsonReq("POST", { title: "Deep", description: "x", assignTo: "writer", draft: true, engineOverride: { effort: "high", model: "openai:gpt-5-mini" } }));
    expect(res.status).toBe(201);
    const id = (await res.json()).data.id;
    res = await app.request(api(`/tasks/${id}`));
    expect((await res.json()).data.engineOverride).toEqual({ effort: "high", model: "openai:gpt-5-mini" });
  });

  test("validation errors: effort outside the enum (400), a model the engine cannot use (400 INVALID_ENGINE_OVERRIDE), nothing created", async () => {
    let res = await app.request(api("/tasks"), jsonReq("POST", { title: "Bad effort", description: "x", assignTo: "writer", engineOverride: { effort: "ultra" } }));
    expect(res.status).toBe(400);
    res = await app.request(api("/tasks"), jsonReq("POST", { title: "Bad model", description: "x", assignTo: "writer", engineOverride: { model: "mystery-model" } }));
    expect(res.status).toBe(400);
    let body = await res.json();
    expect(body.code).toBe("INVALID_ENGINE_OVERRIDE");
    expect(body.error).toMatch(/Cannot infer provider/);
    res = await app.request(api("/tasks"), jsonReq("POST", { title: "No key", description: "x", assignTo: "writer", engineOverride: { model: "mistral:mistral-large-latest" } }));
    body = await res.json();
    expect(body.code).toBe("INVALID_ENGINE_OVERRIDE");
    expect(body.error).toMatch(/no credentials for provider mistral/);
    const titles = (await orchestrator.getStore().getAllTasks()).map((t) => t.title);
    expect(titles).not.toContain("Bad model");
    expect(titles).not.toContain("No key");
  });

  test("PATCH: set, refuse, clear with inheritEngine or null", async () => {
    let res = await app.request(api("/tasks"), jsonReq("POST", { title: "Patch me", description: "x", assignTo: "writer", draft: true }));
    const id = (await res.json()).data.id;
    res = await app.request(api(`/tasks/${id}`), jsonReq("PATCH", { engineOverride: { effort: "medium" } }));
    expect(res.status).toBe(200);
    expect((await res.json()).data.engineOverride).toEqual({ effort: "medium" });
    res = await app.request(api(`/tasks/${id}`), jsonReq("PATCH", { engineOverride: { model: "mystery-model" } }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_ENGINE_OVERRIDE");
    res = await app.request(api(`/tasks/${id}`), jsonReq("PATCH", { inheritEngine: true }));
    expect((await res.json()).data.engineOverride).toBeUndefined();
    await app.request(api(`/tasks/${id}`), jsonReq("PATCH", { engineOverride: { effort: "xhigh" } }));
    res = await app.request(api(`/tasks/${id}`), jsonReq("PATCH", { engineOverride: null }));
    expect((await res.json()).data.engineOverride).toBeUndefined();
  });

  test("the orchestrator's store forwards keepUpdatedAt (bookkeeping never marks a task as just updated)", async () => {
    const res = await app.request(api("/tasks"), jsonReq("POST", { title: "Keep my date", description: "x", assignTo: "writer", draft: true }));
    const id = (await res.json()).data.id;
    const before = (await orchestrator.getStore().getTask(id))!.updatedAt;
    await new Promise((r) => setTimeout(r, 20));
    await orchestrator.getStore().updateTask(id, { outcomes: [] }, { keepUpdatedAt: true });
    expect((await orchestrator.getStore().getTask(id))!.updatedAt).toBe(before);
    await orchestrator.getStore().updateTask(id, { outcomes: [] });
    expect((await orchestrator.getStore().getTask(id))!.updatedAt > before).toBe(true);
  });

  test("a retry keeps the override", async () => {
    const res = await app.request(api("/tasks"), jsonReq("POST", { title: "Retry me", description: "x", assignTo: "writer", draft: true, engineOverride: { effort: "high" } }));
    const id = (await res.json()).data.id;
    await orchestrator.getStore().unsafeSetStatus(id, "failed", "test");
    await orchestrator.retryTask(id);
    const after = await orchestrator.getStore().getTask(id);
    expect(after!.status).toBe("pending");
    expect(after!.engineOverride).toEqual({ effort: "high" });
  });

  test("missions: a task entry's override is checked when saved and copied to the task it creates", async () => {
    const data = (o: unknown) => JSON.stringify({ tasks: [{ title: "Think hard", description: "do it", assignTo: "writer", engineOverride: o }] });
    let res = await app.request(api("/missions"), jsonReq("POST", { data: data({ model: "mystery-model" }), name: "engine-mission-bad" }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_ENGINE_OVERRIDE");
    res = await app.request(api("/missions"), jsonReq("POST", { data: data({ effort: "ultra" }), name: "engine-mission-bad-effort" }));
    expect(res.status).toBe(400);
    res = await app.request(api("/missions"), jsonReq("POST", { data: data({ effort: "high" }), name: "engine-mission-ok" }));
    expect(res.status).toBe(201);
    const missionId = (await res.json()).data.id;
    // PATCH /missions/:id/tasks/:title: set, refuse, clear
    res = await app.request(api(`/missions/${missionId}/tasks/${encodeURIComponent("Think hard")}`), jsonReq("PATCH", { engineOverride: { model: "mystery-model" } }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_ENGINE_OVERRIDE");
    res = await app.request(api(`/missions/${missionId}/tasks/${encodeURIComponent("Think hard")}`), jsonReq("PATCH", { engineOverride: { effort: "max", model: "openai:gpt-5-mini" } }));
    expect(res.status).toBe(200);
    expect(JSON.parse((await res.json()).data.data).tasks[0].engineOverride).toEqual({ effort: "max", model: "openai:gpt-5-mini" });
    await orchestrator.executeMission(missionId);
    const task = (await orchestrator.getStore().getAllTasks()).find((t) => t.title === "Think hard" && t.missionId === missionId);
    expect(task!.engineOverride).toEqual({ effort: "max", model: "openai:gpt-5-mini" });
  });

  test("missions: a task entry's outputStorage is copied to the task it creates (absent: inherited)", async () => {
    const data = JSON.stringify({ tasks: [
      { title: "Keep it on the bucket", description: "do it", assignTo: "writer", outputStorage: "bucket" },
      { title: "Inherit storage", description: "do it", assignTo: "writer" },
    ] });
    const res = await app.request(api("/missions"), jsonReq("POST", { data, name: "output-storage-mission" }));
    expect(res.status).toBe(201);
    const missionId = (await res.json()).data.id;
    await orchestrator.executeMission(missionId);
    const tasks = (await orchestrator.getStore().getAllTasks()).filter((t) => t.missionId === missionId);
    expect(tasks.find((t) => t.title === "Keep it on the bucket")!.outputStorage).toBe("bucket");
    expect(tasks.find((t) => t.title === "Inherit storage")!.outputStorage).toBeUndefined();
  });

  test("playbooks: {{param}} templating in a task entry's engineOverride", async () => {
    const playbook = {
      name: "deep-review",
      description: "Review with a chosen effort",
      parameters: [{ name: "effort", description: "Reasoning effort", default: "inherit" }, { name: "topic", description: "What to review", required: true }],
      mission: { tasks: [{ title: "Review {{topic}}", description: "Review {{topic}}", assignTo: "writer", engineOverride: { effort: "{{effort}}" } }] },
    };
    let res = await app.request(api("/playbooks"), jsonReq("POST", playbook));
    expect(res.status).toBe(201);
    res = await app.request(api("/playbooks/deep-review/run"), jsonReq("POST", { params: { topic: "docs", effort: "high" } }));
    expect(res.status).toBe(201);
    let task = (await orchestrator.getStore().getAllTasks()).find((t) => t.title === "Review docs");
    expect(task!.engineOverride).toEqual({ effort: "high" });
    // the default "inherit": no override (the agent's effort)
    res = await app.request(api("/playbooks/deep-review/run"), jsonReq("POST", { params: { topic: "code" } }));
    expect(res.status).toBe(201);
    task = (await orchestrator.getStore().getAllTasks()).find((t) => t.title === "Review code");
    expect(task!.engineOverride).toBeUndefined();
    // a value outside the enum: refused
    res = await app.request(api("/playbooks/deep-review/run"), jsonReq("POST", { params: { topic: "ops", effort: "ultra" } }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_ENGINE_OVERRIDE");
    expect((await orchestrator.getStore().getAllTasks()).some((t) => t.title === "Review ops")).toBe(false);
  });
});

describe("MCP: effort / model / inherit_engine", () => {
  function fake() {
    const calls: Array<{ method: string; path: string; body?: any }> = [];
    const task: any = { id: "t9", title: "Deep", status: "draft", assignTo: "writer", description: "x", engineOverride: { effort: "high" } };
    const reply = (status: number, body: unknown): ApiResponse => ({ status, body, headers: new Headers() });
    const api: McpDeps["api"] = vi.fn(async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      const p = new URL(path, "http://x").pathname.replace(/^\/api\/v1/, "");
      if (p === "/agents") return reply(200, { ok: true, data: [{ name: "writer" }] });
      if (p === "/tasks" && method === "POST") {
        const b = body as any;
        if (b.engineOverride?.model === "mystery-model") return reply(400, { ok: false, error: "engineOverride.model: Cannot infer provider", code: "INVALID_ENGINE_OVERRIDE" });
        return reply(201, { ok: true, data: { ...b, id: "t10", status: "pending" } });
      }
      if (p === "/tasks/t9" && method === "GET") return reply(200, { ok: true, data: { ...task } });
      if (p === "/tasks/t9" && method === "PATCH") { task.engineOverride = (body as any).engineOverride ?? undefined; return reply(200, { ok: true, data: { ...task } }); }
      return reply(404, { ok: false, error: "not found", code: "NOT_FOUND" });
    });
    return { calls, api };
  }
  const call = async (f: ReturnType<typeof fake>, name: string, args: Record<string, unknown>) => {
    const res = await handleMcpRequest(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }), { api: f.api, version: "x", pollIntervalMs: 5 } as McpDeps);
    return (await res.json()).result;
  };

  test("polpo_task_create maps effort / model to engineOverride; a refused model explains how to fix it", async () => {
    const f = fake();
    const made = await call(f, "polpo_task_create", { title: "Deep", description: "x", assignTo: "writer", effort: "high" });
    expect(made.isError).toBeFalsy();
    expect(f.calls.find((c) => c.method === "POST")!.body.engineOverride).toEqual({ effort: "high" });
    expect(made.content[0].text).toMatch(/engine override: effort high/);
    const plain = await call(f, "polpo_task_create", { title: "Plain", description: "x", assignTo: "writer" });
    expect(plain.isError).toBeFalsy();
    expect(f.calls.filter((c) => c.method === "POST").at(-1)!.body.engineOverride).toBeUndefined();
    const bad = await call(f, "polpo_task_create", { title: "Bad", description: "x", assignTo: "writer", model: "mystery-model" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/polpo_agents_get/);
  });

  test("polpo_task_update changes only the given field (the other stays); inherit_engine drops the override", async () => {
    const f = fake();
    let r = await call(f, "polpo_task_update", { id: "t9", model: "openai:gpt-5-mini" });
    expect(r.structuredContent.changed).toEqual(["engineOverride"]);
    expect(f.calls.find((c) => c.method === "PATCH")!.body).toEqual({ engineOverride: { effort: "high", model: "openai:gpt-5-mini" } });
    r = await call(f, "polpo_task_update", { id: "t9", inherit_engine: true });
    expect(f.calls.filter((c) => c.method === "PATCH").at(-1)!.body).toEqual({ engineOverride: null });
    expect(r.structuredContent.changed).toEqual(["engineOverride"]);
    expect(engineOverrideFromArgs({}, { effort: "low" })).toBeUndefined();
    expect(engineOverrideLine(undefined)).toBe("engine: effort and model as the agent");
    expect(engineOverrideLine({ effort: "medium" })).toBe("engine: effort medium (override) · model as the agent");
  });
});

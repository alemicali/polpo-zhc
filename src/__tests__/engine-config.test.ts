/**
 * Gateways and engine profiles as configuration (src/server/engine-config.ts, routes/engines.ts):
 * persistence in settings with a version stamp and a change log, read-only derived entries, secrets
 * refused, usage checks on delete, the default profile, budgets, the resolution preview, a mission's
 * selections, and the migrations (env / OAuth secrets into the vault, clone agents into profiles).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEngineCatalog, gatewayBudgetStatus, type AgentConfig, type Mission, type Task } from "@polpo-ai/core";
import { EngineConfigService } from "../server/engine-config.js";
import { engineRoutes } from "../server/routes/engines.js";
import { FileEngineChangeStore } from "../stores/engine-change-store.js";
import { migrateCloneAgents } from "../server/engine-migrations.js";
import { loadGatewayEnvSecrets, migrateProviderSecrets } from "../vault/application-secrets.js";

const harnesses = {
  enabled: ["claude-code", "codex", "opencode"],
  opencode: { auth: "api-key", provider: "anthropic", credentialRef: { owner: "polpo-infra", service: "anthropic-api" } },
  "claude-code": { auth: "api-key", credentialRef: { owner: "polpo-infra", service: "anthropic-api" }, model: "claude-sonnet-4-5" },
  codex: { auth: "chatgpt", credentialRef: { owner: "nina", service: "codex-chatgpt" }, model: "gpt-6.2-sol" },
};

function memoryVault(seed: Record<string, Record<string, string>> = {}) {
  const m = new Map<string, any>(Object.entries(seed).map(([k, credentials]) => [k, { type: "api_key", credentials }]));
  return {
    m,
    get: async (o: string, s: string) => m.get(`${o}/${s}`),
    set: async (o: string, s: string, e: any) => { m.set(`${o}/${s}`, e); },
    remove: async (o: string, s: string) => m.delete(`${o}/${s}`),
    getAllForAgent: async (o: string) => Object.fromEntries([...m].filter(([k]) => k.startsWith(`${o}/`)).map(([k, v]) => [k.slice(o.length + 1), v])),
    list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
  } as any;
}

let dir: string;
let settings: Record<string, unknown>;
let agents: AgentConfig[];
let tasks: Task[];
let missions: Mission[];
let events: any[];
let vault: ReturnType<typeof memoryVault>;

function service(): EngineConfigService {
  return new EngineConfigService({
    settings: () => settings as never,
    catalog: async () => buildEngineCatalog({ settings: settings as never, agents }),
    saveSettingsKey: async (key, value) => { if (value === undefined) delete settings[key]; else settings[key] = structuredClone(value); },
    changes: new FileEngineChangeStore(() => dir),
    agents: async () => agents,
    missions: async () => missions,
    tasks: async () => tasks,
    vault: () => vault,
    emit: (e, p) => events.push([e, p]),
    now: () => new Date("2026-11-30T10:00:00.000Z"),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "polpo-engines-"));
  settings = { harnesses };
  agents = [{ name: "nina", role: "Builder", engine: { harness: "claude-code" } } as AgentConfig];
  tasks = [];
  missions = [];
  events = [];
  vault = memoryVault({ "polpo-infra/cloudflare-workers-ai": { apiKey: "cfut_x" } });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cf = {
  id: "cf-workers-ai", label: "Cloudflare Workers AI", kind: "custom", format: "openai-chat", baseUrl: "https://gateway.ai.cloudflare.com/v1/a/p/workers-ai/v1",
  credentialRef: { owner: "polpo-infra", service: "cloudflare-workers-ai" }, budget: { monthlyUsd: 50 },
};

describe("gateways", () => {
  it("create: stored in settings.gateways with version 1, logged with who and when, credential checked", async () => {
    const s = service();
    const r = await s.saveGateway(cf, { create: true, by: "person:hello@polpo.sh" });
    expect(r.gateway).toMatchObject({ id: "cf-workers-ai", version: 1, updatedBy: "person:hello@polpo.sh", source: "settings" });
    expect(r.warnings).toEqual([]);
    expect((settings.gateways as any[])[0]).toMatchObject({ id: "cf-workers-ai", budget: { monthlyUsd: 50, levels: [{ atPercent: 80, action: "alert" }, { atPercent: 100, action: "hold-new" }] } });
    const view = await s.getGateway("cf-workers-ai");
    expect(view).toMatchObject({ origin: "settings", editable: true, credential: { status: "present" } });
    expect(events).toEqual([["engine:changed", expect.objectContaining({ kind: "gateway", id: "cf-workers-ai", action: "created", version: 1 })]]);
    expect(JSON.parse(readFileSync(join(dir, "engine-changes.json"), "utf-8")).changes).toHaveLength(1);
  });

  it("update: a new version, the changed fields and before / after in the history", async () => {
    const s = service();
    await s.saveGateway(cf, { create: true });
    await s.saveGateway({ ...cf, label: "CF", budget: { monthlyUsd: 80 } }, { id: "cf-workers-ai", by: "polpo" });
    const h = s.history({ kind: "gateway", id: "cf-workers-ai" });
    expect(h.map((c) => [c.version, c.action])).toEqual([[2, "update"], [1, "create"]]);
    expect(h[0]!.fields).toEqual(["budget", "label"]);
    expect((h[0]!.before as any).label).toBe("Cloudflare Workers AI");
  });

  it("secrets are refused; a missing vault entry is a warning; env / OAuth ids are read-only", async () => {
    const s = service();
    await expect(s.saveGateway({ ...cf, apiKey: "sk-123" }, { create: true })).rejects.toThrow(/secrets never go in a gateway/);
    const r = await s.saveGateway({ ...cf, id: "cf2", credentialRef: { owner: "polpo-infra", service: "nope" } }, { create: true });
    expect(r.warnings.join(" ")).toMatch(/No vault entry polpo-infra \/ nope/);
    await expect(s.saveGateway(cf, { create: true }).then(() => s.saveGateway(cf, { create: true }))).rejects.toThrow(/already exists/);
  });

  it("derived gateways are listed read-only and cannot be deleted", async () => {
    const s = service();
    const list = await s.list();
    expect(list.gateways.find((g) => g.id === "anthropic-api")).toMatchObject({ origin: "derived", editable: false });
    await expect(s.deleteGateway("anthropic-api")).rejects.toThrow(/derived/);
  });

  it("delete refuses a gateway profiles use (unless forced)", async () => {
    const s = service();
    await s.saveGateway(cf, { create: true });
    await s.saveProfile({ id: "glm", harness: "opencode", gateway: "cf-workers-ai", model: "@cf/zai-org/glm-5.3" }, { create: true });
    await expect(s.deleteGateway("cf-workers-ai")).rejects.toMatchObject({ status: 409, code: "IN_USE" });
    const r = await s.deleteGateway("cf-workers-ai", { force: true });
    expect(r.change).toMatchObject({ action: "delete", version: 2 });
    expect(settings.gateways).toBeUndefined();
  });
});

describe("profiles", () => {
  it("create checks the engine can run (gateway known, compatible); usage blocks delete; default profile", async () => {
    const s = service();
    await s.saveGateway(cf, { create: true });
    await expect(s.saveProfile({ id: "x", harness: "claude-code", gateway: "cf-workers-ai" }, { create: true })).rejects.toThrow(/Anthropic format/);
    await expect(s.saveProfile({ id: "y", harness: "opencode", gateway: "nope" }, { create: true })).rejects.toThrow(/unknown gateway/);
    const r = await s.saveProfile({ id: "glm", harness: "opencode", gateway: "cf-workers-ai", model: "@cf/zai-org/glm-5.3", computers: ["studio"] }, { create: true });
    expect(r.profile.version).toBe(1);
    expect(r.warnings.join(" ")).toMatch(/studio are not this instance's computers/);
    agents.push({ name: "kimi", role: "x", engineProfile: "glm" } as AgentConfig);
    tasks.push({ id: "t1", title: "T", status: "pending", assignTo: "nina", engineOverride: { profile: "glm" } } as Task);
    const view = await s.getProfile("glm");
    expect(view.usage).toMatchObject({ agents: ["kimi"], tasks: [{ id: "t1", title: "T" }], default: false });
    await expect(s.deleteProfile("glm")).rejects.toMatchObject({ code: "IN_USE" });
    await s.setDefaultProfile("glm");
    expect(settings.defaultEngineProfile).toBe("glm");
    await expect(s.setDefaultProfile("nope")).rejects.toThrow(/unknown engine profile/);
    await s.deleteProfile("glm", { force: true });
    expect(settings.defaultEngineProfile).toBeUndefined();
  });

  it("resolve preview: the agent with a run-level profile", async () => {
    const s = service();
    await s.saveGateway(cf, { create: true });
    await s.saveProfile({ id: "glm", harness: "opencode", gateway: "cf-workers-ai", model: "@cf/zai-org/glm-5.3" }, { create: true });
    const r = await s.resolve({ agent: "nina", run: "glm" });
    expect(r.profileDriven).toBe(true);
    expect(r.resolved).toMatchObject({ harness: "opencode", profile: "glm", gateway: "cf-workers-ai" });
    expect(r.agent.engine).toMatchObject({ harness: "opencode", model: "@cf/zai-org/glm-5.3" });
  });

  it("budgets list each gateway with a budget", async () => {
    const s = new EngineConfigService({ ...(service() as any).deps, budget: async (g: any) => gatewayBudgetStatus(g, 45) });
    await s.saveGateway(cf, { create: true });
    expect(await s.budgets()).toEqual([expect.objectContaining({ gateway: "cf-workers-ai", spentUsd: 45, percent: 90, holdsNew: false })]);
  });
});

describe("REST /engines", () => {
  function app() {
    const svc = service();
    let missionData = JSON.stringify({ tasks: [{ title: "A" }] });
    return {
      svc,
      mission: () => JSON.parse(missionData),
      app: engineRoutes({
        service: () => svc,
        author: () => "person:hello@polpo.sh",
        getMission: async (id) => (id === "m1" ? { id: "m1", name: "M", data: missionData, status: "draft" } as Mission : undefined),
        updateMission: async (_id, u) => { missionData = u.data; return { id: "m1", name: "M", data: missionData } as Mission; },
        migrateSecrets: async ({ dryRun }) => ({ dryRun, items: [], moved: 0 }),
        migrateClones: async ({ dryRun }) => ({ dryRun, steps: [] }),
      }),
    };
  }
  const send = (a: ReturnType<typeof app>["app"], method: string, path: string, body?: unknown) =>
    a.request(path, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

  it("CRUD gateways and profiles, history, errors as { ok: false, code }", async () => {
    const { app: a } = app();
    let r = await send(a, "POST", "/gateways", cf);
    expect(r.status).toBe(201);
    r = await send(a, "POST", "/gateways", cf);
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ ok: false, code: "EXISTS" });
    r = await send(a, "POST", "/gateways", { ...cf, id: "bad", token: "x" });
    expect(r.status).toBe(400);
    r = await send(a, "POST", "/profiles", { id: "glm", harness: "opencode", gateway: "cf-workers-ai" });
    expect(r.status).toBe(201);
    r = await send(a, "PUT", "/profiles/glm", { harness: "opencode", gateway: "cf-workers-ai", params: { effort: "low" } });
    expect((await r.json()).data.profile).toMatchObject({ version: 2, updatedBy: "person:hello@polpo.sh" });
    r = await send(a, "GET", "/");
    const all = (await r.json()).data;
    expect(all.profiles.find((p: any) => p.id === "glm")).toMatchObject({ origin: "settings", editable: true });
    r = await send(a, "GET", "/history?kind=profile&id=glm");
    expect((await r.json()).data.changes).toHaveLength(2);
    r = await send(a, "DELETE", "/profiles/glm");
    expect(r.status).toBe(200);
    r = await send(a, "GET", "/profiles/glm");
    expect(r.status).toBe(404);
    r = await send(a, "POST", "/resolve", { agent: "nina" });
    expect((await r.json()).data).toMatchObject({ profileDriven: false, resolved: { harness: "claude-code" } });
  });

  it("the safety switch: POST enable / disable, PUT enabled (absent keeps it), GET enabled + paused tasks, history, events, derived refused", async () => {
    const resumedFor: string[] = [];
    const svc = new EngineConfigService({ ...(service() as any).deps, resumePausedFor: async (id: string) => { resumedFor.push(id); return ["t-paused"]; } });
    const a = engineRoutes({
      service: () => svc, author: () => "person:hello@polpo.sh",
      getMission: async () => undefined, updateMission: async () => { throw new Error("no"); },
      migrateSecrets: async ({ dryRun }) => ({ dryRun, items: [], moved: 0 }), migrateClones: async ({ dryRun }) => ({ dryRun, steps: [] }),
    });
    await send(a, "POST", "/gateways", cf);
    await send(a, "POST", "/profiles", { id: "glm", harness: "opencode", gateway: "cf-workers-ai" });
    agents.push({ name: "kimi", role: "x", engineProfile: "glm" } as AgentConfig);
    tasks.push({ id: "t1", title: "Open", status: "pending", assignTo: "nina", engineOverride: { profile: "glm" } } as Task);
    events.length = 0;

    let r = await send(a, "POST", "/profiles/glm/disable");
    expect(r.status).toBe(200);
    let d = (await r.json()).data;
    expect(d).toMatchObject({ enabled: false, resumed: [], profile: { id: "glm", enabled: false, version: 2 }, usage: { agents: ["kimi"], tasks: [{ id: "t1" }] } });
    expect(d.warnings.join(" ")).toMatch(/new runs are paused until it is enabled again \(runs already going are not stopped\)/);
    expect((settings.engineProfiles as any[])[0].enabled).toBe(false);
    expect(events).toContainEqual(["engine:changed", expect.objectContaining({ kind: "profile", id: "glm", action: "disabled", by: "person:hello@polpo.sh", inUse: { agents: 1, tasks: 1 } })]);

    // GET: enabled false, healthy (no problem for being disabled), the tasks paused for it
    tasks.push({ id: "t-paused", title: "Paused", status: "paused", assignTo: "kimi", pause: { at: "2026-11-30T10:00:00.000Z", from: "pending", engineProfile: { id: "glm" } } } as Task);
    r = await send(a, "GET", "/profiles/glm");
    expect((await r.json()).data).toMatchObject({ enabled: false, pausedTasks: 1 });
    expect(((await (await send(a, "GET", "/profiles/glm")).json()).data.problem)).toBeUndefined();

    // a replace that says nothing about the switch keeps it off; choosing it stays allowed
    r = await send(a, "PUT", "/profiles/glm", { harness: "opencode", gateway: "cf-workers-ai", params: { effort: "low" } });
    expect((await r.json()).data.profile.enabled).toBe(false);
    r = await send(a, "PUT", "/default", { profile: "glm" });
    expect(r.status).toBe(200);

    // disabling again: nothing changes
    r = await send(a, "POST", "/profiles/glm/disable");
    d = (await r.json()).data;
    expect(d.change).toBeUndefined();

    r = await send(a, "POST", "/profiles/glm/enable");
    d = (await r.json()).data;
    expect(d).toMatchObject({ enabled: true, resumed: ["t-paused"] });
    expect(d.profile.enabled).toBeUndefined();
    expect(resumedFor).toEqual(["glm"]);
    expect(events.at(-1)).toEqual(["engine:changed", expect.objectContaining({ action: "enabled", resumed: 1 })]);

    // PUT enabled: false is the same switch (logged as disable)
    r = await send(a, "PUT", "/profiles/glm", { harness: "opencode", gateway: "cf-workers-ai", params: { effort: "low" }, enabled: false });
    expect((await r.json()).data.change.action).toBe("disable");
    expect(events.at(-1)).toEqual(["engine:changed", expect.objectContaining({ action: "disabled" })]);

    // history: who and when, as enable / disable
    r = await send(a, "GET", "/history?kind=profile&id=glm");
    const changes = (await r.json()).data.changes as any[];
    expect(changes.map((c) => c.action)).toEqual(["disable", "enable", "update", "disable", "create"]);
    expect(changes[1]).toMatchObject({ by: "person:hello@polpo.sh", at: "2026-11-30T10:00:00.000Z", fields: ["enabled"] });

    // derived profiles are always enabled; unknown ones 404
    r = await send(a, "POST", "/profiles/claude-code/disable");
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: "READ_ONLY" });
    r = await send(a, "POST", "/profiles/nope/disable");
    expect(r.status).toBe(404);
    expect((await (await send(a, "GET", "/")).json()).data.profiles.find((p: any) => p.origin === "derived")).toMatchObject({ enabled: true, pausedTasks: 0 });
  });

  it("a mission's selections: set, merge per agent, clear", async () => {
    const x = app();
    await send(x.app, "POST", "/gateways", cf);
    await send(x.app, "POST", "/profiles", { id: "glm", harness: "opencode", gateway: "cf-workers-ai" });
    let r = await send(x.app, "PUT", "/missions/m1", { engineProfile: "glm", agentEngineProfiles: { nina: { profile: "glm", params: { effort: "high" } } } });
    expect(r.status).toBe(200);
    expect(x.mission()).toMatchObject({ engineProfile: "glm", agentEngineProfiles: { nina: { profile: "glm" } } });
    r = await send(x.app, "PUT", "/missions/m1", { agentEngineProfiles: { nina: null } });
    expect(x.mission().agentEngineProfiles).toBeUndefined();
    r = await send(x.app, "PUT", "/missions/m1", { engineProfile: "Not An Id" });
    expect(r.status).toBe(400);
    r = await send(x.app, "PUT", "/missions/nope", { engineProfile: null });
    expect(r.status).toBe(404);
  });
});

describe("migration: env / OAuth secrets into the vault", () => {
  it("env keys go to $gateways (idempotent, dry run first); the read path fills unset env variables", async () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "sk-ant-live" };
    const detected = [{ name: "anthropic", source: "env" as const, envVar: "ANTHROPIC_API_KEY" }, { name: "openai", source: "env" as const, envVar: "OPENAI_API_KEY" }];
    const dry = await migrateProviderSecrets(vault, detected, { dryRun: true, env });
    expect(dry.items.filter((i) => i.kind === "env")).toEqual([
      expect.objectContaining({ id: "env-anthropic", status: "would-move", target: { owner: "$gateways", service: "env-anthropic" } }),
      expect.objectContaining({ id: "env-openai", status: "missing" }),
    ]);
    expect(vault.m.has("$gateways/env-anthropic")).toBe(false);
    const done = await migrateProviderSecrets(vault, detected, { env });
    expect(done.items.find((i) => i.id === "env-anthropic")!.status).toBe("moved");
    expect(vault.m.get("$gateways/env-anthropic").credentials).toEqual({ apiKey: "sk-ant-live", envVar: "ANTHROPIC_API_KEY" });
    const again = await migrateProviderSecrets(vault, detected, { env });
    expect(again.items.find((i) => i.id === "env-anthropic")!.status).toBe("already");
    // a fresh process without the env file: the vault's key fills the variable
    const fresh: NodeJS.ProcessEnv = {};
    expect(await loadGatewayEnvSecrets(vault, fresh)).toEqual(["ANTHROPIC_API_KEY"]);
    expect(fresh.ANTHROPIC_API_KEY).toBe("sk-ant-live");
    // an explicit env value is left alone
    const explicit: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "other" };
    await loadGatewayEnvSecrets(vault, explicit);
    expect(explicit.ANTHROPIC_API_KEY).toBe("other");
  });
});

describe("migration: clone agents into profiles", () => {
  it("dry run plans; apply creates the profile, remaps open tasks and missions, disables the clone; idempotent", async () => {
    agents = [
      { name: "nina", role: "Builder", engine: { harness: "claude-code" }, skills: ["design"] } as AgentConfig,
      { name: "nina-ds", role: "Builder (DeepSeek)", engine: { harness: "codex", model: "gpt-6.2-codex", effort: "high" } } as AgentConfig,
    ];
    tasks = [
      { id: "t1", title: "Open", status: "pending", assignTo: "nina-ds", engineOverride: { effort: "low" } } as Task,
      { id: "t2", title: "Done", status: "done", assignTo: "nina-ds" } as Task,
    ];
    missions = [{ id: "m1", name: "Weekly", status: "recurring", data: JSON.stringify({ tasks: [{ title: "A", assignTo: "nina-ds" }, { title: "B", assignTo: "nina" }] }) } as Mission];
    const svc = service();
    const updatedTasks: any[] = [];
    const deps = {
      catalog: async () => buildEngineCatalog({ settings: settings as never, agents }), engines: svc,
      agents: async () => agents, tasks: async () => tasks, missions: async () => missions,
      updateAgent: async (name: string, u: any) => { Object.assign(agents.find((a) => a.name === name)!, u); },
      updateTask: async (id: string, u: any) => { updatedTasks.push([id, u]); Object.assign(tasks.find((t) => t.id === id)!, u); },
      updateMission: async (id: string, u: any) => { missions.find((m) => m.id === id)!.data = u.data; },
    };
    const plan = await migrateCloneAgents(deps, {});
    expect(plan.dryRun).toBe(true);
    const step = plan.steps.find((s) => s.clone === "nina-ds")!;
    expect(step).toMatchObject({ base: "nina", status: "planned", tasks: [{ id: "t1" }], missions: [{ id: "m1", tasks: ["A"] }] });
    expect(step.definition).toMatchObject({ id: "nina-ds", harness: "codex", gateway: "chatgpt-nina", model: "gpt-6.2-codex", params: { effort: "high" } });
    expect(plan.steps.find((s) => s.clone === "kimi-k3")).toMatchObject({ status: "skipped" });
    expect(settings.engineProfiles).toBeUndefined();

    const done = await migrateCloneAgents(deps, { dryRun: false, by: "person:hello@polpo.sh" });
    expect(done.steps.find((s) => s.clone === "nina-ds")!.status).toBe("migrated");
    expect((settings.engineProfiles as any[])[0]).toMatchObject({ id: "nina-ds", harness: "codex", version: 1 });
    expect(tasks[0]).toMatchObject({ assignTo: "nina", engineOverride: { effort: "low", profile: "nina-ds" } });
    expect(tasks[1]!.assignTo).toBe("nina-ds");
    expect(JSON.parse(missions[0]!.data).tasks).toEqual([{ title: "A", assignTo: "nina", engineOverride: { profile: "nina-ds" } }, { title: "B", assignTo: "nina" }]);
    expect(agents.find((a) => a.name === "nina-ds")).toMatchObject({ disabled: true });
    expect(agents).toHaveLength(2);

    const again = await migrateCloneAgents(deps, { dryRun: false });
    expect(again.steps.find((s) => s.clone === "nina-ds")!.status).toBe("done");
  });
});

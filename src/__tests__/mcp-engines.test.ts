/**
 * Gateways and engine profiles through MCP (src/server/mcp-server/engines.ts, engine-cards.ts) end
 * to end over the real /engines routes, the task `profile` arguments, the engines card, Polpo's chat
 * (bridged tools, the "engines" group) and the playground / benchmark / suite variant engineProfile.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEngineCatalog, parseVariantOverrides, type AgentConfig, type Mission } from "@polpo-ai/core";
import { handleMcpRequest, type ApiResponse, type McpDeps } from "../server/mcp.js";
import { EngineConfigService } from "../server/engine-config.js";
import { engineRoutes } from "../server/routes/engines.js";
import { FileEngineChangeStore } from "../stores/engine-change-store.js";
import { buildEngineCard, engineCardText } from "../server/mcp-engine-card.js";
import { engineOverrideFromArgs, engineOverrideLine } from "../server/mcp-server/tasks.js";
import { applySuiteOverrides } from "../core/agent-suite-context.js";

const harnesses = {
  enabled: ["claude-code", "codex"],
  "claude-code": { auth: "api-key", credentialRef: { owner: "polpo-infra", service: "anthropic-api" }, model: "claude-sonnet-4-5" },
  codex: { auth: "chatgpt", credentialRef: { owner: "nina", service: "codex-chatgpt" }, model: "gpt-6.2-sol" },
};

let dir: string;
let settings: Record<string, unknown>;
let agents: AgentConfig[];
let missionData: string;
let calls: Array<{ method: string; path: string; body?: any }>;

function api(): McpDeps["api"] {
  const vault = { get: async (o: string, s: string) => (o === "polpo-infra" && s === "cf" ? { type: "api_key", credentials: { apiKey: "x" } } : undefined) } as any;
  const svc = new EngineConfigService({
    settings: () => settings as never,
    catalog: async () => buildEngineCatalog({ settings: settings as never, agents }),
    saveSettingsKey: async (k, v) => { if (v === undefined) delete settings[k]; else settings[k] = structuredClone(v); },
    changes: new FileEngineChangeStore(() => dir),
    agents: async () => agents, missions: async () => [{ id: "m1", name: "Weekly", status: "draft", data: missionData } as Mission], tasks: async () => [],
    vault: () => vault,
  });
  const engines = engineRoutes({
    service: () => svc,
    getMission: async (id) => (id === "m1" ? { id: "m1", name: "Weekly", data: missionData } as Mission : undefined),
    updateMission: async (_id, u) => { missionData = u.data; return { id: "m1", name: "Weekly", data: missionData } as Mission; },
    migrateSecrets: async ({ dryRun }) => ({ dryRun, items: [{ kind: "env", id: "env-anthropic", provider: "anthropic", envVar: "ANTHROPIC_API_KEY", target: { owner: "$gateways", service: "env-anthropic" }, status: dryRun ? "would-move" : "moved" }], moved: dryRun ? 0 : 1 }),
    migrateClones: async ({ dryRun }) => ({ dryRun, steps: [{ clone: "nina-ds", base: "nina", profile: "nina-ds", status: dryRun ? "planned" : "migrated", gateways: [], tasks: [{ id: "t1", title: "T", status: "pending" }], missions: [], disabled: !dryRun, warnings: [], definition: { id: "nina-ds", harness: "codex", gateway: "chatgpt-nina" } }] }),
  });
  const reply = (status: number, body: unknown): ApiResponse => ({ status, body, headers: new Headers() });
  return async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body });
    const url = new URL(path, "http://x");
    const p = url.pathname.replace(/^\/api\/v1/, "");
    if (p.startsWith("/engines")) {
      const res = await engines.request(`${p.slice("/engines".length) || "/"}${url.search}`, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return reply(res.status, await res.json());
    }
    if (p.startsWith("/agents/") && method === "PATCH") {
      const name = decodeURIComponent(p.slice("/agents/".length));
      const a = agents.find((x) => x.name === name);
      if (!a) return reply(404, { ok: false, error: "Agent not found", code: "NOT_FOUND" });
      Object.assign(a, { engineProfile: (body as any).engineProfile ?? undefined });
      return reply(200, { ok: true, data: a });
    }
    if (p === "/config/appearance" || p.startsWith("/config")) return reply(200, { ok: true, data: {} });
    return reply(404, { ok: false, error: "not found", code: "NOT_FOUND" });
  };
}

async function call(name: string, args: Record<string, unknown>) {
  const res = await handleMcpRequest(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), { api: deps.api, version: "x", pollIntervalMs: 5, dashboardUrl: "https://polpo.example" } as McpDeps);
  return (await res.json()).result;
}
let deps: { api: McpDeps["api"] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "polpo-mcp-engines-"));
  settings = { harnesses };
  agents = [{ name: "nina", role: "Builder", engine: { harness: "claude-code" } } as AgentConfig];
  missionData = JSON.stringify({ tasks: [{ title: "A" }] });
  calls = [];
  deps = { api: api() };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cf = { id: "cf", label: "Cloudflare", kind: "custom", format: "openai-chat", baseUrl: "https://gateway.ai.cloudflare.com/v1/a/p/workers-ai/v1", credentialRef: { owner: "polpo-infra", service: "cf" }, budget: { monthlyUsd: 40 } };

describe("MCP engine tools over /engines", () => {
  it("save a gateway and a profile, list them, assign, resolve, delete", async () => {
    let r = await call("polpo_engine_gateway_save", { gateway: cf, create: true });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/Saved gateway cf \(v1\)/);
    r = await call("polpo_engine_profile_save", { profile: { id: "bad", harness: "claude-code", gateway: "cf" }, create: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Anthropic format/);
    r = await call("polpo_engine_profile_save", { profile: { id: "glm", label: "GLM-5.3", harness: "opencode", gateway: "cf", model: "@cf/zai-org/glm-5.3" }, create: true });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/opencode is not enabled/);
    r = await call("polpo_engine_assign", { agent: "nina", profile: "glm" });
    expect(r.structuredContent).toEqual({ level: "agent", target: "nina", profile: "glm" });
    expect(agents[0]!.engineProfile).toBe("glm");
    r = await call("polpo_engine_assign", { mission_id: "m1", mission_agent: "nina", profile: { profile: "glm", params: { effort: "high" } } });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(missionData).agentEngineProfiles).toEqual({ nina: { profile: "glm", params: { effort: "high" } } });
    r = await call("polpo_engines_list", { history_of: "glm" });
    expect(r.content[0].text).toMatch(/profile glm \(GLM-5.3\): OpenCode via cf · @cf\/zai-org\/glm-5.3 .*agents nina/);
    expect(r.content[0].text).toMatch(/gateway cf \(Cloudflare\): custom .*key polpo-infra\/cf present/);
    expect(r.content[0].text).toMatch(/v1 create/);
    r = await call("polpo_engine_resolve", { agent: "nina" });
    expect(r.structuredContent).toMatchObject({ profileDriven: true, resolved: { harness: "opencode", profile: "glm", gateway: "cf" } });
    // the next run with another model: a custom engine, not glm any more (the trace still names it)
    r = await call("polpo_engine_resolve", { agent: "nina", run: { model: "@cf/moonshot/kimi-k3" } });
    expect((r.structuredContent as any).resolved.profile).toBeUndefined();
    expect(r.content[0].text).toMatch(/custom engine, no profile/);
    expect(r.content[0].text).toMatch(/- agent: profile glm/);
    // only the effort: still glm
    r = await call("polpo_engine_resolve", { agent: "nina", run: { params: { effort: "low" } } });
    expect(r.structuredContent).toMatchObject({ resolved: { profile: "glm" } });
    r = await call("polpo_engine_delete", { kind: "profile", id: "glm" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/confirm: true/);
    r = await call("polpo_engine_delete", { kind: "profile", id: "glm", confirm: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/in use/);
    r = await call("polpo_engine_delete", { kind: "profile", id: "glm", confirm: true, force: true });
    expect(r.isError).toBeFalsy();
  });

  it("the safety switch: disabling asks confirm, lists show DISABLED, resolve says DISABLED, the card marks it; enabling turns it back", async () => {
    await call("polpo_engine_gateway_save", { gateway: cf, create: true });
    await call("polpo_engine_profile_save", { profile: { id: "glm", harness: "opencode", gateway: "cf", model: "@cf/zai-org/glm-5.3" }, create: true });
    await call("polpo_engine_assign", { agent: "nina", profile: "glm" });
    let r = await call("polpo_engine_profile_enable", { id: "glm", enabled: false });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/confirm: true/);
    r = await call("polpo_engine_profile_enable", { id: "glm", enabled: false, confirm: true });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toMatch(/Disabled profile glm: new runs naming it are paused \(running runs go on\)/);
    expect(r.content[0].text).toMatch(/Used by 1 agent/);
    expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/api/v1/engines/profiles/glm/disable" });
    r = await call("polpo_engines_list", {});
    expect(r.content[0].text).toMatch(/profile glm: .*DISABLED \(new runs paused\)/);
    expect((r.structuredContent as any).profiles.find((p: any) => p.id === "glm")).toMatchObject({ enabled: false, pausedTasks: 0 });
    r = await call("polpo_engine_resolve", { agent: "nina" });
    expect(r.content[0].text).toMatch(/DISABLED: agent: profile "glm" is disabled/);
    expect((r.structuredContent as any).resolved.disabledProfiles).toEqual(["glm"]);
    r = await call("polpo_engines_show", {});
    expect(r.structuredContent.profiles.find((p: any) => p.id === "glm")).toMatchObject({ disabled: true });
    expect(r.content[0].text).toMatch(/glm: OpenCode via cf .*— disabled \(new runs paused\)/);
    r = await call("polpo_engines_list", { history_of: "glm" });
    expect(r.content[0].text).toMatch(/v2 disable .*\(enabled\)/);
    r = await call("polpo_engine_profile_enable", { id: "glm", enabled: true });
    expect(r.content[0].text).toBe("Enabled profile glm.");
    r = await call("polpo_engine_profile_enable", { id: "glm", enabled: true });
    expect(r.content[0].text).toMatch(/already enabled/);
    r = await call("polpo_engine_profile_enable", { id: "claude-code", enabled: false, confirm: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/adopt it first/);
  });

  it("a gateway whose key is not in the vault yet returns the setup link (never a key in chat)", async () => {
    const r = await call("polpo_engine_gateway_save", { gateway: { ...cf, id: "cf2", credentialRef: { owner: "polpo-infra", service: "missing" } }, create: true });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ setup_id: "vault:polpo-infra:missing", setup_url: expect.stringContaining("/agents/polpo-infra") });
    const bad = await call("polpo_engine_gateway_save", { gateway: { ...cf, id: "cf3", apiKey: "sk-123" }, create: true });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/secrets never go in a gateway/);
  });

  it("migrations: dry run by default", async () => {
    let r = await call("polpo_engine_migrate", { what: "clones" });
    expect(r.content[0].text).toMatch(/Dry run — the plan/);
    expect(calls.at(-1)!.body).toEqual({ dryRun: true });
    r = await call("polpo_engine_migrate", { what: "secrets", dry_run: false });
    expect(r.content[0].text).toMatch(/env env-anthropic \(ANTHROPIC_API_KEY\) → \$gateways\/env-anthropic: moved/);
  });

  it("the engines card: profiles and gateways with budget and key status", async () => {
    await call("polpo_engine_gateway_save", { gateway: cf, create: true });
    const r = await call("polpo_engines_show", { all: true });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ kind: "engines", link: "https://polpo.example/config?section=engines" });
    expect(r.structuredContent.gateways.find((g: any) => g.id === "cf")).toMatchObject({ credential: { status: "present" }, budget: { monthlyUsd: 40, holdsNew: false } });
    const card = buildEngineCard({
      gateways: [], profiles: [{ id: "glm", harness: "opencode", gateway: "cf", origin: "settings", problem: "unknown gateway", usage: { agents: ["nina"], missions: [], tasks: [], default: true } }],
      warnings: [], key: { createdAt: 1, seq: 1 },
    });
    expect(engineCardText(card)).toMatch(/glm: OpenCode via cf — unhealthy: unknown gateway · agents nina/);
  });
});

describe("task profile arguments (MCP and Polpo's chat)", () => {
  it("profile / next_run_profile become engineOverride.profile / run.profile, merged", () => {
    expect(engineOverrideFromArgs({ profile: "glm" })).toEqual({ profile: "glm" });
    expect(engineOverrideFromArgs({ next_run_profile: "nina-sol" }, { profile: "glm", effort: "low" })).toEqual({ profile: "glm", effort: "low", run: { profile: "nina-sol" } });
    expect(engineOverrideLine({ profile: "glm", run: { profile: "x" } })).toBe("engine: profile glm · effort as the agent · model as the profile · next run: profile x");
  });

  it("Polpo's chat has the engine tools in the engines group, and create_task / update_task take profile", async () => {
    const { ALL_ORCHESTRATOR_TOOLS } = await import("../llm/orchestrator-tools.js");
    const { POLPO_TOOL_GROUPS } = await import("@polpo-ai/core/progressive-tools");
    const names = new Set(ALL_ORCHESTRATOR_TOOLS.map((t) => t.name));
    for (const n of ["engines_list", "engine_gateway_save", "engine_profile_save", "engine_profile_enable", "engine_delete", "engine_assign", "engine_resolve", "engine_migrate"]) expect(names.has(n), n).toBe(true);
    expect(POLPO_TOOL_GROUPS.find((g) => g.id === "engines")?.names).toEqual(expect.arrayContaining(["engine_assign", "engine_profile_enable"]));
    const params = (n: string) => Object.keys(((ALL_ORCHESTRATOR_TOOLS.find((t) => t.name === n)!.parameters as any).properties ?? {}));
    for (const n of ["create_task", "update_task"]) expect(params(n)).toEqual(expect.arrayContaining(["profile", "nextRunProfile"]));
  });
});

describe("playground, benchmarks and suites pick a profile", () => {
  it("a variant's engineProfile is validated and applied to the agent (materialized when the turn resolves it)", () => {
    expect(parseVariantOverrides({ engineProfile: "glm", reasoning: "low" })).toEqual({ engineProfile: "glm", reasoning: "low" });
    expect(parseVariantOverrides({ engineProfile: { profile: "glm", params: { effort: "high" } } })).toEqual({ engineProfile: { profile: "glm", params: { effort: "high" } } });
    expect(() => parseVariantOverrides({ engineProfile: "Not Valid" })).toThrow(/engineProfile must be an engine profile id/);
    expect(applySuiteOverrides({ name: "nina", engine: { harness: "claude-code" } }, { engineProfile: "glm" })).toEqual({ name: "nina", engine: { harness: "claude-code" }, engineProfile: "glm" });
  });
});

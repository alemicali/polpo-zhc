/**
 * Golden: today's configuration, shaped like the live instance, projected onto gateways and engine
 * profiles, resolved through the cascade and materialized back, gives exactly today's agent engines,
 * harness settings and harness credentials (resolveHarnessAuth with a fake vault).
 */
import { describe, expect, it } from "vitest";
import {
  applyTaskEngineOverride, parseAgentEngine, parseHarnessesSettings, projectLegacyConfig, projectTaskEngineOverride, resolveEngine, toAgentEngine,
  toEngineSnapshot, toHarnessesSettings, toPolpoAgentFields,
  type AgentHarnessEngine, type EngineSelectionLevel, type LegacyAgentInput,
} from "@polpo-ai/core";
import { resolveHarnessAuth } from "../harness/credentials.js";

function memoryVault(seed: Record<string, Record<string, string>> = {}) {
  const m = new Map<string, any>(Object.entries(seed).map(([k, credentials]) => [k, { type: "api_key", credentials }]));
  return {
    get: async (o: string, s: string) => m.get(`${o}/${s}`), set: async () => {}, remove: async () => true,
    getAllForAgent: async () => ({}), list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
  } as any;
}

const codexAuthJson = JSON.stringify({
  auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: "2026-11-20T10:00:00.000Z",
  tokens: { id_token: "id-at-NINA-1234567", access_token: "at-NINA-1234567", refresh_token: "rt-at-NINA-1234567", account_id: "acct-nina" },
});
const vault = memoryVault({
  "polpo-infra/anthropic-api": { ANTHROPIC_API_KEY: "sk-ant-api03-REAL-instance-key" },
  "nina/codex-chatgpt": { authJson: codexAuthJson },
  "polpo-infra/cloudflare-workers-ai": { apiKey: "cfut_REAL-cloudflare-workers-ai-token" },
  "polpo-infra/vercel-ai-gateway": { AI_GATEWAY_API_KEY: "vck_REAL-vercel-ai-gateway-key" },
  "marketing/anthropic-key": { apiKey: "sk-ant-api03-REAL-marketing-key" },
});

/** settings.harnesses as on the live instance. */
const rawHarnesses = {
  enabled: ["claude-code", "codex", "opencode"],
  "claude-code": { auth: "api-key", credentialRef: { owner: "polpo-infra", service: "anthropic-api" }, model: "claude-sonnet-4-5" },
  codex: { auth: "chatgpt", credentialRef: { owner: "nina", service: "codex-chatgpt" }, model: "gpt-6.2-sol" },
  opencode: {
    auth: "gateway",
    gateway: {
      preset: "cloudflare", format: "openai-chat", baseUrl: "https://gateway.ai.cloudflare.com/v1/acc123/polpo/workers-ai/v1", authScheme: "bearer",
      credentialRef: { owner: "polpo-infra", service: "cloudflare-workers-ai" }, models: { main: "@cf/zai-org/glm-5.3" },
      pricing: { neuronUsdPer1k: 0.011, models: { "@cf/zai-org/glm-5.3": { inputPerM: 0.6, outputPerM: 2.2 } } },
    },
  },
  cli: {
    accounts: [
      { id: "alessio-max", cli: "claude", computer: "mac-mini", configDir: "~/.polpo-cli/claude/alessio-max", owner: "hello@polpo.sh", label: "Claude Max" },
      { id: "alessio-max-2", cli: "claude", computer: "studio", configDir: "~/.polpo-cli/claude/alessio-max-2", owner: "hello@polpo.sh" },
      { id: "nina-codex", cli: "codex", computer: "mac-mini", configDir: "~/.polpo-cli/codex/nina-codex", owner: "nina@polpo.sh" },
    ],
  },
};

const agents: LegacyAgentInput[] = [
  { name: "polpo-agent", model: "anthropic:claude-sonnet-4-5", reasoning: "medium" },
  { name: "router", model: "openrouter:moonshotai/kimi-k2" },
  { name: "claudio", engine: { harness: "claude-code", effort: "high", maxBudgetUsd: 5 } },
  { name: "cost-sep", engine: { harness: "claude-code", credentialRef: { owner: "marketing", service: "anthropic-key" } } },
  { name: "codexer", engine: { harness: "codex", model: "gpt-6.2-codex", permissionMode: "allow-edits" } },
  { name: "nina-codex-default", engine: "codex" },
  { name: "glm", engine: { harness: "opencode", loopGuardSteps: 4 } },
  {
    name: "kimi-k3",
    engine: {
      harness: "opencode", model: "moonshotai/kimi-k3",
      openCode: {
        auth: "gateway",
        gateway: { preset: "vercel", format: "openai-chat", baseUrl: "https://ai-gateway.vercel.sh/v1", authScheme: "bearer", credentialRef: { owner: "polpo-infra", service: "vercel-ai-gateway" } },
        providerOptions: { gateway: { only: ["moonshotai"] } },
      },
    },
  },
  { name: "claudio-max", engine: { type: "cli", cli: "claude", account: "alessio-max", model: "opus", effort: "high", args: ["--add-dir", "/srv/shared"] } },
  { name: "codex-cli", engine: { type: "cli", cli: "codex" } },
];

const providers = {
  openrouter: { label: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", auth: { type: "bearer" }, models: [{ id: "moonshotai/kimi-k2", name: "Kimi K2", cost: { input: 0.6, output: 2.5 } }] },
};
const detected = [
  { name: "anthropic", source: "env" as const, envVar: "ANTHROPIC_API_KEY" },
  { name: "openai-codex", source: "oauth" as const },
  { name: "google", source: "none" as const },
];

const settings = parseHarnessesSettings(rawHarnesses);
const proj = projectLegacyConfig({ settings: { harnesses: rawHarnesses }, providers, agents }, { detected });
const projectedSettings = toHarnessesSettings(proj);

function levelsFor(name: string, extra: EngineSelectionLevel[] = []): EngineSelectionLevel[] {
  return [{ level: "instance", selection: proj.instance }, { level: "agent", selection: proj.agents[name] }, ...extra];
}
const resolveFor = (name: string, extra: EngineSelectionLevel[] = []) =>
  resolveEngine(levelsFor(name, extra), { profiles: proj.profiles, gateways: proj.gateways, cliAccounts: proj.cli?.accounts });

describe("golden: live-instance configuration round trip", () => {
  it("projects without warnings: gateways deduplicated, plans per (cli, owner), env/OAuth derived read-only", () => {
    expect(proj.warnings).toEqual([]);
    const byId = Object.fromEntries(proj.gateways.map((g) => [g.id, g]));
    expect(Object.keys(byId).sort()).toEqual([
      "anthropic-api", "anthropic-api-anthropic-key", "chatgpt-nina", "cli-claude-hello-polpo-sh", "cli-codex-nina-polpo-sh", "cloudflare", "env-anthropic",
      "oauth-openai-codex", "provider-openrouter", "vercel",
    ]);
    expect(byId["chatgpt-nina"]).toMatchObject({ kind: "chatgpt-subscription", source: "settings", credentialRef: { owner: "nina", service: "codex-chatgpt" } });
    // Polpo's own OpenAI Codex OAuth sign-in is a separate, read-only gateway
    expect(byId["oauth-openai-codex"]).toMatchObject({ kind: "chatgpt-subscription", source: "oauth", readOnly: true });
    expect(byId["env-anthropic"]).toMatchObject({ kind: "provider-api", source: "env", readOnly: true, envVar: "ANTHROPIC_API_KEY" });
    expect(byId["cli-claude-hello-polpo-sh"]!.cli).toEqual({ cli: "claude", owner: "hello@polpo.sh", accounts: ["alessio-max", "alessio-max-2"] });
    expect(byId["anthropic-api-anthropic-key"]).toMatchObject({ cloneOf: "anthropic-api", credentialRef: { owner: "marketing", service: "anthropic-key" } });
    expect(byId["provider-openrouter"]).toMatchObject({ kind: "custom", source: "custom-provider", credentialRef: { owner: "$providers", service: "openrouter" }, format: "openai-chat" });
    expect(byId["vercel"]).toMatchObject({ kind: "custom", preset: "vercel", providerOptions: { gateway: { only: ["moonshotai"] } } });
    expect(proj.defaults).toEqual({ polpo: "polpo", "claude-code": "claude-code", codex: "codex", opencode: "opencode", "cli-claude": "cli-claude", "cli-codex": "cli-codex" });
  });

  it("materializes today's settings.harnesses exactly", () => {
    expect(projectedSettings).toEqual(settings);
  });

  for (const a of agents) {
    it(`agent ${a.name}: the resolved engine materializes to today's agent engine`, () => {
      const r = resolveFor(a.name);
      expect(r.problem).toBeUndefined();
      expect(r.warnings).toEqual([]);
      const today = parseAgentEngine(a.engine);
      expect(toAgentEngine(r, { gateways: proj.gateways, settings: projectedSettings })).toEqual(today);
      if (!today) expect(toPolpoAgentFields(r)).toEqual({ model: a.model, ...(a.reasoning ? { reasoning: a.reasoning } : {}) });
    });
  }

  for (const a of agents.filter((x) => typeof x.engine === "string" || (x.engine as { harness?: string } | undefined)?.harness)) {
    it(`agent ${a.name}: resolveHarnessAuth gives the same credentials`, async () => {
      const today = await resolveHarnessAuth(parseAgentEngine(a.engine) as AgentHarnessEngine, settings, vault);
      const engine = toAgentEngine(resolveFor(a.name), { gateways: proj.gateways, settings: projectedSettings }) as AgentHarnessEngine;
      expect(await resolveHarnessAuth(engine, projectedSettings, vault)).toEqual(today);
    });
  }

  it("a task's engine override resolves like applyTaskEngineOverride (harness agents, CLI, Polpo)", async () => {
    const cases: Array<[string, { effort?: "low" | "high"; model?: string }]> = [
      ["glm", { effort: "low", model: "@cf/moonshotai/kimi-k2.6" }],
      ["kimi-k3", { model: "moonshotai/kimi-k3-thinking" }],
      ["claudio", { effort: "low" }],
      ["claudio-max", { model: "sonnet" }],
      ["polpo-agent", { model: "openai:gpt-5", effort: "high" }],
    ];
    for (const [name, override] of cases) {
      const agent = agents.find((x) => x.name === name)!;
      const applied = applyTaskEngineOverride(agent, override);
      const r = resolveFor(name, [{ level: "task", selection: projectTaskEngineOverride(override) }]);
      expect(r.problem).toBeUndefined();
      expect(r.trace.at(-1)).toMatchObject({ level: "task" });
      const engine = toAgentEngine(r, { gateways: proj.gateways, settings: projectedSettings });
      expect(engine).toEqual(parseAgentEngine(applied.engine));
      if (engine && "harness" in engine) {
        expect(await resolveHarnessAuth(engine, projectedSettings, vault)).toEqual(await resolveHarnessAuth(parseAgentEngine(applied.engine) as AgentHarnessEngine, settings, vault));
      }
      if (!engine) expect(toPolpoAgentFields(r)).toEqual({ model: applied.model, reasoning: applied.reasoning });
    }
  });

  it("the run snapshot is plain JSON with the profile and gateway as they were (no secret)", () => {
    const r = resolveFor("kimi-k3");
    const snap = toEngineSnapshot(r, { profiles: proj.profiles, gateways: proj.gateways, at: "2026-11-29T10:00:00.000Z" });
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
    expect(snap).toMatchObject({ harness: "opencode", gateway: "vercel", model: "moonshotai/kimi-k3", gatewayInfo: { id: "vercel", kind: "custom", source: "settings" } });
    expect(JSON.stringify(snap)).not.toMatch(/vck_|cfut_|sk-ant/);
  });
});

/**
 * Engine profiles (packages/core/src/engine-profiles.ts, engine-legacy.ts): the compatibility
 * matrix, the cascade (a profile resets what is above it, partial fields merge, params the engine
 * does not take are dropped, the trace), and the materializer into today's shapes.
 */
import { describe, expect, it } from "vitest";
import {
  engineCompatibilityProblem, parseEngineProfile, parseEngineSelection, resolveEngine, toAgentEngine, toHarnessSettings,
  type EngineProfile, type ModelGateway,
} from "@polpo-ai/core";

const ref = { owner: "polpo-infra", service: "key" };
const gw = (g: Partial<ModelGateway> & Pick<ModelGateway, "id" | "kind">): ModelGateway => ({ source: "settings", ...g } as ModelGateway);
const G = {
  anthropic: gw({ id: "anthropic", kind: "provider-api", provider: "anthropic", credentialRef: ref }),
  openai: gw({ id: "openai", kind: "provider-api", provider: "openai", credentialRef: ref }),
  moonshot: gw({ id: "moonshot", kind: "provider-api", provider: "moonshotai", credentialRef: ref }),
  cohere: gw({ id: "cohere", kind: "provider-api", provider: "cohere", credentialRef: ref }),
  bedrock: gw({ id: "bedrock", kind: "bedrock", credentialRef: ref, bedrock: { region: "us-east-1" } }),
  vertex: gw({ id: "vertex", kind: "vertex", credentialRef: ref, vertex: { region: "global", projectId: "polpo-prod" } }),
  vercel: gw({ id: "vercel", kind: "vercel-ai-gateway", credentialRef: ref }),
  cfAnthropic: gw({ id: "cf-anthropic", kind: "custom", format: "anthropic", baseUrl: "https://gw.example.com/anthropic", credentialRef: ref }),
  cfResponses: gw({ id: "cf-responses", kind: "custom", format: "openai-responses", baseUrl: "https://gw.example.com/v1", credentialRef: ref }),
  cfChat: gw({ id: "cf-chat", kind: "custom", format: "openai-chat", baseUrl: "https://gw.example.com/compat/v1", credentialRef: ref, models: { main: "glm-5.3", available: ["glm-5.3", "kimi-k3"] } }),
  chatgpt: gw({ id: "chatgpt", kind: "chatgpt-subscription", credentialRef: { owner: "nina", service: "codex-chatgpt" } }),
  oauthCodex: gw({ id: "oauth-openai-codex", kind: "chatgpt-subscription", source: "oauth", provider: "openai-codex", readOnly: true }),
  envOpenai: gw({ id: "env-openai", kind: "provider-api", source: "env", provider: "openai", readOnly: true }),
  claudePlan: gw({ id: "plan-claude", kind: "cli-plan", cli: { cli: "claude", owner: "me@polpo.sh", accounts: ["max-1"] } }),
  codexPlan: gw({ id: "plan-codex", kind: "cli-plan", cli: { cli: "codex", owner: "me@polpo.sh", accounts: ["cx-1"] } }),
};
const ok = (h: Parameters<typeof engineCompatibilityProblem>[0], g: ModelGateway | undefined, cli?: "claude" | "codex") => engineCompatibilityProblem(h, g, undefined, cli ? { cli } : {});

describe("engineCompatibilityProblem: the matrix", () => {
  it("polpo: provider APIs, clouds, gateways, env/OAuth; ChatGPT only via Polpo's OAuth; no CLI plan", () => {
    for (const g of [G.anthropic, G.cohere, G.bedrock, G.vertex, G.vercel, G.cfChat, G.envOpenai, G.oauthCodex, undefined]) expect(ok("polpo", g)).toBeNull();
    expect(ok("polpo", G.chatgpt)).toMatch(/Codex's ChatGPT sign-in/);
    expect(ok("polpo", G.claudePlan)).toMatch(/CLI plan/);
  });

  it("claude-code: Anthropic API, Bedrock, Vertex, Vercel, custom anthropic; refuses subscriptions, other formats, env", () => {
    for (const g of [G.anthropic, G.bedrock, G.vertex, G.vercel, G.cfAnthropic]) expect(ok("claude-code", g)).toBeNull();
    expect(ok("claude-code", G.claudePlan)).toMatch(/Anthropic's terms/);
    expect(ok("claude-code", G.chatgpt)).toMatch(/subscription/);
    expect(ok("claude-code", G.openai)).toMatch(/Anthropic's API/);
    expect(ok("claude-code", G.cfChat)).toMatch(/Anthropic format/);
    expect(ok("claude-code", G.envOpenai)).toMatch(/environment or OAuth/);
    expect(ok("claude-code", undefined)).toMatch(/needs a gateway/);
  });

  it("codex: OpenAI API, Vercel, custom responses, Codex's ChatGPT sign-in; refuses clouds, chat format, Polpo's OAuth", () => {
    for (const g of [G.openai, G.vercel, G.cfResponses, G.chatgpt]) expect(ok("codex", g)).toBeNull();
    expect(ok("codex", G.bedrock)).toMatch(/no Bedrock/);
    expect(ok("codex", G.vertex)).toMatch(/no Vertex/);
    expect(ok("codex", G.cfChat)).toMatch(/Responses format/);
    expect(ok("codex", G.oauthCodex)).toMatch(/environment or OAuth/);
    expect(ok("codex", G.codexPlan)).toMatch(/official CLI/);
  });

  it("opencode: OpenCode providers, Bedrock key, Vercel, any custom format; refuses subscriptions, Vertex, unknown providers", () => {
    for (const g of [G.anthropic, G.openai, G.moonshot, G.bedrock, G.vercel, G.cfAnthropic, G.cfResponses, G.cfChat]) expect(ok("opencode", g)).toBeNull();
    expect(ok("opencode", G.chatgpt)).toMatch(/explicit credential only/);
    expect(ok("opencode", G.claudePlan)).toMatch(/explicit credential only/);
    expect(ok("opencode", G.vertex)).toMatch(/Vertex/);
    expect(ok("opencode", G.cohere)).toMatch(/custom gateway/);
  });

  it("cli: a plan of the same CLI only", () => {
    expect(ok("cli", G.claudePlan, "claude")).toBeNull();
    expect(ok("cli", undefined, "claude")).toBeNull();
    expect(ok("cli", G.codexPlan, "claude")).toMatch(/cannot use the Codex/);
    expect(ok("cli", G.anthropic, "claude")).toMatch(/person's plan/);
  });

  it("checks the model against the gateway's catalog", () => {
    expect(engineCompatibilityProblem("opencode", G.cfChat, "kimi-k3")).toBeNull();
    expect(engineCompatibilityProblem("opencode", G.cfChat, "gpt-9")).toMatch(/does not offer model "gpt-9"/);
    expect(engineCompatibilityProblem("opencode", G.cfChat, "bad model")).toMatch(/not a model id/);
  });
});

const profiles: EngineProfile[] = [
  { id: "polpo", harness: "polpo" },
  { id: "glm", harness: "opencode", gateway: "cf-chat", model: "glm-5.3", params: { effort: "medium", loopGuardSteps: 3, providerOptions: { a: 1 } } },
  { id: "claude", harness: "claude-code", gateway: "anthropic", model: "claude-sonnet-4-5", params: { effort: "high", maxBudgetUsd: 10 }, computers: ["vm-1", "vm-9"] },
  { id: "max", harness: "cli", gateway: "plan-claude", params: { cliAccount: "max-1", args: ["--verbose-x"] } },
];
const ctx = { profiles, gateways: Object.values(G) };

describe("resolveEngine: the cascade", () => {
  it("a profile resets the levels above it; partial fields merge (params shallow, providerOptions replaced)", () => {
    const r = resolveEngine([
      { level: "instance", selection: { profile: "polpo", model: "anthropic:claude-sonnet-4-5" } },
      { level: "agent", selection: { profile: "glm", params: { maxBudgetUsd: 2 } } },
      { level: "mission", selection: { params: { effort: "low", providerOptions: { b: 2 } } } },
      { level: "task", selection: { model: "kimi-k3" } },
    ], ctx);
    // the task's model is not glm's: a custom engine, no longer the glm profile (the trace keeps it)
    expect(r).toMatchObject({ harness: "opencode", gateway: "cf-chat", model: "kimi-k3" });
    expect(r.profile).toBeUndefined();
    expect(r.params).toEqual({ effort: "low", loopGuardSteps: 3, maxBudgetUsd: 2, providerOptions: { b: 2 } });
    expect(r.trace).toEqual([
      { level: "instance", profile: "polpo", fields: ["profile", "harness", "model"] },
      { level: "agent", profile: "glm", fields: ["profile", "harness", "gateway", "model", "params.effort", "params.loopGuardSteps", "params.providerOptions", "params.maxBudgetUsd"] },
      { level: "mission", fields: ["params.effort", "params.providerOptions"] },
      { level: "task", fields: ["model"] },
    ]);
    expect(r.problem).toBeUndefined();
  });

  it("the resolved profile: kept by params-only overrides, dropped when a later level changes harness, gateway or model", () => {
    // the live case: the instance names "polpo", the agent picks its own OpenCode engine without a profile
    const kimi = resolveEngine([
      { level: "instance", selection: { profile: "polpo" } },
      { level: "agent", selection: { harness: "opencode", gateway: "cf-chat", model: "glm-5.3", params: { effort: "high" } } },
    ], ctx);
    expect(kimi).toMatchObject({ harness: "opencode", gateway: "cf-chat", model: "glm-5.3" });
    expect(kimi.profile).toBeUndefined();
    expect(kimi.trace[0]).toEqual({ level: "instance", profile: "polpo", fields: ["profile", "harness"] });
    // the same profile with another effort (and other params, computers): still that profile
    const effort = resolveEngine([
      { level: "agent", selection: { profile: "glm" } },
      { level: "mission", selection: { params: { effort: "high", loopGuardSteps: 9 } } },
      { level: "task", selection: { params: { effort: "low" } } },
    ], ctx);
    expect(effort).toMatchObject({ profile: "glm", harness: "opencode", model: "glm-5.3", params: { effort: "low", loopGuardSteps: 9 } });
    // a later level repeating the profile's own harness / gateway / model keeps it
    expect(resolveEngine([{ level: "agent", selection: { profile: "glm" } }, { level: "task", selection: { harness: "opencode", gateway: "cf-chat", model: "glm-5.3" } }], ctx).profile).toBe("glm");
    // each of harness, gateway, model changed alone drops it
    expect(resolveEngine([{ level: "agent", selection: { profile: "glm" } }, { level: "task", selection: { harness: "polpo" } }], ctx).profile).toBeUndefined();
    expect(resolveEngine([{ level: "agent", selection: { profile: "claude" } }, { level: "task", selection: { gateway: "bedrock" } }], ctx).profile).toBeUndefined();
    expect(resolveEngine([{ level: "agent", selection: { profile: "glm" } }, { level: "run", selection: { model: "kimi-k3" } }], ctx).profile).toBeUndefined();
    // a level that names a profile keeps it with its own overrides, and a later profile wins again
    expect(resolveEngine([{ level: "agent", selection: { profile: "glm", model: "kimi-k3" } }], ctx).profile).toBe("glm");
    const named = resolveEngine([
      { level: "instance", selection: { profile: "polpo" } },
      { level: "agent", selection: { harness: "opencode", gateway: "cf-chat", model: "glm-5.3" } },
      { level: "mission", selection: { profile: "claude" } },
      { level: "task", selection: { params: { effort: "low" } } },
    ], ctx);
    expect(named).toMatchObject({ profile: "claude", harness: "claude-code", params: { effort: "low" } });
    expect(resolveEngine([{ level: "agent", selection: { model: "kimi-k3" } }, { level: "task", selection: { profile: "glm" } }], ctx).profile).toBe("glm");
  });

  it("a later profile switch drops every override above it", () => {
    const r = resolveEngine([
      { level: "agent", selection: { profile: "glm", model: "kimi-k3", params: { maxBudgetUsd: 2 } } },
      { level: "mission-agent", selection: { profile: "claude" } },
    ], { ...ctx, agentComputers: ["vm-1"] });
    expect(r).toMatchObject({ harness: "claude-code", gateway: "anthropic", model: "claude-sonnet-4-5", params: { effort: "high", maxBudgetUsd: 10 }, computers: ["vm-1"] });
    expect(r.warnings).toEqual(["computers vm-9 ignored: not among the agent's computers"]);
  });

  it("levels are applied in cascade order whatever the input order", () => {
    const r = resolveEngine([{ level: "run", selection: { model: "kimi-k3" } }, { level: "agent", selection: { profile: "glm" } }], ctx);
    expect(r.model).toBe("kimi-k3");
  });

  it("drops params the final engine does not take, with warnings", () => {
    const r = resolveEngine([{ level: "agent", selection: { profile: "glm" } }, { level: "task", selection: { harness: "claude-code", gateway: "anthropic", params: { args: ["-x"], maxTurns: 5 } } }], ctx);
    expect(r.harness).toBe("claude-code");
    expect(r.params).toEqual({ effort: "medium", loopGuardSteps: 3 });
    expect(r.warnings).toEqual([
      "params.providerOptions dropped: Claude Code does not take it",
      "params.args dropped: Claude Code does not take it",
      "params.maxTurns dropped: Claude Code does not take it",
    ]);
    const polpo = resolveEngine([{ level: "agent", selection: { profile: "claude", params: { effort: "minimal", maxTurns: 40 } } }, { level: "task", selection: { harness: "polpo" } }], ctx);
    expect(polpo.params).toEqual({ effort: "minimal", maxTurns: 40 });
    const minimal = resolveEngine([{ level: "agent", selection: { profile: "claude", params: { effort: "minimal" } } }], ctx);
    expect(minimal.params.effort).toBeUndefined();
    expect(minimal.warnings[0]).toMatch(/effort "minimal" dropped/);
    const codexCli = resolveEngine([{ level: "agent", selection: { harness: "cli", gateway: "plan-codex", params: { maxBudgetUsd: 3 } } }], ctx);
    expect(codexCli.params).toEqual({});
    expect(codexCli.warnings[0]).toMatch(/maxBudgetUsd dropped: Codex \(CLI\)/);
  });

  it("reports unknown profiles and gateways, incompatible choices and unbound accounts as a problem", () => {
    expect(resolveEngine([{ level: "agent", selection: { profile: "nope" } }], ctx).problem).toMatch(/unknown engine profile "nope"/);
    expect(resolveEngine([{ level: "agent", selection: { profile: "glm", gateway: "ghost" } }], ctx).problem).toMatch(/unknown gateway "ghost"/);
    expect(resolveEngine([{ level: "agent", selection: { profile: "glm" } }, { level: "task", selection: { harness: "codex" } }], ctx).problem).toMatch(/Responses format/);
    expect(resolveEngine([{ level: "agent", selection: { profile: "max", params: { cliAccount: "other" } } }], ctx).problem).toMatch(/not bound to gateway "plan-claude"/);
    expect(resolveEngine([{ level: "agent", selection: { harness: "cli" } }], ctx).problem).toMatch(/needs a CLI plan gateway/);
    expect(resolveEngine([], ctx)).toEqual({ harness: "polpo", params: {}, trace: [], warnings: [] });
  });
});

describe("resolveEngine: the safety switch (enabled: false)", () => {
  const off = { ...profiles.find((p) => p.id === "claude")!, enabled: false };
  const sw = { ...ctx, profiles: profiles.map((p) => (p.id === "claude" ? off : p)) };
  const LEVELS = ["instance", "agent", "mission", "mission-agent", "task", "run"] as const;

  it.each(LEVELS)("a disabled profile named at the %s level is a problem, with no fallback", (level) => {
    const r = resolveEngine([{ level, selection: { profile: "claude" } }], sw);
    expect(r.problem).toBe(`${level}: profile "claude" is disabled`);
    expect(r.disabledProfiles).toEqual(["claude"]);
    // it is still the engine resolved (nothing else is picked in its place)
    expect(r).toMatchObject({ harness: "claude-code", profile: "claude", gateway: "anthropic" });
  });

  it("a later level naming an enabled profile does not reroute around it: still a problem", () => {
    const r = resolveEngine([{ level: "agent", selection: { profile: "claude" } }, { level: "task", selection: { profile: "glm" } }], sw);
    expect(r.problem).toBe(`agent: profile "claude" is disabled`);
    expect(r.disabledProfiles).toEqual(["claude"]);
    // health problems are reported too
    const both = resolveEngine([{ level: "agent", selection: { profile: "claude", gateway: "cf-chat" } }], sw);
    expect(both.problem).toMatch(/agent: profile "claude" is disabled; gateway "cf-chat" does not offer model/);
  });

  it("enabled (absent or true) is no problem; ignoreDisabled leaves it out (choosing it is allowed)", () => {
    expect(resolveEngine([{ level: "agent", selection: { profile: "claude" } }], ctx).problem).toBeUndefined();
    const r = resolveEngine([{ level: "agent", selection: { profile: "claude" } }], { ...sw, ignoreDisabled: true });
    expect(r.problem).toBeUndefined();
    expect(r.disabledProfiles).toBeUndefined();
  });

  it("parses enabled: false is kept, true is the default (dropped), anything else refused", () => {
    expect(parseEngineProfile({ id: "x", harness: "polpo", enabled: false })).toEqual({ id: "x", harness: "polpo", enabled: false });
    expect(parseEngineProfile({ id: "x", harness: "polpo", enabled: true })).toEqual({ id: "x", harness: "polpo" });
    expect(() => parseEngineProfile({ id: "x", harness: "polpo", enabled: "no" })).toThrow(/enabled must be true or false/);
  });
});

describe("parsing profiles and selections", () => {
  it("parses and refuses", () => {
    expect(parseEngineProfile({ id: "glm", harness: "opencode", gateway: "cf-chat", model: "glm-5.3", params: { effort: "low" } })).toEqual({ id: "glm", harness: "opencode", gateway: "cf-chat", model: "glm-5.3", params: { effort: "low" } });
    expect(() => parseEngineProfile({ id: "x", gateway: "cf" })).toThrow(/harness is required/);
    expect(() => parseEngineProfile({ id: "x", harness: "opencode", params: { apiKey: "sk-x" } })).toThrow(/not an engine parameter/);
    expect(() => parseEngineProfile({ id: "x", harness: "opencode", params: { providerOptions: { token: "x" } } })).toThrow(/secrets never go/);
    expect(parseEngineSelection("glm")).toEqual({ profile: "glm" });
    expect(parseEngineSelection({ model: "kimi-k3", params: { effort: "high" } })).toEqual({ model: "kimi-k3", params: { effort: "high" } });
    expect(parseEngineSelection({})).toBeUndefined();
    expect(() => parseEngineSelection({ engine: "x" })).toThrow(/not a selection field/);
  });
});

describe("materializer", () => {
  it("toHarnessSettings turns each compatible gateway into today's harness settings", () => {
    expect(toHarnessSettings(G.anthropic, "claude-code", { model: "claude-opus-4-7" })).toEqual({ auth: "api-key", credentialRef: ref, model: "claude-opus-4-7" });
    expect(toHarnessSettings(G.moonshot, "opencode")).toEqual({ auth: "api-key", provider: "moonshotai", credentialRef: ref });
    expect(toHarnessSettings(G.bedrock, "claude-code")).toEqual({ auth: "bedrock", credentialRef: ref, bedrock: { region: "us-east-1" } });
    expect(toHarnessSettings(G.vertex, "claude-code")).toEqual({ auth: "vertex", credentialRef: ref, vertex: { region: "global", projectId: "polpo-prod" } });
    expect(toHarnessSettings(G.vercel, "codex")).toEqual({ auth: "ai-gateway", gateway: { credentialRef: ref } });
    expect(toHarnessSettings(G.chatgpt, "codex")).toEqual({ auth: "chatgpt", credentialRef: { owner: "nina", service: "codex-chatgpt" } });
    expect(toHarnessSettings(G.cfChat, "opencode", { providerOptions: { x: 1 } })).toEqual({
      auth: "gateway", gateway: { format: "openai-chat", baseUrl: "https://gw.example.com/compat/v1", authScheme: "bearer", credentialRef: ref, models: { main: "glm-5.3" } }, providerOptions: { x: 1 },
    });
    expect(() => toHarnessSettings(G.cfChat, "claude-code")).toThrow(/Anthropic format/);
    expect(() => toHarnessSettings(G.claudePlan, "claude-code")).toThrow(/official CLI/);
    expect(() => toHarnessSettings(G.envOpenai, "codex")).toThrow(/environment or OAuth/);
  });

  it("toAgentEngine gives an own upstream for any harness when the gateway is not the instance's", () => {
    const settings = { enabled: ["claude-code" as const], "claude-code": { auth: "api-key" as const, credentialRef: ref, model: "claude-sonnet-4-5" } };
    const same = resolveEngine([{ level: "agent", selection: { profile: "claude" } }], ctx);
    expect(toAgentEngine(same, { gateways: ctx.gateways, settings })).toEqual({ harness: "claude-code", effort: "high", maxBudgetUsd: 10 });
    const own = resolveEngine([{ level: "agent", selection: { profile: "claude", gateway: "bedrock", model: "global.anthropic.claude-sonnet-4-5" } }], ctx);
    expect(toAgentEngine(own, { gateways: ctx.gateways, settings })).toEqual({
      harness: "claude-code", model: "global.anthropic.claude-sonnet-4-5", effort: "high", maxBudgetUsd: 10,
      upstream: { auth: "bedrock", credentialRef: ref, bedrock: { region: "us-east-1" } },
    });
    const cli = resolveEngine([{ level: "agent", selection: { profile: "max", model: "opus" } }], ctx);
    expect(toAgentEngine(cli, { gateways: ctx.gateways, settings })).toEqual({ type: "cli", cli: "claude", account: "max-1", model: "opus", args: ["--verbose-x"] });
  });
});

/**
 * An OpenCode agent's own upstream (engine.openCode): one agent on the Vercel AI Gateway while the
 * instance's OpenCode setting (and every other agent) stays on a Cloudflare gateway.
 * - parsing (engine.openCode, its credential, refusals);
 * - credentials: resolveHarnessAuth uses the agent's upstream; brokered config and Polpo's rule;
 * - the relay: the placeholder becomes the AI Gateway key; usage and the gateway's own cost are metered;
 * - the connection test for that agent; the run context (cost provider vercel-ai-gateway).
 */
import { describe, expect, it } from "vitest";
import {
  agentEngineProblem, buildRunContext, costProviderOf, DEFAULT_AI_GATEWAY_BASE_URL, harnessSettingsForEngine, parseAgentEngine, parseHarnessesSettings,
  type AgentHarnessEngine,
} from "@polpo-ai/core";
import { brokeredHarnessAuth, resolveHarnessAuth } from "../harness/credentials.js";
import { HarnessRelayLease } from "../harness/relay.js";
import { testHarnessConnection } from "../harness/test-connection.js";
import { usageOf } from "../harness/usage-meter.js";

function memoryVault(seed: Record<string, Record<string, string>> = {}) {
  const m = new Map<string, any>(Object.entries(seed).map(([k, credentials]) => [k, { type: "api_key", credentials }]));
  return {
    get: async (o: string, s: string) => m.get(`${o}/${s}`), set: async () => {}, remove: async () => true,
    getAllForAgent: async () => ({}), list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
  } as any;
}

const VERCEL_KEY = "vck_REAL-vercel-ai-gateway-key";
const CF_KEY = "cfut_REAL-cloudflare-key";
const PUBLIC = "https://host.ts.net/polpo";
const vercelRef = { owner: "polpo-infra", service: "vercel-ai-gateway" };
const vault = memoryVault({
  "polpo-infra/vercel-ai-gateway": { AI_GATEWAY_API_KEY: VERCEL_KEY },
  "ops/cf": { apiKey: CF_KEY },
});

/** The instance: OpenCode on a Cloudflare gateway (Workers AI), as the production agents use it. */
const instance = parseHarnessesSettings({
  enabled: ["opencode"], allowHost: true,
  opencode: {
    auth: "gateway",
    gateway: { preset: "cloudflare", format: "openai-chat", baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/gw/workers-ai/v1", authScheme: "bearer", credentialRef: { owner: "ops", service: "cf" }, models: { main: "@cf/moonshotai/kimi-k2.6" } },
  },
});

/** The test agent: OpenCode + the Vercel AI Gateway + moonshotai/kimi-k3. */
const agentEngineInput = { harness: "opencode", model: "moonshotai/kimi-k3", openCode: { auth: "ai-gateway", credentialRef: vercelRef } };

describe("engine.openCode: parsing", () => {
  it("parses the agent's own AI Gateway upstream (credential at the top or as engine.credentialRef)", () => {
    expect(parseAgentEngine(agentEngineInput)).toEqual({
      harness: "opencode", model: "moonshotai/kimi-k3",
      openCode: { auth: "ai-gateway", gateway: { credentialRef: vercelRef } },
    });
    const viaEngineRef = parseAgentEngine({ harness: "opencode", model: "moonshotai/kimi-k3", credentialRef: vercelRef, openCode: { auth: "ai-gateway" } }) as AgentHarnessEngine;
    expect(viaEngineRef.openCode).toEqual({ auth: "ai-gateway", gateway: { credentialRef: vercelRef } });
    // a custom gateway: the top-level credentialRef is the gateway key, the model comes from engine.model
    const gw = parseAgentEngine({ harness: "opencode", model: "qwen3-coder", openCode: { auth: "gateway", credentialRef: vercelRef, gateway: { format: "openai-chat", baseUrl: "https://llm.example.com/v1", authScheme: "bearer" } } }) as AgentHarnessEngine;
    expect(gw.openCode!.gateway).toMatchObject({ format: "openai-chat", baseUrl: "https://llm.example.com/v1", credentialRef: vercelRef });
  });

  it("refuses an override on another harness, a model inside it, no model, no key, a secret", () => {
    expect(() => parseAgentEngine({ harness: "codex", openCode: { auth: "ai-gateway", credentialRef: vercelRef } })).toThrow(/openCode is for harness "opencode"/);
    expect(() => parseAgentEngine({ ...agentEngineInput, openCode: { ...agentEngineInput.openCode, model: "x" } })).toThrow(/engine\.model/);
    expect(() => parseAgentEngine({ harness: "opencode", openCode: agentEngineInput.openCode })).toThrow(/needs a model/);
    expect(() => parseAgentEngine({ harness: "opencode", model: "moonshotai/kimi-k3", openCode: { auth: "ai-gateway" } })).toThrow(/credentialRef is required/);
    expect(() => parseAgentEngine({ ...agentEngineInput, openCode: { auth: "ai-gateway", apiKey: VERCEL_KEY } })).toThrow(/secrets never go/);
    expect(() => parseAgentEngine({ ...agentEngineInput, openCode: { auth: "chatgpt" } })).toThrow(/explicit credential only/);
  });

  it("the agent's upstream replaces the instance setting for it only; the engine check passes", () => {
    const engine = parseAgentEngine(agentEngineInput) as AgentHarnessEngine;
    expect(harnessSettingsForEngine(engine, instance)!.auth).toBe("ai-gateway");
    expect(harnessSettingsForEngine({ harness: "opencode" }, instance)!.auth).toBe("gateway");
    expect(agentEngineProblem({ name: "kimi-vercel", engine: agentEngineInput }, { harnesses: instance })).toBeNull();
  });
});

describe("engine.openCode: credentials and brokering", () => {
  it("resolves the Vercel AI Gateway for the agent (the instance's Cloudflare gateway for the others)", async () => {
    const engine = parseAgentEngine(agentEngineInput) as AgentHarnessEngine;
    const a = await resolveHarnessAuth(engine, instance, vault);
    expect(a).toMatchObject({
      model: "vercel/moonshotai/kimi-k3", provider: "other", providerLabel: "Vercel AI Gateway", secrets: [VERCEL_KEY],
      route: { format: "ai-gateway", mode: "ai-gateway", upstream: `${DEFAULT_AI_GATEWAY_BASE_URL}/v1/ai`, key: VERCEL_KEY },
      openCode: { provider: "vercel", modelId: "moonshotai/kimi-k3", sends: "bearer", keyHeader: "bearer" },
    });
    expect(a.route!.upstream).toBe("https://ai-gateway.vercel.sh/v1/ai");

    const prod = await resolveHarnessAuth({ harness: "opencode", model: "@cf/moonshotai/kimi-k2.6" }, instance, vault);
    expect(prod.route).toMatchObject({ mode: "gateway", upstream: "https://gateway.ai.cloudflare.com/v1/acc/gw/workers-ai/v1", key: CF_KEY });

    // relay brokering: OpenCode's vercel provider points at the relay with a placeholder; Polpo's rule holds the key
    const relayUrl = `${PUBLIC}/api/v1/harness-relay/tok`;
    const b = brokeredHarnessAuth(a, "relay", relayUrl);
    const p = (b.openCodeConfig as any).provider.vercel;
    expect(b.openCodeConfig).toMatchObject({ enabled_providers: ["vercel"], model: "vercel/moonshotai/kimi-k3" });
    expect(p.options).toEqual({ apiKey: expect.stringMatching(/^polpo-placeholder-/), baseURL: relayUrl });
    expect(p.models).toEqual({ "moonshotai/kimi-k3": {} });
    expect(JSON.stringify(b.openCodeConfig)).not.toContain(VERCEL_KEY);
    expect(b.credentialRules).toEqual([{
      match: { host: "ai-gateway.vercel.sh", headers: [{ key: { exact: "authorization" }, value: { exact: `Bearer ${p.options.apiKey}` } }] },
      transform: { headers: { authorization: `Bearer ${VERCEL_KEY}`, "x-api-key": "" } },
    }]);
  });

  it("a missing vault entry names the agent's engine", async () => {
    const engine = parseAgentEngine({ ...agentEngineInput, openCode: { auth: "ai-gateway", credentialRef: { owner: "polpo-infra", service: "nope" } } }) as AgentHarnessEngine;
    await expect(resolveHarnessAuth(engine, instance, vault)).rejects.toThrow(/engine\.openCode[\s\S]*polpo-infra \/ nope is missing/);
  });

  it("the relay swaps the placeholder for the AI Gateway key and meters usage and the gateway's cost", async () => {
    const engine = parseAgentEngine(agentEngineInput) as AgentHarnessEngine;
    const a = await resolveHarnessAuth(engine, instance, vault);
    const seen: Array<{ url: string; authorization: string | null }> = [];
    const finish = {
      type: "finish", finishReason: "stop",
      usage: { inputTokens: { total: 1200, noCache: 200, cacheRead: 1000, cacheWrite: 0 }, outputTokens: { total: 50, text: 50 } },
      providerMetadata: { gateway: { cost: "0.0042", generationId: "gen_1" } },
    };
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), authorization: new Headers(init.headers).get("authorization") });
      return new Response(`data: ${JSON.stringify({ type: "text-delta", id: "1", delta: "ok" })}\n\ndata: ${JSON.stringify(finish)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const lease = new HarnessRelayLease({ polpoDir: "/nowhere", publicUrl: PUBLIC, upstream: a.route!.upstream, headers: a.route!.headers, scheme: a.route!.scheme, fetch: f, listen: false });
    const b = brokeredHarnessAuth(a, "relay", lease.baseUrl);
    lease.addRules(b.credentialRules!);
    const placeholder: string = (b.openCodeConfig as any).provider.vercel.options.apiKey;
    const res = await lease.handle(new Request(`${lease.baseUrl}/language-model`, { method: "POST", headers: { authorization: `Bearer ${placeholder}`, "content-type": "application/json" }, body: "{}" }), "/language-model");
    expect(res.status).toBe(200);
    await res.text();
    expect(seen[0]).toEqual({ url: "https://ai-gateway.vercel.sh/v1/ai/language-model", authorization: `Bearer ${VERCEL_KEY}` });
    expect(lease.metered).toMatchObject({ inputTokens: 200, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 0 });
    expect(lease.costUsd).toBeCloseTo(0.0042, 10);
  });
});

describe("usage meter: the AI Gateway's protocol", () => {
  it("reads AI SDK v2 usage (cachedInputTokens inside the input) and marketCost when Vercel bills nothing", () => {
    expect(usageOf({ type: "finish", usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 40 }, providerMetadata: { gateway: { cost: "0", marketCost: "0.001" } } }))
      .toEqual({ inputTokens: 60, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 0, neurons: 0, costUsd: 0.001 });
    // the other shapes are unchanged
    expect(usageOf({ usage: { prompt_tokens: 10, completion_tokens: 2 } })).toEqual({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, neurons: 0 });
  });
});

describe("engine.openCode: connection test and run context", () => {
  it("the agent's connection test calls the Vercel AI Gateway with its key", async () => {
    const calls: Array<{ url: string; authorization: string | null; body: any }> = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const engine = parseAgentEngine(agentEngineInput) as AgentHarnessEngine;
    const r = await testHarnessConnection({ harness: "opencode", settings: instance, vault, agentEngine: engine, fetch: f });
    expect(r).toMatchObject({ ok: true, harness: "opencode", auth: "ai-gateway", model: "vercel/moonshotai/kimi-k3" });
    expect(calls[0]!.url).toBe("https://ai-gateway.vercel.sh/v1/chat/completions");
    expect(calls[0]!.authorization).toBe(`Bearer ${VERCEL_KEY}`);
    expect(calls[0]!.body.model).toBe("moonshotai/kimi-k3");
  });

  it("runs record the agent's upstream: costs go to the Vercel AI Gateway", () => {
    const ctx = buildRunContext({ runId: "r1", agent: { name: "kimi-vercel", engine: agentEngineInput }, settings: { harnesses: instance } } as any);
    expect(ctx.auth).toEqual({ kind: "ai-gateway", provider: "vercel" });
    expect(costProviderOf({ engine: ctx.engine, model: ctx.model, auth: ctx.auth })).toBe("vercel-ai-gateway");
    const prod = buildRunContext({ runId: "r2", agent: { name: "kimi", engine: { harness: "opencode" } }, settings: { harnesses: instance } } as any);
    expect(prod.auth).toMatchObject({ kind: "gateway", provider: "polpo-gateway" });
  });
});

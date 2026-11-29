/**
 * OpenCode's providerOptions (engine.openCode.providerOptions, settings.harnesses.opencode.providerOptions):
 * the model's options in OpenCode's config, which OpenCode sends as AI SDK providerOptions.
 *
 * Where they land, verified against OpenCode v1.19.5 (the version @ai-sdk/harness-opencode 1.0.193 pins):
 * - provider/provider.ts: a config model's `options` become `Model.options`
 *   (`options: mergeDeep(existingModel?.options ?? {}, model.options ?? {})`);
 * - session/llm/request.ts: `mergeOptions(mergeOptions(mergeOptions(base, input.model.options), input.agent.options), variant)`;
 * - session/llm.ts: `providerOptions: ProviderTransform.providerOptions(input.model, prepared.params.options)`;
 * - provider/transform.ts `providerOptions()`: for "@ai-sdk/gateway" (models.dev's npm for the `vercel`
 *   provider) the `gateway` key stays as it is and every other key goes under the model's upstream slug;
 *   for "@ai-sdk/openai-compatible" the key is the provider id, whose entries that SDK merges into the body.
 * @ai-sdk/gateway posts the call options, providerOptions included, as the request body.
 */
import { describe, expect, it } from "vitest";
import { createGateway } from "ai";
import { parseAgentEngine, parseHarnessesSettings, parseProviderOptions, type AgentHarnessEngine } from "@polpo-ai/core";
import { brokeredHarnessAuth, resolveHarnessAuth } from "../harness/credentials.js";
import { HarnessRelayLease } from "../harness/relay.js";
import { classifyHarnessError } from "../harness/errors.js";

function memoryVault(seed: Record<string, Record<string, string>> = {}) {
  const m = new Map<string, any>(Object.entries(seed).map(([k, credentials]) => [k, { type: "api_key", credentials }]));
  return {
    get: async (o: string, s: string) => m.get(`${o}/${s}`), set: async () => {}, remove: async () => true,
    getAllForAgent: async () => ({}), list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
  } as any;
}

const VERCEL_KEY = "vck_REAL-vercel-ai-gateway-key";
const PUBLIC = "https://host.ts.net/polpo";
const vercelRef = { owner: "polpo-infra", service: "vercel-ai-gateway" };
const vault = memoryVault({ "polpo-infra/vercel-ai-gateway": { AI_GATEWAY_API_KEY: VERCEL_KEY }, "ops/gw": { apiKey: "gw-REAL-key" } });
const instance = parseHarnessesSettings({ enabled: ["opencode"], allowHost: true, opencode: { auth: "api-key", provider: "moonshotai", credentialRef: { owner: "ops", service: "gw" }, model: "kimi-k2" } });
const ONLY_MOONSHOT = { gateway: { only: ["moonshotai"] } };
/** The kimi-k3 test agent: OpenCode + the Vercel AI Gateway + moonshotai/kimi-k3, Moonshot AI only. */
const kimiK3 = { harness: "opencode", model: "moonshotai/kimi-k3", openCode: { auth: "ai-gateway", credentialRef: vercelRef, providerOptions: ONLY_MOONSHOT } };

/** OpenCode v1.19.5 provider/transform.ts providerOptions() for "@ai-sdk/gateway" (the part that matters here). */
function openCodeGatewayProviderOptions(apiId: string, options: Record<string, any>): Record<string, any> {
  const i = apiId.indexOf("/");
  const slug = i > 0 ? apiId.slice(0, i) : undefined;
  const { gateway, ...rest } = options;
  const result: Record<string, any> = {};
  if (gateway !== undefined) result.gateway = gateway;
  if (Object.keys(rest).length) { if (slug) result[slug] = rest; else result.gateway = { ...(gateway ?? {}), ...rest }; }
  return result;
}

describe("providerOptions: parsing", () => {
  it("an agent's own upstream and the instance setting take a plain JSON object (or its JSON text)", () => {
    expect((parseAgentEngine(kimiK3) as AgentHarnessEngine).openCode).toEqual({ auth: "ai-gateway", gateway: { credentialRef: vercelRef }, providerOptions: ONLY_MOONSHOT });
    expect((parseAgentEngine({ ...kimiK3, openCode: { ...kimiK3.openCode, providerOptions: JSON.stringify(ONLY_MOONSHOT) } }) as AgentHarnessEngine).openCode!.providerOptions).toEqual(ONLY_MOONSHOT);
    expect(parseHarnessesSettings({ enabled: [], opencode: { auth: "ai-gateway", gateway: { credentialRef: vercelRef }, model: "moonshotai/kimi-k3", providerOptions: { gateway: { order: ["moonshotai", "baseten"] }, moonshotai: { maxTokens: 100 } } } }).opencode!.providerOptions)
      .toEqual({ gateway: { order: ["moonshotai", "baseten"] }, moonshotai: { maxTokens: 100 } });
    // empty: nothing
    expect(parseProviderOptions({}, "x")).toBeUndefined();
    expect(parseProviderOptions("  ", "x")).toBeUndefined();
  });

  it("refuses secrets (keys, tokens, BYOK credentials, headers, key-like values), non-objects and large ones", () => {
    const engine = (providerOptions: unknown) => () => parseAgentEngine({ ...kimiK3, openCode: { ...kimiK3.openCode, providerOptions } });
    expect(engine({ gateway: { byok: { anthropic: [{ apiKey: "sk-ant-x" }] } } })).toThrow(/providerOptions\.gateway\.byok: secrets never go in providerOptions/);
    expect(engine({ openai: { apiKey: "x" } })).toThrow(/openai\.apiKey: secrets never go/);
    expect(engine({ x: { api_key: "x" } })).toThrow(/secrets never go/);
    expect(engine({ x: { token: "x" } })).toThrow(/secrets never go/);
    expect(engine({ x: { accessToken: "x" } })).toThrow(/secrets never go/);
    expect(engine({ headers: { "x-a": "b" } })).toThrow(/secrets never go/);
    expect(engine({ x: { clientSecret: "x" } })).toThrow(/secrets never go/);
    expect(engine({ x: { note: "Bearer abc" } })).toThrow(/looks like a credential/);
    expect(engine({ x: ["vck_abc"] })).toThrow(/looks like a credential/);
    expect(engine(["moonshotai"])).toThrow(/must be a JSON object/);
    expect(engine("{nope")).toThrow(/must be a JSON object/);
    expect(engine({ x: "a".repeat(5000) })).toThrow(/too large/);
    // token counts are not tokens
    expect(parseProviderOptions({ anthropic: { thinking: { budgetTokens: 1024 } }, x: { maxTokens: 10, max_tokens: 10 } }, "x")).toBeTruthy();
    expect(() => parseHarnessesSettings({ enabled: [], opencode: { auth: "ai-gateway", gateway: { credentialRef: vercelRef }, model: "m", providerOptions: { gateway: { byok: {} } } } })).toThrow(/settings\.harnesses\.opencode\.providerOptions\.gateway\.byok/);
  });
});

describe("providerOptions: OpenCode's config", () => {
  it("ai-gateway agent: provider.vercel.models[<model>].options = providerOptions", async () => {
    const a = await resolveHarnessAuth(parseAgentEngine(kimiK3) as AgentHarnessEngine, instance, vault);
    const b = brokeredHarnessAuth(a, "relay", `${PUBLIC}/api/v1/harness-relay/tok`);
    expect(b.openCodeConfig).toEqual({
      enabled_providers: ["vercel"],
      model: "vercel/moonshotai/kimi-k3",
      small_model: "vercel/moonshotai/kimi-k3",
      provider: {
        vercel: {
          options: { apiKey: expect.stringMatching(/^polpo-placeholder-/), baseURL: `${PUBLIC}/api/v1/harness-relay/tok` },
          models: { "moonshotai/kimi-k3": { options: { gateway: { only: ["moonshotai"] } } } },
        },
      },
    });
    // OpenCode's transform keeps the gateway namespace as it is
    expect(openCodeGatewayProviderOptions("moonshotai/kimi-k3", (b.openCodeConfig as any).provider.vercel.models["moonshotai/kimi-k3"].options)).toEqual({ gateway: { only: ["moonshotai"] } });
    // without providerOptions the model stays listed with nothing
    const plain = brokeredHarnessAuth(await resolveHarnessAuth(parseAgentEngine({ ...kimiK3, openCode: { auth: "ai-gateway", credentialRef: vercelRef } }) as AgentHarnessEngine, instance, vault), "none");
    expect((plain.openCodeConfig as any).provider.vercel.models).toEqual({ "moonshotai/kimi-k3": {} });
  });

  it("an OpenAI-compatible custom gateway and the instance setting: the same model options", async () => {
    const gw = parseAgentEngine({ harness: "opencode", model: "kimi-k3", openCode: { auth: "gateway", credentialRef: { owner: "ops", service: "gw" }, gateway: { format: "openai-chat", baseUrl: "https://ai-gateway.vercel.sh/v1", authScheme: "bearer" }, providerOptions: { providerOptions: ONLY_MOONSHOT } } }) as AgentHarnessEngine;
    const b = brokeredHarnessAuth(await resolveHarnessAuth(gw, instance, vault), "relay", `${PUBLIC}/r/t`);
    expect((b.openCodeConfig as any).provider["polpo-gateway"]).toMatchObject({ npm: "@ai-sdk/openai-compatible", models: { "kimi-k3": { options: { providerOptions: ONLY_MOONSHOT } } } });

    const inst = parseHarnessesSettings({ enabled: ["opencode"], opencode: { auth: "ai-gateway", gateway: { credentialRef: vercelRef }, model: "moonshotai/kimi-k3", providerOptions: ONLY_MOONSHOT } });
    const i = brokeredHarnessAuth(await resolveHarnessAuth({ harness: "opencode" }, inst, vault), "none");
    expect((i.openCodeConfig as any).provider.vercel.models).toEqual({ "moonshotai/kimi-k3": { options: ONLY_MOONSHOT } });
    // an agent's own upstream replaces the instance setting, its providerOptions included
    const own = brokeredHarnessAuth(await resolveHarnessAuth(parseAgentEngine({ ...kimiK3, openCode: { auth: "ai-gateway", credentialRef: vercelRef } }) as AgentHarnessEngine, inst, vault), "none");
    expect((own.openCodeConfig as any).provider.vercel.models).toEqual({ "moonshotai/kimi-k3": {} });
  });
});

describe("providerOptions: through the relay to the Vercel AI Gateway", () => {
  it("the request body carries providerOptions.gateway.only; the relay passes it unchanged with the real key", async () => {
    const a = await resolveHarnessAuth(parseAgentEngine(kimiK3) as AgentHarnessEngine, instance, vault);
    const seen: Array<{ url: string; authorization: string | null; body: any }> = [];
    const finish = { type: "finish", finishReason: "stop", usage: { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 2, text: 2 } } };
    // the fake Vercel AI Gateway: records what reaches it
    const upstream = (async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(await new Response(init.body).text()) });
      return new Response(`data: ${JSON.stringify({ type: "text-delta", id: "1", delta: "ok" })}\n\ndata: ${JSON.stringify(finish)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const lease = new HarnessRelayLease({ polpoDir: "/nowhere", publicUrl: PUBLIC, upstream: a.route!.upstream, headers: a.route!.headers, scheme: a.route!.scheme, fetch: upstream, listen: false });
    const b = brokeredHarnessAuth(a, "relay", lease.baseUrl);
    lease.addRules(b.credentialRules!);
    const provider = (b.openCodeConfig as any).provider.vercel;

    // what OpenCode does with that config: the vercel provider is @ai-sdk/gateway with its options,
    // and the model's options become the call's providerOptions
    const toRelay = (async (url: string | URL, init: RequestInit) => {
      const path = String(url).slice(lease.baseUrl.length);
      return lease.handle(new Request(String(url), { ...init, duplex: "half" } as RequestInit), path);
    }) as unknown as typeof fetch;
    const model = createGateway({ ...provider.options, fetch: toRelay })("moonshotai/kimi-k3");
    const providerOptions = openCodeGatewayProviderOptions("moonshotai/kimi-k3", provider.models["moonshotai/kimi-k3"].options);
    const r = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }], providerOptions } as any);
    const reader = r.stream.getReader();
    while (!(await reader.read()).done) { /* drain */ }

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://ai-gateway.vercel.sh/v1/ai/language-model");
    expect(seen[0]!.authorization).toBe(`Bearer ${VERCEL_KEY}`);
    expect(seen[0]!.body.providerOptions).toEqual({ gateway: { only: ["moonshotai"] } });
    expect(JSON.stringify(seen[0]!.body)).not.toContain("polpo-placeholder");
  });
});

describe("upstream budget errors (HTTP 402) are not the engine's maxBudgetUsd", () => {
  const vercel = { harnessName: "OpenCode", provider: "other" as const, providerLabel: "Vercel AI Gateway", model: "vercel/moonshotai/kimi-k3" };
  it("Vercel AI Gateway: API key budget exceeded names the gateway and how to fix it, not retryable", () => {
    const c = classifyHarnessError("API key budget exceeded", vercel);
    expect(c.retryable).toBe(false);
    expect(c.message).toMatch(/^Vercel AI Gateway: API key budget exceeded — raise it in AI Gateway → Budgets/);
    expect(c.message).not.toMatch(/maxBudgetUsd/);
    const json = classifyHarnessError('AI_APICallError: status 402: {"error":{"message":"API key budget exceeded","type":"budget_exceeded"}}', vercel);
    expect(json).toMatchObject({ retryable: false });
    expect(json.message).toMatch(/^Vercel AI Gateway: API key budget exceeded — /);
    expect(json.message).toContain("OpenCode: AI_APICallError: status 402");
    // even when the agent has a maxBudgetUsd, the upstream's refusal is the upstream's
    expect(classifyHarnessError("Payment Required: insufficient credits", { ...vercel, providerLabel: "OpenRouter", maxBudgetUsd: 5 }).message).toMatch(/^OpenRouter: .*add credits/);
  });
  it("the engine's own spend limit only when the agent has maxBudgetUsd", () => {
    expect(classifyHarnessError("max_budget reached", { harnessName: "Claude Code", provider: "anthropic", maxBudgetUsd: 2 }))
      .toEqual({ retryable: true, message: "Claude Code reached its spend limit (engine maxBudgetUsd $2): max_budget reached" });
    expect(classifyHarnessError("budget reached", { harnessName: "OpenCode", provider: "other", providerLabel: "Moonshot AI" })).toMatchObject({ retryable: false, message: expect.stringMatching(/^Moonshot AI: budget reached — add credits/) });
  });
});

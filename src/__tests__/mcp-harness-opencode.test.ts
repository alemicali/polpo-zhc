/**
 * OpenCode through MCP, on a real instance (createApp, the real routes): polpo_harnesses_update
 * takes its settings (provider API key, Bedrock API key) and refuses logins; an agent goes on it
 * with polpo_agent_update engine. No model is called.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";

const PUBLIC = "https://polpo.example.com";
const MCP_KEY = "mcp-key-for-opencode";
let tmpDir: string;
let app: Hono;

beforeAll(async () => {
  process.env.POLPO_PUBLIC_URL = PUBLIC;
  process.env.POLPO_MCP_KEY = MCP_KEY;
  tmpDir = await mkdtemp(join(tmpdir(), "polpo-mcp-opencode-"));
  await mkdir(join(tmpDir, ".polpo"), { recursive: true });
  await writeFile(join(tmpDir, ".polpo", "polpo.json"), JSON.stringify({
    project: "mcp-opencode", team: { name: "t", agents: [{ name: "agent-1", role: "Test agent" }] }, settings: { logLevel: "quiet" },
  }));
  const { Orchestrator } = await import("../core/orchestrator.js");
  const { SSEBridge } = await import("../server/sse-bridge.js");
  const { createApp } = await import("../server/app.js");
  const orchestrator = new Orchestrator(tmpDir);
  await orchestrator.initInteractive("mcp-opencode", { name: "t", agents: [{ name: "agent-1", role: "Test agent" }] });
  app = createApp(orchestrator, new SSEBridge(orchestrator), { workDir: tmpDir });
}, 30_000);

afterAll(async () => {
  delete process.env.POLPO_PUBLIC_URL;
  delete process.env.POLPO_MCP_KEY;
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

const request = (name: string, args: Record<string, unknown> = {}) => app.request("/mcp", {
  method: "POST",
  headers: { "x-forwarded-host": "polpo.example.com", "x-forwarded-proto": "https", "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${MCP_KEY}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool results are checked field by field
const tool = async (name: string, args: Record<string, unknown> = {}): Promise<any> => (await (await request(name, args)).json()).result;
const text = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? "").join("");
const settingsFile = async () => (await (await app.request("/api/v1/config", { headers: { authorization: `Bearer ${MCP_KEY}` } })).json());

describe("OpenCode through MCP", () => {
  it("Bedrock with an open-weight model, a provider API key, refusals of logins; an agent on it", async () => {
    const sub = await tool("polpo_harnesses_update", { opencode: { auth: "subscription" } });
    expect(sub.isError).toBe(true);
    expect(text(sub)).toMatch(/explicit credential only/);

    const r = await tool("polpo_harnesses_update", {
      enabled: ["opencode"], allow_host: true,
      opencode: { auth: "bedrock", credential_ref: { owner: "agent-1", service: "bedrock-oc" }, bedrock_region: "us-east-1", model: "amazon-bedrock/global.moonshotai.kimi-k3.1" },
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.setup_id).toBe("vault:agent-1:bedrock-oc");
    expect(text(r)).toMatch(/Bedrock API key/);
    expect((await settingsFile()).data.settings.harnesses.opencode).toEqual({
      auth: "bedrock", credentialRef: { owner: "agent-1", service: "bedrock-oc" }, bedrock: { region: "us-east-1" }, model: "global.moonshotai.kimi-k3.1",
    });
    const got = await tool("polpo_harnesses_get");
    // Bedrock API keys are brokered by Polpo's relay for OpenCode (a bearer token, not a signature)
    expect(got.structuredContent.harnesses.find((h: { id: string }) => h.id === "opencode")).toMatchObject({ enabled: true, auth: "bedrock", bedrock: { region: "us-east-1" }, brokering: "relay" });

    // a provider API key: the provider is kept, the Bedrock region dropped
    const k = await tool("polpo_harnesses_update", { opencode: { auth: "api-key", provider: "moonshotai", credential_ref: { owner: "agent-1", service: "moonshot" }, model: "kimi-k2-0905-preview" } });
    expect(k.isError).toBeFalsy();
    expect((await settingsFile()).data.settings.harnesses.opencode).toEqual({ auth: "api-key", provider: "moonshotai", credentialRef: { owner: "agent-1", service: "moonshot" }, model: "kimi-k2-0905-preview" });
    expect(text(await tool("polpo_harnesses_get"))).toMatch(/OpenCode \(opencode\): enabled, auth api-key \(moonshotai\)/);

    const set = await tool("polpo_agent_update", { name: "agent-1", engine: { harness: "opencode", model: "kimi-k2-turbo-preview" } });
    expect(set.isError).toBeFalsy();
    expect(set.structuredContent.agent.engine).toEqual({ harness: "opencode", model: "kimi-k2-turbo-preview" });
    // a harness its agents use cannot be disabled
    expect(text(await tool("polpo_harnesses_update", { enabled: [] }))).toMatch(/agent-1 \(OpenCode\)/);
    expect((await tool("polpo_agent_update", { name: "agent-1", engine: "polpo" })).isError).toBeFalsy();
    expect((await tool("polpo_harnesses_update", { enabled: [], opencode: null })).isError).toBeFalsy();
  });

  it("an agent's own upstream (engine.openCode: the Vercel AI Gateway) through MCP and REST; refusals", async () => {
    expect((await tool("polpo_harnesses_update", {
      enabled: ["opencode"], allow_host: true,
      opencode: { auth: "api-key", provider: "moonshotai", credential_ref: { owner: "agent-1", service: "moonshot" }, model: "kimi-k2-0905-preview" },
    })).isError).toBeFalsy();
    const vercel = { owner: "polpo-infra", service: "vercel-ai-gateway" };
    const set = await tool("polpo_agent_update", { name: "agent-1", engine: { harness: "opencode", model: "moonshotai/kimi-k3", openCode: { auth: "ai-gateway", credentialRef: vercel } } });
    expect(set.isError).toBeFalsy();
    expect(set.structuredContent.agent.engine).toMatchObject({ harness: "opencode", model: "moonshotai/kimi-k3", openCode: { auth: "ai-gateway" } });
    expect(text(await tool("polpo_agent_get", { name: "agent-1" }))).toMatch(/own upstream: ai-gateway/);
    // providerOptions: the model's AI SDK providerOptions (Vercel AI Gateway routing); secrets refused
    const po = await tool("polpo_agent_update", { name: "agent-1", engine: { harness: "opencode", model: "moonshotai/kimi-k3", openCode: { auth: "ai-gateway", credentialRef: vercel, providerOptions: { gateway: { only: ["moonshotai"] } } } } });
    expect(po.isError).toBeFalsy();
    expect(po.structuredContent.agent.engine.openCode.providerOptions).toEqual({ gateway: { only: ["moonshotai"] } });
    expect(text(await tool("polpo_agent_get", { name: "agent-1" }))).toMatch(/providerOptions \{"gateway":\{"only":\["moonshotai"\]\}\}/);
    const byok = await tool("polpo_agent_update", { name: "agent-1", engine: { harness: "opencode", model: "moonshotai/kimi-k3", openCode: { auth: "ai-gateway", credentialRef: vercel, providerOptions: { gateway: { byok: { moonshotai: [{ apiKey: "x" }] } } } } } });
    expect(byok.isError).toBe(true);
    expect(text(byok)).toMatch(/secrets never go in providerOptions/);
    // the instance setting too (provider_options)
    expect((await tool("polpo_harnesses_update", { opencode: { provider_options: { gateway: { order: ["moonshotai"] } } } })).isError).toBeFalsy();
    expect((await settingsFile()).data.settings.harnesses.opencode.providerOptions).toEqual({ gateway: { order: ["moonshotai"] } });
    expect((await tool("polpo_harnesses_update", { opencode: { provider_options: null } })).isError).toBeFalsy();
    expect((await settingsFile()).data.settings.harnesses.opencode.providerOptions).toBeUndefined();
    // the instance setting is untouched
    expect((await settingsFile()).data.settings.harnesses.opencode).toMatchObject({ auth: "api-key", provider: "moonshotai" });
    // refused: no model for the agent's own upstream
    const noModel = await tool("polpo_agent_update", { name: "agent-1", engine: { harness: "opencode", openCode: { auth: "ai-gateway", credentialRef: vercel } } });
    expect(noModel.isError).toBe(true);
    expect(text(noModel)).toMatch(/needs a model/);

    // REST: the same engine (the schema keeps openCode)
    const res = await app.request("/api/v1/agents/agent-1", {
      method: "PATCH", headers: { authorization: `Bearer ${MCP_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ engine: { harness: "opencode", model: "qwen3-coder", openCode: { auth: "gateway", credentialRef: vercel, gateway: { format: "openai-chat", baseUrl: "https://llm.example.com/v1", authScheme: "bearer" } } } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.engine).toMatchObject({ harness: "opencode", model: "qwen3-coder", openCode: { auth: "gateway", gateway: { baseUrl: "https://llm.example.com/v1" } } });
    expect((await tool("polpo_agent_update", { name: "agent-1", engine: "polpo" })).isError).toBeFalsy();
    expect((await tool("polpo_harnesses_update", { enabled: [], opencode: null })).isError).toBeFalsy();
  });

  it("a Workers AI gateway with its pricing (neuron price, per-model prices); null removes it", async () => {
    const base = { auth: "gateway", gateway: {
      preset: "cloudflare", format: "openai-chat", base_url: "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1", auth_scheme: "bearer",
      credential_ref: { owner: "agent-1", service: "cf" }, models: { main: "@cf/zai-org/glm-5.3" },
    } };
    const r = await tool("polpo_harnesses_update", { opencode: { ...base, gateway: { ...base.gateway, pricing: {
      neuron_usd_per_1k: 0.012, models: [{ model: "@cf/zai-org/glm-5.3", input_per_m: 1.4, output_per_m: 4.4, cache_read_per_m: 0.26 }],
    } } } });
    expect(r.isError).toBeFalsy();
    expect((await settingsFile()).data.settings.harnesses.opencode.gateway.pricing).toEqual({
      neuronUsdPer1k: 0.012, models: { "@cf/zai-org/glm-5.3": { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 } },
    });
    expect(text(await tool("polpo_harnesses_get"))).toMatch(/pricing \$0\.012\/1k neurons \(1 model price\(s\)\)/);
    // a negative price is refused by the settings
    expect((await tool("polpo_harnesses_update", { opencode: { gateway: { pricing: { neuron_usd_per_1k: -1 } } } })).isError).toBe(true);
    // the neuron price back to the default, the model prices kept
    expect((await tool("polpo_harnesses_update", { opencode: { gateway: { pricing: { neuron_usd_per_1k: null } } } })).isError).toBeFalsy();
    expect((await settingsFile()).data.settings.harnesses.opencode.gateway.pricing).toEqual({ models: { "@cf/zai-org/glm-5.3": { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 } } });
    expect((await tool("polpo_harnesses_update", { opencode: { gateway: { pricing: null } } })).isError).toBeFalsy();
    expect((await settingsFile()).data.settings.harnesses.opencode.gateway.pricing).toBeUndefined();
    expect((await tool("polpo_harnesses_update", { opencode: null })).isError).toBeFalsy();
  });
});

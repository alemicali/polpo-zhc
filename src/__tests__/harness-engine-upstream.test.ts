/**
 * engine.upstream: an agent's own upstream for every harness (Claude Code, Codex, OpenCode), with
 * engine.openCode kept as OpenCode's former name; resolveHarnessAuth reads the settings it is given
 * (the agent's upstream), never settings["claude-code"] directly.
 */
import { describe, expect, it } from "vitest";
import { agentEngineProblem, buildRunContext, harnessSettingsForEngine, parseAgentEngine, parseHarnessesSettings, type AgentHarnessEngine } from "@polpo-ai/core";
import { resolveHarnessAuth } from "../harness/credentials.js";

function memoryVault(seed: Record<string, Record<string, string>> = {}) {
  const m = new Map<string, any>(Object.entries(seed).map(([k, credentials]) => [k, { type: "api_key", credentials }]));
  return {
    get: async (o: string, s: string) => m.get(`${o}/${s}`), set: async () => {}, remove: async () => true,
    getAllForAgent: async () => ({}), list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
  } as any;
}

const vault = memoryVault({
  "ops/anthropic": { apiKey: "sk-ant-api03-INSTANCE" },
  "team-a/bedrock": { apiKey: "ABSKbedrock-team-a-key" },
  "team-a/vertex": { serviceAccountJson: JSON.stringify({ type: "service_account", private_key: "-----BEGIN PRIVATE KEY-----x" }) },
  "ops/openai": { apiKey: "sk-proj-INSTANCE" },
  "team-b/vercel": { AI_GATEWAY_API_KEY: "vck_TEAM-B" },
});
const instance = parseHarnessesSettings({
  enabled: ["claude-code", "codex", "opencode"], allowHost: true,
  "claude-code": { auth: "api-key", credentialRef: { owner: "ops", service: "anthropic" } },
  codex: { auth: "api-key", credentialRef: { owner: "ops", service: "openai" } },
  opencode: { auth: "api-key", provider: "anthropic", credentialRef: { owner: "ops", service: "anthropic" }, model: "claude-sonnet-4-5" },
});

describe("engine.upstream", () => {
  it("parses an own upstream for Claude Code and Codex (credential folded from engine.credentialRef)", () => {
    const cc = parseAgentEngine({ harness: "claude-code", model: "global.anthropic.claude-sonnet-4-5", upstream: { auth: "bedrock", credentialRef: { owner: "team-a", service: "bedrock" }, bedrock: { region: "us-west-2" } } });
    expect(cc).toEqual({ harness: "claude-code", model: "global.anthropic.claude-sonnet-4-5", upstream: { auth: "bedrock", credentialRef: { owner: "team-a", service: "bedrock" }, bedrock: { region: "us-west-2" } } });
    const cx = parseAgentEngine({ harness: "codex", credentialRef: { owner: "team-b", service: "vercel" }, upstream: { auth: "ai-gateway" } }) as AgentHarnessEngine;
    expect(cx.upstream).toEqual({ auth: "ai-gateway", gateway: { credentialRef: { owner: "team-b", service: "vercel" } } });
    expect(harnessSettingsForEngine(cx, instance)!.auth).toBe("ai-gateway");
    expect(agentEngineProblem({ name: "cc", engine: { harness: "claude-code", credentialRef: { owner: "team-a", service: "bedrock" }, upstream: { auth: "bedrock", bedrock: { region: "us-west-2" } } } }, { harnesses: instance })).toBeNull();
  });

  it("refuses: both names, a model inside, a subscription, openCode on another harness, a secret", () => {
    const up = { auth: "ai-gateway", credentialRef: { owner: "team-b", service: "vercel" } };
    expect(() => parseAgentEngine({ harness: "opencode", model: "m", upstream: up, openCode: up })).toThrow(/once/);
    expect(() => parseAgentEngine({ harness: "codex", upstream: { ...up, model: "x" } })).toThrow(/engine\.model/);
    expect(() => parseAgentEngine({ harness: "claude-code", upstream: { auth: "max" } })).toThrow(/Claude subscription/);
    expect(() => parseAgentEngine({ harness: "codex", openCode: up })).toThrow(/openCode is for harness "opencode"/);
    expect(() => parseAgentEngine({ harness: "claude-code", upstream: { auth: "api-key", apiKey: "sk-ant-x" } })).toThrow(/secrets never go/);
    expect(() => parseAgentEngine({ harness: "codex", upstream: { auth: "gateway", credentialRef: up.credentialRef, gateway: { format: "openai-responses", baseUrl: "https://gw.example.com/v1" } } })).toThrow(/models\.main is required/);
  });

  it("OpenCode: engine.upstream works like engine.openCode", () => {
    const viaUpstream = parseAgentEngine({ harness: "opencode", model: "moonshotai/kimi-k3", upstream: { auth: "ai-gateway", credentialRef: { owner: "team-b", service: "vercel" } } }) as AgentHarnessEngine;
    const viaOpenCode = parseAgentEngine({ harness: "opencode", model: "moonshotai/kimi-k3", openCode: { auth: "ai-gateway", credentialRef: { owner: "team-b", service: "vercel" } } }) as AgentHarnessEngine;
    expect(viaUpstream.upstream).toEqual(viaOpenCode.openCode);
    expect(harnessSettingsForEngine(viaUpstream, instance)).toEqual(harnessSettingsForEngine(viaOpenCode, instance));
  });

  it("resolveHarnessAuth uses the agent's own Bedrock / Vertex upstream (not the instance's Claude Code setting)", async () => {
    const bedrock = parseAgentEngine({ harness: "claude-code", model: "global.anthropic.claude-sonnet-4-5", upstream: { auth: "bedrock", credentialRef: { owner: "team-a", service: "bedrock" }, bedrock: { region: "us-west-2" } } }) as AgentHarnessEngine;
    const a = await resolveHarnessAuth(bedrock, instance, vault);
    expect(a).toMatchObject({ provider: "bedrock", cloud: { kind: "bedrock", region: "us-west-2", bearer: "ABSKbedrock-team-a-key" } });
    expect(a.env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-west-2", ANTHROPIC_MODEL: "global.anthropic.claude-sonnet-4-5" });
    const vertex = parseAgentEngine({ harness: "claude-code", upstream: { auth: "vertex", credentialRef: { owner: "team-a", service: "vertex" }, vertex: { region: "global", projectId: "polpo-prod" } } }) as AgentHarnessEngine;
    expect(await resolveHarnessAuth(vertex, instance, vault)).toMatchObject({ provider: "vertex", cloud: { kind: "vertex", region: "global", projectId: "polpo-prod" } });
    // the instance's own setting still answers for the others
    expect(await resolveHarnessAuth({ harness: "claude-code" }, instance, vault)).toMatchObject({ provider: "anthropic", auth: { ANTHROPIC_API_KEY: "sk-ant-api03-INSTANCE" } });
    const codex = parseAgentEngine({ harness: "codex", model: "openai/gpt-5", upstream: { auth: "ai-gateway", credentialRef: { owner: "team-b", service: "vercel" } } }) as AgentHarnessEngine;
    expect(await resolveHarnessAuth(codex, instance, vault)).toMatchObject({ auth: { AI_GATEWAY_API_KEY: "vck_TEAM-B" }, route: { mode: "ai-gateway" } });
  });

  it("the run context reads the agent's own upstream for any harness", () => {
    const rc = buildRunContext({
      runId: "r1", agent: { name: "cc", engine: { harness: "claude-code", upstream: { auth: "bedrock", credentialRef: { owner: "team-a", service: "bedrock" }, bedrock: { region: "us-west-2" } } } },
      settings: { harnesses: instance },
    });
    expect(rc.auth).toMatchObject({ kind: "bedrock", region: "us-west-2" });
  });
});

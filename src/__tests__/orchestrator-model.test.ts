import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const connected = vi.hoisted(() => ({ names: [] as string[], oauth: [] as string[] }));
vi.mock("../setup/providers.js", () => ({
  detectProviders: () => ["anthropic", "openai", "groq", "amazon-bedrock"].map((name) => ({ name, envVar: undefined, hasKey: connected.names.includes(name), source: connected.oauth.includes(name) ? "oauth" : "env" })),
}));
vi.mock("../llm/pi-client.js", () => ({
  resolveModel: (spec: string) => { if (!/^[a-z-]+:/.test(spec)) throw new Error(`Model "${spec}" not found`); return { id: spec }; },
  resolveModelSpec: (spec: unknown) => (typeof spec === "string" ? spec : (spec as { primary?: string } | undefined)?.primary),
  listModels: (provider: string) => ({
    anthropic: [{ id: "claude-fable-5" }, { id: "claude-haiku-4-5" }, { id: "claude-sonnet-5-5" }],
    openai: [{ id: "chat-latest" }, { id: "gpt-6.1-sol" }],
    groq: [{ id: "llama-x" }],
    "amazon-bedrock": [{ id: "ai21.jamba" }, { id: "global.anthropic.claude-sonnet-5-5" }, { id: "us.anthropic.claude-sonnet-5-5" }],
  } as Record<string, { id: string }[]>)[provider] ?? [],
}));

import { agentChatModelSpec, effectiveOrchestratorModel, requireOrchestratorModel, NoOrchestratorModelError } from "../llm/orchestrator-model.js";

describe("effectiveOrchestratorModel", () => {
  beforeEach(() => { connected.names = []; connected.oauth = []; });

  it("keeps the configured model, string or with fallbacks", () => {
    connected.names = ["anthropic"];
    expect(effectiveOrchestratorModel("openai-codex:gpt-6-astra")).toBe("openai-codex:gpt-6-astra");
    const cfg = { primary: "openai:gpt-6.1-sol", fallbacks: ["anthropic:claude-sonnet-5-5"] };
    expect(effectiveOrchestratorModel(cfg)).toBe(cfg);
  });

  it("falls back to the preferred model of a connected provider when unset", () => {
    connected.names = ["groq", "anthropic"];
    expect(effectiveOrchestratorModel(null)).toBe("anthropic:claude-sonnet-5-5");
    expect(effectiveOrchestratorModel({ fallbacks: [] })).toBe("anthropic:claude-sonnet-5-5");
    connected.names = ["openai"];
    expect(effectiveOrchestratorModel(undefined)).toBe("openai:gpt-6.1-sol");
    connected.names = ["groq"];
    expect(effectiveOrchestratorModel(undefined)).toBe("groq:llama-x");
  });

  it("throws a readable NO_MODEL error when nothing is configured or connected", () => {
    expect(effectiveOrchestratorModel(undefined)).toBeUndefined();
    expect(() => requireOrchestratorModel(undefined)).toThrow(NoOrchestratorModelError);
    expect(() => requireOrchestratorModel(undefined)).toThrow(/Settings → Orchestrator/);
  });
});

describe("agentChatModelSpec (an agent's chat turns, e.g. ask_agent to a harness agent)", () => {
  const prev = process.env.POLPO_MODEL;
  beforeEach(() => { connected.names = []; connected.oauth = []; delete process.env.POLPO_MODEL; });
  afterEach(() => { if (prev === undefined) delete process.env.POLPO_MODEL; else process.env.POLPO_MODEL = prev; });
  const claudio = { name: "claudio", engine: { harness: "claude-code" } };
  const kimi = { name: "kimi", model: "@cf/zai-org/glm-5.3", engine: { harness: "opencode", model: "@cf/zai-org/glm-5.3" } };

  it("a native agent keeps its own model", () => {
    expect(agentChatModelSpec({ model: "openai:gpt-6.1-sol" }, "anthropic:claude-sonnet-5-5")).toBe("openai:gpt-6.1-sol");
  });

  it("a harness agent without a Polpo model (or with the harness's id) answers with Polpo's model", () => {
    expect(agentChatModelSpec(claudio, "anthropic:claude-sonnet-5-5")).toBe("anthropic:claude-sonnet-5-5");
    expect(agentChatModelSpec(kimi, { primary: "openai:gpt-6.1-sol" })).toBe("openai:gpt-6.1-sol");
    expect(agentChatModelSpec({ name: "foreman" } as any, "openai:gpt-6.1-sol")).toBe("openai:gpt-6.1-sol");
  });

  it("nothing configured: a connected provider, keyed before OAuth-only, Bedrock as a global profile", () => {
    connected.names = ["anthropic", "amazon-bedrock"];
    connected.oauth = ["anthropic"];
    expect(agentChatModelSpec(claudio, undefined)).toBe("amazon-bedrock:global.anthropic.claude-sonnet-5-5");
    expect(effectiveOrchestratorModel(undefined)).toBe("anthropic:claude-sonnet-5-5"); // Polpo's own choice unchanged
    connected.names = ["amazon-bedrock"];
    expect(effectiveOrchestratorModel(undefined)).toBe("amazon-bedrock:global.anthropic.claude-sonnet-5-5");
  });

  it("POLPO_MODEL for an agent without a model; no model at all only when nothing is usable", () => {
    process.env.POLPO_MODEL = "groq:llama-x";
    expect(agentChatModelSpec({ name: "foreman" } as any, undefined)).toBe("groq:llama-x");
    delete process.env.POLPO_MODEL;
    expect(agentChatModelSpec({ name: "foreman" } as any, undefined)).toBeUndefined();
  });
});

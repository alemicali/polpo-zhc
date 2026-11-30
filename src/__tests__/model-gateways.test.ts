/**
 * Model gateways (packages/core/src/model-gateways.ts): the parser and its refusals (inline
 * secrets, derived sources, wrong shapes per kind), budgets that never stop running runs, the vault
 * application sections for the env/OAuth data move, and change stamps.
 */
import { describe, expect, it } from "vitest";
import {
  APPLICATION_VAULT_OWNERS, GATEWAYS_VAULT_OWNER, OAUTH_VAULT_OWNER, deletionChange, gatewayBilling, gatewayBudgetLevelsReached, gatewayHoldsNewRuns,
  isReservedVaultOwner, parseModelGateway, parseModelGateways, reservedCredentialRefFor, stampChange,
} from "@polpo-ai/core";
// the hosted gateways moved; the former module path still works
import { resolveGateway as resolveGatewayShim } from "@polpo-ai/core/gateways";
import { resolveGateway } from "@polpo-ai/core/hosted-gateways";

const ref = { owner: "polpo-infra", service: "vercel-ai-gateway" };

describe("parseModelGateway", () => {
  it("parses each kind", () => {
    expect(parseModelGateway({ id: "anthropic-api", kind: "provider-api", provider: "anthropic", credentialRef: { owner: "polpo-infra", service: "anthropic-api" } }))
      .toEqual({ id: "anthropic-api", kind: "provider-api", source: "settings", provider: "anthropic", credentialRef: { owner: "polpo-infra", service: "anthropic-api" } });
    expect(parseModelGateway({ id: "bedrock", kind: "bedrock", credentialRef: ref, bedrock: { region: "us-east-1" } }).bedrock).toEqual({ region: "us-east-1" });
    expect(parseModelGateway({ id: "vertex", kind: "vertex", credentialRef: ref, vertex: { region: "global", projectId: "polpo-prod" } }).vertex).toEqual({ region: "global", projectId: "polpo-prod" });
    expect(parseModelGateway({ id: "vercel", kind: "vercel-ai-gateway", credentialRef: ref, budget: { monthlyUsd: 200 } }).budget)
      .toEqual({ monthlyUsd: 200, levels: [{ atPercent: 80, action: "alert" }, { atPercent: 100, action: "hold-new" }] });
    const cf = parseModelGateway({
      id: "cloudflare", kind: "custom", preset: "cloudflare", format: "openai-chat", baseUrl: "https://gateway.ai.cloudflare.com/v1/a/g/workers-ai/v1/",
      credentialRef: ref, headers: [{ name: "cf-aig-authorization", credentialRef: ref, prefix: "Bearer " }, { name: "x-team", value: "polpo" }],
      models: { main: "@cf/zai-org/glm-5.3", available: ["@cf/zai-org/glm-5.3", "@cf/zai-org/glm-5.3"] },
      pricing: { billing: "metered", neuronUsdPer1k: 0.011 }, rateLimits: { maxConcurrentRuns: 4, rpm: 600 },
      providerOptions: { gateway: { only: ["zai"] } }, version: 3, updatedAt: "2026-11-29T10:00:00.000Z", updatedBy: "hello@polpo.sh",
    });
    expect(cf.authScheme).toBeUndefined();
    expect(cf).toMatchObject({ baseUrl: "https://gateway.ai.cloudflare.com/v1/a/g/workers-ai/v1", models: { available: ["@cf/zai-org/glm-5.3"] }, version: 3 });
    expect(parseModelGateway({ id: "chatgpt-nina", kind: "chatgpt-subscription", credentialRef: { owner: "nina", service: "codex-chatgpt" } }).kind).toBe("chatgpt-subscription");
    expect(parseModelGateway({ id: "cli-claude-me", kind: "cli-plan", cli: { cli: "claude", owner: "Me@Polpo.sh", accounts: ["max-1", "max-1"] } }).cli)
      .toEqual({ cli: "claude", owner: "me@polpo.sh", accounts: ["max-1"] });
  });

  it("refuses inline secrets anywhere", () => {
    expect(() => parseModelGateway({ id: "x", kind: "provider-api", provider: "openai", apiKey: "sk-live-123" })).toThrow(/secrets never go in a gateway/);
    expect(() => parseModelGateway({ id: "x", kind: "provider-api", provider: "openai", credentialRef: "sk-live-123" })).toThrow(/vault reference/);
    expect(() => parseModelGateway({ id: "x", kind: "custom", format: "openai-chat", baseUrl: "https://llm.example.com/v1", credentialRef: ref, headers: [{ name: "x-key", value: "sk-proj-abcdef1234567890" }] })).toThrow(/looks like a secret/);
    expect(() => parseModelGateway({ id: "x", kind: "custom", format: "openai-chat", baseUrl: "https://user:pw@llm.example.com/v1", credentialRef: ref })).toThrow(/user or password/);
    expect(() => parseModelGateway({ id: "x", kind: "vercel-ai-gateway", credentialRef: ref, providerOptions: { gateway: { byok: { anthropic: [{ apiKey: "x" }] } } } })).toThrow(/secrets never go in providerOptions/);
    expect(() => parseModelGateway({ id: "x", kind: "cli-plan", cli: { cli: "claude", accounts: [], token: "x" } })).toThrow(/holds no secret/);
    expect(() => parseModelGateway({ id: "x", kind: "chatgpt-subscription", credentialRef: ref, authJson: "{}" })).toThrow(/secrets never go/);
  });

  it("refuses wrong shapes per kind, derived sources from input, other reserved owners", () => {
    expect(() => parseModelGateway({ id: "x", kind: "provider-api", credentialRef: ref })).toThrow(/needs provider/);
    expect(() => parseModelGateway({ id: "x", kind: "provider-api", provider: "openai" })).toThrow(/credentialRef is required/);
    expect(() => parseModelGateway({ id: "x", kind: "bedrock", credentialRef: ref })).toThrow(/bedrock.region/);
    expect(() => parseModelGateway({ id: "x", kind: "custom", baseUrl: "https://llm.example.com/v1", credentialRef: ref })).toThrow(/format is required/);
    expect(() => parseModelGateway({ id: "x", kind: "custom", format: "openai-chat", baseUrl: "https://llm.example.com/v1", authScheme: "none", credentialRef: ref })).toThrow(/sends no key/);
    expect(() => parseModelGateway({ id: "x", kind: "cli-plan", cli: { cli: "claude", accounts: [] }, credentialRef: ref })).toThrow(/holds no credential/);
    expect(() => parseModelGateway({ id: "x", kind: "cli-plan", cli: { cli: "codex", accounts: [] }, pricing: { billing: "metered" } })).toThrow(/subscription/);
    expect(() => parseModelGateway({ id: "x", kind: "provider-api", provider: "openai", source: "env" })).toThrow(/derived by Polpo and read-only/);
    expect(parseModelGateway({ id: "env-openai", kind: "provider-api", provider: "openai", source: "env", envVar: "OPENAI_API_KEY" }, "g", { allowDerived: true }))
      .toMatchObject({ readOnly: true, envVar: "OPENAI_API_KEY" });
    expect(() => parseModelGateway({ id: "x", kind: "provider-api", provider: "openai", credentialRef: { owner: "$data", service: "x" } })).toThrow(/reserved for Polpo/);
    expect(parseModelGateway({ id: "x", kind: "provider-api", provider: "openai", credentialRef: { owner: "$gateways", service: "x" } }).credentialRef!.owner).toBe("$gateways");
    expect(() => parseModelGateways([{ id: "a", kind: "vercel-ai-gateway", credentialRef: ref }, { id: "a", kind: "vercel-ai-gateway", credentialRef: ref }])).toThrow(/appears twice/);
  });

  it("budgets alert or hold new runs, never stop running ones", () => {
    expect(() => parseModelGateway({ id: "x", kind: "vercel-ai-gateway", credentialRef: ref, budget: { monthlyUsd: 100, levels: [{ atPercent: 100, action: "stop" }] } })).toThrow(/never stops running runs/);
    const g = parseModelGateway({ id: "x", kind: "vercel-ai-gateway", credentialRef: ref, budget: { monthlyUsd: 100, levels: [{ atPercent: 120, action: "hold-new" }, { atPercent: 50, action: "alert" }, { atPercent: 90, action: "alert" }] } });
    expect(g.budget!.levels.map((l) => l.atPercent)).toEqual([50, 90, 120]);
    expect(gatewayBudgetLevelsReached(g, 95).map((l) => l.atPercent)).toEqual([50, 90]);
    expect(gatewayHoldsNewRuns(g, 119)).toBe(false);
    expect(gatewayHoldsNewRuns(g, 120)).toBe(true);
    expect(gatewayBilling({ kind: "cli-plan" })).toBe("subscription");
    expect(gatewayBilling({ kind: "custom" })).toBe("metered");
  });
});

describe("vault application sections and change history", () => {
  it("env / OAuth secrets move to $gateways / $oauth (reserved owners)", () => {
    expect(APPLICATION_VAULT_OWNERS).toEqual(expect.arrayContaining(["$providers", "$data", "$gateways", "$oauth"]));
    expect(isReservedVaultOwner(GATEWAYS_VAULT_OWNER) && isReservedVaultOwner(OAUTH_VAULT_OWNER)).toBe(true);
    expect(reservedCredentialRefFor({ id: "env-openai", source: "env", provider: "openai", kind: "provider-api" })).toEqual({ owner: "$gateways", service: "env-openai" });
    expect(reservedCredentialRefFor({ id: "oauth-openai-codex", source: "oauth", provider: "openai-codex", kind: "chatgpt-subscription" })).toEqual({ owner: "$oauth", service: "openai-codex" });
    expect(reservedCredentialRefFor({ id: "anthropic-api", source: "settings", provider: "anthropic", kind: "provider-api" })).toBeUndefined();
  });

  it("stamps changes with version, who and when, and logs the changed fields", () => {
    const g0 = parseModelGateway({ id: "vercel", kind: "vercel-ai-gateway", credentialRef: ref });
    const c1 = stampChange("gateway", undefined, g0, { at: "2026-11-29T10:00:00.000Z", by: "hello@polpo.sh" });
    expect(c1.next).toMatchObject({ version: 1, updatedBy: "hello@polpo.sh" });
    expect(c1.change).toMatchObject({ action: "create", version: 1, kind: "gateway", id: "vercel" });
    const c2 = stampChange("gateway", c1.next, { ...c1.next, rateLimits: { rpm: 60 } }, { at: "2026-11-29T11:00:00.000Z", by: "nina@polpo.sh" });
    expect(c2.next.version).toBe(2);
    expect(c2.change).toMatchObject({ action: "update", fields: ["rateLimits"], by: "nina@polpo.sh" });
    expect(deletionChange("gateway", c2.next, { at: "2026-11-29T12:00:00.000Z" })).toMatchObject({ action: "delete", version: 3 });
  });

  it("gateways.ts still re-exports the hosted gateways", () => {
    expect(resolveGatewayShim).toBe(resolveGateway);
  });
});

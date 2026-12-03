/**
 * Engine marks (lib/engine-logos.ts, components/shared/engine-logo.tsx): harness, gateway kind and
 * model id → the official mark, the generic fallback, the profile sentence, and how they render
 * (brand-coloured or in the text colour, text marks kept out of the text).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ENGINE_LOGO_VECTORS } from "../src/generated/engine-logos";
import { gatewayLogo, harnessLogo, modelLogo, prettyModel, profileLogos, providerLogo } from "../src/lib/engine-logos";
import { EngineLogoGlyph, EngineLogoTile, ProfileLogos } from "../src/components/shared/engine-logo";
import { ProfileBadge } from "../src/components/shared/profile-badge";

const key = (l: { key: string } | undefined) => l?.key;

describe("engine logo mapping", () => {
  test("harnesses", () => {
    expect(harnessLogo("polpo")).toEqual({ key: "polpo", title: "Polpo" });
    expect(harnessLogo("claude-code")).toEqual({ key: "claude-code", title: "Claude Code" });
    expect(harnessLogo("codex")).toEqual({ key: "openai", title: "Codex" });
    expect(harnessLogo("opencode")).toEqual({ key: "opencode", title: "OpenCode" });
    expect(harnessLogo("cli")).toEqual({ key: "cli", title: "CLI" });
    expect(key(harnessLogo("something-new"))).toBe("generic");
  });

  test("gateway kinds", () => {
    expect(gatewayLogo({ kind: "chatgpt-subscription" })).toEqual({ key: "openai", title: "ChatGPT plan" });
    expect(gatewayLogo({ kind: "bedrock" })).toEqual({ key: "bedrock", title: "Amazon Bedrock" });
    expect(gatewayLogo({ kind: "vertex" })).toEqual({ key: "google-cloud", title: "Google Vertex AI" });
    expect(gatewayLogo({ kind: "vercel-ai-gateway" })).toEqual({ key: "vercel", title: "Vercel AI Gateway" });
    expect(gatewayLogo({ kind: "provider-api", provider: "anthropic" })).toEqual({ key: "anthropic", title: "Anthropic API" });
    expect(gatewayLogo({ kind: "provider-api", provider: "openai" })).toEqual({ key: "openai", title: "OpenAI API" });
    expect(gatewayLogo({ kind: "provider-api", provider: "deepseek" })).toEqual({ key: "deepseek", title: "DeepSeek API" });
    expect(gatewayLogo({ kind: "custom", baseUrl: "https://api.cloudflare.com/client/v4/accounts/x/ai/v1" })).toEqual({ key: "workers-ai", title: "Cloudflare Workers AI" });
    expect(gatewayLogo({ kind: "custom", id: "cf", label: "Cloudflare", baseUrl: "https://gw.example.com" })).toEqual({ key: "workers-ai", title: "Cloudflare Workers AI" });
    expect(gatewayLogo({ kind: "custom", label: "LiteLLM", baseUrl: "https://llm.example.com" })).toEqual({ key: "custom", title: "LiteLLM" });
    expect(gatewayLogo({ kind: "cli-plan", cli: { cli: "claude" } })).toEqual({ key: "claude", title: "Claude plan" });
    expect(gatewayLogo({ kind: "cli-plan", cli: { cli: "codex" } })).toEqual({ key: "openai", title: "ChatGPT plan" });
    // unknown → the generic mark
    expect(key(gatewayLogo({ kind: "provider-api", provider: "acme" }))).toBe("generic");
    expect(key(gatewayLogo(undefined))).toBe("generic");
  });

  test("model ids reveal their maker", () => {
    expect(key(modelLogo("deepseek/deepseek-v4-flash"))).toBe("deepseek");
    expect(key(modelLogo("zai/glm-5.3"))).toBe("zai");
    expect(key(modelLogo("moonshotai/kimi-k3.1"))).toBe("moonshot");
    expect(key(modelLogo("kimi-k3.1"))).toBe("kimi");
    expect(modelLogo("thinkingmachines/inkling")).toEqual({ key: "thinking-machines", title: "Thinking Machines Lab" });
    expect(key(modelLogo("gpt-6.2-sol"))).toBe("openai");
    expect(key(modelLogo("o4-mini"))).toBe("openai");
    expect(key(modelLogo("claude-sonnet-4-6"))).toBe("anthropic");
    expect(key(modelLogo("global.anthropic.claude-opus-4-6-v1"))).toBe("anthropic");
    expect(key(modelLogo("anthropic.claude-haiku-4-5"))).toBe("anthropic");
    expect(key(modelLogo("us.meta.llama4-maverick-17b"))).toBe("meta");
    expect(key(modelLogo("@cf/zai-org/glm-5.3"))).toBe("zai");
    expect(key(modelLogo("@cf/acme/some-model"))).toBe("workers-ai");
    expect(key(modelLogo("google/gemini-3-pro"))).toBe("gemini");
    expect(key(modelLogo("mistralai/devstral-2"))).toBe("mistral");
    expect(key(modelLogo("xai/grok-5"))).toBe("xai");
    expect(key(modelLogo("anthropic:claude-sonnet-4-6"))).toBe("anthropic");
    expect(modelLogo("inkling")).toBeUndefined();
    expect(modelLogo(undefined)).toBeUndefined();
    expect(providerLogo("acme")).toBeUndefined();
  });

  test("brand names are right", () => {
    const titles = Object.fromEntries(Object.entries(ENGINE_LOGO_VECTORS).map(([k, v]) => [k, v.title]));
    expect(titles).toMatchObject({
      anthropic: "Anthropic", claude: "Claude", "claude-code": "Claude Code", openai: "OpenAI", opencode: "OpenCode", aws: "AWS",
      bedrock: "Amazon Bedrock", vercel: "Vercel", cloudflare: "Cloudflare", "workers-ai": "Cloudflare Workers AI", google: "Google",
      gemini: "Gemini", moonshot: "Moonshot AI", kimi: "Kimi", deepseek: "DeepSeek", zai: "Z.ai", mistral: "Mistral AI", meta: "Meta", xai: "xAI",
    });
    for (const v of Object.values(ENGINE_LOGO_VECTORS)) expect(v.path.length).toBeGreaterThan(10);
  });

  test("a profile reads as a sentence: harness on gateway with model", () => {
    const sol = profileLogos({ harness: "codex", gateway: "chatgpt-nina", model: "gpt-6.2-sol" }, { id: "chatgpt-nina", kind: "chatgpt-subscription" });
    expect(sol.sentence).toBe("Codex on the ChatGPT plan with GPT-6.2 Sol");
    expect([key(sol.harness), key(sol.gateway), key(sol.model)]).toEqual(["openai", "openai", undefined]);
    const ds = profileLogos({ harness: "opencode", gateway: "cf", model: "deepseek/deepseek-v4-flash" }, { id: "cf", kind: "custom", baseUrl: "https://api.cloudflare.com/x" });
    expect(ds.sentence).toBe("OpenCode on Cloudflare Workers AI with DeepSeek V4 Flash");
    expect([key(ds.harness), key(ds.gateway), key(ds.model)]).toEqual(["opencode", "workers-ai", "deepseek"]);
    expect(profileLogos({ harness: "claude-code", gateway: "br", model: "global.anthropic.claude-sonnet-4-6" }, { id: "br", kind: "bedrock" }).sentence)
      .toBe("Claude Code on Amazon Bedrock with Sonnet 4.6");
    expect(profileLogos({ harness: "polpo" }).sentence).toBe("Polpo with its default model");
    // a gateway known by id only: its name may still tell whose it is
    expect(key(profileLogos({ harness: "codex", gateway: "chatgpt-nina" }).gateway)).toBe("openai");
    expect(prettyModel("zai/glm-5.3")).toBe("GLM-5.3");
    expect(prettyModel("kimi-k3.1")).toBe("Kimi K3.1");
  });
});

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
const render = async (node: React.ReactNode) => { await act(async () => root.render(node)); };

describe("engine logo components", () => {
  test("vector marks: brand colour, or the text colour for black marks; accessible names", async () => {
    await render(<><EngineLogoGlyph logo="deepseek" /><EngineLogoGlyph logo="anthropic" /></>);
    const [ds, an] = [...container.querySelectorAll("svg")];
    expect(ds!.getAttribute("aria-label")).toBe("DeepSeek");
    expect(ds!.querySelector("path")!.getAttribute("fill")).toBe(ENGINE_LOGO_VECTORS.deepseek.hex);
    expect(an!.getAttribute("class")).toContain("fill-current");
    expect(an!.querySelector("path")!.getAttribute("fill")).toBeNull();
  });

  test("text marks (Polpo, Thinking Machines) and the fallback add no text", async () => {
    await render(<><EngineLogoGlyph logo="polpo" /><EngineLogoGlyph logo="thinking-machines" /><EngineLogoGlyph logo="generic" /></>);
    expect(container.textContent).toBe("");
    expect([...container.querySelectorAll('[data-testid="engine-logo"]')].map((e) => e.getAttribute("data-logo"))).toEqual(["polpo", "thinking-machines", "generic"]);
    expect(container.querySelector('[data-logo="thinking-machines"]')!.getAttribute("aria-label")).toBe("Thinking Machines Lab");
  });

  test("a tile and a profile's stacked marks, named by the sentence", async () => {
    const logos = profileLogos({ harness: "opencode", gateway: "cf", model: "zai/glm-5.3" }, { id: "cf", kind: "custom", baseUrl: "https://api.cloudflare.com/x" });
    await render(<><EngineLogoTile logo="vercel" /><ProfileLogos logos={logos} /></>);
    expect(container.querySelector('[data-testid="engine-logo-tile"]')!.getAttribute("data-logo")).toBe("vercel");
    const stack = container.querySelector('[data-testid="profile-logos"]')!;
    expect(stack.getAttribute("aria-label")).toBe("OpenCode on Cloudflare Workers AI with GLM-5.3");
    expect([...stack.querySelectorAll('[data-testid="engine-logo-tile"]')].map((t) => t.getAttribute("data-logo"))).toEqual(["opencode", "workers-ai", "zai"]);
  });

  test("the compact rows' stack: every tile small (sm), still named by the sentence", async () => {
    const logos = profileLogos({ harness: "codex", gateway: "chatgpt-nina", model: "gpt-6.2-sol" }, { id: "chatgpt-nina", kind: "cli-plan", provider: "openai" } as never);
    await render(<ProfileLogos logos={logos} size="sm" />);
    const stack = container.querySelector('[data-testid="profile-logos"]')!;
    expect(stack.getAttribute("aria-label")).toBe(logos.sentence);
    const tiles = [...stack.querySelectorAll('[data-testid="engine-logo-tile"]')];
    expect(tiles.length).toBeGreaterThan(0);
    expect(tiles.every((t) => t.className.includes("h-7 w-7"))).toBe(true);
  });

  test("a profile badge shows its marks when its profile is known, the id either way", async () => {
    await render(<ProfileBadge id="nina-sol" info={{ harness: "codex", gateway: "chatgpt-nina", model: "gpt-6.2-sol",
      logos: profileLogos({ harness: "codex", model: "gpt-6.2-sol" }, { id: "chatgpt-nina", kind: "chatgpt-subscription" }) }} />);
    const badge = container.querySelector('[data-testid="profile-badge"]')!;
    expect(badge.textContent).toBe("nina-sol");
    expect(badge.querySelector('[data-testid="profile-logos"]')!.getAttribute("aria-label")).toBe("Codex on the ChatGPT plan with GPT-6.2 Sol");
    await render(<ProfileBadge id="unknown" />);
    expect(container.querySelector('[data-testid="profile-logos"]')).toBeNull();
    expect(container.querySelector('[data-testid="profile-badge"]')!.textContent).toBe("unknown");
  });
});

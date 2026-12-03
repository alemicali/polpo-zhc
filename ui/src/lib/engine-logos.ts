/**
 * Which official mark an engine shows (Settings → Engines, the agent's Engine profiles tab, profile
 * badges): a harness's, a gateway's and a model maker's, read from the profile's harness, its gateway
 * (kind, provider, endpoint) and its model id (`deepseek/…`, `zai/…`, `global.anthropic.…`, `gpt-…`,
 * `@cf/…`). Pure: the marks themselves are in generated/engine-logos.ts, drawn by
 * components/shared/engine-logo.tsx. Unknown → the generic mark.
 */
import type { EngineHarness, ModelGatewayKind } from "@polpo-ai/react";
import { ENGINE_LOGO_VECTORS, type EngineLogoVectorKey } from "@/generated/engine-logos";
import { modelLabel } from "@/lib/run-context";

/** The vector marks plus the ones drawn without a vendor glyph. */
export type EngineLogoKey = EngineLogoVectorKey | "polpo" | "cli" | "custom" | "thinking-machines" | "generic";

export interface EngineLogo {
  key: EngineLogoKey;
  /** What the mark stands for here ("Codex", "ChatGPT plan", "DeepSeek"). */
  title: string;
}

/** The brand names of the marks without a vector. */
const OTHER_TITLES: Record<Exclude<EngineLogoKey, EngineLogoVectorKey>, string> = {
  polpo: "Polpo", cli: "CLI", custom: "Custom endpoint", "thinking-machines": "Thinking Machines Lab", generic: "Unknown provider",
};

export function engineLogoTitle(key: EngineLogoKey): string {
  return key in ENGINE_LOGO_VECTORS ? ENGINE_LOGO_VECTORS[key as EngineLogoVectorKey].title : OTHER_TITLES[key as keyof typeof OTHER_TITLES];
}

const logo = (key: EngineLogoKey, title = engineLogoTitle(key)): EngineLogo => ({ key, title });

// ── Harnesses ──

const HARNESS: Record<EngineHarness, EngineLogo> = {
  polpo: logo("polpo", "Polpo"),
  "claude-code": logo("claude-code", "Claude Code"),
  // Codex has no mark of its own: OpenAI's
  codex: logo("openai", "Codex"),
  opencode: logo("opencode", "OpenCode"),
  cli: logo("cli", "CLI"),
};

export function harnessLogo(harness: EngineHarness | string | undefined): EngineLogo {
  return HARNESS[harness as EngineHarness] ?? logo("generic", harness || engineLogoTitle("generic"));
}

// ── Providers (a gateway's provider, a model id's maker) ──

/** A provider / maker id → its mark; undefined when unknown. Loose: "openai-codex", "moonshotai", "z-ai", "meta-llama"… */
export function providerLogo(provider: string | undefined): EngineLogo | undefined {
  const p = provider?.trim().toLowerCase();
  if (!p) return undefined;
  const rules: Array<[RegExp, EngineLogoKey, string?]> = [
    [/^anthropic\b/, "anthropic"],
    [/^claude\b/, "anthropic"],
    [/^(openai|chatgpt|azure-openai)\b/, "openai"],
    [/^(amazon-)?bedrock\b/, "bedrock"],
    [/^(aws|amazon)\b/, "aws"],
    [/^google-vertex\b|^vertex/, "google-cloud", "Google Vertex AI"],
    [/^(google|gemini)\b/, "gemini"],
    [/^(mistral|mistralai)\b/, "mistral"],
    [/^deepseek/, "deepseek"],
    [/^kimi/, "kimi"],
    [/^moonshot/, "moonshot"],
    [/^(zai|z-ai|z\.ai|zhipu|zhipuai|glm)\b/, "zai"],
    [/^(xai|x-ai|grok)\b/, "xai"],
    [/^(meta|meta-llama|llama)\b/, "meta"],
    [/^(cloudflare|cloudflare-workers-ai|workers-ai|cf)\b/, "workers-ai"],
    [/^(vercel|vercel-ai-gateway)\b/, "vercel"],
    [/^(thinkingmachines|thinking-machines|tml)\b/, "thinking-machines"],
  ];
  for (const [re, key, title] of rules) if (re.test(p)) return logo(key, title);
  return undefined;
}

// ── Models ──

const BEDROCK_REGION = /^(global|us|eu|apac|ap|jp|au|ca|us-gov)\./;

/** The model maker a model id reveals; undefined when it does not. */
export function modelLogo(model: string | undefined): EngineLogo | undefined {
  let m = model?.trim().toLowerCase();
  if (!m) return undefined;
  // Workers AI catalog ids: @cf/<maker>/<model> — the maker when known, else Cloudflare's
  if (m.startsWith("@cf/") || m.startsWith("@hf/")) {
    const maker = providerLogo(m.split("/")[1]);
    return maker ?? logo("workers-ai");
  }
  // provider:model (Polpo's model specs)
  if (m.includes(":") && !m.includes("/")) {
    const [head, tail] = [m.slice(0, m.indexOf(":")), m.slice(m.indexOf(":") + 1)];
    const byHead = providerLogo(head);
    if (byHead && byHead.key !== "workers-ai" && byHead.key !== "vercel") return byHead;
    m = tail;
  }
  // maker/model (gateways, OpenRouter, Vercel AI Gateway): the first segment that names a maker
  if (m.includes("/")) {
    const parts = m.split("/");
    for (const part of parts.slice(0, -1)) {
      const maker = providerLogo(part);
      if (maker && maker.key !== "vercel" && maker.key !== "workers-ai") return maker;
    }
    m = parts.at(-1)!;
  }
  // Bedrock ids: [region.]maker.model
  const bedrock = m.replace(BEDROCK_REGION, "");
  if (/^[a-z-]+\.[a-z]/.test(bedrock)) {
    const maker = providerLogo(bedrock.slice(0, bedrock.indexOf(".")));
    if (maker) return maker;
  }
  const names: Array<[RegExp, EngineLogoKey]> = [
    [/^(claude|anthropic)/, "anthropic"],
    [/^(gpt|chatgpt|codex|o[1-9](-|$)|openai)/, "openai"],
    [/^(gemini|gemma)/, "gemini"],
    [/^deepseek/, "deepseek"],
    [/^kimi/, "kimi"],
    [/^moonshot/, "moonshot"],
    [/^(glm|zai|chatglm)/, "zai"],
    [/^grok/, "xai"],
    [/^(llama|meta)/, "meta"],
    [/^(mistral|codestral|devstral|magistral|ministral|pixtral)/, "mistral"],
  ];
  for (const [re, key] of names) if (re.test(m)) return logo(key);
  return undefined;
}

/** "gpt-6.2-sol" → "GPT-6.2 Sol", "claude-sonnet-4-6" → "Sonnet 4.6", "deepseek/deepseek-v4-flash" → "DeepSeek V4 Flash". */
export function prettyModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const claude = modelLabel(model);
  if (claude && claude !== model && !claude.includes("/") && /^(Opus|Sonnet|Haiku|Fable) /.test(claude)) return claude;
  const tail = model.split("/").at(-1)!.replace(BEDROCK_REGION, "").split(":").at(-1)!;
  const ACRONYMS = new Set(["gpt", "glm", "oss", "ai", "vl", "r1"]);
  const BRANDS: Record<string, string> = { deepseek: "DeepSeek", chatgpt: "ChatGPT", openai: "OpenAI", xai: "xAI" };
  const words = tail.split(/[-_ ]+/).filter(Boolean).map((w) => {
    const l = w.toLowerCase();
    if (BRANDS[l]) return BRANDS[l];
    if (ACRONYMS.has(l)) return l.toUpperCase();
    if (/^\d/.test(w)) return w;
    return w.charAt(0).toUpperCase() + w.slice(1);
  });
  // GPT-6.2, GLM-5.3: an acronym and its version stay joined
  const out: string[] = [];
  for (const w of words) {
    const prev = out.at(-1);
    if (prev && /^(GPT|GLM)$/.test(prev) && /^\d/.test(w)) out[out.length - 1] = `${prev}-${w}`;
    else out.push(w);
  }
  return out.join(" ");
}

// ── Gateways ──

export interface GatewayLike {
  id?: string;
  label?: string;
  kind: ModelGatewayKind | string;
  provider?: string;
  baseUrl?: string;
  cli?: { cli?: string } | null;
}

/** A gateway's mark and what to call it in a sentence ("ChatGPT plan", "Amazon Bedrock", "Anthropic API"). */
export function gatewayLogo(g: GatewayLike | undefined): EngineLogo {
  if (!g) return logo("generic");
  const url = g.baseUrl?.toLowerCase() ?? "";
  switch (g.kind) {
    case "chatgpt-subscription": return logo("openai", "ChatGPT plan");
    case "bedrock": return logo("bedrock", "Amazon Bedrock");
    case "vertex": return logo("google-cloud", "Google Vertex AI");
    case "vercel-ai-gateway": return logo("vercel", "Vercel AI Gateway");
    case "cli-plan": {
      const cli = g.cli?.cli?.toLowerCase();
      if (cli?.includes("claude")) return logo("claude", "Claude plan");
      if (cli?.includes("codex")) return logo("openai", "ChatGPT plan");
      return logo("cli", "CLI plan");
    }
    case "provider-api": {
      const p = providerLogo(g.provider);
      return p ? { key: p.key, title: `${p.title} API` } : logo("generic", g.provider ? `${g.provider} API` : "Provider API");
    }
    case "custom": {
      if (url.includes("cloudflare") || url.includes("workers.dev")) return logo("workers-ai", "Cloudflare Workers AI");
      if (url.includes("ai-gateway.vercel") || url.includes("vercel.sh")) return logo("vercel", "Vercel AI Gateway");
      if (url.includes("anthropic.com")) return logo("anthropic", "Anthropic API");
      if (url.includes("openai.com")) return logo("openai", "OpenAI API");
      if (url.includes("deepseek.com")) return logo("deepseek");
      if (url.includes("moonshot")) return logo("moonshot");
      if (url.includes("z.ai") || url.includes("bigmodel.cn")) return logo("zai");
      if (url.includes("mistral.ai")) return logo("mistral");
      if (url.includes("x.ai")) return logo("xai");
      const hinted = providerLogo(g.provider) ?? providerLogo(g.id) ?? providerLogo(g.label);
      return hinted ? { key: hinted.key, title: hinted.key === "workers-ai" ? "Cloudflare Workers AI" : hinted.title } : logo("custom", g.label ?? "Custom endpoint");
    }
    default: return providerLogo(g.provider) ?? logo("generic", g.label ?? g.kind);
  }
}

// ── Profiles ──

export interface ProfileLike { harness: EngineHarness | string; gateway?: string; model?: string }

export interface ProfileLogos {
  harness: EngineLogo;
  /** Its gateway's (none: Polpo by provider, or no gateway). */
  gateway?: EngineLogo;
  /** The model maker's, when the model id reveals it and it is not already the gateway's mark. */
  model?: EngineLogo;
  /** "Codex on the ChatGPT plan with GPT-6.2 Sol". */
  sentence: string;
}

/** The marks a profile shows and the sentence that reads them. */
export function profileLogos(p: ProfileLike, gw?: GatewayLike): ProfileLogos {
  const harness = harnessLogo(p.harness);
  // only the gateway's id known: its name may still say whose it is ("chatgpt-nina", "bedrock-eu")
  const hinted = !gw && p.gateway ? providerLogo(p.gateway) : undefined;
  const gateway = gw ? gatewayLogo(gw) : p.gateway ? { key: hinted?.key ?? "generic", title: p.gateway } : undefined;
  const maker = modelLogo(p.model);
  const model = maker && maker.key !== gateway?.key && maker.key !== harness.key ? maker : undefined;
  const on = gateway
    ? ` on ${gw?.kind === "chatgpt-subscription" || gw?.kind === "cli-plan" ? "the " : ""}${gateway.title}`
    : "";
  const shownModel = prettyModel(p.model);
  const sentence = `${harness.title}${on} with ${shownModel ?? "its default model"}`;
  return { harness, ...(gateway ? { gateway } : {}), ...(model ? { model } : {}), sentence };
}

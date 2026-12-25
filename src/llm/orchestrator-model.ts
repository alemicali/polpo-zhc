/**
 * The model Polpo itself uses (chat, Spotlight ask, generators) when `settings.orchestratorModel`
 * may be unset: the configured one first; otherwise a model of a connected provider, so a fresh
 * instance with only an API key still works. Throws a readable error pointing to Settings →
 * Orchestrator when neither is available.
 */
import type { ModelConfig } from "../core/types.js";
import { detectProviders } from "../setup/providers.js";
import { listModels, resolveModel, resolveModelSpec } from "./pi-client.js";

/**
 * Providers tried first when nothing is configured, each with its preferred models (the first one
 * in the catalog is picked); a provider's catalog order is alphabetical, so it is the last resort.
 */
const PREFERRED: Record<string, string[]> = {
  "anthropic": ["claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6", "claude-sonnet-4-5"],
  "openai-codex": ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra", "gpt-5.6-sol"],
  "openai": ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra", "gpt-5.5"],
  "google": ["gemini-3.1-pro-preview", "gemini-3.8-flash", "gemini-3.5-flash"],
  "openrouter": ["~anthropic/claude-sonnet-latest", "anthropic/claude-sonnet-5.6", "anthropic/claude-sonnet-5.5"],
  // Bedrock: always a global.* inference profile, never a regional one (us.*, eu.*…)
  "amazon-bedrock": ["global.anthropic.claude-sonnet-5-5", "global.anthropic.claude-sonnet-5", "global.anthropic.claude-sonnet-4-6"],
};
const PREFERRED_PROVIDERS = Object.keys(PREFERRED);

export class NoOrchestratorModelError extends Error {
  readonly code = "NO_MODEL";
  constructor() {
    super("Polpo's model is not configured: set it in Settings → Orchestrator, or connect a provider in Settings → Providers.");
    this.name = "NoOrchestratorModelError";
  }
}

/** The configured orchestrator model, or the first model of a connected provider; undefined when none. */
export function effectiveOrchestratorModel(configured: string | ModelConfig | undefined | null): string | ModelConfig | undefined {
  if (configured && resolveModelSpec(configured)) return configured;
  try {
    const connected = detectProviders().filter((p) => p.hasKey).map((p) => p.name);
    const ordered = [...PREFERRED_PROVIDERS.filter((p) => connected.includes(p)), ...connected.filter((p) => !PREFERRED_PROVIDERS.includes(p))];
    for (const provider of ordered) {
      const ids = listModels(provider).map((m) => m.id).filter((id) => provider !== "amazon-bedrock" || id.startsWith("global."));
      const id = (PREFERRED[provider] ?? []).find((candidate) => ids.includes(candidate)) ?? ids[0];
      if (id) return `${provider}:${id}`;
    }
  } catch { /* provider catalog unavailable */ }
  return undefined;
}

/** Like {@link effectiveOrchestratorModel}, throwing {@link NoOrchestratorModelError} when there is none. */
export function requireOrchestratorModel(configured: string | ModelConfig | undefined | null): string | ModelConfig {
  const model = effectiveOrchestratorModel(configured);
  if (!model) throw new NoOrchestratorModelError();
  return model;
}

/**
 * The model of an agent's chat turns on Polpo's engine (web chat, channels, suite roles): its own
 * model when it runs on Polpo's engine; for a harness agent (whose model is the harness's, e.g.
 * "@cf/zai-org/glm-5.3") and for an agent without a model, Polpo's model (the configured one, else a
 * connected provider's), so a turn never fails with "No model configured" while the instance has a
 * usable model. The agent keeps its identity and prompt: only the model changes. Answers to other
 * agents (ask_agent, message_agent, escalate) do not use it for harness and CLI agents: they run on
 * the agent's own engine (harness/answer-turn.ts, cli-engine/chat.ts).
 */
export function agentChatModelSpec(agent: { model?: string; engine?: unknown }, orchestratorModel: string | ModelConfig | undefined | null): string | undefined {
  const own = typeof agent.model === "string" && agent.model.trim() ? agent.model.trim() : undefined;
  const native = agent.engine === undefined || agent.engine === null || agent.engine === "polpo";
  if (own && native) return own;
  if (own) {
    // a Polpo provider:model kept on a harness agent still answers its chats
    try { resolveModel(own); return own; } catch { /* the harness's own id: Polpo's model below */ }
  }
  if (!own && process.env.POLPO_MODEL?.trim()) return process.env.POLPO_MODEL.trim();
  const configured = orchestratorModel ? resolveModelSpec(orchestratorModel) : undefined;
  return configured ?? connectedChatModel() ?? own;
}

/**
 * A connected provider's model for an agent's chat when nothing is configured: providers with a
 * key or ambient credentials (env, AWS, Vertex) before OAuth-only ones, whose token may have
 * expired without a working refresh (an expired Anthropic login made every turn fail with
 * "No API key for provider: anthropic" while Bedrock was connected).
 */
export function connectedChatModel(): string | undefined {
  try {
    const providers = detectProviders().filter((p) => p.hasKey);
    const rank = (p: { name: string; source: string }) => (p.source === "env" ? 0 : 1) * 100 + (PREFERRED_PROVIDERS.includes(p.name) ? PREFERRED_PROVIDERS.indexOf(p.name) : 50);
    for (const provider of [...providers].sort((a, b) => rank(a) - rank(b)).map((p) => p.name)) {
      const ids = listModels(provider).map((m) => m.id).filter((id) => provider !== "amazon-bedrock" || id.startsWith("global."));
      const id = (PREFERRED[provider] ?? []).find((candidate) => ids.includes(candidate)) ?? ids[0];
      if (id) return `${provider}:${id}`;
    }
  } catch { /* provider catalog unavailable */ }
  return undefined;
}

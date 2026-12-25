/**
 * Which model looks at an image for image_analyze (a chat turn with the image attached).
 *
 *   1. the model the call names ("provider:model");
 *   2. the agent's own model, when it is a Polpo provider:model that takes images and can be called
 *      (not for harness / CLI agents: their model is the harness's, e.g. "@cf/zai-org/glm-5.3");
 *   3. settings.visionModel (Settings → Media → Vision model);
 *   4. Polpo's own model (settings.orchestratorModel), when it takes images and can be called;
 *   5. the first connected provider's vision model (Bedrock: only global.* inference profiles).
 *
 * Nothing works → a clear error naming settings.visionModel. No model is called here.
 */
import type { AgentConfig, PolpoSettings } from "@polpo-ai/core";
import { MediaError } from "@polpo-ai/core";
import { hasProviderCredentials, isModelAllowed, listModels, resolveModel } from "../llm/pi-client.js";
import { listCustomProviderIds } from "../llm/custom-providers.js";
import { detectProviders } from "../setup/providers.js";

/** What a model spec resolves to: only what the choice needs. */
export interface VisionModelInfo {
  provider: string;
  id: string;
  input: string[];
}

export interface VisionModelDeps {
  settings: () => PolpoSettings | undefined;
  agents: () => Promise<AgentConfig[]> | AgentConfig[];
  /** A "provider:model" spec → its catalog entry (throws when unknown). */
  resolveModel: (spec: string) => VisionModelInfo;
  /** Whether the provider can be called (env key, ambient credentials, OAuth profile, vault key). */
  hasCredentials: (provider: string) => boolean;
  /** The providers with credentials, in no particular order. */
  connectedProviders: () => string[];
  /** The catalog's models of a provider. */
  providerModels: (provider: string) => VisionModelInfo[];
  /** The model allowlist (settings.modelAllowlist): false = not allowed. */
  isAllowed?: (spec: string) => boolean;
  /** Whether the provider's only credential is an OAuth login (tried after keyed providers). */
  oauthOnly?: (provider: string) => boolean;
}

export type VisionModelSource = "request" | "agent" | "setting" | "polpo" | "auto";

export interface VisionModelChoice {
  /** The model to look with ("provider:model"); absent when the agent itself answers. */
  model?: string;
  /** The agent whose chat answers (its own model sees images). */
  agent?: string;
  source: VisionModelSource;
}

/** Where people set the vision model. */
export const VISION_MODEL_SETTING = "settings.visionModel (Settings → Media → Vision model)";

/** Connected providers tried first, with their preferred vision models (best first). */
const PREFERRED: Array<[string, string[]]> = [
  ["amazon-bedrock", ["global.anthropic.claude-sonnet-5-5", "global.anthropic.claude-haiku-5-5", "global.anthropic.claude-sonnet-4-6", "global.anthropic.claude-haiku-4-5-20251001-v1:0"]],
  ["anthropic", ["claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-sonnet-4-6", "claude-haiku-4-5"]],
  ["openai", ["gpt-5.4-mini", "gpt-4.1-mini", "gpt-4o-mini"]],
  ["google", ["gemini-3.5-flash", "gemini-2.5-flash"]],
  ["openrouter", ["~anthropic/claude-sonnet-latest", "anthropic/claude-sonnet-5.6", "anthropic/claude-sonnet-5.5", "~anthropic/claude-haiku-latest"]],
  ["vercel-ai-gateway", ["anthropic/claude-sonnet-5.6", "anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5"]],
];

const BEDROCK = "amazon-bedrock";
const REGIONAL_PROFILE = /^(us|us-gov|eu|apac|au|jp|ca)\.(.+)$/;

/** Bedrock: a global.* inference profile instead of a regional one (us.*, eu.*…) or a bare model id. */
export function preferGlobalBedrock(spec: string, deps: Pick<VisionModelDeps, "providerModels">): string {
  const i = spec.indexOf(":");
  if (i < 0 || spec.slice(0, i) !== BEDROCK) return spec;
  const id = spec.slice(i + 1);
  if (id.startsWith("global.")) return spec;
  const base = REGIONAL_PROFILE.exec(id)?.[2] ?? id;
  const global = `global.${base}`;
  try {
    if (deps.providerModels(BEDROCK).some((m) => m.id === global)) return `${BEDROCK}:${global}`;
  } catch { /* catalog unavailable: keep it */ }
  return spec;
}

function modelSpecOf(model: unknown): string | undefined {
  if (typeof model === "string" && model.trim()) return model.trim();
  const primary = (model as { primary?: unknown } | undefined)?.primary;
  return typeof primary === "string" && primary.trim() ? primary.trim() : undefined;
}

/** Why a spec cannot look at images (undefined: it can). */
function problemOf(spec: string, deps: VisionModelDeps): string | undefined {
  if (!/^[^\s:]+:\S+$/.test(spec)) return `"${spec}" is not a "provider:model" spec`;
  let info: VisionModelInfo;
  try { info = deps.resolveModel(spec); } catch (err) { return err instanceof Error ? err.message : String(err); }
  if (!info.input.includes("image")) return `${spec} does not take images`;
  if (deps.isAllowed && !deps.isAllowed(spec)) return `${spec} is not in the model allowlist`;
  if (!deps.hasCredentials(info.provider)) return `no credentials for provider ${info.provider} (connect it in Settings → Providers)`;
  return undefined;
}

function isNativeAgent(agent: AgentConfig): boolean {
  const engine = (agent as { engine?: unknown }).engine;
  return engine === undefined || engine === null || engine === "polpo";
}

/** The first connected provider's vision model. */
function autoPick(deps: VisionModelDeps, tried: Set<string>): string | undefined {
  let connected: string[];
  try { connected = deps.connectedProviders(); } catch { connected = []; }
  // providers with a key or ambient credentials before OAuth-only ones (a login may have expired),
  // each group in the preferred order
  const preferredIndex = (p: string) => { const i = PREFERRED.findIndex(([q]) => q === p); return i < 0 ? PREFERRED.length : i; };
  const tier = (p: string) => (deps.oauthOnly?.(p) ? 1 : 0);
  const ordered = [...new Set(connected)].sort((a, b) => tier(a) - tier(b) || preferredIndex(a) - preferredIndex(b) || a.localeCompare(b));
  for (const provider of ordered) {
    const preferred = PREFERRED.find(([p]) => p === provider)?.[1] ?? [];
    let models: VisionModelInfo[] = [];
    try { models = deps.providerModels(provider); } catch { /* not in the catalog */ }
    const vision = models.filter((m) => m.input.includes("image") && (provider !== BEDROCK || m.id.startsWith("global.")));
    const candidates = [...preferred.filter((id) => vision.some((m) => m.id === id)), ...vision.map((m) => m.id).filter((id) => !preferred.includes(id))];
    for (const id of candidates) {
      const spec = `${provider}:${id}`;
      if (tried.has(spec)) continue;
      tried.add(spec);
      if (!problemOf(spec, deps)) return spec;
    }
  }
  return undefined;
}

/**
 * The model (or agent) that answers an image_analyze call. Throws a MediaError (400) naming
 * settings.visionModel when no vision model can be used.
 */
export async function resolveVisionModel(req: { model?: string; agent?: string }, deps: VisionModelDeps): Promise<VisionModelChoice> {
  // 1. the model asked for: used as given (Bedrock: its global profile), or a clear error
  if (req.model?.trim()) {
    const spec = preferGlobalBedrock(req.model.trim(), deps);
    const problem = problemOf(spec, deps);
    if (problem) throw new MediaError(`The vision model ${spec} cannot be used: ${problem}. Name another vision-capable "provider:model", or leave model out to use ${VISION_MODEL_SETTING}.`, 400);
    return { model: spec, source: "request" };
  }
  const notes: string[] = [];
  const tried = new Set<string>();
  // 2. the agent's own model, when it is Polpo's provider:model and sees images
  if (req.agent) {
    const agents = await deps.agents();
    const agent = agents.find((a) => a.name === req.agent);
    const own = modelSpecOf(agent?.model);
    if (agent && own) {
      const spec = preferGlobalBedrock(own, deps);
      tried.add(spec);
      const problem = problemOf(spec, deps);
      // the agent's own chat answers when it runs on Polpo's engine with that very model; else its model alone
      if (!problem) return isNativeAgent(agent) && own === spec ? { agent: agent.name, source: "agent" } : { model: spec, source: "agent" };
      notes.push(`the agent's model ${own}: ${problem}`);
    } else if (agent && !isNativeAgent(agent)) {
      notes.push(`${agent.name} runs on a harness (its model is the harness's, not a Polpo provider:model)`);
    } else if (agent) {
      notes.push(`${agent.name} has no model of its own`);
    }
  }
  const settings = deps.settings();
  // 3. the instance's vision model
  const configured = settings?.visionModel?.trim();
  if (configured) {
    const spec = preferGlobalBedrock(configured, deps);
    tried.add(spec);
    const problem = problemOf(spec, deps);
    if (!problem) return { model: spec, source: "setting" };
    notes.push(`settings.visionModel ${configured}: ${problem}`);
  }
  // 4. Polpo's own model
  const polpo = modelSpecOf(settings?.orchestratorModel) ?? (process.env.POLPO_MODEL?.trim() || undefined);
  if (polpo) {
    const spec = preferGlobalBedrock(polpo, deps);
    if (!tried.has(spec)) {
      tried.add(spec);
      if (!problemOf(spec, deps)) return { model: spec, source: "polpo" };
    }
  }
  // 5. the first connected vision-capable provider
  const auto = autoPick(deps, tried);
  if (auto) return { model: auto, source: "auto" };
  throw new MediaError(
    `No vision model can look at this image${notes.length ? ` (${notes.join("; ")})` : ""} and no connected provider offers one. `
      + `Set ${VISION_MODEL_SETTING} to a vision-capable "provider:model" (e.g. amazon-bedrock:global.anthropic.claude-sonnet-5-5), `
      + `connect a vision-capable provider, or pass model to image_analyze.`,
    400, "NOT_CONFIGURED",
  );
}

/** The instance's catalog, credentials and agents (the running orchestrator). */
export function visionModelDeps(o: { getConfig(): { settings?: PolpoSettings } | null | undefined; getAgents(): Promise<AgentConfig[]> }): VisionModelDeps {
  let detected: Map<string, string> | undefined;
  const connected = (): Map<string, string> => {
    detected ??= new Map(detectProviders().filter((p) => p.hasKey).map((p) => [p.name, p.source]));
    return detected;
  };
  return {
    settings: () => o.getConfig()?.settings,
    agents: () => o.getAgents(),
    resolveModel: (spec) => {
      const m = resolveModel(spec);
      return { provider: String(m.provider), id: m.id, input: [...m.input] };
    },
    hasCredentials: (provider) => hasProviderCredentials(provider) || connected().has(provider),
    connectedProviders: () => [...connected().keys(), ...listCustomProviderIds().filter((id) => hasProviderCredentials(id))],
    providerModels: (provider) => listModels(provider).map((m) => ({ provider: m.provider, id: m.id, input: m.input })),
    isAllowed: (spec) => isModelAllowed(spec),
    oauthOnly: (provider) => connected().get(provider) === "oauth" && !hasProviderCredentials(provider),
  };
}

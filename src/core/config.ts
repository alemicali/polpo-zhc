import { daytonaProviderErrors, normalizeSandboxSettings } from "@polpo-ai/core/sandbox";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import type { PolpoFileConfig, PolpoFileConfigRaw, PolpoSettings, PolpoConfig, ProviderConfig, ModelConfig, Team } from "./types.js";
import { getPolpoDir } from "./constants.js";
import { normalizeOrchestratorName, ORCHESTRATOR_NAME_MAX_LENGTH } from "./orchestrator-name.js";
import { normalizeVaultRef } from "@polpo-ai/core/vault-ref";
import { parseStoredProvider } from "@polpo-ai/core/provider-config";
import { setArtifactLimits } from "@polpo-ai/core/artifacts";
import { sanitizeAppearanceSettings, isEmptyAppearance, parseEgressProxies, parseComputers, parseTailscaleSettings, EGRESS_FAILURE_POLICIES, isEgressFailurePolicy, computerEgressProblem, isRemoteComputer, COMPUTER_ID_PATTERN, HOST_COMPUTER_ID, parseHarnessesSettings, parseAgentEngineSetting, connectorToolsProblems, normalizeConnectorTools, agentNotifyChannelsProblems, normalizeAgentNotifyChannels, normalizeDependencyResultsSettings, normalizeOutputsSettings, normalizeDecisionSettings, normalizeMediaSettings, normalizeBackupSettings, normalizeCostSettings, talksToProblem, normalizeTalksTo, normalizeNotificationLanguage } from "@polpo-ai/core";

const DEFAULT_SETTINGS: PolpoSettings = {
  maxRetries: 3,
  workDir: ".",
  logLevel: "normal",
};

// --- .polpo/polpo.json (persistent project config) ---

export function loadPolpoConfig(polpoDir: string): PolpoFileConfig | undefined {
  const filePath = join(polpoDir, "polpo.json");
  if (!existsSync(filePath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf-8")) as PolpoFileConfigRaw;
    return migrateConfig(raw);
  } catch { return undefined; }
}

/** Migrate old singular `team` config to new `teams` array. */
function migrateConfig(raw: PolpoFileConfigRaw): PolpoFileConfig {
  let teams: Team[];
  if (raw.teams && raw.teams.length > 0) {
    teams = raw.teams;
  } else if (raw.team) {
    // Legacy: singular team → wrap in array
    teams = [raw.team];
  } else {
    teams = [{ name: "default", agents: [] }];
  }

  return {
    project: raw.project ?? "",
    teams,
    settings: raw.settings as PolpoSettings ?? { maxRetries: 3, workDir: ".", logLevel: "normal" },
    providers: raw.providers,
  };
}

export function savePolpoConfig(polpoDir: string, config: PolpoFileConfig): void {
  if (!existsSync(polpoDir)) mkdirSync(polpoDir, { recursive: true });
  writeFileSync(join(polpoDir, "polpo.json"), JSON.stringify(config, null, 2), "utf-8");
}

/**
 * Persist only `settings` into polpo.json, preserving everything else in the file as-is
 * (providers with all their fields, project, legacy keys). Used by the settings API, which
 * edits an in-memory config whose `providers` / `teams` are parsed views, not file content.
 */
export function savePolpoSettings(polpoDir: string, settings: Record<string, unknown>): void {
  const filePath = join(polpoDir, "polpo.json");
  let raw: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      raw = JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    } catch {
      throw new Error("polpo.json is not valid JSON — refusing to overwrite it");
    }
  }
  const rawSettings = (raw.settings && typeof raw.settings === "object" ? raw.settings : {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...settings };
  // Never write values that only came from the environment (e.g. DATABASE_URL) into the file.
  if (rawSettings.databaseUrl === undefined && next.databaseUrl !== undefined && next.databaseUrl === process.env.DATABASE_URL) {
    delete next.databaseUrl;
  }
  for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
  if (!existsSync(polpoDir)) mkdirSync(polpoDir, { recursive: true });
  writeFileSync(filePath, JSON.stringify({ ...raw, settings: next }, null, 2), "utf-8");
}

/** Set (or, with undefined, remove) one key of polpo.json's `settings`; nothing else in the file changes. */
export function savePolpoSettingsKey(polpoDir: string, key: string, value: unknown): void {
  const filePath = join(polpoDir, "polpo.json");
  let raw: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      raw = JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    } catch {
      throw new Error("polpo.json is not valid JSON — refusing to overwrite it");
    }
  }
  const settings = { ...((raw.settings && typeof raw.settings === "object" ? raw.settings : {}) as Record<string, unknown>) };
  if (value === undefined) delete settings[key];
  else settings[key] = value;
  if (!existsSync(polpoDir)) mkdirSync(polpoDir, { recursive: true });
  writeFileSync(filePath, JSON.stringify({ ...raw, settings }, null, 2), "utf-8");
}

/**
 * Read-modify-write the raw `providers` map of polpo.json (nothing else in the file changes).
 * Returns the new raw providers map.
 */
export function mutatePolpoProviders(
  polpoDir: string,
  mutate: (providers: Record<string, unknown>) => void,
): Record<string, unknown> {
  const filePath = join(polpoDir, "polpo.json");
  if (!existsSync(filePath)) throw new Error("polpo.json not found");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
  } catch {
    throw new Error("polpo.json is not valid JSON — refusing to overwrite it");
  }
  const providers = (raw.providers && typeof raw.providers === "object" && !Array.isArray(raw.providers)
    ? { ...(raw.providers as Record<string, unknown>) }
    : {}) as Record<string, unknown>;
  mutate(providers);
  const next = { ...raw };
  if (Object.keys(providers).length > 0) next.providers = providers;
  else delete next.providers;
  writeFileSync(filePath, JSON.stringify(next, null, 2), "utf-8");
  return providers;
}

// --- Validation helpers ---

export function validateAgents(agents: any[]): void {
  for (const agent of agents) {
    if (!agent.name || typeof agent.name !== "string") {
      throw new Error("Each agent must have a name");
    }
    if (agent.name.trim().startsWith("$")) {
      throw new Error(`Invalid agent name "${agent.name}": names starting with "$" are reserved`);
    }
    // Validate allowedPaths
    if (agent.allowedPaths !== undefined) {
      if (!Array.isArray(agent.allowedPaths)) {
        throw new Error(`Agent "${agent.name}": allowedPaths must be an array of strings`);
      }
      for (const p of agent.allowedPaths) {
        if (typeof p !== "string" || p.trim() === "") {
          throw new Error(`Agent "${agent.name}": each allowedPaths entry must be a non-empty string`);
        }
      }
    }
    // Validate browser profile name
    if (agent.browserProfile !== undefined) {
      if (typeof agent.browserProfile !== "string" || !/^[a-zA-Z0-9_-]+$/.test(agent.browserProfile)) {
        throw new Error(`Agent "${agent.name}": browserProfile must contain only letters, numbers, hyphens, underscores`);
      }
    }
    if (agent.browserEgress !== undefined && (typeof agent.browserEgress !== "string" || !/^[A-Za-z0-9_-]*$/.test(agent.browserEgress))) {
      throw new Error(`Agent "${agent.name}": browserEgress must be the name of a proxy in settings.egressProxies`);
    }
    if (agent.browserHeaded !== undefined && typeof agent.browserHeaded !== "boolean") {
      throw new Error(`Agent "${agent.name}": browserHeaded must be true or false`);
    }
    if (agent.computers !== undefined && (!Array.isArray(agent.computers) || agent.computers.some((c: unknown) => typeof c !== "string" || (c !== HOST_COMPUTER_ID && !COMPUTER_ID_PATTERN.test(c))))) {
      throw new Error(`Agent "${agent.name}": computers must be a list of computer ids (settings.computers)`);
    }
    if (agent.defaultComputer !== undefined && (typeof agent.defaultComputer !== "string" || (agent.defaultComputer !== HOST_COMPUTER_ID && !COMPUTER_ID_PATTERN.test(agent.defaultComputer)))) {
      throw new Error(`Agent "${agent.name}": defaultComputer must be "host" or a computer id (settings.computers)`);
    }
    // engine: "polpo" (default) or { harness, model?, ... } (the settings check is agentEngineProblem)
    if (agent.engine !== undefined) {
      const engine = parseAgentEngineSetting(agent.engine, `Agent "${agent.name}": engine`);
      if (engine) agent.engine = engine; else delete agent.engine;
    }
    // connectorTools: { <connector id>: "*" | [tool names] } (unknown tool names are kept: the connector may be disconnected)
    if (agent.connectorTools !== undefined) {
      const problems = connectorToolsProblems(agent.connectorTools);
      if (problems.length) throw new Error(`Agent "${agent.name}": ${problems[0]}`);
      const normalized = normalizeConnectorTools(agent.connectorTools);
      if (normalized) agent.connectorTools = normalized; else delete agent.connectorTools;
    }
    // notifyChannels: "*" | [{ channel, targets? }] (a channel not configured yet is kept: it may come later)
    if (agent.notifyChannels !== undefined) {
      const problems = agentNotifyChannelsProblems(agent.notifyChannels);
      if (problems.length) throw new Error(`Agent "${agent.name}": ${problems[0]}`);
      const normalized = normalizeAgentNotifyChannels(agent.notifyChannels);
      if (normalized) agent.notifyChannels = normalized; else delete agent.notifyChannels;
    }
    if (agent.notifyRateLimit !== undefined && (typeof agent.notifyRateLimit !== "number" || !Number.isInteger(agent.notifyRateLimit) || agent.notifyRateLimit < 1 || agent.notifyRateLimit > 60)) {
      throw new Error(`Agent "${agent.name}": notifyRateLimit must be a whole number of messages per minute (1–60)`);
    }
    // Vault credentials are now stored in .polpo/vault.enc (encrypted) — no longer inline.
    // Silently strip any leftover vault field from old configs.
    if ((agent as any).vault) delete (agent as any).vault;

    // Validate identity
    if (agent.identity) {
      if (agent.identity.responsibilities && !Array.isArray(agent.identity.responsibilities)) {
        throw new Error(`Agent "${agent.name}": identity.responsibilities must be an array`);
      }
    }
    // Validate reportsTo — self-reference
    if (agent.reportsTo === agent.name) {
      throw new Error(`Agent "${agent.name}": cannot report to itself`);
    }
    // Communication lines (talksTo): names that no longer exist are ignored, not refused
    if (agent.talksTo !== undefined) {
      const problem = talksToProblem(agent.talksTo);
      if (problem) throw new Error(`Agent "${agent.name}": ${problem}`);
      agent.talksTo = normalizeTalksTo(agent.talksTo);
    }

    validateAgentLoops(agent);
  }

  // Second pass: validate reportsTo references existing agents
  const agentNames = new Set(agents.map((a: any) => a.name as string));
  for (const agent of agents) {
    if (agent.reportsTo && !agentNames.has(agent.reportsTo)) {
      throw new Error(`Agent "${agent.name}": reportsTo "${agent.reportsTo}" does not match any agent`);
    }
  }

  // Detect circular reportsTo chains
  for (const agent of agents) {
    if (!agent.reportsTo) continue;
    const visited = new Set<string>();
    let current = agent.name;
    while (current) {
      if (visited.has(current)) {
        throw new Error(`Agent "${agent.name}": circular reportsTo chain detected (${[...visited, current].join(" → ")})`);
      }
      visited.add(current);
      const next = agents.find((a: any) => a.name === current);
      current = next?.reportsTo;
    }
  }
}

function validateAgentLoops(agent: any): void {
  const prefix = `Agent "${agent.name}"`;

  if (agent.runtime !== undefined && (typeof agent.runtime !== "string" || agent.runtime.trim() === "")) {
    throw new Error(`${prefix}: runtime must be a non-empty string`);
  }

  if (agent.loops !== undefined) {
    if (!agent.loops || typeof agent.loops !== "object" || Array.isArray(agent.loops)) {
      throw new Error(`${prefix}: loops must be an object keyed by loop name`);
    }

    for (const [loopName, loop] of Object.entries(agent.loops)) {
      if (!loopName.trim()) {
        throw new Error(`${prefix}: loop names must be non-empty`);
      }
      if (!loop || typeof loop !== "object" || Array.isArray(loop)) {
        throw new Error(`${prefix}: loop "${loopName}" must be an object`);
      }
      const cfg = loop as Record<string, unknown>;
      if (cfg.name !== undefined && (typeof cfg.name !== "string" || cfg.name.trim() === "")) {
        throw new Error(`${prefix}: loop "${loopName}" name must be a non-empty string`);
      }
      if (cfg.tools !== undefined) {
        if (!Array.isArray(cfg.tools) || cfg.tools.some((tool) => typeof tool !== "string" || tool.trim() === "")) {
          throw new Error(`${prefix}: loop "${loopName}" tools must be an array of non-empty strings`);
        }
      }
      const maxTurns = cfg.maxTurns;
      if (maxTurns !== undefined && (typeof maxTurns !== "number" || !Number.isInteger(maxTurns) || maxTurns <= 0)) {
        throw new Error(`${prefix}: loop "${loopName}" maxTurns must be a positive integer`);
      }
      if (cfg.stopWhen !== undefined) {
        validateCondition(cfg.stopWhen, `${prefix}: loop "${loopName}" stopWhen`);
      }
    }
  }

  if (agent.pipeline !== undefined) {
    if (!agent.pipeline || typeof agent.pipeline !== "object" || Array.isArray(agent.pipeline)) {
      throw new Error(`${prefix}: pipeline must be an object`);
    }
    const pipeline = agent.pipeline as Record<string, unknown>;
    if (pipeline.mode !== undefined && pipeline.mode !== "sequential" && pipeline.mode !== "parallel") {
      throw new Error(`${prefix}: pipeline.mode must be "sequential" or "parallel"`);
    }
    if (pipeline.context !== undefined && pipeline.context !== "shared") {
      throw new Error(`${prefix}: pipeline.context must be "shared"`);
    }
    if (!Array.isArray(pipeline.steps) || pipeline.steps.length === 0) {
      throw new Error(`${prefix}: pipeline.steps must contain at least one step`);
    }

    const loopNames = new Set<string>(agent.loops && typeof agent.loops === "object" && !Array.isArray(agent.loops)
      ? Object.keys(agent.loops)
      : []);
    pipeline.steps.forEach((step, index) => validatePipelineStep(step, `${prefix}: pipeline.steps[${index}]`, loopNames));
  }
}

function validateCondition(condition: unknown, path: string): void {
  if (!condition || typeof condition !== "object" || Array.isArray(condition)) {
    throw new Error(`${path} must be an object`);
  }
  const expression = (condition as Record<string, unknown>).expression;
  if (typeof expression !== "string" || expression.trim() === "") {
    throw new Error(`${path}.expression must be a non-empty string`);
  }
}

function validateOptionalWhen(step: Record<string, unknown>, path: string): void {
  if (step.when !== undefined && (typeof step.when !== "string" || step.when.trim() === "")) {
    throw new Error(`${path}.when must be a non-empty string`);
  }
}

function validatePipelineStep(step: unknown, path: string, loopNames: Set<string>): void {
  if (!step || typeof step !== "object" || Array.isArray(step)) {
    throw new Error(`${path} must be an object`);
  }
  const s = step as Record<string, unknown>;
  const kinds = ["loop", "parallel", "switch", "human"].filter((kind) => s[kind] !== undefined);
  if (kinds.length !== 1) {
    throw new Error(`${path} must define exactly one of loop, parallel, switch, or human`);
  }
  validateOptionalWhen(s, path);

  if (typeof s.loop === "string") {
    if (s.loop.trim() === "") {
      throw new Error(`${path}.loop must be a non-empty string`);
    }
    if (!loopNames.has(s.loop)) {
      throw new Error(`${path}.loop references unknown loop "${s.loop}"`);
    }
    return;
  }

  if (s.parallel !== undefined) {
    if (!Array.isArray(s.parallel) || s.parallel.length === 0) {
      throw new Error(`${path}.parallel must contain at least one step`);
    }
    if (s.join !== undefined && s.join !== "all" && s.join !== "any" && (!Number.isInteger(s.join) || (s.join as number) <= 0)) {
      throw new Error(`${path}.join must be "all", "any", or a positive integer`);
    }
    s.parallel.forEach((child, index) => validatePipelineStep(child, `${path}.parallel[${index}]`, loopNames));
    return;
  }

  if (s.switch !== undefined) {
    if (!s.switch || typeof s.switch !== "object" || Array.isArray(s.switch)) {
      throw new Error(`${path}.switch must be an object`);
    }
    const sw = s.switch as Record<string, unknown>;
    if (!Array.isArray(sw.cases) || sw.cases.length === 0) {
      throw new Error(`${path}.switch.cases must contain at least one case`);
    }
    sw.cases.forEach((rawCase, index) => {
      if (!rawCase || typeof rawCase !== "object" || Array.isArray(rawCase)) {
        throw new Error(`${path}.switch.cases[${index}] must be an object`);
      }
      const switchCase = rawCase as Record<string, unknown>;
      if (typeof switchCase.when !== "string" || switchCase.when.trim() === "") {
        throw new Error(`${path}.switch.cases[${index}].when must be a non-empty string`);
      }
      if (!Array.isArray(switchCase.steps) || switchCase.steps.length === 0) {
        throw new Error(`${path}.switch.cases[${index}].steps must contain at least one step`);
      }
      switchCase.steps.forEach((child, childIndex) =>
        validatePipelineStep(child, `${path}.switch.cases[${index}].steps[${childIndex}]`, loopNames),
      );
    });
    if (sw.default !== undefined) {
      if (!sw.default || typeof sw.default !== "object" || Array.isArray(sw.default)) {
        throw new Error(`${path}.switch.default must be an object`);
      }
      const defaultSteps = (sw.default as Record<string, unknown>).steps;
      if (!Array.isArray(defaultSteps) || defaultSteps.length === 0) {
        throw new Error(`${path}.switch.default.steps must contain at least one step`);
      }
      defaultSteps.forEach((child, index) => validatePipelineStep(child, `${path}.switch.default.steps[${index}]`, loopNames));
    }
    return;
  }

  if (typeof s.human === "string") {
    if (s.human.trim() === "") {
      throw new Error(`${path}.human must be a non-empty string`);
    }
    if (s.notify !== undefined && (!Array.isArray(s.notify) || s.notify.some((target) => typeof target !== "string" || target.trim() === ""))) {
      throw new Error(`${path}.notify must be an array of non-empty strings`);
    }
  }
}

/**
 * Parse the polpo.json `providers` map. Keeps every known field (custom providers /
 * gateways: label, preset, auth, headers, compat, allowPrivateNetwork, timeouts, models…)
 * and drops unknown keys and invalid values. Ids are kept as written (legacy hand-written
 * ids may not match the slug rule enforced by the API for new providers); only prototype
 * keys are skipped.
 */
export function parseProviders(raw: Record<string, unknown>): Record<string, ProviderConfig> {
  const providers: Record<string, ProviderConfig> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return providers;
  for (const [name, cfg] of Object.entries(raw)) {
    if (!name || name === "__proto__" || name === "constructor" || name === "prototype") continue;
    const pc = parseStoredProvider(cfg);
    // Only include if there's actual config (not just an empty object)
    if (pc) providers[name] = pc;
  }
  return providers;
}

/** Parse orchestratorModel which can be string or ModelConfig */
function parseOrchestratorModel(raw: unknown): string | ModelConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") return raw;
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const result: ModelConfig = {};
    if (typeof obj.primary === "string") result.primary = obj.primary;
    if (Array.isArray(obj.fallbacks)) {
      result.fallbacks = obj.fallbacks.filter((f): f is string => typeof f === "string");
    }
    return result;
  }
  return undefined;
}

function parseSettings(raw: any): PolpoSettings {
  const settings: PolpoSettings = {
    maxRetries: raw?.maxRetries ?? DEFAULT_SETTINGS.maxRetries,
    workDir: raw?.workDir ?? DEFAULT_SETTINGS.workDir,
    logLevel: raw?.logLevel ?? DEFAULT_SETTINGS.logLevel,
  };
  if (raw?.taskTimeout != null) settings.taskTimeout = raw.taskTimeout;
  if (raw?.branding && typeof raw.branding === "object") {
    const branding = raw.branding as Record<string, unknown>;
    settings.branding = {
      productName: typeof branding.productName === "string" ? branding.productName.trim().slice(0, 80) : undefined,
      tagline: typeof branding.tagline === "string" ? branding.tagline.trim().slice(0, 120) : undefined,
      logoUrl: typeof branding.logoUrl === "string" ? branding.logoUrl.trim() : undefined,
      logoDarkUrl: typeof branding.logoDarkUrl === "string" ? branding.logoDarkUrl.trim() : undefined,
      logoFrame: branding.logoFrame === "box" || branding.logoFrame === "none" ? branding.logoFrame : undefined,
    };
  }
  if (raw?.appearance !== undefined && raw?.appearance !== null) {
    // a cosmetic mistake never stops the instance: the invalid part is left out, with a warning
    const { value: appearance, problems } = sanitizeAppearanceSettings(raw.appearance);
    if (problems.length) console.warn(`[polpo] Ignoring invalid appearance settings in polpo.json (defaults apply): ${problems.join("; ")}`);
    if (!isEmptyAppearance(appearance)) settings.appearance = appearance;
  }
  if (raw?.staleThreshold != null) settings.staleThreshold = raw.staleThreshold;
  if (raw?.orchestratorModel) settings.orchestratorModel = parseOrchestratorModel(raw.orchestratorModel);
  if (raw?.orchestratorName !== undefined && raw?.orchestratorName !== null) {
    // a display name: an invalid one is left out (the default "Polpo" applies), with a warning
    const name = normalizeOrchestratorName(raw.orchestratorName);
    if (name) settings.orchestratorName = name;
    else console.warn(`[polpo] Ignoring invalid settings.orchestratorName in polpo.json (1–${ORCHESTRATOR_NAME_MAX_LENGTH} characters): the default "Polpo" applies`);
  }
  if (raw?.imageModel && typeof raw.imageModel === "string") settings.imageModel = raw.imageModel;
  if (raw?.visionModel && typeof raw.visionModel === "string" && raw.visionModel.trim()) settings.visionModel = raw.visionModel.trim();
  // the decision model (decide()): kept as written; an invalid one is reported where it is used (Settings → Decisions, decide's error)
  if (raw?.decisionModel && (typeof raw.decisionModel === "string" || typeof raw.decisionModel === "object")) settings.decisionModel = raw.decisionModel;
  const decisionSettings = normalizeDecisionSettings(raw?.decisions);
  if (decisionSettings) settings.decisions = decisionSettings;
  // media: the image fallback model, the gateway key, limits and the log's retention (imageModel above is the model)
  const mediaSettings = normalizeMediaSettings(raw?.media);
  if (mediaSettings) settings.media = mediaSettings;
  // backup: the bucket, vault references for its keys and restic's password, schedules, retention, alerts (defaults filled in)
  const backupSettings = normalizeBackupSettings(raw?.backup);
  if (backupSettings) settings.backup = backupSettings;
  // costs: the monthly budget and alert thresholds, compute rates (estimates); an invalid part is left out, with a warning
  if (raw?.costs !== undefined && raw?.costs !== null) {
    const { value: costs, problems } = normalizeCostSettings(raw.costs);
    if (problems.length) console.warn(`[polpo] Ignoring invalid cost settings in polpo.json: ${problems.join("; ")}`);
    if (costs) settings.costs = costs;
  }
  if (raw?.modelAllowlist && typeof raw.modelAllowlist === "object") settings.modelAllowlist = raw.modelAllowlist;
  if (raw?.enableVolatileTeams != null) settings.enableVolatileTeams = raw.enableVolatileTeams;
  if (typeof raw?.threadReview === "boolean") settings.threadReview = raw.threadReview;
  if (raw?.volatileCleanup) settings.volatileCleanup = raw.volatileCleanup;
  if (raw?.maxFixAttempts != null) settings.maxFixAttempts = raw.maxFixAttempts;
  if (raw?.maxQuestionRounds != null) settings.maxQuestionRounds = raw.maxQuestionRounds;
  if (raw?.maxResolutionAttempts != null) settings.maxResolutionAttempts = raw.maxResolutionAttempts;
  if (raw?.autoCorrectExpectations != null) settings.autoCorrectExpectations = raw.autoCorrectExpectations;
  if (raw?.defaultRetryPolicy) settings.defaultRetryPolicy = raw.defaultRetryPolicy;
  if (raw?.maxAssessmentRetries != null) settings.maxAssessmentRetries = raw.maxAssessmentRetries;
  if (raw?.maxConcurrency != null) settings.maxConcurrency = raw.maxConcurrency;
  if (typeof raw?.logRetentionDays === "number" && raw.logRetentionDays >= 0) settings.logRetentionDays = raw.logRetentionDays;
  const compaction = normalizeCompactionSettings(raw?.compaction);
  if (compaction) settings.compaction = compaction;
  const tools = normalizeToolsSettings(raw?.tools);
  if (tools) settings.tools = tools;
  const dependencyResults = normalizeDependencyResultsSettings(raw?.dependencyResults);
  if (dependencyResults) settings.dependencyResults = dependencyResults;
  const outputs = normalizeOutputsSettings(raw?.outputs);
  if (outputs) settings.outputs = outputs;
  // Daytona's API version and its options (v2 takes no API URL): refused with a clear message
  const daytonaErrors = daytonaProviderErrors(raw?.sandbox?.providers?.daytona);
  if (daytonaErrors.length) throw new Error(daytonaErrors.join("; "));
  const sandbox = normalizeSandboxSettings(raw?.sandbox);
  if (sandbox) settings.sandbox = sandbox;

  // Extended settings: notifications, approval gates, escalation, SLA, scheduling, quality
  if (raw?.approvalGates) settings.approvalGates = raw.approvalGates;
  if (raw?.notifications) {
    // the language of the default texts: "it" or "en" ("it-IT" → "it"); anything else falls back to English
    const { language, ...notifications } = raw.notifications;
    const lang = normalizeNotificationLanguage(language);
    settings.notifications = lang ? { ...notifications, language: lang } : notifications;
  }
  if (raw?.escalationPolicy) settings.escalationPolicy = raw.escalationPolicy;
  if (raw?.sla) settings.sla = raw.sla;
  if (raw?.enableScheduler != null) settings.enableScheduler = raw.enableScheduler;
  if (raw?.defaultQualityThreshold != null) settings.defaultQualityThreshold = raw.defaultQualityThreshold;
  if (raw?.reasoning) settings.reasoning = raw.reasoning;
  if (raw?.voiceReplies === "off" || raw?.voiceReplies === "voice" || raw?.voiceReplies === "always") settings.voiceReplies = raw.voiceReplies;
  if (raw?.orchestratorSkills) settings.orchestratorSkills = raw.orchestratorSkills;
  if (raw?.emailAllowedDomains) settings.emailAllowedDomains = raw.emailAllowedDomains;
  if (raw?.egressProxies && typeof raw.egressProxies === "object") {
    settings.egressProxies = parseEgressProxies(raw.egressProxies);
  }
  if (raw?.egressFailurePolicy !== undefined && raw?.egressFailurePolicy !== null && raw?.egressFailurePolicy !== "") {
    if (!isEgressFailurePolicy(raw.egressFailurePolicy)) throw new Error(`settings.egressFailurePolicy must be one of ${EGRESS_FAILURE_POLICIES.join(", ")}`);
    settings.egressFailurePolicy = raw.egressFailurePolicy;
  }
  if (raw?.tailscale !== undefined && raw?.tailscale !== null) {
    settings.tailscale = parseTailscaleSettings(raw.tailscale);
  }
  if (raw?.harnesses !== undefined && raw?.harnesses !== null) {
    settings.harnesses = parseHarnessesSettings(raw.harnesses);
  }
  if (raw?.computers !== undefined && raw?.computers !== null) {
    const computers = parseComputers(raw.computers);
    if (computers.length) settings.computers = computers;
    // a remote computer's egress goes through Tailscale in its VM: refused when it cannot work
    for (const c of computers) {
      if (!isRemoteComputer(c)) continue;
      const problem = computerEgressProblem(c, settings);
      if (problem) throw new Error(`settings.computers: ${problem}`);
    }
  }
  if (raw?.connectors && typeof raw.connectors === "object") {
    const connectors: NonNullable<PolpoSettings["connectors"]> = {};
    if (typeof raw.connectors.allowPrivateNetwork === "boolean") connectors.allowPrivateNetwork = raw.connectors.allowPrivateNetwork;
    if (typeof raw.connectors.toolTimeoutMs === "number" && raw.connectors.toolTimeoutMs > 0) connectors.toolTimeoutMs = raw.connectors.toolTimeoutMs;
    settings.connectors = connectors;
  }
  if (raw?.mcp && typeof raw.mcp === "object") {
    const mcp: NonNullable<PolpoSettings["mcp"]> = {};
    if (Array.isArray(raw.mcp.toolsets)) mcp.toolsets = (raw.mcp.toolsets as unknown[]).filter((t): t is string => typeof t === "string");
    const keys = parseMcpKeyConfigs(raw.mcp.keys);
    if (keys.length) mcp.keys = keys;
    if (mcp.toolsets || mcp.keys) settings.mcp = mcp;
  }
  if (raw?.artifacts && typeof raw.artifacts === "object") {
    // positive numbers only (anything else keeps the default), see ArtifactLimits
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined);
    const a = raw.artifacts as Record<string, any>;
    const artifacts: NonNullable<PolpoSettings["artifacts"]> = {};
    for (const key of ["maxBytes", "inlineBytes", "maxEditBytes", "maxTotalBytes"] as const) {
      const value = num(a[key]);
      if (value !== undefined) artifacts[key] = value;
    }
    if (a.versions && typeof a.versions === "object") {
      const maxCount = num(a.versions.maxCount);
      const maxTotalBytes = num(a.versions.maxTotalBytes);
      if (maxCount !== undefined || maxTotalBytes !== undefined) {
        artifacts.versions = { ...(maxCount !== undefined ? { maxCount } : {}), ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}) };
      }
    }
    settings.artifacts = artifacts;
  }

  // Storage backend.
  // Default to "sqlite" so new installs get the indexed/transactional store
  // out of the box. Legacy projects with no storage field also benefit — they
  // auto-migrate via the file→sqlite path the first time the orchestrator
  // boots with legacy files present. Explicit `storage: "file"` opts out.
  if (raw?.storage && ["file", "sqlite", "postgres"].includes(raw.storage)) {
    settings.storage = raw.storage;
  } else {
    settings.storage = "sqlite";
  }
  if (raw?.databaseUrl && typeof raw.databaseUrl === "string") {
    settings.databaseUrl = raw.databaseUrl;
  }
  // Allow DATABASE_URL env var as fallback
  if (!settings.databaseUrl && process.env.DATABASE_URL) {
    settings.databaseUrl = process.env.DATABASE_URL;
  }
  // Validate: postgres requires databaseUrl
  if (settings.storage === "postgres" && !settings.databaseUrl) {
    throw new Error('storage: "postgres" requires a databaseUrl in settings or DATABASE_URL env var');
  }

  if (!["quiet", "normal", "verbose"].includes(settings.logLevel)) {
    throw new Error(`Invalid logLevel "${settings.logLevel}": must be quiet, normal, or verbose`);
  }
  return settings;
}

/** Load .polpo/.env into process.env (does NOT overwrite existing vars). */
export function loadEnvFile(polpoDir: string): void {
  const envPath = join(polpoDir, ".env");
  if (!existsSync(envPath)) return;
  try {
    for (const line of readFileSync(envPath, "utf-8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (!process.env[key]) process.env[key] = val;
    }
  } catch { /* ignore */ }
}

// --- parseConfig: .polpo/polpo.json only ---

/**
 * Load config from workDir. Reads `.polpo/polpo.json` for project config.
 * Tasks are managed via plans and the task store — not in the config file.
 */
export async function parseConfig(workDir: string): Promise<PolpoConfig> {
  const polpoDir = getPolpoDir(workDir);

  // Load .polpo/.env relative to workDir (handles --dir correctly).
  // The CLI top-level only loads from cwd; this ensures the right .env is used
  // when workDir differs from cwd.
  loadEnvFile(polpoDir);

  const polpoConfig = loadPolpoConfig(polpoDir);

  if (!polpoConfig) {
    throw new Error(`No configuration found: missing .polpo/polpo.json in ${workDir}. Run 'polpo init' first.`);
  }

  // Teams/agents are no longer read from polpo.json.
  // They come exclusively from FileAgentStore/FileTeamStore (agents.json / teams.json).
  // polpo.json only contains: project, settings, providers.

  const settings = parseSettings(polpoConfig.settings ?? {});
  // the artifact size limits in force in this process (settings.artifacts, defaults otherwise)
  setArtifactLimits(settings.artifacts);
  const providers = polpoConfig.providers
    ? parseProviders(polpoConfig.providers as Record<string, unknown>)
    : undefined;

  return {
    version: "1",
    project: polpoConfig.project,
    teams: [], // populated by syncConfigCache() from TeamStore/AgentStore
    tasks: [],
    settings,
    providers: providers && Object.keys(providers).length > 0 ? providers : undefined,
  };
}

// --- Default config generator ---

export function generatePolpoConfigDefault(
  projectName: string,
  options?: { model?: string; teamName?: string; agentName?: string; agentRole?: string; providers?: Record<string, ProviderConfig> },
): PolpoFileConfig {
  const agent: Record<string, unknown> = {
    name: options?.agentName ?? "agent-1",
    role: options?.agentRole ?? "founder",
  };
  if (options?.model) {
    agent.model = options.model;
  }
  const settings: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  if (options?.model) {
    settings.orchestratorModel = options.model;
  }
  const config: PolpoFileConfig = {
    project: projectName,
    teams: [{
      name: options?.teamName ?? "default",
      description: `${options?.teamName ?? "Default"} Polpo team`,
      agents: [agent as any],
    }],
    settings: settings as any,
  };
  if (options?.providers && Object.keys(options.providers).length > 0) {
    config.providers = options.providers;
  }
  return config;
}

/** Keep only well-formed progressive tool settings (`settings.tools`). */
export function normalizeToolsSettings(raw: unknown): import("@polpo-ai/core").ToolsSettings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const out: import("@polpo-ai/core").ToolsSettings = {};
  if (typeof r.progressiveThreshold === "number" && Number.isFinite(r.progressiveThreshold) && r.progressiveThreshold >= 0) {
    out.progressiveThreshold = Math.floor(r.progressiveThreshold);
  }
  if (r.progressive === "auto" || r.progressive === "always" || r.progressive === "never") out.progressive = r.progressive;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Keep only well-formed compaction settings (unknown keys and wrong types are dropped). */
export function normalizeCompactionSettings(raw: unknown): import("@polpo-ai/core").CompactionSettings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const out: import("@polpo-ai/core").CompactionSettings = {};
  if (typeof r.auto === "boolean") out.auto = r.auto;
  if (typeof r.prune === "boolean") out.prune = r.prune;
  if (typeof r.memoryFlush === "boolean") out.memoryFlush = r.memoryFlush;
  if (typeof r.thresholdPct === "number" && r.thresholdPct > 0.2 && r.thresholdPct < 1) out.thresholdPct = r.thresholdPct;
  if (typeof r.reserveTokens === "number" && r.reserveTokens > 0) out.reserveTokens = Math.floor(r.reserveTokens);
  if (typeof r.keepRecentTokens === "number" && r.keepRecentTokens > 0) out.keepRecentTokens = Math.floor(r.keepRecentTokens);
  if (typeof r.summaryTimeoutMs === "number" && r.summaryTimeoutMs >= 1_000) out.summaryTimeoutMs = Math.floor(r.summaryTimeoutMs);
  if (typeof r.model === "string" && r.model.trim()) out.model = r.model.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Instance settings with the agent's own compaction settings on top. */
export function effectiveCompactionSettings(
  global: import("@polpo-ai/core").CompactionSettings | undefined,
  agent: import("@polpo-ai/core").CompactionSettings | undefined,
): import("@polpo-ai/core").CompactionSettings {
  return { ...(global ?? {}), ...(normalizeCompactionSettings(agent) ?? {}) };
}

/** Parse settings.mcp.keys from the config file: well-formed entries only, unique names. */
export function parseMcpKeyConfigs(raw: unknown): NonNullable<NonNullable<PolpoSettings["mcp"]>["keys"]> {
  if (!Array.isArray(raw)) return [];
  const out: NonNullable<NonNullable<PolpoSettings["mcp"]>["keys"]> = [];
  for (const item of raw as Array<Record<string, unknown> | null>) {
    if (!item || typeof item !== "object" || typeof item.name !== "string" || !item.name.trim()) continue;
    const keyRef = normalizeVaultRef(item.keyRef);
    if (!keyRef || out.some((k) => k.name === (item.name as string).trim())) continue;
    const scopes = Array.isArray(item.scopes) ? item.scopes.filter((s): s is string => typeof s === "string")
      : typeof item.scopes === "string" ? item.scopes.split(/[\s,]+/).filter(Boolean) : undefined;
    out.push({ name: (item.name as string).trim(), keyRef, ...(scopes ? { scopes } : {}) });
  }
  return out;
}

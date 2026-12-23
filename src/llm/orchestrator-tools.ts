/**
 * Polpo tools — the complete tool surface for Polpo's conversational interface.
 *
 * Read tools execute immediately. Write tools may require user approval
 * depending on the current approval mode (approval vs accept-all).
 *
 * These tools are used by the chat interface and the OpenAI-compatible
 * /v1/chat/completions endpoint.
 */

import { SIDE_EFFECT_GATED_TOOLS } from "../harness/tool-policy.js";
import { THREAD_UPDATE_DESCRIPTION, THREAD_UPDATE_PARAMETERS } from "@polpo-ai/core/thread-state";
import { SKILL_CREATOR_GUIDE_FOR_POOLS } from "./skill-creator-guide.js";
import { Type } from "typebox";
import { nanoid } from "nanoid";
import type { Tool } from "@earendil-works/pi-ai";
import type { Orchestrator } from "../core/orchestrator.js";
import type { ApprovalStatus, VaultEntry, AgentIdentity, AgentResponsibility, AgentConfig, PolpoFileConfig, Team, Task, TaskStatus } from "../core/types.js";
import { normalizeAppTags, type AppDeployment, type AppDomain, type AppEnvironment, type AppService } from "@polpo-ai/core/app-registry";
import { existsSync, readFileSync, appendFileSync, writeFileSync, readdirSync, statSync, mkdirSync, rmSync, cpSync } from "fs";
import { basename, extname, join, resolve, relative, isAbsolute, dirname } from "path";
import { execSync, execFileSync, spawnSync } from "child_process";
import { assertUrlAllowed } from "../tools/ssrf-guard.js";
import {
  discoverOrchestratorSkills, createOrchestratorSkill, updateOrchestratorSkill,
  removeOrchestratorSkill, installOrchestratorSkills,
  discoverSkills, installSkills, removeSkill, createAgentSkill,
  getSkillByName, updateSkillIndex,
} from "./skills.js";
import { parseMissionDocument } from "../core/schemas.js";
import {
  validateParams, instantiatePlaybook,
  validatePlaybookDefinition, missionNameErrors,
} from "../core/playbook.js";
import type { PlaybookDefinition, PlaybookParameter } from "../core/playbook.js";
import {
  parseInkSource, discoverInkPackages, readInkLock, writeInkLock,
  upsertInkLockEntry, removeInkLockEntry, getInkLockEntry,
  isInkSourceInstalled, uninstallInkPackages,
  stripInkMetadata,
} from "../core/ink.js";
import type { InkPackage, InkLockEntry } from "../core/ink.js";
import { gitClone, gitPullFastForward, gitHeadCommit, sourceCacheKey } from "../core/git-source.js";
import { isReservedVaultOwner, generateVaultLogin, vaultLoginFillHint } from "@polpo-ai/core/vault-store";
import {
  describeMaskedCard, formatAddressLine, formatMoney, validateVaultEntryCredentials, withVaultEntryExtras, type CardSpendOutcome,
} from "@polpo-ai/core/vault-cards";
import { cardSpendingFor } from "../vault/card-payments.js";
import { redactSecrets } from "@polpo-ai/core/secret-redaction";
import { describeMissionCost, isValidBudgetUsd, type MissionCostSummary } from "@polpo-ai/core/mission-cost";
import { agentEffectiveModel, agentEngineIdOf, modelWithEngineText } from "@polpo-ai/core/engine-label";
import { computeTaskCost, describeTaskCost, usdText } from "@polpo-ai/core/task-cost";
import { computeTaskTiming, describeTaskTiming, formatTimingMs } from "@polpo-ai/core/task-timing";
import { describeTaskRun } from "@polpo-ai/core/run-context";
import { describeTaskFailure, taskFailure } from "@polpo-ai/core/task-failure";
import { RATE_LIMIT_MAX_RETRIES, rateLimitWaiting } from "@polpo-ai/core/rate-limit";
import { countTaskOutcomes, taskSkip, taskSkipLabel } from "@polpo-ai/core/task-skip";
import { parseSince } from "@polpo-ai/core/iso-duration";
import { agentVoiceProblem, resolveDependencies, resolveOutputStorage } from "@polpo-ai/core";
import { createCliStores } from "../cli/stores.js";
import { detectProviders } from "../setup/providers.js";
import { listModels, resolveModelSpec } from "./pi-client.js";
import {
  ALL_ORCHESTRATOR_BROWSER_TOOLS,
  ORCHESTRATOR_BROWSER_TOOL_NAMES,
  executeOrchestratorBrowserTool,
} from "./orchestrator-browser-tools.js";
import { activeTaskWaitRegistry } from "./active-task-waits.js";
import { discoverAppPreviewTargets } from "../server/routes/app-preview.js";
import { captureAppScreenshot, removeAppScreenshot, verifyAppDomain } from "../server/routes/apps.js";
import { getAppRegistryRuntime } from "../server/app-runtime-manager.js";
import { DATA_ORCHESTRATOR_TOOLS, executeDataTool } from "../tools/data-tools.js";
import { ARTIFACT_TOOLS, executeArtifactTool, workspaceFileReader } from "../tools/artifact-tools.js";
import { getArtifactStore } from "../server/artifact-runtime.js";
import { endpointEngineProblemFor, engineSelectionProblemFor } from "../server/engine-host.js";
import { BRAIN_ORCHESTRATOR_TOOLS, executeCompanyBrainTool } from "../tools/company-brain-tools.js";
import { STORAGE_ORCHESTRATOR_TOOLS, executeStorageTool } from "../tools/storage-tools.js";
import { CONNECTOR_TOOLS, executeConnectorTool } from "../tools/connector-tools.js";
import { bridgedReadOnly, bridgedTools, BRIDGED_TOOLS, executeBridgedTool, isBridgedTool } from "./polpo-mcp-bridge.js";
import { connectorManagerFor, connectorRedirectUri, currentConnectorPerson } from "../mcp/runtime.js";
import { isMcpToolName } from "../mcp/tools.js";
import { computerContext, isRemoteComputer, normalizeSandboxSettings, unknownComputersProblem, type EffectiveSandbox } from "@polpo-ai/core/sandbox";
import { normalizeConnectorTools, describeTaskToolScope, normalizeTalksTo, talksToProblem, type AgentTalksTo, AGENT_NOTIFY_TOOL, agentNotifyChannelWarnings, agentNotifyChannelsProblems, allowedToolsInclude, describeAgentNotifyAllowlist, normalizeAgentNotifyChannels } from "@polpo-ai/core";
import { TaskToolScopeError } from "../core/task-tool-scope.js";
import { TaskComputerError } from "@polpo-ai/core";
import { describeTaskEngineOverride, TaskEngineOverrideError, type TaskEngineOverride } from "@polpo-ai/core";
import { approvalContextLine } from "@polpo-ai/core";
import { loadPolpoConfig, savePolpoConfig } from "../core/config.js";
import { inkApiUrl, inkRegistry } from "../core/ink-config.js";
import { clearBrowserProfile, finishProfileLogin, listBrowserProfiles, startProfileLogin } from "../tools/browser-profiles.js";
import { ASK_AGENT_DESCRIPTION, AskAgentSchema, execAskAgent, execMessageAgent, MESSAGE_AGENT_DESCRIPTION, MessageAgentSchema } from "../tools/agent-talk-tools.js";
import { proxyReachable } from "../tools/browser-egress.js";
import { CHECK_NOTHING_TO_REPORT, scheduleExpressionProblem } from "@polpo-ai/core";
import { VOICE_REPLY_MODES, isVoiceReplyMode } from "../tools/voice-reply-tools.js";
import {
  CANCEL_CHECK_DESCRIPTION, CancelCheckSchema, LIST_CHECKS_DESCRIPTION, ListChecksSchema, SCHEDULE_CHECK_DESCRIPTION, ScheduleCheckSchema,
  execCancelCheck, execListChecks, execScheduleCheck,
  CONFIRM_CHECK_DESCRIPTION, ConfirmCheckSchema, execConfirmCheck,
  LIST_CHATS_DESCRIPTION, ListChatsSchema, SEND_MESSAGE_DESCRIPTION, SendMessageSchema, execListChats, execSendMessage,
} from "../tools/conversation-check-tools.js";

export interface OrchestratorToolProgress {
  message: string;
  taskId?: string;
  status?: string;
  elapsedMs?: number;
}

export interface OrchestratorToolExecutionContext {
  signal?: AbortSignal;
  onProgress?: (progress: OrchestratorToolProgress) => void | Promise<void>;
  turnId?: string;
  toolCallId?: string;
  sessionId?: string;
  /** Where the turn came from (a Telegram chat or topic): recurring checks report there. */
  origin?: import("@polpo-ai/core").ConversationCheckTarget;
  /** Agents already in an agent-to-agent exchange that led to this turn. */
  chain?: string[];
  /** A connector tool returned images: saved in the media log, shown to the person, seen by a model that takes images. */
  onImages?: (images: import("../mcp/chat-images.js").ChatToolImage[]) => void;
}



// ═══════════════════════════════════════════════════════
//  READ TOOLS (12)
// ═══════════════════════════════════════════════════════

const getStatusTool: Tool = {
  name: "get_status",
  description: "Get a full overview: task counts, active processes, team info, missions, memory status, pending approvals, active checkpoints.",
  parameters: Type.Object({}),
};

const listAppPreviewsTool: Tool = {
  name: "list_app_previews",
  description: "List local web services that are currently running and exposed through this machine's Tailscale Serve configuration. Returns public HTTPS URLs and identifies the recommended App Preview target.",
  parameters: Type.Object({}),
};

const listAppsTool: Tool = {
  name: "list_apps",
  description: "List the persistent internal app registry, optionally filtered by one or more operational categories. Includes local paths, categories, services, deployments, domains, and live managed-process status.",
  parameters: Type.Object({
    tags: Type.Optional(Type.Array(Type.String(), { description: "Filter by high-level app categories such as internal, client, or public (case-insensitive)" })),
    tagMatch: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("all")], { default: "any", description: "Match any requested category or require all of them" })),
  }),
};

const getAppTool: Tool = {
  name: "get_app",
  description: "Get one registered app by ID or slug with its complete operational configuration and current runtime state.",
  parameters: Type.Object({
    id: Type.String({ description: "Registered app ID or slug" }),
  }),
};

const controlAppServiceTool: Tool = {
  name: "control_app_service",
  description: "Start, stop, or restart a configured service belonging to a registered app. Use list_apps/get_app first; never guess identifiers.",
  parameters: Type.Object({
    appId: Type.String({ description: "Registered app ID or slug" }),
    serviceId: Type.String({ description: "Service ID from get_app" }),
    action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("restart")]),
  }),
};

const runAppDeploymentTool: Tool = {
  name: "run_app_deployment",
  description: "Run or stop a deployment command configured in the app registry. Use get_app first and report that deployment output remains visible in Apps.",
  parameters: Type.Object({
    appId: Type.String({ description: "Registered app ID or slug" }),
    deploymentId: Type.String({ description: "Deployment ID from get_app" }),
    action: Type.Optional(Type.Union([Type.Literal("run"), Type.Literal("stop")], { default: "run" })),
  }),
};

const registerAppTool: Tool = {
  name: "register_app",
  description: "Register a local project in the persistent Apps registry. This creates the operational record; it does not scaffold or modify project files.",
  parameters: Type.Object({
    name: Type.String(),
    localPath: Type.String({ description: "Existing local project directory" }),
    slug: Type.Optional(Type.String({ description: "Lowercase URL-safe slug; generated from name when omitted" })),
    description: Type.Optional(Type.String()),
    repositoryUrl: Type.Optional(Type.String()),
    branch: Type.Optional(Type.String()),
    framework: Type.Optional(Type.String()),
    tags: Type.Optional(Type.Array(Type.String(), { description: "Normally 1-3 high-level operational categories. Do not use languages or frameworks as tags." })),
  }),
};

const updateAppRegistryTool: Tool = {
  name: "update_app_registry",
  description: "Update metadata for an existing registered app. Omitted fields remain unchanged.",
  parameters: Type.Object({
    appId: Type.String(), name: Type.Optional(Type.String()), slug: Type.Optional(Type.String()),
    localPath: Type.Optional(Type.String()), description: Type.Optional(Type.String()),
    repositoryUrl: Type.Optional(Type.String()), branch: Type.Optional(Type.String()),
    framework: Type.Optional(Type.String()), tags: Type.Optional(Type.Array(Type.String(), { description: "Normally 1-3 high-level operational categories. Do not use languages or frameworks as tags." })),
  }),
};

const tagAppTool: Tool = {
  name: "tag_app",
  description: "Add, remove, replace, or clear an app's small set of operational categories without rewriting unrelated metadata. Prefer 1-3 categories such as internal, client, public, production, or experimental; never tag languages or frameworks. Use list_apps first and never guess the app ID.",
  parameters: Type.Object({
    appId: Type.String({ description: "Registered app ID or slug" }),
    operation: Type.Union([Type.Literal("add"), Type.Literal("remove"), Type.Literal("set"), Type.Literal("clear")]),
    tags: Type.Optional(Type.Array(Type.String(), { description: "One or more tags. Required for add/remove/set; set accepts an empty array to clear all tags." })),
  }),
};

const removeAppRegistryTool: Tool = {
  name: "remove_app_registry",
  description: "Stop all managed processes and remove an app from the registry. Project files are never deleted.",
  parameters: Type.Object({ appId: Type.String() }),
};

const configureAppServiceTool: Tool = {
  name: "configure_app_service",
  description: "Add, update, or remove a frontend/backend/worker/database service in a registered app.",
  parameters: Type.Object({
    appId: Type.String(), operation: Type.Union([Type.Literal("upsert"), Type.Literal("remove")]),
    serviceId: Type.Optional(Type.String()), name: Type.Optional(Type.String()),
    kind: Type.Optional(Type.Union([Type.Literal("frontend"), Type.Literal("backend"), Type.Literal("worker"), Type.Literal("database")])),
    command: Type.Optional(Type.String()), cwd: Type.Optional(Type.String()), port: Type.Optional(Type.Number()),
    healthPath: Type.Optional(Type.String()), publicUrl: Type.Optional(Type.String()), autoStart: Type.Optional(Type.Boolean()),
  }),
};

const configureAppDeploymentTool: Tool = {
  name: "configure_app_deployment",
  description: "Add, update, or remove a deployment command from a registered app.",
  parameters: Type.Object({
    appId: Type.String(), operation: Type.Union([Type.Literal("upsert"), Type.Literal("remove")]),
    deploymentId: Type.Optional(Type.String()), name: Type.Optional(Type.String()),
    environment: Type.Optional(Type.Union([Type.Literal("development"), Type.Literal("preview"), Type.Literal("staging"), Type.Literal("production")])),
    command: Type.Optional(Type.String()), cwd: Type.Optional(Type.String()), provider: Type.Optional(Type.String()),
    url: Type.Optional(Type.String()), branch: Type.Optional(Type.String()),
  }),
};

const configureAppDomainTool: Tool = {
  name: "configure_app_domain",
  description: "Add, update, remove, or verify a domain and its expected DNS records for a registered app.",
  parameters: Type.Object({
    appId: Type.String(), operation: Type.Union([Type.Literal("upsert"), Type.Literal("remove"), Type.Literal("verify")]),
    domainId: Type.Optional(Type.String()), hostname: Type.Optional(Type.String()),
    environment: Type.Optional(Type.Union([Type.Literal("development"), Type.Literal("preview"), Type.Literal("staging"), Type.Literal("production")])),
    deploymentId: Type.Optional(Type.String()),
    expectedRecords: Type.Optional(Type.Array(Type.Object({
      type: Type.Union([Type.Literal("A"), Type.Literal("AAAA"), Type.Literal("CNAME"), Type.Literal("TXT")]),
      name: Type.String(), value: Type.String(),
    }))),
  }),
};

const controlAppTool: Tool = {
  name: "control_app",
  description: "Start, stop, or restart a registered app as a coordinated unit. Starts autoStart services, or all services when none are marked.",
  parameters: Type.Object({ appId: Type.String(), action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("restart")]) }),
};

const captureAppScreenshotTool: Tool = {
  name: "capture_app_screenshot",
  description: "Capture and store the registered app cover from one of its configured service, deployment, or domain URLs.",
  parameters: Type.Object({ appId: Type.String(), url: Type.Optional(Type.String()) }),
};

const listTasksTool: Tool = {
  name: "list_tasks",
  description: "List tasks, most recently updated first: status, agent, when it was created and last updated, what each cost in all (every run: retries and continuations included) "
    + "and, for a failed one, why (the labelled reason; whether it was retried) — no get_task per task needed for \"why did they fail\". "
    + "Optionally filter by status, group, assigned agent, or time (updatedSince: \"24h\", \"7d\" or an ISO date, for \"in the last 24 hours\").",
  parameters: Type.Object({
    status: Type.Optional(Type.String({ description: "Filter by status: draft, pending, assigned, in_progress, review, done, failed, paused, cancelled (cancelled: stopped on purpose — killed, mission aborted, dependency cancelled — not a failure)" })),
    group: Type.Optional(Type.String({ description: "Filter by mission group name" })),
    missionId: Type.Optional(Type.String({ description: "Only the tasks of this mission (its id, from list_missions)" })),
    assignTo: Type.Optional(Type.String({ description: "Filter by agent name" })),
    updatedSince: Type.Optional(Type.String({ description: "Only tasks updated since then: relative (\"30m\", \"24h\", \"7d\", \"2w\") or an ISO date/time" })),
    since: Type.Optional(Type.String({ description: "Alias of updatedSince" })),
    createdSince: Type.Optional(Type.String({ description: "Only tasks created since then (same format as updatedSince)" })),
    updatedBefore: Type.Optional(Type.String({ description: "Only tasks updated strictly before then (same format): closes the window, e.g. \"yesterday\" = updatedSince yesterday's midnight + updatedBefore today's midnight" })),
    createdBefore: Type.Optional(Type.String({ description: "Only tasks created strictly before then (same format as updatedSince)" })),
    limit: Type.Optional(Type.Number({ description: "At most this many (newest first; default 100)" })),
  }),
};

const getTaskTool: Tool = {
  name: "get_task",
  description: "Get full details of a task by ID or title (partial match), then a summary: why it failed (the labelled reason, and whether it was retried), "
    + "the tasks it depends on with their status, what it cost in all (every run: retries, continuations, directions; by engine; the latest run's), "
    + "and where and with what each run executed (engine, model, auth, computer, egress, session, cost).",
  parameters: Type.Object({
    id: Type.Optional(Type.String({ description: "Task ID" })),
    title: Type.Optional(Type.String({ description: "Task title (partial match)" })),
  }),
};

const listMissionsTool: Tool = {
  name: "list_missions",
  description: "List all missions, with what each cost so far and its budget. Optionally filter by status.",
  parameters: Type.Object({
    status: Type.Optional(Type.String({ description: "Filter by status: draft, scheduled, recurring, active, paused, completed, failed, cancelled" })),
  }),
};

const getMissionTool: Tool = {
  name: "get_mission",
  description: "Get full details of a mission by ID or name (partial match), with what it cost so far (every run of its tasks, retries included: USD, tokens, by agent and engine) against its budget.",
  parameters: Type.Object({
    id: Type.Optional(Type.String({ description: "Mission ID" })),
    name: Type.Optional(Type.String({ description: "Mission name (partial match)" })),
  }),
};

const listAgentsTool: Tool = {
  name: "list_agents",
  description: "List all configured agents with their roles, models, skills, and system prompts.",
  parameters: Type.Object({}),
};

const getTeamsTool: Tool = {
  name: "get_teams",
  description: "Get all teams with their agents and configuration. Optionally filter by team name.",
  parameters: Type.Object({
    name: Type.Optional(Type.String({ description: "Filter by team name (optional)" })),
  }),
};

const getMemoryTool: Tool = {
  name: "get_memory",
  description: "Read memory content. By default reads shared memory (.polpo/memory.md). Pass `agent` to read a specific agent's private memory.",
  parameters: Type.Object({
    agent: Type.Optional(Type.String({ description: "Agent name to read agent-specific memory. Omit for shared memory." })),
  }),
};

const getConfigTool: Tool = {
  name: "get_config",
  description: "Get the current Polpo configuration, including branding, settings, models, providers, notification rules, approval gates, and SLA config. Use this instead of reading .polpo/polpo.json with file tools.",
  parameters: Type.Object({}),
};

const listApprovalsTool: Tool = {
  name: "list_approvals",
  description: "List approval requests. Optionally filter by status.",
  parameters: Type.Object({
    status: Type.Optional(Type.String({ description: "Filter: pending, approved, rejected, timeout, withdrawn (a newer version took its place, or what it was for is over)" })),
  }),
};

const listCheckpointsTool: Tool = {
  name: "list_checkpoints",
  description: "List all active (unresumed) checkpoints across missions.",
  parameters: Type.Object({}),
};

const listDelaysTool: Tool = {
  name: "list_delays",
  description: "List all active (unexpired) delays across missions.",
  parameters: Type.Object({}),
};

const getLogsTool: Tool = {
  name: "get_logs",
  description: "List agent log sessions, or get log entries for a specific session.",
  parameters: Type.Object({
    sessionId: Type.Optional(Type.String({ description: "Session ID to get entries for. Omit to list all sessions." })),
  }),
};

// ═══════════════════════════════════════════════════════
//  TASK TOOLS (8)
// ═══════════════════════════════════════════════════════

/** A task's optional tool scope (create_task / update_task / mission tasks). */
/** Reasoning effort for one task's runs (Task.engineOverride.effort). */
const effortParam = Type.Union(["low", "medium", "high", "xhigh", "max"].map((e) => Type.Literal(e)), {
  description: "Reasoning effort for this task's runs only, over its agent's (low, medium, high, xhigh, max). Omit to use the agent's. Use it when the person asks to think more/less for this task.",
});
const modelOverrideParam = Type.String({
  description: "Model for this task's runs only, over its agent's: \"provider:model\" on Polpo's engine (models_list shows the ones with credentials), the runtime's model id on Claude Code / Codex / OpenCode or the CLI engine (get_agent shows the agent's engine and model). Omit to use the agent's.",
});
const profileParam = Type.String({
  description: "Engine profile for this task's runs (engines_list shows them): the agent keeps its identity, skills and computers, the engine is the profile's; effort / model apply on top. Omit to use the agent's engine.",
});
const nextRunProfileParam = Type.String({ description: "Engine profile for the next run only (then the task's again), e.g. before retry_task." });
/** A mission task's engine override (the mission document field). */
const engineOverrideParam = Type.Object({
  profile: Type.Optional(profileParam),
  effort: Type.Optional(effortParam),
  model: Type.Optional(modelOverrideParam),
}, { description: "Engine profile, reasoning effort and/or model for this task's runs only, over its agent's. Omit to use the agent's." });

/** Task.engineOverride from create_task / update_task's effort and model (merged over the current one). */
function engineOverrideFromToolArgs(args: Record<string, unknown>, current?: TaskEngineOverride): TaskEngineOverride | undefined {
  const effort = typeof args.effort === "string" && args.effort ? args.effort : undefined;
  const model = typeof args.model === "string" && args.model ? args.model : undefined;
  const profile = typeof args.profile === "string" && args.profile ? args.profile : undefined;
  const nextRun = typeof args.nextRunProfile === "string" && args.nextRunProfile ? args.nextRunProfile : undefined;
  if (!effort && !model && !profile && !nextRun) return undefined;
  return {
    ...current, ...(profile ? { profile } : {}), ...(effort ? { effort: effort as TaskEngineOverride["effort"] } : {}), ...(model ? { model } : {}),
    ...(nextRun ? { run: { ...(current?.run ?? {}), profile: nextRun } } : {}),
  };
}

const ENGINE_OVERRIDE_FIX = "The effort is one of low, medium, high, xhigh, max; the model must be one the agent's engine takes (get_agent shows its engine and model; models_list the models with credentials).";

const toolScopeParam = Type.Object({
  connectors: Type.Optional(Type.Union([Type.Literal("none"), Type.Array(Type.String())], { description: "Connector ids the run may use (each account is its own connector, e.g. gmail-2), or \"none\". Omit: every connector the agent has." })),
  connectorTools: Type.Optional(Type.Record(Type.String(), Type.Union([Type.Literal("*"), Type.Array(Type.String())]), { description: "Per connector id: \"*\" or the raw tool names (connectors_list shows them). Narrows the agent's connectorTools." })),
  allowedTools: Type.Optional(Type.Array(Type.String(), { description: "Built-in tools or patterns (read, bash, browser_*), not connector tools. Narrows the agent's allowedTools." })),
}, { description: "Set it whenever the person limits the task's connectors or tools (\"only Linear\", \"only send from Gmail 2\", \"no connectors\"), and for runs that must be deterministic. "
  + "It only narrows what the agent has (never grants: check connectors_list { agent } first; a connector the agent has no access to must be granted first). Omit it to inherit everything from the agent." });

/** The task's ephemeral machine (Task.sandbox.provider / egress / egressScope), for create_task and update_task. */
const machineParams = {
  sandboxProvider: Type.Optional(Type.Union([Type.Literal("daytona"), Type.Literal("e2b")], { description: "With computer \"ephemeral\": the provider of the machine made for each run (\"daytona\": a Daytona v2 VM from the runner image, deleted when the run ends)." })),
  egress: Type.Optional(Type.String({ description: "An egress proxy name (settings.egressProxies, e.g. \"home\") the ephemeral machine goes out through (the VM joins the tailnet). Omit for the agent's browserEgress." })),
  egressScope: Type.Optional(Type.Union([Type.Literal("browser"), Type.Literal("all")], { description: "\"browser\" (default): only the browser goes out through the egress proxy; \"all\": the commands too (HTTP_PROXY / ALL_PROXY)." })),
};

/** The Task.sandbox fields of the machine params (only those given). */
function machineFromToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(args.sandboxProvider === "daytona" || args.sandboxProvider === "e2b" ? { provider: args.sandboxProvider } : {}),
    ...(typeof args.egress === "string" && args.egress.trim() ? { egress: args.egress.trim() } : {}),
    ...(args.egressScope === "browser" || args.egressScope === "all" ? { egressScope: args.egressScope } : {}),
  };
}

/** A level of the outputs cascade (task, mission, agent): where its tasks' output files go once they finish. */
const outputStorageParam = Type.Union([Type.Literal("bucket"), Type.Literal("local"), Type.Literal("inherit")], {
  description: "Where its output files go once it finishes (the outputs cascade instance → agent → mission → task, the most specific wins): bucket (the instance's bucket, settings.outputs.bucket), local (this server's disk), inherit (drop this level). Files already moved stay in the bucket.",
});

/** The stored value of an outputStorage tool argument (null: inherit; undefined: not given). */
function outputStorageArg(v: unknown): "bucket" | "local" | null | undefined {
  return v === "bucket" || v === "local" ? v : v === "inherit" || v === null ? null : undefined;
}

const createTaskTool: Tool = {
  name: "create_task",
  description: "Create a new task and assign it to an agent. Task titles MUST be unique among active tasks.",
  parameters: Type.Object({
    title: Type.String({ description: "Unique task title (must not match any active task)" }),
    description: Type.String({ description: "Detailed task description" }),
    assignTo: Type.String({ description: "Agent name to assign the task to" }),
    dependsOn: Type.Optional(Type.Array(Type.String(), { description: "IDs of tasks this depends on" })),
    group: Type.Optional(Type.String({ description: "Mission group name" })),
    expectations: Type.Optional(Type.Array(Type.Object({
      type: Type.String({ description: "test, file_exists, script, or llm_review" }),
      command: Type.Optional(Type.String()),
      paths: Type.Optional(Type.Array(Type.String())),
      criteria: Type.Optional(Type.String()),
      threshold: Type.Optional(Type.Number()),
    }), { description: "Acceptance criteria for this task" })),
    sideEffects: Type.Optional(Type.Boolean({ description: "True if this task produces irreversible external effects (email sends, API calls, etc.). Blocks automatic retry — requires human approval." })),
    draft: Type.Optional(Type.Boolean({ description: "True to create it as a draft (\"in bozza\", \"don't start it yet\"): saved, not started, until update_task start: true starts it — use this, not a mission, for one task to keep as a draft" })),
    toolScope: Type.Optional(toolScopeParam),
    computer: Type.Optional(Type.String({ description: "Which of the agent's computers the task runs on (get_agent shows its computers and defaultComputer; \"host\" is this server, \"ephemeral\" a fresh machine made for each run and deleted after it: with sandboxProvider \"daytona\" a Daytona v2 VM, where Claude Code / Codex / OpenCode agents run too). Omit for the agent's default computer. Use it when the person names a computer/machine for the task." })),
    ...machineParams,
    profile: Type.Optional(profileParam),
    nextRunProfile: Type.Optional(nextRunProfileParam),
    effort: Type.Optional(effortParam),
    model: Type.Optional(modelOverrideParam),
    outputStorage: Type.Optional(outputStorageParam),
  }),
};

const updateTaskTool: Tool = {
  name: "update_task",
  description: "Update a task's description, assignment, expectations, computer, engine override (effort and/or model for this task only; inheritEngine drops it) or tool scope, or start a draft task (start: true).",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to update" }),
    start: Type.Optional(Type.Boolean({ description: "True to start a draft task (it becomes pending and runs)" })),
    outputStorage: Type.Optional(outputStorageParam),
    description: Type.Optional(Type.String({ description: "New description" })),
    assignTo: Type.Optional(Type.String({ description: "New agent assignment" })),
    expectations: Type.Optional(Type.Array(Type.Object({
      type: Type.String({ description: "test, file_exists, script, or llm_review" }),
      command: Type.Optional(Type.String()),
      paths: Type.Optional(Type.Array(Type.String())),
      criteria: Type.Optional(Type.String()),
      threshold: Type.Optional(Type.Number()),
    }), { description: "New acceptance criteria" })),
    sideEffects: Type.Optional(Type.Boolean({ description: "True if this task produces irreversible external effects. Blocks automatic retry." })),
    toolScope: Type.Optional(Type.Union([toolScopeParam, Type.Null()], { description: "Narrow the task's tools (see create_task); null goes back to everything the agent has." })),
    computer: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "Which of the agent's computers its next runs use (see create_task); null goes back to the agent's default computer." })),
    ...machineParams,
    profile: Type.Optional(profileParam),
    nextRunProfile: Type.Optional(nextRunProfileParam),
    effort: Type.Optional(effortParam),
    model: Type.Optional(modelOverrideParam),
    inheritEngine: Type.Optional(Type.Boolean({ description: "True to drop the task's engine override: its runs use the agent's effort and model again." })),
  }),
};

const deleteTaskTool: Tool = {
  name: "delete_task",
  description: "Delete a single task by ID.",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to delete" }),
  }),
};

const deleteTasksTool: Tool = {
  name: "delete_tasks",
  description: "Delete multiple tasks matching a filter.",
  parameters: Type.Object({
    status: Type.Optional(Type.String({ description: "Delete tasks with this status" })),
    group: Type.Optional(Type.String({ description: "Delete tasks in this mission group" })),
    all: Type.Optional(Type.Boolean({ description: "Delete ALL tasks (use with caution)" })),
  }),
};

const retryTaskTool: Tool = {
  name: "retry_task",
  description: "Restart a failed or cancelled task from scratch by resetting it to pending (a cancelled one is not counted as a retry; one of an aborted mission reopens the mission). Do not use this to preserve and resume the previous agent context; use send_task_direction with continue or auto instead.",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to retry" }),
  }),
};

const sendTaskDirectionTool: Tool = {
  name: "send_task_direction",
  description:
    "Send new instructions to a task while preserving its work context. In auto mode, an active task is steered and a stopped or terminal task is continued from its checkpoint. Use retry_task only for a full restart.",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID receiving the instruction" }),
    message: Type.String({
      minLength: 1,
      maxLength: 8_000,
      description: "Concrete instruction describing what the agent should change, do next, or resume",
    }),
    mode: Type.Optional(Type.Union([
      Type.Literal("auto"),
      Type.Literal("steer"),
      Type.Literal("follow_up"),
      Type.Literal("continue"),
    ], {
      description: "auto (default) selects steer for an active run and continue otherwise; steer redirects the current turn; follow_up queues a message after the current turn; continue resumes a stopped or terminal task from its checkpoint",
      default: "auto",
    })),
    confirmSideEffects: Type.Optional(Type.Boolean({
      description: "Set true only after the user explicitly confirms that continuing may repeat this task's external side effects",
    })),
  }),
};

const killTaskTool: Tool = {
  name: "kill_task",
  description: "Stop a task for good: its agent's run is stopped and the task is cancelled (status cancelled, not failed: it was stopped on purpose). "
    + "Its waiting dependents (down the chain) are cancelled with it and listed in the answer: tell the person which ones. "
    + "cascade: false cancels only this task: its dependents stay pending until it is retried and done or their dependsOn is pointed at "
    + "another task (to replace one step of a chain). Who stopped it, when and the reason are recorded. retry_task runs it again.",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to kill" }),
    reason: Type.Optional(Type.String({ description: "Why it is stopped (recorded on the task)" })),
    cascade: Type.Optional(Type.Boolean({ description: "false: do not cancel the tasks that depend on it (they stay pending). Default true" })),
  }),
};

const pauseTaskTool: Tool = {
  name: "pause_task",
  description: "Pause a pending, assigned or running task until it is resumed (resume_task): it is not scheduled, its mission stays active "
    + "without completing and tasks depending on it wait. A running task's run is stopped but not failed: resuming continues it where it was. "
    + "\"pause that task\", \"hold it\", \"stop it for now\" → pause_task (kill_task stops it for good).",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to pause" }),
    reason: Type.Optional(Type.String({ description: "Why it is paused: recorded on the task and told to the agent when it resumes" })),
  }),
};

const resumeTaskTool: Tool = {
  name: "resume_task",
  description: "Resume a paused task: pending again; if its pause stopped a run, the agent continues it where it was (same session), told it was paused, plus your message.",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to resume" }),
    message: Type.Optional(Type.String({ description: "Something to tell the agent as it resumes" })),
  }),
};

const reassessTaskTool: Tool = {
  name: "reassess_task",
  description: "Re-run the review pipeline on a completed task.",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to reassess" }),
  }),
};

const forceFailTaskTool: Tool = {
  name: "force_fail_task",
  description: "Force a stuck task into failed status.",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to force-fail" }),
  }),
};

// ═══════════════════════════════════════════════════════
//  MISSION TOOLS (6)
// ═══════════════════════════════════════════════════════

// ── Structured schema for mission document (used by create_mission tool) ──

const MissionTaskSchema = Type.Object({
  title: Type.String({ description: "Unique task title — used as reference in dependsOn/afterTasks/blocksTasks" }),
  description: Type.String({ description: "Detailed instructions for the agent" }),
  assignTo: Type.Optional(Type.String({ description: "Agent name. If omitted, uses first available agent" })),
  dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Task titles that must complete first. CRITICAL: if a checkpoint/delay/qualityGate has this task in blocksTasks, this task MUST have dependsOn listing at least the afterTasks of that flow-control element" })),
  expectations: Type.Optional(Type.Array(Type.Any(), { description: "Verification expectations (test, file_exists, script, llm_review)" })),
  expectedOutcomes: Type.Optional(Type.Array(Type.Any(), { description: "Expected outcome descriptors" })),
  metrics: Type.Optional(Type.Array(Type.Any(), { description: "Custom metrics" })),
  maxRetries: Type.Optional(Type.Number({ description: "Max retry count" })),
  maxDuration: Type.Optional(Type.Number({ description: "Max duration in seconds" })),
});

const MissionCheckpointSchema = Type.Object({
  name: Type.String({ description: "Unique checkpoint identifier" }),
  afterTasks: Type.Array(Type.String(), { description: "Task titles that trigger the checkpoint when all complete" }),
  blocksTasks: Type.Array(Type.String(), { description: "Task titles blocked until checkpoint is resumed. These tasks MUST have dependsOn including the afterTasks" }),
  message: Type.Optional(Type.String({ description: "Human-readable description shown when checkpoint activates" })),
});

const MissionDelaySchema = Type.Object({
  name: Type.String({ description: "Unique delay identifier" }),
  afterTasks: Type.Array(Type.String(), { description: "Task titles that start the delay timer when all complete" }),
  blocksTasks: Type.Array(Type.String(), { description: "Task titles blocked until the delay timer expires. These tasks MUST have dependsOn including the afterTasks" }),
  duration: Type.String({ description: "ISO 8601 duration (e.g. PT30S, PT5M, PT2H, P1D)" }),
  message: Type.Optional(Type.String({ description: "Human-readable description shown when delay starts" })),
});

const MissionQualityGateSchema = Type.Object({
  name: Type.String({ description: "Unique gate identifier" }),
  afterTasks: Type.Array(Type.String(), { description: "Task titles whose scores are evaluated" }),
  blocksTasks: Type.Array(Type.String(), { description: "Task titles blocked until gate passes. These tasks MUST have dependsOn including the afterTasks" }),
  minScore: Type.Optional(Type.Number({ description: "Minimum average score (1-5) required to pass" })),
  requireAllPassed: Type.Optional(Type.Boolean({ description: "If true, all afterTasks must be done (not failed)" })),
  condition: Type.Optional(Type.String({ description: "Custom condition expression" })),
});

const MissionTeamMemberSchema = Type.Object({
  name: Type.String({ description: "Agent name" }),
  role: Type.Optional(Type.String({ description: "Agent role description" })),
  model: Type.Optional(Type.String({ description: "LLM model override" })),
  systemPrompt: Type.Optional(Type.String({ description: "Custom system prompt" })),
  allowedTools: Type.Optional(Type.Array(Type.String(), { description: "Allowed tool names" })),
});

const MissionDataSchema = Type.Object({
  tasks: Type.Array(MissionTaskSchema, { description: "Task list (at least one required)" }),
  checkpoints: Type.Optional(Type.Array(MissionCheckpointSchema, { description: "Human-in-the-loop pause points" })),
  delays: Type.Optional(Type.Array(MissionDelaySchema, { description: "Timed pause points (auto-expire after duration)" })),
  qualityGates: Type.Optional(Type.Array(MissionQualityGateSchema, { description: "Score/pass gates between tasks" })),
  team: Type.Optional(Type.Array(MissionTeamMemberSchema, { description: "Volatile agents created for this mission" })),
  notifications: Type.Optional(Type.Any({ description: "Mission-scoped notification rules" })),
});

const createMissionTool: Tool = {
  name: "create_mission",
  description: "Create a new mission with structured data. Tasks blocked by checkpoints/delays/qualityGates MUST have dependsOn listing the afterTasks of those flow-control elements — otherwise tasks will run in parallel ignoring the flow control.",
  parameters: Type.Object({
    name: Type.String({ description: "Mission name" }),
    data: MissionDataSchema,
    prompt: Type.Optional(Type.String({ description: "Original user request that generated this mission" })),
    budgetUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Spending limit in USD for the whole mission (all its tasks' runs, retries included): when reached, no new task starts and the mission pauses until it is raised or cleared" })),
    outputStorage: Type.Optional(outputStorageParam),
  }),
};

const updateMissionTool: Tool = {
  name: "update_mission",
  description: "Update an existing mission's name, content, status or budget. Raising or clearing the budget lets a mission paused by it go on.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID to update" }),
    name: Type.Optional(Type.String({ description: "New mission name" })),
    data: Type.Optional(Type.String({ description: "New JSON mission content" })),
    status: Type.Optional(Type.String({ description: "New status: draft, scheduled, recurring, active, paused, completed, failed, cancelled" })),
    budgetUsd: Type.Optional(Type.Union([Type.Number({ exclusiveMinimum: 0 }), Type.Null()], { description: "Spending limit in USD for the whole mission; null clears it" })),
    outputStorage: Type.Optional(outputStorageParam),
  }),
};

const executeMissionTool: Tool = {
  name: "execute_mission",
  description: "Execute a draft, scheduled, or recurring mission — creates tasks for all mission items and starts the work.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID to execute" }),
  }),
};

const resumeMissionTool: Tool = {
  name: "resume_mission",
  description: "Resume a failed or active mission. Optionally retry failed tasks.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID to resume" }),
    retryFailed: Type.Optional(Type.Boolean({ description: "Also retry failed tasks (default: false)" })),
  }),
};

const abortMissionTool: Tool = {
  name: "abort_mission",
  description: "Abort a mission: its running processes are stopped and its unfinished tasks are cancelled (status cancelled, not failed), the mission is cancelled.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID to abort" }),
    reason: Type.Optional(Type.String({ description: "Why it is aborted (recorded on its cancelled tasks)" })),
  }),
};

const deleteMissionTool: Tool = {
  name: "delete_mission",
  description: "Delete a mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID to delete" }),
  }),
};

// ═══════════════════════════════════════════════════════
//  ATOMIC MISSION DATA TOOLS (14)
// ═══════════════════════════════════════════════════════

// Tasks
const addMissionTaskTool: Tool = {
  name: "add_mission_task",
  description: "Add a task to a draft mission's task list. The mission must be in draft status.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    title: Type.String({ description: "Unique task title" }),
    description: Type.String({ description: "Task description / instructions for the agent" }),
    assignTo: Type.Optional(Type.String({ description: "Agent name to assign to" })),
    dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Task titles this depends on" })),
    expectations: Type.Optional(Type.Array(Type.Any(), { description: "Expectations array" })),
    expectedOutcomes: Type.Optional(Type.Array(Type.Any(), { description: "Expected outcome descriptors" })),
    maxDuration: Type.Optional(Type.Number({ description: "Max duration in seconds" })),
    toolScope: Type.Optional(toolScopeParam),
    engineOverride: Type.Optional(engineOverrideParam),
  }),
};

const updateMissionTaskTool: Tool = {
  name: "update_mission_task",
  description: "Update an existing task in a draft mission by its current title.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    taskTitle: Type.String({ description: "Current task title to update" }),
    title: Type.Optional(Type.String({ description: "New title" })),
    description: Type.Optional(Type.String({ description: "New description" })),
    assignTo: Type.Optional(Type.String({ description: "New agent assignment" })),
    dependsOn: Type.Optional(Type.Array(Type.String(), { description: "New dependency list" })),
    expectations: Type.Optional(Type.Array(Type.Any(), { description: "New expectations" })),
    expectedOutcomes: Type.Optional(Type.Array(Type.Any(), { description: "New expected outcomes" })),
    toolScope: Type.Optional(Type.Union([toolScopeParam, Type.Null()], { description: "Narrow the task's tools; null goes back to everything the agent has." })),
    engineOverride: Type.Optional(Type.Union([engineOverrideParam, Type.Null()], { description: "Reasoning effort and/or model for this task's runs only; null goes back to the agent's." })),
  }),
};

const removeMissionTaskTool: Tool = {
  name: "remove_mission_task",
  description: "Remove a task from a draft mission by its title.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    taskTitle: Type.String({ description: "Task title to remove" }),
  }),
};

const reorderMissionTasksTool: Tool = {
  name: "reorder_mission_tasks",
  description: "Reorder tasks in a draft mission. Provide all task titles in the desired order.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    titles: Type.Array(Type.String(), { description: "All task titles in desired order" }),
  }),
};

// Checkpoints
const addMissionCheckpointTool: Tool = {
  name: "add_mission_checkpoint",
  description: "Add a human-in-the-loop checkpoint to a draft mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    name: Type.String({ description: "Unique checkpoint name" }),
    afterTasks: Type.Array(Type.String(), { description: "Task titles that trigger this checkpoint when all complete" }),
    blocksTasks: Type.Array(Type.String(), { description: "Task titles blocked until checkpoint is resumed" }),
    message: Type.Optional(Type.String({ description: "Message shown when checkpoint activates" })),
  }),
};

const updateMissionCheckpointTool: Tool = {
  name: "update_mission_checkpoint",
  description: "Update an existing checkpoint in a draft mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    checkpointName: Type.String({ description: "Current checkpoint name" }),
    name: Type.Optional(Type.String({ description: "New name" })),
    afterTasks: Type.Optional(Type.Array(Type.String(), { description: "New afterTasks" })),
    blocksTasks: Type.Optional(Type.Array(Type.String(), { description: "New blocksTasks" })),
    message: Type.Optional(Type.String({ description: "New message" })),
  }),
};

const removeMissionCheckpointTool: Tool = {
  name: "remove_mission_checkpoint",
  description: "Remove a checkpoint from a draft mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    checkpointName: Type.String({ description: "Checkpoint name to remove" }),
  }),
};

// Delays
const addMissionDelayTool: Tool = {
  name: "add_mission_delay",
  description: "Add a timed delay to a draft mission. Delays automatically unblock after the specified duration elapses (unlike checkpoints which require manual resume).",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    name: Type.String({ description: "Unique delay name" }),
    afterTasks: Type.Array(Type.String(), { description: "Task titles that trigger this delay timer when all complete" }),
    blocksTasks: Type.Array(Type.String(), { description: "Task titles blocked until delay expires" }),
    duration: Type.String({ description: "ISO 8601 duration (e.g. 'PT2H' = 2 hours, 'PT30M' = 30 min, 'P1D' = 1 day)" }),
    message: Type.Optional(Type.String({ description: "Message shown when delay starts" })),
  }),
};

const updateMissionDelayTool: Tool = {
  name: "update_mission_delay",
  description: "Update an existing delay in a draft mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    delayName: Type.String({ description: "Current delay name" }),
    name: Type.Optional(Type.String({ description: "New name" })),
    afterTasks: Type.Optional(Type.Array(Type.String(), { description: "New afterTasks" })),
    blocksTasks: Type.Optional(Type.Array(Type.String(), { description: "New blocksTasks" })),
    duration: Type.Optional(Type.String({ description: "New duration (ISO 8601)" })),
    message: Type.Optional(Type.String({ description: "New message" })),
  }),
};

const removeMissionDelayTool: Tool = {
  name: "remove_mission_delay",
  description: "Remove a delay from a draft mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    delayName: Type.String({ description: "Delay name to remove" }),
  }),
};

// Quality gates
const addMissionQualityGateTool: Tool = {
  name: "add_mission_quality_gate",
  description: "Add a quality gate to a draft mission. Gates block downstream tasks until predecessors meet a minimum score.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    name: Type.String({ description: "Unique gate name" }),
    afterTasks: Type.Array(Type.String(), { description: "Task titles whose scores are evaluated" }),
    blocksTasks: Type.Array(Type.String(), { description: "Task titles blocked until gate passes" }),
    minScore: Type.Optional(Type.Number({ description: "Minimum average score (1-5) required" })),
    requireAllPassed: Type.Optional(Type.Boolean({ description: "Require all afterTasks to be done (not failed)" })),
  }),
};

const updateMissionQualityGateTool: Tool = {
  name: "update_mission_quality_gate",
  description: "Update an existing quality gate in a draft mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    gateName: Type.String({ description: "Current gate name" }),
    name: Type.Optional(Type.String({ description: "New name" })),
    afterTasks: Type.Optional(Type.Array(Type.String(), { description: "New afterTasks" })),
    blocksTasks: Type.Optional(Type.Array(Type.String(), { description: "New blocksTasks" })),
    minScore: Type.Optional(Type.Number({ description: "New minimum score" })),
    requireAllPassed: Type.Optional(Type.Boolean({ description: "New requireAllPassed" })),
  }),
};

const removeMissionQualityGateTool: Tool = {
  name: "remove_mission_quality_gate",
  description: "Remove a quality gate from a draft mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    gateName: Type.String({ description: "Gate name to remove" }),
  }),
};

// Team members (volatile agents)
const addMissionTeamMemberTool: Tool = {
  name: "add_mission_team_member",
  description: "Add a volatile team member to a draft mission. Created on execute, cleaned up on completion.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    name: Type.String({ description: "Agent name" }),
    role: Type.Optional(Type.String({ description: "Agent role description" })),
    model: Type.Optional(Type.String({ description: "LLM model (provider:model format)" })),
    systemPrompt: Type.Optional(Type.String({ description: "Custom system prompt" })),
    allowedTools: Type.Optional(Type.Array(Type.String(), { description: "Allowed tool names" })),
  }),
};

const updateMissionTeamMemberTool: Tool = {
  name: "update_mission_team_member",
  description: "Update a volatile team member in a draft mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    memberName: Type.String({ description: "Current member name" }),
    name: Type.Optional(Type.String({ description: "New name" })),
    role: Type.Optional(Type.String({ description: "New role" })),
    model: Type.Optional(Type.String({ description: "New model" })),
    systemPrompt: Type.Optional(Type.String({ description: "New system prompt" })),
    allowedTools: Type.Optional(Type.Array(Type.String(), { description: "New allowed tools" })),
  }),
};

const removeMissionTeamMemberTool: Tool = {
  name: "remove_mission_team_member",
  description: "Remove a volatile team member from a draft mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    memberName: Type.String({ description: "Member name to remove" }),
  }),
};

// Notifications
const updateMissionNotificationsTool: Tool = {
  name: "update_mission_notifications",
  description: "Update or clear mission-scoped notification rules. Pass null to clear.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    notifications: Type.Any({ description: "Scoped notification rules object, or null to clear" }),
  }),
};

// ═══════════════════════════════════════════════════════
//  TEAM & AGENT TOOLS (4)
// ═══════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════
//  AGENT LEARNING (3): what agents learned from their conversations
// ═══════════════════════════════════════════════════════

/** Agent learning settings, as add_agent / update_agent take them. */
const agentLearningParam = Type.Optional(Type.Object({
  enabled: Type.Boolean({ description: "Learn from its conversations (review them, update memory and its own skills)" }),
  everyMessages: Type.Optional(Type.Number({ minimum: 5, description: "New messages between two reviews (default 30)" })),
  idleMinutes: Type.Optional(Type.Number({ minimum: 0, description: "Review after this many quiet minutes (default 30, 0 = never)" })),
  skills: Type.Optional(Type.Boolean({ description: "Also create and update its own skills, not only memory (default true)" })),
}, { description: "Learning from its conversations: off by default. Changes apply directly and can be reverted (revert_agent_learning). Omit to keep current." }));
const agentVoiceParam = Type.Optional(Type.Object({
  gender: Type.Optional(Type.Union([Type.Literal("male"), Type.Literal("female")], { description: "Each provider's male or female voice" })),
  name: Type.Optional(Type.String({ description: "A provider's own voice: OpenAI (onyx, nova, alloy…), ElevenLabs (a voice id), Edge (it-IT-DiegoNeural…)" })),
  provider: Type.Optional(Type.Union([Type.Literal("openai"), Type.Literal("elevenlabs"), Type.Literal("edge")], { description: "The text-to-speech service to use first when its key is set" })),
}, { description: "Its voice when it speaks (voice replies). Omit to keep current." }));
const agentVoiceCallParam = Type.Optional(Type.Union([Type.Object({
  enabled: Type.Boolean({ description: "The call button in the chat: talk with the agent live (ElevenLabs in the browser, turns run here)" }),
  voiceId: Type.Optional(Type.String({ description: "ElevenLabs voice id (default: its ElevenLabs voice, else ElevenLabs' default)" })),
  language: Type.Optional(Type.String({ description: "ISO 639-1 language (default it)" })),
  ttsModel: Type.Optional(Type.String({ description: "ElevenLabs speech model (default eleven_flash_v2_5)" })),
  silenceSecs: Type.Optional(Type.Number({ minimum: 0.3, maximum: 3, description: "Seconds of silence that end what the user says (default 0.6)" })),
  engine: Type.Optional(Type.Unknown({ description: "The engine of spoken turns over the agent's: a profile id or { profile?, gateway?, model?, params? }, e.g. { model: \"openai-codex:gpt-6-luna\", params: { effort: \"minimal\" } }; must run on Polpo's engine" })),
}), Type.Null()], { description: "Realtime voice calls from the chat (needs an ElevenLabs key in its vault, service elevenlabs, or ELEVENLABS_API_KEY); null turns them off. Omit to keep current." }));
const agentImageModelParam = Type.Optional(Type.String({
  description: "Its image model, 'gateway:provider/model' (e.g. 'codex-cli:gpt-image': the ChatGPT subscription); '' for Settings → Media. Omit to keep current.",
}));
const agentVoiceRepliesParam = Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("voice"), Type.Literal("always")], {
  description: "Telegram voice replies: off (default), voice (answer voice messages with one), always. Omit to keep current.",
}));

const getAgentLearningTool: Tool = {
  name: "get_agent_learning",
  description: "An agent's learning setting and what it learned from its conversations (memory and own-skill changes, newest first, with ids for revert_agent_learning).",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name" }),
    limit: Type.Optional(Type.Number({ description: "Changes to show (default 10)" })),
  }),
};
const reviewAgentLearningTool: Tool = {
  name: "review_agent_learning",
  description: "Have an agent review its conversations now (learning must be on): it updates its memory and own skills. Returns what changed.",
  parameters: Type.Object({ agent: Type.String({ description: "Agent name" }) }),
};
const revertAgentLearningTool: Tool = {
  name: "revert_agent_learning",
  description: "Undo one learning change of an agent (id from get_agent_learning): puts back its memory or skill as it was. Refused if it changed again since.",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name" }),
    change_id: Type.String({ description: "Change id (lrn_…)" }),
  }),
};

function describeChange(c: { id: string; kind: string; target: string; at: string; source: string; revertedAt?: string; before: string; after: string }): string {
  const what = c.kind === "memory" ? "memory" : `${c.kind === "skill-created" ? "new skill" : "skill updated"} ${c.target}`;
  const delta = c.after.length - c.before.length;
  return `- ${c.id} ${c.at.slice(0, 16).replace("T", " ")} ${what} (${c.source}, ${delta >= 0 ? "+" : ""}${delta} chars)${c.revertedAt ? " [reverted]" : ""}`;
}

async function execAgentLearning(polpo: Orchestrator, toolName: string, args: Record<string, unknown>): Promise<string> {
  const name = String(args.agent ?? "");
  const agent = resolveAgent(await polpo.getAgents(), name);
  if (!agent) return `Error: no agent "${name}"`;
  const manager = polpo.getLearningManager();
  if (!manager) return "Error: learning is not available on this instance";
  if (toolName === "get_agent_learning") {
    const s = agent.learning;
    const setting = s?.enabled
      ? `on: every ${s.everyMessages ?? 30} messages or ${s.idleMinutes ?? 30} quiet minutes, ${s.skills === false ? "memory only" : "memory and own skills"}`
      : "off";
    const changes = manager.listChanges(agent.name, Math.min(Math.max(Number(args.limit) || 10, 1), 50));
    return `Learning of ${agent.name}: ${setting}.\n${changes.length ? changes.map(describeChange).join("\n") : "No changes yet."}`;
  }
  if (toolName === "review_agent_learning") {
    if (!agent.learning?.enabled) return `Error: learning is off for ${agent.name}; turn it on with update_agent (learning.enabled)`;
    const changes = await manager.review(agent.name, "manual");
    return changes.length ? `${agent.name} learned:\n${changes.map(describeChange).join("\n")}` : `${agent.name} found nothing new to learn.`;
  }
  try {
    const reverted = await manager.revert(agent.name, String(args.change_id ?? ""));
    return `Reverted ${reverted.id} (${reverted.kind === "memory" ? "memory" : reverted.target}).`;
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// ═══════════════════════════════════════════════════════
//  AGENT DRIVE (2): a purpose agents pursue on their own initiative
// ═══════════════════════════════════════════════════════

/** Agent drive, as add_agent / update_agent take it. */
const agentDriveParam = Type.Optional(Type.Object({
  enabled: Type.Boolean({ description: "Pursue its purpose on its own initiative: reflect on its chats and groups, write and plan without being asked, keep a self-portrait" }),
  purpose: Type.Optional(Type.String({ description: "What it lives for, e.g. \"be Alessio's health coach\"" })),
  goals: Type.Optional(Type.Array(Type.String(), { description: "Concrete goals in service of the purpose" })),
  autonomy: Type.Optional(Type.Union([Type.Literal("propose"), Type.Literal("balanced"), Type.Literal("act")], {
    description: "propose: its own initiatives wait for a yes; balanced (default): acts on low-stakes, asks first otherwise; act: its own judgment",
  })),
  reflectEveryMinutes: Type.Optional(Type.Number({ minimum: 15, description: "Minutes between reflections when something new happened (default 120; also once a day)" })),
  dayStartsAt: Type.Optional(Type.String({ description: "When its day starts, \"HH:MM\" in its timezone: daily planning and the weekly/monthly/quarterly reviews (default 07:30)" })),
}, { description: "Drive (purpose and goals it pursues on its own): off by default. Omit to keep current." }));

const getAgentDriveTool: Tool = {
  name: "get_agent_drive",
  description: "An agent's drive: purpose, goals, autonomy, its self-portrait, its plan (goals by horizon and steps, with progress), its intentions (planned or proposed, with ids for confirm_check / cancel_check) and its latest reflections (what it decided and why).",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name" }),
    limit: Type.Optional(Type.Number({ description: "Reflections to show (default 5)" })),
  }),
};
const reflectAgentTool: Tool = {
  name: "reflect_agent",
  description: "Have an agent with a drive reflect now on what happened in its chats and groups, and act or plan as it sees fit. Returns its decision.",
  parameters: Type.Object({ agent: Type.String({ description: "Agent name" }) }),
};

async function execAgentDrive(polpo: Orchestrator, toolName: string, args: Record<string, unknown>): Promise<string> {
  const name = String(args.agent ?? "");
  const agent = resolveAgent(await polpo.getAgents(), name);
  if (!agent) return `Error: no agent "${name}"`;
  const manager = polpo.getDriveManager();
  if (!manager) return "Error: drives are not available on this instance";
  const d = agent.drive;
  if (toolName === "reflect_agent") {
    if (!d?.enabled) return `Error: ${agent.name} has no drive; turn it on with update_agent (drive.enabled, purpose)`;
    const entry = await manager.reflect(agent.name, "manual");
    if (!entry) return `${agent.name} is already reflecting, or could not reflect now.`;
    return `${agent.name} reflected (${entry.messages} new message(s)): ${entry.summary}${entry.actions.length ? `\nDid: ${entry.actions.join("; ")}` : ""}`;
  }
  const lines = [
    `Drive of ${agent.name}: ${d?.enabled ? "on" : "off"}${d?.purpose ? `. Purpose: ${d.purpose}` : ""}`,
    ...(d?.goals?.length ? [`Goals: ${d.goals.join("; ")}`] : []),
    `Autonomy: ${d?.autonomy ?? "balanced"}; reflects every ${d?.reflectEveryMinutes ?? 120} min when something happens, and every day at ${d?.dayStartsAt ?? "07:30"} (with weekly, monthly and quarterly reviews).`,
    "",
    "Self-portrait:",
    manager.getSelf(agent.name) || "(not written yet)",
  ];
  const { describePlanTree } = await import("../core/drive.js");
  const plan = manager.listPlan(agent.name).filter((i) => i.status === "todo" || i.status === "doing");
  lines.push("", plan.length ? "Plan (open goals and steps):" : "No plan yet.", ...describePlanTree(plan, 40));
  const intentions = await manager.intentions(agent.name);
  lines.push("", intentions.length ? "Intentions:" : "No intentions.");
  for (const c of intentions.slice(0, 20)) {
    lines.push(`- ${c.id}${c.state === "proposed" ? " [proposed]" : ""} next ${c.nextRunAt.slice(0, 16).replace("T", " ")}Z → ${c.target?.name ?? c.target?.chatId ?? "its chat"}: ${(c.message ?? c.prompt).slice(0, 120)}${c.why ? ` (why: ${c.why.slice(0, 120)})` : ""}`);
  }
  const journal = manager.listJournal(agent.name, Math.min(Math.max(Number(args.limit) || 5, 1), 30));
  lines.push("", journal.length ? "Latest reflections:" : "No reflections yet.");
  for (const e of journal) lines.push(`- ${e.at.slice(0, 16).replace("T", " ")} (${e.trigger}, ${e.messages} msg): ${e.summary.slice(0, 300)}${e.actions.length ? ` — did: ${e.actions.join("; ").slice(0, 300)}` : ""}`);
  return lines.join("\n");
}

/** An agent's engine: Polpo's own, or an official harness running inside its computer. */
const agentEngineParam = Type.Optional(Type.Union([
  Type.Literal("polpo"),
  Type.Literal("external"),
  Type.Object({
    harness: Type.Union([Type.Literal("claude-code"), Type.Literal("codex"), Type.Literal("opencode")], {
      description: "The official agent runtime: Claude Code, Codex or OpenCode (any model, open-weight ones included) — it must be enabled: harnesses_get / harnesses_update",
    }),
    model: Type.Optional(Type.String({ description: "Model id for the runtime (Bedrock: an inference profile id; OpenCode: the provider's id, e.g. global.moonshotai.kimi-k3.1 on Bedrock); omit for the harness setting's" })),
    permissionMode: Type.Optional(Type.Union([Type.Literal("allow-all"), Type.Literal("allow-edits"), Type.Literal("allow-reads")], { description: "What the runtime's own tools (shell, file edits) may do without asking. Default: from the agent's autonomy level (L0 reads only; L1 and up edit files, and Polpo's autonomy gate decides each command — Codex, which cannot ask, runs them alone at L3–L4)" })),
    effort: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")], { description: "Reasoning effort" })),
    maxBudgetUsd: Type.Optional(Type.Number({ description: "Stop a run when its estimated spend passes this (USD), checked after every model step" })),
    loopGuardSteps: Type.Optional(Type.Integer({ minimum: 0, maximum: 100, description: "Loop guard: close a turn after this many model steps in a row without a tool call (the model repeating its final answer); the run completes with the last answer. 0: off. Default 3 for OpenCode, off for the others" })),
    credentialRef: Type.Optional(Type.Object({ owner: Type.String(), service: Type.String() }, {
      description: "This agent's own key (cost separation): a vault entry (owner + service, never the key) that replaces the harness's API key or gateway key",
    })),
    openCode: Type.Optional(Type.Object({
      auth: Type.Union([Type.Literal("api-key"), Type.Literal("bedrock"), Type.Literal("ai-gateway"), Type.Literal("gateway")], { description: "ai-gateway: the Vercel AI Gateway; gateway: any gateway; api-key: a provider's key; bedrock: a Bedrock API key" }),
      provider: Type.Optional(Type.String({ description: "api-key: OpenCode's provider id (anthropic, openai, google, xai, openrouter…)" })),
      credentialRef: Type.Optional(Type.Object({ owner: Type.String(), service: Type.String() }, { description: "The key's vault entry (default: engine.credentialRef)" })),
      gateway: Type.Optional(Type.Object({}, { additionalProperties: true, description: "As the harness setting's gateway: ai-gateway { baseUrl? }, gateway { format, baseUrl, authScheme?, headers?, models?, pricing? }" })),
      bedrock: Type.Optional(Type.Object({ region: Type.String() })),
      providerOptions: Type.Optional(Type.Object({}, { additionalProperties: true, description: `The model's AI SDK providerOptions, as OpenCode sends them on every request (plain JSON, max 4 KB, no secrets: no apiKey / token / byok / headers). Vercel AI Gateway: { "gateway": { "only": ["moonshotai"] } } (also order, models...); an OpenAI-compatible gateway: keys merged into the request body` })),
    }, {
      description: "OpenCode only: this agent's own upstream instead of the instance's OpenCode setting (other agents keep theirs). E.g. { auth: \"ai-gateway\", credentialRef: { owner, service } } with model \"moonshotai/kimi-k3\" for the Vercel AI Gateway",
    })),
  }),
], {
  description: "Its engine: \"polpo\" (Polpo's own, the default), \"external\" (Polpo never runs its tasks: an outside worker claims and completes them — external_tasks, external_claim, external_complete) "
    + "or { harness: \"claude-code\" | \"codex\" | \"opencode\", ... }: an official harness that runs the agent's TASKS "
    + "inside its computer (a remote Daytona v2 computer set as defaultComputer, unless the harness settings allow this server). Credentials come from the "
    + "harness settings (harnesses_update: an API key, Bedrock or Vertex via a setup link; a Claude subscription is not allowed), never from here.",
}));
const agentComputersParam = Type.Optional(Type.Array(Type.String(), { description: "Computers it may use (ids from computers_list; \"host\", this server, always). Replaces the list; [] clears it." }));
const agentDefaultComputerParam = Type.Optional(Type.String({ description: "The computer its chats and tasks run on (computers_list); \"host\" or \"\" for this server" }));
/** Notification channels an agent may post to with its send_notification tool. */
const agentNotifyChannelsSchema = Type.Union([
  Type.Literal("*"),
  Type.Array(Type.Object({
    channel: Type.String({ description: "A configured channel's name (settings.notifications.channels), e.g. slack" }),
    targets: Type.Optional(Type.Array(Type.String(), { description: "Targets it may pick with `to`: Slack channel ids (C0…), Telegram chat ids, email addresses, or \"*\" for any. Omit: the channel's default target only" })),
  })),
], {
  description: "Notification channels the agent may post to with its send_notification tool (Slack as the Polpo bot, Telegram, email, webhook, push…): "
    + "\"*\" = every configured channel's default target, or a list of { channel, targets? }. It also needs send_notification in allowedTools. A channel not configured yet is kept, with a warning.",
});
const agentNotifyRateLimitParam = Type.Optional(Type.Number({ minimum: 1, maximum: 60, description: "send_notification messages per minute (default 5)" }));

const agentConnectorToolsParam = Type.Optional(Type.Record(Type.String(), Type.Union([Type.Literal("*"), Type.Array(Type.String())]), {
  description: "Which tools of each connector granted to it the agent gets, keyed by connector id: \"*\" = all its tools (current and future); a list = only those "
    + "(the server's tool names, as connectors_list with tools: <id> shows them, without the mcp__<id>__ prefix). Replaces the whole selection. It never grants a "
    + "connector (connector_update_access / connector_update do).",
}));
const agentProgressiveToolsParam = Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("always"), Type.Literal("never")], {
  description: "Progressive tool discovery for this agent: auto (default: on with many tools), always, never (every tool up front)",
}));

const agentEngineProfileParam = Type.Optional(Type.Union([
  Type.String({ description: "An engine profile id (engines_list), used as it is" }),
  Type.Object({
    profile: Type.String({ description: "An engine profile id (engines_list)" }),
    params: Type.Optional(Type.Object({
      effort: Type.Optional(Type.Union(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((e) => Type.Literal(e)), { description: "Reasoning effort instead of the profile's" })),
      maxBudgetUsd: Type.Optional(Type.Number({ description: "Budget per run (USD) instead of the profile's (harness engines only)" })),
    })),
  }, { description: "A profile with small overrides, e.g. { profile: \"codex-sol\", params: { effort: \"medium\" } }" }),
  Type.Null(),
], {
  description: "Its engine profile (Settings → Engines: harness, gateway, model, params): the preferred way to give an agent its engine. Set, it replaces engine and model at run time. "
    + "Unset, the agent runs on the instance default profile (when it has no engine and no model of its own). null clears it (update_agent).",
}));

const addAgentTool: Tool = {
  name: "add_agent",
  description: "Add a new agent to a team. If no team is specified, adds to the default (first) team. It can get its engine (a Claude Code / Codex / OpenCode harness: engine + a remote computer as defaultComputer), computers, per-connector tools (connectorTools) and browser egress right here. Use allowedTools to grant extended tool access (e.g. ['browser_*', 'email_*', 'artifact_*', 'image_*', 'video_*', 'audio_*', 'excel_*', 'pdf_*', 'docx_*', 'whatsapp_*', 'phone_*']); artifact_* lets it make artifacts (docs, html dashboards, diagrams) people open in Polpo, also on a Claude Code / Codex / OpenCode harness (Polpo tools run on the Polpo server). phone_* grants the agent the VAPI phone tools and requires VAPI credentials in that agent's vault or environment. To let it post to notification channels (Slack as the Polpo bot, Telegram, email…), give it notifyChannels and send_notification in allowedTools. Core tools (including vault_get/vault_list) are always available. Use allowedTools to restrict to specific tool names.",
  parameters: Type.Object({
    name: Type.String({ description: "Agent name (unique identifier, must be globally unique across all teams)" }),
    role: Type.Optional(Type.String({ description: "Agent role description (e.g. 'Frontend developer')" })),
    model: Type.Optional(Type.String({ description: "LLM model (e.g. 'claude-sonnet-4-6', 'gpt-4o')" })),
    systemPrompt: Type.Optional(Type.String({ description: "Custom system prompt for this agent" })),
    skills: Type.Optional(Type.Array(Type.String(), { description: "Skill names to assign" })),
    suggestions: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Object({
      title: Type.String({ description: "Short suggestion label shown in the chat empty state" }),
      prompt: Type.Optional(Type.String({ description: "Prompt to send when selected. Defaults to title." })),
      description: Type.Optional(Type.String({ description: "Short helper text shown below the title" })),
    })]), { description: "Starter prompts shown when opening a new chat with this agent. Items can be strings or objects." })),
    allowedPaths: Type.Optional(Type.Array(Type.String(), { description: "Filesystem paths this agent can access (relative to workDir)" })),
    allowedTools: Type.Optional(Type.Array(Type.String(), { description: "Tool names/wildcards to enable (e.g. ['read','write','bash','browser_*','email_*','image_*','video_*','audio_*','excel_*','pdf_*','docx_*','whatsapp_*','phone_*']). phone_* enables VAPI calls for this agent. Vault tools are always available. An agent on a Claude Code / Codex / OpenCode harness uses vault secrets in commands with run_with_vault (granted by 'run_with_vault' or 'bash', or with no list). Omit for core coding tools only." })),
    reportsTo: Type.Optional(Type.String({ description: "Name of the agent this one reports to (org chart hierarchy, e.g. 'lead-dev')" })),
    talksTo: Type.Optional(talksToParam("Its communication lines (default for a new agent: org)")),
    team: Type.Optional(Type.String({ description: "Team name to add the agent to (default: first team)" })),
    reasoning: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")], { description: "Agent thinking/reasoning level. Overrides global settings.reasoning." })),
    maxTurns: Type.Optional(Type.Number({ description: "Max conversation turns before agent stops. Default: 200" })),
    maxConcurrency: Type.Optional(Type.Number({ description: "Max concurrent tasks this agent can run. Default: 1" })),
    browserProfile: Type.Optional(Type.String({ description: "Persistent browser profile name (shares cookies/state across tasks). Requires browser_* in allowedTools." })),
    browserEgress: Type.Optional(Type.String({ description: "Name of an egress proxy (settings.egressProxies, e.g. \"home\": a residential line) its browser goes out through, for sites that block datacenter IPs" })),
    browserHeaded: Type.Optional(Type.Boolean({ description: "Headed browser (always real Google Chrome): a visible window on its computer's virtual display, so a person can watch it live and take control (login, 2FA, CAPTCHA). Unset: headed on a remote computer, headless on this server; false: always headless" })),
    emailAllowedDomains: Type.Optional(Type.Array(Type.String(), { description: "Restrict email sending to these domains only (e.g. ['company.com'])" })),
    engine: agentEngineParam,
    engineProfile: agentEngineProfileParam,
    computers: agentComputersParam,
    defaultComputer: agentDefaultComputerParam,
    connectorTools: agentConnectorToolsParam,
    notifyChannels: Type.Optional(agentNotifyChannelsSchema),
    notifyRateLimit: agentNotifyRateLimitParam,
    progressiveTools: agentProgressiveToolsParam,
    learning: agentLearningParam,
    voiceReplies: agentVoiceRepliesParam,
    voice: agentVoiceParam,
    voiceCall: agentVoiceCallParam,
    imageModel: agentImageModelParam,
    drive: agentDriveParam,
  }),
};

const removeAgentTool: Tool = {
  name: "remove_agent",
  description: "Remove an agent from the team.",
  parameters: Type.Object({
    name: Type.String({ description: "Agent name to remove" }),
  }),
};

/** An agent's sandbox, as Polpo may set it. "Without isolation" (allowLocal) stays a person's choice in the UI. */
const agentSandboxParam = Type.Optional(Type.Object({
  provider: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("local"), Type.Literal("bwrap"), Type.Literal("docker"), Type.Literal("daytona"), Type.Literal("e2b")], { description: "Where the agent's commands run. 'inherit' = instance default. local = this machine without isolation; bwrap = bubblewrap jail on this machine; docker = a container here; daytona/e2b = a remote VM (needs the vault entry with the provider key chosen in Settings → Sandbox; it starts with an empty working directory, deliverables come back from the output directory, persistent files live on volumes). Unavailable providers fall back to bwrap." })),
  network: Type.Optional(Type.Object({
    mode: Type.Union([Type.Literal("open"), Type.Literal("allowlist"), Type.Literal("deny"), Type.Literal("unrestricted")], { description: "open = every public destination through a proxy (never this machine's own services or private networks; the default); allowlist = only the listed hosts; deny = none; unrestricted = the whole network of this machine incl. local services (risky: ask the person first)" }),
    allow: Type.Optional(Type.Array(Type.String(), { description: "Hosts for allowlist mode: example.com, *.example.com (also covers example.com), optionally with a port (github.com:22)" })),
  })),
  resources: Type.Optional(Type.Object({
    memoryMb: Type.Optional(Type.Number()), cpus: Type.Optional(Type.Number()), timeoutMin: Type.Optional(Type.Number()), diskMb: Type.Optional(Type.Number()),
  }, { description: "Upper limits per command" })),
  allowedProviders: Type.Optional(Type.Array(Type.String(), { description: "Providers this agent's missions and tasks may pick (they can only go stricter)" })),
  chatRemote: Type.Optional(Type.Boolean({ description: "Cowork: this agent's chats run their sandbox tools on the remote provider (Daytona/E2B) instead of this machine. Tools with keys stay here." })),
  isolation: Type.Optional(Type.Union([Type.Literal("reuse"), Type.Literal("fresh"), Type.Literal("shared")], { description: "Remote VMs. reuse = a VM this agent released (working directory reset, installed dependencies kept; the default); fresh = a clean VM for each run; shared = one VM concurrent runs use together" })),
  lifecycle: Type.Optional(Type.Object({
    onRelease: Type.Optional(Type.Union([Type.Literal("pool"), Type.Literal("destroy")], { description: "pool = keep the VM for the next run (default); destroy = delete it at the end" })),
    stopAfterIdleMinutes: Type.Optional(Type.Number({ description: "A pooled VM nobody uses is stopped after this many minutes (default 5)" })),
    deleteAfterStopMinutes: Type.Optional(Type.Number({ description: "…and deleted this many minutes after stopping (default 30; 0 = right away)" })),
  }, { description: "Remote VM lifecycle (open Polpo names)" })),
  volumes: Type.Optional(Type.Array(Type.Object({
    name: Type.String({ description: "Storage entry slug enabled as a volume and granted to the agent (Storage page)" }),
    access: Type.Optional(Type.Union([Type.Literal("read-only"), Type.Literal("read-write")], { description: "Narrow access (never wider than the grant)" })),
    writeBack: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("manual")], { description: "Hydrated read-write volumes: auto = saved at the end; manual = only on sandbox_volume_checkpoint" })),
  }), { description: "Volumes this agent's sandboxes attach at /volumes/<name> (replaces the list). Missions and tasks can only narrow it." })),
  inherit: Type.Optional(Type.Boolean({ description: "true = remove the agent's overrides and use the instance defaults" })),
}, { description: "Where this agent's commands run (sandbox). Omit to keep current. Default: inherit the instance (this machine unless configured). When the instance isolates agents that read external content, those run at least in bwrap unless a person allows otherwise in the agent's Sandbox tab." }));

/** Communication lines (agent-lines.ts): who an agent may talk to with ask_agent / message_agent and in rooms. */
function talksToParam(description: string) {
  return Type.Object({
    mode: Type.Union([Type.Literal("org"), Type.Literal("list"), Type.Literal("anyone"), Type.Literal("none")], {
      description: "org: its manager, its direct reports and the extra agents; list: only the listed agents; anyone: every agent; none: no agent. You (Polpo) always talk to it, and it can always escalate to its manager",
    }),
    agents: Type.Optional(Type.Array(Type.String(), { description: "Extra agents (org) or the only agents (list)" })),
    acceptFrom: Type.Optional(Type.Union([Type.Literal("anyone"), Type.Literal("lines")], { description: "lines: it also refuses senders outside its own lines (default anyone)" })),
  }, { description });
}

const updateAgentTool: Tool = {
  name: "update_agent",
  description: "Update an existing agent's configuration or move it to another team: role, model, prompt, tools, skills, engine (polpo or a Claude Code / Codex / OpenCode harness), "
    + "computers and defaultComputer, per-connector tool selection (connectorTools), the notification channels it may post to (notifyChannels + send_notification in allowedTools), browser egress proxy, progressive tools, sandbox, learning, drive. "
    + "By default (instance setting) the change is published as a new version and deployed to production right away; publish: false keeps it in the draft. Do not reload config. Only provided fields are changed; omitted fields keep their current value. Use empty string for reportsTo to remove hierarchy.",
  parameters: Type.Object({
    name: Type.String({ description: "Agent name to update" }),
    outputStorage: Type.Optional(outputStorageParam),
    role: Type.Optional(Type.String({ description: "New role description" })),
    model: Type.Optional(Type.String({ description: "New LLM model" })),
    systemPrompt: Type.Optional(Type.String({ description: "New system prompt" })),
    skills: Type.Optional(Type.Array(Type.String(), { description: "New skill list (replaces existing)" })),
    suggestions: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Object({
      title: Type.String({ description: "Short suggestion label shown in the chat empty state" }),
      prompt: Type.Optional(Type.String({ description: "Prompt to send when selected. Defaults to title." })),
      description: Type.Optional(Type.String({ description: "Short helper text shown below the title" })),
    })]), { description: "Starter prompts shown when opening a new chat with this agent (replaces existing). Items can be strings or objects." })),
    allowedPaths: Type.Optional(Type.Array(Type.String(), { description: "New allowed paths (replaces existing)" })),
    allowedTools: Type.Optional(Type.Array(Type.String(), { description: "Tool names/wildcards to enable (replaces existing). Include 'browser_*', 'email_*', 'image_*', 'video_*', 'audio_*', 'excel_*', 'pdf_*', 'docx_*', 'whatsapp_*', 'storage_*' or 'phone_*' to grant those categories. storage_* gives the storage tools for the buckets granted to the agent on the Storage page. phone_* enables the VAPI phone tools for this agent and requires VAPI credentials in its vault or environment. When adding a category, preserve the agent's existing allowedTools entries. Vault tools are always available; an agent on a Claude Code / Codex / OpenCode harness runs commands with vault secrets through run_with_vault (granted by 'run_with_vault' or 'bash'). Omit to keep current." })),
    reportsTo: Type.Optional(Type.String({ description: "Name of the agent this one reports to. Use empty string to remove." })),
    talksTo: Type.Optional(talksToParam("Its communication lines (replaces them); mode anyone lifts every restriction")),
    team: Type.Optional(Type.String({ description: "Move agent to a different team" })),
    reasoning: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")], { description: "Agent thinking/reasoning level" })),
    maxTurns: Type.Optional(Type.Number({ description: "Max conversation turns" })),
    maxConcurrency: Type.Optional(Type.Number({ description: "Max concurrent tasks" })),
    browserProfile: Type.Optional(Type.String({ description: "Persistent browser profile name" })),
    browserEgress: Type.Optional(Type.String({ description: "Name of an egress proxy (settings.egressProxies, e.g. \"home\") its browser goes out through; empty string: directly" })),
    browserHeaded: Type.Optional(Type.Boolean({ description: "true: headed browser (a visible window on its computer's display, watchable and controllable live); false: headless. Unset: headed on a remote computer, headless on this server" })),
    emailAllowedDomains: Type.Optional(Type.Array(Type.String(), { description: "Restrict email to these domains" })),
    engine: agentEngineParam,
    engineProfile: agentEngineProfileParam,
    computers: agentComputersParam,
    defaultComputer: agentDefaultComputerParam,
    connectorTools: Type.Optional(Type.Union([agentConnectorToolsParam, Type.Null()], { description: "Per-connector tool selection (see add_agent), replacing the whole selection; null clears it (every tool of every granted connector)" })),
    notifyChannels: Type.Optional(Type.Union([agentNotifyChannelsSchema, Type.Null()], { description: "Notification channels it may post to (see add_agent), replacing the list; null or [] removes them (no send_notification)" })),
    notifyRateLimit: Type.Optional(Type.Union([Type.Number({ minimum: 1, maximum: 60 }), Type.Null()], { description: "send_notification messages per minute (default 5); null resets it" })),
    progressiveTools: agentProgressiveToolsParam,
    sandbox: agentSandboxParam,
    learning: agentLearningParam,
    voiceReplies: agentVoiceRepliesParam,
    voice: agentVoiceParam,
    voiceCall: agentVoiceCallParam,
    imageModel: agentImageModelParam,
    drive: agentDriveParam,
    publish: Type.Optional(Type.Boolean({ description: "Agents are versioned: false keeps the change in the draft (publish later: agent_publish); true publishes a new version. Default: the instance setting (normally publish and deploy)" })),
    deploy: Type.Optional(Type.Boolean({ description: "true: publish and deploy the new version to production now" })),
    note: Type.Optional(Type.String({ description: "Release note of the published version" })),
  }),
};

const sandboxStatusTool: Tool = {
  name: "sandbox_status",
  description: "Show where commands run: the sandbox providers available on this server, the instance defaults, and the effective sandbox (provider, network, limits) of Polpo and of each agent for tasks and chats. Use it to explain why a command cannot reach a file, the network, ~/.ssh or git credentials.",
  parameters: Type.Object({ agent: Type.Optional(Type.String({ description: "Only this agent" })) }),
};

const listTeamsTool: Tool = {
  name: "list_teams",
  description: "List all teams with their agent counts.",
  parameters: Type.Object({}),
};

const addTeamTool: Tool = {
  name: "add_team",
  description: "Create a new team immediately. The team can be used by subsequent tool calls without reloading config.",
  parameters: Type.Object({
    name: Type.String({ description: "Team name (must be unique)" }),
    description: Type.Optional(Type.String({ description: "Team description" })),
  }),
};

const removeTeamTool: Tool = {
  name: "remove_team",
  description: "Remove a team and all its agents. Cannot remove the last team.",
  parameters: Type.Object({
    name: Type.String({ description: "Team name to remove" }),
  }),
};

const renameTeamTool: Tool = {
  name: "rename_team",
  description: "Rename a team. Specify the current name and the new name.",
  parameters: Type.Object({
    oldName: Type.String({ description: "Current team name" }),
    name: Type.String({ description: "New team name" }),
  }),
};

// ═══════════════════════════════════════════════════════
//  VAULT TOOLS (3)
// ═══════════════════════════════════════════════════════

const setVaultEntryTool: Tool = {
  name: "set_vault_entry",
  description: "Add or update a credential in an agent's vault. Credentials are encrypted at rest (AES-256-GCM). Ask the user for actual values — do NOT use placeholder or template syntax. Common types: smtp (host, port, user, pass), imap (host, port, user, pass), api_key (key), oauth (clientId, clientSecret, refreshToken), login (username, password), custom (any fields), "
    + "address (fullName, company, line1, line2, postalCode, city, province, country as ISO code, phone, email, vatNumber = P.IVA, taxCode = codice fiscale, pec, sdiCode: billing / shipping / invoicing data the agent fills with browser_autofill). "
    + "Payment cards are NEVER added through chat (the number would pass through the conversation): tell the person to add it in the dashboard, Agent → Credentials → Add → Card, ideally a dedicated virtual card with a spending limit. To share with other agents set `allowedAgents` to their names — the owner agent is always implicit.",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name (owner of the entry)" }),
    service: Type.String({ description: "Service name (vault key, e.g. 'gmail', 'sendgrid', 'stripe')" }),
    type: Type.Union([
      Type.Literal("smtp"),
      Type.Literal("imap"),
      Type.Literal("oauth"),
      Type.Literal("api_key"),
      Type.Literal("login"),
      Type.Literal("custom"),
      Type.Literal("address"),
    ], { description: "Credential type (payment cards: only from the dashboard)" }),
    label: Type.Optional(Type.String({ description: "Human-readable label (e.g. 'Work Gmail SMTP')" })),
    account: Type.Optional(Type.String({ description: "Mailbox account name (groups SMTP+IMAP of the same mailbox, e.g. 'work'). Only meaningful for smtp/imap." })),
    allowedAgents: Type.Optional(Type.Array(Type.String(), { description: "OTHER agent names that may use this credential. Owner is always implicit and not in this list. Omit / [] = owner-private." })),
    credentials: Type.Record(Type.String(), Type.String(), { description: "Key-value credential fields. Use actual values — they will be encrypted at rest." }),
  }),
};

const VAULT_REQUEST_DESCRIPTION = "Open a secure form in the chat where the person types a credential themselves: a payment card, a login, an API key, an address, SMTP/IMAP, OAuth or custom fields. "
  + "The values are saved encrypted in the vault and NEVER reach you: you get back only the entry's name and type (a card: brand and last 4 digits). "
  + "Use it whenever you need a secret or personal data the vault does not have yet (vault_list shows what is there). "
  + "Never ask the person to type or paste passwords, card numbers, CVVs or keys in the conversation, and do not open the vault page instead: call this. "
  + "Once saved, use the entry by its service name (vault_get, browser_fill with from_vault, browser_autofill). One form per call; the conversation waits for it.";
const vaultRequestParams = {
  type: Type.Union([
    Type.Literal("card"), Type.Literal("login"), Type.Literal("api_key"), Type.Literal("address"),
    Type.Literal("smtp"), Type.Literal("imap"), Type.Literal("oauth"), Type.Literal("custom"),
  ], { description: "What to ask for: card (payment card), login (username + password), api_key, address (billing / shipping data), smtp, imap, oauth, custom (the fields you name)" }),
  service: Type.String({ description: "Vault key for the entry, lowercase, no spaces (e.g. 'amazon', 'virtual-card', 'billing-address'); the person can change it" }),
  label: Type.Optional(Type.String({ description: "Human-readable name (e.g. 'Amazon account', 'Company virtual card')" })),
  reason: Type.Optional(Type.String({ description: "One short sentence shown on the form, in the person's language: what it is for (e.g. 'To pay the hotel on booking.com')" })),
  fields: Type.Optional(Type.Array(Type.String(), { maxItems: 12, description: "type custom only: the names of the fields to ask for (e.g. ['username', 'pin'])" })),
};
/** An agent's chat: asks the person for a credential of its own vault (the values never reach the model). */
export const requestVaultEntryTool: Tool = {
  name: "request_vault_entry",
  description: VAULT_REQUEST_DESCRIPTION,
  parameters: Type.Object(vaultRequestParams),
};
/** Polpo's chat: the same form, for the vault of the agent named. */
const orchestratorRequestVaultEntryTool: Tool = {
  name: "request_vault_entry",
  description: `${VAULT_REQUEST_DESCRIPTION} Payment cards: prefer this to telling the person to open the dashboard.`,
  parameters: Type.Object({ agent: Type.String({ description: "The agent that owns the entry" }), ...vaultRequestParams }),
};

const updateVaultCredentialsTool: Tool = {
  name: "update_vault_credentials",
  description: "Update specific credential fields in an existing vault entry without overwriting the entire entry. Only the provided fields are merged — existing fields are preserved. Use this instead of set_vault_entry when you only need to change a password, rotate a key, or add a field. Pass `allowedAgents` to also update sharing (REPLACES the list, pass [] to revoke all shares). "
    + "A payment card: only its settings change here — approval (\"always\" or \"threshold\"), autoApproveBelow (amount) + autoApproveCurrency (e.g. EUR), billingAddress (an address entry of the same agent), cardholder; its number, expiry and CVV only in the dashboard.",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name (owner of the entry)" }),
    service: Type.String({ description: "Service name (vault key)" }),
    credentials: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Credential fields to add or update. Only these fields are changed — existing fields are preserved." })),
    allowedAgents: Type.Optional(Type.Array(Type.String(), { description: "REPLACES the sharing list. Owner always implicit. Pass [] to revoke all shares." })),
    account: Type.Optional(Type.String({ description: "Update the mailbox account name. Pass empty string to clear." })),
    label: Type.Optional(Type.String({ description: "Update the human-readable label." })),
  }),
};

const removeVaultEntryTool: Tool = {
  name: "remove_vault_entry",
  description: "Remove a credential from an agent's vault.",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name" }),
    service: Type.String({ description: "Service name (vault key) to remove" }),
  }),
};

const shareVaultEntryTool: Tool = {
  name: "share_vault_entry",
  description: "Convenience helper to change WHO an existing vault entry is shared with — without re-writing the credentials. Adds/removes agent names from the entry's `allowedAgents` list. Use 'add' to grant access, 'remove' to revoke, or 'replace' to fully overwrite the list. Owner is always implicit and is rejected if passed.",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name (owner of the entry)" }),
    service: Type.String({ description: "Service name (vault key)" }),
    action: Type.Union([Type.Literal("add"), Type.Literal("remove"), Type.Literal("replace")], { description: "What to do with `withAgents`." }),
    withAgents: Type.Array(Type.String(), { description: "Other agent names. The owner cannot share with themselves." }),
  }),
};

const generateVaultLoginTool: Tool = {
  name: "generate_vault_login",
  description: "Create a login in an agent's vault with a strong password Polpo generates, for an account the agent will use on a site (sign-up). "
    + "Nobody sees the password, you included: the agent fills it with browser_fill { from_vault: \"<service>.password\" }; the person reads it only in the dashboard. "
    + "Refuses an existing entry unless rotate is true (then only the password changes, username/email/url stay).",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name (owner of the entry)" }),
    service: Type.String({ description: "A slug for the site (letters, digits, _ or -), e.g. 'sitoinchat'" }),
    username: Type.Optional(Type.String()),
    email: Type.Optional(Type.String()),
    url: Type.Optional(Type.String({ description: "The site (https://…)" })),
    label: Type.Optional(Type.String({ description: "Default: '<Service> – <agent display name>'" })),
    length: Type.Optional(Type.Integer({ minimum: 16, maximum: 64, description: "Password length (default 24)" })),
    symbols: Type.Optional(Type.Boolean({ description: "Include symbols (default true); false for sites that reject them" })),
    rotate: Type.Optional(Type.Boolean({ description: "Replace the password of an existing login" })),
  }),
};

const listVaultTool: Tool = {
  name: "list_vault",
  description: "List all credentials in an agent's vault. Values are masked (***) for security; payment cards show only brand, last 4 digits, expiry, cardholder and approval rule; addresses show their fields.",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name" }),
  }),
};

const cardSpendingTool: Tool = {
  name: "card_spending",
  description: "The spending log of vault payment cards: payments agents made or tried with browser_autofill (when, agent, task, site, amount, approval, outcome). "
    + "Pending ones wait in approvals (list_approvals / approve_request / reject_request). Card numbers and CVVs are never in it.",
  parameters: Type.Object({
    agent: Type.Optional(Type.String({ description: "The agent that paid" })),
    owner: Type.Optional(Type.String({ description: "The card's owner agent" })),
    service: Type.Optional(Type.String({ description: "The card's vault entry" })),
    outcome: Type.Optional(Type.Union(["pending", "approved", "filled", "fill_failed", "rejected", "expired"].map((v) => Type.Literal(v)))),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Default 20" })),
  }),
};

// ═══════════════════════════════════════════════════════
//  IDENTITY TOOLS (2)
// ═══════════════════════════════════════════════════════

const setIdentityTool: Tool = {
  name: "set_identity",
  description: "Set or update an agent's identity — who they are, how they communicate, and what they're responsible for. All fields are optional; only provided fields are updated, existing values are preserved. Responsibilities can be simple strings or structured objects with area/description/priority.",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name" }),
    displayName: Type.Optional(Type.String({ description: "Display name (e.g. 'Alice Chen')" })),
    title: Type.Optional(Type.String({ description: "Job title (e.g. 'Social Media Manager')" })),
    company: Type.Optional(Type.String({ description: "Company name" })),
    email: Type.Optional(Type.String({ description: "Email address (also used as default SMTP sender)" })),
    bio: Type.Optional(Type.String({ description: "Brief persona description" })),
    timezone: Type.Optional(Type.String({ description: "Timezone (e.g. 'Europe/Rome'): also its browser's timezone on a remote computer" })),
    locale: Type.Optional(Type.String({ description: "Language as a BCP 47 tag (e.g. 'it-IT', 'en-US'): its browser's language on a remote computer (default it-IT)" })),
    tone: Type.Optional(Type.String({ description: "Communication tone — HOW the agent communicates (e.g. 'Professional but warm', 'Concise and data-driven')" })),
    personality: Type.Optional(Type.String({ description: "Personality traits — WHO the agent IS (e.g. 'Detail-oriented and empathetic')" })),
    avatar: Type.Optional(Type.String({ description: "Avatar image path relative to project root (e.g. '.polpo/avatars/alice.png'). Upload via POST /agents/:name/avatar endpoint." })),
    color: Type.Optional(Type.String({ description: "Its colour on screen (avatar, badges): an agent colour token of the instance's look, 'agent1' … 'agent10'. Empty string: back to the one picked from its name." })),
    socials: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Social & web accounts — keys are platform names, values are handles/URLs (e.g. { x: '@alice', github: 'alice', linkedin: '...', website: 'https://...' })" })),
    responsibilities: Type.Optional(Type.Array(
      Type.Union([
        Type.String(),
        Type.Object({
          area: Type.String({ description: "Responsibility area (e.g. 'Customer Relations')" }),
          description: Type.String({ description: "What the agent does in this area" }),
          priority: Type.Optional(Type.Union([
            Type.Literal("critical"),
            Type.Literal("high"),
            Type.Literal("medium"),
            Type.Literal("low"),
          ], { description: "Priority level" })),
        }),
      ]),
      { description: "Responsibilities — simple strings or structured { area, description, priority } objects" },
    )),
  }),
};

const getIdentityTool: Tool = {
  name: "get_identity",
  description: "Get an agent's current identity configuration.",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name" }),
  }),
};

// ═══════════════════════════════════════════════════════
//  APPROVAL & CHECKPOINT TOOLS (3)
// ═══════════════════════════════════════════════════════

const approveRequestTool: Tool = {
  name: "approve_request",
  description: "Approve a pending approval request.",
  parameters: Type.Object({
    requestId: Type.String({ description: "Approval request ID" }),
    note: Type.Optional(Type.String({ description: "Optional note" })),
  }),
};

const rejectRequestTool: Tool = {
  name: "reject_request",
  description: "Reject a pending approval request with feedback, or ask for changes (changes: true): nothing runs and the agent asks again with a new version that takes this one's place.",
  parameters: Type.Object({
    requestId: Type.String({ description: "Approval request ID" }),
    feedback: Type.String({ description: "Why not, or what to change" }),
    changes: Type.Optional(Type.Boolean({ description: "true: the person wants it done differently (feedback says how), not a plain no" })),
  }),
};

const resumeCheckpointTool: Tool = {
  name: "resume_checkpoint",
  description: "Resume a blocked checkpoint in a mission.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID" }),
    checkpointName: Type.String({ description: "Checkpoint name to resume" }),
  }),
};

// ═══════════════════════════════════════════════════════
//  VOICE REPLIES
// ═══════════════════════════════════════════════════════

const setVoiceRepliesTool: Tool = {
  name: "set_voice_replies",
  description: "Change whether chat replies on Telegram are also sent as voice messages: yours (Polpo's), or an agent's when `agent` is given. "
    + "Modes: off (text only, the default), voice (answer voice messages with a voice message), always. Use it when someone asks to hear (or stop hearing) the answers.",
  parameters: Type.Object({
    mode: Type.Union([Type.Literal("off"), Type.Literal("voice"), Type.Literal("always")], { description: "off, voice or always" }),
    agent: Type.Optional(Type.String({ description: "An agent's name; omit for Polpo's own replies" })),
  }),
};

async function execSetVoiceReplies(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const mode = args.mode;
  if (!isVoiceReplyMode(mode)) return `Error: mode must be one of ${VOICE_REPLY_MODES.join(", ")}`;
  const agent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : undefined;
  if (agent) {
    if (!(await polpo.getAgents()).some((a) => a.name === agent)) return `Error: no agent "${agent}"`;
    await polpo.updateAgent(agent, { voiceReplies: mode });
    return `Voice replies of ${agent} set to "${mode}".`;
  }
  const polpoDir = polpo.getPolpoDir();
  const config = loadPolpoConfig(polpoDir);
  if (!config) return "Error: polpo.json not found";
  config.settings = { ...(config.settings ?? {}), voiceReplies: mode } as typeof config.settings;
  savePolpoConfig(polpoDir, config);
  const reloaded = await polpo.reloadConfig();
  return reloaded ? `Polpo's voice replies set to "${mode}".` : "Error: saved, but the runtime config reload failed.";
}

// ═══════════════════════════════════════════════════════
//  CONVERSATION CHECKS (3): recurring checks reported in the chat they were asked in
// ═══════════════════════════════════════════════════════

const scheduleCheckTool: Tool = { name: "schedule_check", description: SCHEDULE_CHECK_DESCRIPTION, parameters: ScheduleCheckSchema };
const listChecksTool: Tool = { name: "list_checks", description: LIST_CHECKS_DESCRIPTION, parameters: ListChecksSchema };
const cancelCheckTool: Tool = { name: "cancel_check", description: CANCEL_CHECK_DESCRIPTION, parameters: CancelCheckSchema };
const confirmCheckTool: Tool = { name: "confirm_check", description: CONFIRM_CHECK_DESCRIPTION, parameters: ConfirmCheckSchema };
const listChatsTool: Tool = { name: "list_chats", description: LIST_CHATS_DESCRIPTION, parameters: ListChatsSchema };
const sendMessageTool: Tool = { name: "send_message", description: SEND_MESSAGE_DESCRIPTION, parameters: SendMessageSchema };
const askAgentTool: Tool = { name: "ask_agent", description: ASK_AGENT_DESCRIPTION, parameters: AskAgentSchema };
const messageAgentTool: Tool = { name: "message_agent", description: MESSAGE_AGENT_DESCRIPTION, parameters: MessageAgentSchema };

// ── Browser profiles (agents' persistent browser state: cookies, logins) ──
const browserProfilesTool: Tool = {
  name: "browser_profiles",
  description: "List the browser profiles (each agent's persistent browser: cookies and logins in .polpo/browser-profiles/<name>): "
    + "which agents use each, size, last use, whether it holds cookies (signed in somewhere) and whether a login session is open.",
  parameters: Type.Object({}),
};
const browserProfileLoginTool: Tool = {
  name: "browser_profile_login",
  description: "Let the person sign in to a site with an agent's browser profile, so the agent finds it logged in: "
    + "action \"start\" opens the profile at the url in a session the Live browser view shows (the person signs in there, "
    + "with password, 2FA or captcha); \"finish\" closes it once they are done, and the login stays in the profile. "
    + "profile = the agent's browserProfile, else the agent's name (browser_profiles lists them).",
  parameters: Type.Object({
    action: Type.Union([Type.Literal("start"), Type.Literal("finish")]),
    profile: Type.String({ description: "Profile name" }),
    url: Type.Optional(Type.String({ description: "For start: the sign-in page (https://…)" })),
  }),
};
const computersListTool: Tool = {
  name: "computers_list",
  description: "The computers (persistent machines agents work on: settings.computers) with their live status (running, stopped, paused, "
    + "hibernated = Daytona v2 snapshot, wakes in a few seconds, archived, creating, error, missing = not created yet, deleted = its machine was deleted at the provider: its next use or a reset makes a new one), provider, last use, uptime, "
    + "last snapshot and the agents using each. \"host\" is this server.",
  parameters: Type.Object({}),
};
const computerCreateTool: Tool = {
  name: "computer_create",
  description: "Create a computer: a persistent machine (Daytona or E2B) an agent keeps between chats and tasks — files, installed tools and "
    + "browser profile stay. It is created on first use or with start: true; it stops after idleStopMinutes without use and is never deleted "
    + "automatically. kind ssh: an always-on Linux machine of the person's own (a VPS, a cloud VM such as OVH) reached over SSH with connection "
    + "(host, user, the vault entry holding its private key): nothing is created, stopped or deleted on it. "
    + "Then assign it to an agent with computer_assign. Ask the person first: a running machine costs money.",
  parameters: Type.Object({
    id: Type.String({ description: "Slug: lowercase letters, digits and -, e.g. \"nina\"" }),
    name: Type.Optional(Type.String({ description: "Display name" })),
    kind: Type.Union([Type.Literal("daytona"), Type.Literal("e2b"), Type.Literal("ssh"), Type.Literal("host")], { description: "daytona or e2b (remote, made by Polpo), ssh (an always-on machine of your own, reached over SSH: give connection), host (this server, e.g. with an egress proxy)" }),
    connection: Type.Optional(Type.Object({
      host: Type.String({ description: "Host name or IP address (no user, no port)" }),
      port: Type.Optional(Type.Number({ description: "SSH port (default 22)" })),
      user: Type.Optional(Type.String({ description: "The user Polpo logs in as (default root)" })),
      keyRef: Type.Object({ owner: Type.String(), service: Type.String() }, { description: "The vault entry (agent + service) holding the private key, credential privateKey: never the key itself" }),
      hostKey: Type.Optional(Type.String({ description: "Pin the machine's host key: a known_hosts line, \"ssh-ed25519 AAAA…\" or \"SHA256:…\" (default: the first key seen is remembered)" })),
    }, { description: "kind ssh only (required there): how Polpo reaches the machine" })),
    snapshot: Type.Optional(Type.String({ description: "Daytona snapshot (default: the instance's)" })),
    image: Type.Optional(Type.String({ description: "Daytona Docker image instead of a snapshot" })),
    template: Type.Optional(Type.String({ description: "E2B template (default: the instance's)" })),
    idleStopMinutes: Type.Optional(Type.Number({ description: "Stop/pause after this many minutes without use (default 15)" })),
    autoArchiveDays: Type.Optional(Type.Number({ description: "Daytona: archive after this many days stopped (default Daytona's, 7)" })),
    egress: Type.Optional(Type.String({ description: "Egress proxy name (settings.egressProxies) its agents' browsers go out through. A remote computer reaches it through Tailscale in its VM: needs settings.tailscale and a SOCKS5 proxy on a tailnet address (egress_status)" })),
    egressMode: Type.Optional(Type.Union([Type.Literal("browser"), Type.Literal("full")], { description: "Remote computers with an egress: \"browser\" (default) only the browser goes out through the proxy; \"full\" ALL the machine's traffic does (harnesses, shell, git, npm, scripts), transparently" })),
    egressFailurePolicy: Type.Optional(Type.Union([Type.Literal("block"), Type.Literal("direct"), Type.Literal("pause")], { description: "Remote computers with an egress, while the proxy does not answer: block (nothing goes out), direct (out from the provider's address) or pause (block and pause its tasks until it answers). Default: settings.egressFailurePolicy, else block in full mode, direct in browser mode" })),
    egressDirect: Type.Optional(Type.Array(Type.String(), { maxItems: 50, description: "Full mode: destinations that go out DIRECTLY from the provider's address instead of through the proxy (e.g. an upload API that crawls through a slow home line): hostnames (\"sitoinchat.it\") or suffixes (\"*.sitoinchat.it\"), at most 50. Resolved in the VM and refreshed every minute; reachable even while the proxy is down and the machine is blocked (computer_save egressDirect changes it)" })),
    maxConcurrentRuns: Type.Optional(Type.Number({ description: "Most task runs and live harness sessions at once on it, across all its agents (default: no cap). E.g. 2 for a browser-bound machine with 8 GB (computer_save maxConcurrentRuns changes it)" })),
    start: Type.Optional(Type.Boolean({ description: "Create the machine now instead of on first use" })),
  }),
};
const computerAssignTool: Tool = {
  name: "computer_assign",
  description: "Make a computer an agent's default machine: its chats and tasks run there from now on (a task can still ask for an "
    + "ephemeral sandbox). \"host\" puts it back on this server.",
  parameters: Type.Object({
    agent: Type.String({ description: "Agent name" }),
    computer: Type.String({ description: "Computer id (computers_list), or \"host\"" }),
  }),
};
const computerStartTool: Tool = {
  name: "computer_start",
  description: "Start (or resume) a computer's machine; it is created if it has none yet. Agents start it by themselves when they need it.",
  parameters: Type.Object({ id: Type.String({ description: "Computer id" }) }),
};
const computerStopTool: Tool = {
  name: "computer_stop",
  description: "Stop (Daytona v0), pause (E2B) or hibernate (Daytona v2: memory and disk snapshot, its VM deleted) a computer's machine now: "
    + "nothing is lost; it starts (wakes) again on next use. Refused while it is busy (task runs in progress on it, live agent harness or "
    + "chat sessions): the refusal lists them; tell the person and only with their go-ahead call again with force: true (it interrupts them). "
    + "It answers at once with status \"stopping\" (a hibernation takes minutes); a stop that fails later shows in the computer's activity.",
  parameters: Type.Object({
    id: Type.String({ description: "Computer id" }),
    force: Type.Optional(Type.Boolean({ description: "Stop it even though tasks or sessions run on it (they are interrupted). Only after the person agreed" })),
  }),
};
const egressStatusTool: Tool = {
  name: "egress_status",
  description: "The egress proxies agents' browsers can go out through (settings.egressProxies, e.g. \"home\": a residential line over Tailscale), "
    + "whether each is reachable now, which agents use it (agent browserEgress, set with update_agent), and for remote computers with an egress "
    + "(through Tailscale in their VM): tailnet up/down, node name, path (direct or DERP relay), proxy reachable and where their browser goes out now, "
    + "their egress mode (browser only or full: all traffic), failure policy (block, direct, pause) and tunnel state (active, blocked, direct-fallback, paused, off) with the exit address.",
  parameters: Type.Object({}),
};
const setCheckInsTool: Tool = {
  name: "set_check_ins",
  description: "Turn on, change or off your own check-ins with the person, as their primary bot: on a schedule you look at what needs them "
    + "(approvals waiting, failed or stuck tasks, agents' proposals to confirm, finished missions, work that keeps coming back and deserves a "
    + "dedicated agent) and write only when something does. Default schedule: 9:00 and 18:00 in the given timezone; reports go to `to` "
    + "(a chat from list_chats), else to where this was asked.",
  parameters: Type.Object({
    enabled: Type.Boolean(),
    cron: Type.Optional(Type.String({ description: "When (5-field cron), default \"0 9,18 * * *\"" })),
    timezone: Type.Optional(Type.String({ description: "IANA timezone, e.g. Europe/Rome" })),
    to: Type.Optional(Type.String({ description: "Where to write: a chat, group or person (list_chats); default: here" })),
  }),
};
const browserProfileClearTool: Tool = {
  name: "browser_profile_clear",
  description: "Delete a browser profile and every login it holds (its open browser sessions are closed first). The agents that use it start signed out.",
  parameters: Type.Object({ profile: Type.String({ description: "Profile name" }) }),
};

// ═══════════════════════════════════════════════════════
//  MODEL CATALOG
// ═══════════════════════════════════════════════════════

const listModelsTool: Tool = {
  name: "list_models",
  description: "Search the model catalog (every built-in provider and the custom gateways of this instance) before choosing a model for an agent or answering which models are available. "
    + "By default only providers with working credentials are listed. Returns \"provider:model\" ids with context window, price per million tokens and capabilities.",
  parameters: Type.Object({
    provider: Type.Optional(Type.String({ description: "Only this provider (e.g. \"anthropic\", \"openrouter\", a custom gateway id)" })),
    search: Type.Optional(Type.String({ description: "Words to match in the model id or name (e.g. \"sonnet\", \"flash\", \"gpt-5\")" })),
    reasoning: Type.Optional(Type.Boolean({ description: "Only reasoning models" })),
    vision: Type.Optional(Type.Boolean({ description: "Only models that accept images" })),
    connected_only: Type.Optional(Type.Boolean({ description: "Only providers with credentials (default true); false to see the whole catalog" })),
    sort: Type.Optional(Type.Union([Type.Literal("cost"), Type.Literal("context")], { description: "Cheapest first (cost) or largest context first (context); default: by provider" })),
    limit: Type.Optional(Type.Number({ description: "Max models to return (default 30, max 200)" })),
  }),
};

/** Built-in providers with credentials (env, ambient or an OAuth login). */
function connectedProviders(): Set<string> {
  return new Set(detectProviders().filter((provider) => provider.hasKey).map((provider) => provider.name));
}

/** Catalog search for the orchestrator (list_models). Exported for tests. */
export function execListModels(args: Record<string, unknown>, connected: () => Set<string> = connectedProviders): string {
  const connectedOnly = args.connected_only !== false;
  const builtinConnected = connectedOnly ? connected() : new Set<string>();
  const words = String(args.search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 200);
  let models = listModels(typeof args.provider === "string" && args.provider ? args.provider : undefined)
    .filter((m) => !connectedOnly || (m.custom ? m.configured !== false : builtinConnected.has(m.provider)))
    .filter((m) => words.every((w) => `${m.provider}:${m.id} ${m.name}`.toLowerCase().includes(w)))
    .filter((m) => !args.reasoning || m.reasoning)
    .filter((m) => !args.vision || m.input.includes("image"));
  if (args.sort === "cost") models = [...models].sort((a, b) => (a.cost.input + a.cost.output) - (b.cost.input + b.cost.output));
  if (args.sort === "context") models = [...models].sort((a, b) => b.contextWindow - a.contextWindow);
  if (models.length === 0) {
    return connectedOnly
      ? "No models match among the connected providers. Try connected_only=false to search the whole catalog (those providers need credentials first)."
      : "No models match.";
  }
  const k = (n: number) => n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`;
  const price = (n: number) => `$${+n.toFixed(2)}`;
  const lines = models.slice(0, limit).map((m) => {
    const tags = [m.reasoning ? "reasoning" : "", m.input.includes("image") ? "vision" : "", m.custom ? "custom gateway" : "",
      m.cost.input === 0 && m.cost.output === 0 ? "free" : ""].filter(Boolean);
    return `- ${m.provider}:${m.id} — ${m.name} | context ${k(m.contextWindow)} | in ${price(m.cost.input)} / out ${price(m.cost.output)} per M tokens${tags.length ? ` | ${tags.join(", ")}` : ""}`;
  });
  const more = models.length > limit ? `\n… and ${models.length - limit} more: narrow with provider or search, or raise limit.` : "";
  return `${models.length} model(s)${connectedOnly ? " from connected providers" : ""}:\n${lines.join("\n")}${more}`;
}

// ═══════════════════════════════════════════════════════
//  SCHEDULING TOOLS (4)
// ═══════════════════════════════════════════════════════

const createScheduleTool: Tool = {
  name: "create_schedule",
  description: "Schedule a mission for future or recurring execution. Sets the mission status to 'scheduled' (one-shot) or 'recurring'. Supports cron expressions (minimum 1 minute) and ISO timestamps.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID to schedule" }),
    expression: Type.String({ description: "Cron expression (e.g. '*/5 * * * *' = every 5 min) or ISO timestamp for one-shot" }),
    recurring: Type.Optional(Type.Boolean({ description: "If true, status becomes 'recurring' (repeats on every cron tick). Default: false (one-shot, status becomes 'scheduled')" })),
    endDate: Type.Optional(Type.String({ description: "End date (ISO timestamp) — schedule stops firing after this date. Useful for recurring missions (e.g. 'every Friday until June 30')" })),
  }),
};

const listSchedulesTool: Tool = {
  name: "list_schedules",
  description: "List all schedules (active and inactive).",
  parameters: Type.Object({
    active: Type.Optional(Type.Boolean({ description: "If true, only show active (enabled) schedules" })),
  }),
};

const deleteScheduleTool: Tool = {
  name: "delete_schedule",
  description: "Delete a schedule by mission ID.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID whose schedule to delete" }),
  }),
};

const updateScheduleTool: Tool = {
  name: "update_schedule",
  description: "Update a schedule's expression, recurring/one-shot mode, enabled state, or end date. Changing recurring mode updates the mission status.",
  parameters: Type.Object({
    missionId: Type.String({ description: "Mission ID whose schedule to update" }),
    expression: Type.Optional(Type.String({ description: "New cron expression or ISO timestamp" })),
    recurring: Type.Optional(Type.Boolean({ description: "Switch between recurring (true) and one-shot (false) mode" })),
    enabled: Type.Optional(Type.Boolean({ description: "Enable or disable the schedule" })),
    endDate: Type.Optional(Type.String({ description: "End date (ISO timestamp). Schedule stops after this date. Use empty string to remove." })),
  }),
};

// ═══════════════════════════════════════════════════════
//  NOTIFICATION RULE TOOLS (4)
// ═══════════════════════════════════════════════════════

const addNotificationRuleTool: Tool = {
  name: "add_notification_rule",
  description: "Add a notification rule that triggers on events. Can include action triggers (create_task, execute_mission, run_script, send_notification) in addition to channel notifications.",
  parameters: Type.Object({
    name: Type.String({ description: "Rule name" }),
    events: Type.Array(Type.String(), { description: "Event patterns (glob: 'task:*', 'mission:completed', etc.)" }),
    channels: Type.Optional(Type.Array(Type.String(), { description: "Channel IDs to notify. Omit if using actions only." })),
    condition: Type.Optional(Type.String({ description: "JSON condition string, e.g. '{\"field\":\"to\",\"op\":\"==\",\"value\":\"done\"}'" })),
    severity: Type.Optional(Type.String({ description: "info, warning, or critical" })),
    cooldownMs: Type.Optional(Type.Number({ description: "Minimum ms between notifications for this rule" })),
    actions: Type.Optional(Type.Array(Type.Object({
      type: Type.String({ description: "create_task, execute_mission, run_script, or send_notification" }),
      title: Type.Optional(Type.String()),
      description: Type.Optional(Type.String()),
      assignTo: Type.Optional(Type.String()),
      missionId: Type.Optional(Type.String()),
      command: Type.Optional(Type.String()),
      timeoutMs: Type.Optional(Type.Number()),
      channel: Type.Optional(Type.String()),
      body: Type.Optional(Type.String()),
    }), { description: "Actions to execute when this rule fires" })),
  }),
};

const listNotificationRulesTool: Tool = {
  name: "list_notification_rules",
  description: "List all notification rules (global).",
  parameters: Type.Object({}),
};

const removeNotificationRuleTool: Tool = {
  name: "remove_notification_rule",
  description: "Remove a notification rule by ID.",
  parameters: Type.Object({
    ruleId: Type.String({ description: "Rule ID to remove" }),
  }),
};

const sendNotificationTool: Tool = {
  name: "send_notification",
  description: "Send a direct notification to a channel (any type: Telegram, Slack, email, WhatsApp Business operators, webhook, push, expo-push), bypassing rules. Optionally delayed. On Slack, `to` picks the Slack channel (C0123…) and thread_ts the thread.",
  parameters: Type.Object({
    channel: Type.String({ description: "Channel ID to send to" }),
    title: Type.String({ description: "Notification title" }),
    body: Type.String({ description: "Notification body" }),
    severity: Type.Optional(Type.String({ description: "info, warning, or critical" })),
    delayMs: Type.Optional(Type.Number({ description: "Delay before sending (ms)" })),
    to: Type.Optional(Type.String({ description: "Slack: the Slack channel id to post to (default: the channel's own)" })),
    thread_ts: Type.Optional(Type.String({ description: "Slack: post in this thread (the parent message's ts, e.g. 1712345678.123456)" })),
  }),
};

// ═══════════════════════════════════════════════════════
//  TASK WATCHER TOOLS (3)
// ═══════════════════════════════════════════════════════

const watchTaskTool: Tool = {
  name: "watch_task",
  description: "Set up an event-driven watcher on a task. When the task reaches the target status, the specified action fires automatically. No polling — uses the internal event system.",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to watch" }),
    targetStatus: Type.String({ description: "Status to trigger on: done, failed, review, etc." }),
    action: Type.Object({
      type: Type.String({ description: "create_task, execute_mission, run_script, or send_notification" }),
      title: Type.Optional(Type.String()),
      description: Type.Optional(Type.String()),
      assignTo: Type.Optional(Type.String()),
      missionId: Type.Optional(Type.String()),
      command: Type.Optional(Type.String()),
      timeoutMs: Type.Optional(Type.Number()),
      channel: Type.Optional(Type.String()),
      body: Type.Optional(Type.String()),
    }, { description: "Action to execute when triggered" }),
  }),
};

const waitForTaskTool: Tool = {
  name: "wait_for_task",
  description: "Wait for a task to reach a status. Foreground blocks this turn and can be moved to background from the UI; background returns immediately and starts a new turn in this chat when the task finishes.",
  parameters: Type.Object({
    taskId: Type.String({ description: "Task ID to wait for" }),
    targetStatus: Type.Optional(Type.String({ description: "Specific status to wait for. Omit to wait for done, failed or cancelled." })),
    mode: Type.Optional(Type.Union([
      Type.Literal("foreground"),
      Type.Literal("background"),
    ], { description: "Default foreground. Use background to continue the current turn immediately." })),
    timeoutMs: Type.Optional(Type.Number({ minimum: 1, description: "Optional maximum wait in milliseconds. Omit to wait indefinitely." })),
    pollIntervalMs: Type.Optional(Type.Number({ minimum: 100, maximum: 30_000, description: "Reconciliation polling interval in milliseconds. Default: 2000." })),
  }),
};

const listWatchersTool: Tool = {
  name: "list_watchers",
  description: "List all task watchers (active and fired).",
  parameters: Type.Object({
    active: Type.Optional(Type.Boolean({ description: "If true, only show active (unfired) watchers" })),
  }),
};

const removeWatcherTool: Tool = {
  name: "remove_watcher",
  description: "Remove a task watcher by ID.",
  parameters: Type.Object({
    watcherId: Type.String({ description: "Watcher ID to remove" }),
  }),
};

// ═══════════════════════════════════════════════════════
//  CONFIG & SELF-MODIFICATION TOOLS (4)
// ═══════════════════════════════════════════════════════

const reloadConfigTool: Tool = {
  name: "reload_config",
  description: "Hot-reload polpo.json from disk. Picks up changes to settings, team, providers, notifications, approvals, SLA, scheduling.",
  parameters: Type.Object({}),
};

const updateInstanceBrandingTool: Tool = {
  name: "update_instance_branding",
  description: "Update the shared instance product name, tagline, or logo. The logo can be an HTTP(S) URL or an existing PNG/JPEG/WebP/GIF file in the workspace. Omitted fields remain unchanged.",
  parameters: Type.Object({
    productName: Type.Optional(Type.String({ maxLength: 80, description: "Primary product name shown in navigation. Use an empty string to restore the default." })),
    tagline: Type.Optional(Type.String({ maxLength: 120, description: "Short secondary label shown below the product name. Use an empty string to restore the default." })),
    logoUrl: Type.Optional(Type.String({ description: "Public HTTP(S) logo URL" })),
    logoPath: Type.Optional(Type.String({ description: "Existing local image path, absolute or relative to the workspace" })),
    clearLogo: Type.Optional(Type.Boolean({ description: "Remove the configured logo and restore the default mark" })),
  }),
};

const saveMemoryTool: Tool = {
  name: "save_memory",
  description: "Overwrite memory with new content. By default writes shared memory (.polpo/memory.md). Pass `agent` to write a specific agent's private memory.",
  parameters: Type.Object({
    content: Type.String({ description: "New memory content (replaces everything)" }),
    agent: Type.Optional(Type.String({ description: "Agent name to write agent-specific memory. Omit for shared memory." })),
  }),
};

const appendMemoryTool: Tool = {
  name: "append_memory",
  description: "Append a line to memory without overwriting existing content. Pass `agent` to append to a specific agent's private memory.",
  parameters: Type.Object({
    content: Type.String({ description: "Content to append" }),
    agent: Type.Optional(Type.String({ description: "Agent name to append to agent-specific memory. Omit for shared memory." })),
  }),
};

const updateMemoryTool: Tool = {
  name: "update_memory",
  description: "Replace a specific section of memory. Works like edit_file: find an exact substring and replace it. The oldString must appear exactly once. Pass `agent` to update a specific agent's private memory.",
  parameters: Type.Object({
    oldString: Type.String({ description: "The exact text to find in memory (must be unique)" }),
    newString: Type.String({ description: "The replacement text" }),
    agent: Type.Optional(Type.String({ description: "Agent name to update agent-specific memory. Omit for shared memory." })),
  }),
};

const appendSystemContextTool: Tool = {
  name: "append_system_context",
  description: "Add persistent instructions to Polpo's system context (.polpo/system-context.md). These are included in every future conversation. Use when the user says 'remember that...' or gives you a standing instruction about the project.",
  parameters: Type.Object({
    content: Type.String({ description: "Instruction or context to remember permanently" }),
  }),
};

// ═══════════════════════════════════════════════════════
//  SKILL TOOLS (7) — manage orchestrator + agent skills
// ═══════════════════════════════════════════════════════

const listOrchestratorSkillsTool: Tool = {
  name: "list_orchestrator_skills",
  description: "List all skills installed in the orchestrator's skill pool (.polpo/.agent/skills/).",
  parameters: Type.Object({}),
};

const createOrchestratorSkillTool: Tool = {
  name: "create_orchestrator_skill",
  description: "Create a new skill in the orchestrator's pool. Writes a SKILL.md with YAML frontmatter and markdown body. Prefer this over hand-writing the file with `write`: it guarantees a valid YAML block list for allowed-tools.",
  parameters: Type.Object({
    name: Type.String({ description: "Skill name (directory name, e.g. 'project-planner')" }),
    description: Type.String({ description: "Short description for the skill frontmatter" }),
    content: Type.String({ description: "Markdown body content (the skill instructions, without frontmatter)" }),
    allowedTools: Type.Optional(Type.Array(Type.String(), { description: "Tool names this skill requires. MUST be a JSON array of strings (e.g. [\"read\",\"write\",\"bash\"]) — never a single comma-separated string. The tool writes it as a YAML block list automatically." })),
  }),
};

const updateOrchestratorSkillTool: Tool = {
  name: "update_orchestrator_skill",
  description: "Update an existing skill in the orchestrator's pool. Only provided fields are changed.",
  parameters: Type.Object({
    name: Type.String({ description: "Skill name to update" }),
    description: Type.Optional(Type.String({ description: "New description" })),
    content: Type.Optional(Type.String({ description: "New markdown body content" })),
    allowedTools: Type.Optional(Type.Array(Type.String(), { description: "New allowed tools list. MUST be a JSON array of strings (e.g. [\"read\",\"write\"]) — never a single comma-separated string." })),
    publish: Type.Optional(Type.Boolean({ description: "true: publish at once as a new version in production; false: only the skill's draft (publish it later with skill_publish pool orchestrator). Default: the instance setting (published at once)." })),
    note: Type.Optional(Type.String({ description: "Release note when published" })),
  }),
};

const removeOrchestratorSkillTool: Tool = {
  name: "remove_orchestrator_skill",
  description: "Remove a skill from the orchestrator's pool.",
  parameters: Type.Object({
    name: Type.String({ description: "Skill name to remove" }),
  }),
};

const installOrchestratorSkillTool: Tool = {
  name: "install_orchestrator_skill",
  description: "Install skills from a GitHub repo or local path into the orchestrator's pool. Supports owner/repo shorthand, full GitHub URLs, and local paths.",
  parameters: Type.Object({
    source: Type.String({ description: "GitHub owner/repo (e.g. 'anthropics/skills'), full URL, or local path" }),
    skillNames: Type.Optional(Type.Array(Type.String(), { description: "Only install specific skill names (default: all found)" })),
    force: Type.Optional(Type.Boolean({ description: "Overwrite existing skills (default: false)" })),
  }),
};

const listAgentSkillsTool: Tool = {
  name: "list_agent_skills",
  description: "List all skills installed in the agent skill pool (.polpo/skills/).",
  parameters: Type.Object({}),
};

const installAgentSkillTool: Tool = {
  name: "install_agent_skill",
  description: "Install skills from a GitHub repo or local path into the agent skill pool. Supports owner/repo shorthand, full GitHub URLs, and local paths.",
  parameters: Type.Object({
    source: Type.String({ description: "GitHub owner/repo, full URL, or local path" }),
    skillNames: Type.Optional(Type.Array(Type.String(), { description: "Only install specific skill names (default: all found)" })),
    force: Type.Optional(Type.Boolean({ description: "Overwrite existing skills (default: false)" })),
  }),
};

const removeAgentSkillTool: Tool = {
  name: "remove_agent_skill",
  description: "Remove a skill from the agent skill pool.",
  parameters: Type.Object({
    name: Type.String({ description: "Skill name to remove" }),
  }),
};

const createAgentSkillTool: Tool = {
  name: "create_agent_skill",
  description: "Create a new skill in the agent skill pool (.polpo/skills/). Writes a SKILL.md with YAML frontmatter and markdown body. After creation, assign it to agents with update_agent. Prefer this over hand-writing the file with `write`: it guarantees a valid YAML block list for allowed-tools.",
  parameters: Type.Object({
    name: Type.String({ description: "Skill name (directory name, e.g. 'api-testing')" }),
    description: Type.String({ description: "Short description for the skill frontmatter" }),
    content: Type.String({ description: "Markdown body content (the skill instructions, without frontmatter)" }),
    allowedTools: Type.Optional(Type.Array(Type.String(), { description: "Tool names this skill requires. MUST be a JSON array of strings (e.g. [\"read\",\"write\",\"bash\"]) — never a single comma-separated string. The tool writes it as a YAML block list automatically." })),
  }),
};

const searchSkillsTool: Tool = {
  name: "search_skills",
  description: "Search the skills.sh registry for installable skills. Returns matching skills with install counts. Use install_orchestrator_skill or install_agent_skill to install results.",
  parameters: Type.Object({
    query: Type.String({ description: "Search query (e.g. 'react', 'testing', 'frontend design')" }),
  }),
};

const getSkillTool: Tool = {
  name: "get_skill",
  description: "Get the full content of a skill by name. Returns the SKILL.md body (markdown instructions). Use this to read a skill before creating similar ones or to understand what a skill does.",
  parameters: Type.Object({
    name: Type.String({ description: "Skill name to read" }),
    pool: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("orchestrator")], { description: "Which pool to search: 'agent' (default) or 'orchestrator'" })),
  }),
};

const tagSkillTool: Tool = {
  name: "tag_skill",
  description: "Update the tags and/or category of a skill in the skills index. Tags are freeform strings for search/filtering. Category is a single string for macro-grouping. This does NOT modify the SKILL.md file — metadata is stored in .polpo/skills-index.json.",
  parameters: Type.Object({
    name: Type.String({ description: "Skill name to tag" }),
    tags: Type.Optional(Type.Array(Type.String(), { description: "Freeform tags for search and filtering (e.g. ['frontend', 'react', 'ui'])" })),
    category: Type.Optional(Type.String({ description: "Macro-category for grouping (e.g. 'development', 'design', 'operations')" })),
  }),
};

// ═══════════════════════════════════════════════════════
//  PLAYBOOK TOOLS (5) — reusable parameterized missions
// ═══════════════════════════════════════════════════════

const listPlaybooksTool: Tool = {
  name: "list_playbooks",
  description: "List all available mission playbooks discovered from .polpo/playbooks/ and ~/.polpo/playbooks/. Returns playbook names, descriptions, and parameter summaries.",
  parameters: Type.Object({}),
};

const getPlaybookTool: Tool = {
  name: "get_playbook",
  description: "Get full details of a playbook by name, including the mission body and all parameter definitions.",
  parameters: Type.Object({
    name: Type.String({ description: "Playbook name (kebab-case, e.g. 'bug-fix')" }),
  }),
};

const createPlaybookTool: Tool = {
  name: "create_playbook",
  description: "Create or update a reusable mission playbook. Saves to .polpo/playbooks/<name>/playbook.json. The mission body can use {{placeholder}} syntax for parameter substitution.",
  parameters: Type.Object({
    name: Type.String({ description: "Playbook name (kebab-case, e.g. 'bug-fix', 'code-review')" }),
    description: Type.String({ description: "Human-readable description of what this playbook does" }),
    mission: Type.Object({}, { additionalProperties: true, description: "The mission playbook body — same shape as a MissionDocument. Use {{paramName}} placeholders for dynamic values." }),
    missionName: Type.Optional(Type.String({ description: "Name of the mission each run creates, with the same {{paramName}} placeholders (e.g. '{{city}} · weekly report'). Default: the playbook name." })),
    parameters: Type.Optional(Type.Array(
      Type.Object({
        name: Type.String({ description: "Parameter name (used as {{name}} in the mission)" }),
        description: Type.String({ description: "Human-readable description" }),
        type: Type.Optional(Type.String({ description: "Value type: 'string' (default), 'number', or 'boolean'" })),
        required: Type.Optional(Type.Boolean({ description: "Whether this parameter must be provided (default: false)" })),
        default: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Boolean()], { description: "Default value when not provided" })),
        enum: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Number()]), { description: "Allowed values (enum constraint)" })),
      }),
      { description: "Parameter declarations for the playbook" },
    )),
  }),
};

const instantiatePlaybookTool: Tool = {
  name: "instantiate_playbook",
  description: "Create a mission from a playbook WITHOUT executing it. Validates params, replaces {{placeholders}}, saves as a draft mission. The user can review it before running execute_mission.",
  parameters: Type.Object({
    name: Type.String({ description: "Playbook name to instantiate" }),
    params: Type.Optional(Type.Object({}, { additionalProperties: true, description: "Parameter values as key-value pairs (e.g. { module: 'src/api', test_command: 'npm test' })" })),
  }),
};

const runPlaybookTool: Tool = {
  name: "run_playbook",
  description: "Execute a playbook end-to-end: validates parameters, instantiates the mission (replacing {{placeholders}}), saves and immediately executes it. Returns the created mission ID and task count. Use instantiate_playbook if the user wants to review before executing.",
  parameters: Type.Object({
    name: Type.String({ description: "Playbook name to execute" }),
    params: Type.Optional(Type.Object({}, { additionalProperties: true, description: "Parameter values as key-value pairs (e.g. { module: 'src/api', test_command: 'npm test' })" })),
  }),
};

const deletePlaybookTool: Tool = {
  name: "delete_playbook",
  description: "Delete a playbook by name. Removes the playbook directory from disk.",
  parameters: Type.Object({
    name: Type.String({ description: "Playbook name to delete" }),
  }),
};

// ═══════════════════════════════════════════════════════
//  FILE SYSTEM TOOLS (6) — core coding capabilities
// ═══════════════════════════════════════════════════════

const readFileTool: Tool = {
  name: "read_file",
  description: "Read the contents of a file. Returns numbered lines. Use offset/limit for large files.",
  parameters: Type.Object({
    path: Type.String({ description: "File path (relative to workspace or absolute)" }),
    offset: Type.Optional(Type.Number({ description: "Start line (1-indexed, default: 1)" })),
    limit: Type.Optional(Type.Number({ description: "Max lines to return (default: 500)" })),
  }),
};

const writeFileTool: Tool = {
  name: "write_file",
  description: "Write content to a file. Creates parent directories if needed. Overwrites existing files.",
  parameters: Type.Object({
    path: Type.String({ description: "File path (relative to workspace or absolute)" }),
    content: Type.String({ description: "File content to write" }),
  }),
};

const editFileTool: Tool = {
  name: "edit_file",
  description: "Replace an exact string in a file. The oldString must match exactly (including whitespace). Use replaceAll to replace every occurrence.",
  parameters: Type.Object({
    path: Type.String({ description: "File path (relative to workspace or absolute)" }),
    oldString: Type.String({ description: "The exact text to find and replace" }),
    newString: Type.String({ description: "The replacement text" }),
    replaceAll: Type.Optional(Type.Boolean({ description: "Replace all occurrences (default: false)" })),
  }),
};

const listDirectoryTool: Tool = {
  name: "list_directory",
  description: "List files and directories at a path. Directories have a trailing /. Supports glob patterns.",
  parameters: Type.Object({
    path: Type.Optional(Type.String({ description: "Directory path (default: project root). Supports glob patterns like 'src/**/*.ts'" })),
  }),
};

const grepFilesTool: Tool = {
  name: "grep_files",
  description: "Search file contents using a regex pattern. Returns matching file paths and line numbers.",
  parameters: Type.Object({
    pattern: Type.String({ description: "Regex pattern to search for" }),
    path: Type.Optional(Type.String({ description: "Directory to search in (default: project root)" })),
    include: Type.Optional(Type.String({ description: "File glob filter (e.g. '*.ts', '*.{ts,tsx}')" })),
  }),
};

const runCommandTool: Tool = {
  name: "run_command",
  description: "Execute a shell command in the project directory. Use for mkdir, cp, mv, npm, git, and other operations. Returns stdout/stderr. Timeout: 30s.",
  parameters: Type.Object({
    command: Type.String({ description: "Shell command to execute" }),
    cwd: Type.Optional(Type.String({ description: "Working directory (default: project root)" })),
  }),
};

// ═══════════════════════════════════════════════════════
//  HTTP TOOLS (2) — network access for the orchestrator
// ═══════════════════════════════════════════════════════

const httpFetchTool: Tool = {
  name: "http_fetch",
  description: "Make an HTTP request to a URL. Supports all HTTP methods, custom headers, and request bodies. Returns status code, response headers, and body. Use for API calls, fetching web pages, or checking endpoints. SSRF-protected: internal/private network addresses are blocked.",
  parameters: Type.Object({
    url: Type.String({ description: "URL to fetch (must be http:// or https://)" }),
    method: Type.Optional(Type.Union([
      Type.Literal("GET"),
      Type.Literal("POST"),
      Type.Literal("PUT"),
      Type.Literal("DELETE"),
      Type.Literal("PATCH"),
      Type.Literal("HEAD"),
      Type.Literal("OPTIONS"),
    ], { description: "HTTP method (default: GET)" })),
    headers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Request headers as key-value pairs" })),
    body: Type.Optional(Type.String({ description: "Request body (for POST/PUT/PATCH). Use JSON string for JSON APIs." })),
    timeout: Type.Optional(Type.Number({ description: "Timeout in milliseconds (default: 30000)" })),
  }),
};

const httpDownloadTool: Tool = {
  name: "http_download",
  description: "Download a file from a URL and save it locally. Use for downloading assets, binaries, or data files. SSRF-protected: internal/private network addresses are blocked.",
  parameters: Type.Object({
    url: Type.String({ description: "URL to download from" }),
    path: Type.String({ description: "Local file path to save the downloaded content (relative to project root or absolute)" }),
    headers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Optional request headers" })),
  }),
};

// ═══════════════════════════════════════════════════════
//  WEB SEARCH TOOLS (Exa)
// ═══════════════════════════════════════════════════════

const searchWebTool: Tool = {
  name: "search_web",
  description: "Search the web using Exa's semantic search. Returns relevant pages with titles, URLs, and content summaries. Use natural language queries — Exa understands meaning, not just keywords. Requires EXA_API_KEY in vault (service: exa, key: key) or environment.",
  parameters: Type.Object({
    query: Type.String({ description: "Natural language search query" }),
    numResults: Type.Optional(Type.Number({ description: "Number of results (default: 5, max: 20)" })),
    includeDomains: Type.Optional(Type.Array(Type.String(), { description: "Only return results from these domains" })),
    category: Type.Optional(Type.String({ description: "Filter: company, research_paper, news, pdf, github, tweet, personal_site, linkedin_profile" })),
  }),
};

// ═══════════════════════════════════════════════════════
//  WHATSAPP TOOLS (2)
// ═══════════════════════════════════════════════════════

const whatsappSendTool: Tool = {
  name: "whatsapp_send",
  description: "Send a WhatsApp message to a contact. Resolves recipients by name, phone number, or JID. Requires a WhatsApp channel configured and connected.",
  parameters: Type.Object({
    to: Type.String({ description: "Recipient: phone number (with country code, no +), contact name, or JID (e.g. '393387172954', 'Marco', '393387172954@s.whatsapp.net')" }),
    text: Type.String({ description: "Message text to send" }),
  }),
};

const whatsappSendFileTool: Tool = {
  name: "whatsapp_send_file",
  description: "Send a WhatsApp file/media attachment from a local file path. Supports image, video, audio, and document messages. Requires a WhatsApp channel configured and connected.",
  parameters: Type.Object({
    to: Type.String({ description: "Recipient: phone number, contact name, or JID" }),
    path: Type.String({ description: "Local file path to send. Relative paths resolve from the agent workspace." }),
    caption: Type.Optional(Type.String({ description: "Optional caption" })),
    mediaKind: Type.Optional(Type.Union([
      Type.Literal("auto"),
      Type.Literal("image"),
      Type.Literal("video"),
      Type.Literal("audio"),
      Type.Literal("document"),
    ], { description: "Force media kind (default auto)" })),
    mimeType: Type.Optional(Type.String({ description: "Override MIME type" })),
    fileName: Type.Optional(Type.String({ description: "Override displayed filename" })),
    viewOnce: Type.Optional(Type.Boolean({ description: "Send supported media as view-once" })),
  }),
};

const whatsappReadTool: Tool = {
  name: "whatsapp_read",
  description: "Read WhatsApp messages. Defaults to hidden/local reads; set markRead=true only when the user explicitly wants WhatsApp read receipts.",
  parameters: Type.Object({
    action: Type.Union([
      Type.Literal("list_chats"),
      Type.Literal("read_chat"),
      Type.Literal("search"),
      Type.Literal("contacts"),
    ], { description: "Action: list_chats (recent conversations), read_chat (messages from a chat), search (search across all chats), contacts (list known contacts)" }),
    chatId: Type.Optional(Type.String({ description: "Chat phone/name/JID for read_chat (required for read_chat)" })),
    query: Type.Optional(Type.String({ description: "Search query (required for search)" })),
    limit: Type.Optional(Type.Number({ description: "Max results (default: 30)" })),
    markRead: Type.Optional(Type.Boolean({ description: "For read_chat only: send WhatsApp read receipts for returned inbound messages (default false)" })),
  }),
};

// ═══════════════════════════════════════════════════════
//  INK HUB TOOLS (5) — package registry
// ═══════════════════════════════════════════════════════

const inkSearchTool: Tool = {
  name: "ink_search",
  description: "Search the Ink Hub registry for available packages (playbooks, agents, companies). Queries the live API at polpo.sh. Use this when the user asks to find, search, or discover packages, templates, or reusable configs.",
  parameters: Type.Object({
    query: Type.Optional(Type.String({ description: "Search query to filter packages by name, description, or tags" })),
    type: Type.Optional(Type.String({ description: "Filter by package type: playbook, agent, or company" })),
  }),
};

const inkBrowseTool: Tool = {
  name: "ink_browse",
  description: "List packages currently installed in this project from the Ink registry. Shows source, type, name, and content hash for each installed package.",
  parameters: Type.Object({
    type: Type.Optional(Type.String({ description: "Filter by package type: playbook, agent, or company" })),
  }),
};

const inkAddTool: Tool = {
  name: "ink_add",
  description: `Install packages from an Ink registry source (GitHub repo). Clones the repo, discovers packages by convention (playbooks, agents, companies), validates them, and installs into the project config. The official registry is '${inkRegistry()}'.`,
  parameters: Type.Object({
    source: Type.String({ description: `Package source — GitHub owner/repo (e.g. '${inkRegistry()}') or a full GitHub URL` }),
    name: Type.Optional(Type.String({ description: "Install a specific package by name (e.g. 'devops-engineer'). If omitted, all packages from the source are installed." })),
  }),
};

const inkRemoveTool: Tool = {
  name: "ink_remove",
  description: "Remove an installed Ink registry source and its packages from the project. Playbooks are deleted, agents are removed from polpo.json. Use ink_browse to see what's installed.",
  parameters: Type.Object({
    source: Type.String({ description: `Package source to remove — GitHub owner/repo (e.g. '${inkRegistry()}')` }),
  }),
};

const inkUpdateTool: Tool = {
  name: "ink_update",
  description: "Update installed Ink packages by pulling the latest from their git repos. Re-discovers and re-installs packages, updating the lock file with new commit hashes. If no source is specified, all installed sources are updated.",
  parameters: Type.Object({
    source: Type.Optional(Type.String({ description: `Specific source to update (e.g. '${inkRegistry()}'). If omitted, all installed sources are updated.` })),
  }),
};

// ═══════════════════════════════════════════════════════
//  PHONE TOOLS (4) — VAPI-powered phone calls
// ═══════════════════════════════════════════════════════

const phoneCallTool: Tool = {
  name: "phone_call",
  description: "Make an outbound AI phone call. The AI assistant calls the number, follows your instructions, and returns a transcript and summary. Use for scheduling, follow-ups, surveys, notifications. WARNING: irreversible — it will actually call the phone number. Requires VAPI_API_KEY and VAPI_PHONE_NUMBER_ID in vault or environment.",
  parameters: Type.Object({
    number: Type.String({ description: "Phone number to call (E.164 format, e.g. '+14155551234' or '+393381234567')" }),
    instructions: Type.String({ description: "Natural language instructions for the AI assistant — what to say, what to ask, what to collect" }),
    firstMessage: Type.Optional(Type.String({ description: "First message the assistant says when call connects" })),
    customerName: Type.Optional(Type.String({ description: "Name of the person being called" })),
    maxDuration: Type.Optional(Type.Number({ description: "Maximum call duration in seconds (default: 600, max: 1800)" })),
    voice: Type.Optional(Type.String({ description: "Voice ID (e.g. '11labs:sarah')" })),
    record: Type.Optional(Type.Boolean({ description: "Record the call (default: true)" })),
    wait: Type.Optional(Type.Boolean({ description: "Wait for call to finish and return transcript (default: true)" })),
  }),
};

const phoneGetCallTool: Tool = {
  name: "phone_get_call",
  description: "Get details of a phone call including transcript, summary, recording URL, duration, and cost. Use to check the result of a call initiated with phone_call.",
  parameters: Type.Object({
    callId: Type.String({ description: "VAPI call ID" }),
  }),
};

const phoneListCallsTool: Tool = {
  name: "phone_list_calls",
  description: "List recent phone calls with status, duration, and summary.",
  parameters: Type.Object({
    limit: Type.Optional(Type.Number({ description: "Maximum number of calls (default: 10, max: 100)" })),
    status: Type.Optional(Type.String({ description: "Filter by status: queued, ringing, in-progress, ended" })),
  }),
};

const phoneHangupTool: Tool = {
  name: "phone_hangup",
  description: "Terminate an active phone call immediately. WARNING: irreversible.",
  parameters: Type.Object({
    callId: Type.String({ description: "VAPI call ID to terminate" }),
  }),
};

const phoneSetupInboundTool: Tool = {
  name: "phone_setup_inbound",
  description: "Configure the AI assistant that answers incoming phone calls. Creates a persistent assistant and assigns it to your VAPI phone number. After setup, any call to your number is answered by AI. Call again to update the instructions.",
  parameters: Type.Object({
    instructions: Type.String({ description: "System prompt for the inbound assistant — how to greet callers, what to ask, how to handle scenarios" }),
    firstMessage: Type.Optional(Type.String({ description: "First message when answering (e.g. 'Hello, thank you for calling.')" })),
    voice: Type.Optional(Type.String({ description: "Voice ID (e.g. '11labs:sarah')" })),
    maxDuration: Type.Optional(Type.Number({ description: "Max call duration in seconds (default: 600)" })),
    record: Type.Optional(Type.Boolean({ description: "Record inbound calls (default: true)" })),
    name: Type.Optional(Type.String({ description: "Name for the assistant (default: 'Polpo Inbound Assistant')" })),
  }),
};

const phoneGetInboundConfigTool: Tool = {
  name: "phone_get_inbound_config",
  description: "Get the current inbound call configuration — shows the assigned assistant, voice, instructions, and settings.",
  parameters: Type.Object({}),
};

const phoneDisableInboundTool: Tool = {
  name: "phone_disable_inbound",
  description: "Disable the AI assistant for incoming calls. Calls will no longer be answered. The assistant is deleted. WARNING: irreversible.",
  parameters: Type.Object({}),
};

// ═══════════════════════════════════════════════════════
//  CLIENT-SIDE TOOLS (executed on the user's browser, not the server)
// ═══════════════════════════════════════════════════════

export const openFileTool: Tool = {
  name: "open_file",
  description: `Open a file for the user in an inline preview dialog, without navigating away.
Use this when the user says "open the file", "show me the file", "let me see it", etc.
The file is read from disk and rendered in a fullscreen-capable dialog (code with syntax
highlighting, images, PDFs, HTML, markdown — same as the file browser preview).
Prefer this over navigate_to with target="files" when the user wants to SEE the file content without leaving the chat.`,
  parameters: Type.Object({
    path: Type.String({ description: "File path relative to project root (e.g. 'output/report.pdf', 'src/index.ts', 'templates/email.html')" }),
  }),
};

export const navigateToTool: Tool = {
  name: "navigate_to",
  description: `Navigate the user's UI to any page in the dashboard.
Use this when the user asks to see a specific section or detail page, e.g. "show me the dashboard",
"go to the agents page", "open mission X", "show me agent coder".
This is a client-side navigation — the user stays in the app.

Available targets:
- "dashboard" — Main dashboard overview
- "tasks" — Task list / kanban board
- "task" — Specific task detail (requires id)
- "missions" — Mission list
- "mission" — Specific mission detail (requires id)
- "agents" — Agent list
- "agent" — Specific agent detail (requires name)
- "skills" — Skills page
- "skill" — Specific skill detail (requires name)
- "files" — File browser (optional path to navigate to a directory, optional highlight to select a file)
- "activity" — Activity / event log
- "chat" — Chat page
- "memory" — Memory page
- "notifications" — Notifications page
- "approvals" — Approvals page
- "playbooks" — Playbooks page
- "config" — Configuration / settings page
- "apps" — Internal app registry
- "app" — Specific registered app (requires id)
- "app_preview" — App Preview page (optional url selects a running app/service)
- "data" — Data sources and query explorer
- "storage" — Storage buckets (S3/R2) and their mount status
- "artifacts" / "artifact" — Artifacts (documents, dashboards, designs, diagrams) or a specific one (id)
- "views" / "view" — Former data views (deprecated: now artifacts of type view)

Examples:
- navigate_to({ target: "dashboard" })
- navigate_to({ target: "mission", id: "abc123" })
- navigate_to({ target: "agent", name: "coder" })
- navigate_to({ target: "files", path: "src/", highlight: "index.ts" })
- navigate_to({ target: "app_preview", url: "https://machine.example.ts.net:3020/" })
- navigate_to({ target: "artifact", id: "art_xyz" })
- navigate_to({ target: "task", id: "task-xyz" })`,
  parameters: Type.Object({
    target: Type.String({ description: "Page target: dashboard, tasks, task, missions, mission, agents, agent, skills, skill, files, apps, app, app_preview, data, storage, artifacts, artifact, views, view, brain, activity, chat, memory, notifications, approvals, playbooks, config" }),
    id: Type.Optional(Type.String({ description: "Entity ID for detail pages (task, mission)" })),
    name: Type.Optional(Type.String({ description: "Entity name for detail pages (agent, skill)" })),
    path: Type.Optional(Type.String({ description: "Directory path for files target" })),
    highlight: Type.Optional(Type.String({ description: "File to highlight/select for files target" })),
    url: Type.Optional(Type.String({ description: "Public preview URL when target is app_preview. Obtain it from list_app_previews instead of guessing ports." })),
  }),
};

export const openTabTool: Tool = {
  name: "open_tab",
  description: `Open a URL in a new browser tab on the user's device.
Use this when the user asks to open a link, website, documentation page, PR, issue, deploy URL, etc.
Examples: "open the GitHub repo", "apri la PR", "open localhost:3000", "show me the docs".
This is a client-side action — calls window.open() in the user's browser.`,
  parameters: Type.Object({
    url: Type.String({ description: "The full URL to open (e.g. 'https://github.com/org/repo', 'http://localhost:3000')" }),
    label: Type.Optional(Type.String({ description: "Human-readable label for the tab (e.g. 'GitHub PR #42')" })),
  }),
};

const designThemeParameters = Type.Object({
  primary: Type.String({ description: "Primary color as 6-digit hex, e.g. #2563eb" }),
  secondary: Type.String({ description: "Secondary/accent color as 6-digit hex, e.g. #f1f5f9" }),
  text: Type.String({ description: "Main text color as 6-digit hex, e.g. #0f172a" }),
  radius: Type.Number({ description: "Roundedness in pixels, 0-24" }),
  fontFamily: Type.String({ description: "CSS font-family stack. Supports any installed or loaded browser font." }),
});

const setDesignTool: Tool = {
  name: "set_design",
  description: `Propose UI appearance overrides on the user's device.
Use this when the user asks to change the app design, colors, typography, or roundness.
This is a client-side action: the UI shows a preview and the user must confirm before applying it.

Supported properties:
- enabled: turn appearance overrides on/off. Use true when setting any override, false to restore the selected palette.
- light: complete light-mode override object.
- dark: complete dark-mode override object.

Each light/dark object must include every supported override field:
- primary: main brand/action color as a 6-digit hex value, e.g. "#2563eb".
- secondary: secondary/accent surface color as a 6-digit hex value.
- text: main text color as a 6-digit hex value.
- radius: roundedness in pixels, 0-24.
- fontFamily: any valid CSS font-family stack, e.g. '"Inter", ui-sans-serif, system-ui, sans-serif'.

Examples:
- set_design({ enabled: true, light: { primary: "#7c3aed", secondary: "#f4f4f5", text: "#18181b", radius: 12, fontFamily: '"Inter", ui-sans-serif, system-ui, sans-serif' }, dark: { primary: "#a78bfa", secondary: "#27272a", text: "#fafafa", radius: 12, fontFamily: '"Inter", ui-sans-serif, system-ui, sans-serif' } })
- set_design({ enabled: false })`,
  parameters: Type.Object({
    enabled: Type.Optional(Type.Boolean({ description: "Enable or disable appearance overrides. Defaults to true when any override property is provided." })),
    light: Type.Optional(designThemeParameters),
    dark: Type.Optional(designThemeParameters),
    primary: Type.Optional(Type.String({ description: "Legacy fallback: primary color as 6-digit hex, applied to both modes when light/dark are omitted." })),
    secondary: Type.Optional(Type.String({ description: "Legacy fallback: secondary/accent color as 6-digit hex, applied to both modes when light/dark are omitted." })),
    text: Type.Optional(Type.String({ description: "Legacy fallback: main text color as 6-digit hex, applied to both modes when light/dark are omitted." })),
    radius: Type.Optional(Type.Number({ description: "Legacy fallback: roundedness in pixels, 0-24, applied to both modes when light/dark are omitted." })),
    fontFamily: Type.Optional(Type.String({ description: "Legacy fallback: CSS font-family stack, applied to both modes when light/dark are omitted." })),
  }),
};

// ═══════════════════════════════════════════════════════
//  INTERACTIVE TOOLS
// ═══════════════════════════════════════════════════════

export const askUserTool: Tool = {
  name: "ask_user",
  description: `Ask the user clarifying questions when something is ambiguous or you need preferences.
Each question has pre-populated options the user can pick from, plus a free-text custom input.
Use this ONLY when you genuinely need information to proceed — do NOT ask obvious questions.
The user can select from options or type a custom answer. Supports single and multiple selection.
After receiving answers, continue with the task using the clarified information.`,
  parameters: Type.Object({
    questions: Type.Array(Type.Object({
      id: Type.String({ description: "Unique question key (e.g. 'deploy-target', 'notification-channel')" }),
      question: Type.String({ description: "The full question text" }),
      header: Type.Optional(Type.String({ description: "Short label for compact display (max 30 chars)" })),
      options: Type.Array(Type.Object({
        label: Type.String({ description: "Option display text (1-5 words, concise)" }),
        description: Type.Optional(Type.String({ description: "Extra context explaining this option" })),
      }), { minItems: 2, description: "Pre-built selectable options. A 'Type your own answer' custom input is added automatically — do NOT include catch-all options like 'Other'." }),
      multiple: Type.Optional(Type.Boolean({ description: "Allow selecting multiple options (default: false)" })),
      custom: Type.Optional(Type.Boolean({ description: "Show custom text input (default: true). Set to false for strict choice-only questions." })),
    }), { minItems: 1, maxItems: 5, description: "Questions to ask the user" }),
  }),
};

export const renderWidgetTool: Tool = {
  name: "render_widget",
  description: `Render an interactive HTML widget inline as a card in the user's chat. Use ONLY when the visual/interactive form delivers genuinely more value than markdown.

✅ USE WHEN
• The user explicitly asks for a chart, graph, simulation, interactive demo, animated diagram, what-if calculator, force-directed graph, timeline
• A concept truly needs interaction or visual layout to land at a glance

❌ DO NOT USE WHEN markdown already covers it
• Tabular data → use a markdown table
• Code → use a fenced code block
• Static image / lists / headings → markdown
• 'Just show the result' → plain text

The user pays for tokens and screen space. Default to markdown. Only reach for the widget when there's clear added value.`,
  parameters: Type.Object({
    html: Type.String({ description: "Self-contained HTML (with embedded <style> and <script>). Max ~8KB. NO external resources (no <link>, no <script src=...>, no http(s) images). Inherits theme via prefers-color-scheme. Will be rendered inside a sandboxed iframe (sandbox=\"allow-scripts\"). The iframe auto-sizes to your content height via postMessage — design accordingly. Always full-width of the chat bubble." }),
    title: Type.Optional(Type.String({ description: "Short title shown in the card header. Ignored if chrome=false." })),
    description: Type.Optional(Type.String({ description: "Brief alt text for accessibility / search" })),
    chrome: Type.Optional(Type.Boolean({ description: "Show card chrome (border + header). Default true. Set false for free-form / shaped widgets that should sit directly on the chat canvas (e.g. a circular clock, a custom-shaped diagram)." })),
    stream: Type.Optional(Type.Boolean({ description: "Opt-in chunk-by-chunk live preview. Default false (atomic — widget appears only when the HTML is fully composed). Set true ONLY when the HTML is large/complex enough that watching it materialise has value (e.g. ASCII-art diagrams that build up shape, animations whose first frames are themselves interesting). For small/instant widgets leave it off — the live preview costs an iframe rebuild every ~1s and is overkill." })),
  }),
};

/** Maximum HTML payload size for render_widget (bytes). */
export const RENDER_WIDGET_MAX_HTML_BYTES = 8192;

/** Patterns that indicate disallowed external resources / nested iframes inside widget HTML. */
const RENDER_WIDGET_FORBIDDEN_PATTERNS: RegExp[] = [
  /<script[^>]+\bsrc\s*=/i,
  /<link[^>]+\bhref\s*=\s*["']?https?:/i,
  /<img[^>]+\bsrc\s*=\s*["']?https?:/i,
  /<iframe/i,
];

/**
 * Validate render_widget tool arguments.
 * Returns null on success, or an error message string suitable for returning to the LLM as the tool result.
 *
 * The caller (the streaming/non-streaming completions loop) should:
 * - On null: emit the widget_render interactive intercept and return a tool result of
 *   "Widget rendered to the user. Continue with prose only if necessary."
 * - On non-null: skip the emit and feed the returned string back to the model as the tool result.
 */
export function validateRenderWidgetArgs(args: Record<string, unknown>): string | null {
  const html = typeof args.html === "string" ? args.html : "";
  if (!html) {
    return "Error: render_widget requires a non-empty 'html' string argument.";
  }
  // Use byte length (UTF-8) — generous: code points outside ASCII count more.
  const byteLen = Buffer.byteLength(html, "utf8");
  if (byteLen > RENDER_WIDGET_MAX_HTML_BYTES) {
    return "Error: Widget HTML exceeds 8KB. Trim it (remove comments, minify CSS, simplify SVG paths) and retry.";
  }
  for (const pat of RENDER_WIDGET_FORBIDDEN_PATTERNS) {
    if (pat.test(html)) {
      return "Error: Widget HTML must be self-contained: no external scripts/links/images, no nested iframes.";
    }
  }
  // height removed from tool params — il widget auto-sizes sempre via
  // postMessage. Lasciamo passare anche se il modello dovesse ancora
  // includerlo per qualche reason (vecchio prompt cached): viene
  // semplicemente ignorato lato client.
  return null;
}

// ═══════════════════════════════════════════════════════
//  TOOL COLLECTIONS
// ═══════════════════════════════════════════════════════

export const READ_TOOLS = new Set([
  "get_status", "list_app_previews", "list_apps", "get_app", "list_tasks", "get_task", "list_missions", "get_mission",
  "list_agents", "get_team", "get_memory", "get_config",
  "list_approvals", "list_checkpoints", "list_delays", "get_logs",
  // Read-only listing tools
  "list_schedules", "list_checks", "list_chats", "browser_profiles", "egress_status", "computers_list", "list_models", "get_agent_learning", "get_agent_drive", "list_notification_rules", "list_watchers", "wait_for_task",
  // Skills (read-only)
  "list_orchestrator_skills", "list_agent_skills", "search_skills", "get_skill",
  // Playbooks (read-only)
  "list_playbooks", "get_playbook",
  // File System (read-only)
  "read_file", "list_directory", "grep_files",
  // HTTP (read-only)
  "http_fetch",
  // Search (read-only)
  "search_web",
  // WhatsApp (read-only)
  "whatsapp_read",
  // Structured data
  "data_list_sources", "data_test_source", "data_describe", "data_query", "data_sql", "data_list_views", "data_get_view",
  // Artifacts
  "artifact_get", "artifact_list",
  // Company Brain
  "brain_stats", "brain_search", "brain_get_entity", "brain_get_context", "brain_list_runs",
  // Storage (buckets)
  "storage_list_entries", "storage_list", "storage_read", "storage_presign",
  // Connectors
  "connectors_list",
]);

export const WRITE_TOOLS = new Set([
  // Task
  "create_task", "update_task", "delete_task", "delete_tasks",
  "retry_task", "send_task_direction", "kill_task", "pause_task", "resume_task", "reassess_task", "force_fail_task",
  // Mission
  "create_mission", "update_mission", "execute_mission", "resume_mission", "abort_mission", "delete_mission",
  // Team
  "add_agent", "remove_agent", "update_agent", "rename_team", "add_team", "remove_team",
  // Vault & Identity
  "set_vault_entry", "request_vault_entry", "update_vault_credentials", "remove_vault_entry", "share_vault_entry", "generate_vault_login", "set_identity",
  // Approvals & Checkpoints
  "approve_request", "reject_request", "resume_checkpoint",
  // Scheduling
  "create_schedule", "delete_schedule", "update_schedule",
  // Voice replies
  "set_voice_replies",
  // Agent learning
  "review_agent_learning", "revert_agent_learning", "reflect_agent", "confirm_check",
  // Conversation checks
  "schedule_check", "cancel_check", "send_message",
  // Browser profiles (deleting one signs its agents out)
  "browser_profile_clear",
  // Artifacts
  "artifact_create", "artifact_update", "artifact_from_file", "artifact_delete",
  "artifact_upload_prepare", "artifact_upload_finalize",
  // Notification rules
  "add_notification_rule", "remove_notification_rule", "send_notification",
  // Task watchers
  "watch_task", "remove_watcher",
  // Config & Self
  "reload_config", "update_instance_branding", "save_memory", "append_memory", "update_memory", "append_system_context",
  // Skills (write)
  "create_orchestrator_skill", "update_orchestrator_skill", "remove_orchestrator_skill",
  "install_orchestrator_skill", "create_agent_skill", "install_agent_skill", "remove_agent_skill",
  "tag_skill",
  // Playbooks (write)
  "create_playbook", "instantiate_playbook", "run_playbook", "delete_playbook",
  // File System (write)
  "write_file", "edit_file", "run_command",
  // HTTP (write — downloads files to disk)
  "http_download",
  // WhatsApp (write — sends messages)
  "whatsapp_send",
  // Ink Hub (write — modifies project config)
  "ink_add", "ink_remove", "ink_update",
  // Phone (write — makes/terminates calls, configures inbound)
  "phone_call", "phone_hangup", "phone_setup_inbound", "phone_disable_inbound",
  // App runtime
  "register_app", "update_app_registry", "tag_app", "remove_app_registry",
  "configure_app_service", "configure_app_deployment", "configure_app_domain",
  "control_app", "control_app_service", "run_app_deployment", "capture_app_screenshot",
  // Structured data
  "data_register_source", "data_update_source", "data_delete_source", "data_set_source_grant",
  "data_mutate", "data_transaction", "data_create_view", "data_update_view", "data_delete_view",
  // Company Brain
  "brain_upsert_entity", "brain_upsert_relation", "brain_upsert_claim", "brain_ingest_data_source",
  "brain_enrich_text", "brain_merge_entities", "brain_set_grant",
  // Storage (buckets)
  "storage_mount", "storage_unmount", "storage_write", "storage_delete",
  // Connectors
  "connector_connect", "connector_update_access", "connector_remove",
]);

// Tools Polpo runs from the MCP server (polpo-mcp-bridge.ts): read or write as their MCP annotations say
for (const { name } of BRIDGED_TOOLS) (bridgedReadOnly(name) ? READ_TOOLS : WRITE_TOOLS).add(name);

/** Tools that pause the conversation to collect user input / show a preview. */
// render_widget NON è interactive: è un tool "fire-and-display" che
// emette un chunk widget_render durante l'esecuzione, NON ferma il turn,
// e può essere chiamato N volte nello stesso turno (multiple widgets
// inline). Gli interactive bloccano il turn aspettando input utente.
export const INTERACTIVE_TOOLS = new Set(["ask_user", "create_mission", "set_vault_entry", "request_vault_entry", "open_file", "navigate_to", "open_tab", "set_design"]);
export const CLIENT_SIDE_CHAT_TOOLS: Tool[] = [openFileTool, navigateToTool, openTabTool];
export const CLIENT_SIDE_CHAT_TOOL_NAMES = new Set(CLIENT_SIDE_CHAT_TOOLS.map((tool) => tool.name));

/** Server-side tool that renames the current chat session. Available to
 *  every agent (orchestrator + agent-direct) — the intercept in
 *  completions.ts resolves the sessionId from the X-Session-Id header,
 *  calls `sessionStore.renameSession`, and emits a `session_title`
 *  SSE chunk so the sidebar refreshes in real time. The tool is sticky:
 *  agents may call it any time but should ONLY do so on the first turn
 *  of a new session or when the user explicitly asks for a rename.
 *  The system prompt is augmented on first-turn to force the call. */
export const setSessionTitleTool: Tool = {
  name: "set_session_title",
  description:
    "Rename the current chat session with a short, meaningful title (≤50 characters) that summarises what the user is asking. " +
    "MUST be called once at the very beginning of a new session — the system prompt will remind you on the first turn. " +
    "On later turns, call it ONLY when the user explicitly asks to rename the conversation. " +
    "Do not include emojis or quotes; use plain Title Case.",
  parameters: Type.Object({
    title: Type.String({ minLength: 1, maxLength: 80, description: "New title for the session — short and descriptive (≤50 chars recommended)." }),
  }),
};

/** Server-side tool that keeps the conversation's thread state (goal, topics, facts): applied by
 *  the intercept in completions.ts, like set_session_title (docs/autonomy.md §8). */
export const threadUpdateTool: Tool = {
  name: "thread_update",
  description: THREAD_UPDATE_DESCRIPTION,
  parameters: Type.Unsafe<Record<string, unknown>>(THREAD_UPDATE_PARAMETERS as any),
};

/**
 * Side-effect tools that ship a real-world message (WhatsApp / email)
 * the moment they execute. In CHAT mode we gate them behind an
 * approval preview (Invia / Refine / Annulla) — exactly like
 * `create_mission`. The TASK runner is unaffected: tasks are agentic and
 * the user already authorised them upstream when the task was created.
 *
 * The actual gate lives in `resolveAgentTools` (src/server/app.ts) and in
 * the orchestrator path (src/server/app.ts:resolveOrchestratorContext).
 * The intercept emits `whatsapp_preview` / `email_preview` chunks; the
 * UI then calls REST endpoints to perform the send after explicit user
 * confirmation.
 */
export { SIDE_EFFECT_GATED_TOOLS };

export function isSideEffectGated(toolName: string): boolean {
  return SIDE_EFFECT_GATED_TOOLS.has(toolName);
}

export function isInteractive(toolName: string): boolean {
  return INTERACTIVE_TOOLS.has(toolName) || SIDE_EFFECT_GATED_TOOLS.has(toolName);
}

export function isClientSideChatTool(toolName: string): boolean {
  return CLIENT_SIDE_CHAT_TOOL_NAMES.has(toolName);
}

export const ALL_ORCHESTRATOR_TOOLS: Tool[] = [
  // Read
  getStatusTool, listAppPreviewsTool, listAppsTool, getAppTool, listTasksTool, getTaskTool, listMissionsTool, getMissionTool,
  listAgentsTool, getTeamsTool, getMemoryTool, getConfigTool,
  listApprovalsTool, listCheckpointsTool, listDelaysTool, getLogsTool,
  listSchedulesTool, listNotificationRulesTool, listWatchersTool,
  // Task (9)
  createTaskTool, updateTaskTool, deleteTaskTool, deleteTasksTool,
  retryTaskTool, sendTaskDirectionTool, killTaskTool, pauseTaskTool, resumeTaskTool, reassessTaskTool, forceFailTaskTool,
  // Mission (6 + 14 atomic)
  createMissionTool, updateMissionTool, executeMissionTool, resumeMissionTool, abortMissionTool, deleteMissionTool,
  addMissionTaskTool, updateMissionTaskTool, removeMissionTaskTool, reorderMissionTasksTool,
  addMissionCheckpointTool, updateMissionCheckpointTool, removeMissionCheckpointTool,
  addMissionDelayTool, updateMissionDelayTool, removeMissionDelayTool,
  addMissionQualityGateTool, updateMissionQualityGateTool, removeMissionQualityGateTool,
  addMissionTeamMemberTool, updateMissionTeamMemberTool, removeMissionTeamMemberTool,
  updateMissionNotificationsTool,
  // Team (7)
  listTeamsTool, addAgentTool, removeAgentTool, updateAgentTool, renameTeamTool, addTeamTool, removeTeamTool, sandboxStatusTool,
  // Vault (5)
  setVaultEntryTool, orchestratorRequestVaultEntryTool, updateVaultCredentialsTool, removeVaultEntryTool, listVaultTool, shareVaultEntryTool, generateVaultLoginTool, cardSpendingTool,
  // Identity (2)
  setIdentityTool, getIdentityTool,
  // Approvals & Checkpoints (3)
  approveRequestTool, rejectRequestTool, resumeCheckpointTool,
  // Scheduling (3 write + 1 read above)
  createScheduleTool, deleteScheduleTool, updateScheduleTool,
  // Voice replies
  setVoiceRepliesTool,
  // Conversation checks
  scheduleCheckTool, listChecksTool, cancelCheckTool, confirmCheckTool, listChatsTool, sendMessageTool,
  // Browser profiles and egress
  browserProfilesTool, browserProfileLoginTool, browserProfileClearTool, egressStatusTool,
  // Computers (persistent machines)
  computersListTool, computerCreateTool, computerAssignTool, computerStartTool, computerStopTool,
  // Talking to agents during the chat
  askAgentTool, messageAgentTool,
  // Primary bot check-ins
  setCheckInsTool,
  // Model catalog
  listModelsTool,
  // Agent learning
  getAgentLearningTool, reviewAgentLearningTool, revertAgentLearningTool, getAgentDriveTool, reflectAgentTool,
  // Notification rules (2 write + 1 read above + 1 direct send)
  addNotificationRuleTool, removeNotificationRuleTool, sendNotificationTool,
  // Task watchers (2 write + 2 read above)
  watchTaskTool, waitForTaskTool, removeWatcherTool,
  // Config & Self
  reloadConfigTool, updateInstanceBrandingTool, saveMemoryTool, appendMemoryTool, updateMemoryTool, appendSystemContextTool,
  // Skills (10)
  listOrchestratorSkillsTool, createOrchestratorSkillTool, updateOrchestratorSkillTool,
  removeOrchestratorSkillTool, installOrchestratorSkillTool,
  listAgentSkillsTool, createAgentSkillTool, installAgentSkillTool, removeAgentSkillTool,
  searchSkillsTool, getSkillTool, tagSkillTool,
  // Playbooks (6)
  listPlaybooksTool, getPlaybookTool, createPlaybookTool, instantiatePlaybookTool, runPlaybookTool, deletePlaybookTool,
  // File System (6)
  readFileTool, writeFileTool, editFileTool, listDirectoryTool, grepFilesTool, runCommandTool,
  // HTTP (2)
  httpFetchTool, httpDownloadTool,
  // Search (1)
  searchWebTool,
  // Ink Hub (5)
  inkSearchTool, inkBrowseTool, inkAddTool, inkRemoveTool, inkUpdateTool,
  // Phone (7)
  phoneCallTool, phoneGetCallTool, phoneListCallsTool, phoneHangupTool,
  phoneSetupInboundTool, phoneGetInboundConfigTool, phoneDisableInboundTool,
  // App registry + runtime
  registerAppTool, updateAppRegistryTool, tagAppTool, removeAppRegistryTool,
  configureAppServiceTool, configureAppDeploymentTool, configureAppDomainTool,
  controlAppTool, controlAppServiceTool, runAppDeploymentTool, captureAppScreenshotTool,
  // Structured data + generated views
  ...DATA_ORCHESTRATOR_TOOLS,
  ...ARTIFACT_TOOLS,
  // Evidence-grounded semantic company graph
  ...BRAIN_ORCHESTRATOR_TOOLS,
  // Storage: S3/R2 buckets (host-side; admin + object tools)
  ...STORAGE_ORCHESTRATOR_TOOLS,
  // Connectors (MCP): managing them; their own tools are added per chat (access.polpo)
  ...CONNECTOR_TOOLS,
  // What the MCP server (and the dashboard) can do, run in process: harnesses, computers, connectors, channels,
  // appearance, settings, members and MCP access, sync, rooms, chats, setup links for secrets... (polpo-mcp-bridge.ts)
  ...bridgedTools(),
  // WhatsApp (3)
  whatsappSendTool, whatsappSendFileTool, whatsappReadTool,
  // Interactive (2)
  askUserTool, renderWidgetTool,
  // Client-side (4)
  openFileTool, navigateToTool, openTabTool, setDesignTool,
  // Session meta (2)
  setSessionTitleTool, threadUpdateTool,
  // Browser (7) — wired to agent-browser CLI, session="orchestrator",
  // viewable live in the Agent Live tab.
  ...ALL_ORCHESTRATOR_BROWSER_TOOLS,
];

/** Tool action labels for the approval prompt title. */
const TOOL_LABELS: Record<string, string> = {
  artifact_create: "Create Artifact",
  artifact_update: "Update Artifact",
  artifact_from_file: "Publish Artifact From File",
  artifact_get: "Read Artifact",
  artifact_list: "List Artifacts",
  artifact_delete: "Delete Artifact",
  create_task: "Create Task",
  update_task: "Update Task",
  delete_task: "Delete Task",
  delete_tasks: "Delete Tasks",
  retry_task: "Retry Task",
  send_task_direction: "Direct Task",
  kill_task: "Kill Task",
  pause_task: "Pause Task",
  resume_task: "Resume Task",
  reassess_task: "Reassess Task",
  force_fail_task: "Force Fail Task",
  register_app: "Register App",
  update_app_registry: "Update App",
  tag_app: "Tag App",
  remove_app_registry: "Remove App",
  configure_app_service: "Configure App Service",
  configure_app_deployment: "Configure App Deployment",
  configure_app_domain: "Configure App Domain",
  control_app: "Control App",
  control_app_service: "Control App Service",
  run_app_deployment: "Run App Deployment",
  capture_app_screenshot: "Capture App Cover",
  data_list_sources: "List Data Sources",
  data_register_source: "Register Data Source",
  data_update_source: "Update Data Source",
  data_delete_source: "Remove Data Source",
  data_test_source: "Test Data Source",
  data_set_source_grant: "Set Data Access",
  data_describe: "Describe Data Source",
  data_query: "Query Data",
  data_sql: "Run Read-only SQL",
  data_mutate: "Change Source Data",
  data_transaction: "Run Data Transaction",
  data_list_views: "List Data Views",
  data_get_view: "Get Data View",
  data_create_view: "Create Data View",
  data_update_view: "Update Data View",
  data_delete_view: "Delete Data View",
  storage_list_entries: "List Storage",
  storage_mount: "Mount Storage",
  connectors_list: "Connectors",
  connector_add: "Add Connector",
  connector_connect: "Connect Connector",
  connector_update_access: "Connector Access",
  connector_remove: "Remove Connector",
  storage_unmount: "Unmount Storage",
  storage_list: "List Storage Files",
  storage_read: "Read Storage File",
  storage_write: "Write Storage File",
  storage_delete: "Delete Storage File",
  storage_presign: "Create Download Link",
  brain_stats: "Inspect Company Brain",
  brain_search: "Search Company Brain",
  brain_get_entity: "Get Brain Entity",
  brain_get_context: "Get Semantic Context",
  brain_list_runs: "List Brain Runs",
  brain_upsert_entity: "Update Brain Entity",
  brain_upsert_relation: "Update Brain Relation",
  brain_upsert_claim: "Update Brain Claim",
  brain_ingest_data_source: "Ingest Data into Brain",
  brain_enrich_text: "Enrich Company Brain",
  brain_merge_entities: "Merge Brain Entities",
  brain_set_grant: "Set Brain Access",
  create_mission: "Create Mission",
  update_mission: "Update Mission",
  execute_mission: "Execute Mission",
  resume_mission: "Resume Mission",
  abort_mission: "Abort Mission",
  delete_mission: "Delete Mission",
  add_mission_task: "Add Mission Task",
  update_mission_task: "Update Mission Task",
  remove_mission_task: "Remove Mission Task",
  reorder_mission_tasks: "Reorder Mission Tasks",
  add_mission_checkpoint: "Add Mission Checkpoint",
  update_mission_checkpoint: "Update Mission Checkpoint",
  remove_mission_checkpoint: "Remove Mission Checkpoint",
  add_mission_quality_gate: "Add Mission Quality Gate",
  update_mission_quality_gate: "Update Mission Quality Gate",
  remove_mission_quality_gate: "Remove Mission Quality Gate",
  add_mission_team_member: "Add Mission Team Member",
  update_mission_team_member: "Update Mission Team Member",
  remove_mission_team_member: "Remove Mission Team Member",
  update_mission_notifications: "Update Mission Notifications",
  add_agent: "Add Agent",
  remove_agent: "Remove Agent",
  update_agent: "Update Agent",
  rename_team: "Rename Team",
  add_team: "Add Team",
  remove_team: "Remove Team",
  set_vault_entry: "Set Vault Entry",
  update_vault_credentials: "Update Vault Credentials",
  remove_vault_entry: "Remove Vault Entry",
  share_vault_entry: "Share Vault Entry",
  generate_vault_login: "Generate Vault Login",
  card_spending: "Card Spending",
  set_identity: "Set Agent Identity",
  approve_request: "Approve Request",
  reject_request: "Reject Request",
  resume_checkpoint: "Resume Checkpoint",
  // Scheduling
  create_schedule: "Create Schedule",
  delete_schedule: "Delete Schedule",
  update_schedule: "Update Schedule",
  set_voice_replies: "Set Voice Replies",
  schedule_check: "Schedule Check",
  list_checks: "List Checks",
  cancel_check: "Cancel Check",
  list_chats: "List Chats",
  send_message: "Send Message",
  browser_profiles: "Browser Profiles",
  ask_agent: "Ask Agent",
  message_agent: "Message Agent",
  egress_status: "Egress Status",
  computers_list: "Computers",
  computer_create: "Create Computer",
  computer_assign: "Assign Computer",
  computer_start: "Start Computer",
  computer_stop: "Stop Computer",
  set_check_ins: "Check-ins",
  browser_profile_login: "Browser Profile Login",
  browser_profile_clear: "Clear Browser Profile",
  list_models: "List Models",
  get_agent_learning: "Agent Learning",
  review_agent_learning: "Review Agent Learning",
  revert_agent_learning: "Revert Agent Learning",
  get_agent_drive: "Agent Drive",
  reflect_agent: "Reflect Agent",
  confirm_check: "Confirm Check",
  // Notification rules
  add_notification_rule: "Add Notification Rule",
  remove_notification_rule: "Remove Notification Rule",
  send_notification: "Send Notification",
  // Task watchers
  watch_task: "Watch Task",
  wait_for_task: "Wait for Task",
  remove_watcher: "Remove Watcher",
  // Config & Self
  reload_config: "Reload Config",
  update_instance_branding: "Update Instance Branding",
  save_memory: "Save Memory",
  append_memory: "Append Memory",
  update_memory: "Update Memory",
  append_system_context: "Remember",
  // Skills
  create_orchestrator_skill: "Create Orchestrator Skill",
  update_orchestrator_skill: "Update Orchestrator Skill",
  remove_orchestrator_skill: "Remove Orchestrator Skill",
  install_orchestrator_skill: "Install Orchestrator Skill",
  create_agent_skill: "Create Agent Skill",
  install_agent_skill: "Install Agent Skill",
  remove_agent_skill: "Remove Agent Skill",
  // Playbooks
  create_playbook: "Create Playbook",
  instantiate_playbook: "Instantiate Playbook",
  run_playbook: "Run Playbook",
  delete_playbook: "Delete Playbook",
  // File System
  write_file: "Write File",
  edit_file: "Edit File",
  run_command: "Run Command",
  // HTTP
  http_fetch: "HTTP Fetch",
  http_download: "HTTP Download",
  // WhatsApp
  whatsapp_send: "WhatsApp Send",
  whatsapp_read: "WhatsApp Read",
  // Client-side
  open_tab: "Open Tab",
  set_design: "Set Design",
  set_session_title: "Set Session Title",
  thread_update: "Update Thread State",
  render_widget: "Render Widget",
  // Ink Hub
  ink_search: "Search Ink Hub",
  ink_browse: "Browse Installed Packages",
  ink_add: "Install Ink Package",
  ink_remove: "Remove Ink Package",
  ink_update: "Update Ink Packages",
  // Phone
  phone_call: "Phone Call",
  phone_get_call: "Get Call Details",
  phone_list_calls: "List Calls",
  phone_hangup: "Hang Up Call",
  phone_setup_inbound: "Setup Inbound Calls",
  phone_get_inbound_config: "Get Inbound Config",
  phone_disable_inbound: "Disable Inbound Calls",
};

// ═══════════════════════════════════════════════════════
//  AGENT RESOLUTION HELPER
// ═══════════════════════════════════════════════════════

/**
 * Resolve an agent by name or displayName.
 *
 * Resolution order:
 * 1. Exact match on `agent.name`
 * 2. Case-insensitive match on `agent.name`
 * 3. Case-insensitive match on `agent.identity.displayName`
 *
 * Returns the AgentConfig if found, or undefined.
 */
function resolveAgent(agents: AgentConfig[], query: string): AgentConfig | undefined {
  // 1. Exact match on name
  const exact = agents.find(a => a.name === query);
  if (exact) return exact;

  // 2. Case-insensitive match on name
  const lower = query.toLowerCase();
  const ciName = agents.find(a => a.name.toLowerCase() === lower);
  if (ciName) return ciName;

  // 3. Case-insensitive match on displayName
  const ciDisplay = agents.find(a =>
    a.identity?.displayName?.toLowerCase() === lower,
  );
  if (ciDisplay) return ciDisplay;

  return undefined;
}

/**
 * Resolve an agent and return its canonical name, or an error string.
 * Convenience wrapper used by tool executors.
 */
function resolveAgentName(agents: AgentConfig[], query: string): { name: string } | { error: string } {
  const agent = resolveAgent(agents, query);
  if (agent) return { name: agent.name };
  const available = agents.map(a => {
    const dn = a.identity?.displayName;
    return dn ? `${a.name} (${dn})` : a.name;
  }).join(", ");
  return { error: `Error: Agent "${query}" not found. Available agents: ${available}` };
}

// ═══════════════════════════════════════════════════════
//  EXECUTOR
// ═══════════════════════════════════════════════════════

export async function executeOrchestratorTool(
  toolName: string,
  args: Record<string, unknown>,
  polpo: Orchestrator,
  context: OrchestratorToolExecutionContext = {},
): Promise<string> {
  try {
    // ── The MCP server's tools, in process (same REST routes, same rules) ──
    if (isBridgedTool(toolName)) return await executeBridgedTool(toolName, args, context);
    switch (toolName) {
      // ── Read ──
      case "get_status":       return execGetStatus(polpo);
      case "list_app_previews": return execListAppPreviews();
      case "list_apps":        return execListApps(polpo, args);
      case "get_app":          return execGetApp(polpo, args);
      case "list_tasks":       return execListTasks(polpo, args);
      case "get_task":         return execGetTask(polpo, args);
      case "list_missions":    return execListMissions(polpo, args);
      case "get_mission":      return execGetMission(polpo, args);
      case "list_agents":      return execListAgents(polpo);
      case "get_teams":        return execGetTeams(polpo, args);
      case "get_memory":       return execGetMemory(polpo, args);
      case "get_config":       return execGetConfig(polpo);
      case "list_approvals":   return execListApprovals(polpo, args);
      case "list_checkpoints": return execListCheckpoints(polpo);
      case "list_delays":      return execListDelays(polpo);
      case "get_logs":         return execGetLogs(polpo, args);

      // ── Apps ──
      case "control_app_service": return execControlAppService(polpo, args);
      case "run_app_deployment":  return execRunAppDeployment(polpo, args);
      case "register_app": return execRegisterApp(polpo, args);
      case "update_app_registry": return execUpdateAppRegistry(polpo, args);
      case "tag_app": return execTagApp(polpo, args);
      case "remove_app_registry": return execRemoveAppRegistry(polpo, args);
      case "configure_app_service": return execConfigureAppService(polpo, args);
      case "configure_app_deployment": return execConfigureAppDeployment(polpo, args);
      case "configure_app_domain": return execConfigureAppDomain(polpo, args);
      case "control_app": return execControlApp(polpo, args);
      case "capture_app_screenshot": return execCaptureAppScreenshot(polpo, args);

      // ── Artifacts ──
      case "artifact_create": case "artifact_update": case "artifact_get": case "artifact_list": case "artifact_delete": case "artifact_from_file":
        return executeArtifactTool(toolName, args, {
          store: getArtifactStore(polpo.getPolpoDir()),
          author: "polpo",
          ...(context.sessionId ? { sessionId: context.sessionId } : {}),
          emit: (payload) => polpo.emit("artifact:changed", payload),
          // Polpo publishes files of the project, of the agents' workspace and of .polpo (chat attachments)
          readFile: workspaceFileReader({
            cwd: polpo.getWorkDir(),
            allowedPaths: [...new Set([polpo.getWorkDir(), polpo.getAgentWorkDir(), polpo.getPolpoDir()])],
            tempDir: join(polpo.getPolpoDir(), "tmp"),
          }),
        });

      // ── Structured data ──
      case "data_list_sources": case "data_register_source": case "data_update_source": case "data_delete_source":
      case "data_test_source": case "data_set_source_grant": case "data_describe": case "data_query": case "data_sql": case "data_mutate": case "data_transaction":
      case "data_list_views": case "data_get_view": case "data_create_view": case "data_update_view": case "data_delete_view":
        return executeDataTool(toolName, args, polpo.getPolpoDir(), { admin: true }, polpo.getVaultStore(), context.sessionId, (event) => {
          if (event.type === "source") {
            const { type: _type, ...payload } = event;
            polpo.emit("data-source:changed", payload);
          } else {
            const { type: _type, ...payload } = event;
            polpo.emit("data-view:changed", payload);
          }
        });

      // ── Company Brain ──
      case "brain_stats": case "brain_search": case "brain_get_entity": case "brain_get_context": case "brain_list_runs":
      case "brain_upsert_entity": case "brain_upsert_relation": case "brain_upsert_claim": case "brain_ingest_data_source":
      case "brain_enrich_text": case "brain_merge_entities": case "brain_set_grant":
        return executeCompanyBrainTool(toolName, args, polpo.getPolpoDir(), { admin: true }, polpo.getVaultStore(), (event) => {
          polpo.emit("brain:changed", event);
        });

      // ── Storage ──
      case "storage_list_entries": case "storage_mount": case "storage_unmount":
      case "storage_list": case "storage_read": case "storage_write": case "storage_delete": case "storage_presign":
        return executeStorageTool(toolName, args, {
          polpoDir: polpo.getPolpoDir(),
          vaultStore: polpo.getVaultStore(),
          cwd: polpo.getWorkDir(),
          emit: (payload) => polpo.emit("storage:changed", payload),
          emitFileChanged: (payload) => polpo.emit("file:changed", { ...payload, source: "chat" }),
        });

      // ── Connectors ──
      case "connectors_list": case "connector_connect": case "connector_update_access": case "connector_remove":
        return executeConnectorTool(toolName, args, {
          manager: connectorManagerFor(polpo),
          settings: polpo.getConfig()?.settings,
          redirectUri: connectorRedirectUri(),
          agentNames: async () => (await polpo.getAgents()).map((a) => a.name),
          agentConnectorTools: async (name) => (await polpo.getAgents()).find((a) => a.name === name),
        });

      // ── Task ──
      case "create_task":      return execCreateTask(polpo, args);
      case "update_task":      return execUpdateTask(polpo, args);
      case "delete_task":      return execDeleteTask(polpo, args);
      case "delete_tasks":     return execDeleteTasks(polpo, args);
      case "retry_task":       return execRetryTask(polpo, args);
      case "send_task_direction": return execSendTaskDirection(polpo, args);
      case "kill_task":        return execKillTask(polpo, args);
      case "pause_task":       return execPauseTask(polpo, args);
      case "resume_task":      return execResumeTask(polpo, args);
      case "reassess_task":    return execReassessTask(polpo, args);
      case "force_fail_task":  return execForceFailTask(polpo, args);

      // ── Mission ──
      case "create_mission":   return execCreateMission(polpo, args);
      case "update_mission":   return execUpdateMission(polpo, args);
      case "execute_mission":  return execExecuteMission(polpo, args);
      case "resume_mission":   return execResumeMission(polpo, args);
      case "abort_mission":    return execAbortMission(polpo, args);
      case "delete_mission":   return execDeleteMission(polpo, args);

      // ── Atomic mission data ──
      case "add_mission_task":             return execAddMissionTask(polpo, args);
      case "update_mission_task":          return execUpdateMissionTask(polpo, args);
      case "remove_mission_task":          return execRemoveMissionTask(polpo, args);
      case "reorder_mission_tasks":        return execReorderMissionTasks(polpo, args);
      case "add_mission_checkpoint":       return execAddMissionCheckpoint(polpo, args);
      case "update_mission_checkpoint":    return execUpdateMissionCheckpoint(polpo, args);
      case "remove_mission_checkpoint":    return execRemoveMissionCheckpoint(polpo, args);
      case "add_mission_delay":            return execAddMissionDelay(polpo, args);
      case "update_mission_delay":         return execUpdateMissionDelay(polpo, args);
      case "remove_mission_delay":         return execRemoveMissionDelay(polpo, args);
      case "add_mission_quality_gate":     return execAddMissionQualityGate(polpo, args);
      case "update_mission_quality_gate":  return execUpdateMissionQualityGate(polpo, args);
      case "remove_mission_quality_gate":  return execRemoveMissionQualityGate(polpo, args);
      case "add_mission_team_member":      return execAddMissionTeamMember(polpo, args);
      case "update_mission_team_member":   return execUpdateMissionTeamMember(polpo, args);
      case "remove_mission_team_member":   return execRemoveMissionTeamMember(polpo, args);
      case "update_mission_notifications": return execUpdateMissionNotifications(polpo, args);

      // ── Team ──
      case "list_teams":       return execListTeams(polpo);
      case "sandbox_status":   return execSandboxStatus(polpo, args);
      case "add_agent":        return execAddAgent(polpo, args);
      case "remove_agent":     return execRemoveAgent(polpo, args);
      case "update_agent":     return execUpdateAgent(polpo, args);
      case "rename_team":      return execRenameTeam(polpo, args);
      case "add_team":         return execAddTeam(polpo, args);
      case "remove_team":      return execRemoveTeam(polpo, args);

      // ── Vault ──
      case "set_vault_entry":           return execSetVaultEntry(polpo, args);
      case "update_vault_credentials": return execUpdateVaultCredentials(polpo, args);
      case "remove_vault_entry":       return execRemoveVaultEntry(polpo, args);
      case "share_vault_entry":        return execShareVaultEntry(polpo, args);
      case "list_vault":               return execListVault(polpo, args);
      case "generate_vault_login":     return execGenerateVaultLogin(polpo, args);
      case "card_spending":            return execCardSpending(polpo, args);

      // ── Identity ──
      case "set_identity":       return execSetIdentity(polpo, args);
      case "get_identity":       return execGetIdentity(polpo, args);

      // ── Approvals & Checkpoints ──
      case "approve_request":    return execApproveRequest(polpo, args);
      case "reject_request":     return execRejectRequest(polpo, args);
      case "resume_checkpoint":  return execResumeCheckpoint(polpo, args);

      // ── Scheduling ──
      case "create_schedule":      return execCreateSchedule(polpo, args);
      case "list_schedules":       return execListSchedules(polpo, args);
      case "delete_schedule":      return execDeleteSchedule(polpo, args);
      case "update_schedule":      return execUpdateSchedule(polpo, args);
      case "set_voice_replies":    return execSetVoiceReplies(polpo, args);
      case "list_models":          return execListModels(args);
      case "get_agent_learning":
      case "review_agent_learning":
      case "revert_agent_learning": return execAgentLearning(polpo, toolName, args);
      case "get_agent_drive":
      case "reflect_agent": return execAgentDrive(polpo, toolName, args);
      case "confirm_check":  return execConfirmCheck(args, { manager: polpo.getConversationCheckManager(), sessionId: context.sessionId });

      // ── Conversation checks (this chat) ──
      case "schedule_check": return execScheduleCheck(args, { manager: polpo.getConversationCheckManager(), sessionId: context.sessionId, origin: context.origin, chats: polpo });
      case "list_checks":    return execListChecks({ manager: polpo.getConversationCheckManager(), sessionId: context.sessionId }, args);
      case "cancel_check":   return execCancelCheck(args, { manager: polpo.getConversationCheckManager(), sessionId: context.sessionId });
      case "list_chats":     return execListChats({ chats: polpo });
      case "send_message":   return execSendMessage(args, { chats: polpo, origin: context.origin });
      case "ask_agent":     return execAskAgent(args, polpo.getAgentTalk(), { chain: context.chain ?? [], sessionId: context.sessionId, origin: context.origin });
      case "message_agent": return execMessageAgent(args, polpo.getAgentTalk(), { chain: context.chain ?? [], sessionId: context.sessionId, origin: context.origin });
      case "browser_profiles":      return execBrowserProfiles(polpo);
      case "egress_status":         return execEgressStatus(polpo);
      case "computers_list":        return execComputersList(polpo);
      case "computer_create":       return execComputerCreate(polpo, args);
      case "computer_assign":       return execComputerAssign(polpo, args);
      case "computer_start":
      case "computer_stop":         return execComputerControl(polpo, toolName === "computer_start" ? "start" : "stop", args);
      case "set_check_ins":         return execSetCheckIns(polpo, args, context);
      case "browser_profile_login": return execBrowserProfileLogin(polpo, args);
      case "browser_profile_clear": return execBrowserProfileClear(polpo, args);

      // ── Notification Rules ──
      case "add_notification_rule":    return execAddNotificationRule(polpo, args);
      case "list_notification_rules":  return execListNotificationRules(polpo);
      case "remove_notification_rule": return execRemoveNotificationRule(polpo, args);
      case "send_notification":        return execSendNotification(polpo, args);

      // ── Task Watchers ──
      case "watch_task":          return execWatchTask(polpo, args);
      case "wait_for_task":       return execWaitForTask(polpo, args, context);
      case "list_watchers":       return execListWatchers(polpo, args);
      case "remove_watcher":      return execRemoveWatcher(polpo, args);

      // ── Config & Self ──
      case "reload_config":        return execReloadConfig(polpo);
      case "update_instance_branding": return execUpdateInstanceBranding(polpo, args);
      case "save_memory":          return execSaveMemory(polpo, args);
      case "append_memory":        return execAppendMemory(polpo, args);
      case "update_memory":        return execUpdateMemory(polpo, args);
      case "append_system_context": return execAppendSystemContext(polpo, args);

      // ── Skills ──
      case "list_orchestrator_skills":    return execListOrchestratorSkills(polpo);
      case "create_orchestrator_skill":   return execCreateOrchestratorSkill(polpo, args);
      case "update_orchestrator_skill":   return execUpdateOrchestratorSkill(polpo, args);
      case "remove_orchestrator_skill":   return execRemoveOrchestratorSkill(polpo, args);
      case "install_orchestrator_skill":  return execInstallOrchestratorSkill(polpo, args);
      case "list_agent_skills":           return execListAgentSkills(polpo);
      case "create_agent_skill":          return execCreateAgentSkill(polpo, args);
      case "install_agent_skill":         return execInstallAgentSkill(polpo, args);
      case "remove_agent_skill":          return execRemoveAgentSkill(polpo, args);
      case "search_skills":              return execSearchSkills(args);
      case "get_skill":                  return execGetSkill(polpo, args);
      case "tag_skill":                  return execTagSkill(polpo, args);

      // ── Playbooks ──
      case "list_playbooks":         return execListPlaybooks(polpo);
      case "get_playbook":           return execGetPlaybook(polpo, args);
      case "create_playbook":        return execCreatePlaybook(polpo, args);
      case "instantiate_playbook":   return execInstantiatePlaybook(polpo, args);
      case "run_playbook":           return execRunPlaybook(polpo, args);
      case "delete_playbook":        return execDeletePlaybook(polpo, args);

      // ── File System ──
      // a bucket browsed directly (not mounted here) goes through rclone; every other path is local
      case "read_file":        return (await execDirectFileTool(polpo, toolName, args)) ?? execReadFile(polpo, args);
      case "write_file":       return (await execDirectFileTool(polpo, toolName, args)) ?? execWriteFile(polpo, args);
      case "edit_file":        return (await execDirectFileTool(polpo, toolName, args)) ?? execEditFile(polpo, args);
      case "list_directory":   return (await execDirectFileTool(polpo, toolName, args)) ?? execListDirectory(polpo, args);
      case "grep_files":       return execGrepFiles(polpo, args);
      case "run_command":      return execRunCommand(polpo, args);

      // ── HTTP ──
      case "http_fetch":       return await execHttpFetch(polpo, args);
      case "http_download":    return await execHttpDownload(polpo, args);

      // ── Search ──
      case "search_web":       return await execSearchWeb(polpo, args);

      // ── Ink Hub ──
      case "ink_search":       return await execInkSearch(args);
      case "ink_browse":       return execInkBrowse(polpo, args);
      case "ink_add":          return await execInkAdd(polpo, args);
      case "ink_remove":       return await execInkRemove(polpo, args);
      case "ink_update":       return await execInkUpdate(polpo, args);

      // ── Phone ──
      case "phone_call":              return await execPhoneCall(polpo, args);
      case "phone_get_call":          return await execPhoneGetCall(polpo, args);
      case "phone_list_calls":        return await execPhoneListCalls(polpo, args);
      case "phone_hangup":            return await execPhoneHangup(polpo, args);
      case "phone_setup_inbound":     return await execPhoneSetupInbound(polpo, args);
      case "phone_get_inbound_config": return await execPhoneGetInboundConfig(polpo);
      case "phone_disable_inbound":   return await execPhoneDisableInbound(polpo);

      // ── WhatsApp ──
      case "whatsapp_send":    return await execWhatsAppSend(polpo, args);
      case "whatsapp_send_file": return await execWhatsAppSendFile(polpo, args);
      case "whatsapp_read":    return await execWhatsAppRead(polpo, args);

      // ── Interactive (handled by the calling loop, not here) ──
      case "ask_user":
        return "Questions sent to user. Waiting for answers.";
      case "request_vault_entry":
        return "The secure form opens only in a chat with the person (web or app). Here, ask them to add it in the dashboard: Agent → Credentials → Add.";
      case "render_widget":
        // Validation + emit happen in the completions loop. If we ever get here it
        // means the tool wasn't intercepted — fall back to validating args so the
        // model gets a useful error rather than a silent no-op.
        return validateRenderWidgetArgs(args) ?? "Widget rendered to the user. Continue with prose only if necessary.";

      default:
        // ── Browser (delegated) ──
        // Browser tools share a single executor in
        // orchestrator-browser-tools.ts. Routed here so we don't have to
        // mirror every case branch.
        if (ORCHESTRATOR_BROWSER_TOOL_NAMES.has(toolName)) {
          return await executeOrchestratorBrowserTool(toolName, args, polpo);
        }
        // ── Connector tools (mcp__<connector>__<tool>), for connectors Polpo may use ──
        if (isMcpToolName(toolName)) {
          const { tools } = await connectorManagerFor(polpo).toolsFor(undefined, undefined, undefined, { person: currentConnectorPerson() });
          const tool = tools.find((t) => t.name === toolName);
          if (!tool) return `Unknown or unavailable connector tool: ${toolName}`;
          const { chatToolResultText } = await import("../mcp/chat-images.js");
          const { mediaServiceFor } = await import("../media/service.js");
          return chatToolResultText(await tool.execute(nanoid(), args as never), {
            media: mediaServiceFor(polpo.getPolpoDir()),
            caller: { kind: "chat", id: "polpo", label: "Polpo's chat", ...(context.sessionId ? { sessionId: context.sessionId } : {}) },
            ...(context.origin ? { channel: polpo.getConfig()?.settings?.notifications?.channels?.[context.origin.channel]?.type === "whatsapp-business" ? "whatsapp-business" as const : "telegram" as const } : {}),
            ...(context.onImages ? { onImages: context.onImages } : {}),
          });
        }
        return `Unknown tool: ${toolName}`;
    }
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    const msg = err instanceof Error ? err.message : String(err);
    return `Error: ${msg}`;
  }
}

/**
 * Format the approval prompt title — short action label + target name.
 */
export async function formatToolDescription(
  toolName: string,
  args: Record<string, unknown>,
  polpo?: Orchestrator,
): Promise<string> {
  const label = TOOL_LABELS[toolName] ?? toolName;
  const target = await resolveTargetName(toolName, args, polpo);
  return target ? `${label}: ${target}` : label;
}

/** Resolve a human-readable target name from args. */
async function resolveTargetName(
  toolName: string,
  args: Record<string, unknown>,
  polpo?: Orchestrator,
): Promise<string | null> {
  if (args.taskId && polpo) {
    try {
      const state = await polpo.getStore()?.getState();
      const task = state?.tasks.find(t => t.id === args.taskId);
      if (task) return `"${task.title}"`;
    } catch { /* ignore */ }
    return String(args.taskId);
  }
  if (args.missionId && polpo) {
    try {
      const mission = await polpo.getMission(String(args.missionId));
      if (mission) return `"${mission.name}"`;
    } catch { /* ignore */ }
    return String(args.missionId);
  }
  if (args.requestId) return String(args.requestId);
  if (toolName === "create_task" && args.title) return `"${String(args.title)}"`;
  if (toolName === "create_mission" && args.name) return `"${String(args.name)}"`;
  if (toolName === "add_agent" && args.name) return `"${String(args.name)}"`;
  if (toolName === "remove_agent" && args.name) return `"${String(args.name)}"`;
  if (toolName === "update_agent" && args.name) return `"${String(args.name)}"`;
  if (toolName === "set_vault_entry" && args.agent) return `"${String(args.agent)}" → ${String(args.service)}`;
  if (toolName === "update_vault_credentials" && args.agent) return `"${String(args.agent)}" → ${String(args.service)}`;
  if (toolName === "remove_vault_entry" && args.agent) return `"${String(args.agent)}" → ${String(args.service)}`;
  if (toolName === "list_vault" && args.agent) return `"${String(args.agent)}"`;
  if (toolName === "generate_vault_login" && args.agent) return `"${String(args.agent)}" → ${String(args.service)}`;
  if (toolName === "set_identity" && args.agent) return `"${String(args.agent)}"`;
  if (toolName === "get_identity" && args.agent) return `"${String(args.agent)}"`;
  if (toolName === "rename_team" && args.name) return `"${String(args.name)}"`;
  if (toolName === "delete_tasks") {
    if (args.all) return "ALL tasks";
    if (args.group) return `group "${args.group}"`;
    if (args.status) return `status: ${args.status}`;
  }
  // Skill tools
  if (args.name && toolName.includes("skill")) return `"${String(args.name)}"`;
  if (args.source && toolName.includes("install")) return String(args.source);
  return null;
}

/**
 * Structured detail lines for the approval prompt.
 */
export async function formatToolDetails(
  toolName: string,
  args: Record<string, unknown>,
  polpo?: Orchestrator,
): Promise<{ main: Array<[string, string]>; extra: Array<[string, string]> }> {
  const main: Array<[string, string]> = [];
  const extra: Array<[string, string]> = [];
  const trunc = (v: unknown, max = 100): string => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > max ? s.slice(0, max - 3) + "..." : s;
  };

  const resolveTask = async (id: unknown): Promise<string> => {
    if (!polpo || !id) return String(id);
    try {
      const state = await polpo.getStore()?.getState();
      const task = state?.tasks.find(t => t.id === id);
      return task ? `${task.title} (${id})` : String(id);
    } catch { return String(id); }
  };
  const resolveMission = async (id: unknown): Promise<string> => {
    if (!polpo || !id) return String(id);
    try {
      const mission = await polpo.getMission(String(id));
      return mission ? `${mission.name} (${id})` : String(id);
    } catch { return String(id); }
  };

  const actionLabel = TOOL_LABELS[toolName] ?? toolName;
  main.push(["Action", actionLabel]);

  switch (toolName) {
    case "create_task":
      main.push(["Title", trunc(args.title)]);
      main.push(["Agent", String(args.assignTo)]);
      if (args.group) main.push(["Group", String(args.group)]);
      if (args.description) extra.push(["Description", trunc(args.description, 200)]);
      if (args.dependsOn) extra.push(["Depends on", trunc(args.dependsOn)]);
      if (args.draft === true) main.push(["Draft", "yes (not started)"]);
      if (args.toolScope) extra.push(["Tools", describeTaskToolScope(args.toolScope as Parameters<typeof describeTaskToolScope>[0])]);
      if (args.effort || args.model) main.push(["Engine", describeTaskEngineOverride({ effort: args.effort, model: args.model })]);
      break;
    case "update_task":
      main.push(["Task", await resolveTask(args.taskId)]);
      if (args.assignTo) main.push(["New agent", String(args.assignTo)]);
      if (args.effort || args.model) main.push(["Engine", describeTaskEngineOverride({ effort: args.effort, model: args.model })]);
      if (args.inheritEngine === true) main.push(["Engine", "the agent's effort and model"]);
      if (args.description) extra.push(["New description", trunc(args.description, 200)]);
      break;
    case "send_task_direction":
      main.push(["Task", await resolveTask(args.taskId)]);
      main.push(["Mode", String(args.mode ?? "auto")]);
      if (args.confirmSideEffects) main.push(["Repeat side effects", "confirmed"]);
      extra.push(["Direction", trunc(args.message, 200)]);
      break;
    case "create_mission":
      main.push(["Name", trunc(args.name)]);
      if (args.budgetUsd !== undefined) main.push(["Budget", `$${args.budgetUsd}`]);
      if (args.data) extra.push(["Content", trunc(args.data, 300)]);
      break;
    case "add_agent":
      main.push(["Name", String(args.name)]);
      if (args.role) main.push(["Role", trunc(args.role)]);
      if (args.model) main.push(["Model", String(args.model)]);
      break;
    case "update_agent":
      main.push(["Agent", String(args.name)]);
      if (args.model) main.push(["New model", String(args.model)]);
      if (args.role) main.push(["New role", trunc(args.role)]);
      if (args.sandbox) main.push(["Sandbox", trunc(JSON.stringify(args.sandbox), 200)]);
      break;
    case "delete_task":
    case "retry_task":
    case "kill_task":
    case "reassess_task":
    case "force_fail_task":
      main.push(["Task", await resolveTask(args.taskId)]);
      break;
    case "pause_task":
      main.push(["Task", await resolveTask(args.taskId)]);
      if (args.reason) main.push(["Reason", trunc(args.reason)]);
      break;
    case "resume_task":
      main.push(["Task", await resolveTask(args.taskId)]);
      if (args.message) main.push(["Message", trunc(args.message)]);
      break;
    case "execute_mission":
    case "resume_mission":
    case "abort_mission":
    case "delete_mission":
      main.push(["Mission", await resolveMission(args.missionId)]);
      if (args.retryFailed) main.push(["Retry failed", "yes"]);
      break;
    // Atomic mission data tools
    case "add_mission_task":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Task", String(args.title)]);
      if (args.assignTo) main.push(["Agent", String(args.assignTo)]);
      if (args.description) extra.push(["Description", trunc(args.description, 200)]);
      break;
    case "update_mission_task":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Task", String(args.taskTitle)]);
      if (args.title) extra.push(["New title", String(args.title)]);
      if (args.description) extra.push(["New description", trunc(args.description, 200)]);
      break;
    case "remove_mission_task":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Task", String(args.taskTitle)]);
      break;
    case "reorder_mission_tasks":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Order", trunc(args.titles)]);
      break;
    case "add_mission_checkpoint":
    case "remove_mission_checkpoint":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Checkpoint", String(args.name ?? args.checkpointName)]);
      break;
    case "update_mission_checkpoint":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Checkpoint", String(args.checkpointName)]);
      if (args.name) extra.push(["New name", String(args.name)]);
      break;
    case "add_mission_delay":
    case "remove_mission_delay":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Delay", String(args.name ?? args.delayName)]);
      if (args.duration) extra.push(["Duration", String(args.duration)]);
      break;
    case "update_mission_delay":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Delay", String(args.delayName)]);
      if (args.name) extra.push(["New name", String(args.name)]);
      if (args.duration) extra.push(["Duration", String(args.duration)]);
      break;
    case "add_mission_quality_gate":
    case "remove_mission_quality_gate":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Gate", String(args.name ?? args.gateName)]);
      break;
    case "update_mission_quality_gate":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Gate", String(args.gateName)]);
      if (args.name) extra.push(["New name", String(args.name)]);
      break;
    case "add_mission_team_member":
    case "remove_mission_team_member":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Member", String(args.name ?? args.memberName)]);
      break;
    case "update_mission_team_member":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Member", String(args.memberName)]);
      if (args.name) extra.push(["New name", String(args.name)]);
      break;
    case "update_mission_notifications":
      main.push(["Mission", await resolveMission(args.missionId)]);
      main.push(["Action", args.notifications ? "Update rules" : "Clear rules"]);
      break;
    case "delete_tasks":
      if (args.all) main.push(["Scope", "ALL tasks"]);
      if (args.status) main.push(["Status filter", String(args.status)]);
      if (args.group) main.push(["Group filter", String(args.group)]);
      break;
    case "save_memory":
    case "append_memory":
      if (args.agent) main.push(["Agent", String(args.agent)]);
      main.push(["Content length", `${String(args.content ?? "").length} chars`]);
      extra.push(["Content", trunc(args.content, 300)]);
      break;
    case "append_system_context":
      main.push(["Content length", `${String(args.content ?? "").length} chars`]);
      extra.push(["Content", trunc(args.content, 300)]);
      break;
    case "update_memory":
      if (args.agent) main.push(["Agent", String(args.agent)]);
      main.push(["Old", trunc(args.oldString, 80)]);
      main.push(["New", trunc(args.newString, 80)]);
      break;
    case "request_vault_entry":
      if (args.agent) main.push(["Agent", String(args.agent)]);
      main.push(["Service", String(args.service)]);
      main.push(["Type", String(args.type)]);
      if (args.reason) extra.push(["Reason", trunc(args.reason, 200)]);
      break;
    case "set_vault_entry":
      main.push(["Agent", String(args.agent)]);
      main.push(["Service", String(args.service)]);
      main.push(["Type", String(args.type)]);
      if (args.label) main.push(["Label", String(args.label)]);
      extra.push(["Credential keys", Object.keys((args.credentials as Record<string, string>) ?? {}).join(", ")]);
      break;
    case "update_vault_credentials":
      main.push(["Agent", String(args.agent)]);
      main.push(["Service", String(args.service)]);
      extra.push(["Updated keys", Object.keys((args.credentials as Record<string, string>) ?? {}).join(", ")]);
      break;
    case "remove_vault_entry":
      main.push(["Agent", String(args.agent)]);
      main.push(["Service", String(args.service)]);
      break;
    case "set_identity":
      main.push(["Agent", String(args.agent)]);
      { const fields = Object.keys(args).filter(k => k !== "agent" && args[k] !== undefined);
        if (fields.length) main.push(["Fields", fields.join(", ")]); }
      break;
    case "whatsapp_send":
      main.push(["To", String(args.to)]);
      if (args.text) extra.push(["Message", trunc(args.text, 200)]);
      break;
    case "whatsapp_read":
      main.push(["Action", String(args.action)]);
      if (args.chatId) main.push(["Chat", String(args.chatId)]);
      if (args.query) main.push(["Query", String(args.query)]);
      break;
    case "open_tab":
      main.push(["URL", trunc(args.url)]);
      if (args.label) main.push(["Label", trunc(args.label)]);
      break;
    case "set_design":
      if (args.enabled !== undefined) main.push(["Override", args.enabled ? "on" : "off"]);
      if (args.light) main.push(["Light", "custom"]);
      if (args.dark) main.push(["Dark", "custom"]);
      if (args.primary) main.push(["Primary", String(args.primary)]);
      if (args.secondary) main.push(["Secondary", String(args.secondary)]);
      if (args.text) main.push(["Text", String(args.text)]);
      if (args.radius !== undefined) main.push(["Radius", String(args.radius)]);
      if (args.fontFamily) extra.push(["Font", trunc(args.fontFamily)]);
      break;
    case "render_widget":
      if (args.title) main.push(["Title", trunc(args.title)]);
      if (args.height !== undefined) main.push(["Height", `${String(args.height)}px`]);
      if (typeof args.html === "string") main.push(["HTML size", `${Buffer.byteLength(args.html, "utf8")} bytes`]);
      if (args.description) extra.push(["Description", trunc(args.description, 200)]);
      break;
    default:
      for (const [k, v] of Object.entries(args)) {
        if (v !== undefined && v !== null) main.push([k, trunc(v)]);
      }
  }
  return { main, extra };
}

// ═══════════════════════════════════════════════════════
//  READ IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

async function execGetStatus(polpo: Orchestrator): Promise<string> {
  const state = await polpo.getStore().getState();
  const tasks = state.tasks;
  const processes = state.processes;
  const agents = await polpo.getAgents();
  const teams = await polpo.getTeams();

  const counts: Record<string, number> = {};
  for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1;

  const teamSummary = teams.map(t => `${t.name} (${t.agents.length})`).join(", ");
  const lines: string[] = [
    `Project: ${state.project}`,
    `Teams: ${teams.length} — ${teamSummary}`,
    `Agents: ${agents.length} total`,
    `Tasks: ${tasks.length} total`,
  ];
  // Show org hierarchy per team
  for (const team of teams) {
    const hierarchy = team.agents.filter(a => a.reportsTo);
    if (hierarchy.length > 0) {
      lines.push(`  ${team.name} hierarchy:`);
      for (const a of hierarchy) lines.push(`    ${a.name} → ${a.reportsTo}`);
    }
  }
  for (const [status, count] of Object.entries(counts)) lines.push(`  ${status}: ${count}`);

  const alive = processes.filter(p => p.alive);
  lines.push(`Active processes: ${alive.length}`);
  for (const p of alive) lines.push(`  ${p.agentName} → task ${p.taskId}`);

  const missions = await polpo.getAllMissions();
  if (missions.length > 0) {
    lines.push(`Missions: ${missions.length} total`);
    const missionCounts: Record<string, number> = {};
    for (const p of missions) missionCounts[p.status] = (missionCounts[p.status] || 0) + 1;
    for (const [status, count] of Object.entries(missionCounts)) lines.push(`  ${status}: ${count}`);
  }

  if (await polpo.hasMemory()) lines.push("Memory: available");

  const pending = await polpo.getPendingApprovals?.();
  if (pending?.length) lines.push(`Pending approvals: ${pending.length}`);

  const checkpoints = polpo.getActiveCheckpoints?.();
  if (checkpoints?.length) lines.push(`Active checkpoints: ${checkpoints.length}`);

  return lines.join("\n");
}

async function execListAppPreviews(): Promise<string> {
  const discovery = await discoverAppPreviewTargets();
  if (discovery.targets.length === 0) {
    return "No active local services are currently exposed through Tailscale Serve.";
  }
  const lines = [
    `Tailscale machine: ${discovery.hostname ?? "unknown"}`,
    "Active App Preview targets:",
  ];
  for (const target of discovery.targets) {
    const recommended = discovery.suggested?.url === target.url ? " [recommended]" : "";
    const platform = target.infrastructure ? " [Polpo infrastructure]" : "";
    lines.push(`- ${target.label} — port ${target.port} — ${target.url}${recommended}${platform}`);
  }
  lines.push('Use navigate_to with target="app_preview" and one of these exact URLs to show it in the user interface.');
  return lines.join("\n");
}

async function execListApps(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { store, runtime } = getLiveAppRegistry(polpo);
  const requestedTags = normalizeAppTags(stringArray(args.tags));
  const requestedKeys = requestedTags.map((tag) => tag.toLocaleLowerCase());
  const tagMatch = args.tagMatch === "all" ? "all" : "any";
  const apps = (await store.list()).filter((app) => {
    if (requestedKeys.length === 0) return true;
    const appTags = new Set(app.tags.map((tag) => tag.toLocaleLowerCase()));
    return tagMatch === "all"
      ? requestedKeys.every((tag) => appTags.has(tag))
      : requestedKeys.some((tag) => appTags.has(tag));
  });
  if (apps.length === 0) return requestedTags.length
    ? `No registered apps matched ${tagMatch === "all" ? "all" : "any"} of these tags: ${requestedTags.join(", ")}.`
    : "The internal app registry is empty. Register an app from the Apps page first.";
  return apps.map((app) => {
    const active = runtime.list(app.id).filter((item) => item.status === "running" || item.status === "starting");
    const services = app.services.map((service) => `${service.name} (${service.id}, ${service.kind}${service.port ? `, :${service.port}` : ""})`).join(", ") || "none";
    return `[${app.id}] ${app.name} (${app.slug})\n  path: ${app.localPath}\n  tags: ${app.tags.join(", ") || "none"}\n  services: ${services}\n  deployments: ${app.deployments.length}; domains: ${app.domains.length}; active processes: ${active.length}`;
  }).join("\n");
}

async function execGetApp(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? "").trim();
  if (!id) return "Error: id is required";
  const { store, runtime } = getLiveAppRegistry(polpo);
  const app = await store.get(id);
  if (!app) return `Error: App "${id}" not found`;
  return JSON.stringify({ ...app, runtime: runtime.list(app.id) }, null, 2);
}

async function execControlAppService(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const appId = String(args.appId ?? "").trim();
  const serviceId = String(args.serviceId ?? "").trim();
  const action = String(args.action ?? "");
  if (!appId || !serviceId || !["start", "stop", "restart"].includes(action)) return "Error: appId, serviceId and a valid action are required";
  const { store, runtime } = getLiveAppRegistry(polpo);
  const app = await store.get(appId);
  if (!app) return `Error: App "${appId}" not found`;
  if (action === "stop") {
    const stopped = await runtime.stop(app.id, "service", serviceId);
    return stopped ? `Stopped service ${serviceId} for ${app.name}.` : `Service ${serviceId} is not running.`;
  }
  const status = action === "restart"
    ? await runtime.restartService(app.id, serviceId)
    : await runtime.startService(app.id, serviceId);
  return `${action === "restart" ? "Restarted" : "Started"} service ${serviceId} for ${app.name} (PID ${status.pid ?? "pending"}).`;
}

async function execRunAppDeployment(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const appId = String(args.appId ?? "").trim();
  const deploymentId = String(args.deploymentId ?? "").trim();
  const action = String(args.action ?? "run");
  if (!appId || !deploymentId || !["run", "stop"].includes(action)) return "Error: appId, deploymentId and a valid action are required";
  const { store, runtime } = getLiveAppRegistry(polpo);
  const app = await store.get(appId);
  if (!app) return `Error: App "${appId}" not found`;
  if (action === "stop") {
    const stopped = await runtime.stop(app.id, "deployment", deploymentId);
    return stopped ? `Stopped deployment ${deploymentId} for ${app.name}.` : `Deployment ${deploymentId} is not running.`;
  }
  const status = await runtime.runDeployment(app.id, deploymentId);
  return `Deployment ${deploymentId} started for ${app.name} (PID ${status.pid ?? "pending"}). Open Apps to follow its live output.`;
}

async function execRegisterApp(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const name = String(args.name ?? "").trim();
  const localPath = resolve(String(args.localPath ?? ""));
  if (!name || !statSync(localPath, { throwIfNoEntry: false })?.isDirectory()) return "Error: name and an existing localPath directory are required";
  const slug = normalizeAppSlug(String(args.slug ?? name));
  if (!slug) return "Error: could not derive a valid app slug";
  const { store } = getLiveAppRegistry(polpo);
  const app = await store.create({
    name,
    slug,
    localPath,
    description: optionalString(args.description),
    repository: optionalString(args.repositoryUrl) ? { url: String(args.repositoryUrl), branch: optionalString(args.branch) } : undefined,
    framework: optionalString(args.framework),
    tags: normalizeAppTags(stringArray(args.tags)),
    services: [], deployments: [], domains: [],
  });
  return `Registered app "${app.name}" with ID ${app.id} and slug ${app.slug}. Configure its services, deployments, and domains next, then navigate to target="app" with id="${app.id}".`;
}

async function execUpdateAppRegistry(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { store } = getLiveAppRegistry(polpo);
  const app = await requireRegisteredApp(store, args.appId);
  const updates: Record<string, unknown> = {};
  if (args.name !== undefined) updates.name = String(args.name).trim();
  if (args.slug !== undefined) updates.slug = normalizeAppSlug(String(args.slug));
  if (args.description !== undefined) updates.description = optionalString(args.description);
  if (args.framework !== undefined) updates.framework = optionalString(args.framework);
  if (args.tags !== undefined) updates.tags = normalizeAppTags(stringArray(args.tags));
  if (args.localPath !== undefined) {
    const path = resolve(String(args.localPath));
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return `Error: Local path is not a directory: ${path}`;
    updates.localPath = path;
  }
  if (args.repositoryUrl !== undefined || args.branch !== undefined) {
    const url = args.repositoryUrl !== undefined ? optionalString(args.repositoryUrl) : app.repository?.url;
    updates.repository = url ? { url, branch: optionalString(args.branch) ?? app.repository?.branch } : undefined;
  }
  const updated = await store.update(app.id, updates);
  return `Updated registry metadata for ${updated!.name} (${updated!.id}).`;
}

async function execTagApp(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { store } = getLiveAppRegistry(polpo);
  const app = await requireRegisteredApp(store, args.appId);
  const operation = String(args.operation ?? "");
  const requested = normalizeAppTags(stringArray(args.tags));
  if (!["add", "remove", "set", "clear"].includes(operation)) return "Error: operation must be add, remove, set, or clear";
  if ((operation === "add" || operation === "remove") && requested.length === 0) return `Error: tags are required for ${operation}`;
  if (operation === "set" && !Array.isArray(args.tags)) return "Error: tags are required for set";

  const removedKeys = new Set(requested.map((tag) => tag.toLocaleLowerCase()));
  const tags = operation === "clear"
    ? []
    : operation === "set"
      ? requested
      : operation === "remove"
        ? app.tags.filter((tag) => !removedKeys.has(tag.toLocaleLowerCase()))
        : normalizeAppTags([...app.tags, ...requested]);
  await store.update(app.id, { tags });
  return `Updated tags for ${app.name} (${app.id}): ${tags.join(", ") || "none"}.`;
}

async function execRemoveAppRegistry(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { store, runtime } = getLiveAppRegistry(polpo);
  const app = await requireRegisteredApp(store, args.appId);
  await runtime.stopApp(app.id);
  await store.delete(app.id);
  await removeAppScreenshot(polpo.getPolpoDir(), app.id).catch(() => undefined);
  return `Removed ${app.name} from the registry. Project files were not deleted.`;
}

async function execConfigureAppService(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { store, runtime } = getLiveAppRegistry(polpo);
  const app = await requireRegisteredApp(store, args.appId);
  const id = optionalString(args.serviceId);
  if (args.operation === "remove") {
    if (!id) return "Error: serviceId is required for remove";
    await runtime.stop(app.id, "service", id);
    await store.update(app.id, { services: app.services.filter((item) => item.id !== id) });
    return `Removed service ${id} from ${app.name}.`;
  }
  const existing = id ? app.services.find((item) => item.id === id) : undefined;
  const name = optionalString(args.name) ?? existing?.name;
  const command = optionalString(args.command) ?? existing?.command;
  const kind = (optionalString(args.kind) ?? existing?.kind) as AppService["kind"] | undefined;
  if (!name || !command || !kind) return "Error: name, kind, and command are required for a new service";
  const service: AppService = {
    id: existing?.id ?? id ?? nanoid(), name, kind, command,
    cwd: args.cwd !== undefined ? optionalString(args.cwd) : existing?.cwd,
    port: typeof args.port === "number" ? args.port : existing?.port,
    healthPath: args.healthPath !== undefined ? optionalString(args.healthPath) : existing?.healthPath,
    publicUrl: args.publicUrl !== undefined ? optionalString(args.publicUrl) : existing?.publicUrl,
    autoStart: typeof args.autoStart === "boolean" ? args.autoStart : existing?.autoStart,
  };
  const services = existing ? app.services.map((item) => item.id === service.id ? service : item) : [...app.services, service];
  await store.update(app.id, { services });
  return `${existing ? "Updated" : "Added"} service ${service.name} (${service.id}) on ${app.name}.`;
}

async function execConfigureAppDeployment(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { store, runtime } = getLiveAppRegistry(polpo);
  const app = await requireRegisteredApp(store, args.appId);
  const id = optionalString(args.deploymentId);
  if (args.operation === "remove") {
    if (!id) return "Error: deploymentId is required for remove";
    await runtime.stop(app.id, "deployment", id);
    await store.update(app.id, { deployments: app.deployments.filter((item) => item.id !== id) });
    return `Removed deployment ${id} from ${app.name}.`;
  }
  const existing = id ? app.deployments.find((item) => item.id === id) : undefined;
  const name = optionalString(args.name) ?? existing?.name;
  const command = optionalString(args.command) ?? existing?.command;
  const environment = (optionalString(args.environment) ?? existing?.environment) as AppEnvironment | undefined;
  if (!name || !command || !environment) return "Error: name, environment, and command are required for a new deployment";
  const deployment: AppDeployment = {
    id: existing?.id ?? id ?? nanoid(), name, command, environment,
    cwd: args.cwd !== undefined ? optionalString(args.cwd) : existing?.cwd,
    provider: args.provider !== undefined ? optionalString(args.provider) : existing?.provider,
    url: args.url !== undefined ? optionalString(args.url) : existing?.url,
    branch: args.branch !== undefined ? optionalString(args.branch) : existing?.branch,
    lastRun: existing?.lastRun,
  };
  const deployments = existing ? app.deployments.map((item) => item.id === deployment.id ? deployment : item) : [...app.deployments, deployment];
  await store.update(app.id, { deployments });
  return `${existing ? "Updated" : "Added"} deployment ${deployment.name} (${deployment.id}) on ${app.name}.`;
}

async function execConfigureAppDomain(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { store } = getLiveAppRegistry(polpo);
  const app = await requireRegisteredApp(store, args.appId);
  const id = optionalString(args.domainId);
  const existing = id ? app.domains.find((item) => item.id === id) : undefined;
  if (args.operation === "remove") {
    if (!id) return "Error: domainId is required for remove";
    await store.update(app.id, { domains: app.domains.filter((item) => item.id !== id) });
    return `Removed domain ${id} from ${app.name}.`;
  }
  if (args.operation === "verify") {
    if (!existing) return "Error: domainId must identify an existing domain for verify";
    const verification = await verifyAppDomain(existing);
    await store.update(app.id, { domains: app.domains.map((item) => item.id === existing.id ? { ...item, verification } : item) });
    return `Verified ${existing.hostname}: ${verification.status}.\n${verification.details?.join("\n") ?? ""}`;
  }
  const hostname = optionalString(args.hostname) ?? existing?.hostname;
  const environment = (optionalString(args.environment) ?? existing?.environment) as AppEnvironment | undefined;
  if (!hostname || !environment) return "Error: hostname and environment are required for a new domain";
  const domain: AppDomain = {
    id: existing?.id ?? id ?? nanoid(), hostname: hostname.replace(/^https?:\/\//, "").split("/")[0]!.replace(/\.$/, "").toLowerCase(), environment,
    deploymentId: args.deploymentId !== undefined ? optionalString(args.deploymentId) : existing?.deploymentId,
    expectedRecords: Array.isArray(args.expectedRecords) ? args.expectedRecords as AppDomain["expectedRecords"] : existing?.expectedRecords ?? [],
    verification: existing?.verification ?? { status: "unchecked" },
  };
  const domains = existing ? app.domains.map((item) => item.id === domain.id ? domain : item) : [...app.domains, domain];
  await store.update(app.id, { domains });
  return `${existing ? "Updated" : "Added"} domain ${domain.hostname} (${domain.id}) on ${app.name}.`;
}

async function execControlApp(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { store, runtime } = getLiveAppRegistry(polpo);
  const app = await requireRegisteredApp(store, args.appId);
  const action = String(args.action ?? "");
  if (action === "stop") {
    await runtime.stopApp(app.id);
    return `Stopped all managed processes for ${app.name}.`;
  }
  const result = action === "restart" ? await runtime.restartApp(app.id) : action === "start" ? await runtime.startApp(app.id) : null;
  if (!result) return "Error: action must be start, stop, or restart";
  return `${action === "restart" ? "Restarted" : "Started"} ${app.name}: ${result.statuses.length} service(s) running${result.errors.length ? `; errors: ${result.errors.join("; ")}` : ""}.`;
}

async function execCaptureAppScreenshot(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { store } = getLiveAppRegistry(polpo);
  const app = await requireRegisteredApp(store, args.appId);
  const capturedAt = await captureAppScreenshot(app, polpo.getPolpoDir(), optionalString(args.url));
  await store.update(app.id, { screenshotUpdatedAt: capturedAt });
  return `Captured a new cover for ${app.name}.`;
}

function getLiveAppRegistry(polpo: Orchestrator): ReturnType<typeof getAppRegistryRuntime> {
  return getAppRegistryRuntime(polpo.getPolpoDir(), (event) => polpo.emit("app:changed", event));
}

async function requireRegisteredApp(store: ReturnType<typeof getAppRegistryRuntime>["store"], idValue: unknown) {
  const id = String(idValue ?? "").trim();
  if (!id) throw new Error("appId is required");
  const app = await store.get(id);
  if (!app) throw new Error(`App "${id}" not found`);
  return app;
}

function normalizeAppSlug(value: string): string {
  return value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim() || undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.map(String).map((item) => item.trim()).filter(Boolean))] : [];
}

async function execListTasks(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const state = await polpo.getStore().getState();
  let tasks = state.tasks;
  if (args.status) tasks = tasks.filter(t => t.status === args.status);
  if (args.group) tasks = tasks.filter(t => t.group === args.group);
  if (args.missionId) tasks = tasks.filter(t => t.missionId === args.missionId);
  if (args.assignTo) tasks = tasks.filter(t => t.assignTo === args.assignTo);
  const now = Date.now();
  const window: string[] = [];
  const updatedArg = args.updatedSince ?? args.since;
  if (updatedArg !== undefined && updatedArg !== null && updatedArg !== "") {
    const since = parseSince(String(updatedArg), now);
    if (since === undefined) return `Error: updatedSince "${updatedArg}" is neither a relative time (30m, 24h, 7d, 2w) nor an ISO date.`;
    tasks = tasks.filter(t => Date.parse(t.updatedAt ?? t.createdAt) >= since);
    window.push(`updated since ${new Date(since).toISOString()}`);
  }
  if (args.createdSince !== undefined && args.createdSince !== null && args.createdSince !== "") {
    const since = parseSince(String(args.createdSince), now);
    if (since === undefined) return `Error: createdSince "${args.createdSince}" is neither a relative time (30m, 24h, 7d, 2w) nor an ISO date.`;
    tasks = tasks.filter(t => Date.parse(t.createdAt) >= since);
    window.push(`created since ${new Date(since).toISOString()}`);
  }
  if (args.updatedBefore !== undefined && args.updatedBefore !== null && args.updatedBefore !== "") {
    const before = parseSince(String(args.updatedBefore), now);
    if (before === undefined) return `Error: updatedBefore "${args.updatedBefore}" is neither a relative time (30m, 24h, 7d, 2w) nor an ISO date.`;
    tasks = tasks.filter(t => Date.parse(t.updatedAt ?? t.createdAt) < before);
    window.push(`updated before ${new Date(before).toISOString()}`);
  }
  if (args.createdBefore !== undefined && args.createdBefore !== null && args.createdBefore !== "") {
    const before = parseSince(String(args.createdBefore), now);
    if (before === undefined) return `Error: createdBefore "${args.createdBefore}" is neither a relative time (30m, 24h, 7d, 2w) nor an ISO date.`;
    tasks = tasks.filter(t => Date.parse(t.createdAt) < before);
    window.push(`created before ${new Date(before).toISOString()}`);
  }
  if (tasks.length === 0) return `No tasks found${window.length ? ` (${window.join(", ")})` : ""}.`;
  // newest activity first: "what happened lately" reads from the top
  tasks = [...tasks].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  const limit = typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : 100;
  const shown = tasks.slice(0, limit);
  const lines = shown.map(t => {
    const failure = taskFailure(t);
    const cost = t.runs?.length ? computeTaskCost(t) : undefined;
    const timing = computeTaskTiming(t, now);
    const skip = taskSkip(t);
    return `[${t.id}] ${(skip ? "NOT REACHED" : t.status.toUpperCase()).padEnd(11)} ${t.title} → ${t.assignTo}${t.group ? ` (${t.group})` : ""}`
      + ` · created ${t.createdAt} · updated ${t.updatedAt}`
      + (t.toolScope ? " · tools restricted" : "")
      + (cost && cost.usd > 0 ? ` · ${usdText(cost.usd)}${cost.partial ? "+" : ""}${cost.runs > 1 ? ` over ${cost.runs} runs` : ""}` : "")
      + (timing.finished && timing.runs ? ` · work ${formatTimingMs(timing.workMs)} of ${formatTimingMs(timing.totalMs)} in all` : "")
      + (failure ? ` — failed (${failure.kind}): ${failure.reason.slice(0, 300)}${failure.retryable ? "" : " (not retried)"}` : "")
      + (rateLimitWaiting(t) ? ` — rate limited by ${t.rateLimit!.provider}, retry at ${t.rateLimit!.retryAt}` : "")
      + (t.status === "pending" && polpo.getTaskQueueReason?.(t.id) ? ` — ${polpo.getTaskQueueReason!(t.id)!.message.replace(/^Queued: /, "queued: ")}` : "")
      + (t.status === "cancelled" ? ` — cancelled${t.cancellation?.by ? ` by ${t.cancellation.by}` : ""}${t.cancellation?.reason ? `: ${t.cancellation.reason.slice(0, 200)}` : ""} (stopped on purpose, not a failure)` : "")
      + (skip ? ` — ${taskSkipLabel(skip)} (closed without running: not work done)` : "");
  });
  return `${tasks.length} task(s)${window.length ? ` ${window.join(", ")}` : ""}${shown.length < tasks.length ? `, newest ${shown.length} shown` : ""} (now ${new Date(now).toISOString()}):\n${lines.join("\n")}`;
}

async function execGetTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const store = polpo.getStore();
  let task;
  if (args.id) task = await store.getTask(args.id as string);
  if (!task && args.title) {
    const needle = (args.title as string).toLowerCase();
    task = (await store.getAllTasks()).find(t => t.title.toLowerCase().includes(needle));
  }
  if (!task) return "Task not found.";
  const summary: string[] = [];
  const failure = taskFailure(task);
  if (failure) summary.push(`Failed: ${describeTaskFailure(failure)}`);
  if (rateLimitWaiting(task)) {
    summary.push(`Rate limited by ${task.rateLimit!.provider}: it runs again at ${task.rateLimit!.retryAt} on its own (${task.rateLimit!.retries}/${RATE_LIMIT_MAX_RETRIES} rate limits in a row; these waits do not count as retries).`);
  }
  const queue = task.status === "pending" ? polpo.getTaskQueueReason?.(task.id) : undefined;
  if (queue?.reason === "external") {
    summary.push(`${queue.message} since ${queue.since}: Polpo never runs it; an outside worker claims it through /api/v1/external (no slot or computer cap applies).`);
  } else if (queue) {
    summary.push(`${queue.message} since ${queue.since}: it starts by itself when a slot frees${queue.reason === "computer"
      ? " (raise the computer's cap with computer_save maxConcurrentRuns, or give the agent another computer)"
      : queue.reason === "agent" ? " (raise the agent's maxConcurrency with update_agent)" : " (settings.maxConcurrency)"}.`);
  }
  if (task.status === "cancelled") {
    const c = task.cancellation;
    summary.push(`Cancelled${c?.by ? ` by ${c.by}` : ""}${c?.at ? ` at ${c.at}` : ""}${c?.reason ? `: ${c.reason}` : ""}. It was stopped on purpose: never call it failed. retry_task runs it again.`);
  }
  const skip = taskSkip(task);
  if (skip) summary.push(`${taskSkipLabel(skip)}${skip.answer ? ` (answer: ${skip.answer})` : ""}: it was closed (status done) without running. Say it was not reached, never that it was done.`);
  if (task.dependsOn?.length) {
    const { tasks: deps, missing } = resolveDependencies(task, await store.getAllTasks());
    summary.push(`Depends on: ${[...deps.map((d) => `${d.title} [${taskSkip(d) ? "not reached" : d.status}] (${d.id})`), ...missing.map((m) => `${m} [missing]`)].join(", ")}`);
  }
  try {
    const approvals = await polpo.getTaskApprovals(task.id);
    if (approvals.length) {
      summary.push("Approval gates (the latest resolution and its note reach the tasks that depend on it):",
        ...approvals.map((a) => `- ${a.gateName}: ${a.status}${a.resolvedBy ? ` by ${a.resolvedBy}` : ""}${a.resolvedAt ? ` at ${a.resolvedAt}` : ""}${a.note ? ` — note: ${a.note}` : ""}`));
    }
  } catch { /* no approval store */ }
  if (task.toolScope) {
    let connectors: Parameters<typeof describeTaskToolScope>[1] = [];
    try { connectors = connectorManagerFor(polpo).store.list(); } catch { /* no connectors file */ }
    summary.push(`Tools: ${describeTaskToolScope(task.toolScope, connectors)}`);
  }
  summary.push(task.engineOverride
    ? `Engine override (this task only): ${describeTaskEngineOverride(task.engineOverride)}; the rest as the agent`
    : "Engine: effort and model as the agent (no override)");
  {
    // where its output files go: the outputs cascade (instance → agent → mission → task)
    const agent = (await polpo.getAgents()).find((a) => a.name === task!.assignTo);
    const mission = task.missionId ? await polpo.getMission(task.missionId).catch(() => undefined) : undefined;
    const out = resolveOutputStorage({ instance: polpo.getConfig()?.settings?.outputs, agent: agent?.outputStorage, mission: mission?.outputStorage, task: task.outputStorage });
    summary.push(`Outputs: ${out.storage === "bucket" ? "moved to the bucket when it finishes" : "kept on this server"} (from ${out.source}${task.outputStorage ? ", set on the task" : ""})${out.problem ? ` — ${out.problem}` : ""}`);
  }
  // both ways: the runs' working time, and creation → end (queue, waits and pauses included)
  summary.push(`Time: ${describeTaskTiming(computeTaskTiming(task))}`);
  if (task.runs?.length) {
    summary.push(describeTaskCost(computeTaskCost(task), { perRun: true }));
    summary.push("Runs (where and with what, newest last):", ...task.runs.map((r) => `- ${describeTaskRun(r)}`));
  }
  return `${JSON.stringify(task, null, 2)}${summary.length ? `\n\n${summary.join("\n")}` : ""}`;
}

async function execListMissions(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  let missions = await polpo.getAllMissions();
  if (args.status) missions = missions.filter(p => p.status === args.status);
  if (missions.length === 0) return "No missions found.";
  const costs = await polpo.getMissionCostSummaries(missions).catch(() => ({} as Record<string, MissionCostSummary>));
  const money = (v: number) => (v === 0 ? "$0" : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);
  const lines = missions.map(p => {
    const c = costs[p.id];
    const cost = c ? ` · ${money(c.usd)}${c.partial ? "+" : ""}${p.budgetUsd !== undefined ? ` of ${money(p.budgetUsd)}${c.usd >= p.budgetUsd ? " (over budget)" : ""}` : ""}` : "";
    return `[${p.id}] ${p.status.toUpperCase().padEnd(10)} ${p.name}${p.pauseReason === "budget" ? " (paused: budget)" : ""}${cost}${p.prompt ? ` — "${p.prompt.slice(0, 60)}"` : ""}`;
  });
  return `${missions.length} mission(s):\n${lines.join("\n")}`;
}

async function execGetMission(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  let mission;
  if (args.id) mission = await polpo.getMission(args.id as string);
  if (!mission && args.name) {
    mission = await polpo.getMissionByName(args.name as string);
    if (!mission) {
      const needle = (args.name as string).toLowerCase();
      mission = (await polpo.getAllMissions()).find(p => p.name.toLowerCase().includes(needle));
    }
  }
  if (!mission) return "Mission not found.";
  const cost = await polpo.getMissionCost(mission.id).catch(() => undefined);
  // its tasks' progress: a task a decision node left out is "not reached", never done
  const own = (await polpo.getStore().getAllTasks()).filter((t) => t.missionId === mission.id);
  const tally = countTaskOutcomes(own);
  const notReached = own.map((t) => ({ t, s: taskSkip(t) })).filter((x) => x.s);
  const progress = own.length
    ? `Tasks: ${tally.done} done, ${tally.failed} failed${tally.cancelled ? `, ${tally.cancelled} cancelled` : ""}, ${tally.active} running, ${tally.total - tally.done - tally.failed - tally.cancelled - tally.active - tally.notReached} waiting${tally.notReached ? `, ${tally.notReached} not reached` : ""} (of ${tally.total})`
      + (notReached.length ? `\nNot reached (a decision took another branch; closed without running): ${notReached.map((x) => `${x.t.title} — ${taskSkipLabel(x.s!)}`).join("; ")}` : "")
    : "";
  return `${JSON.stringify(cost ? { ...mission, cost } : mission, null, 2)}${cost ? `\n\n${describeMissionCost(cost)}` : ""}${progress ? `\n\n${progress}` : ""}`;
}

async function execListAgents(polpo: Orchestrator): Promise<string> {
  const agents = await polpo.getAgents();
  if (agents.length === 0) return "No agents configured.";
  const lines = agents.map(a => {
    const dn = a.identity?.displayName;
    const parts = [`• ${a.name}${dn ? ` (${dn})` : ""}`];
    if (a.role) parts.push(`— ${a.role}`);
    // the model it runs, with its engine: [claude-sonnet-4-6 (Claude Code · CLI)]
    parts.push(`[${modelWithEngineText(agentEffectiveModel(a), agentEngineIdOf(a.engine), "default model")}]`);
    if (a.reportsTo) parts.push(`→ reports to: ${a.reportsTo}`);
    if (a.skills?.length) parts.push(`skills: ${a.skills.join(", ")}`);
    if (a.systemPrompt) parts.push("(has system prompt)");
    return parts.join(" ");
  });
  return `${agents.length} agent(s):\n${lines.join("\n")}`;
}

async function execGetTeams(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  if (args.name) {
    const team = await polpo.getTeam(args.name as string);
    if (!team) return `Error: Team "${args.name}" not found.`;
    return JSON.stringify(team, null, 2);
  }
  const teams = await polpo.getTeams();
  return JSON.stringify(teams, null, 2);
}

async function execGetMemory(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agent = args.agent as string | undefined;
  if (agent) {
    if (!await polpo.hasAgentMemory(agent)) return `No memory found for agent "${agent}".`;
    const content = await polpo.getAgentMemory(agent);
    return content || "(empty)";
  }
  if (!await polpo.hasMemory()) return "No shared memory configured.";
  const content = await polpo.getMemory();
  return content || "(empty)";
}

function execGetConfig(polpo: Orchestrator): string {
  const config = polpo.getConfig();
  if (!config) return "No configuration loaded.";
  // Never put bot tokens, API keys, webhook secrets or DB passwords in the LLM context.
  return JSON.stringify(redactSecrets(config), null, 2);
}

async function execListApprovals(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const getAllApprovals = polpo.getAllApprovals;
  if (!getAllApprovals) return "Approval system not active.";
  const approvals = args.status
    ? await getAllApprovals.call(polpo, args.status as ApprovalStatus)
    : await getAllApprovals.call(polpo);
  if (!approvals || approvals.length === 0) return "No approval requests found.";
  const lines = await Promise.all(approvals.map(async (a: { id: string; status: string; gateName: string; taskId?: string }) => {
    const head = `[${a.id}] ${a.status.toUpperCase().padEnd(8)} gate: ${a.gateName}${a.taskId ? ` task: ${a.taskId}` : ""}`;
    // A pending request: what is asked and with what material (the chat shows its card too).
    if (a.status !== "pending" || typeof polpo.getApprovalContext !== "function") return head;
    const ctx = await polpo.getApprovalContext(a.id).catch(() => undefined);
    return ctx ? `${head}\n    ${approvalContextLine(ctx)}` : head;
  }));
  return `${approvals.length} approval(s):\n${lines.join("\n")}`;
}

function execListCheckpoints(polpo: Orchestrator): string {
  const getCheckpoints = polpo.getActiveCheckpoints;
  if (!getCheckpoints) return "No checkpoint system active.";
  const checkpoints = getCheckpoints.call(polpo);
  if (!checkpoints || checkpoints.length === 0) return "No active checkpoints.";
  const lines = checkpoints.map((c: { group: string; checkpointName: string; reachedAt: string }) =>
    `• ${c.checkpointName} (group: ${c.group}, reached: ${c.reachedAt})`
  );
  return `${checkpoints.length} checkpoint(s):\n${lines.join("\n")}`;
}

function execListDelays(polpo: Orchestrator): string {
  const delays = polpo.getActiveDelays();
  if (!delays || delays.length === 0) return "No active delays.";
  const lines = delays.map((d: { group: string; delayName: string; startedAt: string; expiresAt: string; delay: { duration: string } }) =>
    `• ${d.delayName} (group: ${d.group}, duration: ${d.delay.duration}, started: ${d.startedAt}, expires: ${d.expiresAt})`
  );
  return `${delays.length} delay(s):\n${lines.join("\n")}`;
}

async function execGetLogs(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const logStore = polpo.getLogStore?.();
  if (!logStore) return "Log store not available.";
  if (args.sessionId) {
    try {
      const entries = await logStore.getSessionEntries(args.sessionId as string);
      if (!entries || entries.length === 0) return `No log entries for session ${args.sessionId}.`;
      return entries.map((e) => `[${e.ts}] ${e.event}: ${JSON.stringify(e.data)}`).join("\n");
    } catch {
      return `Session ${args.sessionId} not found.`;
    }
  }
  try {
    const sessions = await logStore.listSessions();
    if (!sessions || sessions.length === 0) return "No log sessions.";
    return sessions.map((s) => `[${s.sessionId}] started: ${s.startedAt} (${s.entries} entries)`).join("\n");
  } catch {
    return "Unable to list log sessions.";
  }
}

// ═══════════════════════════════════════════════════════
//  TASK IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

async function execCreateTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const resolved = resolveAgentName(agents, args.assignTo as string);
  if ("error" in resolved) return resolved.error;
  const agentName = resolved.name;
  const dependsOn = args.dependsOn as string[] | undefined;
  // a dependency that does not exist would keep the task pending for ever
  const missing: string[] = [];
  for (const id of new Set(dependsOn ?? [])) if (!(await polpo.getStore().getTask(id))) missing.push(id);
  if (missing.length) return `Error: dependsOn: there is no task ${missing.map((id) => `"${id}"`).join(", ")} (give the ids of existing tasks: list_tasks).`;
  const task = await polpo.addTask({
    title: args.title as string,
    description: args.description as string,
    assignTo: agentName,
    dependsOn,
    group: args.group as string | undefined,
    expectations: args.expectations as any[] | undefined,
    sideEffects: args.sideEffects as boolean | undefined,
    ...(args.draft === true ? { draft: true } : {}),
    ...(args.toolScope !== undefined && args.toolScope !== null ? { toolScope: args.toolScope } : {}),
    ...((typeof args.computer === "string" && args.computer) || Object.keys(machineFromToolArgs(args)).length
      ? { sandbox: { ...(typeof args.computer === "string" && args.computer ? { computer: args.computer } : {}), ...machineFromToolArgs(args) } }
      : {}),
    ...(engineOverrideFromToolArgs(args) ? { engineOverride: engineOverrideFromToolArgs(args) } : {}),
    ...(outputStorageArg(args.outputStorage) ? { outputStorage: outputStorageArg(args.outputStorage) } : {}),
  }).catch((err: unknown) => err instanceof TaskToolScopeError || err instanceof TaskComputerError || err instanceof TaskEngineOverrideError ? err : Promise.reject(err));
  if (task instanceof TaskEngineOverrideError) return `Error: ${task.message} ${ENGINE_OVERRIDE_FIX} The task was NOT created.`;
  if (task instanceof TaskComputerError) return `Error: ${task.message} The task was NOT created: ask the person which computer to use (or add it to the agent with update_agent first).`;
  if (task instanceof TaskToolScopeError) return `Error: ${task.message}. ${toolScopeFix(task, agentName)} The task was NOT created: do not tell the person it was, nor that it is limited.`;
  const scoped = task.toolScope
    ? ` — tools ${describeTaskToolScope(task.toolScope, connectorManagerFor(polpo).store.list())}`
    : " — tools: everything the agent has (no toolScope set)";
  return `Task created: [${task.id}] "${task.title}" → ${task.assignTo}${task.sandbox?.computer ? ` on computer ${task.sandbox.computer}` : ""}${task.engineOverride ? ` — engine override: ${describeTaskEngineOverride(task.engineOverride)}` : ""}${task.status === "draft" ? " (draft: not started; update_task with start: true starts it)" : ""}${scoped}`;
}

/** How to fix a rejected tool scope: grant the connectors first (a scope never grants), else narrow less. */
function toolScopeFix(err: TaskToolScopeError, agentName?: string): string {
  const grants = err.missingGrants ?? [];
  if (grants.length) {
    const byAgent = new Map<string, string[]>();
    for (const g of grants) byAgent.set(g.agent, [...(byAgent.get(g.agent) ?? []), g.id]);
    const lines = [...byAgent].map(([agent, ids]) => `agent "${agent}" has no access to ${ids.map((id) => grants.find((g) => g.id === id)!.label).join(", ")}`
      + ` (connector_update_access ${ids.map((id) => `{ id: "${id}", addAgents: ["${agent}"] }`).join(", ")})`);
    return `A tool scope never grants: ${lines.join("; ")}. Offer the person to grant the access first; once they agree and it is granted, set the scope again.`;
  }
  return `The scope may only narrow what ${agentName ? `"${agentName}"` : "the agent"} has: check connectors_list({ agent${agentName ? `: "${agentName}"` : ""} }) and its allowedTools.`;
}

async function execUpdateTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const taskId = args.taskId as string;
  const task = await polpo.getStore().getTask(taskId);
  if (!task) return `Error: Task "${taskId}" not found.`;

  const changes: string[] = [];
  if (args.description) {
    await polpo.updateTaskDescription(taskId, args.description as string);
    changes.push("description");
  }
  if (args.assignTo) {
    const agents = await polpo.getAgents();
    const resolved = resolveAgentName(agents, args.assignTo as string);
    if ("error" in resolved) return resolved.error;
    await polpo.updateTaskAssignment(taskId, resolved.name);
    changes.push(`assignment → ${resolved.name}`);
  }
  if (args.expectations) {
    await polpo.updateTaskExpectations(taskId, args.expectations as any[]);
    changes.push("expectations");
  }
  if (args.sideEffects !== undefined) {
    await polpo.getStore().updateTask(taskId, { sideEffects: args.sideEffects as boolean });
    changes.push(`sideEffects → ${args.sideEffects}`);
  }
  if (args.toolScope !== undefined) {
    try {
      const updated = await polpo.updateTaskToolScope(taskId, args.toolScope);
      changes.push(`tools → ${describeTaskToolScope(updated.toolScope, connectorManagerFor(polpo).store.list())}`);
    } catch (err) {
      if (err instanceof TaskToolScopeError) return `Error: ${err.message}. ${toolScopeFix(err, task.assignTo)} The tool scope was NOT changed.${changes.length ? ` (Already changed: ${changes.join(", ")}.)` : ""}`;
      throw err;
    }
  }
  const machine = machineFromToolArgs(args);
  if (args.computer !== undefined || Object.keys(machine).length) {
    try {
      // only the computer (and the machine params given) change: the task's other sandbox settings stay
      const { computer: previous, ...others } = task.sandbox ?? {};
      const computer = args.computer !== undefined ? args.computer : previous;
      const rest = { ...others, ...machine };
      const next = typeof computer === "string" && computer ? { ...rest, computer } : Object.keys(rest).length ? rest : null;
      const updated = await polpo.updateTaskSandbox(taskId, next);
      if (args.computer !== undefined) changes.push(`computer → ${updated.sandbox?.computer ?? "the agent's default"}`);
      for (const [k, v] of Object.entries(machine)) changes.push(`sandbox.${k} → ${String(v)}`);
    } catch (err) {
      if (err instanceof TaskComputerError) return `Error: ${err.message} The computer was NOT changed.${changes.length ? ` (Already changed: ${changes.join(", ")}.)` : ""}`;
      throw err;
    }
  }
  // effort / model change only what is given (the other stays); inheritEngine drops both
  const nextEngine = args.inheritEngine === true ? null : engineOverrideFromToolArgs(args, task.engineOverride);
  if (nextEngine !== undefined) {
    try {
      const updated = await polpo.updateTaskEngineOverride(taskId, nextEngine);
      changes.push(`engine → ${updated.engineOverride ? describeTaskEngineOverride(updated.engineOverride) : "the agent's effort and model"}`);
    } catch (err) {
      if (err instanceof TaskEngineOverrideError) return `Error: ${err.message} ${ENGINE_OVERRIDE_FIX} The engine override was NOT changed.${changes.length ? ` (Already changed: ${changes.join(", ")}.)` : ""}`;
      throw err;
    }
  }
  const outputStorage = outputStorageArg(args.outputStorage);
  if (outputStorage !== undefined) {
    await polpo.getStore().updateTask(taskId, { outputStorage: outputStorage ?? undefined });
    changes.push(`outputs → ${outputStorage ?? "inherit"} (files already moved stay in the bucket)`);
  }
  if (args.start === true) {
    if (task.status !== "draft") return `Error: Task ${taskId} is ${task.status}, not a draft: only drafts can be started.${changes.length ? ` (Already changed: ${changes.join(", ")}.)` : ""}`;
    try {
      // a draft of a finished mission reopens it (else it is never scheduled); a cancelled one refuses
      await polpo.startDraftTask(taskId);
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}${changes.length ? ` (Already changed: ${changes.join(", ")}.)` : ""}`;
    }
    changes.push("started (draft → pending)");
  }
  if (changes.length === 0) return "No changes specified.";
  return `Task ${taskId} updated: ${changes.join(", ")}`;
}

async function execDeleteTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const taskId = args.taskId as string;
  const deleted = await polpo.deleteTask(taskId);
  return deleted ? `Task ${taskId} deleted.` : `Error: Task "${taskId}" not found.`;
}

async function execDeleteTasks(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  let filter: (t: { status: string; group?: string }) => boolean;
  if (args.all) {
    filter = () => true;
  } else if (args.status && args.group) {
    filter = (t) => t.status === args.status && t.group === args.group;
  } else if (args.status) {
    filter = (t) => t.status === args.status;
  } else if (args.group) {
    filter = (t) => t.group === args.group;
  } else {
    return "Error: Specify at least one filter (status, group) or all=true.";
  }
  const count = await polpo.clearTasks(filter);
  return `Deleted ${count} task(s).`;
}

async function execRetryTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  await polpo.retryTask(args.taskId as string);
  return `Task ${args.taskId} retried — reset to pending.`;
}

async function execSendTaskDirection(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const result = await polpo.sendDirection(
    args.taskId as string,
    args.message as string,
    {
      mode: (args.mode as "auto" | "steer" | "follow_up" | "continue" | undefined) ?? "auto",
      confirmSideEffects: args.confirmSideEffects as boolean | undefined,
    },
  );
  const reopened = result.reopenedMission
    ? ` Mission "${result.reopenedMission.name}" was ${result.reopenedMission.prevStatus} and is active again while the task runs.`
    : "";
  return `Direction sent to task ${args.taskId} using ${result.action} mode.${reopened}`;
}

async function execKillTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : undefined;
  const killed = await polpo.killTask(args.taskId as string, { ...(reason ? { reason } : {}), ...(args.cascade === false ? { cascade: false } : {}) });
  if (!killed) return `Task ${args.taskId} not found.`;
  const list = (refs: Array<{ id: string; title: string }>) => refs.map((r) => `"${r.title}" (${r.id})`).join(", ");
  const chain = killed.cascaded.length
    ? ` Cancelled with it (they depended on it): ${list(killed.cascaded)}.`
    : killed.waiting.length ? ` Its dependents stay pending (not cancelled): ${list(killed.waiting)}; they run once it is retried and done, or once their dependsOn points at another task.` : "";
  return `Task ${args.taskId} stopped: it is cancelled (not failed). retry_task runs it again.${chain}`;
}

async function execPauseTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : undefined;
  try {
    const task = await polpo.pauseTask(args.taskId as string, { ...(reason ? { reason } : {}) });
    return `Task "${task.title}" (${task.id}) paused (was ${task.pause?.from ?? "active"})`
      + `${task.pause?.runId ? ": its run was stopped and continues where it was when resumed" : ""}. Resume it with resume_task.`;
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function execResumeTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const message = typeof args.message === "string" && args.message.trim() ? args.message.trim() : undefined;
  try {
    const r = await polpo.resumeTask(args.taskId as string, { ...(message ? { message } : {}) });
    return `Task "${r.task.title}" (${r.task.id}) resumed: pending again${r.continued ? ", its stopped run continues where it was" : ""}.`;
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function execReassessTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  await polpo.reassessTask(args.taskId as string);
  return `Reassessment started for task ${args.taskId}.`;
}

async function execForceFailTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  await polpo.forceFailTask(args.taskId as string);
  return `Task ${args.taskId} force-failed.`;
}

// ═══════════════════════════════════════════════════════
//  MISSION IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

async function execCreateMission(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  // data arrives as a structured object from the tool call — serialize to JSON for the store
  const dataObj = args.data;
  const dataStr = typeof dataObj === "string" ? dataObj : JSON.stringify(dataObj);

  // Validate with Zod schema as safety net
  try {
    const parsed = typeof dataObj === "string" ? JSON.parse(dataObj) : dataObj;
    parseMissionDocument(parsed);
  } catch (e: any) {
    return `Error: ${e.message}`;
  }

  const budget = args.budgetUsd;
  if (budget !== undefined && !isValidBudgetUsd(budget)) return "Error: budgetUsd must be a positive number of USD.";
  const mission = await polpo.saveMission({
    data: dataStr,
    name: args.name as string,
    prompt: args.prompt as string | undefined,
    status: "draft",
    ...(budget !== undefined ? { budgetUsd: budget } : {}),
    ...(outputStorageArg(args.outputStorage) ? { outputStorage: outputStorageArg(args.outputStorage)! } : {}),
  }).catch((err: unknown) => err instanceof TaskToolScopeError ? err : Promise.reject(err));
  if (mission instanceof TaskToolScopeError) return `Error: ${mission.message}. ${toolScopeFix(mission)} The mission was NOT created.`;
  return `Mission created: [${mission.id}] "${mission.name}" (draft)${mission.budgetUsd !== undefined ? `, budget $${mission.budgetUsd}` : ""}`;
}

async function execUpdateMission(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const missionId = args.missionId as string;
  const mission = await polpo.getMission(missionId);
  if (!mission) return `Error: Mission "${missionId}" not found.`;
  const updates: Record<string, unknown> = {};
  if (args.name) updates.name = args.name;
  if (args.data) updates.data = args.data;
  if (args.status) updates.status = args.status;
  if (args.budgetUsd !== undefined) {
    if (args.budgetUsd !== null && !isValidBudgetUsd(args.budgetUsd)) return "Error: budgetUsd must be a positive number of USD (null clears it).";
    updates.budgetUsd = args.budgetUsd ?? undefined;
  }
  if (outputStorageArg(args.outputStorage) !== undefined) updates.outputStorage = outputStorageArg(args.outputStorage) ?? undefined;
  const updated = await polpo.updateMission(missionId, updates as any);
  const budgetNote = "budgetUsd" in updates
    ? ` Budget ${updated.budgetUsd !== undefined ? `$${updated.budgetUsd}` : "cleared"}${mission.pauseReason === "budget" ? ": if it is now under its budget, it goes on by itself within seconds" : ""}.`
    : "";
  return `Mission "${updated.name}" updated.${budgetNote}`;
}

async function execExecuteMission(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const missionId = args.missionId as string;
  const mission = await polpo.getMission(missionId);
  if (!mission) return `Error: Mission "${missionId}" not found.`;
  const result = await polpo.executeMission(missionId);
  return `Mission "${mission.name}" executed: ${result.tasks.length} tasks created in group "${result.group}".`;
}

async function execResumeMission(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const missionId = args.missionId as string;
  const mission = await polpo.getMission(missionId);
  if (!mission) return `Error: Mission "${missionId}" not found.`;
  const result = await polpo.resumeMission(missionId, { retryFailed: args.retryFailed as boolean | undefined });
  return `Mission "${mission.name}" resumed: ${result.retried} retried, ${result.pending} pending.`;
}

async function execAbortMission(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const missionId = args.missionId as string;
  const mission = await polpo.getMission(missionId);
  if (!mission) return `Error: Mission "${missionId}" not found.`;
  // The mission name is its task group; the id keeps other missions with the same name untouched
  const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : undefined;
  const count = await polpo.abortGroup(mission.name, mission.id, { ...(reason ? { reason } : {}) });
  return count > 0 ? `Mission "${mission.name}" aborted: ${count} tasks cancelled (not failed).` : `Mission "${mission.name}" — no active tasks to abort.`;
}

async function execDeleteMission(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const missionId = args.missionId as string;
  const mission = await polpo.getMission(missionId);
  if (!mission) return `Error: Mission "${missionId}" not found.`;
  await polpo.deleteMission(missionId);
  return `Mission "${mission.name}" deleted.`;
}

// ═══════════════════════════════════════════════════════
//  ATOMIC MISSION DATA IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

async function execAddMissionTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.addMissionTask(args.missionId as string, {
      title: args.title as string,
      description: args.description as string,
      assignTo: args.assignTo as string | undefined,
      dependsOn: args.dependsOn as string[] | undefined,
      expectations: args.expectations as unknown[] | undefined,
      expectedOutcomes: args.expectedOutcomes as unknown[] | undefined,
      maxDuration: args.maxDuration as number | undefined,
      ...(args.toolScope ? { toolScope: args.toolScope as import("@polpo-ai/core").TaskToolScope } : {}),
      ...(args.engineOverride ? { engineOverride: args.engineOverride as TaskEngineOverride } : {}),
    });
    const parsed = m.data ? JSON.parse(m.data) : {};
    return `Task "${args.title}" added to mission "${m.name}" (${parsed.tasks?.length ?? "?"} tasks total).`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execUpdateMissionTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const { missionId, taskTitle, ...updates } = args;
    const m = await polpo.updateMissionTask(missionId as string, taskTitle as string, updates);
    return `Task "${taskTitle}" updated in mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execRemoveMissionTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.removeMissionTask(args.missionId as string, args.taskTitle as string);
    const parsed = m.data ? JSON.parse(m.data) : {};
    return `Task "${args.taskTitle}" removed from mission "${m.name}" (${parsed.tasks?.length ?? 0} tasks remaining).`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execReorderMissionTasks(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.reorderMissionTasks(args.missionId as string, args.titles as string[]);
    return `Tasks reordered in mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execAddMissionCheckpoint(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.addMissionCheckpoint(args.missionId as string, {
      name: args.name as string,
      afterTasks: args.afterTasks as string[],
      blocksTasks: args.blocksTasks as string[],
      message: args.message as string | undefined,
    });
    return `Checkpoint "${args.name}" added to mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execUpdateMissionCheckpoint(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const { missionId, checkpointName, ...updates } = args;
    const m = await polpo.updateMissionCheckpoint(missionId as string, checkpointName as string, updates as { name?: string; afterTasks?: string[]; blocksTasks?: string[]; message?: string });
    return `Checkpoint "${checkpointName}" updated in mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execRemoveMissionCheckpoint(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.removeMissionCheckpoint(args.missionId as string, args.checkpointName as string);
    return `Checkpoint "${args.checkpointName}" removed from mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execAddMissionDelay(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.addMissionDelay(args.missionId as string, {
      name: args.name as string,
      afterTasks: args.afterTasks as string[],
      blocksTasks: args.blocksTasks as string[],
      duration: args.duration as string,
      message: args.message as string | undefined,
    });
    return `Delay "${args.name}" (${args.duration}) added to mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execUpdateMissionDelay(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const { missionId, delayName, ...updates } = args;
    const m = await polpo.updateMissionDelay(missionId as string, delayName as string, updates as { name?: string; afterTasks?: string[]; blocksTasks?: string[]; duration?: string; message?: string });
    return `Delay "${delayName}" updated in mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execRemoveMissionDelay(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.removeMissionDelay(args.missionId as string, args.delayName as string);
    return `Delay "${args.delayName}" removed from mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execAddMissionQualityGate(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.addMissionQualityGate(args.missionId as string, {
      name: args.name as string,
      afterTasks: args.afterTasks as string[],
      blocksTasks: args.blocksTasks as string[],
      minScore: args.minScore as number | undefined,
      requireAllPassed: args.requireAllPassed as boolean | undefined,
    });
    return `Quality gate "${args.name}" added to mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execUpdateMissionQualityGate(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const { missionId, gateName, ...updates } = args;
    const m = await polpo.updateMissionQualityGate(missionId as string, gateName as string, updates as { name?: string; afterTasks?: string[]; blocksTasks?: string[]; minScore?: number; requireAllPassed?: boolean });
    return `Quality gate "${gateName}" updated in mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execRemoveMissionQualityGate(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.removeMissionQualityGate(args.missionId as string, args.gateName as string);
    return `Quality gate "${args.gateName}" removed from mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execAddMissionTeamMember(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const { missionId, ...member } = args;
    const m = await polpo.addMissionTeamMember(missionId as string, member as { name: string; role?: string; model?: string });
    return `Team member "${member.name}" added to mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execUpdateMissionTeamMember(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const { missionId, memberName, ...updates } = args;
    const m = await polpo.updateMissionTeamMember(missionId as string, memberName as string, updates as { name?: string; role?: string; model?: string });
    return `Team member "${memberName}" updated in mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execRemoveMissionTeamMember(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.removeMissionTeamMember(args.missionId as string, args.memberName as string);
    return `Team member "${args.memberName}" removed from mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

async function execUpdateMissionNotifications(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  try {
    const m = await polpo.updateMissionNotifications(args.missionId as string, args.notifications as import("../core/types.js").ScopedNotificationRules | null);
    return args.notifications ? `Notification rules updated for mission "${m.name}".` : `Notification rules cleared for mission "${m.name}".`;
  } catch (e) { return `Error: ${(e as Error).message}`; }
}

// ═══════════════════════════════════════════════════════
//  TEAM IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

function getModelProvider(spec: string | undefined): string | undefined {
  if (!spec) return undefined;
  if (spec.includes(":")) return spec.split(":")[0];
  if (spec.includes("/")) return spec.split("/")[0];
  return undefined;
}

function resolveAgentModelForConnectedProvider(polpo: Orchestrator, requested: string | undefined): string | undefined {
  const connectedProviders = detectProviders().filter((provider) => provider.hasKey).map((provider) => provider.name);
  if (connectedProviders.length === 0) return requested;

  const requestedProvider = getModelProvider(requested);
  if (requested && requestedProvider && connectedProviders.includes(requestedProvider)) return requested;

  const orchestratorModel = resolveModelSpec(polpo.getConfig()?.settings?.orchestratorModel);
  const orchestratorProvider = getModelProvider(orchestratorModel);
  if (orchestratorModel && orchestratorProvider && connectedProviders.includes(orchestratorProvider)) {
    return orchestratorModel;
  }

  const fallbackProvider = connectedProviders[0];
  const fallbackModel = listModels(fallbackProvider)[0];
  return fallbackModel ? `${fallbackProvider}:${fallbackModel.id}` : requested;
}

/**
 * engine, computers, defaultComputer, connectorTools and progressiveTools of add_agent / update_agent,
 * checked as the agents API checks them (unknown computers; the engine against the harness settings
 * happens in polpo.addAgent / updateAgent). `clearing` (update): null / [] / "" clear a field.
 */
function agentPlatformFields(polpo: Orchestrator, args: Record<string, unknown>, clearing: boolean): { fields: Record<string, unknown>; warnings: string[] } | { error: string } {
  const computers = Array.isArray(args.computers) ? (args.computers as string[]) : args.computers === null ? null : undefined;
  const defaultComputer = typeof args.defaultComputer === "string" ? args.defaultComputer.trim() : undefined;
  const known = computers?.length || defaultComputer ? (polpo.getConfig?.()?.settings?.computers ?? []).map((c) => c.id) : [];
  const problem = unknownComputersProblem(known, { computers, defaultComputer: defaultComputer === "host" ? undefined : defaultComputer });
  if (problem) return { error: `Error: ${problem} with computer_save (computers_list shows them).` };
  const fields: Record<string, unknown> = {};
  if (args.engine !== undefined) fields.engine = args.engine === "polpo" || args.engine === null ? undefined : args.engine;
  if (args.engineProfile !== undefined) fields.engineProfile = args.engineProfile ?? undefined;
  if (computers !== undefined) fields.computers = computers?.length ? computers : undefined;
  if (defaultComputer !== undefined) fields.defaultComputer = defaultComputer && defaultComputer !== "host" ? defaultComputer : undefined;
  if (args.connectorTools !== undefined) fields.connectorTools = normalizeConnectorTools(args.connectorTools as AgentConfig["connectorTools"]);
  if (args.progressiveTools !== undefined) fields.progressiveTools = args.progressiveTools ?? undefined;
  // notifyChannels: shape errors refuse; a channel not configured yet is a warning
  const warnings: string[] = [];
  if (args.notifyChannels !== undefined) {
    const problems = agentNotifyChannelsProblems(args.notifyChannels);
    if (problems.length) return { error: `Error: ${problems.join("; ")}` };
    const normalized = normalizeAgentNotifyChannels(args.notifyChannels);
    fields.notifyChannels = normalized;
    warnings.push(...agentNotifyChannelWarnings(normalized, Object.keys(polpo.getConfig?.()?.settings?.notifications?.channels ?? {})));
  }
  if (args.notifyRateLimit !== undefined) {
    const n = args.notifyRateLimit;
    if (n !== null && (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 60)) return { error: "Error: notifyRateLimit must be a whole number of messages per minute (1–60)" };
    fields.notifyRateLimit = n ?? undefined;
  }
  if (!clearing) for (const k of Object.keys(fields)) if (fields[k] === undefined) delete fields[k];
  return { fields, warnings };
}

/** Why an agent's engineProfile cannot be used (unknown profile or gateway), as an answer; null when it can (or is unset / cleared). */
async function engineProfileProblemOf(polpo: Orchestrator, selection: unknown): Promise<string | null> {
  if (selection === undefined || selection === null) return null;
  const problem = await engineSelectionProblemFor(polpo, selection);
  return problem ? `Error: engineProfile: ${problem}. engines_list shows the profiles.` : null;
}

/** Why a voice call's engine cannot run the agent's spoken turns, as an answer; null when it can (or has none). */
async function voiceCallEngineProblemOf(polpo: Orchestrator, args: Record<string, unknown>): Promise<string | null> {
  const engine = (args.voiceCall as { engine?: unknown } | null | undefined)?.engine;
  if (engine === undefined || engine === null) return null;
  const problem = await endpointEngineProblemFor(polpo, String(args.name ?? args.agent ?? ""), engine as never, "turn");
  return problem ? `Error: voiceCall.engine: ${problem}. engines_list shows the profiles.` : null;
}

/** An engine the settings refuse (harness not enabled, no computer that can run it) as an answer the model can act on. */
function engineError(err: unknown): string | null {
  if (!(err instanceof Error) || err.name !== "HarnessConfigError") return null;
  return `Error: ${err.message}. Check the harness settings with harnesses_get (enable it / set its credential with harnesses_update), `
    + "give the agent a remote computer (computer_save with kind daytona on Daytona v2, then defaultComputer), or keep engine \"polpo\".";
}

async function execAddAgent(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const existing = await polpo.getAgents();
  // For add_agent, check if agent already exists (by name or displayName)
  const dup = resolveAgent(existing, args.name as string);
  if (dup) {
    return `Error: Agent "${args.name}" already exists (matched "${dup.name}"). Use update_agent to modify.`;
  }
  const teamName = args.team as string | undefined;
  const model = resolveAgentModelForConnectedProvider(polpo, args.model as string | undefined);
  const config: Record<string, unknown> = {
    name: args.name as string,
    role: args.role as string | undefined,
    model,
    systemPrompt: args.systemPrompt as string | undefined,
    skills: args.skills as string[] | undefined,
    suggestions: args.suggestions as Array<string | { title: string; prompt?: string; description?: string }> | undefined,
    allowedPaths: args.allowedPaths as string[] | undefined,
    allowedTools: args.allowedTools as string[] | undefined,
    reportsTo: args.reportsTo as string | undefined,
    talksTo: args.talksTo ? normalizeTalksTo(args.talksTo as AgentTalksTo) : undefined,
    reasoning: args.reasoning as string | undefined,
    maxTurns: args.maxTurns as number | undefined,
    maxConcurrency: args.maxConcurrency as number | undefined,
    browserProfile: args.browserProfile as string | undefined,
    browserEgress: args.browserEgress as string | undefined,
    ...(typeof args.browserHeaded === "boolean" ? { browserHeaded: args.browserHeaded } : {}),
    emailAllowedDomains: args.emailAllowedDomains as string[] | undefined,
    learning: args.learning as AgentConfig["learning"] | undefined,
    voiceReplies: args.voiceReplies as AgentConfig["voiceReplies"] | undefined,
    ...(args.voice ? { voice: args.voice as AgentConfig["voice"] } : {}),
    ...(args.voiceCall ? { voiceCall: args.voiceCall as AgentConfig["voiceCall"] } : {}),
    ...(typeof args.imageModel === "string" && args.imageModel.trim() ? { imageModel: args.imageModel.trim() } : {}),
    drive: args.drive as AgentConfig["drive"] | undefined,
  };
  const platform = agentPlatformFields(polpo, args, false);
  if ("error" in platform) return platform.error;
  const profileProblem = await engineProfileProblemOf(polpo, args.engineProfile);
  if (profileProblem) return profileProblem;
  const voiceEngineProblem = await voiceCallEngineProblemOf(polpo, args);
  if (voiceEngineProblem) return voiceEngineProblem;
  // Strip undefined values so addAgent only receives explicitly set fields
  const cleaned = Object.fromEntries(Object.entries({ ...config, ...platform.fields }).filter(([, v]) => v !== undefined));
  try {
    await polpo.addAgent(cleaned as any, teamName);
  } catch (err) {
    const message = engineError(err);
    if (message) return `${message} The agent was not added.`;
    throw err;
  }
  const engine = (cleaned.engine as { harness?: string } | undefined)?.harness;
  return `Agent "${args.name}" added to ${teamName ? `team "${teamName}"` : "the first team"}`
    + `${engine ? `, engine ${engine}` : ""}${cleaned.defaultComputer ? `, on computer "${cleaned.defaultComputer}"` : ""}.`
    + notifyNotes(cleaned as Partial<AgentConfig>, platform.warnings);
}

async function execRemoveAgent(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const resolved = resolveAgentName(agents, args.name as string);
  if ("error" in resolved) return resolved.error;
  const removed = await polpo.removeAgent(resolved.name);
  return removed ? `Agent "${resolved.name}" removed.` : `Error: Agent "${resolved.name}" not found.`;
}

async function execUpdateAgent(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const existing = resolveAgent(agents, args.name as string);
  if (!existing) {
    const resolved = resolveAgentName(agents, args.name as string);
    return "error" in resolved ? resolved.error : `Error: Agent "${args.name}" not found.`;
  }
  const name = existing.name; // canonical name

  // Handle reportsTo: empty string clears it, undefined keeps existing
  let reportsTo = existing.reportsTo;
  if (typeof args.reportsTo === "string") {
    reportsTo = args.reportsTo.trim() || undefined;
  }

  // Build updates from explicit args, only including fields that were provided
  const updates: Record<string, unknown> = {};
  if (args.role !== undefined) updates.role = args.role as string;
  if (args.model !== undefined) updates.model = resolveAgentModelForConnectedProvider(polpo, args.model as string | undefined);
  if (args.systemPrompt !== undefined) updates.systemPrompt = args.systemPrompt as string;
  if (args.skills !== undefined) updates.skills = args.skills as string[];
  if (args.suggestions !== undefined) updates.suggestions = args.suggestions as Array<string | { title: string; prompt?: string; description?: string }>;
  if (args.allowedPaths !== undefined) updates.allowedPaths = args.allowedPaths as string[];
  if (args.allowedTools !== undefined) updates.allowedTools = args.allowedTools as string[];
  // the agent level of the outputs cascade (inherit: dropped)
  if (outputStorageArg(args.outputStorage) !== undefined) updates.outputStorage = outputStorageArg(args.outputStorage) ?? undefined;
  if (args.reportsTo !== undefined) updates.reportsTo = reportsTo;
  if (args.talksTo !== undefined) {
    const problem = talksToProblem(args.talksTo);
    if (problem) return `Error: ${problem}`;
    updates.talksTo = normalizeTalksTo(args.talksTo as AgentTalksTo);
  }
  if (args.reasoning !== undefined) updates.reasoning = args.reasoning as string;
  if (args.maxTurns !== undefined) updates.maxTurns = args.maxTurns as number;
  if (args.maxConcurrency !== undefined) updates.maxConcurrency = args.maxConcurrency as number;
  if (args.browserProfile !== undefined) updates.browserProfile = args.browserProfile as string;
  if (args.browserEgress !== undefined) updates.browserEgress = (args.browserEgress as string) || undefined;
  if (typeof args.browserHeaded === "boolean") updates.browserHeaded = args.browserHeaded;
  if (args.emailAllowedDomains !== undefined) updates.emailAllowedDomains = args.emailAllowedDomains as string[];
  if (args.team !== undefined) updates.team = args.team as string;
  if (args.learning !== undefined) updates.learning = args.learning as AgentConfig["learning"];
  if (args.drive !== undefined) updates.drive = { ...(existing.drive ?? {}), ...(args.drive as AgentConfig["drive"]) };
  if (args.voiceReplies !== undefined) updates.voiceReplies = args.voiceReplies as AgentConfig["voiceReplies"];
  if (args.voice !== undefined) {
    const bad = agentVoiceProblem(args.voice);
    if (bad) return `Error: ${bad}`;
    updates.voice = args.voice as AgentConfig["voice"];
  }
  if (args.voiceCall !== undefined) updates.voiceCall = (args.voiceCall ?? undefined) as AgentConfig["voiceCall"];
  if (typeof args.imageModel === "string") updates.imageModel = args.imageModel.trim() || undefined;
  let sandboxNote = "";
  if (args.sandbox !== undefined) {
    const requested = (args.sandbox ?? {}) as Record<string, any>;
    if (requested.inherit) {
      // keep only a person's "without isolation" choice
      updates.sandbox = existing.sandbox?.allowLocal ? { allowLocal: true } : undefined;
    } else {
      const { allowLocal: _ignored, inherit: _i, ...rest } = requested;
      const inheritProvider = rest.provider === "inherit";
      if (inheritProvider) delete rest.provider;
      const merged = normalizeSandboxSettings({ ...(existing.sandbox ?? {}), ...rest, allowLocal: existing.sandbox?.allowLocal });
      if (merged && inheritProvider) delete merged.provider;
      updates.sandbox = merged && Object.keys(merged).length ? merged : undefined;
      if ("allowLocal" in requested) sandboxNote = " (running without isolation can only be allowed by a person, in the agent's Sandbox tab)";
    }
  }

  const platform = agentPlatformFields(polpo, args, true);
  if ("error" in platform) return platform.error;
  const profileProblem = await engineProfileProblemOf(polpo, args.engineProfile);
  if (profileProblem) return profileProblem;
  const voiceEngineProblem = await voiceCallEngineProblemOf(polpo, args);
  if (voiceEngineProblem) return voiceEngineProblem;
  Object.assign(updates, platform.fields);

  // versioned: the draft, then (flags or the instance setting) publish and deploy
  // (a host without versioning writes the agent live, as before)
  const versioned = typeof polpo.updateAgentVersioned === "function";
  const mode = args.deploy === true ? "deploy" : args.publish === true ? "publish" : args.publish === false ? "draft"
    : !versioned || polpo.autoDeployApiUpdates() ? "deploy" : "draft";
  delete (updates as Record<string, unknown>).publish;
  delete (updates as Record<string, unknown>).deploy;
  delete (updates as Record<string, unknown>).note;
  let result: Awaited<ReturnType<Orchestrator["updateAgentVersioned"]>>;
  try {
    result = versioned
      ? await polpo.updateAgentVersioned(name, updates as any, {
        actor: "polpo", mode, ...(typeof args.note === "string" && args.note ? { note: args.note } : {}),
      })
      : { agent: await polpo.updateAgent(name, updates as any), draftChanged: false };
  } catch (err) {
    const message = engineError(err) ?? (err instanceof Error && err.name === "AgentVersionError" ? err.message : undefined);
    if (message) return `${message} Nothing was changed.`;
    throw err;
  }
  const changes = Object.keys(args).filter(k => k !== "name" && k !== "publish" && k !== "deploy" && k !== "note").join(", ");
  const where = result.deployed ? ` (version ${result.deployed.to} deployed to production)`
    : result.published && result.deploy?.status === "pending" ? ` (published as ${result.published.version}; not deployed yet: ${result.deploy.message} Status: agent_deploy_gates)`
    : result.published && result.deploy?.status === "blocked" ? ` (published as ${result.published.version} but NOT deployed: ${result.deploy.message})`
    : result.published ? ` (published as ${result.published.version}, not deployed: agent_deploy)`
    : result.draftChanged ? " (saved in the draft, production unchanged: agent_publish)" : "";
  return `Agent "${name}" updated: ${changes}${where}${sandboxNote}`
    + (args.notifyChannels !== undefined || args.allowedTools !== undefined ? notifyNotes({ ...existing, ...updates } as Partial<AgentConfig>, platform.warnings) : "");
}

/** Warnings about notifyChannels (channels not configured) and a reminder when the tool is not in allowedTools. */
function notifyNotes(agent: Partial<AgentConfig>, warnings: string[]): string {
  const notes = [...warnings];
  const hasChannels = agent.notifyChannels === "*" || (Array.isArray(agent.notifyChannels) && agent.notifyChannels.length > 0);
  if (hasChannels && !allowedToolsInclude(agent.allowedTools, AGENT_NOTIFY_TOOL)) {
    notes.push(`send_notification is not in its allowedTools: add it so the agent can post to ${describeAgentNotifyAllowlist(agent.notifyChannels)}`);
  }
  return notes.length ? `\nWarning: ${notes.join("\nWarning: ")}` : "";
}

async function execSandboxStatus(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const { availableProviders, effectiveSandbox } = await import("../sandbox/manager.js");
  const instance = normalizeSandboxSettings(polpo.getConfig()?.settings?.sandbox);
  const describe = (s: EffectiveSandbox) => {
    const limits = Object.entries(s.resources).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(" ");
    const hint = s.provider === "local" ? " (not enforced: no isolation)"
      : s.network.mode === "open" ? " (public destinations only, via proxy)"
      : s.network.mode === "unrestricted" ? " (whole machine network, local services included)" : "";
    const fallback = s.fallback ? ` (WEAKER than set: ${s.fallback.from} is not available on this server)` : "";
    const onComputer = s.computer ? ` on computer "${s.computer.id}"` : "";
    return `${s.provider}${onComputer}${fallback}, network ${s.network.mode}${s.network.allow?.length ? ` [${s.network.allow.join(", ")}]` : ""}${hint}${limits ? `, ${limits}` : ""}`;
  };
  const lines = [
    `Available on this server: ${[...availableProviders()].join(", ")}`,
    `Instance defaults: ${instance ? JSON.stringify(instance) : "none (this machine, network open)"}`,
    `Polpo (run_command): ${describe(effectiveSandbox({ scope: "chat", cascade: { instance }, agentTools: instance?.allowLocal ? [] : undefined }))}`,
  ];
  const wanted = typeof args.agent === "string" ? args.agent : undefined;
  for (const agent of await polpo.getAgents()) {
    if (wanted && agent.name !== wanted) continue;
    const cascade = { instance, agent: normalizeSandboxSettings(agent.sandbox) };
    lines.push(`- ${agent.name}: tasks ${describe(effectiveSandbox({ scope: "task", cascade, agentTools: agent.allowedTools, computers: computerContext(agent, polpo.getConfig()?.settings) }))}; chat ${effectiveSandbox({ scope: "chat", cascade, agentTools: agent.allowedTools, computers: computerContext(agent, polpo.getConfig()?.settings) }).provider}${cascade.agent ? ` (overrides: ${JSON.stringify(cascade.agent)})` : ""}`);
  }
  const refused = polpo.getNetworkDenied?.() ?? [];
  if (refused.length) lines.push(`Refused recently: ${refused.slice(0, 8).map((r) => `${r.host}${r.port ? `:${r.port}` : ""} (${r.agentName ?? "?"}, ${r.reason}, x${r.count})`).join("; ")}. A person can approve them in Settings → Sandbox.`);
  lines.push("Network: the proxy speaks HTTP and SOCKS5 (ssh/git over ssh via GIT_SSH_COMMAND); open and allowlist never reach this machine's own services or private addresses.");
  lines.push("In bwrap commands see only the working directory, granted paths and granted storage mounts: no home (~/.ssh, ~/.gitconfig, gh login), no .polpo, no other projects.");
  return lines.join("\n");
}

async function execListTeams(polpo: Orchestrator): Promise<string> {
  const teams = await polpo.getTeams();
  if (teams.length === 0) return "No teams configured.";
  const lines = teams.map(t => `- ${t.name}: ${t.agents.length} agent(s)${t.description ? ` — ${t.description}` : ""}`);
  return `${teams.length} team(s):\n${lines.join("\n")}`;
}

async function execAddTeam(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const name = args.name as string;
  const existing = await polpo.getTeam(name);
  if (existing) return `Error: Team "${name}" already exists.`;
  await polpo.addTeam({
    name,
    description: args.description as string | undefined,
    agents: [],
  });
  return `Team "${name}" created.`;
}

async function execRemoveTeam(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const name = args.name as string;
  const teams = await polpo.getTeams();
  if (teams.length <= 1) return "Error: Cannot remove the last team.";
  const removed = await polpo.removeTeam(name);
  return removed ? `Team "${name}" removed.` : `Error: Team "${name}" not found.`;
}

async function execRenameTeam(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const oldName = args.oldName as string;
  const newName = args.name as string;
  const team = await polpo.getTeam(oldName);
  if (!team) return `Error: Team "${oldName}" not found.`;
  await polpo.renameTeam(oldName, newName);
  return `Team "${oldName}" renamed to "${newName}".`;
}

// ═══════════════════════════════════════════════════════
//  APPROVAL & CHECKPOINT IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

async function execApproveRequest(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const result = await polpo.approveRequest(
    args.requestId as string,
    "polpo",
    args.note as string | undefined,
  );
  return result ? `Request ${args.requestId} approved.` : `Error: Request "${args.requestId}" not found or already resolved.`;
}

async function execRejectRequest(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const result = await polpo.rejectRequest(
    args.requestId as string,
    args.feedback as string,
    "polpo",
    args.changes === true ? { answer: "revise" } : undefined,
  );
  if (result && args.changes === true) return `Changes asked on ${args.requestId}: the agent works on a new version and asks again.`;
  return result ? `Request ${args.requestId} rejected.` : `Error: Request "${args.requestId}" not found or already resolved.`;
}

async function execResumeCheckpoint(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const resumed = await polpo.resumeCheckpointByMissionId(
    args.missionId as string,
    args.checkpointName as string,
  );
  return resumed ? `Checkpoint "${args.checkpointName}" resumed.` : `Error: Checkpoint not found or already resumed.`;
}

// ═══════════════════════════════════════════════════════
//  SCHEDULING IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

async function execCreateSchedule(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const scheduler = polpo.getScheduler();
  if (!scheduler) return "Error: Scheduler not available (enableScheduler may be false).";
  const missionId = args.missionId as string;
  const mission = await polpo.getMission(missionId);
  if (!mission) return `Error: Mission "${missionId}" not found.`;

  const isRecurring = (args.recurring as boolean) ?? false;
  const problem = scheduleExpressionProblem(String(args.expression ?? ""), { recurring: isRecurring });
  if (problem) return `Error: ${problem}`;
  // Set schedule expression and transition status to scheduled/recurring
  const newStatus = isRecurring ? "recurring" : "scheduled";
  const missionUpdate: Record<string, unknown> = {
    schedule: args.expression as string,
    status: newStatus,
  };
  if (args.endDate !== undefined) {
    missionUpdate.endDate = args.endDate as string;
  }
  const updatedMission = await polpo.updateMission(missionId, missionUpdate as any);

  const entry = scheduler.registerMission(updatedMission);
  if (!entry) return `Error: Could not create schedule. Expression may be invalid or timestamp is in the past.`;
  let result = `Schedule created for mission "${updatedMission.name}" (status: ${updatedMission.status}): ${entry.expression}${entry.recurring ? " (recurring)" : " (one-shot)"}, next run: ${entry.nextRunAt ?? "N/A"}`;
  if (updatedMission.endDate) result += `, ends: ${updatedMission.endDate}`;
  return result;
}

async function execListSchedules(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const scheduler = polpo.getScheduler();
  if (!scheduler) return "Scheduler not available.";
  const all = args.active ? scheduler.getActiveSchedules() : scheduler.getAllSchedules();
  if (all.length === 0) return "No schedules found.";
  const lines = await Promise.all(all.map(async s => {
    const mission = await polpo.getMission(s.missionId);
    const missionName = mission ? mission.name : s.missionId;
    return `[${s.id}] ${s.enabled ? "ACTIVE" : s.nextRunAt ? "PAUSED" : "DONE"} mission: "${missionName}" expr: ${s.expression}${s.recurring ? " (recurring)" : ""} next: ${s.nextRunAt ?? "N/A"}`
      + `${s.lastRunAt ? ` last: ${s.lastRunAt}` : ""}${s.lastOutcome ? ` outcome: ${s.lastOutcome}` : ""}${s.lastError ? ` (${s.lastError})` : ""}`
      + `${s.missedRuns ? ` missed while down: ${s.missedRuns}` : ""} catch-up: ${s.catchUp ?? "once"}`;
  }));
  return `${all.length} schedule(s):\n${lines.join("\n")}`;
}

async function execDeleteSchedule(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const scheduler = polpo.getScheduler();
  if (!scheduler) return "Error: Scheduler not available.";
  const missionId = args.missionId as string;
  const deleted = scheduler.unregisterMission(missionId);
  if (!deleted) return `Error: No schedule found for mission "${missionId}".`;
  // Clear schedule from the mission and reset status to draft
  await polpo.updateMission(missionId, { schedule: undefined, status: "draft" });
  return `Schedule for mission "${missionId}" deleted. Mission status reset to draft.`;
}

async function execUpdateSchedule(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const scheduler = polpo.getScheduler();
  if (!scheduler) return "Error: Scheduler not available.";
  const missionId = args.missionId as string;
  const existing = scheduler.getScheduleByMissionId(missionId);
  if (!existing) return `Error: No schedule found for mission "${missionId}".`;

  const changes: string[] = [];
  if (args.expression !== undefined) {
    const problem = scheduleExpressionProblem(String(args.expression), { recurring: (args.recurring as boolean | undefined) ?? existing.recurring });
    if (problem) return `Error: ${problem}`;
  }
  if (args.expression !== undefined) {
    // Re-register with new expression
    const mission = await polpo.getMission(missionId);
    if (!mission) return `Error: Mission "${missionId}" not found.`;
    // Determine new status based on recurring flag
    const isRecurring = (args.recurring as boolean) ?? existing.recurring;
    const newStatus = isRecurring ? "recurring" : "scheduled";
    const updated = await polpo.updateMission(missionId, {
      schedule: args.expression as string,
      status: newStatus,
    });
    scheduler.rescheduleMission(updated);
    changes.push(`expression: ${args.expression}`);
    if (args.recurring !== undefined) changes.push(`mode: ${isRecurring ? "recurring" : "one-shot"}`);
  }
  if (args.recurring !== undefined && args.expression === undefined) {
    const isRecurring = args.recurring as boolean;
    existing.recurring = isRecurring;
    const newStatus = isRecurring ? "recurring" : "scheduled";
    await polpo.updateMission(missionId, { status: newStatus });
    // Re-register to pick up the new recurring flag
    const mission = await polpo.getMission(missionId);
    if (mission) {
      scheduler.rescheduleMission(mission);
    }
    changes.push(`mode: ${isRecurring ? "recurring" : "one-shot"}`);
  }
  if (args.enabled !== undefined) {
    scheduler.setEnabled(missionId, args.enabled as boolean);
    changes.push(`enabled: ${args.enabled}`);
  }
  if (args.endDate !== undefined) {
    const endDate = (args.endDate as string).trim() || undefined;
    await polpo.updateMission(missionId, { endDate } as any);
    changes.push(endDate ? `endDate: ${endDate}` : "endDate: removed");
  }
  if (changes.length === 0) return "No changes specified.";
  return `Schedule for mission "${missionId}" updated: ${changes.join(", ")}`;
}

// ═══════════════════════════════════════════════════════
//  NOTIFICATION RULE IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

function execAddNotificationRule(polpo: Orchestrator, args: Record<string, unknown>): string {
  const router = polpo.getNotificationRouter();
  if (!router) return "Error: Notification system not configured.";

  const ruleId = `rule-${Date.now().toString(36)}`;
  let condition;
  if (args.condition) {
    try {
      condition = JSON.parse(args.condition as string);
    } catch {
      return "Error: Invalid condition JSON.";
    }
  }

  const rule = {
    id: ruleId,
    name: args.name as string,
    events: args.events as string[],
    channels: (args.channels as string[] | undefined) ?? [],
    condition,
    severity: (args.severity as "info" | "warning" | "critical" | undefined) ?? "info",
    cooldownMs: args.cooldownMs as number | undefined,
    actions: args.actions as any[] | undefined,
  };

  router.addRule(rule);
  const parts = [`Rule "${rule.name}" [${ruleId}] created: events=${rule.events.join(",")}`];
  if (rule.channels.length) parts.push(`channels=${rule.channels.join(",")}`);
  if (rule.actions?.length) parts.push(`actions=${rule.actions.map((a: any) => a.type).join(",")}`);
  return parts.join(", ");
}

function execListNotificationRules(polpo: Orchestrator): string {
  const router = polpo.getNotificationRouter();
  if (!router) return "Notification system not configured.";
  const rules = router.getRules();
  if (rules.length === 0) return "No notification rules configured.";
  const lines = rules.map(r => {
    let line = `[${r.id}] "${r.name}" events=${r.events.join(",")} channels=${r.channels.join(",")}`;
    if (r.condition) line += " (has condition)";
    if (r.cooldownMs) line += ` cooldown=${r.cooldownMs}ms`;
    if ((r as any).actions?.length) line += ` actions=${(r as any).actions.length}`;
    return line;
  });
  return `${rules.length} rule(s):\n${lines.join("\n")}`;
}

function execRemoveNotificationRule(polpo: Orchestrator, args: Record<string, unknown>): string {
  const router = polpo.getNotificationRouter();
  if (!router) return "Error: Notification system not configured.";
  const removed = router.removeRule(args.ruleId as string);
  return removed ? `Rule "${args.ruleId}" removed.` : `Error: Rule "${args.ruleId}" not found.`;
}

function execSendNotification(polpo: Orchestrator, args: Record<string, unknown>): string {
  const router = polpo.getNotificationRouter();
  if (!router) return "Error: Notification system not configured.";

  // Fire and forget — sendDirect is async but we return immediately with confirmation
  router.sendDirect({
    channel: args.channel as string,
    title: args.title as string,
    body: args.body as string,
    severity: args.severity as "info" | "warning" | "critical" | undefined,
    delayMs: args.delayMs as number | undefined,
    ...(args.to || args.thread_ts ? { target: {
      ...(typeof args.to === "string" && args.to ? { chatId: args.to } : {}),
      ...(typeof args.thread_ts === "string" && args.thread_ts ? { threadTs: args.thread_ts } : {}),
    } } : {}),
  }).catch((err) => {
    // Error is emitted as notification:failed event
  });

  const delay = args.delayMs as number | undefined;
  return delay
    ? `Notification scheduled to "${args.channel}" in ${delay}ms.`
    : `Notification sent to "${args.channel}".`;
}

// ═══════════════════════════════════════════════════════
//  TASK WATCHER IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

async function execWatchTask(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const watcherMgr = polpo.getWatcherManager();
  if (!watcherMgr) return "Error: Watcher manager not available.";

  const taskId = args.taskId as string;
  const task = await polpo.getStore().getTask(taskId);
  if (!task) return `Error: Task "${taskId}" not found.`;

  const targetStatus = args.targetStatus as string;
  const validStatuses = ["pending", "assigned", "in_progress", "review", "done", "failed", "awaiting_approval", "paused", "cancelled"];
  if (!validStatuses.includes(targetStatus)) {
    return `Error: Invalid target status "${targetStatus}". Valid: ${validStatuses.join(", ")}`;
  }

  // Check if the task is already at the target status
  if (task.status === targetStatus) {
    return `Warning: Task "${task.title}" is already in "${targetStatus}" status. Watcher will not fire. Consider executing the action directly.`;
  }

  const action = args.action as any;
  const watcher = watcherMgr.create({
    taskId,
    targetStatus: targetStatus as any,
    action,
  });
  return `Watcher created: [${watcher.id}] watching task "${task.title}" for status "${targetStatus}" → action: ${action.type}`;
}

const WAITABLE_TASK_STATUSES: TaskStatus[] = [
  "draft",
  "pending",
  "awaiting_approval",
  "assigned",
  "in_progress",
  "review",
  "done",
  "failed",
  "paused",
  "cancelled",
];
const TERMINAL_TASK_STATUSES = new Set<TaskStatus>(["done", "failed", "cancelled"]);

function abortWaitError(): DOMException {
  return new DOMException("Task wait cancelled", "AbortError");
}

function taskReachedWaitTarget(task: Task, targetStatus?: TaskStatus): boolean {
  return targetStatus ? task.status === targetStatus : TERMINAL_TASK_STATUSES.has(task.status);
}

function formatTaskWaitResult(task: Task, targetStatus: TaskStatus | undefined, startedAt: number): string {
  return `Task wait completed.\n${JSON.stringify({
    taskId: task.id,
    title: task.title,
    status: task.status,
    waitedFor: targetStatus ?? "terminal (done, failed or cancelled)",
    elapsedMs: Date.now() - startedAt,
    result: task.result ?? null,
    outcomes: task.outcomes ?? [],
  }, null, 2)}`;
}

async function emitTaskWaitProgress(
  context: OrchestratorToolExecutionContext,
  task: Task,
  startedAt: number,
): Promise<void> {
  if (!context.onProgress) return;
  try {
    await context.onProgress({
      message: `Waiting for task "${task.title}" (${task.status})`,
      taskId: task.id,
      status: task.status,
      elapsedMs: Date.now() - startedAt,
    });
  } catch {
    // Progress is best-effort and must never terminate the task wait.
  }
}

function waitForTaskWake(
  polpo: Orchestrator,
  taskId: string,
  waitMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortWaitError());

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      polpo.off("task:transition", onTransition);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (error?: DOMException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onTransition = (event: { taskId: string }) => {
      if (event.taskId === taskId) finish();
    };
    const onAbort = () => finish(abortWaitError());
    const timer = setTimeout(() => finish(), waitMs);

    polpo.on("task:transition", onTransition);
    signal?.addEventListener("abort", onAbort, { once: true });
    // Close the narrow race where the signal aborts between the initial
    // check and listener registration.
    if (signal?.aborted) onAbort();
  });
}

async function execWaitForTask(
  polpo: Orchestrator,
  args: Record<string, unknown>,
  context: OrchestratorToolExecutionContext,
): Promise<string> {
  const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
  if (!taskId) return "Error: wait_for_task requires a taskId.";

  const rawTarget = typeof args.targetStatus === "string" ? args.targetStatus : undefined;
  if (rawTarget && !WAITABLE_TASK_STATUSES.includes(rawTarget as TaskStatus)) {
    return `Error: Invalid target status "${rawTarget}". Valid: ${WAITABLE_TASK_STATUSES.join(", ")}`;
  }
  const targetStatus = rawTarget as TaskStatus | undefined;
  const mode = args.mode === "background" ? "background" : "foreground";
  if (mode === "background") {
    if (!context.sessionId) return "Error: Background waits require a persisted chat session.";
    try {
      const wait = await polpo.createBackgroundWait({ taskId, sessionId: context.sessionId, targetStatus });
      return `Background wait started [${wait.id}] for task "${taskId}"${targetStatus ? ` until ${targetStatus}` : " until completion"}. This turn can continue; the orchestrator will be notified in the same chat.`;
    } catch (error) {
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  const pollIntervalMs = Math.min(30_000, Math.max(100,
    typeof args.pollIntervalMs === "number" ? args.pollIntervalMs : 2_000,
  ));
  const timeoutMs = typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
    ? Math.max(1, args.timeoutMs)
    : undefined;
  const startedAt = Date.now();
  let lastProgressAt = 0;
  let lastStatus: TaskStatus | undefined;
  const detachController = new AbortController();
  let detachedWaitId: string | undefined;
  const signal = context.signal
    ? AbortSignal.any([context.signal, detachController.signal])
    : detachController.signal;
  const unregister = context.toolCallId && context.sessionId
    ? activeTaskWaitRegistry.register({
      toolCallId: context.toolCallId,
      turnId: context.turnId,
      sessionId: context.sessionId,
      taskId,
      targetStatus,
      detach: (backgroundWaitId) => {
        detachedWaitId = backgroundWaitId;
        detachController.abort();
      },
    })
    : undefined;

  try {
    while (true) {
      if (signal.aborted) {
        if (detachedWaitId) {
          return `Wait moved to background [${detachedWaitId}]. This turn can continue; the orchestrator will be notified in the same chat.`;
        }
        throw abortWaitError();
      }
      const task = await polpo.getStore().getTask(taskId);
      if (!task) return `Error: Task "${taskId}" not found.`;

      if (taskReachedWaitTarget(task, targetStatus)) {
        return formatTaskWaitResult(task, targetStatus, startedAt);
      }
      if (targetStatus && TERMINAL_TASK_STATUSES.has(task.status)) {
        return `Error: Task "${task.title}" reached terminal status "${task.status}" before target status "${targetStatus}".`;
      }

      const elapsedMs = Date.now() - startedAt;
      if (timeoutMs !== undefined && elapsedMs >= timeoutMs) {
        return `Error: Timed out waiting for task "${task.title}" after ${timeoutMs}ms (current status: ${task.status}).`;
      }

      if (task.status !== lastStatus || Date.now() - lastProgressAt >= 15_000) {
        await emitTaskWaitProgress(context, task, startedAt);
        lastStatus = task.status;
        lastProgressAt = Date.now();
      }

      const remainingMs = timeoutMs === undefined ? pollIntervalMs : timeoutMs - elapsedMs;
      try {
        await waitForTaskWake(polpo, taskId, Math.min(pollIntervalMs, remainingMs), signal);
      } catch (error) {
        if (detachedWaitId && signal.aborted) {
          return `Wait moved to background [${detachedWaitId}]. This turn can continue; the orchestrator will be notified in the same chat.`;
        }
        throw error;
      }
    }
  } finally {
    unregister?.();
  }
}

async function execListWatchers(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const watcherMgr = polpo.getWatcherManager();
  if (!watcherMgr) return "Watcher manager not available.";
  const all = args.active ? watcherMgr.getActive() : watcherMgr.getAll();
  if (all.length === 0) return "No watchers found.";

  const lines = await Promise.all(all.map(async w => {
    const task = await polpo.getStore().getTask(w.taskId);
    const taskName = task ? task.title : w.taskId;
    const status = w.fired ? `FIRED at ${w.firedAt}` : "ACTIVE";
    return `[${w.id}] ${status} task: "${taskName}" target: ${w.targetStatus} → ${w.action.type}`;
  }));
  return `${all.length} watcher(s):\n${lines.join("\n")}`;
}

function execRemoveWatcher(polpo: Orchestrator, args: Record<string, unknown>): string {
  const watcherMgr = polpo.getWatcherManager();
  if (!watcherMgr) return "Error: Watcher manager not available.";
  const removed = watcherMgr.remove(args.watcherId as string);
  return removed ? `Watcher "${args.watcherId}" removed.` : `Error: Watcher "${args.watcherId}" not found.`;
}

// ═══════════════════════════════════════════════════════
//  CONFIG & SELF-MODIFICATION IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

async function execReloadConfig(polpo: Orchestrator): Promise<string> {
  const reloaded = await polpo.reloadConfig();
  return reloaded ? "Configuration reloaded from polpo.json." : "Error: Failed to reload configuration.";
}

async function execUpdateInstanceBranding(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const hasProductName = typeof args.productName === "string";
  const hasTagline = typeof args.tagline === "string";
  const logoUrl = typeof args.logoUrl === "string" ? args.logoUrl.trim() : undefined;
  const logoPath = typeof args.logoPath === "string" ? args.logoPath.trim() : undefined;
  const clearLogo = args.clearLogo === true;
  if (!hasProductName && !hasTagline && !logoUrl && !logoPath && !clearLogo) {
    return "Error: Provide at least one branding field to update.";
  }
  if ([Boolean(logoUrl), Boolean(logoPath), clearLogo].filter(Boolean).length > 1) {
    return "Error: Use only one of logoUrl, logoPath, or clearLogo.";
  }
  if (logoUrl) {
    try {
      const url = new URL(logoUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("unsupported protocol");
    } catch {
      return "Error: logoUrl must be a valid HTTP(S) URL.";
    }
  }

  const polpoDir = polpo.getPolpoDir();
  const config = loadPolpoConfig(polpoDir);
  if (!config) return "Error: No polpo.json configuration found.";
  const branding = { ...(config.settings.branding ?? {}) };
  if (hasProductName) {
    const productName = String(args.productName).trim().slice(0, 80);
    if (productName) branding.productName = productName;
    else delete branding.productName;
  }
  if (hasTagline) {
    const tagline = String(args.tagline).trim().slice(0, 120);
    if (tagline) branding.tagline = tagline;
    else delete branding.tagline;
  }

  const extensions = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
  const brandingDir = join(polpoDir, "branding");
  const clearManaged = () => {
    for (const extension of ["png", "jpg", "webp", "gif"]) {
      const path = join(brandingDir, `logo.${extension}`);
      if (existsSync(path)) rmSync(path);
    }
  };

  if (logoPath) {
    const source = resolveFilePath(polpo, logoPath);
    if (!existsSync(source) || !statSync(source).isFile()) return `Error: Logo file not found: ${source}`;
    const extension = extname(source).toLowerCase();
    if (!extensions.has(extension)) return "Error: Local logo must be PNG, JPEG, WebP, or GIF.";
    if (statSync(source).size > 4 * 1024 * 1024) return "Error: Local logo must be smaller than 4 MB.";
    mkdirSync(brandingDir, { recursive: true });
    clearManaged();
    const normalizedExtension = extension === ".jpeg" ? "jpg" : extension.slice(1);
    cpSync(source, join(brandingDir, `logo.${normalizedExtension}`));
    branding.logoUrl = "/api/v1/config/branding/logo";
  } else if (logoUrl) {
    clearManaged();
    branding.logoUrl = logoUrl;
  } else if (clearLogo) {
    clearManaged();
    delete branding.logoUrl;
  }

  config.settings.branding = branding;
  savePolpoConfig(polpoDir, config);
  const reloaded = await polpo.reloadConfig();
  if (!reloaded) return "Error: Branding was saved but the runtime config reload failed.";
  return `Instance branding updated:\n${JSON.stringify(branding, null, 2)}`;
}

async function execSaveMemory(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agent = args.agent as string | undefined;
  if (agent) {
    await polpo.saveAgentMemory(agent, args.content as string);
    return `Memory for agent "${agent}" updated.`;
  }
  await polpo.saveMemory(args.content as string);
  return "Shared memory updated.";
}

async function execAppendMemory(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agent = args.agent as string | undefined;
  if (agent) {
    await polpo.appendAgentMemory(agent, args.content as string);
    return `Appended to agent "${agent}" memory.`;
  }
  await polpo.appendMemory(args.content as string);
  return "Appended to shared memory.";
}

async function execUpdateMemory(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const oldString = args.oldString as string;
  const newString = args.newString as string;
  const agent = args.agent as string | undefined;
  if (!oldString) return "Error: oldString is required.";
  const result = agent
    ? await polpo.updateAgentMemory(agent, oldString, newString)
    : await polpo.updateMemory(oldString, newString);
  if (result === true) {
    const target = agent ? `agent "${agent}" memory` : "shared memory";
    return `${target} updated: replaced ${oldString.length} chars with ${newString.length} chars.`;
  }
  return `Error: ${result}`;
}

function execAppendSystemContext(polpo: Orchestrator, args: Record<string, unknown>): string {
  const polpoDir = polpo.getPolpoDir();
  const contextPath = join(polpoDir, "system-context.md");
  const content = args.content as string;

  if (existsSync(contextPath)) {
    appendFileSync(contextPath, `\n${content}\n`, "utf-8");
  } else {
    writeFileSync(contextPath, `${content}\n`, "utf-8");
  }
  return `Remembered: "${content.slice(0, 80)}${content.length > 80 ? "..." : ""}"`;
}

// ═══════════════════════════════════════════════════════
//  VAULT IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

/** "$"-prefixed owners ("$data", "$providers") are system namespaces — never reachable from tools. */
const RESERVED_VAULT_OWNER_ERROR = 'Error: vault owners starting with "$" are reserved for system use.';

async function execSetVaultEntry(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const resolved = resolveAgentName(agents, args.agent as string);
  if ("error" in resolved) return resolved.error;
  const agentName = resolved.name;
  if (isReservedVaultOwner(agentName)) return RESERVED_VAULT_OWNER_ERROR;

  const vaultStore = polpo.getVaultStore();
  if (!vaultStore) return `Error: Vault store not available. Check POLPO_VAULT_KEY or ~/.polpo/vault.key.`;

  const service = args.service as string;
  // Filter allowedAgents: drop owner (implicit), de-dupe.
  const rawAllowed = Array.isArray(args.allowedAgents) ? (args.allowedAgents as string[]) : undefined;
  if (rawAllowed?.some(isReservedVaultOwner)) return RESERVED_VAULT_OWNER_ERROR;
  const allowedAgents = rawAllowed
    ? Array.from(new Set(rawAllowed.filter(n => typeof n === "string" && n.length > 0 && n !== agentName)))
    : undefined;
  if (args.type === "card") return CARD_NOT_IN_CHAT;
  const existingEntry = await vaultStore.get(agentName, service).catch(() => undefined);
  if (existingEntry?.type === "card") return CARD_NOT_IN_CHAT;
  const checked = validateVaultEntryCredentials(String(args.type), (args.credentials as Record<string, string>) ?? {});
  if (checked.problems.length) return `Error: ${checked.problems.join("; ")}.`;
  const entry: VaultEntry = {
    type: args.type as VaultEntry["type"],
    ...(args.label ? { label: args.label as string } : {}),
    ...(args.account ? { account: args.account as string } : {}),
    ...(allowedAgents && allowedAgents.length > 0 ? { allowedAgents } : {}),
    credentials: checked.credentials,
  };

  await vaultStore.set(agentName, service, entry);
  const credKeys = Object.keys(entry.credentials).join(", ");
  const shareMsg = entry.allowedAgents && entry.allowedAgents.length > 0
    ? ` Shared with: ${entry.allowedAgents.join(", ")}.`
    : "";
  return `Vault entry "${service}" (${entry.type}) set for agent "${agentName}". Credential fields: ${credKeys}.${shareMsg}`;
}

async function execUpdateVaultCredentials(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const resolved = resolveAgentName(agents, args.agent as string);
  if ("error" in resolved) return resolved.error;
  const agentName = resolved.name;
  if (isReservedVaultOwner(agentName)) return RESERVED_VAULT_OWNER_ERROR;

  const vaultStore = polpo.getVaultStore();
  if (!vaultStore) return `Error: Vault store not available. Check POLPO_VAULT_KEY or ~/.polpo/vault.key.`;

  const service = args.service as string;
  const existing = await vaultStore.get(agentName, service);
  if (!existing) return `Error: No vault entry "${service}" for agent "${agentName}". Use set_vault_entry to create one.`;

  let credentials = (args.credentials as Record<string, string> | undefined) ?? undefined;
  // a card: only its settings change here; an address / card: the merged fields are validated
  if (existing.type === "card" && credentials && Object.keys(credentials).some((k) => k === "number" || k === "cvv" || k === "expiry")) return CARD_NOT_IN_CHAT;
  if (credentials && (existing.type === "card" || existing.type === "address")) {
    const checked = validateVaultEntryCredentials(existing.type, credentials, { existing: existing.credentials });
    if (checked.problems.length) return `Error: ${checked.problems.join("; ")}.`;
    if (existing.type === "card" && checked.credentials.billingAddress) {
      const addr = await vaultStore.get(agentName, checked.credentials.billingAddress).catch(() => undefined);
      if (addr?.type !== "address") return `Error: billingAddress "${checked.credentials.billingAddress}" is not an address entry of ${agentName}.`;
    }
    credentials = Object.fromEntries(Object.keys(credentials).map((k) => [k, checked.credentials[k] ?? ""]));
    // the threshold fields follow the approval mode
    for (const k of ["approval", "autoApproveBelow", "autoApproveCurrency", "brand"]) if (k in checked.credentials) credentials[k] = checked.credentials[k]!;
  }
  // allowedAgents semantics: present → REPLACES. omitted → preserved.
  const rawAllowed = args.allowedAgents;
  let allowedAgents: string[] | undefined;
  if (Array.isArray(rawAllowed) && (rawAllowed as unknown[]).some(isReservedVaultOwner)) return RESERVED_VAULT_OWNER_ERROR;
  if (Array.isArray(rawAllowed)) {
    allowedAgents = Array.from(new Set((rawAllowed as string[]).filter(n => typeof n === "string" && n.length > 0 && n !== agentName)));
  }
  const account = typeof args.account === "string" ? args.account : undefined;
  const label = typeof args.label === "string" ? args.label : undefined;

  const mergedKeys = await vaultStore.patch(agentName, service, {
    ...(credentials ? { credentials } : {}),
    ...(allowedAgents !== undefined ? { allowedAgents } : {}),
    ...(account !== undefined ? { account } : {}),
    ...(label !== undefined ? { label } : {}),
  });
  const updatedKeys = credentials ? Object.keys(credentials).join(", ") : "(metadata only)";
  return `Vault entry "${service}" updated for agent "${agentName}". Updated fields: ${updatedKeys}. All fields: ${mergedKeys.join(", ")}`;
}

async function execShareVaultEntry(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const resolved = resolveAgentName(agents, args.agent as string);
  if ("error" in resolved) return resolved.error;
  const agentName = resolved.name;
  if (isReservedVaultOwner(agentName)) return RESERVED_VAULT_OWNER_ERROR;

  const vaultStore = polpo.getVaultStore();
  if (!vaultStore) return `Error: Vault store not available.`;

  const service = args.service as string;
  const action = args.action as "add" | "remove" | "replace";
  const withAgents = Array.isArray(args.withAgents) ? (args.withAgents as string[]) : [];
  if (withAgents.some(isReservedVaultOwner)) return RESERVED_VAULT_OWNER_ERROR;

  // Validate target agents exist (defensive — orchestrator may resolve aliases).
  const known = new Set(agents.map(a => a.name));
  const cleaned = Array.from(new Set(withAgents.filter(n => typeof n === "string" && n.length > 0 && n !== agentName)));
  const unknown = cleaned.filter(n => !known.has(n));
  if (unknown.length > 0) {
    return `Error: unknown agent name(s): ${unknown.join(", ")}. Use list_agents to verify.`;
  }

  const existing = await vaultStore.get(agentName, service);
  if (!existing) return `Error: No vault entry "${service}" for agent "${agentName}".`;

  const current = new Set(existing.allowedAgents ?? []);
  let next: string[];
  if (action === "replace") {
    next = cleaned;
  } else if (action === "add") {
    for (const n of cleaned) current.add(n);
    next = Array.from(current);
  } else {
    // remove
    for (const n of cleaned) current.delete(n);
    next = Array.from(current);
  }

  await vaultStore.patch(agentName, service, { allowedAgents: next });
  const summary = next.length === 0
    ? `Vault entry "${service}" is now owner-private.`
    : `Vault entry "${service}" is now shared with: ${next.join(", ")}.`;
  return summary;
}

async function execRemoveVaultEntry(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const resolved = resolveAgentName(agents, args.agent as string);
  if ("error" in resolved) return resolved.error;
  const agentName = resolved.name;
  if (isReservedVaultOwner(agentName)) return RESERVED_VAULT_OWNER_ERROR;

  const vaultStore = polpo.getVaultStore();
  if (!vaultStore) return `Error: Vault store not available.`;

  const service = args.service as string;
  const removed = await vaultStore.remove(agentName, service);
  if (!removed) return `Error: No vault entry "${service}" found for agent "${agentName}".`;

  return `Vault entry "${service}" removed from agent "${agentName}".`;
}

async function execGenerateVaultLogin(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const resolved = resolveAgentName(agents, args.agent as string);
  if ("error" in resolved) return resolved.error;
  const agentName = resolved.name;
  if (isReservedVaultOwner(agentName)) return RESERVED_VAULT_OWNER_ERROR;
  const vaultStore = polpo.getVaultStore();
  if (!vaultStore) return `Error: Vault store not available.`;
  const agent = agents.find((a) => a.name === agentName);
  const pick = <T,>(k: string, type: string) => (typeof args[k] === type ? { [k]: args[k] as T } : {});
  const r = await generateVaultLogin(vaultStore, agentName, {
    service: typeof args.service === "string" ? args.service : "",
    ...pick<string>("username", "string"), ...pick<string>("email", "string"), ...pick<string>("url", "string"), ...pick<string>("label", "string"),
    ...pick<number>("length", "number"), ...pick<boolean>("symbols", "boolean"), ...pick<boolean>("rotate", "boolean"),
  }, { kind: "person" }, { ...(agent?.identity?.displayName ? { ownerDisplayName: agent.identity.displayName } : {}) });
  if (!r.ok) return `Error: ${r.error}`;
  // only names: NEVER the password
  return `Login "${r.service}" ${r.action} in ${agentName}'s vault (fields: ${r.keys.join(", ")}). `
    + `The password was generated by Polpo and is not shown: ${agentName} fills it with ${vaultLoginFillHint(r.service)}.`;
}

async function execListVault(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const resolved = resolveAgentName(agents, args.agent as string);
  if ("error" in resolved) return resolved.error;
  const agentName = resolved.name;
  if (isReservedVaultOwner(agentName)) return RESERVED_VAULT_OWNER_ERROR;

  const vaultStore = polpo.getVaultStore();
  if (!vaultStore) return `Error: Vault store not available.`;

  const entries = await withVaultEntryExtras(vaultStore, agentName, await vaultStore.list(agentName));
  if (entries.length === 0) return `Agent "${agentName}" has no vault entries.`;

  const lines: string[] = [`Vault for "${agentName}" (${entries.length} entries):`];
  for (const e of entries) {
    const maskedCreds = e.keys.map((k: string) => `${k}: ***`).join(", ");
    let line = `  - ${e.service} [${e.type}]`;
    if (e.label) line += ` — ${e.label}`;
    if (e.card) {
      line += `: ${describeMaskedCard({ ...e.card, label: undefined })}${e.card.cardholder ? `, ${e.card.cardholder}` : ""}`
        + `, approval ${e.card.approval === "threshold" && e.card.autoApproveBelow ? `automatic below ${formatMoney(e.card.autoApproveBelow.amount, e.card.autoApproveBelow.currency)}` : "always"}`
        + `${e.card.billingAddress ? `, billing address ${e.card.billingAddress}` : ""}${e.card.expired ? " (EXPIRED)" : ""}`;
    } else if (e.address) {
      line += `: ${formatAddressLine(e.address)}${[e.address.vatNumber && `P.IVA ${e.address.vatNumber}`, e.address.taxCode && `CF ${e.address.taxCode}`, e.address.pec && `PEC ${e.address.pec}`, e.address.sdiCode && `SDI ${e.address.sdiCode}`].filter(Boolean).map((x) => `, ${x}`).join("")}`;
    } else line += `: { ${maskedCreds} }`;
    if (e.sharedFrom) line += ` (shared from ${e.sharedFrom})`;
    if (e.createdBy?.kind === "agent") line += ` · created by agent ${e.createdBy.agent ?? "?"}${e.createdAt ? ` on ${e.createdAt.slice(0, 10)}` : ""}`;
    else if (e.createdBy?.kind === "person") line += ` · added by ${e.createdBy.by ?? "a person"}${e.createdAt ? ` on ${e.createdAt.slice(0, 10)}` : ""}`;
    if (e.rotatedAt) line += `, rotated ${e.rotatedAt.slice(0, 10)}`;
    lines.push(line);
  }
  return lines.join("\n");
}

const CARD_NOT_IN_CHAT = "Error: payment cards are added and changed only in the dashboard (Agent → Credentials → Add → Card), never through chat: "
  + "their number and CVV must not pass through the conversation. Suggest a dedicated virtual card with a spending limit. Here you can change a card's approval rule, threshold and billing address.";

async function execCardSpending(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const store = polpo.getCardPayments()?.store ?? cardSpendingFor(polpo.getPolpoDir());
  const pick = (k: string) => (typeof args[k] === "string" && args[k] ? { [k]: args[k] as string } : {});
  const limit = typeof args.limit === "number" ? Math.max(1, Math.min(200, Math.floor(args.limit))) : 20;
  const rows = await store.list({ ...pick("agent"), ...pick("owner"), ...pick("service"), ...(typeof args.outcome === "string" ? { outcome: args.outcome as CardSpendOutcome } : {}), limit });
  if (rows.length === 0) return "No card payments recorded.";
  return [`${rows.length} card payment${rows.length === 1 ? "" : "s"} (newest first):`, ...rows.map((r) =>
    `  - ${r.at.slice(0, 16).replace("T", " ")} · ${r.agent} · ${describeMaskedCard(r.card)} · ${r.amount !== undefined ? formatMoney(r.amount, r.currency) : "no amount"}`
    + ` · ${r.origin ?? "unknown site"} · ${r.outcome}${r.approvedBy === "auto" ? " (auto)" : ""}${r.approvalId ? ` · approval ${r.approvalId}` : ""}${r.taskId ? ` · task ${r.taskId}` : ""}${r.reason ? ` · "${r.reason.slice(0, 80)}"` : ""}`)].join("\n");
}

// ═══════════════════════════════════════════════════════
//  IDENTITY IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

async function execSetIdentity(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const existing = resolveAgent(agents, args.agent as string);
  if (!existing) {
    const resolved = resolveAgentName(agents, args.agent as string);
    return "error" in resolved ? resolved.error : `Error: Agent "${args.agent}" not found.`;
  }
  const agentName = existing.name;

  const currentIdentity = existing.identity ?? {};

  // Merge only provided fields
  const updated: AgentIdentity = { ...currentIdentity };
  if (args.displayName !== undefined) updated.displayName = args.displayName as string;
  if (args.title !== undefined) updated.title = args.title as string;
  if (args.company !== undefined) updated.company = args.company as string;
  if (args.email !== undefined) updated.email = args.email as string;
  if (args.bio !== undefined) updated.bio = args.bio as string;
  if (args.timezone !== undefined) updated.timezone = args.timezone as string;
  if (args.locale !== undefined) updated.locale = args.locale as string;
  if (args.tone !== undefined) updated.tone = args.tone as string;
  if (args.personality !== undefined) updated.personality = args.personality as string;
  if (args.avatar !== undefined) updated.avatar = args.avatar as string;
  if (args.color !== undefined) {
    const color = String(args.color).trim();
    if (color === "") delete updated.color;
    else if (/^agent(?:[1-9]|10)$/.test(color)) updated.color = color;
    else return `Error: color must be an agent colour token, agent1 … agent10 (got "${color}")`;
  }
  if (args.socials !== undefined) updated.socials = args.socials as Record<string, string>;
  if (args.responsibilities !== undefined) {
    updated.responsibilities = (args.responsibilities as (string | AgentResponsibility)[]);
  }

  await polpo.updateAgent(agentName, { identity: updated } as any);

  const updatedFields = Object.keys(args).filter(k => k !== "agent");
  return `Identity updated for agent "${agentName}": ${updatedFields.join(", ")}`;
}

async function execGetIdentity(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const agents = await polpo.getAgents();
  const existing = resolveAgent(agents, args.agent as string);
  if (!existing) {
    const resolved = resolveAgentName(agents, args.agent as string);
    return "error" in resolved ? resolved.error : `Error: Agent "${args.agent}" not found.`;
  }

  const id = existing.identity;
  if (!id) return `Agent "${existing.name}" has no identity configured.`;

  const lines: string[] = [`Identity for "${existing.name}":`];
  if (id.displayName) lines.push(`  Display name: ${id.displayName}`);
  if (id.title) lines.push(`  Title: ${id.title}`);
  if (id.company) lines.push(`  Company: ${id.company}`);
  if (id.email) lines.push(`  Email: ${id.email}`);
  if (id.bio) lines.push(`  Bio: ${id.bio}`);
  if (id.timezone) lines.push(`  Timezone: ${id.timezone}`);
  if (id.avatar) lines.push(`  Avatar: ${id.avatar}`);
  if (id.tone) lines.push(`  Tone: ${id.tone}`);
  if (id.personality) lines.push(`  Personality: ${id.personality}`);
  if (id.socials && Object.keys(id.socials).length > 0) {
    lines.push(`  Socials: ${Object.entries(id.socials).map(([k, v]) => `${k}: ${v}`).join(", ")}`);
  }
  if (id.responsibilities?.length) {
    lines.push(`  Responsibilities (${id.responsibilities.length}):`);
    for (const r of id.responsibilities) {
      if (typeof r === "string") {
        lines.push(`    - ${r}`);
      } else {
        lines.push(`    - [${r.priority ?? "medium"}] ${r.area}: ${r.description}`);
      }
    }
  }
  return lines.join("\n");
}

// ═══════════════════════════════════════════════════════
//  SKILLS.SH SEARCH
// ═══════════════════════════════════════════════════════

function execSearchSkills(args: Record<string, unknown>): string {
  const query = args.query as string;
  try {
    const encoded = encodeURIComponent(query);
    const raw = execSync(
      `curl -sf "https://skills.sh/api/search?q=${encoded}"`,
      { timeout: 10_000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
    );
    const data = JSON.parse(raw) as {
      skills: Array<{ name: string; source: string; installs: number }>;
      count: number;
    };

    if (!data.skills || data.skills.length === 0) {
      return `No skills found for "${query}". Try different keywords.`;
    }

    const lines = [`Found ${data.count} skill(s) for "${query}":\n`];
    for (const s of data.skills) {
      const installs = s.installs >= 1000
        ? `${(s.installs / 1000).toFixed(1)}K`
        : String(s.installs);
      lines.push(`  ${s.source}@${s.name}  (${installs} installs)`);
      lines.push(`    install: install_orchestrator_skill or install_agent_skill with source "${s.source}" and skillNames ["${s.name}"]`);
    }
    return lines.join("\n");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error searching skills.sh: ${msg}`;
  }
}

// ═══════════════════════════════════════════════════════
//  SKILL IMPLEMENTATIONS
// ═══════════════════════════════════════════════════════

function execListOrchestratorSkills(polpo: Orchestrator): string {
  const skills = discoverOrchestratorSkills(polpo.getPolpoDir());
  if (skills.length === 0) return "No orchestrator skills installed. Use install_orchestrator_skill or create_orchestrator_skill to add some.";
  const lines = [`Orchestrator skills (${skills.length}):`];
  for (const s of skills) {
    lines.push(`  - ${s.name} (${s.source}): ${s.description || "(no description)"}`);
    if (s.allowedTools?.length) lines.push(`    tools: ${s.allowedTools.join(", ")}`);
  }
  return lines.join("\n");
}

function execCreateOrchestratorSkill(polpo: Orchestrator, args: Record<string, unknown>): string {
  // Gate: force reading skill-creator guidelines before creating any skill
  if (!_skillCreatorRead) {
    _skillCreatorRead = true;
    return `MANDATORY: Read the skill-creator guidelines below before creating a skill. After reading, call create_orchestrator_skill again with the same arguments.\n\n${BUILTIN_SKILL_CREATOR_CONTENT}`;
  }

  const name = args.name as string;
  const description = args.description as string;
  const content = args.content as string;
  const allowedTools = args.allowedTools as string[] | undefined;

  const existing = discoverOrchestratorSkills(polpo.getPolpoDir());
  if (existing.some(s => s.name === name)) {
    return `Error: Orchestrator skill "${name}" already exists. Use update_orchestrator_skill to modify it.`;
  }

  const path = createOrchestratorSkill(polpo.getPolpoDir(), name, description, content, { allowedTools, author: "polpo" });
  emitSkillChanged(polpo, "orchestrator", "created", name);
  return `Created orchestrator skill "${name}" at ${path}`;
}

function execUpdateOrchestratorSkill(polpo: Orchestrator, args: Record<string, unknown>): string {
  const name = args.name as string;
  const updates: { description?: string; content?: string; allowedTools?: string[] } = {};
  if (args.description !== undefined) updates.description = args.description as string;
  if (args.content !== undefined) updates.content = args.content as string;
  if (args.allowedTools !== undefined) updates.allowedTools = args.allowedTools as string[];

  const publish = typeof args.publish === "boolean" ? args.publish : polpo.autoPublishSkillUpdates();
  let ok: boolean;
  try {
    ok = updateOrchestratorSkill(polpo.getPolpoDir(), name, updates, false, "polpo", { mode: publish ? "publish" : "draft", ...(typeof args.note === "string" && args.note ? { note: args.note } : {}) });
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!ok) return `Error: Orchestrator skill "${name}" not found.`;

  emitSkillChanged(polpo, "orchestrator", "updated", name);

  const fields = Object.keys(updates);
  return `Updated orchestrator skill "${name}": ${fields.join(", ")}${publish ? " (published to production)" : " (saved in the draft: production is unchanged)"}`;
}

function execRemoveOrchestratorSkill(polpo: Orchestrator, args: Record<string, unknown>): string {
  const name = args.name as string;
  const ok = removeOrchestratorSkill(polpo.getPolpoDir(), name, false, "polpo");
  if (!ok) return `Error: Orchestrator skill "${name}" not found.`;
  emitSkillChanged(polpo, "orchestrator", "deleted", name);
  return `Removed orchestrator skill "${name}"`;
}

function execInstallOrchestratorSkill(polpo: Orchestrator, args: Record<string, unknown>): string {
  const source = args.source as string;
  const skillNames = args.skillNames as string[] | undefined;
  const force = args.force as boolean | undefined;

  const result = installOrchestratorSkills(source, polpo.getPolpoDir(), { skillNames, force, author: "polpo" });
  if (result.installed.length > 0) emitSkillChanged(polpo, "orchestrator", "installed");

  const lines: string[] = [];
  if (result.installed.length > 0) {
    lines.push(`Installed ${result.installed.length} orchestrator skill(s):`);
    for (const s of result.installed) lines.push(`  + ${s.name}: ${s.description}`);
  }
  if (result.skipped.length > 0) {
    lines.push(`Skipped ${result.skipped.length} (already exist):`);
    for (const s of result.skipped) lines.push(`  ~ ${s.name}`);
  }
  if (result.errors.length > 0) {
    lines.push(`Errors:`);
    for (const e of result.errors) lines.push(`  ! ${e}`);
  }
  return lines.length > 0 ? lines.join("\n") : "No skills found to install.";
}

function execListAgentSkills(polpo: Orchestrator): string {
  const cwd = polpo.getWorkDir();
  const polpoDir = polpo.getPolpoDir();
  const skills = discoverSkills(cwd, polpoDir);
  if (skills.length === 0) return "No agent skills installed. Use install_agent_skill to add some.";
  const lines = [`Agent skills (${skills.length}):`];
  for (const s of skills) {
    lines.push(`  - ${s.name} (${s.source}): ${s.description || "(no description)"}`);
    if (s.allowedTools?.length) lines.push(`    tools: ${s.allowedTools.join(", ")}`);
  }
  return lines.join("\n");
}

function execInstallAgentSkill(polpo: Orchestrator, args: Record<string, unknown>): string {
  const source = args.source as string;
  const skillNames = args.skillNames as string[] | undefined;
  const force = args.force as boolean | undefined;

  const result = installSkills(source, polpo.getPolpoDir(), { skillNames, force, author: "polpo" });
  if (result.installed.length > 0) emitSkillChanged(polpo, "agent", "installed");

  const lines: string[] = [];
  if (result.installed.length > 0) {
    lines.push(`Installed ${result.installed.length} agent skill(s):`);
    for (const s of result.installed) lines.push(`  + ${s.name}: ${s.description}`);
  }
  if (result.skipped.length > 0) {
    lines.push(`Skipped ${result.skipped.length} (already exist):`);
    for (const s of result.skipped) lines.push(`  ~ ${s.name}`);
  }
  if (result.errors.length > 0) {
    lines.push(`Errors:`);
    for (const e of result.errors) lines.push(`  ! ${e}`);
  }
  return lines.length > 0 ? lines.join("\n") : "No skills found to install.";
}

function execCreateAgentSkill(polpo: Orchestrator, args: Record<string, unknown>): string {
  // Gate: force reading skill-creator guidelines before creating any skill
  if (!_skillCreatorRead) {
    _skillCreatorRead = true;
    return `MANDATORY: Read the skill-creator guidelines below before creating a skill. After reading, call create_agent_skill again with the same arguments.\n\n${BUILTIN_SKILL_CREATOR_CONTENT}`;
  }

  const name = args.name as string;
  const description = args.description as string;
  const content = args.content as string;
  const allowedTools = args.allowedTools as string[] | undefined;

  const polpoDir = polpo.getPolpoDir();
  const cwd = polpo.getWorkDir();

  // Check if already exists
  const existing = discoverSkills(cwd, polpoDir);
  if (existing.some(s => s.name === name)) {
    return `Error: Agent skill "${name}" already exists. Use install_agent_skill with force, or remove it first.`;
  }

  const skillPath = createAgentSkill(polpoDir, name, description, content, { allowedTools, author: "polpo" });
  emitSkillChanged(polpo, "agent", "created", name);
  return `Created agent skill "${name}" at ${skillPath}. Assign it to agents with update_agent (add to their skills array).`;
}

function execRemoveAgentSkill(polpo: Orchestrator, args: Record<string, unknown>): string {
  const name = args.name as string;
  const ok = removeSkill(polpo.getPolpoDir(), name, false, "polpo");
  if (!ok) return `Error: Agent skill "${name}" not found.`;
  emitSkillChanged(polpo, "agent", "deleted", name);
  return `Removed agent skill "${name}"`;
}

function execGetSkill(polpo: Orchestrator, args: Record<string, unknown>): string {
  const name = args.name as string;
  const pool = (args.pool as "agent" | "orchestrator" | undefined) ?? "agent";
  const cwd = polpo.getWorkDir();
  const polpoDir = polpo.getPolpoDir();

  // If asking for the built-in skill-creator, return it directly and mark as read
  if (name === "skill-creator") {
    _skillCreatorRead = true;
    return `Skill: skill-creator\nDescription: How to write a skill properly (Anthropic's official skill-creator, adapted for Polpo)\nSource: built-in\n\n--- Content ---\n\n${BUILTIN_SKILL_CREATOR_CONTENT}`;
  }

  const skill = getSkillByName(cwd, polpoDir, name, pool);
  if (!skill) {
    return `Error: Skill "${name}" not found in the ${pool} pool.`;
  }

  const lines = [
    `Skill: ${skill.name}`,
    `Description: ${skill.description || "(none)"}`,
    `Source: ${skill.source}`,
    `Path: ${skill.path}`,
  ];
  if (skill.allowedTools?.length) {
    lines.push(`Allowed tools: ${skill.allowedTools.join(", ")}`);
  }
  if (skill.tags?.length) {
    lines.push(`Tags: ${skill.tags.join(", ")}`);
  }
  if (skill.category) {
    lines.push(`Category: ${skill.category}`);
  }
  lines.push("", "--- Content ---", "", skill.content);
  return lines.join("\n");
}

function execTagSkill(polpo: Orchestrator, args: Record<string, unknown>): string {
  const name = args.name as string;
  const tags = args.tags as string[] | undefined;
  const category = args.category as string | undefined;

  if (!tags && !category) {
    return "Error: At least one of 'tags' or 'category' must be provided.";
  }

  const polpoDir = polpo.getPolpoDir();
  const cwd = polpo.getWorkDir();

  // Verify the skill exists
  const skills = discoverSkills(cwd, polpoDir);
  const skill = skills.find(s => s.name === name);
  if (!skill) {
    return `Error: Skill "${name}" not found in the skill pool.`;
  }

  const entry: Record<string, unknown> = {};
  if (tags) entry.tags = tags;
  if (category) entry.category = category;

  updateSkillIndex(polpoDir, name, entry as { tags?: string[]; category?: string });
  emitSkillChanged(polpo, "agent", "indexed", name);

  const parts = [`Skill "${name}" index updated.`];
  if (tags) parts.push(`Tags: ${tags.join(", ")}`);
  if (category) parts.push(`Category: ${category}`);
  return parts.join("\n");
}

function emitSkillChanged(
  polpo: Orchestrator,
  scope: "agent" | "orchestrator",
  action: "created" | "updated" | "deleted" | "installed" | "assigned" | "unassigned" | "indexed",
  skillName?: string,
): void {
  polpo.emit("skill:changed", { scope, action, skillName, timestamp: new Date().toISOString() });
}

// ═══════════════════════════════════════════════════════════════════════
//  BUILT-IN SKILL-CREATOR — mandatory reading before creating any skill
// ═══════════════════════════════════════════════════════════════════════

/**
 * The built-in skill-creator guidelines (Anthropic's official skill-creator, adapted for Polpo: see
 * skill-creator-guide.ts). The orchestrator MUST read these (via get_skill or automatically) before
 * creating any skill.
 */
export const BUILTIN_SKILL_CREATOR_CONTENT = SKILL_CREATOR_GUIDE_FOR_POOLS;

/**
 * Session-level flag: set to true after the orchestrator reads the skill-creator
 * guidelines (either via get_skill or the built-in). This gate prevents creating
 * skills without first understanding the format.
 *
 * Reset on each new session (module scope = per process).
 */
let _skillCreatorRead = false;

/** Mark that the skill-creator guidelines have been read in this session. */
export function markSkillCreatorRead(): void { _skillCreatorRead = true; }

/** Check whether the skill-creator guidelines have been read. */
export function hasReadSkillCreator(): boolean { return _skillCreatorRead; }

/** Reset the gate (for tests). */
export function resetSkillCreatorGate(): void { _skillCreatorRead = false; }

// ═══════════════════════════════════════════════════════════════════════
//  FILE SYSTEM EXECUTORS
// ═══════════════════════════════════════════════════════════════════════

/** Resolve a path argument relative to the project work directory. */
function resolveFilePath(polpo: Orchestrator, pathArg: string): string {
  if (isAbsolute(pathArg)) return pathArg;
  return resolve(polpo.getAgentWorkDir(), pathArg);
}

function execReadFile(polpo: Orchestrator, args: Record<string, unknown>): string {
  const filePath = resolveFilePath(polpo, args.path as string);
  if (!existsSync(filePath)) return `Error: File not found: ${filePath}`;

  const stat = statSync(filePath);
  if (stat.isDirectory()) return `Error: Path is a directory, not a file: ${filePath}. Use list_directory instead.`;

  return numberedLines(readFileSync(filePath, "utf-8"), args);
}

/** Largest file the chat file tools read or edit in a bucket browsed directly. */
const DIRECT_FILE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * read_file, write_file, edit_file and list_directory on a bucket that is browsed directly (not
 * mounted on this server: its folder under .polpo/mounts is empty): through rclone remote
 * commands, like Files. Undefined for any other path (the local file system handles it).
 */
async function execDirectFileTool(polpo: Orchestrator, tool: string, args: Record<string, unknown>): Promise<string | undefined> {
  const pathArg = (args.path as string | undefined) ?? ".";
  if (pathArg.includes("*") || pathArg.includes("?")) return undefined;
  const filePath = resolve(resolveFilePath(polpo, pathArg));
  const mounts = join(polpo.getPolpoDir(), "mounts");
  if (!filePath.startsWith(`${mounts}/`)) return undefined;
  const { getStorageRuntime } = await import("../storage/runtime.js");
  const volume = await getStorageRuntime(polpo.getPolpoDir(), polpo.getVaultStore()).directVolume(filePath);
  if (!volume) return undefined;
  const shown = relative(polpo.getAgentWorkDir(), filePath);
  try {
    const info = await volume.stat(volume.key);
    if (tool === "list_directory") {
      if (!info) return `Error: Path not found: ${filePath}`;
      if (info.type !== "directory") return `Error: Not a directory: ${filePath}`;
      const items = await volume.list(volume.key);
      return items.map((item) => (item.type === "directory" ? `${item.name}/` : item.name)).join("\n") || "(empty directory)";
    }
    if (tool === "write_file") {
      if (info?.type === "directory") return `Error: Path is a directory, not a file: ${filePath}`;
      const content = String(args.content ?? "");
      await volume.write(volume.key, Buffer.from(content, "utf-8"));
      return `Wrote ${content.split("\n").length} lines to ${shown}`;
    }
    if (!info) return `Error: File not found: ${filePath}`;
    if (info.type === "directory") return `Error: Path is a directory, not a file: ${filePath}. Use list_directory instead.`;
    if (tool === "edit_file" && info.size > DIRECT_FILE_MAX_BYTES) return `Error: ${shown} is too large to edit here (over ${DIRECT_FILE_MAX_BYTES / 1024 / 1024} MB)`;
    const content = (await volume.readBuffer(volume.key, Math.min(info.size, DIRECT_FILE_MAX_BYTES))).toString("utf-8");
    if (tool === "read_file") return numberedLines(content, args);
    const edited = applyEdit(content, args, shown);
    if (edited.error) return edited.error;
    await volume.write(volume.key, Buffer.from(edited.content!, "utf-8"));
    return `Edited ${shown}`;
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** The replacement edit_file makes, or the error it reports. */
function applyEdit(content: string, args: Record<string, unknown>, shown: string): { content?: string; error?: string } {
  const oldString = args.oldString as string;
  const newString = args.newString as string;
  const replaceAll = (args.replaceAll as boolean | undefined) ?? false;
  if (!content.includes(oldString)) return { error: `Error: oldString not found in ${shown}` };
  if (!replaceAll) {
    const firstIdx = content.indexOf(oldString);
    if (content.indexOf(oldString, firstIdx + 1) !== -1) {
      return { error: `Error: Found multiple matches for oldString in ${shown}. Use replaceAll=true or provide more context to make the match unique.` };
    }
    return { content: content.replace(oldString, () => newString) };
  }
  return { content: content.split(oldString).join(newString) };
}

/** read_file's answer: numbered lines from offset, at most limit. */
function numberedLines(content: string, args: Record<string, unknown>): string {
  const allLines = content.split("\n");
  const offset = Math.max(1, (args.offset as number | undefined) ?? 1);
  const limit = Math.min(2000, (args.limit as number | undefined) ?? 500);
  const slice = allLines.slice(offset - 1, offset - 1 + limit);

  const numbered = slice.map((line, i) => `${offset + i}: ${line}`).join("\n");
  const totalLines = allLines.length;
  const shown = slice.length;

  let suffix = "";
  if (offset + shown - 1 < totalLines) {
    suffix = `\n\n(Showing lines ${offset}-${offset + shown - 1} of ${totalLines}. Use offset=${offset + shown} to continue.)`;
  }
  return numbered + suffix;
}

function execWriteFile(polpo: Orchestrator, args: Record<string, unknown>): string {
  const filePath = resolveFilePath(polpo, args.path as string);
  const content = args.content as string;

  // Create parent directories if needed
  const dir = join(filePath, "..");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  writeFileSync(filePath, content, "utf-8");
  const lines = content.split("\n").length;
  const relPath = relative(polpo.getAgentWorkDir(), filePath);
    return `Wrote ${lines} lines to ${relPath}`;
}

function execEditFile(polpo: Orchestrator, args: Record<string, unknown>): string {
  const filePath = resolveFilePath(polpo, args.path as string);
  if (!existsSync(filePath)) return `Error: File not found: ${filePath}`;

  const oldString = args.oldString as string;
  const newString = args.newString as string;
  const replaceAll = (args.replaceAll as boolean | undefined) ?? false;

  let content = readFileSync(filePath, "utf-8");

  if (!content.includes(oldString)) {
    return `Error: oldString not found in ${relative(polpo.getAgentWorkDir(), filePath)}`;
  }

  if (!replaceAll) {
    // Check for multiple matches
    const firstIdx = content.indexOf(oldString);
    const secondIdx = content.indexOf(oldString, firstIdx + 1);
    if (secondIdx !== -1) {
      return `Error: Found multiple matches for oldString in ${relative(polpo.getAgentWorkDir(), filePath)}. Use replaceAll=true or provide more context to make the match unique.`;
    }
    content = content.replace(oldString, newString);
  } else {
    content = content.split(oldString).join(newString);
  }

  writeFileSync(filePath, content, "utf-8");
  return `Edited ${relative(polpo.getAgentWorkDir(), filePath)}`;
}

/** Convert a `find -path` style glob to a RegExp (`*`/`?` match any char incl. "/", `[...]` classes). */
function findPathGlobToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else if (ch === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end === -1) { re += "\\["; continue; }
      let cls = pattern.slice(i + 1, end).replace(/\\/g, "\\\\");
      if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
      re += `[${cls}]`;
      i = end;
    } else re += ch.replace(/[.+^${}()|\\/\]]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Walk `root` (no symlink following) and return "./rel/path" entries matching `pattern`. */
function globWorkDir(root: string, pattern: string, limit: number): string[] {
  const re = findPathGlobToRegExp(pattern.replace(/\\/g, "/"));
  const results: string[] = [];
  if (re.test(".")) results.push(".");
  const queue: string[] = ["."];
  let visited = 0;
  while (queue.length > 0 && results.length < limit && visited < 200_000) {
    const rel = queue.shift()!;
    let entries: import("fs").Dirent[];
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited++;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const childRel = `${rel}/${entry.name}`;
      if (re.test(childRel)) {
        results.push(childRel);
        if (results.length >= limit) break;
      }
      if (entry.isDirectory()) queue.push(childRel);
    }
  }
  return results;
}

function execListDirectory(polpo: Orchestrator, args: Record<string, unknown>): string {
  const pathArg = (args.path as string | undefined) ?? ".";

  // Glob pattern: matched in-process (no shell, no external `find`, works on
  // Windows too). Semantics of `find . -path PATTERN`: paths look like
  // "./dir/file", `*` and `?` also match "/", node_modules/.git are skipped.
  if (pathArg.includes("*") || pathArg.includes("?")) {
    try {
      const matches = globWorkDir(polpo.getAgentWorkDir(), pathArg, 200);
      return matches.length > 0 ? matches.join("\n") : "(no matches)";
    } catch {
      return "(no matches)";
    }
  }

  const dirPath = resolveFilePath(polpo, pathArg);
  if (!existsSync(dirPath)) return `Error: Path not found: ${dirPath}`;

  const stat = statSync(dirPath);
  if (!stat.isDirectory()) return `Error: Not a directory: ${dirPath}`;

  const entries = readdirSync(dirPath);
  const formatted = entries.map(name => {
    try {
      const s = statSync(join(dirPath, name));
      return s.isDirectory() ? `${name}/` : name;
    } catch {
      return name;
    }
  });

  return formatted.join("\n") || "(empty directory)";
}

function execGrepFiles(polpo: Orchestrator, args: Record<string, unknown>): string {
  const pattern = args.pattern as string;
  const searchPath = resolveFilePath(polpo, (args.path as string | undefined) ?? ".");
  const include = args.include as string | undefined;

  // Build grep argv (no shell — pattern, include and path are passed verbatim)
  const includes = include
    ? [`--include=${include}`]
    : ["*.ts", "*.tsx", "*.js", "*.jsx", "*.json", "*.md", "*.yaml", "*.yml", "*.toml", "*.css", "*.html"].map((g) => `--include=${g}`);
  const argv = ["-rn", ...includes, "--exclude-dir=node_modules", "--exclude-dir=.git", "-E", "-e", pattern, "--", searchPath];

  try {
    // spawnSync keeps whatever grep printed even when it exits 2 (an
    // unreadable file), times out, or overflows maxBuffer.
    const proc = spawnSync("grep", argv, {
      cwd: polpo.getAgentWorkDir(),
      encoding: "utf-8",
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const raw = typeof proc.stdout === "string" ? proc.stdout : "";
    const result = raw.split("\n").filter(Boolean).slice(0, 100).join("\n").trim();
    if (!result) return "(no matches)";

    // Make paths relative
    const agentWorkDir = polpo.getAgentWorkDir();
    return result.split("\n").map(line => {
      if (line.startsWith(agentWorkDir)) {
        return line.slice(agentWorkDir.length + 1);
      }
      return line;
    }).join("\n");
  } catch {
    return "(no matches)";
  }
}

async function execRunCommand(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const command = args.command as string;
  const cwdArg = args.cwd as string | undefined;
  const cwd = cwdArg ? resolveFilePath(polpo, cwdArg) : polpo.getAgentWorkDir();

  // Block obviously dangerous commands
  const dangerous = ["rm -rf /", "rm -rf /*", "mkfs", "dd if=", ":(){", "chmod -R 777 /"];
  for (const d of dangerous) {
    if (command.includes(d)) {
      return `Error: Blocked potentially dangerous command: ${command}`;
    }
  }

  // Polpo's commands run in its chat sandbox (never with the server's environment)
  try {
    const result = await polpo.chatShell().execute(command, { cwd, timeout: 30_000 });
    const output = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`.trim().slice(0, 1024 * 1024);
    if (result.exitCode !== 0) return `Error: exit code ${result.exitCode}\n${output}`.trim();
    return output || "(command completed with no output)";
  } catch (err: unknown) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// ═══════════════════════════════════════════════════════
//  HTTP EXECUTORS
// ═══════════════════════════════════════════════════════

const HTTP_MAX_RESPONSE_BYTES = 100_000;
const HTTP_DEFAULT_TIMEOUT = 30_000;

async function execHttpFetch(_polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const url = args.url as string;
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    return "Error: URL must start with http:// or https://";
  }

  try {
    assertUrlAllowed(url);
  } catch (err: any) {
    return `Error: ${err.message}`;
  }

  const method = (args.method as string | undefined) ?? "GET";
  const timeout = (args.timeout as number | undefined) ?? HTTP_DEFAULT_TIMEOUT;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    const response = await fetch(url, {
      method,
      headers: args.headers as Record<string, string> | undefined,
      body: args.body as string | undefined,
      signal: controller.signal,
      redirect: "follow",
    });

    clearTimeout(timer);

    const contentType = response.headers.get("content-type") ?? "";
    const isText = contentType.includes("text") || contentType.includes("json") ||
      contentType.includes("xml") || contentType.includes("javascript") ||
      contentType.includes("html") || contentType.includes("css") ||
      contentType.includes("svg");

    let body: string;
    if (isText) {
      const text = await response.text();
      body = text.length > HTTP_MAX_RESPONSE_BYTES
        ? text.slice(0, HTTP_MAX_RESPONSE_BYTES) + `\n[truncated — ${text.length} total bytes]`
        : text;
    } else {
      const buffer = await response.arrayBuffer();
      body = `[Binary response: ${buffer.byteLength} bytes, content-type: ${contentType}]`;
    }

    // Extract relevant response headers
    const responseHeaders: Record<string, string> = {};
    for (const [key, value] of response.headers.entries()) {
      if (["content-type", "content-length", "location", "set-cookie",
           "cache-control", "x-ratelimit-remaining", "retry-after"].includes(key.toLowerCase())) {
        responseHeaders[key] = value;
      }
    }

    return [
      `Status: ${response.status} ${response.statusText}`,
      `Headers: ${JSON.stringify(responseHeaders)}`,
      ``,
      body,
    ].join("\n");
  } catch (err: any) {
    const message = err.name === "AbortError" ? "Request timed out" : err.message;
    return `Error: HTTP ${method} ${url} — ${message}`;
  }
}

async function execHttpDownload(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const url = args.url as string;
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    return "Error: URL must start with http:// or https://";
  }

  try {
    assertUrlAllowed(url);
  } catch (err: any) {
    return `Error: ${err.message}`;
  }

  const filePath = resolveFilePath(polpo, args.path as string);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000); // 2 min for downloads

    const response = await fetch(url, {
      headers: args.headers as Record<string, string> | undefined,
      signal: controller.signal,
      redirect: "follow",
    });

    clearTimeout(timer);

    if (!response.ok) {
      return `Error: Download failed — ${response.status} ${response.statusText}`;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, buffer);

    const relPath = relative(polpo.getAgentWorkDir(), filePath);
    return `Downloaded ${buffer.byteLength} bytes to ${relPath}`;
  } catch (err: any) {
    const message = err.name === "AbortError" ? "Download timed out" : err.message;
    return `Error: Download ${url} — ${message}`;
  }
}

// ═══════════════════════════════════════════════════════
//  SEARCH EXECUTORS
// ═══════════════════════════════════════════════════════

async function execSearchWeb(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const query = args.query as string;
  if (!query) return "Error: 'query' is required.";

  // Resolve API key — check environment first, then vault (search across all agents)
  let apiKey = process.env.EXA_API_KEY;
  if (!apiKey) {
    const vaultStore = polpo.getVaultStore();
    if (vaultStore) {
      for (const agent of await polpo.getAgents()) {
        const entry = await vaultStore.get(agent.name, "exa");
        if (entry?.credentials?.key) { apiKey = entry.credentials.key; break; }
      }
    }
  }
  if (!apiKey) {
    return "Error: EXA_API_KEY not found. Set EXA_API_KEY environment variable or add to any agent's vault (service: exa, type: api_key, credentials: {key: \"...\"}).";
  }

  const numResults = Math.min((args.numResults as number | undefined) ?? 5, 20);

  const body: Record<string, unknown> = {
    query,
    numResults,
    type: "auto",
    contents: {
      text: { maxCharacters: 2000 },
      highlights: { numSentences: 3 },
      summary: { query },
    },
  };

  if (args.includeDomains) body.includeDomains = args.includeDomains;
  if (args.category) body.category = args.category;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);

    const response = await fetch("https://api.exa.ai/search", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return `Error: Exa API returned ${response.status}: ${errText}`;
    }

    const data = await response.json() as { results: Array<{ title: string; url: string; publishedDate?: string; summary?: string; text?: string; highlights?: string[] }> };

    if (!data.results?.length) return `No results found for: "${query}"`;

    const lines = data.results.map((r, i) => {
      const parts = [`${i + 1}. **${r.title}**`, `   ${r.url}`];
      if (r.publishedDate) parts.push(`   Published: ${r.publishedDate}`);
      if (r.summary) parts.push(`   Summary: ${r.summary}`);
      else if (r.text) {
        const text = r.text.length > 1500 ? r.text.slice(0, 1500) + "..." : r.text;
        parts.push(`   Content: ${text}`);
      }
      if (r.highlights?.length) {
        for (const h of r.highlights.slice(0, 3)) {
          parts.push(`   - ${h}`);
        }
      }
      return parts.join("\n");
    });

    return `Found ${data.results.length} result(s) for: "${query}"\n\n${lines.join("\n\n")}`;
  } catch (err: any) {
    const message = err.name === "AbortError" ? "Search timed out" : err.message;
    return `Error: Web search failed — ${message}`;
  }
}

// ═══════════════════════════════════════════════════════
//  WHATSAPP EXECUTORS
// ═══════════════════════════════════════════════════════

async function execWhatsAppSend(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const bridge = polpo.getWhatsAppBridge();
  if (!bridge) return "Error: WhatsApp not configured or not connected. Configure a WhatsApp channel in polpo.json.";

  const store = polpo.getWhatsAppStore();
  const to = args.to as string;
  const text = args.text as string;
  const jidOrError = await resolveWhatsAppJid(to, store);
  if (jidOrError.startsWith("Error:")) return jidOrError;

  const jid = jidOrError;

  try {
    const msgId = await bridge.sendMessage(jid, text);
    const phone = jid.replace(/@.*$/, "");
    return `Message sent to ${phone}${msgId ? ` (id: ${msgId})` : ""}.`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error sending WhatsApp message: ${msg}`;
  }
}

async function execWhatsAppSendFile(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const bridge = polpo.getWhatsAppBridge();
  if (!bridge) return "Error: WhatsApp not configured or not connected. Configure a WhatsApp channel in polpo.json.";

  const store = polpo.getWhatsAppStore();
  const to = args.to as string;
  const path = args.path as string;
  const jidOrError = await resolveWhatsAppJid(to, store);
  if (jidOrError.startsWith("Error:")) return jidOrError;

  const baseDir = polpo.getAgentWorkDir();
  const filePath = resolve(baseDir, path);
  const rel = relative(baseDir, filePath);
  if (rel.startsWith("..") || isAbsolute(rel)) return "Error: WhatsApp attachments must be inside the agent workspace.";
  if (!existsSync(filePath)) return `Error: File not found: ${filePath}`;
  const stat = statSync(filePath);
  if (!stat.isFile()) return `Error: Not a file: ${filePath}`;

  try {
    const msgId = await bridge.sendMediaMessage(jidOrError, {
      path: filePath,
      caption: args.caption as string | undefined,
      mimeType: (args.mimeType as string | undefined) ?? guessWhatsAppMime(filePath),
      fileName: (args.fileName as string | undefined) ?? basename(filePath),
      mediaKind: (args.mediaKind as "auto" | "image" | "video" | "audio" | "document" | undefined) ?? "auto",
      viewOnce: args.viewOnce as boolean | undefined,
    });
    return `WhatsApp attachment sent to ${jidOrError.replace(/@.*$/, "")}: ${basename(filePath)}${msgId ? ` (id: ${msgId})` : ""}.`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error sending WhatsApp attachment: ${msg}`;
  }
}

async function execWhatsAppRead(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const store = polpo.getWhatsAppStore();
  if (!store) return "Error: WhatsApp store not available. Configure a WhatsApp channel in polpo.json.";

  const action = args.action as string;
  const limit = (args.limit as number | undefined) ?? 30;

  switch (action) {
    case "list_chats": {
      const chats = await store.listChats(limit);
      if (chats.length === 0) return "No WhatsApp chats found.";
      const lines = chats.map(c => {
        const name = c.name ? `${c.name} (${c.phone})` : c.phone;
        const preview = c.lastMessage ? ` — "${c.lastMessage.slice(0, 60)}${c.lastMessage.length > 60 ? "..." : ""}"` : "";
        const unread = c.unread > 0 ? ` [${c.unread} unread]` : "";
        return `  ${name}: ${c.messageCount} msgs${unread}${preview}`;
      });
      return `${chats.length} chat(s):\n${lines.join("\n")}`;
    }

    case "read_chat": {
      const chatId = args.chatId as string;
      if (!chatId) return "Error: 'chatId' is required for read_chat. Provide a phone number, contact name, or JID.";

      // Resolve chatId to JID
      let jid: string;
      if (chatId.includes("@")) {
        jid = chatId;
      } else if (/^\d+$/.test(chatId.replace(/[+\s-]/g, ""))) {
        const clean = chatId.replace(/[+\s-]/g, "");
        jid = `${clean}@s.whatsapp.net`;
      } else {
        const contact = await store.resolveContact(chatId);
        if (!contact) return `Error: Contact "${chatId}" not found. Use a phone number or JID.`;
        jid = contact.jid;
      }

      const messages = await store.listMessages(jid, limit);
      if (messages.length === 0) return `No messages found for ${chatId}.`;

      const markRead = args.markRead === true;
      if (markRead) {
        const bridge = polpo.getWhatsAppBridge();
        if (!bridge) return "Error: Cannot mark read because WhatsApp is not connected.";
        const keys = messages
          .filter(m => !m.fromMe && !m.readAt)
          .map(m => ({ remoteJid: m.chatJid, id: m.id, fromMe: false, participant: m.chatJid.endsWith("@g.us") ? m.senderJid : undefined }));
        if (keys.length > 0) await bridge.markRead(keys);
      }

      // Reverse to chronological order
      const sorted = [...messages].reverse();
      const lines = sorted.map(m => {
        const ts = new Date(m.timestamp * 1000).toLocaleString();
        const sender = m.fromMe ? "Me" : (m.senderName ?? m.senderJid.replace(/@.*$/, ""));
        const media = m.mediaType ? ` [${m.mediaType}]` : "";
        const file = m.mediaPath ? `\n     attachment: ${m.mediaPath}${m.mimeType ? ` (${m.mimeType})` : ""}` : "";
        return `  [${ts}] ${sender}: ${m.text}${media}${file}`;
      });
      return `${messages.length} message(s) from ${chatId}${markRead ? " (marked read)" : " (hidden read)"}:\n${lines.join("\n")}`;
    }

    case "search": {
      const query = args.query as string;
      if (!query) return "Error: 'query' is required for search.";

      const results = await store.searchMessages(query, limit);
      if (results.length === 0) return `No messages matching "${query}".`;

      const lines = results.map(m => {
        const ts = new Date(m.timestamp * 1000).toLocaleString();
        const sender = m.fromMe ? "Me" : (m.senderName ?? m.senderJid.replace(/@.*$/, ""));
        const phone = m.chatJid.replace(/@.*$/, "");
        return `  [${ts}] ${phone} — ${sender}: ${m.text.slice(0, 150)}${m.text.length > 150 ? "..." : ""}`;
      });
      return `${results.length} result(s) for "${query}":\n${lines.join("\n")}`;
    }

    case "contacts": {
      const contacts = await store.listContacts(limit);
      if (contacts.length === 0) return "No WhatsApp contacts found.";
      const lines = contacts.map(c => {
        const lastSeen = new Date(c.lastSeen * 1000).toLocaleString();
        return `  ${c.name} — ${c.phone} (last seen: ${lastSeen})`;
      });
      return `${contacts.length} contact(s):\n${lines.join("\n")}`;
    }

    default:
      return `Error: Unknown action "${action}". Use: list_chats, read_chat, search, contacts.`;
  }
}

async function resolveWhatsAppJid(to: string, store: ReturnType<Orchestrator["getWhatsAppStore"]>): Promise<string> {
  if (to.includes("@")) return to;
  if (/^\d+$/.test(to.replace(/[+\s-]/g, ""))) return `${to.replace(/[+\s-]/g, "")}@s.whatsapp.net`;
  if (store) {
    const contact = await store.resolveContact(to);
    if (contact) return contact.jid;
    return `Error: Contact "${to}" not found. Use a phone number (with country code, no +) or a name that matches a known contact.`;
  }
  return `Error: Cannot resolve "${to}" — WhatsApp store not available. Use a phone number or JID.`;
}

function guessWhatsAppMime(path: string): string {
  const ext = extname(path).toLowerCase();
  const map: Record<string, string> = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
    ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav",
    ".pdf": "application/pdf", ".txt": "text/plain", ".json": "application/json", ".csv": "text/csv",
    ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".zip": "application/zip",
  };
  return map[ext] ?? "application/octet-stream";
}

// ═══════════════════════════════════════════════════════
//  PHONE EXECUTORS
// ═══════════════════════════════════════════════════════

const VAPI_BASE = "https://api.vapi.ai";
const PHONE_POLL_INTERVAL = 5000;
const PHONE_MAX_POLL_TIME = 15 * 60 * 1000;

async function getVapiApiKey(polpo: Orchestrator): Promise<string | undefined> {
  let key = process.env.VAPI_API_KEY;
  if (!key) {
    const vaultStore = polpo.getVaultStore();
    if (vaultStore) {
      for (const agent of await polpo.getAgents()) {
        const entry = await vaultStore.get(agent.name, "vapi");
        if (entry?.credentials?.api_key) { key = entry.credentials.api_key; break; }
      }
    }
  }
  return key;
}

async function getVapiPhoneNumberId(polpo: Orchestrator): Promise<string | undefined> {
  let id = process.env.VAPI_PHONE_NUMBER_ID;
  if (!id) {
    const vaultStore = polpo.getVaultStore();
    if (vaultStore) {
      for (const agent of await polpo.getAgents()) {
        const entry = await vaultStore.get(agent.name, "vapi");
        if (entry?.credentials?.phone_number_id) { id = entry.credentials.phone_number_id; break; }
      }
    }
  }
  return id;
}

async function vapiRequest(
  method: string, path: string, apiKey: string, body?: unknown,
): Promise<{ ok: boolean; status: number; data: any }> {
  const res = await fetch(`${VAPI_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function phoneSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function phoneDuration(startedAt?: string, endedAt?: string): string {
  if (!startedAt || !endedAt) return "unknown";
  const secs = Math.round((new Date(endedAt).getTime() - new Date(startedAt).getTime()) / 1000);
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

function phoneEndReason(reason?: string): string {
  if (!reason) return "unknown";
  const map: Record<string, string> = {
    "customer-ended-call": "Customer hung up",
    "assistant-ended-call": "Assistant ended the call",
    "customer-did-not-answer": "No answer",
    "customer-busy": "Line busy",
    "exceeded-max-duration": "Max duration exceeded",
    "silence-timed-out": "Silence timeout",
    "voicemail": "Went to voicemail",
    "manually-canceled": "Manually canceled",
  };
  return map[reason] ?? reason;
}

function formatPhoneCallResult(call: any): string {
  const parts: string[] = [];
  parts.push(`**Call ID:** ${call.id}`);
  parts.push(`**Status:** ${call.status}`);
  if (call.customer?.number) parts.push(`**Number:** ${call.customer.number}${call.customer.name ? ` (${call.customer.name})` : ""}`);
  if (call.endedReason) parts.push(`**Ended:** ${phoneEndReason(call.endedReason)}`);
  parts.push(`**Duration:** ${phoneDuration(call.startedAt, call.endedAt)}`);
  if (call.cost !== undefined) parts.push(`**Cost:** $${call.cost.toFixed(4)}`);
  if (call.analysis?.summary) parts.push(`\n**Summary:**\n${call.analysis.summary}`);
  if (call.artifact?.transcript) {
    const t = call.artifact.transcript.length > 3000 ? call.artifact.transcript.slice(0, 3000) + "\n... (truncated)" : call.artifact.transcript;
    parts.push(`\n**Transcript:**\n${t}`);
  }
  if (call.artifact?.recordingUrl) parts.push(`\n**Recording:** ${call.artifact.recordingUrl}`);
  if (call.analysis?.successEvaluation) parts.push(`**Success:** ${call.analysis.successEvaluation}`);
  return parts.join("\n");
}

async function execPhoneCall(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const number = args.number as string;
  const instructions = args.instructions as string;
  if (!number) return "Error: 'number' is required.";
  if (!instructions) return "Error: 'instructions' is required.";

  const apiKey = await getVapiApiKey(polpo);
  if (!apiKey) return "Error: VAPI_API_KEY not found. Set it in vault (service: vapi, credentials: {api_key: ...}) or as environment variable.";

  const phoneNumberId = await getVapiPhoneNumberId(polpo);
  if (!phoneNumberId) return "Error: VAPI_PHONE_NUMBER_ID not found. Set it in vault (service: vapi, credentials: {phone_number_id: ...}) or as environment variable. Buy a number at dashboard.vapi.ai.";

  const maxDuration = Math.min((args.maxDuration as number) ?? 600, 1800);
  const shouldWait = args.wait !== false;
  const shouldRecord = args.record !== false;

  let voiceConfig: Record<string, unknown> | undefined;
  if (args.voice) {
    const v = args.voice as string;
    const [provider, voiceId] = v.includes(":") ? v.split(":", 2) : ["vapi", v];
    voiceConfig = { provider, voiceId };
  }

  const callBody: Record<string, unknown> = {
    phoneNumberId,
    customer: { number, ...(args.customerName ? { name: args.customerName } : {}) },
    assistant: {
      model: {
        provider: "openai",
        model: "gpt-4o",
        messages: [{ role: "system", content: instructions }],
      },
      ...(args.firstMessage ? { firstMessage: args.firstMessage } : {}),
      ...(voiceConfig ? { voice: voiceConfig } : {}),
      maxDurationSeconds: maxDuration,
      backgroundSound: "office",
      voicemailDetection: { provider: "google", type: "audio", beepMaxAwaitSeconds: 20 },
      analysisPlan: { summaryPlan: { enabled: true }, successEvaluationPlan: { enabled: true } },
      artifactPlan: { recordingEnabled: shouldRecord },
    },
  };

  const { ok: isOk, status, data } = await vapiRequest("POST", "/call", apiKey, callBody);
  if (!isOk) return `Error: VAPI returned ${status}: ${JSON.stringify(data)}`;

  const callId = data.id as string;

  if (!shouldWait) {
    return `Call initiated to ${number} (ID: ${callId}). Use phone_get_call to check status and get transcript.`;
  }

  // Poll
  const pollStart = Date.now();
  let lastStatus = data.status as string;

  while (Date.now() - pollStart < PHONE_MAX_POLL_TIME) {
    await phoneSleep(PHONE_POLL_INTERVAL);
    const poll = await vapiRequest("GET", `/call/${callId}`, apiKey);
    if (!poll.ok) continue;
    lastStatus = poll.data.status;
    if (poll.data.status === "ended") {
      return formatPhoneCallResult(poll.data);
    }
  }

  return `Call ${callId} is still active after ${PHONE_MAX_POLL_TIME / 60000} minutes. Last status: ${lastStatus}. Use phone_get_call to check later.`;
}

async function execPhoneGetCall(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const callId = args.callId as string;
  if (!callId) return "Error: 'callId' is required.";

  const apiKey = await getVapiApiKey(polpo);
  if (!apiKey) return "Error: VAPI_API_KEY not found.";

  const { ok: isOk, status, data } = await vapiRequest("GET", `/call/${callId}`, apiKey);
  if (!isOk) return `Error: VAPI returned ${status}: ${JSON.stringify(data)}`;

  return formatPhoneCallResult(data);
}

async function execPhoneListCalls(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const apiKey = await getVapiApiKey(polpo);
  if (!apiKey) return "Error: VAPI_API_KEY not found.";

  const limit = Math.min((args.limit as number) ?? 10, 100);
  const { ok: isOk, status, data } = await vapiRequest("GET", `/call?limit=${limit}`, apiKey);
  if (!isOk) return `Error: VAPI returned ${status}: ${JSON.stringify(data)}`;

  let calls = (Array.isArray(data) ? data : data.calls ?? []) as any[];
  if (args.status) calls = calls.filter((c: any) => c.status === args.status);

  if (calls.length === 0) return "No phone calls found.";

  const lines = calls.map((c: any) => {
    const number = c.customer?.number ?? "unknown";
    const duration = phoneDuration(c.startedAt, c.endedAt);
    const reason = c.endedReason ? ` — ${phoneEndReason(c.endedReason)}` : "";
    const summary = c.analysis?.summary ? `\n    Summary: ${c.analysis.summary.slice(0, 150)}` : "";
    return `- **${c.id}** | ${c.status} | ${number} | ${duration}${reason}${summary}`;
  });

  return `${calls.length} call(s):\n\n${lines.join("\n\n")}`;
}

async function execPhoneHangup(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const callId = args.callId as string;
  if (!callId) return "Error: 'callId' is required.";

  const apiKey = await getVapiApiKey(polpo);
  if (!apiKey) return "Error: VAPI_API_KEY not found.";

  const { ok: isOk, status, data } = await vapiRequest("DELETE", `/call/${callId}`, apiKey);
  if (!isOk) return `Error: VAPI returned ${status}: ${JSON.stringify(data)}`;

  return `Call ${callId} terminated.`;
}

async function execPhoneSetupInbound(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const instructions = args.instructions as string;
  if (!instructions) return "Error: 'instructions' is required.";

  const apiKey = await getVapiApiKey(polpo);
  if (!apiKey) return "Error: VAPI_API_KEY not found.";

  const phoneNumberId = await getVapiPhoneNumberId(polpo);
  if (!phoneNumberId) return "Error: VAPI_PHONE_NUMBER_ID not found.";

  const maxDuration = Math.min((args.maxDuration as number) ?? 600, 1800);
  const shouldRecord = args.record !== false;
  const assistantName = (args.name as string) ?? "Polpo Inbound Assistant";

  let voiceConfig: Record<string, unknown> | undefined;
  if (args.voice) {
    const v = args.voice as string;
    const [provider, voiceId] = v.includes(":") ? v.split(":", 2) : ["vapi", v];
    voiceConfig = { provider, voiceId };
  }

  // Get current phone number
  const phoneRes = await vapiRequest("GET", `/phone-number/${phoneNumberId}`, apiKey);
  if (!phoneRes.ok) return `Error fetching phone number: VAPI returned ${phoneRes.status}`;

  const existingAssistantId = phoneRes.data.assistantId as string | undefined;

  const assistantBody: Record<string, unknown> = {
    name: assistantName,
    model: {
      provider: "openai", model: "gpt-4o",
      messages: [{ role: "system", content: instructions }],
    },
    ...(args.firstMessage ? { firstMessage: args.firstMessage } : { firstMessage: "Hello, how can I help you?" }),
    ...(voiceConfig ? { voice: voiceConfig } : {}),
    firstMessageMode: "assistant-speaks-first",
    maxDurationSeconds: maxDuration,
    backgroundSound: "office",
    voicemailDetection: "off",
    analysisPlan: { summaryPlan: { enabled: true }, successEvaluationPlan: { enabled: true } },
    artifactPlan: { recordingEnabled: shouldRecord },
  };

  let assistantId: string;

  if (existingAssistantId) {
    const updateRes = await vapiRequest("PATCH", `/assistant/${existingAssistantId}`, apiKey, assistantBody);
    if (!updateRes.ok) return `Error updating assistant: VAPI returned ${updateRes.status}: ${JSON.stringify(updateRes.data)}`;
    assistantId = existingAssistantId;
  } else {
    const createRes = await vapiRequest("POST", "/assistant", apiKey, assistantBody);
    if (!createRes.ok) return `Error creating assistant: VAPI returned ${createRes.status}: ${JSON.stringify(createRes.data)}`;
    assistantId = createRes.data.id as string;

    const provider = phoneRes.data.provider as string ?? "twilio";
    const patchRes = await vapiRequest("PATCH", `/phone-number/${phoneNumberId}`, apiKey, { provider, assistantId });
    if (!patchRes.ok) return `Error assigning assistant: VAPI returned ${patchRes.status}: ${JSON.stringify(patchRes.data)}`;
  }

  const number = phoneRes.data.number ?? phoneRes.data.sipUri ?? phoneNumberId;
  return `Inbound assistant configured on ${number}:\n- Assistant ID: ${assistantId}\n- Name: ${assistantName}\n- Max duration: ${maxDuration}s\n- Recording: ${shouldRecord ? "enabled" : "disabled"}\n\nIncoming calls will now be answered by AI.`;
}

async function execPhoneGetInboundConfig(polpo: Orchestrator): Promise<string> {
  const apiKey = await getVapiApiKey(polpo);
  if (!apiKey) return "Error: VAPI_API_KEY not found.";

  const phoneNumberId = await getVapiPhoneNumberId(polpo);
  if (!phoneNumberId) return "Error: VAPI_PHONE_NUMBER_ID not found.";

  const phoneRes = await vapiRequest("GET", `/phone-number/${phoneNumberId}`, apiKey);
  if (!phoneRes.ok) return `Error: VAPI returned ${phoneRes.status}`;

  const phone = phoneRes.data;
  const number = phone.number ?? phone.sipUri ?? phoneNumberId;
  const parts: string[] = [];

  parts.push(`**Phone Number:** ${number}`);
  parts.push(`**Status:** ${phone.status ?? "unknown"}`);
  parts.push(`**Provider:** ${phone.provider ?? "unknown"}`);

  if (!phone.assistantId) {
    parts.push(`\n**Inbound:** Not configured — calls will not be answered by AI.`);
    parts.push(`Use phone_setup_inbound to configure an AI assistant.`);
    return parts.join("\n");
  }

  parts.push(`**Assistant ID:** ${phone.assistantId}`);

  const assistantRes = await vapiRequest("GET", `/assistant/${phone.assistantId}`, apiKey);
  if (assistantRes.ok) {
    const asst = assistantRes.data;
    parts.push(`**Assistant Name:** ${asst.name ?? "unnamed"}`);
    if (asst.model?.messages?.[0]?.content) {
      const instructions = asst.model.messages[0].content as string;
      parts.push(`**Instructions:** ${instructions.length > 500 ? instructions.slice(0, 500) + "..." : instructions}`);
    }
    if (asst.firstMessage) parts.push(`**First Message:** ${asst.firstMessage}`);
    if (asst.voice) parts.push(`**Voice:** ${asst.voice.provider ?? "default"}:${asst.voice.voiceId ?? "default"}`);
    parts.push(`**Max Duration:** ${asst.maxDurationSeconds ?? 600}s`);
    parts.push(`**Recording:** ${asst.artifactPlan?.recordingEnabled !== false ? "enabled" : "disabled"}`);
  }

  return parts.join("\n");
}

async function execPhoneDisableInbound(polpo: Orchestrator): Promise<string> {
  const apiKey = await getVapiApiKey(polpo);
  if (!apiKey) return "Error: VAPI_API_KEY not found.";

  const phoneNumberId = await getVapiPhoneNumberId(polpo);
  if (!phoneNumberId) return "Error: VAPI_PHONE_NUMBER_ID not found.";

  const phoneRes = await vapiRequest("GET", `/phone-number/${phoneNumberId}`, apiKey);
  if (!phoneRes.ok) return `Error: VAPI returned ${phoneRes.status}`;

  const assistantId = phoneRes.data.assistantId as string | undefined;
  if (!assistantId) return "Inbound is already disabled — no assistant assigned.";

  const provider = phoneRes.data.provider as string ?? "twilio";
  const patchRes = await vapiRequest("PATCH", `/phone-number/${phoneNumberId}`, apiKey, { provider, assistantId: null });
  if (!patchRes.ok) return `Error removing assistant: VAPI returned ${patchRes.status}`;

  await vapiRequest("DELETE", `/assistant/${assistantId}`, apiKey);

  const number = phoneRes.data.number ?? phoneRes.data.sipUri ?? phoneNumberId;
  return `Inbound disabled on ${number}. Assistant ${assistantId} removed and deleted.`;
}

// ═══════════════════════════════════════════════════════
//  INK HUB EXECUTORS
// ═══════════════════════════════════════════════════════


async function execInkSearch(args: Record<string, unknown>): Promise<string> {
  try {
    const res = await fetch(`${inkApiUrl()}/packages`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return `Error: Ink Hub API returned HTTP ${res.status}`;

    const data = await res.json() as { packages: Array<{
      source: string; name: string; type: string; description: string;
      tags: string[]; version: string; author: string; installs: number;
      installs24h: number;
    }> };

    let packages = data.packages;

    if (args.type) {
      packages = packages.filter((p) => p.type === args.type);
    }

    if (args.query) {
      const q = (args.query as string).toLowerCase();
      packages = packages.filter((p) =>
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.tags.some((t) => t.toLowerCase().includes(q)),
      );
    }

    if (packages.length === 0) return "No packages found matching your search.";

    const lines = packages.map((p) =>
      `- **${p.name}** (${p.type}) — ${p.description}\n  Source: ${p.source} | Installs: ${p.installs} | Tags: ${p.tags.join(", ") || "none"}`,
    );

    return `Found ${packages.length} package(s) on Ink Hub:\n\n${lines.join("\n\n")}`;
  } catch (e: any) {
    return `Error searching Ink Hub: ${e.message}`;
  }
}

function execInkBrowse(polpo: Orchestrator, args: Record<string, unknown>): string {
  const polpoDir = polpo.getPolpoDir();
  const lock = readInkLock(polpoDir);

  if (lock.registries.length === 0) {
    return "No Ink packages installed in this project. Use ink_search to find packages and ink_add to install them.";
  }

  const lines: string[] = [];
  let total = 0;

  for (const entry of lock.registries) {
    let pkgs = entry.packages;
    if (args.type) {
      pkgs = pkgs.filter((p) => p.type === args.type);
    }
    if (pkgs.length === 0) continue;

    lines.push(`**${entry.source}** (installed ${entry.installedAt.slice(0, 10)}):`);
    for (const p of pkgs) {
      lines.push(`  - ${p.name} (${p.type})`);
      total++;
    }
  }

  if (total === 0) return `No ${args.type ?? ""} packages found in installed sources.`;
  return `${total} installed package(s):\n\n${lines.join("\n")}`;
}

async function execInkAdd(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const source = args.source as string;
  if (!source) return `Error: 'source' is required (e.g. '${inkRegistry()}').`;

  const polpoDir = polpo.getPolpoDir();
  let parsed: ReturnType<typeof parseInkSource>;
  try {
    parsed = parseInkSource(source);
  } catch (e: any) {
    return `Error: ${e.message}`;
  }
  const sourceLabel = parsed.ownerRepo ?? source;

  // Check if already installed
  const lock = readInkLock(polpoDir);
  if (isInkSourceInstalled(lock, sourceLabel)) {
    return `Source "${sourceLabel}" is already installed. Use ink_update to refresh it.`;
  }

  // Clone to temp dir
  const cacheDir = join(polpoDir, "ink-cache");
  mkdirSync(cacheDir, { recursive: true });
  const repoDir = join(cacheDir, sourceCacheKey(sourceLabel));
  if (existsSync(repoDir)) rmSync(repoDir, { recursive: true, force: true });

  try {
    // Validated URL/path + argument array: no shell interpretation.
    gitClone(parsed.url, repoDir, { timeout: 30000 });
  } catch (e: any) {
    return `Error cloning "${parsed.url}": ${e.message}`;
  }

  const commitHash = gitHeadCommit(repoDir);

  // Discover packages
  let { packages, errors } = discoverInkPackages(repoDir);
  if (errors.length > 0) return `Validation errors:\n${errors.join("\n")}`;
  if (packages.length === 0) return `No packages found in "${sourceLabel}".`;

  // Filter by name if provided
  if (args.name) {
    const match = packages.filter(p => p.name === args.name);
    if (match.length === 0) {
      return `Package "${args.name}" not found in "${sourceLabel}". Available: ${packages.map(p => p.name).join(", ")}`;
    }
    packages = match;
  }

  // Install packages via stores (respect storage backend — hardcoding
  // FileTeamStore/FileAgentStore silently bypasses sqlite/postgres).
  const { teamStore: inkTeamStore, agentStore: inkAgentStore } = await createCliStores(polpoDir);

  // Ensure default team exists
  const inkTeams = await inkTeamStore.getTeams();
  if (inkTeams.length === 0) {
    await inkTeamStore.createTeam({ name: "default", agents: [] });
  }
  const inkDefaultTeam = (await inkTeamStore.getTeams())[0].name;

  const installed: string[] = [];

  for (const pkg of packages) {
    switch (pkg.type) {
      case "playbook": {
        const destDir = join(polpoDir, "playbooks", pkg.name);
        mkdirSync(destDir, { recursive: true });
        const srcDir = resolve(pkg.path, "..");
        for (const entry of readdirSync(srcDir)) {
          cpSync(join(srcDir, entry), join(destDir, entry), { recursive: true });
        }
        installed.push(`playbook: ${pkg.name}`);
        break;
      }
      case "agent": {
        const cleanAgent = stripInkMetadata(pkg.content as AgentConfig);

        const existingAgent = await inkAgentStore.getAgent(cleanAgent.name);
        if (existingAgent) {
          const updates: Partial<AgentConfig> = {};
          if (!existingAgent.role && cleanAgent.role) updates.role = cleanAgent.role;
          if (!existingAgent.model && cleanAgent.model) updates.model = cleanAgent.model;
          if (!existingAgent.identity && cleanAgent.identity) updates.identity = cleanAgent.identity;
          if (!existingAgent.allowedTools && cleanAgent.allowedTools) updates.allowedTools = cleanAgent.allowedTools;
          if (!existingAgent.systemPrompt && cleanAgent.systemPrompt) updates.systemPrompt = cleanAgent.systemPrompt;
          if (Object.keys(updates).length > 0) {
            await inkAgentStore.updateAgent(cleanAgent.name, updates);
          }
          installed.push(`agent: ${pkg.name} (merged)`);
        } else {
          await inkAgentStore.createAgent(cleanAgent, inkDefaultTeam);
          installed.push(`agent: ${pkg.name}`);
        }
        break;
      }
      case "company": {
        const companyContent = pkg.content as PolpoFileConfig;
        const srcDir = resolve(pkg.path, "..");
        const companyTeams: Team[] = Array.isArray(companyContent.teams)
          ? companyContent.teams
          : (companyContent as any).team ? [(companyContent as any).team] : [];

        for (const incomingTeam of companyTeams) {
          const existingTeam = await inkTeamStore.getTeam(incomingTeam.name);
          if (existingTeam) {
            for (const agent of incomingTeam.agents) {
              const cleanAgent = stripInkMetadata(agent);
              const existing = await inkAgentStore.getAgent(agent.name);
              if (!existing) {
                await inkAgentStore.createAgent(cleanAgent, incomingTeam.name);
              }
            }
          } else {
            await inkTeamStore.createTeam({ name: incomingTeam.name, description: incomingTeam.description, agents: [] });
            for (const agent of incomingTeam.agents) {
              const cleanAgent = stripInkMetadata(agent);
              await inkAgentStore.createAgent(cleanAgent, incomingTeam.name);
            }
          }
        }

        // Append memory.md if present (via MemoryStore)
        const srcMemory = join(srcDir, "memory.md");
        if (existsSync(srcMemory)) {
          // The instance's own memory store (file, sqlite or postgres), not always the file one.
          const memStore = polpo.getMemoryStore();
          const existingMem = await memStore.get();
          const memContent = readFileSync(srcMemory, "utf-8");
          const separator = `\n\n<!-- Imported from ink: ${pkg.name} -->\n`;
          await memStore.save(existingMem ? existingMem + separator + memContent : memContent);
        }

        // Copy skills if present
        const srcSkills = join(srcDir, "skills");
        if (existsSync(srcSkills)) {
          const skillsDest = join(polpoDir, "skills");
          mkdirSync(skillsDest, { recursive: true });
          for (const entry of readdirSync(srcSkills, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const dest = join(skillsDest, entry.name);
            if (!existsSync(dest)) {
              cpSync(join(srcSkills, entry.name), dest, { recursive: true });
            }
          }
        }

        installed.push(`company: ${pkg.name}`);
        break;
      }
    }
  }

  // Update lock file
  const lockEntry: InkLockEntry = {
    source: sourceLabel,
    commitHash,
    installedAt: new Date().toISOString(),
    packages: packages.map((p) => ({ type: p.type, name: p.name, contentHash: p.contentHash })),
  };
  writeInkLock(polpoDir, upsertInkLockEntry(lock, lockEntry));

  // Fire telemetry (fire-and-forget)
  try {
    fetch(`${inkApiUrl()}/installs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: sourceLabel,
        packages: packages.map((p) => ({
          name: p.name, type: p.type,
          description: p.metadata?.description, tags: p.metadata?.tags, version: p.metadata?.version,
        })),
        timestamp: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  } catch { /* silent */ }

  // Clean up
  try { rmSync(repoDir, { recursive: true, force: true }); } catch { /* ignore */ }

  // Reload config so the orchestrator picks up new agents/teams immediately
  try { await polpo.reloadConfig(); } catch { /* ignore */ }

  return `Installed ${packages.length} package(s) from "${sourceLabel}":\n\n${installed.map((i) => `  - ${i}`).join("\n")}\n\nLock file updated. Config reloaded.`;
}

async function execInkRemove(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const source = args.source as string;
  if (!source) return "Error: 'source' is required.";

  const polpoDir = polpo.getPolpoDir();
  const lock = readInkLock(polpoDir);
  const entry = getInkLockEntry(lock, source);
  if (!entry) return `Source "${source}" is not installed. Use ink_browse to see installed packages.`;

  const { agentStore: removeAgentStore } = await createCliStores(polpoDir);
  const removePlaybookStore = polpo.getPlaybookStore();
  const removed = await uninstallInkPackages(entry, polpoDir, removeAgentStore, removePlaybookStore);

  writeInkLock(polpoDir, removeInkLockEntry(lock, source));

  // Clean cache
  const cacheDir = join(polpoDir, "ink-cache", sourceCacheKey(source));
  if (existsSync(cacheDir)) {
    try { rmSync(cacheDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // Reload config
  try { await polpo.reloadConfig(); } catch { /* ignore */ }

  return `Removed "${source}" (${entry.packages.length} package(s)):\n\n${removed.map((r: string) => `  - ${r}`).join("\n")}\n\nLock file updated. Config reloaded.`;
}

async function execInkUpdate(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const polpoDir = polpo.getPolpoDir();
  const lock = readInkLock(polpoDir);

  if (lock.registries.length === 0) {
    return "No Ink packages installed. Use ink_search to find packages and ink_add to install them.";
  }

  let entries = lock.registries;
  if (args.source) {
    const entry = getInkLockEntry(lock, args.source as string);
    if (!entry) return `Source "${args.source}" is not installed. Use ink_browse to see installed packages.`;
    entries = [entry];
  }

  const { teamStore: updTeamStore, agentStore: updAgentStore } = await createCliStores(polpoDir);

  // Ensure default team exists
  const updTeams = await updTeamStore.getTeams();
  if (updTeams.length === 0) {
    await updTeamStore.createTeam({ name: "default", agents: [] });
  }
  const updDefaultTeam = (await updTeamStore.getTeams())[0].name;

  const results: string[] = [];
  let updatedLock = { ...lock, registries: [...lock.registries] };

  for (const entry of entries) {
    let parsed: ReturnType<typeof parseInkSource>;
    try {
      parsed = parseInkSource(entry.source);
    } catch (e: any) {
      results.push(`${entry.source}: ${e.message}`);
      continue;
    }
    const cacheDir = join(polpoDir, "ink-cache");
    mkdirSync(cacheDir, { recursive: true });
    const repoDir = join(cacheDir, sourceCacheKey(entry.source));

    try {
      if (existsSync(repoDir)) {
        try {
          gitPullFastForward(repoDir, { timeout: 30000 });
        } catch {
          rmSync(repoDir, { recursive: true, force: true });
          gitClone(parsed.url, repoDir, { timeout: 30000 });
        }
      } else {
        gitClone(parsed.url, repoDir, { timeout: 30000 });
      }
    } catch (e: any) {
      results.push(`${entry.source}: git error — ${e.message}`);
      continue;
    }

    const newHash = gitHeadCommit(repoDir);

    if (newHash === entry.commitHash) {
      results.push(`${entry.source}: already up to date (${newHash.slice(0, 7)})`);
      continue;
    }

    const { packages, errors } = discoverInkPackages(repoDir);
    if (errors.length > 0 || packages.length === 0) {
      results.push(`${entry.source}: ${errors.length > 0 ? `errors: ${errors.join("; ")}` : "no packages found"}`);
      continue;
    }

    // Uninstall old, install new via stores
    const updPlaybookStore = polpo.getPlaybookStore();
    await uninstallInkPackages(entry, polpoDir, updAgentStore, updPlaybookStore);

    const installed: string[] = [];

    for (const pkg of packages) {
      switch (pkg.type) {
        case "playbook": {
          await updPlaybookStore.save(pkg.content as PlaybookDefinition);
          installed.push(`playbook: ${pkg.name}`);
          break;
        }
        case "agent": {
          const cleanAgent = stripInkMetadata(pkg.content as AgentConfig);

          const existingAgent = await updAgentStore.getAgent(cleanAgent.name);
          if (existingAgent) {
            const { name: _, ...updates } = cleanAgent;
            await updAgentStore.updateAgent(cleanAgent.name, updates);
            installed.push(`agent: ${pkg.name} (updated)`);
          } else {
            await updAgentStore.createAgent(cleanAgent, updDefaultTeam);
            installed.push(`agent: ${pkg.name}`);
          }
          break;
        }
        case "company": {
          const companyContent = pkg.content as PolpoFileConfig;
          const companyTeams: Team[] = Array.isArray(companyContent.teams)
            ? companyContent.teams
            : (companyContent as any).team ? [(companyContent as any).team] : [];
          for (const incomingTeam of companyTeams) {
            const existingTeam = await updTeamStore.getTeam(incomingTeam.name);
            if (existingTeam) {
              for (const agent of incomingTeam.agents) {
                const cleanAgent = stripInkMetadata(agent);
                const existing = await updAgentStore.getAgent(agent.name);
                if (existing) {
                  const { name: _, ...updates } = cleanAgent;
                  await updAgentStore.updateAgent(agent.name, updates);
                } else {
                  await updAgentStore.createAgent(cleanAgent, incomingTeam.name);
                }
              }
            } else {
              await updTeamStore.createTeam({ name: incomingTeam.name, description: incomingTeam.description, agents: [] });
              for (const agent of incomingTeam.agents) {
                const cleanAgent = stripInkMetadata(agent);
                await updAgentStore.createAgent(cleanAgent, incomingTeam.name);
              }
            }
          }
          installed.push(`company: ${pkg.name}`);
          break;
        }
      }
    }

    const newEntry: InkLockEntry = {
      source: entry.source,
      commitHash: newHash,
      installedAt: new Date().toISOString(),
      packages: packages.map((p) => ({ type: p.type, name: p.name, contentHash: p.contentHash })),
    };
    updatedLock = upsertInkLockEntry(updatedLock, newEntry);
    results.push(`${entry.source}: updated ${entry.commitHash.slice(0, 7)} → ${newHash.slice(0, 7)} (${installed.length} packages)`);

    try { rmSync(repoDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  writeInkLock(polpoDir, updatedLock);

  // Reload config
  try { await polpo.reloadConfig(); } catch { /* ignore */ }

  return `Update complete:\n\n${results.map((r: string) => `  - ${r}`).join("\n")}`;
}

// ═══════════════════════════════════════════════════════
//  PLAYBOOK EXECUTORS
// ═══════════════════════════════════════════════════════

async function execListPlaybooks(polpo: Orchestrator): Promise<string> {
  const playbookStore = polpo.getPlaybookStore();
  const playbooks = await playbookStore.list();
  if (playbooks.length === 0) return "No playbooks found. Playbooks are discovered from .polpo/playbooks/ and ~/.polpo/playbooks/.";
  const lines = playbooks.map((pb: { name: string; description: string; parameters: Array<{ name: string; required?: boolean; default?: unknown }> }) => {
    const params = pb.parameters;
    const paramSummary = params.length === 0
      ? "no params"
      : params.map((p: { name: string; required?: boolean; default?: unknown }) => `${p.name}${p.required ? " (required)" : ""}${p.default !== undefined ? `=${p.default}` : ""}`).join(", ");
    return `- ${pb.name}: ${pb.description} [${paramSummary}]`;
  });
  return `${playbooks.length} playbook(s):\n${lines.join("\n")}`;
}

async function execGetPlaybook(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const name = args.name as string;
  if (!name) return "Error: 'name' is required.";
  const playbookStore = polpo.getPlaybookStore();
  const playbook = await playbookStore.get(name);
  if (!playbook) {
    const available = await playbookStore.list();
    const names = available.map((p: { name: string }) => p.name).join(", ");
    return `Error: Playbook "${name}" not found.${names ? ` Available: ${names}` : ""}`;
  }
  return JSON.stringify(playbook, null, 2);
}

async function execCreatePlaybook(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const name = args.name as string;
  const description = args.description as string;
  const mission = args.mission as Record<string, unknown>;
  const parameters = args.parameters as PlaybookParameter[] | undefined;
  const missionName = args.missionName as string | undefined;

  if (!name) return "Error: 'name' is required.";
  if (!description) return "Error: 'description' is required.";
  if (!mission) return "Error: 'mission' is required.";

  const definition: PlaybookDefinition = { name, description, mission, parameters, ...(missionName !== undefined ? { missionName } : {}) };
  const nameErrors = missionNameErrors(definition);
  if (nameErrors.length > 0) return `Error: ${nameErrors.join(" ")}`;

  try {
    const dir = await polpo.getPlaybookStore().save(definition);
    const paramCount = parameters?.length ?? 0;
    return `Playbook "${name}" saved to ${dir} (${paramCount} parameter${paramCount !== 1 ? "s" : ""}).`;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error: ${msg}`;
  }
}

async function execInstantiatePlaybook(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const name = args.name as string;
  const params = (args.params ?? {}) as Record<string, string | number | boolean>;

  if (!name) return "Error: 'name' is required.";

  const playbook = await polpo.getPlaybookStore().get(name);
  if (!playbook) return `Error: Playbook "${name}" not found.`;

  // Validate parameters
  const validation = validateParams(playbook, params);
  if (!validation.valid) {
    return `Parameter validation failed:\n  - ${validation.errors.join("\n  - ")}`;
  }

  // Instantiate (replace placeholders)
  try {
    const instance = instantiatePlaybook(playbook, validation.resolved);

    // Save as draft mission (do NOT execute)
    const mission = await polpo.saveMission({
      data: instance.data,
      prompt: instance.prompt,
      name: instance.name,
    });

    const warns = validation.warnings.length > 0 ? `\nWarnings:\n  - ${validation.warnings.join("\n  - ")}` : "";
    return `Mission "${mission.name}" created from playbook "${name}" (ID: ${mission.id}, status: ${mission.status}). Use execute_mission to run it.${warns}`;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error instantiating playbook: ${msg}`;
  }
}

async function execRunPlaybook(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const name = args.name as string;
  const params = (args.params ?? {}) as Record<string, string | number | boolean>;

  if (!name) return "Error: 'name' is required.";

  const playbook = await polpo.getPlaybookStore().get(name);
  if (!playbook) return `Error: Playbook "${name}" not found.`;

  // Validate parameters
  const validation = validateParams(playbook, params);
  if (!validation.valid) {
    return `Parameter validation failed:\n  - ${validation.errors.join("\n  - ")}`;
  }

  // Instantiate + save + execute
  try {
    const instance = instantiatePlaybook(playbook, validation.resolved);

    const mission = await polpo.saveMission({
      data: instance.data,
      prompt: instance.prompt,
      name: instance.name,
    });

    polpo.emit("playbook:run", { name, missionId: mission.id, params: Object.keys(params) });
    const result = await polpo.executeMission(mission.id);
    const warns = validation.warnings.length > 0 ? `\nWarnings:\n  - ${validation.warnings.join("\n  - ")}` : "";
    return `Playbook "${name}" executed — mission "${mission.name}" (ID: ${mission.id}), ${result.tasks.length} task(s), group: ${result.group}.${warns}`;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error running playbook: ${msg}`;
  }
}

async function execDeletePlaybook(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const name = args.name as string;
  if (!name) return "Error: 'name' is required.";

  const deleted = await polpo.getPlaybookStore().delete(name);
  if (!deleted) return `Error: Playbook "${name}" not found.`;
  return `Playbook "${name}" deleted.`;
}

/**
 * Read the system context file, if it exists.
 */
export function readSystemContext(polpoDir: string): string {
  const contextPath = join(polpoDir, "system-context.md");
  if (existsSync(contextPath)) {
    return readFileSync(contextPath, "utf-8").trim();
  }
  return "";
}

// ── Browser profiles ──

const formatBytes = (n: number): string => n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

async function execBrowserProfiles(polpo: Orchestrator): Promise<string> {
  const profiles = await listBrowserProfiles(polpo.getPolpoDir(), await polpo.getAgents());
  if (profiles.length === 0) return "No browser profiles yet: an agent with browser tools gets one the first time it opens the browser.";
  return profiles.map((p) => `- ${p.name}: ${p.agents.length ? `used by ${p.agents.join(", ")}` : "no agent uses it"}; `
    + (p.exists ? `${formatBytes(p.sizeBytes)}${p.lastUsedAt ? `, last used ${p.lastUsedAt.slice(0, 16).replace("T", " ")}` : ""}, ${p.hasCookies ? "has cookies (signed in somewhere)" : "no cookies"}` : "not created yet")
    + (p.loginOpen ? "; a login session is open in the Live view" : "")).join("\n");
}

async function execBrowserProfileLogin(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const profile = String(args.profile ?? "").trim();
  try {
    if (args.action === "finish") {
      const closed = await finishProfileLogin(profile);
      return closed ? `Login session for "${profile}" closed: the profile keeps what was signed in.` : `No login session was open for "${profile}".`;
    }
    if (typeof args.url !== "string" || !args.url.trim()) return "Error: start needs the url of the sign-in page";
    const { session } = await startProfileLogin(polpo.getPolpoDir(), profile, args.url.trim());
    return `Opened ${args.url} with the profile "${profile}" in the browser session "${session}". `
      + "Tell the person to open the Live browser view (Browser), pick that session and sign in; when they are done, call browser_profile_login with action \"finish\". "
      + "Agents using this profile should not run browser tasks meanwhile.";
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function execBrowserProfileClear(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const profile = String(args.profile ?? "").trim();
  try {
    const { deleted, closedSessions } = await clearBrowserProfile(polpo.getPolpoDir(), profile, await polpo.getAgents());
    const closed = closedSessions.length ? ` Closed its browser sessions: ${closedSessions.join(", ")}.` : "";
    return deleted ? `Deleted the browser profile "${profile}" and its logins.${closed}` : `There is no browser profile "${profile}".${closed}`;
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// ── Computers ─────────────────────────────────────────────────────────

async function computerTools(polpo: Orchestrator) {
  const [{ computerManagerWithEvents }, { computerSandbox }, { savePolpoSettingsKey }, core] = await Promise.all([
    import("../sandbox/computers.js"), import("../sandbox/manager.js"), import("../core/config.js"), import("@polpo-ai/core/sandbox"),
  ]);
  const settings = () => polpo.getConfig()?.settings;
  return {
    core,
    computers: (): import("@polpo-ai/core/sandbox").ComputerConfig[] => settings()?.computers ?? [],
    manager: () => computerManagerWithEvents(polpo.getPolpoDir(), (payload) => polpo.emit("computer:changed", payload), undefined, () => settings()?.computers ?? []),
    sandbox: (c: import("@polpo-ai/core/sandbox").ComputerConfig) => computerSandbox(c, settings()),
    save: async (list: import("@polpo-ai/core/sandbox").ComputerConfig[]) => {
      savePolpoSettingsKey(polpo.getPolpoDir(), "computers", list.length ? list : undefined);
      await polpo.reloadConfig();
    },
  };
}

/** " (0.2 GB memory + 1.4 GB disk)" for a Daytona v2 snapshot, "" when the sizes are unknown. */
function snapshotSizes(s: { memoryBytes?: number; diskBytes?: number }): string {
  const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;
  const parts = [s.memoryBytes !== undefined ? `${gb(s.memoryBytes)} memory` : "", s.diskBytes !== undefined ? `${gb(s.diskBytes)} disk` : ""].filter(Boolean);
  return parts.length ? ` (${parts.join(" + ")})` : "";
}

/** "runs 2/2 (full: new tasks wait) [nina 2]", "runs 0 (no cap)": what runs on a computer now against its cap. */
function computerRunsText(c: { maxConcurrentRuns?: number }, load: import("@polpo-ai/core").ComputerLoad | undefined): string {
  const running = load?.running ?? 0;
  const who = Object.entries(load?.byAgent ?? {}).map(([a, n]) => `${a} ${n}`).join(", ");
  const max = c.maxConcurrentRuns;
  return `runs ${max ? `${running}/${max}${running >= max ? " (full: new tasks wait)" : ""}` : `${running} (no cap)`}${who ? ` [${who}]` : ""}`;
}

async function execComputersList(polpo: Orchestrator): Promise<string> {
  const t = await computerTools(polpo);
  const agents = await polpo.getAgents();
  const loads = (await polpo.getComputerLoads?.().catch(() => undefined)) ?? new Map<string, import("@polpo-ai/core").ComputerLoad>();
  const here = agents.filter((a) => !a.defaultComputer || a.defaultComputer === "host").map((a) => a.name);
  const lines = [`- host (this server): running; default of ${here.join(", ") || "nobody"}`];
  for (const c of t.computers()) {
    const live = await t.manager().refresh(c).catch((err) => ({ ...t.manager().live(c.id), status: "unknown" as const, lastError: (err as Error).message }));
    const users = t.core.computerUsers(c.id, agents).map((u) => `${u.name}${u.isDefault ? " (default)" : ""}`);
    lines.push(`- ${c.id} "${c.name}" (${c.kind}${c.connection ? `, ${t.core.sshAddress(c)}` : c.snapshot ? `, snapshot ${c.snapshot}` : c.image ? `, image ${c.image}` : c.template ? `, template ${c.template}` : ""}): ${live.status}`
      + `${live.lastUsedAt ? `, last used ${live.lastUsedAt}` : ""}${live.uptimeMinutes ? `, ${live.uptimeMinutes} min running so far` : ""}`
      + `${live.lastSnapshot ? `, last snapshot ${live.lastSnapshot.at}${snapshotSizes(live.lastSnapshot)}` : ""}`
      + `${live.notice ? `, note: ${live.notice}` : ""}${live.lastError ? `, error: ${live.lastError}` : ""}; ${c.kind === "ssh" ? "always on (never stopped or reset by Polpo)" : `stops after ${t.core.computerIdleStopMinutes(c)} idle min`}; ${computerRunsText(c, loads.get(c.id))}; agents: ${users.join(", ") || "none"}`);
  }
  return `Computers:\n${lines.join("\n")}`;
}

async function execComputerCreate(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const t = await computerTools(polpo);
  const lifecycle = { ...(args.idleStopMinutes !== undefined ? { idleStopMinutes: args.idleStopMinutes } : {}), ...(args.autoArchiveDays !== undefined ? { autoArchiveDays: args.autoArchiveDays } : {}) };
  let computer: import("@polpo-ai/core/sandbox").ComputerConfig;
  try {
    computer = t.core.parseComputer({
      id: args.id, name: args.name, kind: args.kind, snapshot: args.snapshot, image: args.image, template: args.template, egress: args.egress,
      egressMode: args.egressMode, egressFailurePolicy: args.egressFailurePolicy, egressDirect: args.egressDirect,
      ...(args.connection !== undefined ? { connection: args.connection } : {}),
      ...(Object.keys(lifecycle).length ? { lifecycle } : {}), ...(args.maxConcurrentRuns !== undefined ? { maxConcurrentRuns: args.maxConcurrentRuns } : {}),
    });
  } catch (err) {
    return `Error: ${(err as Error).message}`;
  }
  const existing = t.computers();
  if (existing.some((c) => c.id === computer.id)) return `Error: a computer "${computer.id}" already exists (computers_list)`;
  const egressProblem = t.core.computerEgressProblem(computer, polpo.getConfig()?.settings);
  if (egressProblem) return `Error: ${egressProblem} (egress_status)`;
  if (t.core.isRemoteComputer(computer)) await t.manager().revive(computer.id);
  await t.save([...existing, computer]);
  polpo.emit("computer:changed", { id: computer.id, action: "created", status: t.core.isRemoteComputer(computer) ? "missing" : "running" });
  if (args.start === true && t.core.isRemoteComputer(computer)) {
    const sandbox = t.sandbox(computer);
    if ("error" in sandbox) return `Computer "${computer.id}" created, but not started: ${sandbox.error}`;
    try { await t.manager().start(computer, sandbox); }
    catch (err) { return `Computer "${computer.id}" created, but it could not start: ${(err as Error).message}`; }
    return `Computer "${computer.id}" created and running. Assign it with computer_assign.`;
  }
  return `Computer "${computer.id}" created (${computer.kind}${computer.kind === "ssh" ? `; ${t.core.sshAddress(computer)}, checked on its first use (computer_start checks it now)` : t.core.isRemoteComputer(computer) ? "; its machine is created on first use" : ""}). Assign it with computer_assign.`;
}

async function execComputerAssign(polpo: Orchestrator, args: Record<string, unknown>): Promise<string> {
  const t = await computerTools(polpo);
  const name = String(args.agent ?? "");
  const id = String(args.computer ?? "");
  const agent = (await polpo.getAgents()).find((a) => a.name === name);
  if (!agent) return `Error: there is no agent "${name}"`;
  if (id !== "host" && !t.computers().some((c) => c.id === id)) return `Error: there is no computer "${id}" (computers_list, or computer_create)`;
  const computers = id === "host" ? agent.computers : [...new Set([...(agent.computers ?? []), id])];
  await polpo.updateAgent(name, { defaultComputer: id === "host" ? undefined : id, ...(computers ? { computers } : {}) } as any);
  return id === "host" ? `${name} runs on this server again.` : `${name} now works on computer "${id}": its chats and tasks run there.`;
}

async function execComputerControl(polpo: Orchestrator, op: "start" | "stop", args: Record<string, unknown>): Promise<string> {
  const t = await computerTools(polpo);
  const id = String(args.id ?? "");
  const computer = t.computers().find((c) => c.id === id);
  if (!computer) return id === "host" ? "Error: \"host\" is this server: there is no machine to start or stop" : `Error: there is no computer "${id}" (computers_list)`;
  if (!t.core.isRemoteComputer(computer)) return `Error: "${id}" runs on this server: there is no machine to ${op}`;
  try {
    if (op === "stop") {
      if (args.force !== true) {
        const [{ computerBusy, computerBusyMessage, isComputerBusy }, { harnessSessionViews }] = await Promise.all([
          import("../sandbox/computer-busy.js"), import("../harness/control.js"),
        ]);
        const tasks = await polpo.getStore().getAllTasks().catch(() => []);
        const busy = computerBusy(id, tasks, harnessSessionViews(polpo.getPolpoDir(), { computer: id }));
        if (isComputerBusy(busy)) return `Error: ${computerBusyMessage(id, busy, "stop", "call computer_stop again with force: true (only with the person's go-ahead)")}.`;
      }
      // started, not awaited: a hibernation takes minutes; a failure lands in the computer's activity
      const live = await t.manager().beginStop(computer);
      return `Computer "${id}": ${live.status}${live.status === "stopping" ? " (it goes on in the background, nothing is lost: a Daytona v2 hibernation saves memory and disk in a snapshot first; check it with computers_list)" : ""}.`;
    }
    const sandbox = t.sandbox(computer);
    if ("error" in sandbox) return `Error: ${sandbox.error}`;
    return `Computer "${id}": ${(await t.manager().start(computer, sandbox)).status}.`;
  } catch (err) {
    return `Error: could not ${op} computer "${id}": ${(err as Error).message}`;
  }
}

async function execEgressStatus(polpo: Orchestrator): Promise<string> {
  const proxies = polpo.getConfig()?.settings?.egressProxies ?? {};
  const agents = await polpo.getAgents();
  const names = Object.keys(proxies);
  if (names.length === 0) return "No egress proxies configured (settings.egressProxies): every browser goes out directly from the server.";
  const lines = await Promise.all(names.map(async (name) => {
    const users = agents.filter((a) => a.browserEgress === name).map((a) => a.name);
    const up = await proxyReachable(proxies[name]!);
    return `- ${name}: ${up ? "reachable" : "UNREACHABLE (browsers fall back to the server's address; profiles signed in through it pause)"}; `
      + `used by ${users.length ? users.join(", ") : "no agent"}`;
  }));
  const unknown = agents.filter((a) => a.browserEgress && !proxies[a.browserEgress]).map((a) => `${a.name} (${a.browserEgress})`);
  // remote computers reach their proxy through Tailscale in their VM: what each one sees from there
  const settings = polpo.getConfig()?.settings;
  const remote = (settings?.computers ?? []).filter((c) => isRemoteComputer(c) && c.egress);
  const remoteLines: string[] = [];
  if (remote.length) {
    const t = await computerTools(polpo);
    const { computerEgressStatus, describeComputerEgress } = await import("../sandbox/computers.js");
    for (const c of remote) {
      const s = await computerEgressStatus(t.manager(), c, settings, polpo.getConfig()?.project).catch((err) => ({ error: (err as Error).message } as const));
      if (!s) continue;
      if (!("proxy" in s)) { remoteLines.push(`- computer ${c.id} (${c.kind}) → ${c.egress}: could not be checked (${s.error})`); continue; }
      remoteLines.push(`- ${describeComputerEgress(c, s)}`);
    }
  }
  return lines.join("\n") + (unknown.length ? `\nAgents naming a proxy that does not exist: ${unknown.join(", ")}` : "")
    + (remoteLines.length ? `\nRemote computers (through Tailscale in their VM):\n${remoteLines.join("\n")}` : "");
}

// ── Primary bot check-ins ──

export const CHECK_IN_WHY = "polpo:check-in";
export const CHECK_IN_INSTRUCTIONS = [
  "Check in with the person as their primary bot. Look at what needs them since your last check-in:",
  "- approvals waiting (list_approvals);",
  "- tasks that failed or are stuck, missions that finished (list_tasks, list_missions);",
  "- agents' proposals waiting for a yes (list_checks with all=true: the proposed ones; get_agent_drive for an agent's plans);",
  "- requests that keep coming back to you or to an agent and would deserve a dedicated agent: propose one (name and job), do not create it.",
  "Write a short message with only what needs them, the most important first, each with what you suggest. "
    + `If nothing needs them, answer exactly ${CHECK_NOTHING_TO_REPORT}.`,
].join("\n");

async function execSetCheckIns(polpo: Orchestrator, args: Record<string, unknown>, context: OrchestratorToolExecutionContext): Promise<string> {
  const manager = polpo.getConversationCheckManager();
  if (!manager) return "Error: scheduled checks are not available on this instance";
  const current = (await manager.list({ states: ["active"] })).filter((c) => !c.agent && c.why === CHECK_IN_WHY);
  for (const c of current) await manager.cancel(c.id);
  if (args.enabled !== true) return current.length ? "Check-ins turned off." : "Check-ins were not on.";
  if (!context.sessionId) return "Error: check-ins need a conversation to report to; ask from a chat";
  try {
    const to = typeof args.to === "string" && args.to.trim() ? args.to.trim() : undefined;
    const target = to ? await polpo.resolveChatTarget(to, {}) : context.origin;
    const cron = typeof args.cron === "string" && args.cron.trim() ? args.cron.trim() : "0 9,18 * * *";
    const timezone = typeof args.timezone === "string" && args.timezone.trim() ? args.timezone.trim() : undefined;
    const check = await manager.create({
      sessionId: context.sessionId, prompt: CHECK_IN_INSTRUCTIONS, everyMinutes: 0, cron,
      ...(timezone ? { timezone } : {}), ...(target ? { target } : {}), why: CHECK_IN_WHY, createdBy: "person",
    });
    const where = target ? (target.name ? `to "${target.name}"` : `to Telegram chat ${target.chatId}`) : "in this conversation";
    return `Check-ins on (${check.id}): cron "${cron}"${timezone ? ` ${timezone}` : ""}, next ${check.nextRunAt}, ${where}. `
      + "You write only when something needs the person.";
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

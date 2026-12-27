import { TelegramEventLog } from "../notifications/telegram-inbound.js";
import { isTerminalTaskStatus } from "@polpo-ai/core/state-machine";
import { nanoid } from "nanoid";
import { resolve, join, dirname, basename } from "node:path";
import { resolveSharedFile } from "./shared-files.js";
import { mkdirSync, existsSync, readFileSync, writeFileSync, watch, type FSWatcher } from "node:fs";
import { getPolpoDir } from "./constants.js";
import type { Server } from "node:net";
import { parseConfig, loadPolpoConfig, savePolpoConfig, loadEnvFile, parseProviders } from "./config.js";
import { orchestratorName } from "./orchestrator-name.js";
import { findLogForTask, buildExecutionSummary } from "../assessment/transcript-parser.js";
import { FileTaskStore } from "../stores/file-task-store.js";
import { FileRunStore } from "../stores/file-run-store.js";
import { FileTaskControlStore } from "../stores/file-task-control-store.js";
import { FileMemoryStore } from "../stores/file-memory-store.js";
import { FileLogStore } from "../stores/file-log-store.js";
import { FileSessionStore } from "../stores/file-session-store.js";
import { FileChatQueueStore } from "../stores/file-chat-queue-store.js";
import { FileRoomStore } from "../stores/file-room-store.js";
import { FileConversationCheckStore } from "../stores/file-conversation-check-store.js";
import { FileLeaseStore, FileScheduleStore, FileTaskWatcherStore } from "../stores/file-scheduling-store.js";
import { botOrder, buildChatDirectory, chatTarget, resolveChat, type ChatBot, type ReachableChat } from "./chat-directory.js";
import type { ConversationCheckTarget, OutputStorageChoice, TaskUpdateOptions } from "@polpo-ai/core";
import type { SessionStore } from "./session-store.js";
import { FileCodingSessionStore } from "../stores/file-coding-session-store.js";
import type { CodingSessionStore } from "./coding-session-store.js";
import type { MemoryStore } from "./memory-store.js";
import type { LogPruneResult, LogStore } from "./log-store.js";
import { sandboxedAssessFn } from "../assessment/sandboxed.js";
import { analyzeBlockedTasks, resolveDeadlock, isResolving } from "./deadlock-resolver.js";
import { OrchestratorEngine } from "@polpo-ai/core";
import { isRemoteSandboxProvider } from "@polpo-ai/core/sandbox";
import { computerLoads, sessionKeyTaskId, type ComputerLoad, type TaskQueueReason } from "@polpo-ai/core";
import { liveHarnessSessions } from "../harness/live-sessions.js";
import type { ExternalWorkManager } from "@polpo-ai/core";
import { listPriceOf } from "../costs/prices.js";
import type { DeadlockResolverPort, DeadlockFacade, MissionEdit } from "@polpo-ai/core";
import { MISSION_EDIT, mayTalk } from "@polpo-ai/core";
import { agentEngineProblem, agentHarness, harnessChatSandbox, HarnessConfigError, parseAgentEngineSetting } from "@polpo-ai/core";
import { agentHarnessBudgetUsd, computeMissionCost, plannedAgentsOf, summarizeMissionCost, tasksOfMission, type MissionCost, type MissionCostSummary } from "@polpo-ai/core";
import { taskApprovals, type TaskApproval } from "@polpo-ai/core";
import { buildApprovalContext, type ApprovalContext } from "@polpo-ai/core";
import { requireTaskSandbox, taskComputerProblem, TaskComputerError, type SandboxSettings } from "@polpo-ai/core";
import {
  budgetMonthStart, buildEngineCatalog, engineProfileProblem, gatewayBudgetStatus, gatewaySpendFromRuns, parseEngineSelection,
  type DetectedProviderInput, type EngineCatalog, type GatewayBudgetStatus, type ModelGateway,
} from "@polpo-ai/core";
import { detectProviders } from "../setup/providers.js";
import { initApplicationSecrets } from "../vault/application-secrets.js";
import { applyTaskEngineOverride, requireTaskEngineOverride, taskEngineOverrideProblem, TaskEngineOverrideError, type TaskEngineOverride } from "@polpo-ai/core";
import { daytonaApiVersion } from "@polpo-ai/core/sandbox";
import { TypedEmitter, currentEventOrigin, withEventOrigin } from "./events.js";

const MEMBER_EMAIL = /^[^\s@:]+@[^\s@]+\.[^\s@]+$/;

/**
 * The member (email) the code running now acts for: a person's API call, Polpo's chat or Polpo's
 * MCP connector on their behalf. Not an agent's tools (`by` is the agent), a channel contact
 * ("telegram:123") or a schedule: their work has no member unless it says so.
 */
export function originMember(): string | undefined {
  const o = currentEventOrigin();
  if (!o?.by || (o.source !== "api" && o.source !== "polpo")) return undefined;
  return MEMBER_EMAIL.test(o.by) ? o.by.toLowerCase() : undefined;
}

/** Who a pause or resume is recorded as: the person acting (any `by`), else Polpo for its own tools. */
function actingAs(): string | undefined {
  const o = currentEventOrigin();
  return o?.by ?? (o?.source === "polpo" ? "Polpo" : undefined);
}
import type { PolpoEventMap } from "@polpo-ai/core";
import type { TaskStore } from "./task-store.js";
import type { RunStore } from "./run-store.js";
import type { BackgroundWaitStore, TaskControlStore } from "./task-control-store.js";
import type {
  PolpoConfig,
  AgentConfig,
  AgentUpdate,
  Task,
  TaskPause,
  TaskStatus,
  TaskResult,
  TaskExpectation,
  ExpectedOutcome,
  Team,
  Mission,
  MissionStatus,
  RetryPolicy,
  ScopedNotificationRules,
  WorkOrigin,
} from "./types.js";
import { AgentManager } from "./agent-manager.js";
import { TaskManager } from "./task-manager.js";
import { MissionExecutor } from "./mission-executor.js";
import { TaskRunner } from "./task-runner.js";
import { AssessmentOrchestrator } from "./assessment-orchestrator.js";
import type { OrchestratorContext } from "./orchestrator-context.js";
import {
  buildFixPrompt,
  buildRetryPrompt,
  sleep,
} from "./assessment-prompts.js";
import type { AssessFn } from "./orchestrator-context.js";
import type { RunRecord } from "./run-store.js";
import { setProviderOverrides, validateProviderKeys, setModelAllowlist } from "../llm/pi-client.js";
import { refreshCustomProviderSecretStatus, setProviderSecretsSource } from "../llm/custom-providers.js";
import { readProviderSecrets } from "../llm/provider-secrets.js";
import { startNotificationServer, getSocketPath } from "./notification.js";
import { AgentNotifier, registerAgentNotifier } from "../notifications/agent-notify.js";
import { ComputerTakeoverService, registerComputerTakeover } from "./computer-takeover.js";
import { CardPaymentService, registerCardPayments } from "../vault/card-payments.js";
import { createBrowserNetworkGuard, type BrowserNetworkGuard } from "../tools/browser-network-guard.js";
import { NetworkDeniedLog, type NetworkDeniedReport } from "../sandbox/denied-log.js";
import { HookRegistry } from "./hooks.js";
import { ApprovalManager } from "./approval-manager.js";
import { FileApprovalStore } from "../stores/file-approval-store.js";
import { FileCheckpointStore } from "../stores/file-checkpoint-store.js";
import { FileDelayStore } from "../stores/file-delay-store.js";
import { FileDecisionNodeStore } from "../stores/file-decision-node-store.js";
import { FileImageNodeStore } from "../stores/file-image-node-store.js";
import { NotificationRouter } from "../notifications/index.js";
import { BrowserNotifier } from "../notifications/browser.js";
import { FileNotificationStore } from "../stores/file-notification-store.js";
import { TelegramCallbackPoller } from "../notifications/channels/telegram.js";
import { syncTelegramBotProfile } from "../notifications/telegram-bot-profile.js";
import type { ApprovalCallbackResolver } from "../notifications/channels/telegram.js";
import { ChannelGateway, type ChannelChatRunner, type ChannelCompactRunner, type ChannelEndpointRunner, type ReplyRouteEvent } from "../notifications/channel-gateway.js";
import { GroupIntentArbiter } from "../notifications/group-intent.js";
import { POLPO, RoomEngine } from "../rooms/room-engine.js";
import { TelegramAgentRelay, type RelayBot } from "../rooms/telegram-relay.js";
import { TelegramGatewayAdapter } from "../notifications/telegram-gateway-adapter.js";
import { WebhookGatewayAdapter } from "../notifications/webhook-gateway-adapter.js";
import { WhatsAppBridge, WhatsAppChannel } from "../notifications/channels/whatsapp.js";
import { WhatsAppGatewayAdapter } from "../notifications/whatsapp-gateway-adapter.js";
import { WaBusinessService, registerWaBusinessService, waBizHasAnswerer } from "../notifications/whatsapp-business-service.js";
import { WaBusinessGatewayAdapter } from "../notifications/whatsapp-business-gateway-adapter.js";
import { SlackService, registerSlackService, type SlackClientFactory } from "../notifications/slack-service.js";
import { FileWaBusinessStore } from "../stores/file-whatsapp-business-store.js";
import { resolveWaBusinessSettings, type WaBusinessStore } from "@polpo-ai/core/whatsapp-business";
import { WhatsAppStore } from "../stores/whatsapp-store.js";
import type { WhatsAppMessageStore } from "@polpo-ai/core/whatsapp-store";
import { FilePeerStore } from "./peer-store.js";
import type { PeerStore } from "./peer-store.js";
import { FileTeamStore } from "../stores/file-team-store.js";
import { FileAgentStore } from "../stores/file-agent-store.js";
import { FileAgentVersionStore } from "../stores/file-agent-version-store.js";
import {
  AgentVersioning, AgentVersionError, PRODUCTION_POINTER, parseAgentRef,
  type AgentDeployEntry, type AgentVersion, type AgentVersionBump, type AgentVersionStore,
} from "@polpo-ai/core/agent-versions";
import type { AgentDeployGate, AgentDeployGateHook, AgentDeployOutcome, AgentDeployRequest } from "@polpo-ai/core/agent-suites";
import type { TeamStore } from "./team-store.js";
import type { AgentStore } from "./agent-store.js";
import { EscalationManager } from "./escalation-manager.js";
import { SLAMonitor } from "../quality/sla-monitor.js";
import { QualityController } from "../quality/quality-controller.js";
import { Scheduler } from "../scheduling/scheduler.js";
import { TaskWatcherManager } from "./task-watcher.js";
import { BackgroundWaitManager, type BackgroundWaitContinuation } from "./background-wait-manager.js";
import { ConversationCheckManager, type ConversationCheckRunner } from "./conversation-check-manager.js";
import { FileLearningStore, LearningManager, type LearningRunner, type LearningSkillPort } from "./learning.js";
import { DriveManager, FileDriveStore, type ReflectionRunner } from "./drive.js";
import {
  assignSkillToAgent, createAgentSkill, loadSkillIndex, removeSkill, removeSkillFromIndex, unassignSkillFromAgent, updateSkillIndex,
} from "../llm/skills.js";
import { listSkillVersions, migrateSkillVersions, onSkillLifecycle, skillVersionLabel, withSkillVersion } from "../llm/skill-versions.js";
import { installComputerImageResolver, onComputerImageChange } from "../sandbox/computer-images.js";
import type { ApprovalRequest, ApprovalStatus, ChannelReplyTarget, NotificationAction, TaskKillResult } from "./types.js";
import { ComputerBrokenNotifier } from "./computer-broken-notify.js";
import { AutoResumeScheduler, type AutoResumeVerdict } from "./auto-resume.js";
import { UsageThresholdNotifier } from "./usage-notify.js";
import { BackupAlertNotifier } from "./backup-notify.js";
import { EngineProfileSwitchNotifier } from "./engine-profile-notify.js";
import { EncryptedVaultStore } from "../vault/encrypted-store.js";
import type { VaultStore } from "./vault-store.js";
import type { PlaybookStore } from "./playbook-store.js";
import { FilePlaybookStore } from "../stores/file-playbook-store.js";
import { NodeSpawner } from "../adapters/node-spawner.js";
import type { Spawner } from "./spawner.js";
import { FileContextCheckpointStore } from "../stores/file-context-checkpoint-store.js";
import { FileThreadStateStore } from "../stores/file-thread-state-store.js";
import { ThreadStateService } from "./thread-state-service.js";
import type { ContextCheckpointStore } from "@polpo-ai/core/context-checkpoint";
import { databaseStoresFor } from "./storage.js";
import { resolveToolOutputDir } from "../tools/tool-output.js";
import { NodeFileSystem } from "../adapters/node-filesystem.js";
import { WorkspaceFileSystem } from "../sandbox/workspace-fs.js";
import type { RemoteWorkspaceEvent } from "../sandbox/remote.js";
import type { FileSystem } from "@polpo-ai/core/filesystem";
import { protectPolpoDir } from "../tools/path-sandbox.js";
import { checkTaskToolScope, requireTaskToolScope, TaskToolScopeError, type TaskToolScopeCheckHost } from "./task-tool-scope.js";
import { connectorManagerFor } from "../mcp/runtime.js";
import { availableProviders, createWorkspace, effectiveSandbox, WorkspaceShell } from "../sandbox/manager.js";
import { RemoteWorkspace } from "../sandbox/remote.js";
import { remoteThenLocal } from "../sandbox/workspace-fs.js";
import { computerContext, normalizeSandboxSettings, type EffectiveSandbox, type ResolvedSandboxVolume, type StorageMountProvider, type Workspace } from "@polpo-ai/core/sandbox";
import type { Shell } from "@polpo-ai/core/shell";

// Re-export for backward compatibility (consumed by core/index.ts and external modules)
export { buildFixPrompt, buildRetryPrompt };
export type { AssessFn };

export interface OrchestratorOptions {
  workDir?: string;
  store?: TaskStore;
  runStore?: RunStore;
  taskControlStore?: TaskControlStore;
  assessFn?: AssessFn;
  spawner?: Spawner;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
/** Days of orchestrator event logs kept when settings.logRetentionDays is not set. */
const DEFAULT_LOG_RETENTION_DAYS = 30;

/** polpo.json as text (undefined when it can't be read). */
function readConfigText(path: string): string | undefined {
  try { return readFileSync(path, "utf-8"); } catch { return undefined; }
}

/** The config's parts a reload can change, each serialized: "providers" and "settings.<key>". */
export function configSections(config: PolpoConfig | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!config) return out;
  const providers = config.providers && Object.keys(config.providers).length > 0 ? config.providers : null;
  out.set("providers", JSON.stringify(providers));
  for (const [key, value] of Object.entries(config.settings ?? {})) {
    if (value !== undefined) out.set(`settings.${key}`, JSON.stringify(value));
  }
  return out;
}

function supportsBackgroundWaits(store: TaskControlStore): store is TaskControlStore & BackgroundWaitStore {
  return typeof store.createBackgroundWait === "function"
    && typeof store.getBackgroundWait === "function"
    && typeof store.listBackgroundWaits === "function"
    && typeof store.markBackgroundWaitReady === "function"
    && typeof store.claimBackgroundWait === "function"
    && typeof store.completeBackgroundWait === "function"
    && typeof store.failBackgroundWait === "function"
    && typeof store.requeueBackgroundWait === "function"
    && typeof store.cancelBackgroundWait === "function"
    && typeof store.recoverBackgroundWaits === "function";
}

export class Orchestrator extends TypedEmitter {
  private registry!: TaskStore;
  private runStore!: RunStore;
  private taskControlStore!: TaskControlStore;
  private config!: PolpoConfig;
  private polpoDir: string;
  private workDir: string;
  /** Cached resolved agent working directory (invalidated on config reload). */
  private cachedAgentWorkDir: string | null = null;
  private interactive = false;
  private stopped = false;
  private assessFn: AssessFn;
  private spawner: Spawner;
  private ownsSpawner = true;
  private injectedStore?: TaskStore;
  private injectedRunStore?: RunStore;
  private injectedTaskControlStore?: TaskControlStore;
  private memoryStore!: MemoryStore;
  private logStore!: LogStore;
  private sessionStore!: SessionStore;
  private codingSessionStore!: CodingSessionStore;
  private notificationServer?: Server;
  /** Agents' send_notification (allowlist, rate limit, origin) over the notification router. */
  private agentNotifier?: AgentNotifier;
  private unregisterAgentNotifier?: () => void;
  /** Take control of computers' desktops (people) and agents' requests for it. */
  private computerTakeover?: ComputerTakeoverService;
  private unregisterComputerTakeover?: () => void;
  private cardPayments?: CardPaymentService;
  private unregisterCardPayments?: () => void;
  private autonomy?: import("../autonomy/service.js").AutonomyService;
  private unregisterAutonomy?: () => void;
  private approvalSweep?: ReturnType<typeof setInterval>;
  private hookRegistry = new HookRegistry();
  private approvalMgr?: ApprovalManager;
  private notificationRouter?: NotificationRouter;
  /** Built-in browser notifications (what waits for a person), with no channel or rule. */
  private browserNotifier?: BrowserNotifier;
  private computerBrokenNotifier?: ComputerBrokenNotifier;
  private usageNotifier?: UsageThresholdNotifier;
  private backupNotifier?: BackupAlertNotifier;
  private autoResume?: AutoResumeScheduler;
  private autoResumeCheck: ((check: NonNullable<NonNullable<TaskPause["autoResume"]>["check"]>, task: Task) => Promise<AutoResumeVerdict>) | undefined;
  private engineSwitchNotifier?: EngineProfileSwitchNotifier;
  private escalationMgr?: EscalationManager;
  private slaMonitor?: SLAMonitor;
  private qualityController?: QualityController;
  private scheduler?: Scheduler;
  private watcherMgr?: TaskWatcherManager;
  private backgroundWaitMgr?: BackgroundWaitManager;
  private conversationCheckMgr?: ConversationCheckManager;
  private learningMgr?: LearningManager;
  private driveMgr?: DriveManager;
  private reflectionRunner?: ReflectionRunner;
  private learningRunner?: LearningRunner;
  private conversationCheckRunner?: ConversationCheckRunner;
  private backgroundWaitContinuation?: BackgroundWaitContinuation;
  private telegramPoller?: TelegramCallbackPoller;
  /** Pollers of dedicated-agent bots (extra Telegram channels with gateway.agent). */
  private dedicatedTelegramPollers: TelegramCallbackPoller[] = [];
  /** Gateways by channel name; the primary one is also exposed as channelGateway. */
  private channelGateways = new Map<string, ChannelGateway>();
  /** @usernames of running Telegram bots by channel name (getMe at start), for the chat prompt. */
  private telegramBotUsernames = new Map<string, string>();
  /** Bots dedicated to one agent, refreshed (menu, photo, description) when that agent changes. */
  private dedicatedTelegramBots = new Map<string, { agent: string; botToken: string; poller: TelegramCallbackPoller; gateway: ChannelGateway }>();
  /** Running Telegram pollers by channel name, for replies routed from other channels. */
  private telegramPollersByChannel = new Map<string, TelegramCallbackPoller>();
  /** The latest structured Telegram events per channel (in memory). */
  private readonly telegramEvents = new TelegramEventLog();

  /** Telegram events: places, contacts, polls, dice, stickers, edits, reactions, votes (newest first). */
  getTelegramEvents(opts: { channel?: string; kind?: string; chatId?: string; limit?: number } = {}) {
    return this.telegramEvents.list(opts);
  }

  /** Messages the bots sent with rich sends, per bot and chat (newest last, capped): an agent deletes only these. */
  private telegramSent = new Map<string, number[]>();

  private noteTelegramSent(bot: string, chatId: string, ids: number[]): void {
    const key = `${bot}\u0000${chatId}`;
    const list = [...(this.telegramSent.get(key) ?? []), ...ids].slice(-500);
    this.telegramSent.set(key, list);
  }

  /** The bot that sent a message to this chat, when it was a rich send of this run. */
  private telegramSender(chatId: string, messageId: number): string | undefined {
    for (const [key, ids] of this.telegramSent) {
      const [bot, chat] = key.split("\u0000");
      if (chat === chatId && ids.includes(messageId)) return bot;
    }
    return undefined;
  }

  /**
   * Manage what is already in a Telegram chat or forum group: edit or delete a bot's message, pin
   * or unpin, create, rename, close, reopen or delete a topic. `ownOnly` (an agent's tool): delete
   * only messages a bot sent here since the server started. Returns the bot and a new topic's id.
   */
  async manageTelegram(
    target: ConversationCheckTarget, action: import("@polpo-ai/core").TelegramManageAction,
    opts: { agent?: string; ownOnly?: boolean } = {},
  ): Promise<{ bot: string; topic?: number }> {
    const { telegramManageProblem, telegramManageSummary } = await import("@polpo-ai/core/telegram-messages");
    const problem = telegramManageProblem(action);
    if (problem) throw new Error(problem);
    const messageId = "messageId" in action ? action.messageId : undefined;
    const sender = messageId !== undefined ? this.telegramSender(target.chatId, messageId) : undefined;
    if (opts.ownOnly && action.action === "delete" && !sender) {
      throw new Error(`Message ${action.messageId} is not one you sent here (only messages sent since the server started can be deleted)`);
    }
    const order = sender ? [sender, ...botOrder(this.chatBots(), target, opts.agent).filter((k) => k !== sender)] : botOrder(this.chatBots(), target, opts.agent);
    const errors: string[] = [];
    for (const key of order) {
      const poller = this.telegramPollersByChannel.get(key);
      if (!poller) continue;
      const r = await poller.manage(target.chatId, action);
      if (!r.ok) {
        errors.push(`${key}: ${r.error}`);
        // refused for what it is (rights, not a forum, no such message), not for this bot being elsewhere: the others fail the same
        if (!/chat not found|bot was blocked|not a member|kicked|forbidden/i.test(r.error)) break;
        continue;
      }
      if (action.action === "delete" && sender) {
        const k = `${sender}\u0000${target.chatId}`;
        this.telegramSent.set(k, (this.telegramSent.get(k) ?? []).filter((id) => id !== action.messageId));
      }
      this.emit("log", { level: "info", message: `[telegram] "${key}" chat ${target.chatId}: ${telegramManageSummary(action)}` });
      return { bot: key, ...(r.topic !== undefined ? { topic: r.topic } : {}) };
    }
    throw new Error(errors.length ? `Telegram refused it (${errors.join("; ")})` : "No Telegram bot is running on this instance");
  }

  /** Telegram channels whose bot takes payments in Stars (gateway.starsPayments). */
  telegramStarsChannels(): string[] {
    return [...this.telegramPollersByChannel].filter(([, p]) => p.paymentsOn).map(([k]) => k);
  }

  /** Give back a Stars payment made to a channel's bot (user and charge id from the payment event). */
  async refundTelegramStars(channel: string, userId: string, chargeId: string): Promise<void> {
    const poller = this.telegramPollersByChannel.get(channel);
    if (!poller) throw new Error(`No Telegram channel "${channel}"`);
    const r = await poller.refundStars(userId, chargeId);
    if (!r.ok) throw new Error(r.error);
    this.emit("log", { level: "info", message: `[telegram] "${channel}": Stars payment ${chargeId} refunded` });
  }
  /** Inbound webhook channels (HTTP clients such as iOS Shortcuts) by channel name. */
  private webhookGateways = new Map<string, { gateway: ChannelGateway; adapter: WebhookGatewayAdapter }>();
  private whatsappBridge?: WhatsAppBridge;
  private whatsappStore?: WhatsAppMessageStore;
  /** WhatsApp Business (Meta Cloud API) channels: webhook, inbox, sends, templates, approvals. */
  private waBusiness?: WaBusinessService;
  private waBusinessStore?: WaBusinessStore;
  /** Slack apps over Socket Mode (inbound), and the bot token for posting. */
  private slack?: SlackService;
  private slackClients?: SlackClientFactory;
  /** Inbound Slack channels' gateways by channel name. */
  private slackGateways = new Map<string, ChannelGateway>();
  private peerStore?: PeerStore;
  private teamStore!: TeamStore;
  private agentVersionStore!: AgentVersionStore;
  private agentVersions!: AgentVersioning;
  /** Unsubscribes the skill lifecycle listener (skill:published / skill:rolled-back events). */
  private skillLifecycleOff?: () => void;
  /** Unsubscribes the computer image listener (computer-image:changed events). */
  private computerImagesOff?: () => void;
  /** The deploy gate (required agent suites), set by the server: absent, deploys are immediate. */
  private agentDeployGate?: AgentDeployGateHook;
  private agentStore!: AgentStore;
  private channelGateway?: ChannelGateway;
  private channelChatRunner?: ChannelChatRunner;
  private channelEndpointRunner?: ChannelEndpointRunner;
  private channelCompactRunner?: ChannelCompactRunner;
  private contextCheckpointStore?: ContextCheckpointStore;
  private threadStateService?: ThreadStateService;
  private configWatcher?: FSWatcher;
  private configReloadTimer?: ReturnType<typeof setTimeout>;
  /** polpo.json as last applied (the watcher skips a change event when the file still reads the same). */
  private loadedConfigText?: string;
  /** Reloads run one at a time (a save's reload and the watcher's never overlap). */
  private reloadQueue: Promise<unknown> = Promise.resolve();
  private logRetentionTimer?: ReturnType<typeof setTimeout>;
  private vaultStore?: VaultStore;
  private playbookStore!: PlaybookStore;
  private eventingTaskStores = new WeakMap<TaskStore, TaskStore>();

  // Managers
  private agentMgr!: AgentManager;
  private taskMgr!: TaskManager;
  private missionExec!: MissionExecutor;
  /** Who takes mission decision nodes' decisions (set by the server; kept across re-initialization). */
  private missionDecider?: import("@polpo-ai/core").MissionDecider;
  /** Who generates mission image nodes' images (set by the server; kept across re-initialization). */
  private missionImager?: import("@polpo-ai/core").MissionImager;
  private runner!: TaskRunner;
  private assessor!: AssessmentOrchestrator;

  // Pure orchestration engine (delegates tick, run, and all pure-logic methods)
  private engine!: OrchestratorEngine;

  getWorkDir(): string { return this.workDir; }
  getAgentWorkDir(): string {
    if (!this.cachedAgentWorkDir) {
      this.cachedAgentWorkDir = this.resolveAgentWorkDir();
    }
    return this.cachedAgentWorkDir;
  }
  getHooks(): HookRegistry { return this.hookRegistry; }
  getNotificationRouter(): NotificationRouter | undefined { return this.notificationRouter; }
  /** Agents' send_notification sender (allowlist, rate limit, origin). */
  getAgentNotifier(): AgentNotifier | undefined { return this.agentNotifier; }
  /** Take control of computers' desktops, and agents' requests for it. */
  getComputerTakeover(): ComputerTakeoverService | undefined { return this.computerTakeover; }
  /** Card payments from browser_autofill: approvals and the spending log. */
  getCardPayments(): CardPaymentService | undefined { return this.cardPayments; }

  /**
   * The agent config a task run uses: the run's own (cloud runners keep it), else the version the
   * task resolves to (production or its pinned version), else the stored agent; narrowed by the
   * task's tool scope like the runner does.
   */
  private async runAgentConfig(run: { agentName: string; config?: { agent?: AgentConfig } }, task: Task | undefined): Promise<AgentConfig | undefined> {
    let agent: AgentConfig | undefined = run.config?.agent;
    if (!agent && task) agent = (await this.agentVersions?.resolve(run.agentName, task.agentVersion).catch(() => undefined))?.agent;
    if (!agent) agent = await this.agentStore.getAgent(run.agentName);
    // the task's engine override (effort / model), like the runner applies it
    if (agent && task?.engineOverride && !run.config?.agent) agent = applyTaskEngineOverride(agent, task.engineOverride);
    if (!agent || !task?.toolScope || run.config?.agent) return agent;
    const { scopedAgentForRun } = await import("./task-tool-scope.js");
    return scopedAgentForRun({ agent, task, polpoDir: this.polpoDir });
  }
  getPeerStore(): PeerStore | undefined { return this.peerStore; }
  /** Primary gateway, or the gateway of a specific channel by name. */
  getChannelGateway(channelName?: string): ChannelGateway | undefined {
    return channelName
      ? this.channelGateways.get(channelName) ?? this.webhookGateways.get(channelName)?.gateway ?? this.slackGateways.get(channelName)
      : this.channelGateway;
  }
  /** Inbound adapter of a webhook channel with gateway.enableInbound. */
  getWebhookGateway(channelName: string): WebhookGatewayAdapter | undefined {
    return this.webhookGateways.get(channelName)?.adapter;
  }
  getTelegramBotUsernames(): Map<string, string> { return this.telegramBotUsernames; }
  /** Agent-direct chat for messaging channels, provided by the server host. */
  getChannelChatRunner(): ChannelChatRunner | undefined { return this.channelChatRunner; }
  setChannelChatRunner(runner: ChannelChatRunner): void { this.channelChatRunner = runner; }
  /** Channels answered by an agent endpoint (gateway.endpoint), provided by the server host. */
  getChannelEndpointRunner(): ChannelEndpointRunner | undefined { return this.channelEndpointRunner; }
  setChannelEndpointRunner(runner: ChannelEndpointRunner): void { this.channelEndpointRunner = runner; }
  /** Where chat sessions keep their compaction checkpoint (database when configured, files otherwise). */
  // ── Sandboxes for chats (Polpo and agents): one workspace per interlocutor, closed when idle ──

  private storageMountProvider?: StorageMountProvider;
  private chatWorkspaces = new Map<string, { workspace: Promise<Workspace>; timer?: ReturnType<typeof setTimeout> }>();

  private networkDenied = new NetworkDeniedLog();

  /** Destinations the sandbox network rule refused recently (Settings → Sandbox). */
  getNetworkDenied() { return this.networkDenied.list(); }

  /** Record a refused destination and tell the bus the first time a workspace hits it. */
  reportNetworkDenied(report: NetworkDeniedReport): void {
    if (this.networkDenied.record(report)) this.emit("sandbox:network-denied", report);
  }

  /** The storage feature registers what each agent may mount. */
  /** Remote sandbox adapters: the workspace a finished task's checks run in (see assessment/sandboxed.ts). */
  workspaceForAssessment?: (taskId: string, run: RunRecord) => Promise<Workspace | undefined>;

  /** Assessment commands run in the sandbox the task ran in; without one, as before on this machine. */
  private defaultAssessFn(): AssessFn {
    return sandboxedAssessFn({
      getRunByTaskId: (taskId) => this.runStore.getRunByTaskId(taskId),
      workspaceForAssessment: (taskId, run) => this.workspaceForAssessment?.(taskId, run) ?? Promise.resolve(undefined),
      hostVolumes: async (agentName, selections) => (await this.storageMountProvider?.volumesFor(agentName, selections ?? [], "host")) ?? [],
    });
  }

  setStorageMountProvider(provider: StorageMountProvider | undefined): void { this.storageMountProvider = provider; }

  /**
   * The shell an interlocutor's chat commands run in (agent tools in chat, Polpo's run_command).
   * One workspace per conversation (per agent when the conversation is not known), opened on the
   * first command and closed after the chat's idle time.
   */
  chatShell(agent?: AgentConfig, session?: () => string | undefined): Shell {
    return {
      execute: async (command, options = {}) => new WorkspaceShell(await this.acquireChatWorkspace(agent, session?.())).execute(command, options),
      // Cowork chats (remote VM): known from the settings, without opening the workspace
      isRemote: async () => {
        const { provider } = (await this.chatSandbox(agent)).sandbox;
        return isRemoteSandboxProvider(provider);
      },
    };
  }

  /**
   * Files a confirmed chat action (an email sent after its preview) refers to: read in the chat's
   * remote VM while it is open (open Polpo: a tool's file I/O goes through the run's FileSystem),
   * otherwise on this machine — where the chat's output directory has been copied back. Never
   * opens a VM just for this.
   */
  async chatActionFileSystem(agent: AgentConfig | undefined, sessionKey: string | undefined): Promise<FileSystem> {
    const local = new NodeFileSystem();
    const key = `${agent?.name ?? "polpo"}${sessionKey ? `:${sessionKey}` : ""}`;
    const entry = this.chatWorkspaces.get(key);
    const workspace = entry ? await entry.workspace.catch(() => undefined) : undefined;
    if (!workspace || !isRemoteSandboxProvider(workspace.provider)) return local;
    return remoteThenLocal(new WorkspaceFileSystem(workspace), local);
  }

  /**
   * The file tools' FileSystem in chat: inside the remote VM for "Cowork" chats (the files live
   * there), on this machine otherwise. Resolved on each call, so nothing opens until a tool runs.
   */
  chatFileSystem(agent?: AgentConfig, session?: () => string | undefined): FileSystem {
    const local = new NodeFileSystem();
    const pick = async (): Promise<FileSystem> => {
      const { sandbox } = await this.chatSandbox(agent);
      if (!isRemoteSandboxProvider(sandbox.provider)) return local;
      return new WorkspaceFileSystem(await this.acquireChatWorkspace(agent, session?.()));
    };
    const call = <K extends keyof FileSystem>(name: K) => async (...args: any[]) => ((await pick())[name] as any)(...args);
    return {
      readFile: call("readFile"), writeFile: call("writeFile"), exists: call("exists"), readdir: call("readdir"),
      readdirWithTypes: call("readdirWithTypes"), listFiles: async (root, opts) => (await pick()).listFiles?.(root, opts), mkdir: call("mkdir"), remove: call("remove"), stat: call("stat"),
      rename: call("rename"), readFileBuffer: call("readFileBuffer"), writeFileBuffer: call("writeFileBuffer"),
    } as FileSystem;
  }

  /** sandbox_volume_checkpoint in a Cowork chat: persist the chat VM's hydrated volumes now. */
  async checkpointChatVolume(agent: AgentConfig, sessionKey: string | undefined, name?: string): Promise<void> {
    const { sandbox } = await this.chatSandbox(agent);
    if (!isRemoteSandboxProvider(sandbox.provider)) throw new Error("This chat has no remote sandbox with volumes");
    const workspace = await this.acquireChatWorkspace(agent, sessionKey);
    if (!(workspace instanceof RemoteWorkspace)) throw new Error("This chat has no remote sandbox with volumes");
    await workspace.checkpointVolume(name);
  }

  private acquireChatWorkspace(agent?: AgentConfig, sessionKey?: string): Promise<Workspace> {
    const key = `${agent?.name ?? "polpo"}${sessionKey ? `:${sessionKey}` : ""}`;
    const idleMs = (normalizeSandboxSettings(this.config?.settings?.sandbox)?.chatIdleMinutes ?? 30) * 60_000;
    const existing = this.chatWorkspaces.get(key);
    const entry = existing ?? { workspace: this.openChatWorkspace(agent, sessionKey) };
    if (!existing) this.chatWorkspaces.set(key, entry);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void this.closeChatWorkspace(key, "idle"), idleMs);
    entry.timer.unref?.();
    entry.workspace.catch(() => this.chatWorkspaces.delete(key));
    // already open on a remote computer: what was published here since (skills, playbooks) goes there first
    if (existing) {
      return entry.workspace.then(async (workspace) => {
        if (workspace instanceof RemoteWorkspace) await workspace.refreshContext();
        return workspace;
      });
    }
    return entry.workspace;
  }

  /** The sandbox a chat with this agent (or with Polpo) runs its commands in, and the volumes it selected. */
  async chatSandbox(agent?: AgentConfig): Promise<{ sandbox: EffectiveSandbox; volumes: ResolvedSandboxVolume[] }> {
    const instanceSandbox = normalizeSandboxSettings(this.config?.settings?.sandbox);
    let sandbox = effectiveSandbox({
      scope: "chat",
      cascade: { instance: instanceSandbox, agent: normalizeSandboxSettings(agent?.sandbox) },
      // Polpo reads messages from people on channels: treat it like an agent reading external content
      agentTools: agent ? agent.allowedTools : (instanceSandbox?.allowLocal ? [] : ["http_fetch"]),
      // the agent's default computer: its chats run there too
      computers: computerContext(agent, this.config?.settings),
    });
    // Polpo's own commands manage this instance: they never run in a remote VM
    if (!agent && isRemoteSandboxProvider(sandbox.provider)) sandbox = { ...sandbox, provider: "bwrap" };
    // an agent on a harness never gets an ephemeral machine for a chat (those are for task runs):
    // its chats run on this server or on its persistent computer (woken when the chat needs it)
    if (agent && agentHarness(agent)) sandbox = harnessChatSandbox(sandbox);
    const remote = isRemoteSandboxProvider(sandbox.provider);
    // a selected volume that is not granted is left out of the chat (tasks fail instead)
    const volumes = sandbox.volumes?.length
      ? (await this.storageMountProvider?.volumesFor(agent?.name, sandbox.volumes, remote ? "remote" : "host").catch((err) => {
          this.emit("log", { level: "warn", message: `[sandbox ${agent?.name ?? "polpo"}] volumes not attached: ${(err as Error).message}` });
          return [] as ResolvedSandboxVolume[];
        })) ?? []
      : [];
    return { sandbox, volumes };
  }

  private async openChatWorkspace(agent?: AgentConfig, sessionKey?: string): Promise<Workspace> {
    const { sandbox, volumes } = await this.chatSandbox(agent);
    const root = this.getAgentWorkDir();
    const agentName = agent?.name ?? "polpo";
    const remote = isRemoteSandboxProvider(sandbox.provider);
    let workspaceId: string | undefined;
    try {
      const workspace = createWorkspace(sandbox, {
        onNetworkDenied: (d) => this.reportNetworkDenied({ ...d, workspaceId, provider: sandbox.provider, scope: "chat", agentName }),
        root,
        readable: [
          resolveToolOutputDir({ polpoDir: this.polpoDir, agentName }),
          join(this.polpoDir, "skills"),
          join(this.polpoDir, "playbooks"),
        ],
        volumes,
        // Cowork: deliverables go to the chat's output directory, copied back after every command
        ...(remote ? { writable: [chatOutputDir(this.polpoDir, agentName)] } : {}),
        // config, sessions, vault, control socket: never visible to commands
        hide: [this.polpoDir],
        ...(remote ? {
          pool: { polpoDir: this.polpoDir, owner: agentName, scope: "chat" as const, sessionKey },
          syncEachExec: true,
          // the person reads and types between commands: suspend after a minute, not 1.5 s
          idleSuspendMs: 60_000,
          onRemoteEvent: (e: RemoteWorkspaceEvent) => this.reportRemoteSandboxEvent(e, { workspaceId: workspaceId ?? "", provider: sandbox.provider, agentName, sessionId: sessionKey }),
        } : {}),
      });
      workspaceId = workspace.id;
      this.emit("sandbox:created", {
        workspaceId: workspace.id, provider: workspace.provider, scope: "chat", agentName, network: sandbox.network.mode,
        ...(sessionKey ? { sessionId: sessionKey } : {}),
      });
      return workspace;
    } catch (error) {
      this.emit("sandbox:failed", { provider: sandbox.provider, scope: "chat", sessionId: sessionKey, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /** Where a Cowork chat (remote sandbox) puts the files it produces for the person. */
  chatOutputDir(agentName: string): string {
    return chatOutputDir(this.polpoDir, agentName);
  }

  /** Remote VM lifecycle steps (from chats here, from task runners over the notification socket). */
  reportRemoteSandboxEvent(
    e: RemoteWorkspaceEvent,
    at: { workspaceId: string; provider: string; agentName?: string; taskId?: string; sessionId?: string },
  ): void {
    const base = { workspaceId: at.workspaceId, provider: at.provider, ...(at.agentName ? { agentName: at.agentName } : {}), ...(at.taskId ? { taskId: at.taskId } : {}), ...(at.sessionId ? { sessionId: at.sessionId } : {}) };
    switch (e.kind) {
      case "ready": this.emit("sandbox:ready", { ...base, durationMs: e.durationMs, steps: e.steps, remoteId: e.remoteId, source: e.source }); break;
      case "suspended": this.emit("sandbox:suspended", { ...base, remoteId: e.remoteId, idleMs: e.idleMs }); break;
      case "resumed": this.emit("sandbox:resumed", { ...base, remoteId: e.remoteId, durationMs: e.durationMs }); break;
      case "released": this.emit("sandbox:destroyed", { ...base, durationMs: e.durationMs, reason: "done", remoteId: e.remoteId, outcome: e.outcome, runningMs: e.runningMs }); break;
      case "volume": this.emit("sandbox:volume", { ...base, step: e.step, name: e.name, revision: e.revision, message: e.message }); break;
      case "warning": this.emit("log", { level: "warn", message: `[sandbox ${at.agentName ?? ""}] ${e.message}` }); break;
      case "progress": this.emit("log", { level: "info", message: `[sandbox ${at.agentName ?? ""}] ${e.message}` }); break;
      default: break;
    }
  }

  private chatBrowserGuards = new Map<string, { signature: string; guard: BrowserNetworkGuard }>();

  /**
   * The network rule for the browser in this agent's chats (or Polpo's): undefined when the
   * sandbox does not isolate. One guard per agent, rebuilt when the effective rule changes.
   */
  async chatBrowserNetwork(agent?: AgentConfig): Promise<BrowserNetworkGuard | undefined> {
    const key = agent?.name ?? "polpo";
    const { sandbox } = await this.chatSandbox(agent);
    const signature = JSON.stringify([sandbox.provider, sandbox.network]);
    const existing = this.chatBrowserGuards.get(key);
    if (existing?.signature === signature) return existing.guard;
    await existing?.guard.close().catch(() => undefined);
    this.chatBrowserGuards.delete(key);
    const guard = createBrowserNetworkGuard({
      sandbox, session: key === "polpo" ? "orchestrator" : key,
      onDenied: (d) => this.reportNetworkDenied({ ...d, provider: sandbox.provider, scope: "chat", agentName: key }),
    });
    if (guard) this.chatBrowserGuards.set(key, { signature, guard });
    return guard;
  }

  private async closeChatWorkspace(key: string, reason: "idle" | "shutdown"): Promise<void> {
    const entry = this.chatWorkspaces.get(key);
    if (!entry) return;
    this.chatWorkspaces.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    const workspace = await entry.workspace.catch(() => undefined);
    if (!workspace) return;
    await workspace.dispose().catch(() => undefined);
    // remote VMs report their own release (pooled or deleted, running time)
    if (!isRemoteSandboxProvider(workspace.provider)) {
      this.emit("sandbox:destroyed", { workspaceId: workspace.id, provider: workspace.provider, durationMs: 0, reason });
    }
  }

  /** Conversations' thread state: goal, topics, intents, pending approvals, facts (docs/autonomy.md §8). */
  /** The autonomy policy service (decisions, single-action approvals, the log). */
  getAutonomy(): import("../autonomy/service.js").AutonomyService | undefined { return this.autonomy; }

  getThreadState(): ThreadStateService {
    this.threadStateService ??= new ThreadStateService(
      databaseStoresFor(this.polpoDir)?.threadStateStore ?? new FileThreadStateStore(this.polpoDir),
      (event, payload) => this.emit(event, payload),
    );
    return this.threadStateService;
  }

  getContextCheckpointStore(): ContextCheckpointStore {
    this.contextCheckpointStore ??= databaseStoresFor(this.polpoDir)?.contextCheckpointStore ?? new FileContextCheckpointStore(this.polpoDir);
    return this.contextCheckpointStore;
  }
  getChannelCompactRunner(): ChannelCompactRunner | undefined { return this.channelCompactRunner; }
  setChannelCompactRunner(runner: ChannelCompactRunner): void { this.channelCompactRunner = runner; }
  getSLAMonitor(): SLAMonitor | undefined { return this.slaMonitor; }
  getQualityController(): QualityController | undefined { return this.qualityController; }
  getScheduler(): Scheduler | undefined { return this.scheduler; }
  getWatcherManager(): TaskWatcherManager | undefined { return this.watcherMgr; }
  getBackgroundWaitManager(): BackgroundWaitManager | undefined { return this.backgroundWaitMgr; }
  /** Recurring checks agents run in a chat (schedule_check). */
  getConversationCheckManager(): ConversationCheckManager | undefined { return this.conversationCheckMgr; }
  private agentTalk: import("../tools/agent-talk-tools.js").AgentTalkAccess | undefined;
  /** Agents talking to each other during a chat (set by the server, which runs the turns). */
  setAgentTalk(talk: import("../tools/agent-talk-tools.js").AgentTalkAccess): void { this.agentTalk = talk; }
  getAgentTalk(): import("../tools/agent-talk-tools.js").AgentTalkAccess | undefined { return this.agentTalk; }
  /** Agents learning from their conversations (learning in the agent config). */
  getLearningManager(): LearningManager | undefined { return this.learningMgr; }
  /** Agents pursuing a purpose on their own initiative (drive in the agent config). */
  getDriveManager(): DriveManager | undefined { return this.driveMgr; }
  /** How a reflection runs: a turn of the agent's reflection session (set by the server). */
  setReflectionRunner(runner: ReflectionRunner): void {
    this.reflectionRunner = runner;
    this.driveMgr?.setRunner(runner);
  }
  /** How a learning review runs: a turn of the agent's review session (set by the server). */
  setLearningRunner(runner: LearningRunner): void {
    this.learningRunner = runner;
    this.learningMgr?.setRunner(runner);
  }

  /** The learning tools of an agent chat (set_learning; own skills while learning with skills is on). */
  async learningTools(agent: AgentConfig): Promise<import("@earendil-works/pi-agent-core").AgentTool<any>[]> {
    const { createLearningTools } = await import("../tools/learning-tools.js");
    const { buildSkillFrontmatter } = await import("@polpo-ai/core");
    const skills = this.learningSkillPort(agent.name);
    return createLearningTools({
      agent,
      manager: this.learningMgr,
      skills,
      ownedSkills: () => Object.entries(loadSkillIndex(this.polpoDir) ?? {}).filter(([, e]) => e.owner === agent.name).map(([name]) => name),
      createOwnedSkill: async (name, description, content) => {
        createAgentSkill(this.polpoDir, name, description, content, { author: agent.name });
        updateSkillIndex(this.polpoDir, name, { owner: agent.name, category: "learned" });
        await skills.assign(agent.name, name, true);
        this.emit("skill:changed", { scope: "agent", action: "created", skillName: name, agentName: agent.name, timestamp: new Date().toISOString() });
        return skills.read(name) ?? "";
      },
      skillFile: (name, description, content) => buildSkillFrontmatter(name, description) + content,
      updateLearning: async (learning) => { await this.updateAgent(agent.name, { learning }); },
    });
  }

  /** The agent skill pool, as learning reads and writes it (SKILL.md files, assignment to the agent). */
  private learningSkillPort(author = "learning"): LearningSkillPort {
    const file = (name: string) => join(this.polpoDir, "skills", name, "SKILL.md");
    const changed = (action: "updated" | "deleted" | "assigned" | "unassigned", skillName: string, agentName?: string) =>
      this.emit("skill:changed", { scope: "agent", action, skillName, ...(agentName ? { agentName } : {}), timestamp: new Date().toISOString() });
    return {
      read: (name) => { try { return readFileSync(file(name), "utf-8"); } catch { return undefined; } },
      write: (name, content) => {
        // recorded as a version (an agent's own skill, or learning's review and revert)
        withSkillVersion(this.polpoDir, { pool: "agent", name }, { author, source: "edit" }, () => {
          mkdirSync(dirname(file(name)), { recursive: true });
          writeFileSync(file(name), content, "utf-8");
        });
        changed("updated", name);
      },
      remove: (name) => {
        removeSkill(this.polpoDir, name, false, author);
        removeSkillFromIndex(this.polpoDir, name);
        changed("deleted", name);
      },
      assign: async (agentName, name, assigned) => {
        const config = (await this.getAgents()).find((a) => a.name === agentName);
        if (!config) return;
        const names = new Set(config.skills ?? []);
        if (assigned) names.add(name); else names.delete(name);
        await this.updateAgent(agentName, { skills: [...names] });
        // agents with a skills folder (symlinks) only see what is linked there
        if (assigned && existsSync(join(this.polpoDir, "agents", agentName, "skills"))) {
          assignSkillToAgent(this.polpoDir, agentName, name, join(this.polpoDir, "skills", name));
        }
        if (!assigned) unassignSkillFromAgent(this.polpoDir, agentName, name);
        changed(assigned ? "assigned" : "unassigned", name, agentName);
      },
    };
  }

  /** How a check runs: a turn of its own chat session (set by the server, like background waits). */
  setConversationCheckRunner(runner: ConversationCheckRunner): void {
    this.conversationCheckRunner = runner;
    this.conversationCheckMgr?.setRunner(runner);
  }
  setBackgroundWaitContinuation(handler: BackgroundWaitContinuation): void {
    this.backgroundWaitContinuation = handler;
    this.backgroundWaitMgr?.setContinuation(handler);
  }
  getWhatsAppStore(): WhatsAppMessageStore | undefined { return this.whatsappStore; }
  /** The WhatsApp Business service (undefined before init). */
  getWaBusiness(): WaBusinessService | undefined { return this.waBusiness; }
  /** The Slack service (undefined before init). */
  getSlack(): SlackService | undefined { return this.slack; }
  /** Replace the Slack clients (tests: mocked socket and web clients). Before init. */
  setSlackClients(factory: SlackClientFactory | undefined): void { this.slackClients = factory; }
  getWhatsAppBridge(): WhatsAppBridge | undefined { return this.whatsappBridge; }

  /** Re-point the orchestrator at a different project directory (before init). */
  resetWorkDir(newWorkDir: string): void {
    this.workDir = resolve(newWorkDir);
    this.polpoDir = getPolpoDir(this.workDir);
    this.cachedAgentWorkDir = null;
    if (this.ownsSpawner) {
      this.spawner = new NodeSpawner({ polpoDir: this.polpoDir, cwd: this.workDir });
    }
  }

  constructor(workDirOrOptions?: string | OrchestratorOptions) {
    super();
    if (typeof workDirOrOptions === "string" || workDirOrOptions === undefined) {
      const workDir = workDirOrOptions ?? ".";
      this.workDir = resolve(workDir);
      this.polpoDir = getPolpoDir(this.workDir);
      this.assessFn = this.defaultAssessFn();
      this.spawner = new NodeSpawner({ polpoDir: this.polpoDir, cwd: this.workDir });
    } else {
      const opts = workDirOrOptions;
      this.workDir = resolve(opts.workDir ?? ".");
      this.polpoDir = getPolpoDir(this.workDir);
      this.assessFn = opts.assessFn ?? this.defaultAssessFn();
      this.injectedStore = opts.store;
      this.injectedRunStore = opts.runStore;
      this.injectedTaskControlStore = opts.taskControlStore;
      this.spawner = opts.spawner ?? new NodeSpawner({ polpoDir: this.polpoDir, cwd: this.workDir });
      this.ownsSpawner = !opts.spawner;
    }
  }

  /** The open database (or the file backend), closed on shutdown. */
  private storage?: import("./storage.js").OpenStorage;
  /** Drizzle store bundle — populated when storage is "sqlite" or "postgres". */
  private drizzleStores?: import("@polpo-ai/drizzle").DrizzleStores;
  /** Raw Drizzle DB handle — used by file→sqlite migration after init. */
  private drizzleDb?: any;
  /** Sqlite-flavoured schema bundle, kept around so the migration can re-use it. */
  private drizzleSchema?: typeof import("@polpo-ai/drizzle")["sqliteSchema"];
  /** Effective storage backend selected at init time. Mirror of
   *  `config.settings.storage` after parseSettings has applied defaults —
   *  kept private because the source of truth is `config.settings.storage`. */
  private resolvedStorage: "file" | "sqlite" | "postgres" = "file";

  /**
   * Decorate task status changes with task:transition events.
   *
   * Watchers, SSE, notification rules, and CLI status output all depend on this
   * event. Keeping it at the store boundary prevents missed events when callers
   * use registry.transition(...) directly.
   */
  private withTaskTransitionEvents(store: TaskStore): TaskStore {
    const removedPayload = (taskId: string, task: Task | undefined) => ({
      taskId, ...(task ? { title: task.title, group: task.group, missionId: task.missionId } : {}),
    });
    const cached = this.eventingTaskStores.get(store);
    if (cached) return cached;

    const orchestrator = this;
    const wrapped = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "__emitsTaskTransitionEvents") return true;

        if (prop === "transition") {
          return async (taskId: string, newStatus: TaskStatus) => {
            const before = await target.getTask(taskId);
            const updated = await target.transition(taskId, newStatus);
            if (before && before.status !== updated.status) {
              orchestrator.emit("task:transition", {
                taskId,
                from: before.status,
                to: updated.status,
                task: updated,
              });
            }
            return updated;
          };
        }

        if (prop === "unsafeSetStatus") {
          return async (taskId: string, newStatus: TaskStatus, reason: string) => {
            const before = await target.getTask(taskId);
            const updated = await target.unsafeSetStatus(taskId, newStatus, reason);
            if (before && before.status !== updated.status) {
              orchestrator.emit("task:transition", {
                taskId,
                from: before.status,
                to: updated.status,
                task: updated,
                reason,
              });
            }
            return updated;
          };
        }

        // Field changes: one event per write, naming the fields (status goes through transition).
        if (prop === "updateTask") {
          return async (taskId: string, updates: Partial<Task>, opts?: TaskUpdateOptions) => {
            const updated = await target.updateTask(taskId, updates, opts);
            orchestrator.emit("task:updated", { taskId, task: updated, fields: Object.keys(updates) });
            return updated;
          };
        }

        if (prop === "removeTask") {
          return async (taskId: string) => {
            const before = await target.getTask(taskId);
            const removed = await target.removeTask(taskId);
            if (removed) orchestrator.emit("task:removed", removedPayload(taskId, before));
            return removed;
          };
        }

        if (prop === "removeTasks") {
          return async (filter: (task: Task) => boolean) => {
            const doomed = (await target.getAllTasks()).filter(filter);
            const count = await target.removeTasks(filter);
            if (count > 0) {
              const still = new Set((await target.getAllTasks()).map((t) => t.id));
              for (const task of doomed) if (!still.has(task.id)) orchestrator.emit("task:removed", removedPayload(task.id, task));
            }
            return count;
          };
        }

        if (prop === "saveMission" && target.saveMission) {
          return async (mission: Parameters<NonNullable<TaskStore["saveMission"]>>[0]) => {
            const saved = await target.saveMission!(mission);
            orchestrator.emit("mission:created", { missionId: saved.id, name: saved.name, status: saved.status });
            return saved;
          };
        }

        if (prop === "updateMission" && target.updateMission) {
          return async (missionId: string, updates: Parameters<NonNullable<TaskStore["updateMission"]>>[1]) => {
            const edit = (updates as Record<symbol, MissionEdit | undefined>)[MISSION_EDIT];
            const { [MISSION_EDIT]: _edit, ...plain } = updates as typeof updates & { [MISSION_EDIT]?: MissionEdit };
            const before = await target.getMission?.(missionId);
            const updated = await target.updateMission!(missionId, plain);
            const fields = Object.keys(plain).filter((k) => k !== "updatedAt");
            if (fields.length > 0) {
              orchestrator.emit("mission:updated", {
                missionId, name: updated.name, status: updated.status,
                ...(edit ? { section: edit.section, action: edit.action, ...(edit.item ? { item: edit.item } : {}) } : { fields }),
                ...(before && before.status !== updated.status ? { prevStatus: before.status } : {}),
              });
            }
            return updated;
          };
        }

        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as TaskStore;

    this.eventingTaskStores.set(store, wrapped);
    return wrapped;
  }

  /** Playbook writes announce themselves (playbook:changed), whoever makes them. */
  private withPlaybookEvents(store: PlaybookStore): PlaybookStore {
    const orchestrator = this;
    return new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "save") {
          return async (definition: Parameters<PlaybookStore["save"]>[0]) => {
            const existed = !!(await target.get(definition.name).catch(() => null));
            const location = await target.save(definition);
            orchestrator.emit("playbook:changed", { name: definition.name, action: existed ? "updated" : "created" });
            return location;
          };
        }
        if (prop === "delete") {
          return async (name: string) => {
            const deleted = await target.delete(name);
            if (deleted) orchestrator.emit("playbook:changed", { name, action: "deleted" });
            return deleted;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /** Create task + run stores based on the configured storage backend. */
  private async createStores(storage?: "file" | "sqlite" | "postgres", databaseUrl?: string): Promise<{
    task: TaskStore; run: RunStore; taskControlStore: TaskControlStore;
    logStore?: LogStore; sessionStore?: SessionStore; memoryStore?: MemoryStore;
  }> {
    const { openStorage } = await import("./storage.js");
    const opened = await openStorage({
      storage,
      polpoDir: this.polpoDir,
      databaseUrl: databaseUrl ?? this.config?.settings?.databaseUrl,
      role: "server",
      log: (message) => this.emit("log", { level: "info", message: `[storage] ${message}` }),
    });
    this.storage = opened;
    if (opened.kind !== "file") {
      this.drizzleStores = opened.stores;
      this.resolvedStorage = opened.kind;
      if (opened.kind === "sqlite") {
        this.drizzleDb = opened.db;
        this.drizzleSchema = (await import("@polpo-ai/drizzle")).sqliteSchema;
      }
      return {
        task: opened.stores.taskStore,
        run: opened.stores.runStore,
        taskControlStore: opened.stores.taskControlStore,
        logStore: opened.stores.logStore,
        sessionStore: opened.stores.sessionStore,
        memoryStore: opened.stores.memoryStore,
      };
    }
    this.resolvedStorage = "file";
    return {
      task: new FileTaskStore(this.polpoDir),
      run: new FileRunStore(this.polpoDir),
      taskControlStore: new FileTaskControlStore(this.polpoDir),
    };
  }

  /**
   * Auto-migrate `.polpo/*.json` legacy files into the SQLite database the
   * first time a project boots after switching to `storage: "sqlite"`.
   *
   * Safe to call on every init — the migration short-circuits when the DB
   * already has data. Failures are logged but do not abort startup; the
   * legacy files remain on disk so the user can roll back manually.
   */
  private async maybeAutoMigrateToSqlite(): Promise<void> {
    if (this.resolvedStorage !== "sqlite") return;
    if (!this.drizzleDb || !this.drizzleSchema) return;
    // Only attempt the migration when legacy `tasks/` exists — a strong
    // signal that this project pre-dates the SQLite default.
    const tasksDir = join(this.polpoDir, "tasks");
    if (!existsSync(tasksDir)) return;
    try {
      const { migrateFileToSqlite } = await import("../migrations/file-to-sqlite.js");
      this.emit("log", { level: "info", message: "Detected legacy file store — migrating to SQLite (files preserved at .polpo/)." });
      const result = await migrateFileToSqlite(this.polpoDir, this.drizzleDb, this.drizzleSchema, {
        log: (msg) => this.emit("log", { level: "info", message: `[migrate] ${msg}` }),
      });
      if (!result.ok) {
        this.emit("log", { level: "warn", message: `[migrate] completed with errors — see logs above. Files at .polpo/ remain intact.` });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit("log", { level: "warn", message: `[migrate] auto-migration failed: ${msg}. Files at .polpo/ remain intact.` });
    }
  }

  async init(): Promise<void> {
    this.config = await parseConfig(this.workDir);

    // Agents' file tools never reach .polpo through a broader grant (config, .env, sessions,
    // vault, storage mounts); granted paths inside it (task output, mounts) stay reachable.
    protectPolpoDir(this.polpoDir);

    // Apply provider overrides from config
    if (this.config.providers) {
      setProviderOverrides(this.config.providers);
    }

    // Apply model allowlist from settings
    if (this.config.settings.modelAllowlist) {
      setModelAllowlist(this.config.settings.modelAllowlist);
    }

    const stores = this.injectedStore
      ? {
          task: this.injectedStore,
          run: this.injectedRunStore!,
          taskControlStore: this.injectedTaskControlStore ?? new FileTaskControlStore(this.polpoDir),
        }
      : await this.createStores(this.config.settings.storage, this.config.settings.databaseUrl);
    this.registry = this.withTaskTransitionEvents(stores.task);
    this.runStore = stores.run;
    this.taskControlStore = stores.taskControlStore;

    // NOTE: file→sqlite migration is MANUAL only (run `polpo migrate`
    // from the CLI). Auto-trigger at boot was removed by user request —
    // a fresh-install SQLite DB ships empty until the user explicitly
    // migrates, so legacy file-based projects keep using files until
    // the user runs the migration command.

    // When storage is "postgres", Drizzle provides all stores; otherwise use file-based defaults
    if ("logStore" in stores && stores.logStore) {
      this.logStore = stores.logStore;
      await this.logStore.startSession();
      this.setLogSink(this.logStore);
    } else {
      await this.initLogStore();
    }
    this.scheduleLogRetention();
    if ("sessionStore" in stores && stores.sessionStore) {
      this.sessionStore = stores.sessionStore;
    } else {
      await this.initSessionStore();
    }
    this.codingSessionStore = (this.drizzleStores?.codingSessionStore as CodingSessionStore | undefined)
      ?? new FileCodingSessionStore(this.polpoDir);
    this.memoryStore = ("memoryStore" in stores && stores.memoryStore)
      ? stores.memoryStore
      : new FileMemoryStore(this.polpoDir);

    // Team & Agent stores — Drizzle when available, otherwise file-based
    this.teamStore = this.drizzleStores?.teamStore ?? new FileTeamStore(this.polpoDir);
    this.agentStore = this.drizzleStores?.agentStore ?? new FileAgentStore(this.polpoDir);
    this.initAgentVersioning();

    // Vault first: custom provider keys live there ("$providers"), and the key check below
    // must see them (otherwise vault-only custom providers are reported as missing).
    this.initVaultStore();
    await refreshCustomProviderSecretStatus();
    // provider secrets moved into the vault ("$gateways" env keys, "$oauth" sign-ins): read path + mirror
    await initApplicationSecrets(this.vaultStore).catch(() => undefined);

    // Validate API keys (after stores are available so we can read per-agent models)
    await this.validateProviders();

    await this.initManagers();

    // Sync config.teams from stores (authoritative source — agents.json / teams.json)
    await this.agentMgr.syncConfigCache();

    // Agents under versioning: 1.0.0 deployed to production for those without versions
    // (idempotent), a new version for those changed outside it (CLI, file edits)
    await this.migrateAgentVersions();

    this.playbookStore = this.withPlaybookEvents(this.drizzleStores?.playbookStore ?? new FilePlaybookStore(this.workDir, this.polpoDir));
  }

  /**
   * Populate stores from the teams array passed to initInteractive().
   *
   * First-run only: if the TeamStore already has ANY row, we skip seeding
   * entirely. This prevents the boot path from resurrecting teams/agents
   * that the user has explicitly deleted (e.g. `default` / `dev-1`).
   * The previous "idempotent per-name" behaviour was a footgun — once a
   * named team had been deleted, the next boot would re-create it because
   * `seed()` only checked existence by name.
   */
  private async populateStores(teams: Team[]): Promise<void> {
    if (!teams || teams.length === 0) return;

    // If the user has touched the stores at all (even leaving one team),
    // treat the project as initialised and DO NOT re-seed legacy defaults.
    const existingTeams = await this.teamStore.getTeams();
    if (existingTeams.length > 0) return;

    await this.teamStore.seed(teams);

    const agentsToSeed: Array<AgentConfig & { teamName: string }> = [];
    for (const team of teams) {
      for (const agent of team.agents) {
        agentsToSeed.push({ ...agent, teamName: team.name });
      }
    }
    if (agentsToSeed.length > 0) {
      await this.agentStore.seed(agentsToSeed);
    }
  }

  private async validateProviders(): Promise<void> {
    const modelSpecs: string[] = [];
    // Default model
    if (process.env.POLPO_MODEL) modelSpecs.push(process.env.POLPO_MODEL);
    // Orchestrator model
    if (this.config.settings.orchestratorModel) {
      const om = this.config.settings.orchestratorModel;
      if (typeof om === "string") {
        modelSpecs.push(om);
      } else {
        if (om.primary) modelSpecs.push(om.primary);
        if (om.fallbacks) modelSpecs.push(...om.fallbacks);
      }
    }
    // Judge model
    if (process.env.POLPO_JUDGE_MODEL) modelSpecs.push(process.env.POLPO_JUDGE_MODEL);
    // Per-agent models (from AgentStore, not config)
    const agents = await this.agentStore.getAgents();
    for (const agent of agents) {
      if (agent.model && agent.engine !== "external") modelSpecs.push(agent.model);
    }

    if (modelSpecs.length === 0) {
      this.emit("log", {
        level: "warn",
        message: "No model configured for any agent. Agent spawning will fail. Run 'polpo setup' or set POLPO_MODEL env var.",
      });
      return;
    }

    const missing = validateProviderKeys(modelSpecs);
    if (missing.length > 0) {
      const details = missing
        .map(m => `  - ${m.provider} (model: ${m.modelSpec})`)
        .join("\n");
      this.emit("log", {
        level: "warn",
        message: `Missing API keys for providers:\n${details}\nSet the corresponding environment variables or run 'polpo setup'`,
      });
    }
  }

  /** Resolve the directory where agent processes will run (settings.workDir relative to project root). */
  private resolveAgentWorkDir(): string {
    const settingsWorkDir = this.config.settings.workDir;
    if (!settingsWorkDir || settingsWorkDir === ".") return this.workDir;
    const resolved = resolve(this.workDir, settingsWorkDir);
    if (!existsSync(resolved)) mkdirSync(resolved, { recursive: true });
    return resolved;
  }

  /** Build the shared OrchestratorContext used by all managers. */
  private buildContext(): OrchestratorContext {
    return {
      emitter: this,
      registry: this.registry,
      runStore: this.runStore,
      taskControlStore: this.taskControlStore,
      memoryStore: this.memoryStore,
      sandboxProviders: () => availableProviders(),
      sandboxVolumes: (agentName, selections, target, options) => this.storageMountProvider?.volumesFor(agentName, selections, target, options) ?? Promise.resolve([]),
      logStore: this.logStore,
      sessionStore: this.sessionStore,
      teamStore: this.teamStore,
      agentStore: this.agentStore,
      agentVersions: this.agentVersions,
      hooks: this.hookRegistry,
      config: this.config,
      workDir: this.workDir,
      agentWorkDir: this.getAgentWorkDir(),
      polpoDir: this.polpoDir,
      assessFn: this.assessFn,
      // every run goes through here: the run preparer (task outputs restored from the bucket) first
      spawner: {
        spawn: async (config) => {
          if (this.runPreparer) {
            try { await this.runPreparer(config); } catch (err) {
              this.emit("log", { level: "warn", message: `[${config.taskId}] preparing the run's inputs failed: ${err instanceof Error ? err.message : String(err)}` });
            }
          }
          return this.spawner.spawn(config);
        },
        isAlive: (pid) => this.spawner.isAlive(pid),
        kill: (pid) => this.spawner.kill(pid),
      },

      // Shell-specific ports (Node.js implementations)
      killProcess: (pid, signal) => { try { process.kill(pid, (signal ?? "SIGTERM") as NodeJS.Signals); } catch { /* already dead */ } },
      loadConfig: () => loadPolpoConfig(this.polpoDir),
      saveConfig: (config) => savePolpoConfig(this.polpoDir, config),
      queryLLM: async (prompt, model) => {
        const { queryOrchestratorText } = await import("../llm/query.js");
        return queryOrchestratorText(prompt, model);
      },
      findLogForTask: (polpoDir, taskId, runId) => findLogForTask(polpoDir, taskId, runId),
      buildExecutionSummary: (logPath) => buildExecutionSummary(logPath),
      validateProviderKeys: (modelSpecs) => validateProviderKeys(modelSpecs),
      // live harness sessions count against a computer's maxConcurrentRuns with its task runs
      liveComputerSessions: () => liveHarnessSessions.list().map((s) => {
        const taskId = sessionKeyTaskId(s.key);
        return { computerId: s.computerId, agent: s.agent, ...(taskId ? { taskId } : {}) };
      }),
      detectedProviders: () => this.detectedProvidersCached(),
      gatewayBudget: async (g) => {
        if (this.gatewayBudgetSource) return this.gatewayBudgetSource(g);
        return gatewayBudgetStatus(g, gatewaySpendFromRuns(await this.registry.getAllTasks(), budgetMonthStart())[g.id] ?? 0);
      },
      subscriptionGate: async (x) => (this.subscriptionGateSource ? this.subscriptionGateSource(x) : undefined),
      readRunLog: (runId) => {
        const logPath = join(this.polpoDir, "logs", `run-${runId}.jsonl`);
        if (!existsSync(logPath)) return null;
        return readFileSync(logPath, "utf-8");
      },
      notifySocketPath: getSocketPath(this.polpoDir),
      // Schedules' state and the claims that keep a run to one process: never only in memory
      scheduleStore: this.getScheduleStore(),
      leaseStore: this.getLeaseStore(),
      // Mission decision nodes: per-instance files whatever the store (like the decision log)
      decisionNodeStore: new FileDecisionNodeStore(this.polpoDir),
      imageNodeStore: new FileImageNodeStore(this.polpoDir),

      // Inject Drizzle stores when storage is "sqlite" or "postgres"
      ...(this.drizzleStores ? {
        approvalStore: this.drizzleStores.approvalStore,
        notificationStore: this.drizzleStores.notificationStore,
        checkpointStore: this.drizzleStores.checkpointStore,
        delayStore: this.drizzleStores.delayStore,
        peerStore: this.drizzleStores.peerStore,
        configStore: this.drizzleStores.configStore,
      } : {
        // File storage: checkpoint and delay state on disk too. Without them the mission
        // executor kept it in memory, so a mission paused at a checkpoint lost its pause on
        // restart (closing the desktop app) and could never be resumed.
        checkpointStore: new FileCheckpointStore(this.polpoDir),
        delayStore: new FileDelayStore(this.polpoDir),
        // one instance for the approval manager and the task runner (it caches the file in memory)
        approvalStore: this.fileApprovalStore(),
      }),
    };
  }

  private fileApprovals?: FileApprovalStore;
  /** The file approval store of this instance, one for everyone who reads or writes approvals. */
  private fileApprovalStore(): FileApprovalStore {
    return (this.fileApprovals ??= new FileApprovalStore(this.polpoDir));
  }

  /**
   * The approval gate requests of a task and how they were resolved (outcome, note, who, when),
   * oldest first, without their hook payload. Empty when the task never met a gate.
   */
  async getTaskApprovals(taskId: string): Promise<TaskApproval[]> {
    const store = this.drizzleStores?.approvalStore ?? this.fileApprovalStore();
    return taskApprovals(await store.listByTask(taskId));
  }

  /** Create manager instances with shared context. */
  private async initManagers(): Promise<void> {
    const ctx = this.buildContext();
    this.agentMgr = new AgentManager(ctx);
    this.taskMgr = new TaskManager(ctx);
    this.missionExec = new MissionExecutor(ctx, this.taskMgr, this.agentMgr);
    await this.missionExec.ready;
    this.missionExec.setDecider(this.missionDecider);
    this.missionExec.setImager(this.missionImager);
    this.runner = new TaskRunner(ctx);
    this.assessor = new AssessmentOrchestrator(ctx);

    // Start push notification server (runners notify on completion)
    this.notificationServer = startNotificationServer(
      this.polpoDir,
      () => {
        this.runner.collectResults((id, res) => this.assessor.handleResult(id, res));
      },
      (msg) => this.reportNetworkDenied({
        workspaceId: msg.runId, provider: msg.provider, scope: "task", taskId: msg.taskId, agentName: msg.agentName,
        host: msg.host, port: msg.port, reason: msg.reason,
      }),
      (msg) => this.reportRemoteSandboxEvent(msg.event as any, { workspaceId: msg.runId, provider: msg.provider, taskId: msg.taskId, agentName: msg.agentName }),
      // a task run's agent talking to another agent (ask_agent, message_agent, escalate)
      async (msg) => {
        const { handleAgentTalkWire } = await import("./agent-talk-bridge.js");
        return handleAgentTalkWire(msg, { talk: this.agentTalk, run: (runId) => this.runStore.getRun(runId) });
      },
      // a task run's agent posting to a notification channel (send_notification), as the run's agent
      async (msg) => {
        const { handleAgentNotifyWire } = await import("./agent-notify-bridge.js");
        return handleAgentNotifyWire(msg, {
          notifier: this.agentNotifier,
          run: (runId) => this.runStore.getRun(runId),
          task: (taskId) => this.registry.getTask(taskId),
          agentFor: (run, task) => this.runAgentConfig(run, task),
        });
      },
      // a task run's agent asking a person to take control of its computer (request_computer_takeover)
      async (msg) => {
        const { handleTakeoverWire } = await import("./computer-takeover.js");
        return handleTakeoverWire(msg, {
          service: this.computerTakeover,
          run: (runId) => this.runStore.getRun(runId),
          task: (taskId) => this.registry.getTask(taskId),
          agentFor: (run, task) => this.runAgentConfig(run, task),
        });
      },
      // a task run's agent creating a login with a generated password in its own vault (vault_create_login)
      async (msg) => {
        const { handleVaultLoginWire } = await import("./vault-login-bridge.js");
        return handleVaultLoginWire(msg, {
          vaultStore: this.getVaultStore(),
          run: (runId) => this.runStore.getRun(runId),
          task: (taskId) => this.registry.getTask(taskId),
          agentFor: (run, task) => this.runAgentConfig(run, task),
        });
      },
      // a task run's agent taking a decision (decide): the server's decision service, as the run's agent
      async (msg) => {
        const [{ handleDecideWire }, { decisionServiceFor }] = await Promise.all([import("./decision-bridge.js"), import("../decisions/service.js")]);
        return handleDecideWire(msg, {
          service: decisionServiceFor(this.polpoDir),
          run: (runId) => this.runStore.getRun(runId),
          task: (taskId) => this.registry.getTask(taskId),
          agentFor: (run, task) => this.runAgentConfig(run, task),
        });
      },
      // a task run's image tools (image_generate, image_edit, image_analyze): the server's media service, as the run's agent
      async (msg) => {
        const [{ handleMediaWire }, { mediaServiceFor }] = await Promise.all([import("./media-bridge.js"), import("../media/service.js")]);
        return handleMediaWire(msg, {
          service: mediaServiceFor(this.polpoDir),
          polpoDir: this.polpoDir,
          run: (runId) => this.runStore.getRun(runId),
          task: (taskId) => this.registry.getTask(taskId),
          agentFor: (run, task) => this.runAgentConfig(run, task),
        });
      },
      // a task run's agent paying with a card (browser_autofill): the approval rule, Approvals, the spending log
      async (msg) => {
        const { handleCardPaymentWire } = await import("./card-payment-bridge.js");
        return handleCardPaymentWire(msg, {
          service: this.cardPayments,
          run: async (runId) => {
            const run = await this.runStore.getRun(runId);
            if (!run) return undefined;
            const task = await this.registry.getTask(run.taskId).catch(() => undefined);
            return { ...run, ...(task?.missionId ? { missionId: task.missionId } : {}) };
          },
        });
      },
      // a task run's thread state (thread_update, the header at the start of the run)
      async (msg) => {
        const { handleThreadWire } = await import("./thread-bridge.js");
        return handleThreadWire(msg, { service: this.getThreadState(), run: (runId) => this.runStore.getRun(runId) });
      },
      // a task run's autonomy gate (decide, ask a person, check an earlier request)
      async (msg) => {
        const { handleAutonomyWire } = await import("../autonomy/bridge.js");
        return handleAutonomyWire(msg, {
          service: this.autonomy,
          run: (runId) => this.runStore.getRun(runId),
          missionOf: async (taskId) => (await this.registry.getTask(taskId).catch(() => undefined))?.missionId,
        });
      },
    );
    // the autonomy policy: decisions, approvals of single actions, the log (docs/autonomy.md)
    {
      const { AutonomyService, registerAutonomy } = await import("../autonomy/service.js");
      this.autonomy = new AutonomyService({
        polpoDir: this.polpoDir,
        settings: () => this.config?.settings as { autonomy?: import("@polpo-ai/core/autonomy").AutonomyPolicy } | undefined,
        agent: async (name) => (await this.getAgents()).find((a) => a.name === name),
        teams: () => this.getTeams(),
        requestApproval: (opts) => this.requestHumanApproval(opts),
        getApproval: (id) => this.getApprovalRequest(id),
        listApprovals: () => this.getAllApprovals(),
        onApprovalResolved: (listener) => {
          this.on("approval:resolved", (e) => listener({ requestId: e.requestId, status: e.status, ...(e.resolvedBy ? { resolvedBy: e.resolvedBy } : {}) }));
          this.on("approval:timeout", (e) => listener({ requestId: e.requestId, status: "timeout" }));
          // a deleted chat: what it asked leaves the person's approvals
          this.on("session:deleted", (e) => { void this.autonomy?.closeThread({ kind: "session", id: e.sessionId }, "the chat was deleted").catch(() => undefined); });
          this.on("approval:withdrawn", (e) => listener({ requestId: e.requestId, status: "withdrawn", ...(e.by ? { resolvedBy: e.by } : {}) }));
        },
        withdrawApproval: (id, o) => this.withdrawApproval(id, o),
        taskOver: async (taskId) => {
          const task = await this.registry.getTask(taskId);
          return !task || task.status === "done" || task.status === "failed" || task.status === "cancelled";
        },
        emit: (event, data) => this.emit(event as never, data as never),
        threadEvent: async (thread, type, payload, agent) => {
          await this.getThreadState().append(thread, [{ source: "system", type, payload }], { agentName: agent });
        },
      });
      this.unregisterAutonomy?.();
      this.unregisterAutonomy = registerAutonomy(this.polpoDir, this.autonomy);
      // requests nobody has to answer any more leave the person's approvals
      const autonomy = this.autonomy;
      if (this.approvalSweep) clearInterval(this.approvalSweep);
      this.approvalSweep = setInterval(() => { void autonomy.sweep().catch(() => undefined); }, 60_000);
      this.approvalSweep.unref?.();
    }
    // card payments (browser_autofill): chats in this process, task runs over the socket above
    this.cardPayments = new CardPaymentService({
      polpoDir: this.polpoDir,
      vaultStore: () => this.vaultStore,
      requestApproval: (opts) => this.requestHumanApproval(opts),
      getApproval: (id) => this.getApprovalRequest(id),
      onApprovalResolved: (listener) => {
        this.on("approval:resolved", (e) => listener({ requestId: e.requestId, status: e.status, ...(e.resolvedBy ? { resolvedBy: e.resolvedBy } : {}) }));
        this.on("approval:timeout", (e) => listener({ requestId: e.requestId, status: "timeout" }));
      },
      emit: (event, data) => this.emit(event, data),
    });
    this.unregisterCardPayments?.();
    this.unregisterCardPayments = registerCardPayments(this.polpoDir, this.cardPayments);
    // send_notification from agents (chats in this process, task runs over the socket above)
    this.agentNotifier = new AgentNotifier({ router: () => this.notificationRouter });
    this.unregisterAgentNotifier?.();
    this.unregisterAgentNotifier = registerAgentNotifier(this.polpoDir, this.agentNotifier);
    // take control of a computer's desktop: people (dashboard, API, MCP, chat tools) and agents
    // (request_computer_takeover: chats in this process, task runs over the socket above)
    this.computerTakeover = new ComputerTakeoverService({
      polpoDir: this.polpoDir,
      computers: () => this.config?.settings?.computers ?? [],
      emit: (payload) => this.emit("computer:takeover", payload),
      // an agent asked for a person: its computer's live view is ready when they open it
      startDesktop: async (computer) => {
        const [{ computerDesktopsFor }, { computerManager }, { computerSandbox }] = await Promise.all([
          import("../sandbox/desktop.js"), import("../sandbox/computers.js"), import("../sandbox/manager.js"),
        ]);
        await computerDesktopsFor(this.polpoDir, {
          manager: () => computerManager(this.polpoDir),
          sandboxFor: (c) => computerSandbox(c, this.config?.settings),
          vault: () => this.vaultStore,
          agents: () => this.getAgents(),
        }).start(computer);
      },
      notifier: () => this.agentNotifier,
      router: () => this.notificationRouter,
      pageUrl: (id) => (process.env.POLPO_PUBLIC_URL ? `${process.env.POLPO_PUBLIC_URL.replace(/\/+$/, "")}/computers/${encodeURIComponent(id)}` : undefined),
      log: (level, message) => this.emit("log", { level, message: `[computers] ${message}` }),
      agent: async (name) => (await this.getAgents()).find((a) => a.name === name),
      // a hard request nobody took in time pauses its task; completing it resumes the task
      pauseTask: (taskId, o) => withEventOrigin({ source: "agent", by: o.by }, () => this.pauseTask(taskId, o)),
      resumeTask: (taskId, o) => withEventOrigin({ source: "api", ...(o.by ? { by: o.by } : {}) }, () => this.resumeTask(taskId, o)),
    });
    this.unregisterComputerTakeover?.();
    this.unregisterComputerTakeover = registerComputerTakeover(this.polpoDir, this.computerTakeover);
    // a broken computer (its machine cannot start any more) reaches a person once, until recovered
    if (!this.computerBrokenNotifier) {
      const notifier = new ComputerBrokenNotifier({
        router: () => this.notificationRouter,
        pageUrl: (id) => (process.env.POLPO_PUBLIC_URL ? `${process.env.POLPO_PUBLIC_URL.replace(/\/+$/, "")}/computers/${encodeURIComponent(id)}` : undefined),
        log: (level, message) => this.emit("log", { level, message: `[computers] ${message}` }),
      });
      this.computerBrokenNotifier = notifier;
      this.on("computer:changed", (e) => { void notifier.handle(e).catch(() => undefined); });
    }
    // an engine profile disabled (new runs on it paused) or enabled again (its paused tasks resume)
    if (!this.engineSwitchNotifier) {
      const notifier = new EngineProfileSwitchNotifier({
        router: () => this.notificationRouter,
        pageUrl: () => (process.env.POLPO_PUBLIC_URL ? `${process.env.POLPO_PUBLIC_URL.replace(/\/+$/, "")}/config?section=engines` : undefined),
        log: (level, message) => this.emit("log", { level, message: `[engines] ${message}` }),
      });
      this.engineSwitchNotifier = notifier;
      this.on("engine:changed", (e) => { void notifier.handle(e).catch(() => undefined); });
    }
    // a subscription usage rule reached (settings.subscriptionUsage) reaches a person
    if (!this.usageNotifier) {
      const notifier = new UsageThresholdNotifier({
        router: () => this.notificationRouter,
        pageUrl: () => (process.env.POLPO_PUBLIC_URL ? `${process.env.POLPO_PUBLIC_URL.replace(/\/+$/, "")}/config?section=engines` : undefined),
        log: (level, message) => this.emit("log", { level, message: `[usage] ${message}` }),
      });
      this.usageNotifier = notifier;
      this.on("usage:threshold", (e) => { void notifier.handle(e).catch(() => undefined); });
      this.on("usage:reset-credit", (e) => { void notifier.handleResetCredit(e).catch(() => undefined); });
      this.on("usage:reset-credit-expiring", (e) => { void notifier.handleExpiring(e).catch(() => undefined); });
    }
    // a failed or stale backup (backup:alert) reaches a person unless rules route backup:* themselves
    if (!this.backupNotifier) {
      const notifier = new BackupAlertNotifier({
        router: () => this.notificationRouter,
        pageUrl: () => (process.env.POLPO_PUBLIC_URL ? `${process.env.POLPO_PUBLIC_URL.replace(/\/+$/, "")}/config?section=backup` : undefined),
        log: (level, message) => this.emit("log", { level, message: `[backup] ${message}` }),
      });
      this.backupNotifier = notifier;
      this.on("backup:alert", (e) => { void notifier.handle(e).catch(() => undefined); });
    }
    // paused tasks that resume by themselves at their natural deadline (pause.autoResume): one timer
    if (!this.autoResume) {
      const scheduler = new AutoResumeScheduler({
        tasks: () => this.registry.getAllTasks(),
        resume: (taskId, message) => withEventOrigin({ source: "api", by: "Polpo" }, () => this.resumeTask(taskId, { by: "Polpo", message })),
        savePause: (taskId, pause) => this.registry.updateTask(taskId, { pause }),
        check: (check, task) => (this.autoResumeCheck ? this.autoResumeCheck(check, task) : Promise.resolve({ resume: true } as AutoResumeVerdict)),
        log: (level, message) => this.emit("log", { level, message: `[auto-resume] ${message}` }),
      });
      this.autoResume = scheduler;
      const kick = () => { void scheduler.refresh().catch(() => undefined); };
      this.on("task:paused", kick);
      this.on("task:resumed", kick);
      kick();
    }

    // Approvals: always on. Configured gates register their hooks; requests asked by the system
    // itself (hosted MCP server calls, card payments from browser_autofill) need it without any gate.
    {
      const approvalStore = ctx.approvalStore ?? this.fileApprovalStore();
      this.approvalMgr = new ApprovalManager(ctx, approvalStore);
      this.approvalMgr.init();
    }

    this.startBrowserNotifier(ctx.notificationStore);

    // Initialize notification router if configured
    if (this.config.settings.notifications) {
      this.notificationRouter = new NotificationRouter(this);
      this.notificationRouter.init(this.config.settings.notifications, this.polpoDir);
      // Attach persistent notification store
      const notifStore = ctx.notificationStore ?? new FileNotificationStore(this.polpoDir);
      this.notificationRouter.setStore(notifStore);
      this.notificationRouter.setPushHintsResolver((event, data) => this.pushHints(event, data));
      this.notificationRouter.setApnsSettingsResolver(() => this.config?.settings?.apns);
      this.notificationRouter.setNameResolver((data) => this.notificationNames(data));
      this.notificationRouter.start();

      // Set scope resolver so the router can resolve task/mission-level notification rules
      this.notificationRouter.setScopeResolver(async (data: unknown) => {
        if (!data || typeof data !== "object") return undefined;
        const d = data as Record<string, unknown>;

        // Extract taskId from common event payload shapes
        const taskId = (d.taskId as string | undefined)
          ?? ((d.task as Record<string, unknown> | undefined)?.id as string | undefined);

        // Extract missionId / group
        const taskForGroup = taskId ? await this.registry.getTask(taskId) : undefined;
        const group = (d.group as string | undefined)
          ?? taskForGroup?.group;

        const taskNotifications = taskForGroup?.notifications;

        let missionNotifications: import("./types.js").ScopedNotificationRules | undefined;
        // Resolve mission via task.missionId (direct FK) or event.missionId, fallback to group name
        const resolvedMissionId = taskForGroup?.missionId ?? (d.missionId as string | undefined);
        if (resolvedMissionId) {
          const mission = await this.registry.getMission?.(resolvedMissionId);
          missionNotifications = mission?.notifications;
        } else if (group) {
          const mission = await this.registry.getMissionByName?.(group);
          missionNotifications = mission?.notifications;
        }

        return { taskNotifications, missionNotifications };
      });
    }

    // Wire notification router to approval manager (must happen after both are created)
    if (this.approvalMgr && this.notificationRouter) {
      this.approvalMgr.setNotificationRouter(this.notificationRouter);

      // Set outcome resolver so approval notifications can include task outcomes
      this.notificationRouter.setOutcomeResolver(async (taskId: string) => {
        const task = await this.registry.getTask(taskId);
        return task?.outcomes;
      });

      // Start Telegram callback poller for interactive approval buttons
      this.startTelegramApprovalPoller();
    } else if (this.notificationRouter && this.hasTelegramGatewayEnabled()) {
      // Start Telegram poller even without approval gates when gateway inbound is enabled
      this.startTelegramApprovalPoller();
    }

    // Start WhatsApp bridge if configured
    if (this.notificationRouter && this.hasWhatsAppConfigured()) {
      this.startWhatsAppBridge();
    }

    this.startWebhookGateways();
    this.startWaBusiness();
    this.startSlack();

    // Initialize escalation manager if configured
    if (this.config.settings.escalationPolicy) {
      this.escalationMgr = new EscalationManager(ctx, this.approvalMgr);
      this.escalationMgr.init();
    }

    // Initialize SLA monitor if configured
    if (this.config.settings.sla) {
      this.slaMonitor = new SLAMonitor(ctx, this.config.settings.sla);
      // Wire notification router so SLA channels (warningChannels/violationChannels) work
      if (this.notificationRouter) {
        this.slaMonitor.setNotificationRouter(this.notificationRouter);
      }
      this.slaMonitor.init();
    }

    // Initialize quality controller (always available — zero-cost when unused)
    this.qualityController = new QualityController(ctx);
    // Wire notification router so per-gate and per-checkpoint notifyChannels work
    if (this.notificationRouter) {
      this.qualityController.setNotificationRouter(this.notificationRouter);
      this.missionExec.setNotificationRouter(this.notificationRouter);
    }
    this.qualityController.init();
    this.missionExec.setQualityController(this.qualityController);

    // Initialize scheduler (always available — zero cost when no schedules exist)
    if (this.config.settings.enableScheduler !== false) {
      this.scheduler = new Scheduler(ctx);
      this.scheduler.setExecutor((missionId) => this.runScheduledMission(missionId));
      this.scheduler.init();
    }

    // Build the shared action executor (used by notification rules and task watchers)
    const actionExecutor = this.buildActionExecutor(ctx);

    // Wire action executor to notification router
    if (this.notificationRouter) {
      this.notificationRouter.setActionExecutor(actionExecutor);
    }

    // Initialize task watcher manager (always available — zero cost when no watchers)
    this.watcherMgr = new TaskWatcherManager(this, {
      store: this.getTaskWatcherStore(),
      leases: this.getLeaseStore(),
      taskStatus: async (taskId) => (await this.registry.getTask(taskId))?.status,
      log: (level, message) => this.emit("log", { level, message }),
    });
    this.watcherMgr.setActionExecutor(actionExecutor);
    this.watcherMgr.start();

    this.conversationCheckMgr = new ConversationCheckManager(this.getConversationCheckStore(), (level, message) => this.emit("log", { level, message }), undefined, {
      leases: this.getLeaseStore(),
      sessionExists: async (sessionId) => !!(await this.sessionStore.getSession(sessionId)),
    });
    this.conversationCheckMgr.setDelivery((check, text) => this.deliverCheckReport(check, text));
    if (this.conversationCheckRunner) this.conversationCheckMgr.setRunner(this.conversationCheckRunner);
    this.conversationCheckMgr.start();

    this.learningMgr = new LearningManager({
      getAgents: () => this.getAgents(),
      sessions: this.sessionStore,
      memory: this.memoryStore,
      store: new FileLearningStore(this.polpoDir),
      skills: this.learningSkillPort(),
      createReviewSession: (agent) => this.sessionStore.create(`Learning: ${agent}`, agent, { scope: `learning:${agent}` }),
      emit: (event, payload) => this.emit(event, payload),
      log: (level, message) => this.emit("log", { level, message }),
    });
    if (this.learningRunner) this.learningMgr.setRunner(this.learningRunner);
    this.on("message:added", ({ sessionId }) => { void this.learningMgr?.onMessageAdded(sessionId); });

    this.driveMgr = new DriveManager({
      getAgents: () => this.getAgents(),
      sessions: this.sessionStore,
      rooms: this.getRoomStore(),
      inRoom: (agent, room) => room.agents?.includes(agent) || [...this.channelGateways.entries()].some(([key, gateway]) =>
        this.config?.settings.notifications?.channels?.[key]?.gateway?.agent === agent && gateway.isIn(room.id)),
      checks: this.conversationCheckMgr,
      tasks: async (agent) => (await this.registry.getAllTasks())
        .filter((t) => t.assignTo === agent && !isTerminalTaskStatus(t.status))
        .map((t) => ({ id: t.id, title: t.title, status: t.status, ...(t.group ? { group: t.group } : {}) })),
      store: new FileDriveStore(this.polpoDir),
      createReflectionSession: (agent) => this.sessionStore.create(`Reflection: ${agent}`, agent, { scope: `reflection:${agent}` }),
      emit: (event, payload) => this.emit(event, payload),
      log: (level, message) => this.emit("log", { level, message }),
    });
    if (this.reflectionRunner) this.driveMgr.setRunner(this.reflectionRunner);
    this.driveMgr.start();

    if (supportsBackgroundWaits(this.taskControlStore)) {
      this.backgroundWaitMgr = new BackgroundWaitManager(this, this.registry, this.taskControlStore);
      await this.backgroundWaitMgr.start();
      if (this.backgroundWaitContinuation) {
        this.backgroundWaitMgr.setContinuation(this.backgroundWaitContinuation);
      }
    }

    // Build the deadlock resolver port (wraps the shell's deadlock-resolver module)
    const deadlockResolver: DeadlockResolverPort = {
      isResolving,
      analyzeBlockedTasks,
      resolveDeadlock: (analysis, facade: DeadlockFacade) =>
        resolveDeadlock(analysis as ReturnType<typeof analyzeBlockedTasks>, this),
    };

    // Create the pure orchestration engine
    this.engine = new OrchestratorEngine({
      ctx,
      taskManager: this.taskMgr,
      agentManager: this.agentMgr,
      missionExecutor: this.missionExec,
      taskRunner: this.runner,
      assessmentOrchestrator: this.assessor,
      approvalManager: this.approvalMgr,
      scheduler: this.scheduler,
      slaMonitor: this.slaMonitor,
      qualityController: this.qualityController,
      escalationManager: this.escalationMgr,
      deadlockResolver,
    });
  }

  /**
   * Build the action executor callback — handles create_task, execute_mission,
   * run_script, send_notification actions triggered by notification rules
   * or task watchers.
   */
  private buildActionExecutor(ctx: OrchestratorContext): (action: NotificationAction) => Promise<string> {
    return async (action: NotificationAction): Promise<string> => {
      switch (action.type) {
        case "create_task": {
          const task = await this.addTask({
            title: action.title,
            description: action.description,
            assignTo: action.assignTo,
            expectations: action.expectations,
          });
          return `Task created: [${task.id}] "${task.title}" → ${task.assignTo}`;
        }
        case "execute_mission": {
          const mission = await this.registry.getMission?.(action.missionId);
          if (!mission) throw new Error(`Mission "${action.missionId}" not found`);
          const result = await this.missionExec.executeMission(action.missionId);
          return `Mission "${mission.name}" executed: ${result.tasks.length} tasks created`;
        }
        case "run_script": {
          const { execSync } = await import("node:child_process");
          const timeout = action.timeoutMs ?? 30_000;
          const result = execSync(action.command, {
            cwd: ctx.agentWorkDir,
            timeout,
            stdio: ["ignore", "pipe", "pipe"],
            maxBuffer: 5 * 1024 * 1024,
          });
          return `Script completed: ${result.toString().trim().slice(0, 200)}`;
        }
        case "send_notification": {
          if (!this.notificationRouter) throw new Error("Notification router not available");
          const result = await this.notificationRouter.sendDirect({
            channel: action.channel,
            title: action.title,
            body: action.body,
            severity: action.severity,
          });
          return `Notification sent: ${result.id}`;
        }
        default:
          throw new Error(`Unknown action type: ${(action as { type: string }).type}`);
      }
    };
  }

  /**
   * Initialize for interactive mode.
   * Creates .polpo dir and a minimal config from provided team info.
   */
  async initInteractive(project: string, teams: Team | Team[]): Promise<void> {
    const teamsArray = Array.isArray(teams) ? teams : [teams];
    if (!existsSync(this.polpoDir)) {
      mkdirSync(this.polpoDir, { recursive: true });
    }

    // Load .polpo/.env so ${VAR} references resolve correctly
    loadEnvFile(this.polpoDir);

    // Load persistent config if available
    const polpoConfig = loadPolpoConfig(this.polpoDir);
    const settings = polpoConfig?.settings ?? { maxRetries: 2, workDir: ".", logLevel: "normal" as const };

    const storageBackend = settings.storage as "file" | "sqlite" | "postgres" | undefined;
    const dbUrl = (settings as any).databaseUrl ?? process.env.DATABASE_URL;
    const stores = this.injectedStore
      ? {
          task: this.injectedStore,
          run: this.injectedRunStore!,
          taskControlStore: this.injectedTaskControlStore ?? new FileTaskControlStore(this.polpoDir),
        }
      : await this.createStores(storageBackend, dbUrl);
    this.registry = this.withTaskTransitionEvents(stores.task);
    this.runStore = stores.run;
    this.taskControlStore = stores.taskControlStore;

    await this.maybeAutoMigrateToSqlite();

    // Use Drizzle-provided stores when available, otherwise fall back to file-based
    if ("logStore" in stores && stores.logStore) {
      this.logStore = stores.logStore;
      await this.logStore.startSession();
      this.setLogSink(this.logStore);
    } else {
      await this.initLogStore();
    }
    this.scheduleLogRetention();
    if ("sessionStore" in stores && stores.sessionStore) {
      this.sessionStore = stores.sessionStore;
    } else {
      await this.initSessionStore();
    }
    this.codingSessionStore = (this.drizzleStores?.codingSessionStore as CodingSessionStore | undefined)
      ?? new FileCodingSessionStore(this.polpoDir);
    this.memoryStore = ("memoryStore" in stores && stores.memoryStore)
      ? stores.memoryStore
      : new FileMemoryStore(this.polpoDir);

    // Team & Agent stores — Drizzle when available, otherwise file-based
    this.teamStore = this.drizzleStores?.teamStore ?? new FileTeamStore(this.polpoDir);
    this.agentStore = this.drizzleStores?.agentStore ?? new FileAgentStore(this.polpoDir);
    this.initAgentVersioning();

    // Populate stores with the teams passed to initInteractive
    // (this is project creation, not migration — teams come from the caller)
    await this.populateStores(teamsArray);

    this.config = {
      version: "1",
      project: polpoConfig?.project ?? project,
      teams: [], // populated by syncConfigCache() from stores
      tasks: [],
      settings,
      providers: polpoConfig?.providers
        ? parseProviders(polpoConfig.providers as Record<string, unknown>)
        : undefined,
    };

    // Apply provider overrides and allowlist
    if (this.config.providers) {
      setProviderOverrides(this.config.providers);
    }
    if (this.config.settings.modelAllowlist) {
      setModelAllowlist(this.config.settings.modelAllowlist);
    }

    await this.initManagers();

    // Sync config.teams from stores (authoritative source — agents.json / teams.json)
    await this.agentMgr.syncConfigCache();
    // the team's agents start at 1.0.0 in production
    await this.migrateAgentVersions();

    this.initVaultStore();
    await refreshCustomProviderSecretStatus();
    await initApplicationSecrets(this.vaultStore).catch(() => undefined);
    this.playbookStore = this.withPlaybookEvents(this.drizzleStores?.playbookStore ?? new FilePlaybookStore(this.workDir, this.polpoDir));
    this.interactive = true;
    await this.registry.setState({
      project,
      teams: this.config.teams,
      startedAt: new Date().toISOString(),
    });

    // Recover any tasks left in limbo from a previous crash
    const recovered = await this.runner.recoverOrphanedTasks();
    if (recovered > 0) {
      this.emit("log", { level: "warn", message: `Recovered ${recovered} orphaned task(s) from previous session` });
    }

    // Watch polpo.json for changes and auto-reload
    this.startConfigWatcher();
  }

  /**
   * Watch `.polpo/polpo.json` for changes and auto-reload the config.
   * Uses a 500ms debounce to avoid reloading multiple times on rapid saves.
   */
  private startConfigWatcher(): void {
    const configPath = join(this.polpoDir, "polpo.json");
    if (!existsSync(configPath)) return;
    this.loadedConfigText ??= readConfigText(configPath);

    try {
      this.configWatcher = watch(configPath, () => {
        // Debounce: wait 500ms after the last change event
        if (this.configReloadTimer) clearTimeout(this.configReloadTimer);
        this.configReloadTimer = setTimeout(() => {
          // A save through the API already reloaded (and announced) this content: reloading it
          // again would restart every subsystem and send the dashboards a second config:reloaded.
          if (readConfigText(configPath) === this.loadedConfigText) return;
          this.emit("log", { level: "info", message: "[watch] polpo.json changed on disk — auto-reloading config" });
          this.reloadConfig().catch(() => {});
        }, 500);
      });
      // Without a listener an FSWatcher error is an uncaught exception that kills the process.
      // Windows emits EPERM when the watched file or its folder is deleted or moved.
      this.configWatcher.on("error", (err) => {
        this.configWatcher?.close();
        this.configWatcher = undefined;
        this.emit("log", { level: "warn", message: `[watch] Stopped watching polpo.json: ${err.message}` });
      });

      this.emit("log", { level: "info", message: "[watch] Watching polpo.json for changes" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit("log", { level: "warn", message: `[watch] Failed to watch polpo.json: ${msg}` });
    }
  }

  // ── Task Management (delegates to OrchestratorEngine → TaskManager) ──

  async addTask(opts: {
    title: string; description: string; assignTo: string;
    expectations?: TaskExpectation[]; expectedOutcomes?: ExpectedOutcome[];
    dependsOn?: string[]; group?: string; maxDuration?: number; retryPolicy?: RetryPolicy;
    notifications?: ScopedNotificationRules; sideEffects?: boolean; draft?: boolean; maxRetries?: number;
    /** Narrowing of the run's tools (validated: it may only narrow what the agent has). */
    toolScope?: unknown;
    /** The member (email) who started it, when known (a CLI engine on a personal sign-in checks it). */
    requestedBy?: string;
    /** A published version of the assignee (absent: production); \`assignTo: "name@1.2.0"\` sets it too. */
    agentVersion?: string;
    /** What started it when not a person: a trigger's delivery. */
    origin?: WorkOrigin;
    /**
     * The task level of the sandbox cascade, above all `computer`: one of the agent's computers
     * ("host" included) or "ephemeral". TaskComputerError when the agent may not use it.
     */
    sandbox?: SandboxSettings | null;
    /**
     * Reasoning effort and/or model for its runs, on top of the agent's engine settings (absent:
     * the agent's). TaskEngineOverrideError when the agent's engine does not accept it.
     */
    engineOverride?: TaskEngineOverride | null;
    /** The task level of the outputs cascade ("bucket" | "local"); absent: inherit (its mission, agent, instance). */
    outputStorage?: OutputStorageChoice | null;
    /** A run for a user of an app (agent endpoint): isolated (task-user-context.ts). Server only. */
    userContext?: import("@polpo-ai/core/task-user-context").TaskUserContext;
  }): Promise<Task> {
    const { toolScope, ...given } = opts;
    // the member this work is for: given, or the person whose call (dashboard, API, Polpo's chat) created it
    const member = given.requestedBy ?? originMember();
    const rest = { ...given, ...(member ? { requestedBy: member } : {}) };
    if (toolScope === undefined || toolScope === null) return this.engine.addTask(rest);
    const scope = await requireTaskToolScope(this.toolScopeHost(), parseAgentRef(opts.assignTo).name, toolScope, { live: true });
    return this.engine.addTask({ ...rest, ...(scope ? { toolScope: scope } : {}) });
  }

  /** What a tool scope check needs: the agents, the connectors and their tools. */
  toolScopeHost(): TaskToolScopeCheckHost {
    return {
      agents: () => this.getAgents(),
      connectors: () => connectorManagerFor(this).store.list(),
      listConnectorTools: async (id) => (await connectorManagerFor(this).listTools(id)).map((t) => t.name),
    };
  }

  /**
   * Set or clear (null) a task's tool scope. Validated against its agent: it may only narrow
   * what the agent has (TaskToolScopeError otherwise). A running task keeps its current run.
   */
  async updateTaskToolScope(taskId: string, value: unknown): Promise<Task> {
    const task = await this.getStore().getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const scope = value === null || value === undefined
      ? undefined
      : await requireTaskToolScope(this.toolScopeHost(), task.assignTo, value, { live: true });
    return this.getStore().updateTask(taskId, { toolScope: scope });
  }

  /**
   * What of a task's tool scope its agent no longer has (a connector removed or no longer granted,
   * a tool renamed or deselected on the agent): shown as stale. Empty without a scope.
   */
  async taskToolScopeStale(task: Pick<Task, "assignTo" | "toolScope">): Promise<string[]> {
    if (!task.toolScope) return [];
    try {
      return (await checkTaskToolScope(this.toolScopeHost(), task.assignTo, task.toolScope)).problems;
    } catch {
      return [];
    }
  }

  /**
   * Set or clear (null) a task's sandbox (above all the computer it runs on). Validated against
   * its agent (TaskComputerError). A running task keeps its current run; the next one uses it.
   */
  async updateTaskSandbox(taskId: string, value: unknown): Promise<Task> {
    const task = await this.getStore().getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const agent = (await this.getAgents()).find((a) => a.name === task.assignTo);
    const sandbox = value === null || value === undefined ? undefined : requireTaskSandbox(agent, value, task.assignTo);
    return this.getStore().updateTask(taskId, { sandbox });
  }

  /**
   * Set or clear (null) a task's engine override (reasoning effort and/or model). Validated against
   * the engine of the agent config its runs resolve (TaskEngineOverrideError). A running task keeps
   * its current run; the next one (retry, fix, continuation) uses it.
   */
  async updateTaskEngineOverride(taskId: string, value: unknown): Promise<Task> {
    return this.engine.updateTaskEngineOverride(taskId, value);
  }

  private gatewayBudgetSource: ((g: ModelGateway) => Promise<GatewayBudgetStatus | undefined>) | undefined;

  /** Where gateway budgets get this month's spend (the server's cost service); default: the tasks' recorded runs. */
  setGatewayBudgetSource(fn: ((g: ModelGateway) => Promise<GatewayBudgetStatus | undefined>) | undefined): void {
    this.gatewayBudgetSource = fn;
  }

  private subscriptionGateSource: NonNullable<OrchestratorContext["subscriptionGate"]> | undefined;

  /** How a paused task's autoResume check is verified (the server's usage service); absent: it resumes at its time. */
  setAutoResumeCheck(fn: ((check: NonNullable<NonNullable<TaskPause["autoResume"]>["check"]>, task: Task) => Promise<AutoResumeVerdict>) | undefined): void {
    this.autoResumeCheck = fn;
  }

  /** When the next paused task resumes by itself (ISO), if one does. */
  nextAutoResumeAt(): string | undefined {
    const at = this.autoResume?.nextDueAt;
    return at === undefined ? undefined : new Date(at).toISOString();
  }

  /**
   * Set (an ISO time) or clear (null) a paused task's automatic resume. A pause with a usage check
   * keeps it (only its time moves); without one, the task resumes at that time.
   */
  async setTaskAutoResume(taskId: string, at: string | null, by?: string): Promise<Task> {
    const task = await this.registry.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status !== "paused" || !task.pause) throw new Error(`Task ${taskId} is not paused (status: ${task.status})`);
    let pause: TaskPause;
    if (at === null) {
      const { autoResume: _drop, ...rest } = task.pause;
      pause = rest as TaskPause;
    } else {
      const ms = Date.parse(at);
      if (!Number.isFinite(ms)) throw new Error(`"${at}" is not a date and time (ISO)`);
      if (ms > Date.now() + 366 * 86_400_000) throw new Error("An automatic resume is at most a year away");
      const who = by ?? actingAs();
      const check = task.pause.autoResume?.check ?? (task.pause.usage ? { kind: "usage" as const, account: task.pause.usage.account, window: task.pause.usage.window, threshold: task.pause.usage.threshold } : undefined);
      pause = { ...task.pause, autoResume: { at: new Date(ms).toISOString(), ...(check ? { check } : {}), ...(who ? { setBy: who } : {}) } };
    }
    await this.registry.updateTask(taskId, { pause });
    await this.autoResume?.refresh();
    return (await this.registry.getTask(taskId))!;
  }

  /** The subscription usage gate (the server's usage service): before a task's run on a subscription account. */
  setSubscriptionGate(fn: NonNullable<OrchestratorContext["subscriptionGate"]> | undefined): void {
    this.subscriptionGateSource = fn;
  }

  private detectedCache: { at: number; list: DetectedProviderInput[] } | undefined;

  /** The providers this server detects (env keys, OAuth sign-ins), cached briefly: the engine catalog's derived gateways. */
  detectedProvidersCached(): DetectedProviderInput[] {
    const now = Date.now();
    if (!this.detectedCache || now - this.detectedCache.at > 30_000) {
      let list: DetectedProviderInput[] = [];
      try { list = detectProviders().map((d) => ({ name: d.name, source: d.source, ...(d.envVar ? { envVar: d.envVar } : {}) })); } catch { /* none */ }
      this.detectedCache = { at: now, list };
    }
    return this.detectedCache.list;
  }

  /** Forget the detected providers (a key or sign-in was added or removed). */
  invalidateDetectedProviders(): void { this.detectedCache = undefined; }

  /** The instance's gateways and engine profiles (settings + derived from today's configuration). */
  async engineCatalog(agent?: AgentConfig): Promise<EngineCatalog> {
    return buildEngineCatalog({
      settings: this.config.settings as never,
      providers: this.config.providers as never,
      agents: await (async () => {
        const all = await this.getAgents().catch(() => [] as AgentConfig[]);
        return agent ? [...all.filter((a) => a.name !== agent.name), agent] : all;
      })(),
    }, { detected: this.detectedProvidersCached() });
  }

  /**
   * Reject a mission document whose engine profiles (engineProfile, agentEngineProfiles) or whose
   * tasks' profiles are unknown or cannot run.
   */
  private async checkMissionEngineProfiles(data: string | undefined): Promise<void> {
    if (!data) return;
    let doc: { engineProfile?: unknown; agentEngineProfiles?: unknown };
    try { doc = JSON.parse(data); } catch { return; }
    const sels: Array<[string, unknown]> = [];
    if (doc?.engineProfile !== undefined && doc.engineProfile !== null) sels.push(["engineProfile", doc.engineProfile]);
    if (doc?.agentEngineProfiles && typeof doc.agentEngineProfiles === "object") {
      for (const [a, v] of Object.entries(doc.agentEngineProfiles as Record<string, unknown>)) sels.push([`agentEngineProfiles.${a}`, v]);
    }
    if (!sels.length) return;
    const catalog = await this.engineCatalog();
    const problems: string[] = [];
    for (const [where, v] of sels) {
      let sel;
      try { sel = parseEngineSelection(v, where); } catch (err) { problems.push((err as Error).message); continue; }
      if (sel?.profile) {
        const p = engineProfileProblem(catalog, sel.profile);
        if (p) problems.push(`${where} "${sel.profile}": ${p}`);
      }
      if (sel?.gateway && !catalog.gateways.some((g) => g.id === sel!.gateway)) problems.push(`${where}.gateway "${sel.gateway}": unknown gateway`);
    }
    if (problems.length) throw new TaskEngineOverrideError(problems.join("; "));
  }

  /**
   * Reject a mission document whose tasks carry an engine override their agent's engine does not
   * accept (the effort enum, a model id that engine takes). A playbook's {{param}} placeholders are
   * already filled in here; an empty value or "inherit" means the agent's own.
   */
  private async checkMissionEngineOverrides(data: string | undefined): Promise<void> {
    if (!data) return;
    let doc: { tasks?: Array<{ title?: string; assignTo?: string; engineOverride?: unknown }>; team?: Array<{ name?: string; engine?: unknown }> };
    try { doc = JSON.parse(data); } catch { return; }
    const tasks = Array.isArray(doc?.tasks) ? doc.tasks : [];
    if (!tasks.some((t) => t?.engineOverride !== undefined && t?.engineOverride !== null)) return;
    const agents = await this.getAgents();
    const catalog = tasks.some((t) => (t?.engineOverride as { profile?: unknown; run?: { profile?: unknown } } | undefined)?.profile || (t?.engineOverride as { run?: { profile?: unknown } } | undefined)?.run?.profile)
      ? await this.engineCatalog() : undefined;
    // a mission's own volatile team (created when it runs) counts too
    const team = Array.isArray(doc.team) ? doc.team.filter((a) => a && typeof a.name === "string") as Array<{ name: string; engine?: unknown }> : [];
    const problems: string[] = [];
    for (const t of tasks) {
      if (t?.engineOverride === undefined || t.engineOverride === null) continue;
      // a task without assignTo goes to the first agent (see executeMission)
      const ref: { name: string; ref?: string } = t.assignTo ? parseAgentRef(t.assignTo) : { name: agents[0]?.name ?? "" };
      let agent: AgentConfig | { name: string; engine?: unknown } | undefined = team.find((a) => a.name === ref.name);
      if (!agent) agent = (await this.agentVersions?.resolve(ref.name, ref.ref).catch(() => undefined))?.agent ?? agents.find((a) => a.name === ref.name);
      const p = taskEngineOverrideProblem(agent, t.engineOverride, {
        agentName: ref.name, missingProviderKeys: (specs) => validateProviderKeys(specs),
        ...(catalog ? { profileProblem: (id: string) => engineProfileProblem(catalog, id) } : {}),
      });
      if (p) problems.push(`task "${t.title ?? "?"}": ${p}`);
    }
    if (problems.length) throw new TaskEngineOverrideError(problems.join("; "));
  }

  /** Reject a mission document whose tasks name a computer their agent may not use. */
  private async checkMissionComputers(data: string | undefined): Promise<void> {
    if (!data) return;
    let doc: { tasks?: Array<{ title?: string; assignTo?: string; sandbox?: { computer?: unknown } }> };
    try { doc = JSON.parse(data); } catch { return; }
    const tasks = Array.isArray(doc?.tasks) ? doc.tasks : [];
    if (!tasks.some((t) => t?.sandbox?.computer)) return;
    const agents = await this.getAgents();
    const problems: string[] = [];
    for (const t of tasks) {
      if (!t?.sandbox?.computer) continue;
      // a task without assignTo goes to the first agent (see executeMission)
      const agentName = t.assignTo ? parseAgentRef(t.assignTo).name : agents[0]?.name;
      const p = taskComputerProblem(agents.find((a) => a.name === agentName), t.sandbox.computer, agentName);
      if (p) problems.push(`task "${t.title ?? "?"}": ${p}`);
    }
    if (problems.length) throw new TaskComputerError(problems.join("; "));
  }

  /** Reject a mission document whose tasks' tool scopes ask for more than their agents have. */
  private async checkMissionToolScopes(data: string | undefined): Promise<void> {
    if (!data) return;
    let doc: { tasks?: Array<{ title?: string; assignTo?: string; toolScope?: unknown }> };
    try { doc = JSON.parse(data); } catch { return; }
    const problems: string[] = [];
    const missingGrants: NonNullable<Awaited<ReturnType<typeof checkTaskToolScope>>["missingGrants"]> = [];
    for (const t of Array.isArray(doc?.tasks) ? doc.tasks : []) {
      if (t?.toolScope === undefined || t.toolScope === null) continue;
      const r = await checkTaskToolScope(this.toolScopeHost(), t.assignTo, t.toolScope);
      problems.push(...r.problems.map((p) => `task "${t.title ?? "?"}": ${p}`));
      for (const g of r.missingGrants ?? []) if (!missingGrants.some((m) => m.agent === g.agent && m.id === g.id)) missingGrants.push(g);
    }
    if (problems.length) throw new TaskToolScopeError(problems, missingGrants);
  }
  async updateTaskDescription(taskId: string, description: string): Promise<void> { return this.engine.updateTaskDescription(taskId, description); }
  async updateTaskAssignment(taskId: string, agentName: string): Promise<void> { return this.engine.updateTaskAssignment(taskId, agentName); }
  async updateTaskExpectations(taskId: string, expectations: TaskExpectation[]): Promise<void> { return this.engine.updateTaskExpectations(taskId, expectations); }
  async retryTask(taskId: string): Promise<void> { return this.engine.retryTask(taskId); }
  /** Start a draft task (pending): a finished mission of it is reopened, a cancelled one refuses it. */
  async startDraftTask(taskId: string): Promise<Task> { return this.engine.startDraftTask(taskId); }
  async sendDirection(
    taskId: string,
    message: string,
    opts?: { mode?: "auto" | "steer" | "follow_up" | "continue"; confirmSideEffects?: boolean },
  ) { return this.engine.sendDirection(taskId, message, opts); }
  async listDirections(taskId: string) { return this.engine.listDirections(taskId); }
  async createBackgroundWait(input: { taskId: string; sessionId: string; targetStatus?: string }) {
    if (!this.backgroundWaitMgr) throw new Error("Background waits are not initialized");
    return this.backgroundWaitMgr.create(input);
  }
  async listBackgroundWaits(sessionId?: string) {
    if (!this.backgroundWaitMgr) return [];
    return this.backgroundWaitMgr.list(sessionId);
  }
  async cancelBackgroundWait(id: string): Promise<boolean> {
    return (await this.backgroundWaitMgr?.cancel(id)) ?? false;
  }
  reassessTask(taskId: string): Promise<void> { return this.engine.reassessTask(taskId); }
  /**
   * External agents (agent.engine "external"): an outside worker lists, claims, heartbeats,
   * completes or releases their tasks (@polpo-ai/core external-agents.ts). The run it reports is
   * recorded like an internal one; the completion goes through the usual assessment.
   */
  getExternalWork(): ExternalWorkManager {
    if (!this.externalPricesLoading) {
      // the pay-as-you-go equivalent of a run that reports none: its tokens at the model's list price
      this.externalPricesLoading = listPriceOf().then((fn) => this.engine.setExternalListPrice((model) => fn(model))).catch(() => undefined);
    }
    return this.engine.external;
  }
  private externalPricesLoading?: Promise<void>;
  /** Why a pending task cannot start yet, as the scheduler decides it (undefined: ready). */
  taskWaitingFor(task: Task): Promise<string | undefined> { return this.engine.taskWaitingFor(task); }
  /**
   * Stop a task for good: its run is stopped and it is cancelled (not failed), recorded with who
   * (the person acting, or Polpo) and the optional reason. Retry runs it again. Its waiting
   * dependents are cancelled with it (listed in `cascaded`) unless `cascade: false`: then they stay
   * pending (`waiting`) until it is retried and done, or their dependsOn is pointed elsewhere.
   */
  async killTask(taskId: string, opts: { by?: string; reason?: string; cascade?: boolean } = {}): Promise<TaskKillResult | false> {
    const before = await this.registry.getTask(taskId).catch(() => undefined);
    // read now: stores may hand out live objects the kill changes
    const takeover = before?.status === "paused" ? before.pause?.takeover : undefined;
    const by = opts.by ?? actingAs();
    const killed = await this.engine.killTask(taskId, { ...(by ? { by } : {}), ...(opts.reason ? { reason: opts.reason } : {}), ...(opts.cascade === false ? { cascade: false } : {}) });
    // a task paused for a blocking takeover: nobody waits for that request any more
    if (takeover) await this.closeParkedTakeover(takeover.requestId);
    return killed;
  }
  /** Cancel a parked (hard) takeover request whose task was resumed or stopped by someone. */
  private async closeParkedTakeover(requestId: string): Promise<void> {
    try {
      await this.computerTakeover?.close(requestId, "cancelled", { parked: true });
    } catch (err) {
      this.emit("log", { level: "warn", message: `[computers] takeover request ${requestId} could not be closed: ${(err as Error).message}` });
    }
  }
  /**
   * Pause a task (pending, assigned or in progress): not scheduled until resumed; a running one's
   * run stops and is continued on resume. `by` defaults to who is acting (the request's member,
   * or Polpo for its own tools).
   */
  async pauseTask(taskId: string, opts: { reason?: string; by?: string; takeover?: { requestId: string; computerId: string }; usage?: TaskPause["usage"]; autoResume?: TaskPause["autoResume"] } = {}): Promise<Task> {
    return this.engine.pauseTask(taskId, { ...opts, ...(opts.by ?? actingAs() ? { by: opts.by ?? actingAs() } : {}) });
  }
  /**
   * Resume a paused task (pending again; its stopped run continues, told `message`). A task paused
   * for a blocking takeover that is still open: the request is cancelled and the agent told nobody
   * completed it (when the person completes it, the takeover service resumes the task itself).
   */
  async resumeTask(taskId: string, opts: { message?: string; by?: string } = {}) {
    const by = opts.by ?? actingAs();
    const task = await this.registry.getTask(taskId);
    const takeover = task?.status === "paused" ? task.pause?.takeover : undefined;
    const request = takeover ? this.computerTakeover?.store.request(takeover.requestId) : undefined;
    const stillOpen = !!request && (request.status === "pending" || request.status === "in_control");
    let message = opts.message;
    if (stillOpen) {
      message = [
        `Nobody completed the takeover you asked for on computer ${request!.computerId} ("${request!.reason}")${by ? `: ${by} resumed your task anyway` : ""}. `
          + "The request is closed. Look at the page again (browser_snapshot): if you are still blocked, ask again (request_computer_takeover) or report clearly what is blocked.",
        opts.message?.trim() ? opts.message.trim() : "",
      ].filter(Boolean).join("\n\n");
    }
    const resumed = await this.engine.resumeTask(taskId, { ...(message ? { message } : {}), ...(by ? { by } : {}) });
    if (stillOpen) await this.closeParkedTakeover(request!.id);
    return resumed;
  }
  /**
   * After a broken computer was recovered: the tasks Polpo paused because it broke (pause.computer)
   * are resumed (a fresh run each: nothing of theirs ran). Returns their ids.
   */
  async resumeTasksPausedForComputer(computerId: string): Promise<string[]> {
    const tasks = await this.registry.getAllTasks();
    const out: string[] = [];
    for (const t of tasks) {
      if (t.status !== "paused" || t.pause?.computer?.id !== computerId) continue;
      try {
        await this.resumeTask(t.id, { by: "Polpo", message: `Computer "${computerId}" was recovered (a new machine from its image): its local disk and memory state from before are gone, its volumes are kept.` });
        out.push(t.id);
      } catch (err) {
        this.emit("log", { level: "warn", message: `[computers] task ${t.id} could not be resumed after "${computerId}" was recovered: ${(err as Error).message}` });
      }
    }
    return out;
  }
  /**
   * After a disabled engine profile was enabled again: the tasks Polpo paused because their cascade
   * named it (pause.engineProfile) are resumed (a fresh run each: none of theirs started). Their ids.
   */
  async resumeTasksPausedForEngineProfile(profileId: string): Promise<string[]> {
    const tasks = await this.registry.getAllTasks();
    const out: string[] = [];
    for (const t of tasks) {
      if (t.status !== "paused" || t.pause?.engineProfile?.id !== profileId) continue;
      try {
        await this.resumeTask(t.id, { by: "Polpo", message: `Engine profile "${profileId}" was enabled again.` });
        out.push(t.id);
      } catch (err) {
        this.emit("log", { level: "warn", message: `[engines] task ${t.id} could not be resumed after profile "${profileId}" was enabled: ${(err as Error).message}` });
      }
    }
    return out;
  }
  async deleteTask(taskId: string): Promise<boolean> { return this.engine.deleteTask(taskId); }
  /** Abort a mission group: its unfinished tasks are cancelled (not failed), its mission cancelled. */
  async abortGroup(group: string, missionId?: string, opts: { by?: string; reason?: string } = {}): Promise<number> {
    const by = opts.by ?? actingAs();
    return this.engine.abortGroup(group, missionId, { ...(by ? { by } : {}), ...(opts.reason ? { reason: opts.reason } : {}) });
  }
  async clearTasks(filter: (task: Task) => boolean): Promise<number> { return this.engine.clearTasks(filter); }
  async forceFailTask(taskId: string, reason?: string): Promise<void> { return this.engine.forceFailTask(taskId, reason); }

  // ── Approval Management (delegates to OrchestratorEngine) ──

  /** Approve a request; for an action: the answer (once, always, edit with the edited arguments). */
  async approveRequest(requestId: string, resolvedBy?: string, note?: string, resolution?: { answer: import("@polpo-ai/core").ApprovalAnswer; editedArgs?: unknown }): Promise<ApprovalRequest | null> {
    return this.engine.approveRequest(requestId, resolvedBy, note, resolution);
  }
  async rejectRequest(requestId: string, feedback: string, resolvedBy?: string, resolution?: { answer: "revise" | "no" }): Promise<ApprovalRequest | null> {
    return this.engine.rejectRequest(requestId, feedback, resolvedBy, resolution);
  }
  /** A human approval asked by the system itself (no configured gate), e.g. a hosted MCP server's approval tool call. */
  async requestHumanApproval(opts: Parameters<NonNullable<typeof this.approvalMgr>["requestHumanApproval"]>[0]): Promise<ApprovalRequest | null> {
    return (await this.approvalMgr?.requestHumanApproval(opts)) ?? null;
  }
  /** Take back an agent's action or plan nobody has to answer any more. */
  async withdrawApproval(requestId: string, opts?: { reason?: string; by?: string; replacedBy?: string }): Promise<ApprovalRequest | null> {
    return (await this.approvalMgr?.withdraw(requestId, opts)) ?? null;
  }
  async canRejectRequest(requestId: string): Promise<{ allowed: boolean; rejectionCount: number; maxRejections: number }> {
    return this.engine.canRejectRequest(requestId);
  }
  async getPendingApprovals(): Promise<ApprovalRequest[]> {
    return this.engine.getPendingApprovals();
  }
  async getAllApprovals(status?: ApprovalStatus): Promise<ApprovalRequest[]> {
    return this.engine.getAllApprovals(status);
  }
  /** Browser notifications for what waits for a person (src/notifications/browser.ts). */
  private startBrowserNotifier(store?: import("../core/notification-store.js").NotificationStore): void {
    this.browserNotifier?.dispose();
    this.browserNotifier = new BrowserNotifier({
      emitter: this as unknown as ConstructorParameters<typeof BrowserNotifier>[0]["emitter"],
      polpoDir: this.polpoDir,
      settings: () => this.config?.settings?.browserNotifications,
      notifications: () => this.config?.settings?.notifications,
      names: (data) => this.notificationNames(data),
      approval: (id) => this.getApprovalRequest(id),
      store: store ?? new FileNotificationStore(this.polpoDir),
      log: (message) => this.emit("log", { level: "warn", message }),
    });
    this.browserNotifier.start();
  }

  async getApprovalRequest(id: string): Promise<ApprovalRequest | undefined> {
    return this.engine.getApprovalRequest(id);
  }
  /**
   * The names behind an event's ids, for the default notification texts: the task's title and agent
   * (taskId, task.id, an SLA's task, an approval request's task) and the mission's name (missionId,
   * an SLA's mission, the task's mission or group).
   */
  async notificationNames(data: unknown): Promise<{ taskTitle?: string; agentName?: string; missionName?: string } | undefined> {
    if (!data || typeof data !== "object") return undefined;
    const d = data as Record<string, unknown>;
    const id = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    let taskId = id(d.taskId) ?? id((d.task as Record<string, unknown> | undefined)?.id) ?? (d.entityType === "task" ? id(d.entityId) : undefined);
    let missionId = id(d.missionId) ?? (d.entityType === "mission" ? id(d.entityId) : undefined);
    // approval events that carry only the request: its task / mission
    let requestAgent: string | undefined;
    if (id(d.requestId)) {
      const request = await this.getApprovalRequest(id(d.requestId)!).catch(() => undefined);
      requestAgent = request?.origin?.agent;
      if (!taskId && !missionId) {
        taskId = request?.taskId;
        missionId = request?.missionId;
      }
    }
    const task = taskId ? await this.registry.getTask(taskId) : undefined;
    missionId ??= task?.missionId;
    const mission = missionId ? await this.registry.getMission?.(missionId) : undefined;
    // the agent as people know it (identity.displayName), not its technical name
    const agentId = task?.assignTo ?? id(d.agent) ?? id(d.agentName) ?? requestAgent;
    const agent = agentId ? (await this.getAgents().catch(() => [])).find((a) => a.name === agentId) : undefined;
    const names = { taskTitle: task?.title, agentName: agent?.identity?.displayName ?? agentId, missionName: mission?.name ?? task?.group };
    return names.taskTitle || names.agentName || names.missionName ? names : undefined;
  }

  /**
   * What a native push needs besides its text: the app-icon badge (pending approvals plus decision
   * nodes waiting for a person) and, for an approval that asks to pick an option, its options.
   */
  async pushHints(event: string, data: unknown): Promise<{ badge?: number; choices?: Array<{ key: string; label: string; recommended?: boolean }> }> {
    const out: { badge?: number; choices?: Array<{ key: string; label: string; recommended?: boolean }> } = {};
    try {
      const pending = (await this.getPendingApprovals()).length;
      const awaiting = this.getDecisionNodes().filter((n) => n.status === "awaiting").length;
      out.badge = pending + awaiting;
    } catch { /* no badge */ }
    const requestId = data && typeof data === "object" ? (data as { requestId?: unknown }).requestId : undefined;
    if (event === "approval:requested" && typeof requestId === "string") {
      const ctx = await this.getApprovalContext(requestId).catch(() => undefined);
      if (ctx?.decision.kind === "choice") {
        out.choices = ctx.decision.options.map((o) => ({ key: o.key, label: o.label, ...(o.recommended ? { recommended: true } : {}) }));
      }
    }
    return out;
  }

  /**
   * A request with what a person needs to decide it: the live task (or the payload snapshot), its
   * mission and agent, the decision the agent asked for and its outcomes as attachments.
   */
  async getApprovalContext(id: string): Promise<ApprovalContext | undefined> {
    const request = await this.getApprovalRequest(id);
    if (!request) return undefined;
    return buildApprovalContext(request, {
      getTask: (taskId) => this.registry.getTask(taskId),
      getMission: (missionId) => this.getMission(missionId),
      getAgent: async (name) => (await this.getAgents()).find((a) => a.name === name),
      getGate: (gateId) => this.config?.settings.approvalGates?.find((g) => g.id === gateId),
      canReject: (requestId) => this.canRejectRequest(requestId),
    });
  }

  // ── Store Accessors ──

  getStore(): TaskStore { return this.registry; }

  /** Runs before every spawn of a task's run (first run, retry, continuation, fix): e.g. restoring its inputs from the bucket. */
  private runPreparer?: (config: Parameters<Spawner["spawn"]>[0]) => Promise<void>;
  setRunPreparer(fn: ((config: Parameters<Spawner["spawn"]>[0]) => Promise<void>) | undefined): void { this.runPreparer = fn; }
  getRunStore(): RunStore { return this.runStore; }
  /** Why a pending task waits for a free slot (agent, computer or instance cap), as of the last tick. */
  getTaskQueueReason(taskId: string): TaskQueueReason | undefined { return this.engine?.getQueueReason(taskId); }
  /** Every task waiting for a free slot, as of the last tick. */
  getTaskQueueReasons(): ReadonlyMap<string, TaskQueueReason> { return this.engine?.getQueueReasons() ?? new Map(); }
  /** What each computer runs now (task runs and live harness sessions, all agents): its load against maxConcurrentRuns. */
  async getComputerLoads(): Promise<Map<string, ComputerLoad>> {
    if (this.engine) return this.engine.getComputerLoads();
    return computerLoads(await this.runStore.getActiveRuns(), []);
  }
  getTaskControlStore(): TaskControlStore { return this.taskControlStore; }
  getPolpoDir(): string { return this.polpoDir; }
  getMemoryStore(): MemoryStore { return this.memoryStore; }
  getVaultStore(): VaultStore | undefined { return this.vaultStore; }
  getPlaybookStore(): PlaybookStore { return this.playbookStore; }
  getCodingSessionStore(): CodingSessionStore { return this.codingSessionStore; }
  getTeamStore(): TeamStore { return this.teamStore; }
  getAgentStore(): AgentStore { return this.agentStore; }
  /** Agent versions: drafts, published versions, the production pointer, deploy history. */
  getAgentVersioning(): AgentVersioning { return this.agentVersions; }
  /** Drizzle-backed AttachmentStore when storage is sqlite/postgres, undefined for file mode. */
  getAttachmentStore(): import("@polpo-ai/core/attachment-store").AttachmentStore | undefined {
    return this.drizzleStores?.attachmentStore;
  }

  /** Per-session chat prompt queue: database-backed with sqlite/postgres, `.polpo/chat-queue.json` otherwise. */
  getChatQueueStore(): import("@polpo-ai/core/session-store").ChatQueueStore {
    return this.drizzleStores?.chatQueueStore ?? (this.fileChatQueueStore ??= new FileChatQueueStore(this.polpoDir));
  }
  private fileChatQueueStore?: FileChatQueueStore;

  /** Rooms (group conversations of people and agents): database-backed with sqlite/postgres, `.polpo/rooms/` otherwise. */
  getRoomStore(): import("@polpo-ai/core/room-store").RoomStore {
    return this.drizzleStores?.roomStore ?? (this.fileRoomStore ??= new FileRoomStore(this.polpoDir));
  }
  private fileRoomStore?: FileRoomStore;

  /** Recurring chat checks: database-backed with sqlite/postgres, `.polpo/conversation-checks/` otherwise. */
  getConversationCheckStore(): import("@polpo-ai/core").ConversationCheckStore {
    return this.drizzleStores?.conversationCheckStore ?? (this.fileConversationCheckStore ??= new FileConversationCheckStore(this.polpoDir));
  }
  private fileConversationCheckStore?: FileConversationCheckStore;

  /** Schedules' runtime state (paused, next/last run, missed runs): database-backed, `.polpo/schedules/` otherwise. */
  getScheduleStore(): import("@polpo-ai/core").ScheduleStore {
    return this.drizzleStores?.scheduleStore ?? (this.fileScheduleStore ??= new FileScheduleStore(this.polpoDir));
  }
  private fileScheduleStore?: FileScheduleStore;

  /** Claims shared by the processes on this storage (a schedule's run, a check's run, a watcher's action fire once). */
  getLeaseStore(): import("@polpo-ai/core").LeaseStore {
    return this.drizzleStores?.leaseStore ?? (this.fileLeaseStore ??= new FileLeaseStore(this.polpoDir));
  }
  private fileLeaseStore?: FileLeaseStore;

  /** Task watchers: database-backed, `.polpo/watchers/` otherwise. */
  getTaskWatcherStore(): import("@polpo-ai/core").TaskWatcherStore {
    return this.drizzleStores?.taskWatcherStore ?? (this.fileTaskWatcherStore ??= new FileTaskWatcherStore(this.polpoDir));
  }
  private fileTaskWatcherStore?: FileTaskWatcherStore;

  /**
   * A check's report: added to the chat it was asked in (the agent finds it there next time), sent to
   * its Telegram chat or topic, and kept in the group's transcript for the other agents.
   */
  private async deliverCheckReport(check: import("@polpo-ai/core").ConversationCheck, text: string): Promise<void> {
    const message = await this.sessionStore?.addMessage(check.sessionId, "assistant", text).catch(() => undefined);
    if (message) this.emit("message:added", { sessionId: check.sessionId, messageId: message.id, role: "assistant" });
    if (check.target) await this.sendToChat(check.target, text, check.agent);
  }

  /** The Telegram bots running on this instance, with the agent each speaks as (none = Polpo). */
  chatBots(): ChatBot[] {
    const channels = this.config?.settings.notifications?.channels ?? {};
    return [...this.telegramPollersByChannel.keys()].map((key) => {
      const gateway = this.channelGateways.get(key);
      const agent = channels[key]?.gateway?.agent;
      return { key, ...(agent ? { agent } : {}), ...(gateway ? { isIn: (c: string) => gateway.isIn(c) } : {}) };
    });
  }

  /** The owner's own Telegram chats: the chat each Telegram channel is set up with. */
  telegramOwnerChatIds(): string[] {
    return Object.values(this.config?.settings.notifications?.channels ?? {})
      .filter((c) => c.type === "telegram" && c.chatId).map((c) => String(c.chatId));
  }

  /** Every Telegram group, topic and person the bots have met, newest first. */
  async listChats(): Promise<ReachableChat[]> {
    const [peers, rooms] = await Promise.all([
      this.peerStore?.listPeers("telegram").catch(() => []) ?? Promise.resolve([]),
      this.getRoomStore().listRooms("telegram").catch(() => []),
    ]);
    return buildChatDirectory(peers, rooms);
  }

  /** Where a message for `to` goes (a name or an id from listChats), sent by the asking agent's bot when it can. */
  async resolveChatTarget(to: string, opts: { agent?: string; topic?: number } = {}): Promise<ConversationCheckTarget> {
    const bots = this.chatBots();
    if (bots.length === 0) throw new Error("No Telegram bot is running on this instance");
    const chat = resolveChat(await this.listChats(), to, opts.topic);
    const [channel] = botOrder(bots, { channel: "", conversation: chat.kind === "person" ? undefined : chat.id }, opts.agent);
    return chatTarget(chat, channel!);
  }

  /**
   * Send `text` to a Telegram chat: by its bot, or, when Telegram refuses (the bot is not in that
   * group, the person never wrote to it), by the agent's other bots, then any bot of the instance.
   * A group's message joins its transcript. Returns the bot that sent it.
   */
  async sendToChat(target: ConversationCheckTarget, text: string, agent?: string, files: string[] = []): Promise<string> {
    // only the agents' workspace is shareable, never .polpo or files named like credentials;
    // and the media log's images by ref ("img_…#0": a connector's camera snapshot in this chat)
    const { resolveMediaRef } = await import("../media/service.js");
    const resolved = files.map((f) => {
      const media = resolveMediaRef(this.polpoDir, f);
      return { asked: f, path: media?.file ?? resolveSharedFile(f, [this.getAgentWorkDir()]), name: media?.filename };
    });
    const missing = resolved.filter((f) => !f.path).map((f) => f.asked);
    if (missing.length) throw new Error(`Cannot send ${missing.join(", ")}: not a file in the agents' workspace`);
    const thread = target.threadId !== undefined ? { threadId: target.threadId } : undefined;
    const tried: string[] = [];
    for (const key of botOrder(this.chatBots(), target, agent)) {
      const poller = this.telegramPollersByChannel.get(key);
      if (!poller) continue;
      tried.push(key);
      if (text && !await poller.sendMarkdown(target.chatId, text, undefined, undefined, thread)) continue;
      let sent = 0;
      for (const f of resolved) if (await poller.sendDocument(target.chatId, f.path!, f.name ?? basename(f.path!), thread)) sent++;
      // the text went out: a file refused by this bot is reported rather than resent by another one
      if (!text && sent === 0) continue;
      if (sent < resolved.length) throw new Error(`Sent ${text ? "the message and " : ""}${sent} of ${resolved.length} files: Telegram refused the others (too large, over 50 MB?)`);
      const report = [text, ...resolved.map((f) => `[file: ${f.name ?? basename(f.path!)}]`)].filter(Boolean).join("\n");
      if (target.conversation) await this.channelGateways.get(key)?.recordConversationReport(target.conversation, report);
      return key;
    }
    throw new Error(tried.length
      ? `Telegram refused the message to ${target.name ?? target.chatId} from every bot (${tried.join(", ")}): add a bot to that group, or ask the person to write to a bot first`
      : "No Telegram bot is running on this instance");
  }

  /**
   * Send a rich message (media, album, place, contact, poll, link buttons, dice) to a Telegram chat,
   * by its bot or, when Telegram refuses, the agent's other bots. Workspace files are read here (only
   * from the agents' workspace). A group's message joins its transcript. Returns the bot and the ids.
   */
  async sendRichToChat(
    target: ConversationCheckTarget, message: import("@polpo-ai/core").TelegramOutbound, agent?: string,
    /** Bytes for files the message names that are not in the workspace (generated images). */
    uploads?: Map<string, { data: Buffer; filename: string; mimeType?: string }>,
  ): Promise<{ bot: string; ids: number[] }> {
    const { telegramOutboundProblem, telegramOutboundFiles, telegramOutboundSummary } = await import("@polpo-ai/core/telegram-messages");
    const problem = telegramOutboundProblem(message);
    if (problem) throw new Error(problem);
    const { readFile, stat } = await import("node:fs/promises");
    const { resolveMediaRef } = await import("../media/service.js");
    const files = new Map<string, { data: Buffer; filename: string; mimeType?: string }>();
    for (const asked of telegramOutboundFiles(message)) {
      const given = uploads?.get(asked);
      if (given) {
        files.set(asked, given);
        continue;
      }
      // an image of the media log by ref ("img_…#0": a connector's camera snapshot in this chat)
      const media = resolveMediaRef(this.polpoDir, asked);
      if (media) {
        files.set(asked, { data: await readFile(media.file), filename: media.filename, mimeType: media.mimeType });
        continue;
      }
      const path = resolveSharedFile(asked, [this.getAgentWorkDir()]);
      if (!path) throw new Error(`Cannot send ${asked}: not a file in the agents' workspace`);
      if ((await stat(path)).size > 50 * 1024 * 1024) throw new Error(`${basename(path)} is too large for Telegram (max 50 MB)`);
      files.set(asked, { data: await readFile(path), filename: basename(path) });
    }
    const thread = target.threadId !== undefined ? { threadId: target.threadId } : undefined;
    const errors: string[] = [];
    for (const key of botOrder(this.chatBots(), target, agent)) {
      const poller = this.telegramPollersByChannel.get(key);
      if (!poller) continue;
      const r = await poller.sendRich(target.chatId, message, files, thread);
      if (!r.ok) {
        errors.push(`${key}: ${r.error}`);
        // a message Telegram refuses for what it is (not for who sends it) fails the same on every bot
        if (!/chat not found|bot was blocked|not a member|kicked|forbidden|have no rights/i.test(r.error)) break;
        continue;
      }
      this.noteTelegramSent(key, target.chatId, r.ids);
      if (target.conversation) await this.channelGateways.get(key)?.recordConversationReport(target.conversation, telegramOutboundSummary(message));
      return { bot: key, ids: r.ids };
    }
    throw new Error(errors.length ? `Telegram refused it (${errors.join("; ")})` : "No Telegram bot is running on this instance");
  }

  /** An agent answered this Telegram chat with its own messages during the running turn: its final text is not sent again. */
  noteTelegramTurnReply(target: ConversationCheckTarget): void {
    this.telegramPollersByChannel.get(target.channel)?.noteTurnReply(target.chatId, target.threadId);
  }

  /**
   * The group intent classifier (TypeSafe Jev), one for the instance: Telegram groups and web
   * rooms. It reads the room's persisted transcript.
   */
  getGroupIntent(): GroupIntentArbiter {
    if (this.groupIntent) return this.groupIntent;
    const roomStore = this.getRoomStore();
    this.groupIntent = new GroupIntentArbiter({
      apiKey: () => process.env.TYPESAFE_API_KEY || undefined,
      transcript: async (conversation) => {
        const messages = await roomStore.getRecentMessages(conversation, 30);
        const names = new Map(messages.map(m => [m.id, m.authorName]));
        return messages.map(m => ({
          id: m.id,
          name: m.authorName,
          text: m.text,
          at: Date.parse(m.ts),
          ...(m.authorKind === "agent" ? { agent: true } : {}),
          ...(m.replyToId && names.has(m.replyToId) ? { to: names.get(m.replyToId)! } : {}),
          ...(m.externalId ? { externalId: m.externalId } : {}),
        }));
      },
      log: (level, message) => this.emit("log", { level, message }),
    });
    return this.groupIntent;
  }
  private groupIntent?: GroupIntentArbiter;

  /** Group chats of people and agents on the web (rooms of kind "web"). */
  getRoomEngine(): RoomEngine {
    if (this.roomEngine) return this.roomEngine;
    this.roomEngine = new RoomEngine({
      rooms: this.getRoomStore(),
      sessions: this.sessionStore,
      runner: () => this.channelChatRunner,
      intent: this.getGroupIntent(),
      // communication lines: an agent's reply sets off only the agents it may talk to
      mayTalk: async (from, to) => mayTalk({ from, to }, await this.getAgents()),
      profile: async (name) => {
        if (name === POLPO) {
          return { id: POLPO, name: orchestratorName(this.getConfig()?.settings), role: "the orchestrator: plans and coordinates the company's work, assigns tasks to the agents", responsibilities: [] };
        }
        const agent = (await this.getAgents()).find(a => a.name === name);
        const id = agent?.identity;
        const short = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
        return {
          id: name,
          name: id?.displayName ?? name,
          role: short(id?.title ?? agent?.role ?? "an agent of the company", 160),
          responsibilities: (id?.responsibilities ?? []).map(r => short(typeof r === "string" ? r : `${r.area}: ${r.description}`, 160)),
        };
      },
      emit: (event) => {
        if (event.type === "room:message") this.emit("room:message", { roomId: event.roomId, message: event.message });
        else this.emit("room:typing", { roomId: event.roomId, agent: event.agent, name: event.name, typing: event.typing });
      },
      log: (level, message) => this.emit("log", { level, message }),
    });
    return this.roomEngine;
  }
  private roomEngine?: RoomEngine;

  /**
   * Initialize the vault store: the `vault` table when the project runs on a database (each entry
   * encrypted with AES-256-GCM, same key as before; .polpo/vault.enc is imported once at startup
   * and kept as a backup), .polpo/vault.enc otherwise.
   * Key: POLPO_VAULT_KEY env var or auto-generated ~/.polpo/vault.key.
   */
  private initVaultStore(): void {
    try {
      this.vaultStore = this.drizzleStores?.vaultStore ?? new EncryptedVaultStore(this.polpoDir);
      // Custom provider keys / secret headers live in the vault (owner "$providers").
      const vault = this.vaultStore;
      setProviderSecretsSource({ get: (id) => readProviderSecrets(vault, id) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit("log", { level: "warn", message: `Vault store init failed: ${msg}. Vault features disabled.` });
    }
  }

  // ── Agent Management (delegates to OrchestratorEngine → AgentManager) ──

  async getAgents(): Promise<AgentConfig[]> { return this.engine.getAgents(); }
  async getTeams(): Promise<Team[]> { return this.engine.getTeams(); }
  async getTeam(name?: string): Promise<Team | undefined> { return this.engine.getTeam(name); }
  getConfig(): PolpoConfig | null { return this.config; }
  get isInitialized(): boolean { return this.interactive; }
  async addTeam(team: Team): Promise<void> {
    await this.engine.addTeam(team);
    await this.emitTeamSnapshot("team:created", { teamName: team.name });
  }
  async removeTeam(name: string): Promise<boolean> {
    const removed = await this.engine.removeTeam(name);
    if (removed) await this.emitTeamSnapshot("team:removed", { teamName: name });
    return removed;
  }
  async renameTeam(oldName: string, newName: string): Promise<void> {
    await this.engine.renameTeam(oldName, newName);
    await this.emitTeamSnapshot("team:updated", { oldName, teamName: newName });
  }
  /**
   * An agent's engine (agent.engine) normalized ("polpo" → unset) and checked against the settings
   * (harness enabled, a computer that can run it): HarnessConfigError otherwise.
   */
  checkAgentEngine(agent: Pick<AgentConfig, "name" | "engine" | "defaultComputer" | "sandbox">): AgentConfig["engine"] {
    const engine = parseAgentEngineSetting(agent.engine, `Agent "${agent.name}": engine`);
    if (!engine) return undefined;
    const settings = this.config?.settings;
    const problem = agentEngineProblem({ ...agent, engine }, settings as any, {
      daytonaApi: daytonaApiVersion((settings?.sandbox as { providers?: Record<string, Record<string, unknown>> } | undefined)?.providers?.daytona),
    });
    if (problem) throw new HarnessConfigError(problem);
    return engine;
  }

  async addAgent(agent: AgentConfig, teamName?: string): Promise<void> {
    if (agent.engine !== undefined) {
      const engine = this.checkAgentEngine(agent);
      agent = { ...agent, engine };
      if (!engine) delete agent.engine;
    }
    await this.engine.addAgent(agent, teamName);
    // its first version: 1.0.0, deployed to production
    if (!agent.volatile) await this.agentVersions.ensureInitial(agent.name, this.versionActor()).catch(() => undefined);
    await this.emitTeamSnapshot("agent:created", { agentName: agent.name, teamName });
    this.refreshDedicatedTelegramBots(agent.name);
  }
  async removeAgent(name: string): Promise<boolean> {
    const removed = await this.engine.removeAgent(name);
    if (removed) {
      await this.agentVersions.forget(name).catch(() => undefined);
      await this.emitTeamSnapshot("agent:removed", { agentName: name });
    }
    return removed;
  }
  /**
   * Change an agent live (applies to its next runs right away). The change is recorded as a new
   * published version deployed to production, so the history stays complete: Polpo's own tools,
   * an agent changing its settings (voice replies, learning), skill assignment. People and API
   * clients go through {@link updateAgentVersioned} (draft → publish → deploy).
   */
  async updateAgent(name: string, updates: AgentUpdate): Promise<AgentConfig> {
    const agent = await this.writeAgentLive(name, updates);
    if (!agent.volatile) {
      await this.agentVersions.recordLive(name, { actor: this.versionActor(), note: "Applied directly", updates })
        .catch((err) => this.emit("log", { level: "warn", message: `Agent ${name}: could not record the change as a version: ${err instanceof Error ? err.message : String(err)}` }));
    }
    return agent;
  }

  /** Write an agent's live (production) config: engine checked, events, Telegram bots. */
  private async writeAgentLive(name: string, updates: AgentUpdate): Promise<AgentConfig> {
    if ("engine" in updates || "defaultComputer" in updates) {
      const current = (await this.engine.getAgents()).find((a) => a.name === name);
      if (current) {
        const engine = this.checkAgentEngine({ ...current, ...updates, name } as AgentConfig);
        if ("engine" in updates) updates = { ...updates, engine };
      }
    }
    const agent = await this.engine.updateAgent(name, updates);
    await this.emitTeamSnapshot("agent:updated", { agentName: agent.name });
    this.refreshDedicatedTelegramBots(agent.name);
    return agent;
  }

  /** Who is making a change now (attribution of versions and deploys). */
  versionActor(fallback = "system"): string {
    const origin = currentEventOrigin();
    if (!origin) return fallback;
    if (origin.source === "polpo") return "polpo";
    if (origin.source === "agent" && origin.by) return origin.by;
    if (origin.source === "schedule") return "system:schedule";
    if (origin.by) return origin.by.includes(":") ? origin.by : `person:${origin.by}`;
    return origin.source ? `system:${origin.source}` : fallback;
  }

  /** API/MCP/chat skill changes without a publish flag are published at once (settings.skills.versioning). */
  autoPublishSkillUpdates(): boolean {
    return this.config?.settings?.skills?.versioning?.autoPublishApiUpdates !== false;
  }

  /** API/MCP updates without publish/deploy flags publish and deploy (settings.agents.versioning). */
  autoDeployApiUpdates(): boolean {
    return this.config?.settings?.agents?.versioning?.autoDeployApiUpdates !== false;
  }

  /**
   * Change an agent through versioning: the changes go to its draft; then, as asked, the draft is
   * published as a new version and deployed to production. `mode`:
   *   - "draft": only the draft (the dashboard; publish and deploy are separate steps);
   *   - "publish": draft + publish;
   *   - "deploy": draft + publish + deploy to production (the immediate effect API clients had).
   */
  async updateAgentVersioned(name: string, updates: AgentUpdate, opts: {
    actor: string;
    mode: "draft" | "publish" | "deploy";
    bump?: AgentVersionBump;
    version?: string;
    note?: string;
    /** mode deploy through the gate: wait up to this long for the required suites (default: return pending). */
    gateWaitMs?: number;
  }): Promise<{ agent: AgentConfig; draftChanged: boolean; published?: AgentVersion; deployed?: AgentDeployEntry; deploy?: AgentDeployOutcome; check?: AgentDeployGate }> {
    const current = (await this.engine.getAgents()).find((a) => a.name === name);
    if (!current) throw new AgentVersionError(`Agent "${name}" not found`, "NOT_FOUND");
    const { team, ...fields } = updates as AgentUpdate & { team?: string };
    // team membership is not versioned: it applies right away
    if (team !== undefined) await this.writeAgentLive(name, { team } as AgentUpdate);
    if (current.volatile) {
      // mission-scoped agents are not versioned
      return { agent: Object.keys(fields).length ? await this.writeAgentLive(name, fields) : current, draftChanged: false };
    }
    // check the engine the draft would have (it must be runnable before it can be deployed)
    if ("engine" in fields || "defaultComputer" in fields) {
      const before = (await this.agentVersions.draftConfig(name)).config;
      const engine = this.checkAgentEngine({ ...current, ...before, ...fields, name } as AgentConfig);
      if ("engine" in fields) (fields as AgentUpdate).engine = engine;
    }
    // an agent with required suites: publish, then deploy through the gate (production moves when they pass)
    const gated = opts.mode === "deploy" && !!this.agentDeployGate && await this.agentDeployGate.applies(name).catch(() => false);
    const mode = gated ? "publish" : opts.mode;
    const { draftChanged, published, deployed: direct } = await this.agentVersions.update(name, fields, {
      actor: opts.actor, mode, bump: opts.bump, version: opts.version, note: opts.note,
    });
    let deployed = direct;
    let deploy: AgentDeployOutcome | undefined;
    let check: AgentDeployGate | undefined;
    if (gated && published && this.agentDeployGate) {
      deploy = await this.agentDeployGate.request(name, published.version, {
        actor: opts.actor, trigger: "api-update", ...(opts.note ? { note: opts.note } : {}), ...(opts.gateWaitMs ? { waitMs: opts.gateWaitMs } : {}),
      });
      if (deploy.status === "deployed" && deploy.entry) deployed = deploy.entry;
      else if (deploy.status === "deployed" && deploy.gate?.deployId) deployed = (await this.agentVersions.deploys(name, { limit: 20 })).find((e) => e.id === deploy!.gate!.deployId);
    } else if (opts.mode === "publish" && published && this.agentDeployGate) {
      check = await this.agentDeployGate.published(name, published.version, opts.actor).catch(() => undefined);
    }
    const agent = (await this.engine.getAgents()).find((a) => a.name === name) ?? current;
    if (!deployed) await this.emitTeamSnapshot("agent:updated", { agentName: name });
    return { agent, draftChanged, ...(published ? { published } : {}), ...(deployed ? { deployed } : {}), ...(deploy ? { deploy } : {}), ...(check ? { check } : {}) };
  }

  /** The server's deploy gate (required agent suites); undefined removes it. */
  setAgentDeployGate(gate: AgentDeployGateHook | undefined): void { this.agentDeployGate = gate; }

  /**
   * Deploy a published version to production through the deploy gate: deployed now (no required
   * suites, or an admin's override), pending (the required suites are running) or blocked.
   */
  async requestAgentDeploy(name: string, version: string, req: AgentDeployRequest): Promise<AgentDeployOutcome> {
    if (this.agentDeployGate) return this.agentDeployGate.request(name, version, req);
    const entry = await this.deployAgentVersion(name, version, { actor: req.actor, ...(req.note ? { note: req.note } : {}) });
    return { status: "deployed", entry, message: `Deployed ${name}@${version} to production${entry.from ? ` (was ${entry.from})` : ""}.` };
  }

  /** A version was published (not deployed): its publish checks (suites with gate.onPublish). */
  async agentVersionPublished(name: string, version: string, actor: string): Promise<AgentDeployGate | undefined> {
    return this.agentDeployGate?.published(name, version, actor).catch(() => undefined);
  }

  /** Tell live clients an agent's versions changed (publish, draft discarded): agent:updated. */
  async notifyAgentChanged(name: string): Promise<void> {
    await this.emitTeamSnapshot("agent:updated", { agentName: name });
  }

  /**
   * Deploy a published version to production, ungated (the deploy gate calls it when the suites
   * pass): written live, recorded in the history. Requests go through {@link requestAgentDeploy}.
   */
  async deployAgentVersion(name: string, version: string, opts: { actor: string; note?: string; id?: string }): Promise<AgentDeployEntry> {
    return this.agentVersions.deploy(name, version, { actor: opts.actor, note: opts.note, pointer: PRODUCTION_POINTER, ...(opts.id ? { id: opts.id } : {}) });
  }

  /** Roll production back: never gated (it must always work); verifications in flight stop. */
  async rollbackAgentVersion(name: string, opts: { actor: string; note?: string; to?: string }): Promise<AgentDeployEntry> {
    await this.agentDeployGate?.rollingBack(name, opts.actor).catch(() => undefined);
    return this.agentVersions.rollback(name, opts);
  }

  private initAgentVersioning(): void {
    // skill publishes and rollbacks (any caller: routes, learning, MCP, the CLI) → bus events
    this.skillLifecycleOff?.();
    this.skillLifecycleOff = onSkillLifecycle((n) => {
      if (n.polpoDir !== this.polpoDir && !n.ref.global) return;
      const base = { scope: n.ref.pool, skillName: n.ref.name, ...(n.ref.global ? { global: true } : {}), timestamp: n.event.at };
      if (n.action === "published") {
        this.emit("skill:published", {
          ...base, version: skillVersionLabel(n.version), versionNumber: n.version.version, ...(n.from ? { previous: n.from } : {}),
          ...(n.version.bump ? { bump: n.version.bump } : {}), author: n.event.actor, ...(n.event.note ? { note: n.event.note } : {}),
          ...(n.event.direct ? { direct: true } : {}),
        });
      } else {
        this.emit("skill:rolled-back", {
          ...base, ...(n.from ? { from: n.from } : {}), to: skillVersionLabel(n.version), versionNumber: n.version.version,
          author: n.event.actor, ...(n.event.note ? { note: n.event.note } : {}),
        });
      }
    });
    // computer images: computers with imageRef resolve to this instance's registry; changes (any
    // caller: routes, MCP, Polpo, builds) → computer-image:changed
    installComputerImageResolver(this.polpoDir);
    this.computerImagesOff?.();
    this.computerImagesOff = onComputerImageChange((n) => {
      if (n.polpoDir !== this.polpoDir) return;
      this.emit("computer-image:changed", {
        id: n.id, action: n.action, ...(n.version ? { version: n.version } : {}), ...(n.target ? { target: n.target } : {}), ...(n.status ? { status: n.status } : {}),
      });
    });
    this.agentVersionStore = (this.drizzleStores as { agentVersionStore?: AgentVersionStore } | undefined)?.agentVersionStore
      ?? new FileAgentVersionStore(this.polpoDir);
    this.agentVersions = new AgentVersioning(this.agentVersionStore, {
      getAgent: (name) => this.agentStore.getAgent(name),
      getAgents: () => this.agentStore.getAgents(),
      writeLive: (name, updates) => this.writeAgentLive(name, updates),
    }, {
      // skills pinned at the version current when the agent version is published
      skillVersions: (skills) => {
        const pins: Record<string, number> = {};
        for (const name of skills) {
          const current = listSkillVersions(this.polpoDir, { pool: "agent", name })?.current
            ?? listSkillVersions(this.polpoDir, { pool: "agent", global: true, name })?.current;
          if (current !== undefined) pins[name] = current;
        }
        return pins;
      },
    });
  }

  private async migrateAgentVersions(): Promise<void> {
    // skills first: every skill gets a production version (agent versions pin its number)
    try {
      const skills = migrateSkillVersions(this.polpoDir);
      if (skills.length) this.emit("log", { level: "info", message: `Skill versions: ${skills.length} skill(s) at 1.0.0 in production (${skills.slice(0, 20).join(", ")}${skills.length > 20 ? ", …" : ""})` });
    } catch (err) {
      this.emit("log", { level: "warn", message: `Skill versions: migration failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    try {
      const { initialized, reconciled } = await this.agentVersions.migrateAll();
      if (initialized.length) this.emit("log", { level: "info", message: `Agent versions: ${initialized.length} agent(s) at 1.0.0 in production (${initialized.join(", ")})` });
      if (reconciled.length) this.emit("log", { level: "info", message: `Agent versions: recorded changes made outside versioning for ${reconciled.join(", ")}` });
    } catch (err) {
      this.emit("log", { level: "warn", message: `Agent versions: migration failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  async findAgentTeam(name: string): Promise<Team | undefined> { return this.engine.findAgentTeam(name); }
  async addVolatileAgent(agent: AgentConfig, group: string): Promise<void> { return this.engine.addVolatileAgent(agent, group); }
  async cleanupVolatileAgents(group: string): Promise<number> { return this.engine.cleanupVolatileAgents(group); }

  private async emitTeamSnapshot<K extends "agent:created" | "agent:updated" | "agent:removed" | "team:created" | "team:updated" | "team:removed">(
    event: K,
    data: Omit<PolpoEventMap[K], "agents" | "teams" | "timestamp">,
  ): Promise<void> {
    this.emit(event, {
      ...data,
      agents: await this.getAgents(),
      teams: await this.getTeams(),
      timestamp: new Date().toISOString(),
    } as PolpoEventMap[K]);
  }


  // ─── Mission Management (delegates to OrchestratorEngine → MissionExecutor) ──

  async saveMission(opts: { data: string; prompt?: string; name?: string; status?: MissionStatus; notifications?: ScopedNotificationRules; budgetUsd?: number; owner?: string; origin?: WorkOrigin; outputStorage?: OutputStorageChoice }): Promise<Mission> {
    await this.checkMissionToolScopes(opts.data);
    await this.checkMissionComputers(opts.data);
    await this.checkMissionEngineOverrides(opts.data);
    await this.checkMissionEngineProfiles(opts.data);
    // its owner: the member who creates it (its schedule's runs are their work)
    const owner = opts.owner ?? originMember();
    return this.engine.saveMission({ ...opts, ...(owner ? { owner } : {}) });
  }

  /**
   * What a mission cost so far: every recorded run of its tasks (Task.runs), by agent and engine,
   * against its budget (see @polpo-ai/core mission-cost). `harnessUsage` (token-usage records per
   * task id) only fills in tasks whose older runs were dropped.
   */
  async getMissionCost(missionId: string, opts?: { harnessUsage?: Record<string, { usd: number; tokens: number }> }): Promise<MissionCost | undefined> {
    const mission = await this.getMission(missionId);
    if (!mission) return undefined;
    return this.missionCostOf(mission, await this.registry.getAllTasks(), await this.getAgents(), opts);
  }

  /** The compact cost of every mission (lists), from one read of the tasks. */
  async getMissionCostSummaries(missions?: Mission[]): Promise<Record<string, MissionCostSummary>> {
    const all = missions ?? await this.getAllMissions();
    const tasks = await this.registry.getAllTasks();
    const out: Record<string, MissionCostSummary> = {};
    for (const m of all) out[m.id] = summarizeMissionCost(this.missionCostOf(m, tasks, undefined));
    return out;
  }

  private missionCostOf(mission: Mission, tasks: Task[], agents: AgentConfig[] | undefined, opts?: { harnessUsage?: Record<string, { usd: number; tokens: number }> }): MissionCost {
    return computeMissionCost(tasksOfMission(mission, tasks), {
      ...(mission.budgetUsd !== undefined ? { budgetUsd: mission.budgetUsd } : {}),
      ...(opts?.harnessUsage ? { harnessUsage: opts.harnessUsage } : {}),
      ...(agents ? { agentBudgets: Object.fromEntries(agents.map((a) => [a.name, agentHarnessBudgetUsd(a)])), plannedAgents: plannedAgentsOf(mission.data) } : {}),
    });
  }
  async getMission(missionId: string): Promise<Mission | undefined> { return this.engine.getMission(missionId); }
  async getMissionByName(name: string): Promise<Mission | undefined> { return this.engine.getMissionByName(name); }
  async getAllMissions(): Promise<Mission[]> { return this.engine.getAllMissions(); }
  async updateMission(missionId: string, updates: Partial<Omit<Mission, "id">>): Promise<Mission> {
    await this.checkMissionToolScopes(updates.data);
    await this.checkMissionComputers(updates.data);
    await this.checkMissionEngineOverrides(updates.data);
    await this.checkMissionEngineProfiles(updates.data);
    // a schedule belongs to the member who sets it: its runs are their work
    const member = updates.schedule && !("owner" in updates) ? originMember() : undefined;
    return this.engine.updateMission(missionId, member ? { ...updates, owner: member } : updates);
  }
  async deleteMission(missionId: string): Promise<boolean> { return this.engine.deleteMission(missionId); }

  // ─── Atomic Mission Data Operations (delegates to OrchestratorEngine → MissionExecutor) ──

  async addMissionTask(missionId: string, task: { title: string; description: string; assignTo?: string; dependsOn?: string[]; expectations?: unknown[]; expectedOutcomes?: unknown[]; maxDuration?: number; retryPolicy?: { escalateAfter?: number; fallbackAgent?: string }; notifications?: unknown; sideEffects?: boolean; toolScope?: import("@polpo-ai/core").TaskToolScope | null; engineOverride?: TaskEngineOverride | null }): Promise<Mission> {
    if (task.toolScope) task = { ...task, toolScope: await requireTaskToolScope(this.toolScopeHost(), task.assignTo, task.toolScope, { live: true }) ?? null };
    if (task.toolScope === null) { const { toolScope: _drop, ...rest } = task; task = rest; }
    if (task.engineOverride) task = { ...task, engineOverride: await this.missionTaskEngineOverride(missionId, task.assignTo, task.engineOverride) ?? null };
    if (task.engineOverride === null) { const { engineOverride: _drop, ...rest } = task; task = rest; }
    return this.engine.addMissionTask(missionId, task);
  }
  async updateMissionTask(missionId: string, taskTitle: string, updates: { title?: string; description?: string; assignTo?: string; dependsOn?: string[]; expectations?: unknown[]; expectedOutcomes?: unknown[]; maxDuration?: number; retryPolicy?: { escalateAfter?: number; fallbackAgent?: string }; notifications?: unknown; sideEffects?: boolean; toolScope?: import("@polpo-ai/core").TaskToolScope | null; engineOverride?: TaskEngineOverride | null }): Promise<Mission> {
    if (updates.toolScope) {
      // checked against the agent it will have: the new one, else the task's current one
      let agent = updates.assignTo;
      if (!agent) {
        const mission = await this.getMission(missionId);
        try { agent = (JSON.parse(mission?.data ?? "{}") as { tasks?: Array<{ title?: string; assignTo?: string }> }).tasks?.find((t) => t.title === taskTitle)?.assignTo; } catch { /* checked by the executor */ }
      }
      updates = { ...updates, toolScope: await requireTaskToolScope(this.toolScopeHost(), agent, updates.toolScope, { live: true }) ?? null };
    }
    if (updates.engineOverride) {
      // checked against the agent it will have: the new one, else the task's current one
      let agent = updates.assignTo;
      if (!agent) {
        const mission = await this.getMission(missionId);
        try { agent = (JSON.parse(mission?.data ?? "{}") as { tasks?: Array<{ title?: string; assignTo?: string }> }).tasks?.find((t) => t.title === taskTitle)?.assignTo; } catch { /* checked by the executor */ }
      }
      updates = { ...updates, engineOverride: await this.missionTaskEngineOverride(missionId, agent, updates.engineOverride) ?? null };
    }
    return this.engine.updateMissionTask(missionId, taskTitle, updates);
  }

  /**
   * A mission task's engine override checked against its agent (assignTo, "name@1.2.0" pinned;
   * none: the first agent, as executeMission does; the mission's own volatile team counts too).
   */
  private async missionTaskEngineOverride(missionId: string, assignTo: string | undefined, value: unknown): Promise<TaskEngineOverride | undefined> {
    const agents = await this.getAgents();
    const ref: { name: string; ref?: string } = assignTo ? parseAgentRef(assignTo) : { name: agents[0]?.name ?? "" };
    let agent: { name: string; engine?: unknown } | undefined;
    try {
      const team = (JSON.parse((await this.getMission(missionId))?.data ?? "{}") as { team?: Array<{ name?: string; engine?: unknown }> }).team;
      const member = Array.isArray(team) ? team.find((a) => a?.name === ref.name) : undefined;
      if (member) agent = { name: ref.name, engine: member.engine };
    } catch { /* no team */ }
    agent ??= (await this.agentVersions?.resolve(ref.name, ref.ref).catch(() => undefined))?.agent ?? agents.find((a) => a.name === ref.name);
    const catalog = await this.engineCatalog().catch(() => undefined);
    return requireTaskEngineOverride(agent, value, ref.name, {
      missingProviderKeys: (specs) => validateProviderKeys(specs),
      ...(catalog ? { profileProblem: (id: string) => engineProfileProblem(catalog, id) } : {}),
    });
  }
  async removeMissionTask(missionId: string, taskTitle: string): Promise<Mission> {
    return this.engine.removeMissionTask(missionId, taskTitle);
  }
  async reorderMissionTasks(missionId: string, titles: string[]): Promise<Mission> {
    return this.engine.reorderMissionTasks(missionId, titles);
  }
  async addMissionCheckpoint(missionId: string, cp: { name: string; afterTasks: string[]; blocksTasks: string[]; notifyChannels?: string[]; message?: string }): Promise<Mission> {
    return this.engine.addMissionCheckpoint(missionId, cp);
  }
  async updateMissionCheckpoint(missionId: string, name: string, updates: { name?: string; afterTasks?: string[]; blocksTasks?: string[]; notifyChannels?: string[]; message?: string }): Promise<Mission> {
    return this.engine.updateMissionCheckpoint(missionId, name, updates);
  }
  async removeMissionCheckpoint(missionId: string, name: string): Promise<Mission> {
    return this.engine.removeMissionCheckpoint(missionId, name);
  }
  async addMissionQualityGate(missionId: string, gate: { name: string; afterTasks: string[]; blocksTasks: string[]; minScore?: number; requireAllPassed?: boolean; condition?: string; notifyChannels?: string[] }): Promise<Mission> {
    return this.engine.addMissionQualityGate(missionId, gate);
  }
  async updateMissionQualityGate(missionId: string, name: string, updates: { name?: string; afterTasks?: string[]; blocksTasks?: string[]; minScore?: number; requireAllPassed?: boolean; condition?: string; notifyChannels?: string[] }): Promise<Mission> {
    return this.engine.updateMissionQualityGate(missionId, name, updates);
  }
  async removeMissionQualityGate(missionId: string, name: string): Promise<Mission> {
    return this.engine.removeMissionQualityGate(missionId, name);
  }
  async addMissionDelay(missionId: string, delay: { name: string; afterTasks: string[]; blocksTasks: string[]; duration: string; notifyChannels?: string[]; message?: string }): Promise<Mission> {
    return this.engine.addMissionDelay(missionId, delay);
  }
  async updateMissionDelay(missionId: string, name: string, updates: { name?: string; afterTasks?: string[]; blocksTasks?: string[]; duration?: string; notifyChannels?: string[]; message?: string }): Promise<Mission> {
    return this.engine.updateMissionDelay(missionId, name, updates);
  }
  async removeMissionDelay(missionId: string, name: string): Promise<Mission> {
    return this.engine.removeMissionDelay(missionId, name);
  }
  async addMissionTeamMember(missionId: string, member: { name: string; role?: string; model?: string; [key: string]: unknown }): Promise<Mission> {
    return this.engine.addMissionTeamMember(missionId, member);
  }
  async updateMissionTeamMember(missionId: string, memberName: string, updates: { name?: string; role?: string; model?: string; [key: string]: unknown }): Promise<Mission> {
    return this.engine.updateMissionTeamMember(missionId, memberName, updates);
  }
  async removeMissionTeamMember(missionId: string, memberName: string): Promise<Mission> {
    return this.engine.removeMissionTeamMember(missionId, memberName);
  }
  async updateMissionNotifications(missionId: string, notifications: ScopedNotificationRules | null): Promise<Mission> {
    return this.engine.updateMissionNotifications(missionId, notifications);
  }

  // ─── Shared Memory (delegates to OrchestratorEngine) ───

  /** Check if shared memory exists. */
  async hasMemory(): Promise<boolean> { return this.engine.hasMemory(); }

  /** Get the full shared memory content. */
  async getMemory(): Promise<string> { return this.engine.getMemory(); }

  /** Overwrite the shared memory. */
  async saveMemory(content: string): Promise<void> { return this.engine.saveMemory(content); }

  /** Append a line to the shared memory. */
  async appendMemory(line: string): Promise<void> { return this.engine.appendMemory(line); }

  /** Replace a unique substring in the shared memory. */
  async updateMemory(oldText: string, newText: string): Promise<true | string> { return this.engine.updateMemory(oldText, newText); }

  // ─── Agent Memory (delegates to OrchestratorEngine) ───

  /** Check if memory exists for a specific agent. */
  async hasAgentMemory(agentName: string): Promise<boolean> { return this.engine.hasAgentMemory(agentName); }

  /** Get the memory content for a specific agent. */
  async getAgentMemory(agentName: string): Promise<string> { return this.engine.getAgentMemory(agentName); }

  /** Overwrite the memory for a specific agent. */
  async saveAgentMemory(agentName: string, content: string): Promise<void> { return this.engine.saveAgentMemory(agentName, content); }

  /** Append a line to a specific agent's memory. */
  async appendAgentMemory(agentName: string, line: string): Promise<void> { return this.engine.appendAgentMemory(agentName, line); }

  /** Replace a unique substring in a specific agent's memory. */
  async updateAgentMemory(agentName: string, oldText: string, newText: string): Promise<true | string> { return this.engine.updateAgentMemory(agentName, oldText, newText); }

  /** Get the persistent log store. */
  getLogStore(): LogStore | undefined {
    return this.logStore;
  }

  /** Initialize the persistent log store and wire it as event sink. */
  private async initLogStore(): Promise<void> {
    this.logStore = new FileLogStore(this.polpoDir);
    await this.logStore.startSession();
    this.setLogSink(this.logStore);
    // Auto-prune: keep last 20 sessions
    try { await this.logStore.prune(20); } catch { /* best-effort: non-critical */ }
  }

  /**
   * Removes orchestrator event logs older than settings.logRetentionDays (default 30, 0 keeps
   * them): a minute after start, then daily. Agent run transcripts are kept: they back the task
   * activity view and the task token totals.
   */
  private scheduleLogRetention(delayMs = 60_000): void {
    if (this.logRetentionTimer) clearTimeout(this.logRetentionTimer);
    this.logRetentionTimer = setTimeout(() => {
      void this.pruneOldLogs().finally(() => {
        if (!this.stopped) this.scheduleLogRetention(DAY_MS);
      });
    }, delayMs);
    this.logRetentionTimer.unref?.();
  }

  /** Remove the event logs older than the retention period now. */
  async pruneOldLogs(): Promise<LogPruneResult | undefined> {
    const days = this.config?.settings?.logRetentionDays ?? DEFAULT_LOG_RETENTION_DAYS;
    if (!(days > 0) || !this.logStore?.pruneBefore) return undefined;
    const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();
    try {
      const result = await this.logStore.pruneBefore(cutoff);
      if (result.entries > 0 || result.sessions > 0) {
        this.emit("log", { level: "info", message: `[logs] Removed ${result.entries} log entries and ${result.sessions} log session(s) older than ${days} days.` });
      }
      return result;
    } catch (err) {
      this.emit("log", { level: "warn", message: `[logs] Log cleanup failed: ${err instanceof Error ? err.message : String(err)}` });
      return undefined;
    }
  }

  /** Get the chat session store. */
  getSessionStore(): SessionStore | undefined {
    return this.sessionStore;
  }

  /** Initialize the chat session store. */
  private async initSessionStore(): Promise<void> {
    this.sessionStore = new FileSessionStore(this.polpoDir);
    try { await this.sessionStore.prune(20); } catch { /* best-effort: non-critical */ }
  }

  // ─── Mission Resume / Execute (delegates to OrchestratorEngine → MissionExecutor) ──

  async getResumableMissions(): Promise<Mission[]> { return this.engine.getResumableMissions(); }
  async resumeMission(missionId: string, opts?: { retryFailed?: boolean }): Promise<{ retried: number; pending: number }> { return this.engine.resumeMission(missionId, opts); }
  /** Run a mission now: its tasks are for the member who started it (their API call or Polpo's chat), when known. */
  async executeMission(missionId: string, opts: { requestedBy?: string; origin?: WorkOrigin } = {}): Promise<{ tasks: Task[]; group: string }> {
    const requestedBy = opts.requestedBy ?? originMember();
    return this.engine.executeMission(missionId, { ...(requestedBy ? { requestedBy } : {}), ...(opts.origin ? { origin: opts.origin } : {}) });
  }

  /** A schedule's run: its tasks are for the schedule's owner (the mission's owner), when it has one. */
  private async runScheduledMission(missionId: string): Promise<unknown> {
    const mission = await Promise.resolve(this.registry.getMission?.(missionId)).catch(() => undefined);
    return withEventOrigin({ source: "schedule" }, () => this.missionExec.executeMission(missionId, mission?.owner ? { requestedBy: mission.owner } : {}));
  }

  // ─── Checkpoints (delegates to OrchestratorEngine) ──

  /** Get all active (unresumed) checkpoints across all mission groups. */
  getActiveCheckpoints() { return this.engine.getActiveCheckpoints(); }

  /** Resume a checkpoint by mission group name and checkpoint name. Returns true if resumed. */
  async resumeCheckpoint(group: string, checkpointName: string): Promise<boolean> {
    return this.engine.resumeCheckpoint(group, checkpointName);
  }

  /** Resume a checkpoint by mission ID and checkpoint name. Returns true if resumed. */
  async resumeCheckpointByMissionId(missionId: string, checkpointName: string): Promise<boolean> {
    return this.engine.resumeCheckpointByMissionId(missionId, checkpointName);
  }

  // ─── Decision nodes (the mission executor) ─────

  /** Who takes mission decision nodes' decisions (the server's decision service). */
  setMissionDecider(decider: import("@polpo-ai/core").MissionDecider | undefined): void {
    this.missionDecider = decider;
    this.missionExec?.setDecider(decider);
  }

  /** Mission decision nodes: deciding, decided, or waiting for a person. */
  getDecisionNodes(): import("@polpo-ai/core").DecisionNodeState[] {
    return this.missionExec?.listDecisionNodes() ?? [];
  }

  /** A person chooses the branch of a node waiting for one (null: none of its tasks run). */
  async resolveDecisionNode(group: string, node: string, branch: string | null, by: string): Promise<import("@polpo-ai/core").DecisionNodeState> {
    return this.missionExec.resolveDecisionNode(group, node, branch, by);
  }

  // ─── Image nodes (the mission executor) ─────

  /** Who generates mission image nodes' images (the server's media service). */
  setMissionImager(imager: import("@polpo-ai/core").MissionImager | undefined): void {
    this.missionImager = imager;
    this.missionExec?.setImager(imager);
  }

  /** Mission image nodes: generating, done or failed. */
  getImageNodes(): import("@polpo-ai/core").ImageNodeState[] {
    return this.missionExec?.listImageNodes() ?? [];
  }

  // ─── Delays (delegates to OrchestratorEngine) ─────

  /** Get all active (unexpired) delays across all mission groups. */
  getActiveDelays() { return this.engine.getActiveDelays(); }

  /** Stop the supervisor loop (non-graceful — use gracefulStop for clean shutdown) */
  stop(): void {
    this.stopped = true;
    this.autoResume?.stop();
    this.autoResume = undefined;
    this.skillLifecycleOff?.();
    this.skillLifecycleOff = undefined;
    this.computerImagesOff?.();
    this.computerImagesOff = undefined;
    this.backgroundWaitMgr?.dispose();
    this.conversationCheckMgr?.dispose();
    this.driveMgr?.dispose();
    this.learningMgr?.dispose();
    this.engine?.stop();
  }

  /**
   * Graceful shutdown: SIGTERM all runner subprocesses, wait for them to write results,
   * preserve completed work, leave in-progress tasks for recovery on restart.
   */
  async gracefulStop(timeoutMs = 5000): Promise<void> {
    await this.hookRegistry.runBefore("orchestrator:shutdown", {});
    this.stopped = true;
    this.skillLifecycleOff?.();
    this.skillLifecycleOff = undefined;
    this.computerImagesOff?.();
    this.computerImagesOff = undefined;
    this.backgroundWaitMgr?.dispose();
    this.conversationCheckMgr?.dispose();
    this.driveMgr?.dispose();
    this.learningMgr?.dispose();
    for (const key of [...this.chatWorkspaces.keys()]) await this.closeChatWorkspace(key, "shutdown");
    for (const { guard } of this.chatBrowserGuards.values()) await guard.close().catch(() => undefined);
    this.chatBrowserGuards.clear();
    const activeRuns = await this.runStore.getActiveRuns();
    this.emit("orchestrator:stopping", { activeRuns: activeRuns.length });

    if (activeRuns.length > 0) {
      this.emit("log", { level: "warn", message: `Shutting down ${activeRuns.length} running agent(s)...` });

      // Send SIGTERM to all runner subprocesses
      for (const run of activeRuns) {
        if (run.pid > 0) {
          try { process.kill(run.pid, "SIGTERM"); } catch { /* already dead */ }
        }
      }

      // Wait for runners to write their results
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const stillActive = await this.runStore.getActiveRuns();
        if (stillActive.length === 0) break;
        await sleep(200);
      }

      // Force-mark any remaining active runs as killed
      for (const run of await this.runStore.getActiveRuns()) {
        await this.runStore.completeRun(run.id, "killed", {
          exitCode: 1, stdout: "", stderr: "Killed during shutdown", duration: 0,
        });
      }
    }

    // Only save completed work — leave killed/failed tasks in current state for recovery
    for (const run of await this.runStore.getTerminalRuns()) {
      const task = await this.registry.getTask(run.taskId);
      if (run.status === "completed" && run.result?.exitCode === 0 && task && task.status !== "done") {
        // Agent finished successfully — save result and mark done (skip async assessment)
        try {
          await this.registry.updateTask(run.taskId, { result: run.result });
          if (task.status === "pending") await this.registry.transition(run.taskId, "assigned");
          if (task.status === "assigned") await this.registry.transition(run.taskId, "in_progress");
          if (task.status === "in_progress") await this.registry.transition(run.taskId, "review");
          await this.registry.transition(run.taskId, "done");
        } catch { /* leave for recovery on restart */ }
      }
      // For killed/failed runs: task stays in current state (in_progress, assigned, etc.)
      // recoverOrphanedTasks() on restart will handle retry without burning retry count
      await this.runStore.deleteRun(run.id);
    }

    // Clear process list in state and close stores
    await this.registry.setState({ processes: [], completedAt: new Date().toISOString() });
    if (this.configReloadTimer) clearTimeout(this.configReloadTimer);
    if (this.logRetentionTimer) clearTimeout(this.logRetentionTimer);
    this.configWatcher?.close();
    this.telegramPoller?.stop();
    this.stopDedicatedTelegramPollers();
    this.whatsappBridge?.stop();
    this.whatsappStore?.close();
    this.whatsappStore = undefined;
    this.waBusiness?.dispose();
    registerWaBusinessService(this.polpoDir, undefined);
    this.waBusiness = undefined;
    await this.slack?.dispose();
    registerSlackService(this.polpoDir, undefined);
    this.slack = undefined;
    this.slackGateways.clear();
    this.notificationServer?.close();
    this.unregisterAgentNotifier?.();
    this.unregisterAgentNotifier = undefined;
    this.unregisterComputerTakeover?.();
    this.unregisterComputerTakeover = undefined;
    this.unregisterCardPayments?.();
    this.unregisterCardPayments = undefined;
    if (this.approvalSweep) clearInterval(this.approvalSweep);
    this.approvalSweep = undefined;
    this.approvalMgr?.dispose();
    this.notificationRouter?.dispose();
    this.browserNotifier?.dispose();
    this.browserNotifier = undefined;
    this.escalationMgr?.dispose();
    this.slaMonitor?.dispose();
    this.qualityController?.dispose();
    this.scheduler?.dispose();
    this.backgroundWaitMgr?.dispose();
    this.conversationCheckMgr?.dispose();
    this.driveMgr?.dispose();
    this.learningMgr?.dispose();
    await this.registry.close?.();
    await this.runStore.close();
    this.emit("orchestrator:shutdown", {});
    await this.hookRegistry.runAfter("orchestrator:shutdown", {});
    // Nothing may write to the log store once its database is closing.
    this.setLogSink(undefined);
    await this.logStore?.close();
    await this.sessionStore?.close();
    await this.storage?.close().catch(() => {});
  }

  // ── Config Hot Reload ──

  /**
   * Reload polpo.json at runtime without restarting the server.
   * Disposes optional subsystems (notifications, approvals, escalation, SLA,
   * quality, scheduler, telegram poller) and re-initializes them from the
   * freshly-read config.  Core managers (agents, tasks, missions, runner,
   * assessor) and stores are left untouched — live state is preserved.
   *
   * Returns `true` if the config was successfully reloaded.
   */
  async reloadConfig(): Promise<boolean> {
    const run = this.reloadQueue.then(() => this.reloadConfigNow(), () => this.reloadConfigNow());
    this.reloadQueue = run.catch(() => undefined);
    return run;
  }

  private async reloadConfigNow(): Promise<boolean> {
    const configText = readConfigText(join(this.polpoDir, "polpo.json"));
    const polpoConfig = loadPolpoConfig(this.polpoDir);
    if (!polpoConfig) {
      this.emit("log", { level: "warn", message: "[reload] polpo.json not found or unparseable — skipping reload" });
      return false;
    }
    this.loadedConfigText = configText;
    const before = configSections(this.config);

    this.emit("log", { level: "info", message: "[reload] Reloading configuration..." });

    // 1. Dispose optional subsystems (scheduler is handled separately to preserve state)
    this.telegramPoller?.stop();
    this.telegramPoller = undefined;
    this.stopDedicatedTelegramPollers();
    this.whatsappBridge?.stop();
    this.whatsappBridge = undefined;
    this.whatsappStore?.close();
    this.whatsappStore = undefined;
    this.qualityController?.dispose();
    this.qualityController = undefined;
    this.slaMonitor?.dispose();
    this.slaMonitor = undefined;
    this.escalationMgr?.dispose();
    this.escalationMgr = undefined;
    this.notificationRouter?.dispose();
    this.browserNotifier?.dispose();
    this.browserNotifier = undefined;
    this.notificationRouter = undefined;
    this.approvalMgr?.dispose();
    this.approvalMgr = undefined;

    // 2. Update config in-place (preserves the shared reference in OrchestratorContext)
    //    Settings and providers come from polpo.json; teams come from stores.
    const newSettings = polpoConfig.settings ?? this.config.settings;
    this.config.settings = newSettings;
    // Providers: parse like at boot and always replace — removed providers must disappear
    // from the runtime registry too.
    const parsedProviders = polpoConfig.providers
      ? parseProviders(polpoConfig.providers as Record<string, unknown>)
      : {};
    this.config.providers = Object.keys(parsedProviders).length > 0 ? parsedProviders : undefined;
    setProviderOverrides(parsedProviders);
    await refreshCustomProviderSecretStatus();
    // Allowlist: an allowlist removed from polpo.json must stop being enforced.
    setModelAllowlist(newSettings.modelAllowlist && Object.keys(newSettings.modelAllowlist).length > 0
      ? newSettings.modelAllowlist
      : undefined);

    // Re-sync config.teams from TeamStore/AgentStore (authoritative source)
    await this.agentMgr.syncConfigCache();

    // 3. Invalidate cached agent work dir and rebuild OrchestratorContext
    this.cachedAgentWorkDir = null;
    const ctx = this.buildContext();

    // 4. Re-initialize optional subsystems from new config

    // Approvals (always on: system requests need them without any configured gate)
    {
      const approvalStore = ctx.approvalStore ?? this.fileApprovalStore();
      this.approvalMgr = new ApprovalManager(ctx, approvalStore);
      this.approvalMgr.init();
    }

    this.startBrowserNotifier(this.drizzleStores?.notificationStore);

    // Notification router
    if (this.config.settings.notifications) {
      this.notificationRouter = new NotificationRouter(this);
      this.notificationRouter.init(this.config.settings.notifications, this.polpoDir);
      const notifStore = this.drizzleStores?.notificationStore ?? new FileNotificationStore(this.polpoDir);
      this.notificationRouter.setStore(notifStore);
      this.notificationRouter.setPushHintsResolver((event, data) => this.pushHints(event, data));
      this.notificationRouter.setApnsSettingsResolver(() => this.config?.settings?.apns);
      this.notificationRouter.setNameResolver((data) => this.notificationNames(data));
      this.notificationRouter.start();

      // Restore scope resolver
      this.notificationRouter.setScopeResolver(async (data: unknown) => {
        if (!data || typeof data !== "object") return undefined;
        const d = data as Record<string, unknown>;
        const taskId = (d.taskId as string | undefined)
          ?? ((d.task as Record<string, unknown> | undefined)?.id as string | undefined);
        const taskForGroup = taskId ? await this.registry.getTask(taskId) : undefined;
        const group = (d.group as string | undefined)
          ?? taskForGroup?.group;
        const taskNotifications = taskForGroup?.notifications;
        let missionNotifications: ScopedNotificationRules | undefined;
        // Resolve mission via task.missionId (direct FK) or event.missionId, fallback to group name
        const resolvedMissionId = taskForGroup?.missionId ?? (d.missionId as string | undefined);
        if (resolvedMissionId) {
          const mission = await this.registry.getMission?.(resolvedMissionId);
          missionNotifications = mission?.notifications;
        } else if (group) {
          const mission = await this.registry.getMissionByName?.(group);
          missionNotifications = mission?.notifications;
        }
        return { taskNotifications, missionNotifications };
      });

      // Reconnect rule actions (create_task, execute_mission, run_script, send_notification)
      this.notificationRouter.setActionExecutor(this.buildActionExecutor(ctx));
    }

    // Wire notification router to approval manager
    if (this.approvalMgr && this.notificationRouter) {
      this.approvalMgr.setNotificationRouter(this.notificationRouter);
      this.notificationRouter.setOutcomeResolver(async (taskId: string) => {
        const task = await this.registry.getTask(taskId);
        return task?.outcomes;
      });
      this.startTelegramApprovalPoller();
    } else if (this.notificationRouter && this.hasTelegramGatewayEnabled()) {
      // Start Telegram poller even without approval gates when gateway inbound is enabled
      this.startTelegramApprovalPoller();
    }

    // Restart WhatsApp bridge if configured (independent of approval gates)
    if (this.notificationRouter && this.hasWhatsAppConfigured()) {
      this.startWhatsAppBridge();
    }

    this.startWebhookGateways();
    this.startWaBusiness();
    this.startSlack();

    // Escalation manager
    if (this.config.settings.escalationPolicy) {
      this.escalationMgr = new EscalationManager(ctx, this.approvalMgr);
      this.escalationMgr.init();
    }

    // SLA monitor
    if (this.config.settings.sla) {
      this.slaMonitor = new SLAMonitor(ctx, this.config.settings.sla);
      if (this.notificationRouter) {
        this.slaMonitor.setNotificationRouter(this.notificationRouter);
      }
      this.slaMonitor.init();
    }

    // Quality controller (always available)
    this.qualityController = new QualityController(ctx);
    if (this.notificationRouter) {
      this.qualityController.setNotificationRouter(this.notificationRouter);
      this.missionExec.setNotificationRouter(this.notificationRouter);
    }
    this.qualityController.init();
    this.missionExec.setQualityController(this.qualityController);

    // Scheduler — re-init without losing existing schedule state.
    // If scheduler was already running, just refresh its mission registrations.
    // If not, create a new one.
    if (this.config.settings.enableScheduler !== false) {
      if (!this.scheduler) {
        this.scheduler = new Scheduler(ctx);
        this.scheduler.setExecutor((missionId) => this.runScheduledMission(missionId));
      }
      this.scheduler.init();
    } else {
      this.scheduler?.dispose();
      this.scheduler = undefined;
    }

    // Sync engine with updated optional subsystems
    this.engine.setApprovalManager(this.approvalMgr);
    this.engine.setScheduler(this.scheduler);
    this.engine.setSLAMonitor(this.slaMonitor);
    this.engine.setQualityController(this.qualityController);
    this.engine.setEscalationManager(this.escalationMgr);

    this.emit("log", { level: "info", message: "[reload] Configuration reloaded successfully" });
    // what changed (settings.<key>, providers): the dashboards refresh only what depends on it
    const after = configSections(this.config);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k)).sort();
    this.emit("config:reloaded", { timestamp: new Date().toISOString(), changed });
    return true;
  }

  /**
   * Recover orphaned tasks on startup.
   * Checks RunStore for active runs — if the runner PID is still alive,
   * let it keep running (zero work lost). If PID is dead, clean up the run.
   * Then requeue orphaned tasks to "pending" WITHOUT burning retry count
   * (shutdown interrupts are not real failures).
   */
  async recoverOrphanedTasks(): Promise<number> { return this.engine.recoverOrphanedTasks(); }

  /**
   * Start a Telegram callback poller if a telegram channel + approval gates are configured.
   * The poller listens for inline keyboard button presses and routes them
   * to the ApprovalManager for approve/reject/revise actions.
   */
  /** Check if any Telegram channel has gateway.enableInbound set to true. */
  private hasTelegramGatewayEnabled(): boolean {
    const channels = this.config.settings.notifications?.channels;
    if (!channels) return false;
    return Object.values(channels).some(
      ch => ch.type === "telegram" && ch.gateway?.enableInbound,
    );
  }

  private startTelegramApprovalPoller(): void {
    if (!this.notificationRouter) return;

    // Stop any existing pollers to prevent duplicate polling
    if (this.telegramPoller) {
      this.telegramPoller.stop();
      this.telegramPoller = undefined;
    }
    this.stopDedicatedTelegramPollers();
    this.channelGateways.clear();
    this.telegramPollersByChannel.clear();
    this.dedicatedTelegramBots.clear();
    this.telegramBotUsernames.clear();

    const channels = this.config.settings.notifications?.channels ?? {};
    const telegramKeys = Object.keys(channels).filter(k => channels[k]?.type === "telegram");
    if (telegramKeys.length === 0) return;

    // The primary bot talks to the orchestrator (and to agents via /agent); it keeps
    // the approval chat. Extra bots with gateway.agent are dedicated to one agent.
    const primaryKey = telegramKeys.find(k => !channels[k]?.gateway?.agent) ?? telegramKeys[0];
    const ordered = [primaryKey, ...telegramKeys.filter(k => k !== primaryKey)];

    const resolver = this.createApprovalResolver();

    // groupReplies "intent": one arbiter for all the bots, so a group message is classified once
    const roomStore = this.getRoomStore();
    const intent = this.getGroupIntent();
    // agents answering each other in groups: every bot of the instance, through one relay
    const relay = new TelegramAgentRelay({
      rooms: roomStore,
      intent,
      log: (level, message) => this.emit("log", { level, message }),
      bots: () => [...this.channelGateways.entries()].flatMap(([key, gateway]) => {
        const poller = this.telegramPollersByChannel.get(key);
        if (!poller) return [];
        const bot: RelayBot = {
          key,
          isIn: (c) => gateway.isIn(c),
          mode: (c) => gateway.relayMode(c),
          threshold: () => gateway.relayThreshold(),
          profile: async (c) => {
            const me = await poller.getIdentity().catch(() => undefined);
            return { ...await gateway.relayProfile(c), aliases: me?.username ? [me.username] : [] };
          },
          answer: (c, m) => gateway.answerAgent(c, m),
          post: async (c, text) => {
            const m = /^[^:]+:group:([^:]+)(?::topic:(\d+))?$/.exec(c);
            if (m) await poller.sendPartial(m[1]!, text, m[2] ? { threadId: Number(m[2]) } : undefined);
          },
        };
        return [bot];
      }),
    });

    const usedTokens = new Set<string>();
    for (const key of ordered) {
      const ch = this.notificationRouter!.getChannel(key);
      if (!ch || ch.type !== "telegram") continue;
      const telegramChannel = ch as import("../notifications/channels/telegram.js").TelegramChannel;
      const botToken = telegramChannel.getBotToken();

      // Two pollers on one token steal each other's updates (Telegram 409).
      if (usedTokens.has(botToken)) {
        this.emit("log", { level: "warn", message: `[telegram] Channel "${key}" reuses another channel's bot token — skipped` });
        continue;
      }
      usedTokens.add(botToken);

      const isPrimary = key === primaryKey;
      const poller = new TelegramCallbackPoller(botToken, telegramChannel.getChatId());
      if (resolver) poller.setResolver(resolver);
      // places, contacts, polls, dice, stickers, edits, reactions, votes: the log and channel:telegram-event
      poller.setEventSink((e) => {
        this.telegramEvents.add(key, e);
        this.emit("channel:telegram-event", { channel: key, ...e });
      });

      const channelConfig = channels[key];
      // Stars payments and the Mini App menu button: off / absent unless the channel turns them on
      poller.setStarsPayments(!!channelConfig?.gateway?.starsPayments);
      if (channelConfig?.gateway?.miniApp || channelConfig?.gateway?.enableInbound) void poller.setMiniApp(channelConfig?.gateway?.miniApp).catch(() => false);
      if (channelConfig?.gateway?.enableInbound) {
        this.peerStore = this.peerStore ?? this.drizzleStores?.peerStore ?? new FilePeerStore(this.polpoDir);

        const gateway = new ChannelGateway({
          orchestrator: this,
          peerStore: this.peerStore!,
          sessionStore: this.sessionStore,
          channelConfig,
          approvalResolver: resolver,
          onTyping: (chatId, target) => poller.sendTyping(chatId, target),
          key,
          roomStore,
        });
        gateway.setIntentArbiter(intent);
        gateway.setAgentRelay(relay);
        gateway.setPartialResponseHandler((chatId, text, target) => poller.sendPartial(chatId, text, target));
        gateway.setLiveTextHandler((chatId, text, target) => poller.liveText(chatId, text, target));
        gateway.setLateReplyHandler(async (chatId, reply, target) => {
          const thread = target?.threadId !== undefined ? { threadId: target.threadId } : undefined;
          if (reply.text.trim()) await poller.sendMarkdown(chatId, reply.text, undefined, undefined, thread);
          for (const f of reply.files ?? []) await poller.sendDocument(chatId, f.path, f.filename, thread);
        });
        gateway.setReplyRouter((target, event) => this.routeChannelReply(target, event));
        poller.setGateway(new TelegramGatewayAdapter(gateway));
        // The main bot's menu is static; dedicated bots get theirs (agent suggestions) once agents are loaded.
        if (!channelConfig.gateway.agent && !channelConfig.gateway.endpoint) {
          void Promise.all([gateway.menuCommands(), gateway.groupMenuCommands()])
            .then(([commands, groupCommands]) => poller.setMenuCommands(commands, groupCommands)).catch(() => {});
        }
        void poller.getIdentity().then(me => {
          if (me && me.canReadAllGroupMessages === false) {
            this.emit("log", { level: "info", message: `[telegram] "${key}" (@${me.username}) has privacy mode on: in groups it only sees commands and replies to its messages. Turn it off in BotFather (/setprivacy) for mentions and group context.` });
          }
        });
        this.channelGateways.set(key, gateway);
        if (isPrimary) this.channelGateway = gateway;

        const target = channelConfig.gateway.endpoint ? `endpoint: ${channelConfig.gateway.endpoint}` : channelConfig.gateway.agent ? `agent: ${channelConfig.gateway.agent}` : "orchestrator";
        this.emit("log", {
          level: "info",
          message: `Telegram channel gateway "${key}" started (dmPolicy: ${channelConfig.gateway.dmPolicy ?? "allowlist"}, ${target})`,
        });
      }

      poller.start(2000); // Poll every 2 seconds
      this.telegramPollersByChannel.set(key, poller);
      void fetch(`https://api.telegram.org/bot${botToken}/getMe`)
        .then(r => r.json() as Promise<{ ok?: boolean; result?: { username?: string } }>)
        .then(me => { if (me.ok && me.result?.username) this.telegramBotUsernames.set(key, me.result.username); })
        .catch(() => {});
      if (isPrimary) this.telegramPoller = poller;
      else this.dedicatedTelegramPollers.push(poller);

      const dedicatedAgent = channelConfig?.gateway?.enableInbound ? channelConfig.gateway.agent : undefined;
      const gateway = this.channelGateways.get(key);
      if (dedicatedAgent && gateway) {
        this.dedicatedTelegramBots.set(key, { agent: dedicatedAgent, botToken, poller, gateway });
        this.scheduleDedicatedBotRefresh(key);
      }
    }

    this.emit("log", { level: "info", message: `Telegram callback poller started (${usedTokens.size} bot${usedTokens.size === 1 ? "" : "s"})` });
  }

  /** Approve/reject through the approval manager, for channel commands and buttons. */
  private createApprovalResolver(): ApprovalCallbackResolver | undefined {
    const approvalMgr = this.approvalMgr;
    return approvalMgr ? {
      approve: async (requestId, resolvedBy, answer) => {
        const result = await approvalMgr.approve(requestId, resolvedBy, undefined, answer ? { answer } : undefined);
        return result ? { ok: true } : { ok: false, error: "Not found or already resolved" };
      },
      reject: async (requestId, feedback, resolvedBy) => {
        const result = await approvalMgr.reject(requestId, feedback, resolvedBy);
        return result ? { ok: true } : { ok: false, error: "Not found, already resolved, or max rejections reached" };
      },
    } : undefined;
  }

  /** Re-register menus and re-sync profiles of the bots dedicated to `agentName`. */
  private refreshDedicatedTelegramBots(agentName: string): void {
    for (const [key, bot] of this.dedicatedTelegramBots) {
      if (bot.agent === agentName) void this.refreshDedicatedBot(key);
    }
  }

  /**
   * Telegram pollers start during init, possibly before agents are loaded:
   * retry until the dedicated agent is visible (0s, 5s, 15s, 30s, 60s).
   */
  private scheduleDedicatedBotRefresh(key: string, delays = [0, 5_000, 15_000, 30_000, 60_000]): void {
    const [delay, ...rest] = delays;
    setTimeout(() => {
      void this.refreshDedicatedBot(key).then(done => {
        if (done || !this.dedicatedTelegramBots.has(key)) return;
        if (rest.length > 0) this.scheduleDedicatedBotRefresh(key, rest);
        else console.error(`[polpo/telegram] "${key}": agent "${this.dedicatedTelegramBots.get(key)?.agent}" not found — menu and profile not synced`);
      });
    }, delay).unref?.();
  }

  /** Menu (agent suggestions) + profile of one dedicated bot. Returns false if the agent is not loaded yet. */
  private async refreshDedicatedBot(key: string): Promise<boolean> {
    const bot = this.dedicatedTelegramBots.get(key);
    if (!bot) return true;
    // The engine exists once the stores are open: until then, retry later (not an error).
    if (!this.engine) return false;
    try {
      const agents = await this.getAgents();
      if (!agents.some(a => a.name === bot.agent)) return false;
      bot.poller.setMenuCommands(await bot.gateway.menuCommands(), await bot.gateway.groupMenuCommands());
      await this.syncDedicatedBotProfile(key);
      return true;
    } catch (err) {
      console.error(`[polpo/telegram] "${key}" refresh failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Mirror the agent's avatar and bio onto its dedicated bot (photo only re-uploaded when changed). */
  private async syncDedicatedBotProfile(key: string): Promise<void> {
    const bot = this.dedicatedTelegramBots.get(key);
    if (!bot) return;
    try {
      const agent = (await this.getAgents()).find(a => a.name === bot.agent);
      if (!agent) return;
      const result = await syncTelegramBotProfile({
        botToken: bot.botToken,
        agent,
        roots: [this.workDir, this.getAgentWorkDir()],
        statePath: join(this.polpoDir, "telegram-bot-profiles.json"),
      });
      const level = result.error ? "warn" : "info";
      const message = `[telegram] "${key}" profile for ${bot.agent}: photo ${result.photo}, description ${result.description}${result.error ? ` (${result.error})` : ""}`;
      console.error(`[polpo/telegram] ${message.slice("[telegram] ".length)}`);
      this.emit("log", { level, message });
    } catch (err) {
      this.emit("log", { level: "warn", message: `[telegram] "${key}" profile sync failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  private stopDedicatedTelegramPollers(): void {
    for (const poller of this.dedicatedTelegramPollers) poller.stop();
    this.dedicatedTelegramPollers = [];
  }

  // ── Conversation pipe ──

  /**
   * Deliver a chat turn through another channel (gateway.replyTo). Telegram gets the
   * whole conversation (echo, partials, reply with buttons and files); other channels
   * get the final reply as a notification.
   */
  private async routeChannelReply(target: ChannelReplyTarget, event: ReplyRouteEvent): Promise<void> {
    const config = this.config.settings.notifications?.channels?.[target.channel];
    if (!config) throw new Error(`Unknown channel "${target.channel}"`);

    if (config.type === "telegram") {
      const poller = this.telegramPollersByChannel.get(target.channel);
      if (!poller) throw new Error(`Telegram channel "${target.channel}" is not running`);
      const chatId = target.chatId || config.chatId || await this.onlyPairedTelegramChat();
      if (!chatId) throw new Error(`No chat for "${target.channel}": set replyTo.chatId or the channel's chat ID`);
      if (event.kind === "echo") {
        await poller.sendMarkdown(chatId, `_↪ ${event.from} · ${event.via}_\n${event.text}`);
      } else if (event.kind === "partial") {
        await poller.sendPartial(chatId, event.text);
      } else {
        const { reply } = event;
        if (reply.text.trim() || reply.buttons || reply.forceReply) {
          await poller.sendMarkdown(chatId, reply.text, reply.buttons, reply.forceReply);
        }
        for (const file of reply.files ?? []) await poller.sendDocument(chatId, file.path, file.filename);
      }
      return;
    }

    if (config.type === "slack" && this.slack) {
      const chatId = target.chatId || config.chatId;
      if (!chatId) throw new Error(`No Slack channel for "${target.channel}": set replyTo.chatId or the channel's chat ID`);
      if (event.kind === "echo") await this.slack.post(target.channel, chatId, `_↪ ${event.from} · ${event.via}_\n${event.text}`);
      else if (event.kind === "partial") await this.slack.post(target.channel, chatId, event.text);
      else await this.slack.post(target.channel, chatId, event.reply.text, { buttons: event.reply.buttons, files: event.reply.files });
      return;
    }

    if (event.kind !== "reply") return;
    const channel = this.notificationRouter?.getChannel(target.channel);
    if (!channel) throw new Error(`Channel "${target.channel}" is not running`);
    const notification = {
      id: nanoid(),
      channel: target.channel,
      title: "Polpo reply",
      body: event.reply.text,
      severity: "info" as const,
      sourceEvent: "channel:reply",
      sourceData: { chatId: target.chatId },
      ruleId: "conversation-pipe",
      timestamp: new Date().toISOString(),
    };
    const files = event.reply.files ?? [];
    if (files.length > 0 && channel.sendWithAttachments) {
      const { readFile } = await import("node:fs/promises");
      const attachments = await Promise.all(files.map(async (f) => {
        const content = await readFile(f.path);
        return { label: f.filename, type: "file" as const, filePath: f.path, size: content.length, content };
      }));
      await channel.sendWithAttachments(notification, attachments);
    } else {
      await channel.send(notification);
    }
  }

  /** Private chat of the only person allowed on Telegram (chat id = user id), if exactly one. */
  private async onlyPairedTelegramChat(): Promise<string | undefined> {
    const allowed = (await this.peerStore?.getAllowlist() ?? []).filter(id => id.startsWith("telegram:"));
    return allowed.length === 1 ? allowed[0].slice("telegram:".length) : undefined;
  }

  // ── Inbound webhooks ──

  /**
   * One gateway per webhook channel with gateway.enableInbound. The shared secret
   * authenticates callers, so the DM policy defaults to "open" (still overridable).
   */
  private startWebhookGateways(): void {
    this.webhookGateways.clear();
    const channels = this.config.settings.notifications?.channels ?? {};
    for (const [key, channelConfig] of Object.entries(channels)) {
      if (channelConfig?.type !== "webhook" || !channelConfig.gateway?.enableInbound) continue;
      this.peerStore = this.peerStore ?? this.drizzleStores?.peerStore ?? new FilePeerStore(this.polpoDir);
      const gateway = new ChannelGateway({
        orchestrator: this,
        peerStore: this.peerStore!,
        sessionStore: this.sessionStore,
        channelConfig: { ...channelConfig, gateway: { dmPolicy: "open", ...channelConfig.gateway } },
        approvalResolver: this.createApprovalResolver(),
      });
      gateway.setReplyRouter((target, event) => this.routeChannelReply(target, event));
      this.webhookGateways.set(key, { gateway, adapter: new WebhookGatewayAdapter(gateway) });
      const target = channelConfig.gateway.endpoint ? `endpoint: ${channelConfig.gateway.endpoint}` : channelConfig.gateway.agent ? `agent: ${channelConfig.gateway.agent}` : "orchestrator";
      this.emit("log", { level: "info", message: `Webhook channel gateway "${key}" ready (${target})` });
    }
  }

  // ── WhatsApp Business (Meta Cloud API) ──

  /**
   * The instance's WhatsApp Business service (created once, reading the configuration live) and a
   * gateway per whatsapp-business channel with gateway.enableInbound. Customers (business.audience,
   * the default) talk only with gateway.agent, never use commands and are never told about pairing;
   * operators may use commands. Called at start and on every reload.
   */
  private startWaBusiness(): void {
    if (!this.waBusiness) {
      this.waBusinessStore = this.waBusinessStore ?? this.drizzleStores?.waBusinessStore ?? new FileWaBusinessStore(this.polpoDir);
      const store = this.waBusinessStore;
      this.waBusiness = new WaBusinessService({
        polpoDir: () => this.polpoDir,
        channels: () => this.config.settings.notifications?.channels ?? {},
        store: () => store,
        vault: () => this.vaultStore,
        emit: (event, payload) => { this.emit(event, payload as never); },
        log: (level, message) => this.emit("log", { level, message: `[whatsapp-business] ${message}` }),
        publicBase: () => process.env.POLPO_PUBLIC_URL?.trim() || undefined,
        instance: () => {
          const port = Number(process.env.POLPO_PORT ?? process.env.PORT);
          return Number.isFinite(port) && port > 0 ? { port } : {};
        },
      });
      registerWaBusinessService(this.polpoDir, this.waBusiness);
      this.waBusiness.start();
    }
    const service = this.waBusiness;
    service.clearGateways();
    const channels = this.config.settings.notifications?.channels ?? {};
    for (const [key, channelConfig] of Object.entries(channels)) {
      if (channelConfig?.type !== "whatsapp-business" || !channelConfig.gateway?.enableInbound) continue;
      const business = resolveWaBusinessSettings(channelConfig.business);
      const customers = business.audience === "customers";
      if (customers && !waBizHasAnswerer(channelConfig.gateway)) {
        this.emit("log", { level: "warn", message: `WhatsApp Business "${key}": inbound is on but neither gateway.agent nor gateway.endpoint is set: customers' messages are stored, not answered` });
        continue;
      }
      this.peerStore = this.peerStore ?? this.drizzleStores?.peerStore ?? new FilePeerStore(this.polpoDir);
      const operators = new Set(business.operators);
      const gatewayConfig = customers
        ? { dmPolicy: "open" as const, ...channelConfig.gateway, commands: channelConfig.gateway.commands === "none" ? "none" as const : "operators" as const }
        : { dmPolicy: "allowlist" as const, ...channelConfig.gateway, allowFrom: [...new Set([...(channelConfig.gateway.allowFrom ?? []), ...operators])] };
      const gateway = new ChannelGateway({
        orchestrator: this,
        peerStore: this.peerStore!,
        sessionStore: this.sessionStore,
        channelConfig: { ...channelConfig, gateway: gatewayConfig },
        approvalResolver: customers ? undefined : this.createApprovalResolver(),
        onTyping: (chatId) => service.typing(key, chatId),
        key,
        customerMode: customers,
        isOperator: (externalId) => operators.has(externalId),
      });
      gateway.setPartialResponseHandler(async (chatId, text) => { await service.sendReply(key, chatId, text); });
      gateway.setLateReplyHandler(async (chatId, reply) => {
        await service.sendGatewayReply(key, chatId, { text: reply.text, ...(reply.files?.length ? { files: reply.files } : {}) });
      });
      if (!customers) gateway.setReplyRouter((target, event) => this.routeChannelReply(target, event));
      service.setGateway(key, new WaBusinessGatewayAdapter(gateway));
      this.emit("log", { level: "info", message: `WhatsApp Business channel "${key}" ready (${customers ? `customers → ${channelConfig.gateway.endpoint ? `endpoint ${channelConfig.gateway.endpoint}` : channelConfig.gateway.agent}` : "operators"})` });
    }
    void service.drain();
  }

  // ── Slack (Socket Mode) ──

  /**
   * The instance's Slack service (created once, reading the configuration live) and a gateway per
   * Slack channel with gateway.enableInbound: the service keeps one Socket Mode connection per app
   * (both tokens in the vault) and only reconnects when a token changed. Called at start and on
   * every reload.
   */
  private startSlack(): void {
    if (!this.slack) {
      this.slack = new SlackService({
        channels: () => this.config.settings.notifications?.channels ?? {},
        vault: () => this.vaultStore,
        log: (level, message) => this.emit("log", { level, message: `[slack] ${message}` }),
        ...(this.slackClients ? { clients: this.slackClients } : {}),
      });
      registerSlackService(this.polpoDir, this.slack);
    }
    const service = this.slack;
    service.clearGateways();
    this.slackGateways.clear();
    const channels = this.config.settings.notifications?.channels ?? {};
    for (const [key, channelConfig] of Object.entries(channels)) {
      if (channelConfig?.type !== "slack" || !channelConfig.gateway?.enableInbound) continue;
      this.peerStore = this.peerStore ?? this.drizzleStores?.peerStore ?? new FilePeerStore(this.polpoDir);
      const gateway = new ChannelGateway({
        orchestrator: this,
        peerStore: this.peerStore!,
        sessionStore: this.sessionStore,
        channelConfig: { ...channelConfig, gateway: { dmPolicy: "pairing", ...channelConfig.gateway } },
        approvalResolver: this.createApprovalResolver(),
        key,
        roomStore: this.getRoomStore(),
      });
      gateway.setIntentArbiter(this.getGroupIntent());
      gateway.setReplyRouter((target, event) => this.routeChannelReply(target, event));
      service.setGateway(key, gateway);
      this.slackGateways.set(key, gateway);
      const target = channelConfig.gateway.endpoint ? `endpoint: ${channelConfig.gateway.endpoint}` : channelConfig.gateway.agent ? `agent: ${channelConfig.gateway.agent}` : "orchestrator";
      this.emit("log", { level: "info", message: `Slack channel gateway "${key}" ready (dmPolicy: ${channelConfig.gateway.dmPolicy ?? "pairing"}, ${target})` });
    }
    void service.sync();
  }

  // ── WhatsApp Bridge ──

  /** Check if any WhatsApp channel is configured. */
  private hasWhatsAppConfigured(): boolean {
    const channels = this.config.settings.notifications?.channels;
    if (!channels) return false;
    return Object.values(channels).some(ch => ch.type === "whatsapp");
  }

  /** Start the WhatsApp bridge (Baileys connection + inbound message routing). */
  private startWhatsAppBridge(): void {
    if (!this.notificationRouter) return;

    // Stop existing bridge
    if (this.whatsappBridge) {
      this.whatsappBridge.stop();
      this.whatsappBridge = undefined;
    }

    // Find the WhatsApp channel instance
    const waConfigKey = Object.keys(this.config.settings.notifications?.channels ?? {})
      .find(k => this.config.settings.notifications?.channels[k]?.type === "whatsapp");
    if (!waConfigKey) return;

    const ch = this.notificationRouter.getChannel(waConfigKey);
    if (!ch || ch.type !== "whatsapp") return;
    const waChannel = ch as WhatsAppChannel;

    // WhatsApp history: the project's database, or .polpo/whatsapp.db on files.
    if (!this.whatsappStore) {
      if (this.drizzleStores) {
        this.whatsappStore = this.drizzleStores.whatsappStore;
      } else {
        const dbPath = join(this.polpoDir, "whatsapp.db");
        this.whatsappStore = new WhatsAppStore(dbPath);
        this.emit("log", { level: "info", message: `WhatsApp store opened: ${dbPath}` });
      }
    }

    // Create the bridge
    const bridge = new WhatsAppBridge(waChannel, (level, msg) => {
      this.emit("log", { level: level === "verbose" ? "debug" : level as "info" | "warn", message: msg });
    });

    // Attach store to bridge (buffers all messages for tool access)
    bridge.setStore(this.whatsappStore);

    // Build approval resolver (same as Telegram)
    const approvalMgr = this.approvalMgr;
    let resolver: ApprovalCallbackResolver | undefined;
    if (approvalMgr) {
      resolver = {
        approve: async (requestId, resolvedBy, answer) => {
          const result = await approvalMgr.approve(requestId, resolvedBy, undefined, answer ? { answer } : undefined);
          return result ? { ok: true } : { ok: false, error: "Not found or already resolved" };
        },
        reject: async (requestId, feedback, resolvedBy) => {
          const result = await approvalMgr.reject(requestId, feedback, resolvedBy);
          return result ? { ok: true } : { ok: false, error: "Not found, already resolved, or max rejections reached" };
        },
      };
    }

    // Set up gateway if inbound is enabled
    const channelConfig = this.config.settings.notifications?.channels[waConfigKey];
    if (channelConfig?.gateway?.enableInbound) {
      // Initialize peer store (shared with Telegram if already created)
      if (!this.peerStore) {
        this.peerStore = this.drizzleStores?.peerStore ?? new FilePeerStore(this.polpoDir);
      }

      // Create or reuse ChannelGateway
      if (!this.channelGateway) {
        this.channelGateway = new ChannelGateway({
          orchestrator: this,
          peerStore: this.peerStore!,
          sessionStore: this.sessionStore,
          channelConfig,
          approvalResolver: resolver,
          onTyping: (chatId) => waChannel.sendTyping(chatId),
        });
      }

      // Send partial responses as separate messages during multi-turn tool loops
      this.channelGateway.setPartialResponseHandler((chatId, text) =>
        waChannel.sendText(chatId, text),
      );
      this.channelGateway.setReplyRouter((target, event) => this.routeChannelReply(target, event));

      // Attach gateway adapter to bridge
      const adapter = new WhatsAppGatewayAdapter(this.channelGateway);
      bridge.setGateway(adapter);

      this.emit("log", {
        level: "info",
        message: `WhatsApp channel gateway configured (dmPolicy: ${channelConfig.gateway.dmPolicy ?? "allowlist"}, inbound: enabled)`,
      });
    }

    // Start the bridge (async — connection happens in background)
    bridge.start().catch(err => {
      this.emit("log", {
        level: "warn",
        message: `WhatsApp bridge start failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    });

    this.whatsappBridge = bridge;
    this.emit("log", { level: "info", message: "WhatsApp bridge starting..." });
  }

  private async seedTasks(): Promise<void> {
    await this.taskMgr.seedTasks();
    // Sync config cache from stores so state reflects authoritative data
    await this.agentMgr.syncConfigCache();
    // Also set initial state for non-interactive mode
    await this.registry.setState({
      project: this.config.project,
      teams: this.config.teams,
      startedAt: new Date().toISOString(),
    });
  }

  /**
   * Main supervisor loop. Runs until all tasks are done/failed.
   * In interactive mode, keeps running and waits for new tasks.
   */
  async run(): Promise<void> {
    if (!this.interactive) {
      await this.init();
      await this.seedTasks();
    }

    this.stopped = false;

    // Node.js-specific: catch unhandled promise rejections
    const rejectionHandler = (reason: unknown) => {
      const msg = reason instanceof Error ? reason.message : String(reason);
      this.emit("log", { level: "error", message: `Unhandled rejection in supervisor: ${msg}` });
    };

    await this.engine.run(
      this.interactive,
      () => { process.on("unhandledRejection", rejectionHandler); },
      () => { process.removeListener("unhandledRejection", rejectionHandler); },
    );
  }

  /**
   * Single tick of the supervisor loop. Returns true when all work is done.
   */
  async tick(): Promise<boolean> {
    return this.engine.tick();
  }

  // Assessment pipeline delegated to AssessmentOrchestrator
  /** @internal — test access only */
  private async retryOrFail(taskId: string, task: Task, result: TaskResult): Promise<void> {
    await this.assessor.retryOrFail(taskId, task, result);
  }

  async status(): Promise<void> {
    await this.init();
    // Emit log for CLI to consume
    const tasks = await this.registry.getAllTasks();
    const done = tasks.filter(t => t.status === "done");
    const failed = tasks.filter(t => t.status === "failed");
    const cancelled = tasks.filter(t => t.status === "cancelled");
    this.emit("log", { level: "info", message: `Total: ${tasks.length} | Done: ${done.length} | Failed: ${failed.length}${cancelled.length ? ` | Cancelled: ${cancelled.length}` : ""}` });
  }

  /** Access the pure orchestration engine (for advanced use / testing). */
  getEngine(): OrchestratorEngine { return this.engine; }
}

/** Cowork chats: <polpoDir>/output/chat/<agent> (tasks use <polpoDir>/output/<task id>). */
export function chatOutputDir(polpoDir: string, agentName: string): string {
  return join(polpoDir, "output", "chat", agentName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "default");
}

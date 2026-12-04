/**
 * OrchestratorContext — shared dependency injection container for all core managers.
 *
 * All store fields are interfaces (not concrete implementations).
 * The shell layer creates concrete stores and assembles this context.
 */
import type { EventBus } from "./event-bus.js";
import type { TaskStore } from "./task-store.js";
import type { RunStore } from "./run-store.js";
import type { MemoryStore } from "./memory-store.js";
import type { LogStore } from "./log-store.js";
import type { SessionStore } from "./session-store.js";
import type { ApprovalStore } from "./approval-store.js";
import type { NotificationStore } from "./notification-store.js";
import type { CheckpointStore } from "./checkpoint-store.js";
import type { DelayStore } from "./delay-store.js";
import type { DecisionNodeStore } from "./decisions.js";
import type { PeerStore } from "./peer-store.js";
import type { ConfigStore } from "./config-store.js";
import type { TeamStore } from "./team-store.js";
import type { AgentStore } from "./agent-store.js";
import type { PolpoConfig, PolpoFileConfig, Task, AssessmentResult, ReviewContext, ReasoningLevel, ModelConfig } from "./types.js";
import type { HookRegistry } from "./hooks.js";
import type { Spawner } from "./spawner.js";
import type { TaskControlStore } from "./task-control-store.js";
import type { LeaseStore, ScheduleStore } from "./schedule-store.js";

/** Progress event for individual assessment checks. */
export interface CheckProgressEvent {
  index: number;
  total: number;
  type: string;
  label: string;
  phase: "started" | "complete";
  passed?: boolean;
  message?: string;
}

export type AssessFn = (
  task: Task,
  cwd: string,
  onProgress?: (msg: string) => void,
  context?: ReviewContext,
  reasoning?: ReasoningLevel,
  onCheckProgress?: (event: CheckProgressEvent) => void,
) => Promise<AssessmentResult>;

/**
 * Shared context injected into all manager classes.
 *
 * Required fields are the minimum for any runtime (Node, Convex, Workers).
 * Optional port fields allow the shell to inject runtime-specific capabilities.
 */
export interface OrchestratorContext {
  readonly emitter: EventBus;
  readonly registry: TaskStore;
  readonly runStore: RunStore;
  readonly taskControlStore?: TaskControlStore;
  readonly memoryStore: MemoryStore;
  /** Sandbox providers this host can run (shell layer); the cascade falls back from the rest. */
  readonly sandboxProviders?: () => ReadonlySet<import("./sandbox.js").SandboxProviderId>;
  /** The volumes a run selected, checked against the agent's grants (storage feature, optional). */
  readonly sandboxVolumes?: (agentName: string | undefined, selections: import("./sandbox.js").SandboxVolumeSelection[], target: "host" | "remote", options?: import("./sandbox.js").StorageMountOptions) => Promise<import("./sandbox.js").ResolvedSandboxVolume[]>;
  readonly logStore: LogStore;
  readonly sessionStore: SessionStore;
  readonly teamStore: TeamStore;
  readonly agentStore: AgentStore;
  /** Agent versions (drafts, published versions, the production pointer): resolves pinned versions. */
  readonly agentVersions?: import("./agent-versions.js").AgentVersioning;
  readonly hooks: HookRegistry;
  config: PolpoConfig;
  readonly workDir: string;
  /** Resolved working directory for agent processes (settings.workDir resolved against workDir). */
  readonly agentWorkDir: string;
  readonly polpoDir: string;
  readonly assessFn: AssessFn;
  readonly spawner: Spawner;

  // ── Optional ports (injected by shell) ──────────────────────────

  /** Kill an OS process by PID (Node shell: process.kill). */
  readonly killProcess?: (pid: number, signal?: string) => void;

  /** Load polpo.json config from disk. */
  readonly loadConfig?: () => PolpoFileConfig | undefined;

  /** Save polpo.json config to disk. */
  readonly saveConfig?: (config: PolpoFileConfig) => void;

  /** Query LLM for text completion (used by escalation, deadlock resolver). */
  readonly queryLLM?: (prompt: string, model?: string | ModelConfig) => Promise<{ text: string }>;

  /** Find JSONL activity log path for a task/run. */
  readonly findLogForTask?: (polpoDir: string, taskId: string, runId?: string) => string | null;

  /** Build execution summary from JSONL log. */
  readonly buildExecutionSummary?: (logPath: string) => { summary: string; toolsSummary?: string };

  /** Providers this server detects (env keys, OAuth sign-ins): the engine catalog's derived, read-only gateways. */
  readonly detectedProviders?: () => import("./engine-legacy.js").DetectedProviderInput[];

  /**
   * A gateway's monthly budget at this month's spend (the cost service's figure). Absent: the spend of
   * the tasks' recorded runs through it (Task.runs[].gateway).
   */
  readonly gatewayBudget?: (gateway: import("./model-gateways.js").ModelGateway) => Promise<import("./engine-runtime.js").GatewayBudgetStatus | undefined>;

  /**
   * Subscription usage (subscription-usage.ts): before a task's run, what the rules of the account it
   * would run on say (run, pause, switch profile). Absent: no gate.
   */
  readonly subscriptionGate?: (o: { task: import("./types.js").Task; agent: import("./types.js").AgentConfig; gateway?: import("./model-gateways.js").ModelGateway }) => Promise<import("./subscription-usage.js").SubscriptionGateDecision | undefined>;

  /**
   * The live agent harness sessions of this server, by computer (chats and task sessions): they
   * count against a computer's maxConcurrentRuns with its task runs (computer-capacity.ts).
   */
  readonly liveComputerSessions?: () => import("./computer-capacity.js").ComputerLoadSession[];

  /** Validate that provider API keys are configured for the given model specs. */
  readonly validateProviderKeys?: (modelSpecs: string[]) => { provider: string; modelSpec: string }[];

  /** Read raw JSONL content for a run log (used by TaskRunner timeout diagnosis). */
  readonly readRunLog?: (runId: string) => string | null;

  /** UDS path for push-notifying the orchestrator on runner completion. */
  readonly notifySocketPath?: string;

  // ── Optional store ports (injected by shell for non-file backends) ──

  /** Approval request store (when storage is "postgres", injected by shell). */
  readonly approvalStore?: ApprovalStore;
  /** Notification record store (when storage is "postgres", injected by shell). */
  readonly notificationStore?: NotificationStore;
  /** Checkpoint persistence store (when storage is "postgres", injected by shell). */
  readonly checkpointStore?: CheckpointStore;
  /** Delay persistence store (when storage is "postgres", injected by shell). */
  readonly delayStore?: DelayStore;
  /** Mission decision node persistence (file in the shell; in memory when absent). */
  readonly decisionNodeStore?: DecisionNodeStore;
  /** Mission image node persistence (file in the shell; in memory when absent). */
  readonly imageNodeStore?: import("./media.js").ImageNodeStore;
  /** Peer identity store (when storage is "postgres", injected by shell). */
  readonly peerStore?: PeerStore;
  /** Config persistence store (when storage is "postgres", injected by shell). */
  readonly configStore?: ConfigStore;
  /** Schedules' runtime state (paused, next/last run, missed runs). In memory when absent. */
  readonly scheduleStore?: ScheduleStore;
  /** Claims shared by every process on the same storage (one run per schedule occurrence). In memory when absent. */
  readonly leaseStore?: LeaseStore;
}

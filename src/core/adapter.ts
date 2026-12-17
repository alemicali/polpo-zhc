import type { AgentConfig, AgentActivity, Task, TaskResult, TaskOutcome, ReasoningLevel } from "./types.js";
import type { VaultStore } from "./vault-store.js";
import type { WhatsAppMessageStore } from "@polpo-ai/core/whatsapp-store";

/**
 * Handle returned by the engine after spawning an agent.
 * The orchestrator uses this to monitor and control the agent.
 */
export interface AgentHandle {
  /** Agent name from config */
  agentName: string;
  /** Task ID this handle is working on */
  taskId: string;
  /** When the agent was started */
  startedAt: string;
  /** Process ID (0 when running in-process) */
  pid: number;
  /** Session ID — for reading conversation transcripts */
  sessionId?: string;
  /** Live activity data — updated in place by the engine */
  activity: AgentActivity;
  /** Resolves when the agent finishes (success or failure) */
  done: Promise<TaskResult>;
  /** Check if the agent is still running */
  isAlive(): boolean;
  /** Kill the agent process */
  kill(): void;
  /** Queue a human direction after the current turn. */
  steer?(message: string, directionId?: string): void;
  /** Queue work after the agent would otherwise finish. */
  followUp?(message: string, directionId?: string): void;
  /** Persist the last fully-consistent conversation after each completed turn. */
  onCheckpoint?: (messages: unknown[], turnCount: number) => Promise<void> | void;
  /** Notify the runner when an initial continuation has entered the agent context. */
  onDirectionApplied?: (directionIds: string[]) => Promise<void> | void;
  /**
   * Transcript callback — set by the runner to persist every agent message.
   * The engine calls this for each message/event (assistant text, tool use, tool result, etc.)
   */
  onTranscript?: (entry: Record<string, unknown>) => void;
  /**
   * Auto-collected outcomes from tool executions.
   * Populated by the engine when tools produce files, media, or other artifacts.
   * The runner reads this after completion and stores them on the run record.
   */
  outcomes?: TaskOutcome[];
}

/** Extra context passed to the engine at spawn time. */
export interface SpawnContext {
  /** The sandbox this run uses (resolved by the orchestrator) and the volumes it selected. */
  sandbox?: import("@polpo-ai/core/sandbox").EffectiveSandbox;
  volumes?: import("@polpo-ai/core/sandbox").ResolvedSandboxVolume[];
  /** Called when the sandbox network rule refuses a destination (commands or browser). */
  onNetworkDenied?: (denial: import("../sandbox/net-proxy.js").NetworkDenial) => void;
  /** Remote sandbox lifecycle steps (ready, suspended, resumed, released). */
  onSandboxEvent?: (event: import("../sandbox/remote.js").RemoteWorkspaceEvent) => void;
  /** This run's id (pool bookkeeping). */
  runId?: string;
  /** Talking to other agents from this task run (ask_agent, message_agent, escalate), within its lines. */
  agentTalk?: import("./agent-talk-bridge.js").TaskAgentTalk;
  /**
   * send_notification: how this run posts to a notification channel. Task runs: over the
   * notification socket (the server sends as the run's agent); unset in the server process, where
   * the instance's sender is used directly.
   */
  agentNotify?: import("../tools/notify-tools.js").AgentNotifyAccess;
  /**
   * request_computer_takeover on the run's computer: task runs ask over the notification socket;
   * unset in the server process, where the instance's service is used directly.
   */
  computerTakeover?: (computerId: string) => import("../tools/computer-takeover-tools.js").ComputerTakeoverAccess;
  /**
   * vault_create_login: task runs ask over the notification socket (the server writes the vault of
   * the run's agent); unset in the server process, where the vault store is written directly.
   */
  vaultLogin?: import("../tools/vault-tools.js").VaultLoginAccess;
  /**
   * decide: task runs ask over the notification socket (the server's decision service decides as
   * the run's agent); unset in the server process, where the instance's service is used directly.
   */
  decide?: import("../tools/decision-tools.js").DecisionAccess;
  /**
   * The image tools (image_generate, image_edit, image_analyze): task runs ask over the notification
   * socket (the server's media service, as the run's agent); unset in the server process, where the
   * instance's service is used directly.
   */
  media?: import("./media-bridge.js").MediaAccess;
  /** The task's thread state (goal, topics, facts): over the notification socket from a runner. */
  threadState?: import("./thread-bridge.js").TaskThreadAccess;
  /** The autonomy gate's access (decide, ask a person): over the notification socket from a runner. */
  autonomy?: import("../autonomy/gate.js").GateAccess;
  /**
   * browser_autofill with a card: task runs ask over the notification socket (the server applies the
   * card's approval rule, asks in Approvals and keeps the spending log); unset in the server process,
   * where the instance's service is used directly. Card secrets never cross it.
   */
  cardPayments?: import("../vault/card-payments.js").CardPaymentAccess;
  /**
   * Secrets the run learns while it runs (a generated password): the transcript, logs and harness
   * output are masked with them. Created by the runner; an engine without one makes its own.
   */
  runSecrets?: import("../vault/env-from-vault.js").RunSecrets;
  /** Instance compaction settings; the agent's own settings apply on top. */
  compaction?: import("@polpo-ai/core").CompactionSettings;
  /** Absolute path to the .polpo directory. Used for skill loading, logs, etc. */
  polpoDir: string;
  /** Per-task output directory (.polpo/output/<taskId>/). Agents write deliverables here. */
  outputDir?: string;
  /** Email domain allowlist — restricts email_send tool to these domains. */
  emailAllowedDomains?: string[];
  /** The agent's browser egress proxy (a residential line, see tools/browser-egress.ts). */
  browserEgress?: { name: string; url: string; tailnet?: import("@polpo-ai/core").TailnetEgressRef };
  /** Global reasoning level from settings — used as fallback when agent doesn't specify one. */
  reasoning?: ReasoningLevel;
  /** Consistent conversation messages restored for a manual continuation. */
  resumeMessages?: unknown[];
  /**
   * Human direction that triggered this continuation run. `fresh`: the engine or computer changed
   * since the previous run (why, in a line): the direction is delivered in a new session, never by
   * resuming the other engine's (or machine's) conversation.
   */
  continuation?: { directionIds: string[]; message: string; fresh?: string };
  /** Vault store — for resolving agent credentials at runtime. */
  vaultStore?: VaultStore;
  /** WhatsApp message store — for whatsapp_* agent tools. */
  whatsappStore?: WhatsAppMessageStore;
  /** WhatsApp send function — for whatsapp_send agent tool. */
  whatsappSendMessage?: (jid: string, text: string) => Promise<string | undefined>;
  /** WhatsApp media send function — for whatsapp_send_file agent tool. */
  whatsappSendMedia?: (jid: string, opts: {
    path: string;
    caption?: string;
    mimeType?: string;
    fileName?: string;
    mediaKind?: "auto" | "image" | "video" | "audio" | "document";
    viewOnce?: boolean;
    /** The file's bytes, when they were read elsewhere (the agent's files may live in a remote sandbox). */
    data?: Uint8Array;
  }) => Promise<string | undefined>;
  /** WhatsApp read receipt function — for whatsapp_read markRead. */
  whatsappMarkRead?: (keys: { remoteJid: string; id: string; fromMe?: boolean; participant?: string }[]) => Promise<void>;
}

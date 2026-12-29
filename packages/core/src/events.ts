/**
 * Event type definitions for Polpo.
 * Pure type declarations — no runtime dependencies.
 *
 * The TypedEmitter class (which extends Node.js EventEmitter) lives in the
 * shell layer (src/core/events.ts), not here.
 */

import type { AgentConfig, Task, TaskStatus, DimensionScore, MissionStatus, MissionReport, ChannelType, PeerIdentity, Team } from "./types.js";
import type { BackgroundWait, TaskDirection, TaskDirectionMode } from "./task-control-store.js";

/** Where a change came from: the UI or an HTTP call, Polpo's own tools, an agent's tools, a messaging channel, a schedule, or the system itself. */
export type EventSource = "api" | "polpo" | "agent" | "channel" | "schedule" | "trigger" | "system";

/** Who caused an event: carried by events about changes (`by` is a person: email or channel contact id). */
export interface EventOrigin {
  source?: EventSource;
  by?: string;
  /** The scopes `by` acted under, when it came through Polpo's MCP connector (e.g. ["polpo:read", "polpo:work"]). */
  scopes?: string[];
}

export interface PolpoEventMap {
  // Task lifecycle
  "task:created": { task: Task };
  /** `reason` is set when the status was forced (recovery, races, manual set). */
  /** skipped: a decision node closed it without running (Task.result.skipped). */
  "task:transition": { taskId: string; from: TaskStatus; to: TaskStatus; task: Task; reason?: string; skipped?: boolean } & EventOrigin;
  /** Any change of a task's fields; `fields` names them (status changes are task:transition). */
  "task:updated": { taskId: string; task: Task; fields?: string[] } & EventOrigin;
  "task:removed": { taskId: string; title?: string; group?: string; missionId?: string } & EventOrigin;
  /** A person (or Polpo) asked to run a failed or cancelled task again; automatic retries are task:retry. */
  "task:retried": { taskId: string; title: string } & EventOrigin;
  /** A running or waiting task was stopped on request (it is then cancelled: task:cancelled). */
  "task:killed": { taskId: string; title: string; runId?: string; pid?: number } & EventOrigin;
  /**
   * A task was cancelled (status "cancelled", not a failure): a person's kill, its mission's abort,
   * or a task it depends on was cancelled (`dependencyId`). `cancelledBy` is who asked, if known.
   */
  "task:cancelled": { taskId: string; title: string; from: TaskStatus; cause: "kill" | "mission_abort" | "dependency"; cancelledBy?: string; reason?: string; dependencyId?: string } & EventOrigin;
  /**
   * A task was paused (a person, Polpo, or a blocking computer takeover nobody took): not scheduled
   * until resumed; `runId`: the run it stopped (resuming continues it). `pausedBy` is who asked.
   */
  "task:paused": { taskId: string; title: string; from: TaskStatus; reason?: string; pausedBy?: string; runId?: string; takeover?: { requestId: string; computerId: string } } & EventOrigin;
  /** A paused task was resumed: pending again; `continued`: its stopped run goes on as a continuation. */
  "task:resumed": { taskId: string; title: string; continued: boolean; resumedBy?: string; message?: string; reason?: string; pausedMs?: number; takeover?: { requestId: string; computerId: string } } & EventOrigin;
  /** A task was failed on purpose (deadlock, manual force-fail). */
  "task:force-failed": { taskId: string; title: string; reason?: string } & EventOrigin;
  /** An outside worker claimed an external agent's task (external-agents.ts): in progress, its run open. */
  "task:claimed": { taskId: string; title: string; agentName: string; worker: string; claimId: string; note?: string } & EventOrigin;
  /** An outside worker gave an unfinished claim back: the task is pending (claimable) again. */
  "task:released": { taskId: string; title: string; agentName: string; worker?: string; claimId: string; reason?: string } & EventOrigin;
  /** The agent produced new outcomes (files, text, media…) for a task. */
  "task:outcome": { taskId: string; outcomes: Array<{ id: string; type: string; label: string; mimeType?: string; path?: string }> };
  /** A lifecycle hook refused to mark the task done. */
  "task:complete-blocked": { taskId: string; reason: string };
  "task:direction": { taskId: string; action: TaskDirectionMode; direction: TaskDirection };

  // Agent lifecycle
  /** engine: "polpo", "claude-code", "codex" or "opencode"; computerId: "host", a computer id or "ephemeral" (see Task.runs). */
  "agent:spawned": { taskId: string; agentName: string; taskTitle: string; engine?: import("./run-context.js").RunEngine; computerId?: string };
  "agent:finished": { taskId: string; agentName: string; exitCode: number; duration: number; sessionId?: string };
  "agent:activity": { taskId: string; agentName: string; tool?: string; file?: string; summary?: string };
  "agent:created": { agentName: string; teamName?: string; agents: AgentConfig[]; teams: Team[]; timestamp: string };
  "agent:updated": { agentName: string; agents: AgentConfig[]; teams: Team[]; timestamp: string };
  "agent:removed": { agentName: string; agents: AgentConfig[]; teams: Team[]; timestamp: string };
  /** An agent reviewed its conversations (learning): what it changed in its memory and own skills. */
  "agent:reflected": { agentName: string; trigger: "first" | "activity" | "daily" | "manual"; messages: number; summary: string; actions: string[]; timestamp: string };
  "agent:gate": { agentName: string; gateId: string; version: string; status: import("./agent-suite-gates.js").DeployGateStatus; trigger: import("./agent-suite-gates.js").DeployGateTrigger; progress: { done: number; total: number }; summary: string; timestamp: string };
  /** A benchmark run (agent suites phase 5) started, progressed, finished, was cancelled or stopped by its budget cap. */
  "benchmark:progress": { benchmarkRunId: string; benchmarkId?: string; name: string; status: import("./agent-suite-bench.js").BenchmarkRunStatus; stopReason?: "budget" | "cancelled" | "error"; progress: { runsDone: number; runsTotal: number; casesDone: number; casesTotal: number }; spentUsd: number; budgetUsd?: number; timestamp: string };
  "agent:learned": { agentName: string; messages: number; changes: { id: string; kind: "memory" | "skill-created" | "skill-updated"; target: string }[]; summary: string; timestamp: string };
  "team:created": { teamName: string; agents: AgentConfig[]; teams: Team[]; timestamp: string };
  "team:updated": { oldName?: string; teamName: string; agents: AgentConfig[]; teams: Team[]; timestamp: string };
  "team:removed": { teamName: string; agents: AgentConfig[]; teams: Team[]; timestamp: string };

  // Assessment
  "assessment:started": { taskId: string };
  "assessment:progress": { taskId: string; message: string };
  "assessment:check:started": { taskId: string; index: number; total: number; type: string; label: string };
  "assessment:check:complete": { taskId: string; index: number; total: number; type: string; label: string; passed: boolean; message?: string };
  "assessment:complete": { taskId: string; passed: boolean; scores?: DimensionScore[]; globalScore?: number; message?: string };
  "assessment:corrected": { taskId: string; corrections: number };

  // Orchestrator lifecycle
  "orchestrator:started": { project: string; agents: string[] };
  "orchestrator:tick": { pending: number; running: number; done: number; failed: number; queued: number; paused?: number; cancelled?: number };
  "orchestrator:deadlock": { taskIds: string[] };
  "orchestrator:shutdown": Record<string, never>;
  /** Graceful shutdown started: `activeRuns` agents are still running. */
  "orchestrator:stopping": { activeRuns: number };
  /** The supervisor loop stopped (all work done in one-shot mode, stop requested, or a crash). */
  "orchestrator:stopped": { reason: "done" | "stopped" | "error"; message?: string };

  // Playbooks
  "playbook:changed": { name: string; action: "created" | "updated" | "deleted" | "installed" } & EventOrigin;
  /** A playbook was run: the mission it became (parameter names only, never values). */
  "playbook:run": { name: string; missionId: string; params: string[] } & EventOrigin;

  // Retry & Fix
  "task:retry": { taskId: string; attempt: number; maxRetries: number };
  "task:retry:blocked": { taskId: string; reason: string };
  /**
   * The provider rate limited a run: the task waits `delayMs` (until `retryAt`) and runs again
   * without counting a retry (`attempt` of `maxAttempts` rate limits in a row; then it fails).
   */
  "task:rate-limited": { taskId: string; provider: string; attempt: number; maxAttempts: number; delayMs: number; retryAt: string; message?: string };
  /** A ready task waits for a free slot (its agent's, its computer's or the instance's cap), or no longer does (queue null). */
  "task:queued": { taskId: string; queue: import("./computer-capacity.js").TaskQueueReason | null };
  "task:fix": { taskId: string; attempt: number; maxFix: number };
  "task:maxRetries": { taskId: string };

  // Question detection & auto-resolution
  "task:question": { taskId: string; question: string };
  "task:answered": { taskId: string; question: string; answer: string };

  // Deadlock resolution
  "deadlock:detected": { taskIds: string[]; resolvableCount: number };
  "deadlock:resolving": { taskId: string; failedDepId: string };
  "deadlock:resolved": { taskId: string; failedDepId: string; action: "absorb" | "retry"; reason: string };
  "deadlock:unresolvable": { taskId: string; reason: string };

  // Resilience
  "task:timeout": { taskId: string; elapsed: number; timeout: number };
  "agent:stale": { taskId: string; agentName: string; idleMs: number; action: "warning" | "killed" };

  // Recovery
  "task:recovered": { taskId: string; title: string; previousStatus: TaskStatus };

  // Missions
  "mission:saved": { missionId: string; name: string; status: MissionStatus };
  "mission:created": { missionId: string; name: string; status: MissionStatus } & EventOrigin;
  /**
   * A mission changed. `fields` for direct edits (name, status, schedule, data…); `section` +
   * `action` + `item` for edits inside its document (a task, a checkpoint, a delay…).
   */
  "mission:updated": {
    missionId: string; name: string; status: MissionStatus; prevStatus?: MissionStatus; fields?: string[];
    section?: "task" | "checkpoint" | "delay" | "qualityGate" | "team" | "notifications" | "order";
    action?: "added" | "updated" | "removed" | "reordered"; item?: string;
  } & EventOrigin;
  /** A mission was stopped: its running tasks were killed. */
  "mission:aborted": { missionId?: string; name?: string; group: string; killedTasks: number } & EventOrigin;
  "mission:executed": { missionId: string; group: string; taskCount: number };
  "mission:completed": { missionId: string; group: string; allPassed: boolean; report: MissionReport };
  "mission:resumed": { missionId: string; name: string; retried: number; pending: number };
  "mission:deleted": { missionId: string; deletedTasks?: number };
  /** What the mission spent reached its budget: no new task starts and it pauses (running ones finish). */
  "mission:budget-exceeded": { missionId: string; name: string; spentUsd: number; budgetUsd: number; reason: string };
  /** The budget was raised or cleared: the mission paused by it goes on. */
  "mission:budget-resumed": { missionId: string; name: string; spentUsd: number; budgetUsd?: number };

  // Chat sessions
  "session:created": { sessionId: string; title?: string };
  "session:updated": { sessionId: string; title?: string; starred?: boolean };
  "session:deleted": { sessionId: string };
  "message:added": { sessionId: string; messageId: string; role: "user" | "assistant" };
  /** A chat turn started a tool (progress for messaging channels); `detail`: a URL's host, a query or a file name. */
  "chat:tool": { sessionId: string; toolId: string; name: string; state: "calling"; detail?: string };
  /** The server started a chat turn on its own (queued prompt, undelivered steer, branch answer). */
  "chat:turn-started": { sessionId: string; turnId: string; reason: "queue" | "steer" | "fork" | "send-now" | "approval" | "agent"; userMessageId?: string };
  /** A session's prompt queue changed (items or auto-send). */
  "chat:queue-updated": { sessionId: string };
  /** A conversation's thread state changed (goal, topics, intents, pending approvals, facts): docs/autonomy.md §8. */
  /** The autonomy gate decided a call that is not a plain read (docs/autonomy.md §6.2). */
  "intent:updated": { intentId: string; agent: string; status: string; goal: string; sessionId?: string; taskId?: string; approvalId?: string };
  "autonomy:decided": { agent?: string; tool: string; decision: string; reason: string; source: string; context: string; sessionId?: string; taskId?: string; approvalId?: string };
  "thread:updated": { kind: "session" | "task"; id: string; seq: number; types: string[]; source: string; agentName?: string };
  /** Two agents talking during a chat: an exchange started ("working"), was answered or failed. */
  "agent:message": {
    id: string; from: string; to: string; kind: "question" | "handoff" | "escalation"; message: string;
    status: "working" | "answered" | "failed"; answer?: string; error?: string;
    fromSessionId?: string; fromTaskId?: string; dmSessionId?: string;
    /** The answer being written: follow it with GET /v1/chat/completions/resume/<turnId>. */
    turnId?: string;
    startedAt: string; answeredAt?: string;
  };

  // Rooms (group conversations of people and agents)
  "room:created": { room: import("./room-store.js").Room };
  "room:updated": { room: import("./room-store.js").Room };
  "room:deleted": { roomId: string };
  "room:message": { roomId: string; message: import("./room-store.js").RoomMessage };
  /** An agent started (typing: true) or finished (false) its turn in a room. */
  "room:typing": { roomId: string; agent: string; name: string; typing: boolean };

  // Durable background task waits
  "background-wait:created": { wait: BackgroundWait };
  "background-wait:ready": { wait: BackgroundWait };
  "background-wait:running": { wait: BackgroundWait };
  "background-wait:completed": { wait: BackgroundWait };
  "background-wait:failed": { wait: BackgroundWait };
  "background-wait:cancelled": { wait: BackgroundWait };
  "background-wait:requeued": { wait: BackgroundWait };

  // Approval gates
  "approval:requested": { requestId: string; gateId: string; gateName: string; taskId?: string; missionId?: string; kind?: "gate" | "action" | "intent"; sessionId?: string; agent?: string; /** 2 and up: a new version of an earlier request. */ version?: number };
  "approval:resolved": { requestId: string; status: "approved" | "rejected"; resolvedBy?: string; kind?: "gate" | "action" | "intent"; answer?: import("./types.js").ApprovalAnswer; origin?: import("./types.js").ApprovalOrigin };
  "approval:rejected": { requestId: string; taskId?: string; feedback: string; rejectionCount: number; resolvedBy?: string };
  "approval:timeout": { requestId: string; action: "approve" | "reject" };
  /** Nobody has to answer it any more: a newer version took its place (replacedBy), or what it was for is over. */
  "approval:withdrawn": { requestId: string; reason?: string; replacedBy?: string; by?: string; kind?: "gate" | "action" | "intent"; origin?: import("./types.js").ApprovalOrigin };
  /** An automatic gate's condition blocked an operation (no person involved). */
  "approval:auto-blocked": { gateId: string; gateName: string; hook: string; taskId?: string; missionId?: string };

  // Escalation
  "escalation:triggered": { taskId: string; level: number; handler: string; target?: string };
  "escalation:resolved": { taskId: string; level: number; action: string };
  "escalation:human": { taskId: string; message: string; channels?: string[] };

  // SLA & Deadlines
  "sla:warning": { entityId: string; entityType: "task" | "mission"; deadline: string; elapsed: number; remaining: number; percentUsed: number };
  "sla:violated": { entityId: string; entityType: "task" | "mission"; deadline: string; overdueMs: number };
  "sla:met": { entityId: string; entityType: "task" | "mission"; deadline: string; marginMs: number };

  // Checkpoints (mission-level)
  "checkpoint:reached": { missionId?: string; group: string; checkpointName: string; message?: string; afterTasks: string[]; blocksTasks: string[]; reachedAt: string };
  "checkpoint:resumed": { missionId?: string; group: string; checkpointName: string };

  // Delays (mission-level)
  "delay:started": { missionId?: string; group: string; delayName: string; duration: string; message?: string; afterTasks: string[]; blocksTasks: string[]; startedAt: string; expiresAt: string };
  "delay:expired": { missionId?: string; group: string; delayName: string };

  // Quality gates (mission-level)
  "quality:gate:passed": { missionId: string; gateName: string; avgScore?: number };
  "quality:gate:failed": { missionId: string; gateName: string; avgScore?: number; reason: string };
  "quality:threshold:failed": { missionId: string; avgScore: number; threshold: number };

  // Scheduling
  "schedule:triggered": { scheduleId: string; missionId: string; expression: string };
  "schedule:created": { scheduleId: string; missionId: string; nextRunAt?: string };
  "schedule:completed": { scheduleId: string; missionId: string };
  "schedule:expired": { scheduleId: string; missionId: string; endDate?: string };
  "schedule:updated": { scheduleId: string; missionId: string; expression: string; enabled: boolean; nextRunAt?: string } & EventOrigin;
  "schedule:removed": { scheduleId: string; missionId: string } & EventOrigin;
  /** A due schedule did not run (a hook refused it, or its mission is gone). */
  "schedule:skipped": { scheduleId: string; missionId: string; reason: string };

  // Registries and operational surfaces
  "app:changed": { appId: string; action: "created" | "updated" | "deleted" | "runtime" | "log"; resourceId?: string; timestamp: string };
  "data-source:changed": { sourceId: string; action: "created" | "updated" | "deleted" | "activity" | "data"; timestamp: string };
  "artifact:changed": { artifactId: string; action: "created" | "updated" | "deleted"; type: string; title: string; timestamp: string };
  "data-view:changed": { viewId: string; action: "created" | "updated" | "deleted"; timestamp: string };
  "skill:changed": { scope: "agent" | "orchestrator"; action: "created" | "updated" | "deleted" | "installed" | "assigned" | "unassigned" | "indexed"; skillName?: string; agentName?: string; timestamp: string };
  /** A skill version was published to production (a draft published, or a change applied directly). */
  "skill:published": { scope: "agent" | "orchestrator"; skillName: string; global?: boolean; version: string; versionNumber: number; previous?: string; bump?: string; author: string; note?: string; direct?: boolean; timestamp: string };
  /** A skill's production was rolled back to an earlier version. */
  "skill:rolled-back": { scope: "agent" | "orchestrator"; skillName: string; global?: boolean; from?: string; to: string; versionNumber: number; author: string; note?: string; timestamp: string };
  "token-usage:recorded": { timestamp: string };

  // Notifications
  "notification:sent": { ruleId: string; channel: string; event: string };
  "notification:failed": { ruleId: string; channel: string; error: string };

  // Config
  /** `changed`: the parts that differ from before the reload ("providers", "settings.<key>"); empty when nothing did. */
  "config:reloaded": { timestamp: string; changed?: string[] };

  // Channel gateway & peers
  "gateway:started": { channels: ChannelType[] };
  "gateway:stopped": Record<string, never>;
  "peer:paired": { peer: PeerIdentity; channel: ChannelType };
  "peer:message": { peerId: string; channel: ChannelType; text: string; sessionId: string };
  "peer:blocked": { peerId: string; channel: ChannelType; reason: string };
  "peer:presence": { peerId: string; channel: ChannelType; status: "online" | "offline" };

  // Task watchers
  "watcher:created": { watcherId: string; taskId: string; targetStatus: TaskStatus };
  "watcher:fired": { watcherId: string; taskId: string; targetStatus: TaskStatus; actionType: string };
  "watcher:removed": { watcherId: string };
  "watcher:action-completed": { watcherId: string; taskId: string; actionType: string; result?: string };
  "watcher:action-failed": { watcherId: string; taskId: string; actionType: string; error: string };

  // Notification rule actions
  "action:triggered": { ruleId: string; actionType: string; result?: string; error?: string };

  // Filesystem
  "file:changed": { path: string; dir: string; action: "created" | "modified" | "deleted" | "renamed"; source: "agent" | "server" | "chat" };

  // Context compaction (chat sessions and task runs)
  /** A conversation or a task run was compacted to fit the model's window. */
  "context:compacted": {
    scope: "chat" | "task";
    sessionId?: string; taskId?: string; runId?: string; agentName?: string;
    reason: "budget" | "overflow" | "manual";
    mode: "prune" | "summary" | "fallback" | "truncate";
    beforeTokens: number; afterTokens: number; hardLimit: number;
    removedMessages: number; prunedToolResults: number; compactionCount: number; durationMs: number;
    model?: string; focus?: string; fallbackReason?: string;
    /** Durable facts saved to memory by this compaction. */
    savedFacts?: number;
  } & EventOrigin;
  /** A branch of a chat started with its parent's context checkpoint (no need to compact the copied history again). */
  "context:checkpoint-carried": {
    sessionId: string; parentSessionId: string; agentName?: string;
    /** Messages with text the carried summary covers. */
    coveredMessages: number;
    compactionCount: number;
  };

  // Sandboxes (where agents' tools run) and storage (mounted buckets)
  "sandbox:created": { workspaceId: string; provider: string; scope: "chat" | "task"; taskId?: string; runId?: string; sessionId?: string; agentName?: string; network: string };
  "sandbox:ready": { workspaceId: string; provider: string; durationMs: number; steps?: Record<string, number>; remoteId?: string; source?: "created" | "pool" | "warm" | "shared" | "computer"; agentName?: string; taskId?: string; sessionId?: string };
  "sandbox:suspended": { workspaceId: string; provider: string; remoteId?: string; agentName?: string; taskId?: string; sessionId?: string; idleMs: number };
  "sandbox:resumed": { workspaceId: string; provider: string; remoteId?: string; agentName?: string; taskId?: string; sessionId?: string; durationMs: number };
  "sandbox:override-denied": { scope: "chat" | "task"; taskId?: string; agentName?: string; level: "mission" | "task"; field: string; requested: unknown; applied: unknown };
  "sandbox:network-denied": { workspaceId?: string; provider: string; scope: "chat" | "task"; taskId?: string; agentName?: string; host: string; port?: number; reason: "not-allowed" | "private-address" };
  "sandbox:failed": { workspaceId?: string; provider: string; scope: "chat" | "task"; taskId?: string; sessionId?: string; error: string };
  "sandbox:destroyed": { workspaceId: string; provider: string; durationMs: number; reason: "done" | "idle" | "error" | "shutdown" | "expired" | "orphan"; remoteId?: string; outcome?: "pooled" | "destroyed" | "shared" | "kept"; runningMs?: number; agentName?: string; taskId?: string; sessionId?: string };
  /** open Polpo's volume.* events: attached, written back (checkpoint or end), revision conflict. */
  "sandbox:volume": { workspaceId: string; provider: string; step: "prepared" | "checkpointed" | "finalized" | "conflict"; name: string; revision?: number; message?: string; agentName?: string; taskId?: string; sessionId?: string };
  /**
   * Gateways, engine profiles or the default profile changed (created, updated, deleted, migrated).
   * A profile's safety switch: action "disabled" (new runs on it are paused; `inUse`: how many agents
   * and open tasks name it) or "enabled" (`resumed`: the tasks paused for it that were resumed).
   */
  "engine:changed": {
    kind: "gateway" | "profile" | "default" | "migration"; id?: string;
    action: "created" | "updated" | "deleted" | "migrated" | "enabled" | "disabled"; version?: number;
    label?: string; resumed?: number; inUse?: { agents: number; tasks: number };
  } & EventOrigin;
  "storage:changed": { name: string; action: "created" | "updated" | "deleted" | "mounted" | "unmounted" | "mount-failed" | "direct"; error?: string } & EventOrigin;
  /** A connector (MCP server) was added, changed, removed, or its connection status changed. */
  "connector:changed": import("./connectors.js").ConnectorChangedEvent & EventOrigin;
  /** A hosted MCP server changed: created, draft, published, deployed, settings, tests, pending (approval), deleted. */
  "mcp-server:changed": { id: string; what: string } & EventOrigin;
  /**
   * A computer (persistent machine, settings.computers) was created, changed, deleted, or its
   * machine changed status (creating, running, stopped, paused, hibernated, archived, error…).
   */
  "computer:changed": {
    id: string;
    /**
     * "egress": its egress tunnel changed state (egressMode "full", or a block / pause failure policy).
     * "broken": its machine cannot start any more (e.g. a Daytona v2 snapshot that failed its
     * integrity check): status "error", `error` says why; runs on it pause their tasks until it is
     * recovered (POST /computers/:id/recover). "recovered": its machine was recreated from its image.
     */
    action: "created" | "updated" | "deleted" | "status" | "egress" | "broken" | "recovered";
    status?: import("./computers.js").ComputerStatus;
    remoteId?: string;
    error?: string;
    /** Something worth knowing that is not an error (e.g. a Daytona v2 VM that vanished was restored from its snapshot). */
    notice?: string;
    /** action "egress": the new state (active, blocked, direct-fallback, paused, off) and the one before. */
    egressState?: "active" | "blocked" | "direct-fallback" | "paused" | "off";
    previousEgressState?: "active" | "blocked" | "direct-fallback" | "paused" | "off";
    /** action "egress": the public address its traffic goes out from, when seen. */
    exitIp?: string;
  } & EventOrigin;
  /**
   * Who holds a computer's desktop (its live view): a person took control or gave it back, an
   * agent asked a person to take over (request_computer_takeover: a login, 2FA, CAPTCHA), the
   * request timed out or was cancelled, the desktop started or stopped. Never carries the VNC
   * password or anything the person typed.
   */
  /**
   * A card payment from browser_autofill changed (asked, approved automatically or by a person,
   * rejected, filled, failed): the spending log row's id, agent, card owner + entry and outcome.
   * Never the card number or CVV.
   */
  "card-payment:changed": {
    id: string;
    agent: string;
    owner: string;
    service: string;
    outcome: "pending" | "approved" | "filled" | "fill_failed" | "rejected" | "expired";
  };
  "computer:takeover": {
    id: string;
    /** parked: a hard (blocking) request nobody took in time: its task was paused, the request stays open. */
    action: "requested" | "taken" | "released" | "timeout" | "cancelled" | "parked" | "desktop-started" | "desktop-stopped";
    /** Who holds control now. */
    holder: "agent" | "person";
    /** The person (member email, or "someone" without member sign-in). */
    person?: string;
    requestId?: string;
    agent?: string;
    reason?: string;
    url?: string;
    /** The person's note to the agent (release). */
    note?: string;
    taskId?: string;
    sessionId?: string;
    /** soft (optional help: the agent goes on without it) or hard (blocking: its task pauses when the wait ends). */
    level?: "soft" | "hard";
    /** When the agent stops waiting (requested). */
    expiresAt?: string;
  } & EventOrigin;
  /**
   * A computer provider's webhook delivery (Daytona, E2B) was recorded in its event log
   * (`action: "recorded"`), or Polpo finished applying it (`"updated"`: the computer's status change).
   */
  "computer:webhook": {
    provider: string;
    /** The log entry's id (GET /computer-webhooks/:provider/events/:id). */
    id: string;
    action: "recorded" | "updated";
    outcome: "accepted" | "ignored" | "rejected" | "error";
    eventType?: string;
    computerId?: string;
  };
  /**
   * A computer image (the registry in .polpo/computer-images) was created, its draft saved, a
   * version published, production rolled back, a version restored, the draft discarded, the image
   * deleted, or a build of a version for a provider changed status (queued, building, ready, failed).
   */
  "computer-image:changed": {
    id: string;
    action: "created" | "draft" | "published" | "rolled-back" | "restored" | "discarded" | "deleted" | "build";
    /** The version (semver) published, rolled back to, restored or built. */
    version?: string;
    /** build: where (daytona-v2, daytona-v0, e2b) and the build's status. */
    target?: string;
    status?: "queued" | "building" | "ready" | "failed";
  } & EventOrigin;

  /** An agent endpoint (POST /a/{id}/runs) was created, changed or deleted; a key or its users changed. */
  "endpoint:changed": {
    id: string;
    action: "created" | "updated" | "deleted" | "key-created" | "key-updated" | "key-rotated" | "key-revoked" | "tokens-revoked" | "user-erased";
    keyId?: string;
  } & EventOrigin;
  /** A run of an agent endpoint started or ended (never its content: the run's own watch has it). */
  "endpoint:run": { id: string; runId: string; status: string; keyId: string; user: string };
  /** A trigger (POST /hooks/{id}) was created, changed, deleted, or its secret rotated / HMAC secret set. */
  "trigger:changed": {
    id: string;
    action: "created" | "updated" | "deleted" | "secret-rotated" | "hmac-secret";
  } & EventOrigin;
  /**
   * A trigger recorded a delivery: accepted, rejected (auth, size, type, contract), filtered,
   * duplicate or rate_limited; `test` when sent from the dashboard / API / a tool. `mapped`: the
   * mapping's values (what the actions receive).
   */
  "trigger:delivery": {
    triggerId: string;
    deliveryId: string;
    status: "accepted" | "rejected" | "filtered" | "duplicate" | "rate_limited";
    httpStatus: number;
    test?: boolean;
    mapped?: Record<string, unknown>;
    /** The delivery's actions as a whole when it has some (queued on an accepted delivery; skipped by the loop guard). */
    actions?: "queued" | "running" | "done" | "failed" | "skipped" | "partial";
  };
  /**
   * A delivery's actions changed: one started, ended (done, failed, skipped) or was re-run. `actions`:
   * each action's run (status, attempts, times, error, refs to what it created).
   */
  "trigger:actions": {
    triggerId: string;
    deliveryId: string;
    status?: "queued" | "running" | "done" | "failed" | "skipped" | "partial";
    actions: Array<{
      actionId: string; kind: string; name?: string; status: "queued" | "running" | "done" | "failed" | "skipped"; attempts: number;
      queuedAt: string; startedAt?: string; endedAt?: string; error?: string; reason?: string; costUsd?: number;
      refs?: { playbook?: string; missionId?: string; missionName?: string; copyOf?: string; taskId?: string; sessionId?: string; agent?: string; notificationId?: string; channel?: string };
    }>;
  };

  /**
   * A decision was taken (decide(): REST, MCP, Polpo's chat, an agent's decide tool, a mission's
   * decision node, a suite's decision scorer) and recorded in the decision log — or failed.
   */
  "decision:made": {
    id: string;
    caller: string;
    callerId?: string;
    model: string;
    calibrated: boolean;
    uncertain: boolean;
    costUsd: number;
    status: "ok" | "error";
    error?: string;
  };
  /**
   * A coding chat (a Claude Code / Codex session of the Coding app, on a person's own CLI account)
   * was created, changed status (running, waiting for an approval, idle, error) or was deleted.
   */
  "coding:chat": {
    id: string;
    action: "created" | "updated" | "deleted";
    kind: "claude" | "codex";
    status: "idle" | "running" | "awaiting-approval" | "error";
    cwd: string;
    title: string;
    branch?: string;
    workspaceId?: string;
    owner?: string;
  };
  /** A mission's decision node is deciding, took a branch, or waits for a person to choose one. */
  "decision:node": {
    group: string;
    missionId?: string;
    node: string;
    status: "deciding" | "decided" | "awaiting";
    branch?: string | null;
    suggested?: string | null;
    /** The node's branches (on "awaiting"): what a person can choose from. */
    branches?: string[];
    decidedBy?: string;
    decisionId?: string;
    reason?: string;
    skipped?: number;
  };

  /**
   * An image request (generateImage / editImage: REST, MCP, Polpo's chat, an agent's image tools, a
   * mission's image node) was answered and recorded in the media log — or it failed.
   */
  "media:generated": {
    id: string;
    /** capture: images a tool returned in a chat (a connector's camera snapshot), saved in the log. */
    kind: "generate" | "edit" | "capture";
    caller: string;
    callerId?: string;
    model: string;
    images: number;
    costUsd: number;
    status: "ok" | "error";
    error?: string;
  };
  /** A backup run ended (files, database, verify, test): its outcome, never a key. */
  "backup:run": {
    id: string;
    kind: "files" | "database" | "verify" | "test";
    mode?: "pitr" | "dump";
    trigger: "schedule" | "manual" | "cli";
    ok: boolean;
    durationMs: number;
    snapshotId?: string;
    backupName?: string;
    bytesAdded?: number;
    error?: string;
  };
  /**
   * A backup needs attention: a run failed, or the newest successful files / database backup is
   * older than settings.backup.alerts.maxAgeHours. Once per failure and once per stale period.
   */
  "backup:alert": {
    reason: "failed" | "stale";
    kind: "files" | "database" | "verify";
    message: string;
    lastOkAt?: string;
    ageHours?: number;
    maxAgeHours?: number;
    error?: string;
  };
  /**
   * A budget reached one of its alert thresholds (settings.costs.thresholds, default 80% and 100%):
   * the instance's monthly budget (metered spend this month) or a mission's (Mission.budgetUsd).
   * Each threshold fires once per budget and period (a month, or the mission's budget value).
   */
  "costs:budget-threshold": {
    scope: "instance" | "mission";
    /** The threshold reached, a fraction of the budget (0.8, 1). */
    threshold: number;
    spentUsd: number;
    budgetUsd: number;
    /** spent / budget. */
    used: number;
    /** instance: the month, YYYY-MM. */
    period?: string;
    missionId?: string;
    name?: string;
  };
  /**
   * A model gateway's monthly budget reached one of its levels (settings.gateways[].budget.levels):
   * "alert" notifies; "hold-new" also makes new runs through it wait (running runs never stop).
   * Each level fires once per gateway and month.
   */
  "costs:gateway-budget": {
    gateway: string;
    label?: string;
    /** The level reached, a percent of monthlyUsd. */
    atPercent: number;
    action: "alert" | "hold-new";
    spentUsd: number;
    monthlyUsd: number;
    /** spent / budget, percent. */
    percent: number;
    /** The month, YYYY-MM. */
    period: string;
  };
  /** A subscription account's usage was read or reported by a run (settings → Engines → account). */
  "usage:updated": {
    account: string;
    label?: string;
    status: "allowed" | "limited";
    /** The highest used percent of its windows. */
    usedPercent: number;
    window?: string;
    resetsAt?: string;
    source: "read" | "run";
    error?: string;
  };
  /** A subscription usage rule was reached (each rule fires once per window cycle). */
  "usage:threshold": {
    account: string;
    label?: string;
    window: string;
    windowLabel: string;
    usedPercent: number;
    threshold: number;
    action: "notify" | "continue" | "pause-new" | "switch-profile" | "pause-running" | "use-reset-credit";
    profileId?: string;
    resetsAt?: string;
    /** Whether these are the default rules (no rules of its own: notify at 85% and 100%). */
    defaults: boolean;
  };
  /**
   * A reset credit of a Codex / ChatGPT plan was spent, or the attempt ended without one (Codex's
   * outcome: reset, nothingToReset, noCredit, alreadyRedeemed; "failed": Codex could not be reached).
   */
  "usage:reset-credit": {
    account: string;
    label?: string;
    outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed" | "failed";
    creditId?: string;
    /** Who asked: a member, "Polpo", "mcp", or "rule" (a use-reset-credit rule). */
    by: string;
    /** Reset credits still available after it, when known. */
    remaining?: number;
    /** The highest used percent after it, when read again. */
    usedPercent?: number;
    error?: string;
  };
  /** An unused reset credit of a Codex / ChatGPT plan expires soon (creditExpiryNoticeDays before; once per credit). */
  "usage:reset-credit-expiring": {
    account: string;
    label?: string;
    creditId: string;
    expiresAt: string;
    title?: string;
    /** Whole days left. */
    days: number;
    /** Reset credits available on the account. */
    available: number;
  };
  /** A task did not start: its run would go through a gateway whose budget holds new runs (it stays pending). */
  "costs:gateway-hold": {
    taskId: string;
    title: string;
    agentName: string;
    gateway: string;
    label?: string;
    spentUsd: number;
    monthlyUsd: number;
    percent: number;
  };
  /** An external cost was reported (an API call, a lookup, a generated asset...) by an agent, a script or a person. */
  "costs:reported": {
    id: string;
    source: string;
    amountUsd: number;
    estimated?: boolean;
    taskId?: string;
    missionId?: string;
    agent?: string;
    reportedBy?: string;
  } & EventOrigin;
  /** A mission's image node is generating, made its image, or failed. */
  "media:node": {
    group: string;
    missionId?: string;
    node: string;
    status: "generating" | "done" | "failed";
    mediaId?: string;
    error?: string;
  };

  /**
   * A message of a WhatsApp Business channel changed status: Meta's status webhooks (sent,
   * delivered, read, failed), a send queued for approval, approved or rejected, an inbound message.
   */
  "channel:message-status": {
    channel: string;
    /** The message id (wamid, or the local id of a queued send). */
    messageId: string;
    status: string;
    direction: "in" | "out";
    /** The contact, masked (39•••••567). */
    contact?: string;
    error?: string;
    pricingCategory?: string;
  };
  /**
   * A structured WhatsApp Business event: a flow completed, an order, a payment, a button or list
   * reply, an address, a call permission answer, a reaction, a marketing preference, an account
   * update (quality, name review, templates, capabilities). `data` is the structured content.
   */
  "channel:wabiz-event": {
    channel: string;
    kind: string;
    /** The contact, masked (39•••••567). */
    contact?: string;
    messageId?: string;
    data: Record<string, unknown>;
  };
  /**
   * Telegram, beyond text: a place, a live location (and its moves: data.update), a contact card,
   * a poll, a dice, a sticker; an edited message, a reaction, a vote in a poll the bot sent.
   * `text` is the line the agent reads; `data` the structured content.
   */
  "channel:telegram-event": {
    channel: string;
    kind: "location" | "live_location" | "venue" | "contact" | "poll" | "dice" | "sticker" | "edited" | "reaction" | "poll_answer" | "payment" | "refund" | "app_data";
    chatId: string;
    threadId?: number;
    messageId?: number;
    from?: { id: string; name?: string };
    text: string;
    data: Record<string, unknown>;
    at: string;
  };
  /** A WhatsApp Business webhook delivery was recorded in the channel's event log, or its processing finished. */
  "channel:webhook": {
    channel: string;
    id: string;
    action: "recorded" | "updated";
    outcome: "accepted" | "ignored" | "rejected" | "error";
    eventType?: string;
  };

  // Company brain
  "brain:changed": import("./company-brain.js").BrainChangeEvent;

  // General
  "log": { level: "info" | "warn" | "error" | "debug"; message: string };
}

export type PolpoEvent = keyof PolpoEventMap;

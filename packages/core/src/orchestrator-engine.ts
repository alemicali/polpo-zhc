/**
 * OrchestratorEngine — pure orchestration logic extracted from the root Orchestrator.
 *
 * Contains:
 * - tick() loop + run() polling
 * - Result collection + assessment delegation
 * - Task, Agent, Mission, Memory, Approval, Checkpoint, Delay delegation facades
 * - Store accessors and status
 *
 * ZERO Node.js imports. All runtime-specific behavior is injected via
 * OrchestratorContext and the port interfaces defined below.
 */

import type { PolpoEvent, PolpoEventMap } from "./events.js";
import type { OrchestratorContext } from "./orchestrator-context.js";
import type { TaskManager, ResumedTask } from "./task-manager.js";
import type { AgentManager } from "./agent-manager.js";
import type { ApprovalManager } from "./approval-manager.js";
import type { Scheduler } from "./scheduler.js";
import type { SLAMonitor } from "./sla-monitor.js";
import type { QualityController } from "./quality-controller.js";
import type { EscalationManager } from "./escalation-manager.js";
import type { TaskStore } from "./task-store.js";
import type { RunStore } from "./run-store.js";
import type { MemoryStore } from "./memory-store.js";
import type { LogStore } from "./log-store.js";
import type { SessionStore } from "./session-store.js";
import type { TeamStore } from "./team-store.js";
import type { AgentStore } from "./agent-store.js";
import { agentMemoryScope } from "./memory-store.js";
import { isTerminalTaskStatus } from "./state-machine.js";
import { isValidBudgetUsd, missionSpentUsd, tasksOfMission } from "./mission-cost.js";
import { rateLimitCooldownsOf, rateLimitKey, rateLimitWaiting } from "./rate-limit.js";
import { parseComputers, type ComputerConfig } from "./computers.js";
import {
  addComputerLoad, agentQueueReason, anyComputerCap, computerLoads, computerQueueReason, instanceQueueReason, pickComputer, sameQueueReason,
  taskComputerTarget, taskSandboxLevels, externalQueueReason, type ComputerLoad, type TaskQueueReason,
} from "./computer-capacity.js";
import { ExternalWorkManager, isExternalAgent, type ExternalListPriceOf } from "./external-agents.js";
import type {
  PolpoConfig,
  AgentConfig,
  AgentUpdate,
  Task,
  TaskResult,
  TaskExpectation,
  ExpectedOutcome,
  Team,
  Mission,
  MissionStatus,
  MissionCheckpoint,
  MissionDelay,
  MissionQualityGate,
  RetryPolicy,
  ScopedNotificationRules,
  WorkOrigin,
  ApprovalRequest,
  ApprovalStatus,
  TaskKillResult,
} from "./types.js";

// ── Port Interfaces ──────────────────────────────────────────────────────
// These define what the engine needs from runtime-specific classes
// (TaskRunner, AssessmentOrchestrator, MissionExecutor) that live in the shell.

/**
 * Port for task spawning, result collection, and health monitoring.
 * Implemented by TaskRunner in the shell layer.
 */
export interface TaskRunnerPort {
  collectResults(onResult: (taskId: string, result: TaskResult) => Promise<void> | void): Promise<void>;
  enforceHealthChecks(): Promise<void>;
  /** `opts.computer`: the computer the scheduler picked among the agent's capped computers (computer-capacity.ts). */
  spawnForTask(task: Task, opts?: { computer?: string }): Promise<void>;
  syncProcessesFromRunStore(): Promise<void>;
  recoverOrphanedTasks(): Promise<number>;
}

/**
 * Port for the assessment pipeline.
 * Implemented by AssessmentOrchestrator in the shell layer.
 */
export interface AssessmentOrchestratorPort {
  handleResult(taskId: string, result: TaskResult): void;
  /** An external worker's completion: the same pipeline without question detection (absent: handleResult). */
  handleExternalResult?(taskId: string, result: TaskResult): Promise<void>;
  retryOrFail(taskId: string, task: Task, result: TaskResult): Promise<void>;
}

/**
 * Port for mission lifecycle management.
 * Implemented by MissionExecutor in the shell layer.
 */
export interface MissionExecutorPort {
  readonly ready: Promise<void>;
  saveMission(opts: { data: string; prompt?: string; name?: string; status?: MissionStatus; notifications?: ScopedNotificationRules; budgetUsd?: number; owner?: string; origin?: WorkOrigin }): Promise<Mission>;
  getMission(missionId: string): Promise<Mission | undefined>;
  getMissionByName(name: string): Promise<Mission | undefined>;
  getAllMissions(): Promise<Mission[]>;
  updateMission(missionId: string, updates: Partial<Omit<Mission, "id">>): Promise<Mission>;
  deleteMission(missionId: string): Promise<boolean>;
  executeMission(missionId: string, opts?: { requestedBy?: string; origin?: WorkOrigin }): Promise<{ tasks: Task[]; group: string }>;
  resumeMission(missionId: string, opts?: { retryFailed?: boolean }): Promise<{ retried: number; pending: number }>;
  getResumableMissions(): Promise<Mission[]>;
  cleanupCompletedGroups(tasks: Task[]): Promise<void>;
  getQualityGates(group: string): MissionQualityGate[];
  getCheckpoints(group: string): MissionCheckpoint[];
  restoreCheckpointDefinitions(group: string, missionData: string | undefined): Promise<MissionCheckpoint[]>;
  getBlockingCheckpoint(group: string, taskTitle: string, taskId: string, allTasks: Task[]): Promise<{ checkpoint: MissionCheckpoint; reachedAt: string } | undefined>;
  getDelays(group: string): MissionDelay[];
  getBlockingDelay(group: string, taskTitle: string, taskId: string, allTasks: Task[]): Promise<{ delay: MissionDelay; startedAt: string; expiresAt: string } | undefined>;
  getActiveCheckpoints(): Array<{ group: string; checkpointName: string; checkpoint: MissionCheckpoint; reachedAt: string }>;
  releaseGroupFlow(group: string): Promise<void>;
  getActiveDelays(): Array<{ group: string; delayName: string; delay: MissionDelay; startedAt: string; expiresAt: string }>;
  resumeCheckpoint(group: string, checkpointName: string, resolvedBy?: string): Promise<boolean>;
  /** Decision nodes (optional: an executor without them holds no task). */
  getBlockingDecision?(group: string, taskTitle: string, taskId: string, allTasks: Task[], missionData?: string): Promise<{ decision: import("./types.js").MissionDecision } | undefined>;
  hasPendingDecisions?(): boolean;
  /** Image nodes (optional: an executor without them holds no task). */
  getBlockingImage?(group: string, taskTitle: string, taskId: string, allTasks: Task[], missionData?: string): Promise<{ image: import("./media.js").MissionImage } | undefined>;
  hasPendingImages?(): boolean;
  /** A finished mission with open tasks goes back to active (optional: an executor without it leaves it as is). */
  reopenMissionWithOpenTasks?(mission: Mission, open: Array<Pick<Task, "id" | "title" | "status">>, why: string): Promise<Mission>;
  // Atomic mission data operations
  addMissionTask(missionId: string, task: { title: string; description: string; assignTo?: string; dependsOn?: string[]; expectations?: unknown[]; expectedOutcomes?: unknown[]; maxDuration?: number; retryPolicy?: { escalateAfter?: number; fallbackAgent?: string }; notifications?: unknown; sideEffects?: boolean; toolScope?: import("./task-tool-scope.js").TaskToolScope | null; engineOverride?: import("./task-engine-override.js").TaskEngineOverride | null }): Promise<Mission>;
  updateMissionTask(missionId: string, taskTitle: string, updates: { title?: string; description?: string; assignTo?: string; dependsOn?: string[]; expectations?: unknown[]; expectedOutcomes?: unknown[]; maxDuration?: number; retryPolicy?: { escalateAfter?: number; fallbackAgent?: string }; notifications?: unknown; sideEffects?: boolean; toolScope?: import("./task-tool-scope.js").TaskToolScope | null; engineOverride?: import("./task-engine-override.js").TaskEngineOverride | null }): Promise<Mission>;
  removeMissionTask(missionId: string, taskTitle: string): Promise<Mission>;
  reorderMissionTasks(missionId: string, titles: string[]): Promise<Mission>;
  addMissionCheckpoint(missionId: string, cp: { name: string; afterTasks: string[]; blocksTasks: string[]; notifyChannels?: string[]; message?: string }): Promise<Mission>;
  updateMissionCheckpoint(missionId: string, name: string, updates: { name?: string; afterTasks?: string[]; blocksTasks?: string[]; notifyChannels?: string[]; message?: string }): Promise<Mission>;
  removeMissionCheckpoint(missionId: string, name: string): Promise<Mission>;
  addMissionQualityGate(missionId: string, gate: { name: string; afterTasks: string[]; blocksTasks: string[]; minScore?: number; requireAllPassed?: boolean; condition?: string; notifyChannels?: string[] }): Promise<Mission>;
  updateMissionQualityGate(missionId: string, name: string, updates: { name?: string; afterTasks?: string[]; blocksTasks?: string[]; minScore?: number; requireAllPassed?: boolean; condition?: string; notifyChannels?: string[] }): Promise<Mission>;
  removeMissionQualityGate(missionId: string, name: string): Promise<Mission>;
  addMissionDelay(missionId: string, delay: { name: string; afterTasks: string[]; blocksTasks: string[]; duration: string; notifyChannels?: string[]; message?: string }): Promise<Mission>;
  updateMissionDelay(missionId: string, name: string, updates: { name?: string; afterTasks?: string[]; blocksTasks?: string[]; duration?: string; notifyChannels?: string[]; message?: string }): Promise<Mission>;
  removeMissionDelay(missionId: string, name: string): Promise<Mission>;
  addMissionTeamMember(missionId: string, member: { name: string; role?: string; model?: string; [key: string]: unknown }): Promise<Mission>;
  updateMissionTeamMember(missionId: string, memberName: string, updates: { name?: string; role?: string; model?: string; [key: string]: unknown }): Promise<Mission>;
  removeMissionTeamMember(missionId: string, memberName: string): Promise<Mission>;
  updateMissionNotifications(missionId: string, notifications: ScopedNotificationRules | null): Promise<Mission>;
}

/**
 * Port for deadlock analysis and resolution.
 * Implemented by the deadlock-resolver module in the shell layer.
 */
export interface DeadlockResolverPort {
  isResolving(): boolean;
  analyzeBlockedTasks(pending: Task[], allTasks: Task[]): { resolvable: unknown[]; unresolvable: unknown[] };
  resolveDeadlock(analysis: { resolvable: unknown[]; unresolvable: unknown[] }, facade: DeadlockFacade): Promise<void>;
}

/**
 * Minimal facade the deadlock resolver needs from the engine.
 * The shell's resolveDeadlock() originally took an Orchestrator —
 * this interface provides the same surface.
 */
export interface DeadlockFacade {
  getConfig(): PolpoConfig | null;
  getMemory(): Promise<string>;
  getStore(): TaskStore;
  emit<K extends PolpoEvent>(event: K, payload: PolpoEventMap[K]): boolean;
  forceFailTask(taskId: string, reason?: string): Promise<void>;
  addTask(opts: {
    title: string; description: string; assignTo: string;
    expectations?: TaskExpectation[]; expectedOutcomes?: ExpectedOutcome[];
    dependsOn?: string[]; group?: string;
  }): Promise<Task>;
}

/**
 * Port for the task watcher manager.
 * Implemented by TaskWatcherManager in the shell layer.
 */
export interface TaskWatcherManagerPort {
  // Engine only needs the type reference — watcher is wired in the shell
}

// ── Engine Dependencies ──────────────────────────────────────────────────

export interface OrchestratorEngineDeps {
  ctx: OrchestratorContext;
  taskManager: TaskManager;
  agentManager: AgentManager;
  missionExecutor: MissionExecutorPort;
  taskRunner: TaskRunnerPort;
  assessmentOrchestrator: AssessmentOrchestratorPort;
  approvalManager?: ApprovalManager;
  scheduler?: Scheduler;
  slaMonitor?: SLAMonitor;
  qualityController?: QualityController;
  escalationManager?: EscalationManager;
  deadlockResolver?: DeadlockResolverPort;
}

// ── Utility ──────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const POLL_INTERVAL = 5000; // 5s safety net (push notification is primary)

/** Task events that mean a task's status, group or existence may have changed. */
const TASK_CHANGE_EVENTS = ["task:transition", "task:created", "task:updated", "task:removed"] as const;
/** Above this many tasks touched during one tick, re-read all tasks instead of one by one. */
const MAX_TOUCHED_REFRESH = 25;

// ── OrchestratorEngine ──────────────────────────────────────────────────

/**
 * Pure orchestration engine — no Node.js dependencies.
 *
 * The root Orchestrator creates an instance of this class and delegates
 * all pure-logic methods to it, keeping Node.js-specific init/setup/shutdown
 * in the shell layer.
 */
export class OrchestratorEngine {
  private ctx: OrchestratorContext;
  private taskMgr: TaskManager;
  private agentMgr: AgentManager;
  private missionExec: MissionExecutorPort;
  private runner: TaskRunnerPort;
  private assessor: AssessmentOrchestratorPort;
  private approvalMgr?: ApprovalManager;
  private scheduler?: Scheduler;
  private slaMonitor?: SLAMonitor;
  private qualityController?: QualityController;
  private escalationMgr?: EscalationManager;
  private deadlockResolver?: DeadlockResolverPort;
  private stopped = false;
  /** Why each ready task waited for a slot at the last tick (agent, computer or instance cap). */
  private queueReasons = new Map<string, TaskQueueReason>();

  constructor(deps: OrchestratorEngineDeps) {
    this.ctx = deps.ctx;
    this.taskMgr = deps.taskManager;
    this.agentMgr = deps.agentManager;
    this.missionExec = deps.missionExecutor;
    this.runner = deps.taskRunner;
    this.assessor = deps.assessmentOrchestrator;
    this.approvalMgr = deps.approvalManager;
    this.scheduler = deps.scheduler;
    this.slaMonitor = deps.slaMonitor;
    this.qualityController = deps.qualityController;
    this.escalationMgr = deps.escalationManager;
    this.deadlockResolver = deps.deadlockResolver;
    this.external = new ExternalWorkManager({
      getTask: (id) => this.ctx.registry.getTask(id),
      getAllTasks: () => this.ctx.registry.getAllTasks(),
      updateTask: (id, updates) => this.ctx.registry.updateTask(id, updates),
      transition: (id, status) => this.ctx.registry.transition(id, status),
      unsafeSetStatus: (id, status, reason) => this.ctx.registry.unsafeSetStatus(id, status, reason),
      getAgent: (name) => this.agentMgr.findAgent(name),
      getAgents: () => this.agentMgr.getAgents(),
      waitingFor: (task, all) => this.taskWaitingFor(task, all),
      finish: async (taskId, result) => {
        if (this.assessor.handleExternalResult) await this.assessor.handleExternalResult(taskId, result);
        else this.assessor.handleResult(taskId, result);
      },
      emit: (event, payload) => { this.ctx.emitter.emit(event, payload as never); },
      listPrice: (model) => this.externalListPrice?.(model),
    });
  }

  /** Claims, heartbeats, completions and releases of external agents' tasks (external-agents.ts). */
  readonly external: ExternalWorkManager;
  /** Model list prices (the shell's price catalog) for an external run's pay-as-you-go equivalent. */
  private externalListPrice?: ExternalListPriceOf;
  setExternalListPrice(fn: ExternalListPriceOf | undefined): void { this.externalListPrice = fn; }

  // ── Mutable setters (for hot-reload) ─────────────────────────────────

  setScheduler(scheduler: Scheduler | undefined): void { this.scheduler = scheduler; }
  setSLAMonitor(slaMonitor: SLAMonitor | undefined): void { this.slaMonitor = slaMonitor; }
  setQualityController(qualityController: QualityController | undefined): void { this.qualityController = qualityController; }
  setEscalationManager(escalationManager: EscalationManager | undefined): void { this.escalationMgr = escalationManager; }
  setApprovalManager(approvalManager: ApprovalManager | undefined): void { this.approvalMgr = approvalManager; }
  setDeadlockResolver(deadlockResolver: DeadlockResolverPort | undefined): void { this.deadlockResolver = deadlockResolver; }

  // ── Core tick loop ───────────────────────────────────────────────────

  /**
   * Main supervisor loop. Runs until all tasks are done/failed.
   * In interactive mode, keeps running and waits for new tasks.
   *
   * @param interactive - Whether to keep running after all tasks complete
   * @param onBeforeLoop - Shell hook called before the loop starts (e.g. to install process handlers)
   * @param onAfterLoop - Shell hook called after the loop exits (e.g. to clean up process handlers)
   */
  async run(interactive: boolean, onBeforeLoop?: () => void, onAfterLoop?: () => void): Promise<void> {
    this.ctx.emitter.emit("orchestrator:started", {
      project: this.ctx.config.project,
      agents: (await this.agentMgr.getAgents()).map((a: AgentConfig) => a.name),
    });

    this.stopped = false;
    onBeforeLoop?.();

    // Supervisor loop
    let reason: "done" | "stopped" = "stopped";
    while (!this.stopped) {
      try {
        const allDone = await this.tick();
        if (allDone && !interactive) { reason = "done"; break; }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.ctx.emitter.emit("log", { level: "error", message: `[supervisor] Error in tick: ${message}` });
      }
      await sleep(POLL_INTERVAL);
    }

    this.ctx.emitter.emit("orchestrator:stopped", { reason });
    onAfterLoop?.();
  }

  /**
   * Single tick of the supervisor loop. Returns true when all work is done.
   */
  async tick(): Promise<boolean> {
    // Record the tasks changed in this process while the tick runs (from before the snapshot
    // read on), so the end-of-tick group cleanup sees fresh data for them without re-reading
    // every task. Changes made between ticks are already in the next tick's snapshot.
    const touched = new Set<string>();
    const touch = (payload: unknown): void => {
      const p = payload as { taskId?: string; task?: { id?: string } } | undefined;
      const id = p?.taskId ?? p?.task?.id;
      if (id) touched.add(id);
    };
    for (const event of TASK_CHANGE_EVENTS) this.ctx.emitter.on(event, touch);
    try {
      return await this.runTick(touched);
    } finally {
      for (const event of TASK_CHANGE_EVENTS) this.ctx.emitter.off(event, touch);
    }
  }

  private async runTick(touched: Set<string>): Promise<boolean> {
    // Scheduler checks FIRST — must run before early-return guards because
    // scheduled/recurring missions have zero tasks until triggered, and the
    // scheduler is what creates them via executeMission.
    this.scheduler?.check();

    let tasks = await this.ctx.registry.getAllTasks();
    if (tasks.length === 0) return !this.isStopped();

    // A task waiting on a cancelled one would never run: it is cancelled too (not failed, and not
    // a deadlock for the resolver to decide on).
    if (tasks.some(t => t.status === "cancelled") && (await this.taskMgr.cancelDependentsOfCancelled(tasks)) > 0) {
      tasks = await this.ctx.registry.getAllTasks();
    }

    const pending = tasks.filter(t => t.status === "pending");
    const awaitingApproval = tasks.filter(t => t.status === "awaiting_approval");
    const inProgress = tasks.filter(t => t.status === "in_progress" || t.status === "assigned" || t.status === "review");
    // paused tasks wait for a person: not scheduled, not finished (their mission does not complete)
    const paused = tasks.filter(t => t.status === "paused");

    // Check if all active tasks are terminal (done or failed)
    // draft tasks are excluded — they don't participate in orchestration
    // awaiting_approval tasks are NOT terminal — they're waiting for human action
    const activeTasks = tasks.filter(t => t.status !== "draft");
    const terminal = activeTasks.filter(t => isTerminalTaskStatus(t.status));
    if (activeTasks.length > 0 && terminal.length === activeTasks.length) {
      // Must run cleanup BEFORE returning — assessment transitions happen async
      // between ticks, so this may be the first tick that sees all tasks terminal.
      await this.missionExec.cleanupCompletedGroups(tasks);
      await this.runner.syncProcessesFromRunStore();
      return true;
    }

    // 1. Collect results from finished runners
    await this.runner.collectResults((id, res) => this.assessor.handleResult(id, res));

    // 2. Enforce health checks (timeouts + stale detection)
    await this.runner.enforceHealthChecks();

    // 2b. SLA deadline checks
    this.slaMonitor?.check();

    // 3. Spawn agents for ready tasks (skip tasks from cancelled/completed/paused missions)
    // Pending tasks of one mission share the lookup: resolved once per tick, like the task snapshot.
    const missionLookups = new Map<string, Promise<Mission | undefined>>();
    const lookupMission = (task: Task & { group: string }): Promise<Mission | undefined> => {
      // Resolve mission via direct ID (preferred) or group name (legacy fallback)
      const key = task.missionId ? `id:${task.missionId}` : `name:${task.group}`;
      let lookup = missionLookups.get(key);
      if (!lookup) {
        lookup = Promise.resolve(task.missionId
          ? this.ctx.registry.getMission?.(task.missionId)
          : this.ctx.registry.getMissionByName?.(task.group));
        missionLookups.set(key, lookup);
      }
      return lookup;
    };
    const readyList: Task[] = [];
    // Gates, checkpoints and delays name their tasks by title: match them only within the
    // task's own group, or another mission with the same titles (e.g. a second run of the same
    // playbook) decides whether this one's checkpoint was reached.
    const tasksByGroup = new Map<string, Task[]>();
    const tasksOfGroup = (group: string): Task[] => {
      let list = tasksByGroup.get(group);
      if (!list) { list = tasks.filter(t => t.group === group); tasksByGroup.set(group, list); }
      return list;
    };
    // A paused mission waits for a person (checkpoint, budget), it is not a deadlock.
    let waitingOnPausedMission = false;
    // Tasks waiting out a provider's rate limit (Task.rateLimit.retryAt): not a deadlock either.
    const now = Date.now();
    const rateLimitCooldowns = rateLimitCooldownsOf(pending, now);
    // Mission budgets: what each mission spent (its tasks' recorded runs), once per tick
    const budgetSettled = new Set<string>();
    const settleBudget = async (task: Task & { group: string }, mission: Mission): Promise<Mission> => {
      if (budgetSettled.has(mission.id)) return mission;
      budgetSettled.add(mission.id);
      const next = await this.settleMissionBudget(mission, tasks);
      if (next !== mission) missionLookups.set(task.missionId ? `id:${task.missionId}` : `name:${task.group}`, Promise.resolve(next));
      return next;
    };
    for (const task of pending) {
      let isReady = true;
      // rate limited: not started again before its retryAt (no retry was counted)
      if (rateLimitWaiting(task, now)) continue;
      if (task.group) {
        let mission = await lookupMission(task as Task & { group: string });
        // A pending task of a finished (completed / failed) mission: the mission was closed too early
        // or the task was made pending again by a path that did not reopen it (a status set by hand,
        // an escalation, a resume…). Reopen it instead of skipping the task for ever (seen live:
        // completed missions with pending QA / upload / fix steps, their chains stalled for hours).
        if (mission && (mission.status === "completed" || mission.status === "failed") && this.missionExec.reopenMissionWithOpenTasks) {
          mission = await this.missionExec.reopenMissionWithOpenTasks(mission, [task], "a pending task of a finished mission");
          missionLookups.set(task.missionId ? `id:${task.missionId}` : `name:${task.group}`, Promise.resolve(mission));
        }
        if (mission) mission = await settleBudget(task as Task & { group: string }, mission);
        const missionPaused = mission?.status === "paused";
        if (missionPaused) waitingOnPausedMission = true;
        if (await this.missionBlock(task as Task & { group: string }, mission, tasksOfGroup, isReady)) isReady = false;
      }
      if (isReady) {
        isReady = task.dependsOn.every(depId => {
          const dep = tasks.find(t => t.id === depId);
          return dep && dep.status === "done";
        });
      }
      if (isReady) readyList.push(task);
    }
    const ready = readyList;

    // Check for deadlock: no tasks ready, none running, but some pending
    // Don't consider it a deadlock if tasks are awaiting approval, blocked by checkpoints, or waiting on delays
    const hasActiveCheckpoints = this.missionExec.getActiveCheckpoints().length > 0;
    const hasActiveDelays = this.missionExec.getActiveDelays().length > 0 || !!this.missionExec.hasPendingDecisions?.() || !!this.missionExec.hasPendingImages?.();
    // A paused task is not a deadlock either: its dependents wait until it is resumed. Nor is a task
    // killed with cascade false: its dependents wait for its retry, or for dependsOn to be re-pointed.
    const waitingOnKeptCancel = pending.some((t) => t.dependsOn.some((id) => {
      const dep = tasks.find((x) => x.id === id);
      return dep?.status === "cancelled" && !!dep.cancellation?.keepDependents;
    }));
    if (ready.length === 0 && inProgress.length === 0 && pending.length > 0 && awaitingApproval.length === 0 && paused.length === 0 && !waitingOnKeptCancel && !hasActiveCheckpoints && !hasActiveDelays && !waitingOnPausedMission && rateLimitCooldowns.size === 0) {
      if (this.deadlockResolver) {
        // Async resolution already in progress — wait for next tick
        if (this.deadlockResolver.isResolving()) return false;

        const analysis = this.deadlockResolver.analyzeBlockedTasks(pending, tasks);

        if (analysis.resolvable.length > 0) {
          this.ctx.emitter.emit("deadlock:detected", {
            taskIds: pending.map(t => t.id),
            resolvableCount: analysis.resolvable.length,
          });

          // Build the facade that the deadlock resolver needs
          const facade = this.buildDeadlockFacade();

          // Async LLM resolution (same pattern as question detection)
          this.deadlockResolver.resolveDeadlock(analysis, facade).catch(async err => {
            this.ctx.emitter.emit("log", { level: "error", message: `Deadlock resolution failed: ${(err as Error).message}` });
            for (const t of pending) await this.forceFailTask(t.id, "deadlock resolution failed");
          });

          return false; // Don't terminate loop — resolution pending
        }
      }

      // Only missing deps (unresolvable) → force-fail all
      this.ctx.emitter.emit("orchestrator:deadlock", { taskIds: pending.map(t => t.id) });
      for (const t of pending) await this.forceFailTask(t.id, "deadlock: missing dependencies");
      return true;
    }

    // Concurrency-aware spawn loop
    const activeRuns = await this.ctx.runStore.getActiveRuns();
    const globalMax = this.ctx.config.settings.maxConcurrency ?? Infinity;
    let totalActive = activeRuns.length;

    // Per-agent active counts
    const agentActiveCounts = new Map<string, number>();
    for (const run of activeRuns) {
      agentActiveCounts.set(run.agentName, (agentActiveCounts.get(run.agentName) ?? 0) + 1);
    }

    // Computer caps (settings.computers[].maxConcurrentRuns): only when one is set
    let computers: ComputerConfig[] = [];
    try { computers = parseComputers(this.ctx.config.settings.computers); } catch { computers = []; }
    const computerCaps = anyComputerCap(computers);
    const computerLoadMap = computerCaps ? computerLoads(activeRuns, this.ctx.liveComputerSessions?.() ?? []) : new Map<string, ComputerLoad>();

    // Why each ready task waits for a slot this tick (task:queued when it changes)
    const reasons = new Map<string, TaskQueueReason>();
    const stamp = new Date(now).toISOString();
    const since = (taskId: string, next: TaskQueueReason): TaskQueueReason => {
      const prev = this.queueReasons.get(taskId);
      return sameQueueReason(prev, next) ? { ...next, since: prev!.since } : next;
    };

    // an external agent's tasks are never run here: they wait, ready, for an outside worker to claim
    // them (external-agents.ts). No slot: neither the instance's, the agent's nor a computer's cap
    // counts them; their queue reason says they wait for an outside worker.
    const externalAgents = new Set((await this.agentMgr.getAgents()).filter((a) => isExternalAgent(a)).map((a) => a.name));
    const spawnable = externalAgents.size ? ready.filter((t) => !externalAgents.has(t.assignTo)) : ready;
    if (externalAgents.size) {
      for (const t of ready) if (externalAgents.has(t.assignTo)) reasons.set(t.id, since(t.id, externalQueueReason(t.assignTo, stamp)));
    }

    let queued = 0;
    for (let i = 0; i < spawnable.length; i++) {
      const task = spawnable[i]!;
      // Global concurrency limit
      if (totalActive >= globalMax) {
        queued += spawnable.length - i;
        for (const rest of spawnable.slice(i)) reasons.set(rest.id, since(rest.id, instanceQueueReason(rest.assignTo, totalActive, globalMax, stamp)));
        break;
      }

      // Skip if already running
      const existingRun = await this.ctx.runStore.getRunByTaskId(task.id);
      if (existingRun && existingRun.status === "running") continue;

      // Per-agent concurrency limit
      const agentName = task.assignTo;
      const agentConfig = await this.agentMgr.findAgent(agentName);
      // a disabled agent takes no new work (a former clone migrated to a profile): its tasks wait
      if (agentConfig?.disabled) { queued++; continue; }
      if (isExternalAgent(agentConfig)) continue;

      // Provider cool-down: another task on the same engine and model waits out a rate limit, so a
      // new run there waits too (a task back from its own wait follows its own retryAt)
      if (rateLimitCooldowns.size > 0 && !task.rateLimit) {
        const until = rateLimitCooldowns.get(rateLimitKey(agentConfig, task.engineOverride?.model));
        if (until !== undefined && until > now) { queued++; continue; }
      }
      if (agentConfig?.maxConcurrency) {
        const running = agentActiveCounts.get(agentName) ?? 0;
        if (running >= agentConfig.maxConcurrency) {
          reasons.set(task.id, since(task.id, agentQueueReason(agentName, running, agentConfig.maxConcurrency, stamp)));
          queued++;
          continue;
        }
      }

      // Per-computer limit: the computer the run lands on (pinned, or the least loaded of the
      // agent's capped computers) must have a free slot too
      let computer: string | undefined;
      if (computerCaps && agentConfig) {
        const mission = task.group ? await lookupMission(task as Task & { group: string }) : undefined;
        const target = taskComputerTarget(taskSandboxLevels(task, mission), agentConfig, computers);
        const pick = pickComputer(target, computerLoadMap, computers);
        if (!pick.ok) {
          reasons.set(task.id, since(task.id, computerQueueReason(agentName, pick.full, stamp)));
          queued++;
          continue;
        }
        computer = pick.computer;
        const lands = computer ?? (target.kind === "pinned" ? target.computer : undefined);
        if (lands) addComputerLoad(computerLoadMap, lands, agentName);
      }

      await this.runner.spawnForTask(task, computer ? { computer } : undefined);
      totalActive++;
      agentActiveCounts.set(agentName, (agentActiveCounts.get(agentName) ?? 0) + 1);
    }
    this.publishQueueReasons(reasons);

    // Emit tick stats
    const done = tasks.filter(t => t.status === "done").length;
    const failed = tasks.filter(t => t.status === "failed").length;
    const cancelled = tasks.filter(t => t.status === "cancelled").length;
    this.ctx.emitter.emit("orchestrator:tick", {
      cancelled,
      pending: pending.length,
      running: inProgress.length,
      done,
      failed,
      queued,
      paused: paused.length,
    });

    // Clean up volatile agents for completed mission groups.
    // Use fresh data — assessment callbacks (async) may have transitioned
    // tasks to done/failed since the snapshot at the top of tick().
    await this.missionExec.cleanupCompletedGroups(await this.refreshTouchedTasks(tasks, touched));

    // Sync process list from RunStore for backward compat
    await this.runner.syncProcessesFromRunStore();

    return false;
  }

  /**
   * Why a pending task of a mission cannot start yet (undefined: nothing in its mission holds it):
   * its mission is cancelled, completed or paused, or a quality gate, a checkpoint, a delay, a
   * decision or an image node blocks it. The tick and the external claims share it. `checkGates`
   * false (the task is held already) still restores a paused mission's checkpoints, as the tick does.
   */
  private async missionBlock(
    task: Task & { group: string },
    mission: Mission | undefined,
    tasksOfGroup: (group: string) => Task[],
    checkGates = true,
  ): Promise<string | undefined> {
    let held: string | undefined;
    if (mission && (mission.status === "cancelled" || mission.status === "completed" || mission.status === "paused")) {
      held = `its mission (${mission.status})`;
    }
    const missionPaused = mission?.status === "paused";
    let ready = checkGates && !held;

    // Quality gates — a task may be blocked by a gate even if its dependencies are done
    if (ready && this.qualityController) {
      const gates = this.missionExec.getQualityGates(task.group);
      if (gates.length > 0) {
        const blocking = this.qualityController.getBlockingGate(mission?.id ?? task.group, task.title, task.id, gates, tasksOfGroup(task.group));
        if (blocking) { held = "a quality gate"; ready = false; }
      }
    }

    // Checkpoints — a task may be blocked by a checkpoint awaiting a person. Also for paused
    // missions: after a restart this re-activates the checkpoint that paused them, so it can be
    // seen and resumed again.
    if (ready || missionPaused) {
      const checkpoints = missionPaused
        ? await this.missionExec.restoreCheckpointDefinitions(task.group, mission?.data)
        : this.missionExec.getCheckpoints(task.group);
      if (checkpoints.length > 0) {
        const blockingCp = await this.missionExec.getBlockingCheckpoint(task.group, task.title, task.id, tasksOfGroup(task.group));
        // a checkpoint pauses its mission: name the checkpoint, the person's step that releases it
        if (blockingCp) { held = `the checkpoint "${blockingCp.checkpoint.name}"`; ready = false; }
      }
    }

    // Delays — a task may be blocked by a timed delay
    if (ready) {
      const delays = this.missionExec.getDelays(task.group);
      if (delays.length > 0) {
        const blockingDelay = await this.missionExec.getBlockingDelay(task.group, task.title, task.id, tasksOfGroup(task.group));
        if (blockingDelay) { held = `the delay "${blockingDelay.delay.name}" (until ${blockingDelay.expiresAt})`; ready = false; }
      }
    }

    // Decision nodes — a branch task waits for its decision (started once the after tasks finished)
    if (ready) {
      const blockingDecision = await this.missionExec.getBlockingDecision?.(task.group, task.title, task.id, tasksOfGroup(task.group), mission?.data);
      if (blockingDecision) { held = "a decision"; ready = false; }
    }

    // Image nodes — a task receiving an image waits for it (generated once the after tasks finished)
    if (ready) {
      const blockingImage = await this.missionExec.getBlockingImage?.(task.group, task.title, task.id, tasksOfGroup(task.group), mission?.data);
      if (blockingImage) held = "an image node";
    }
    return held;
  }

  /**
   * Why a pending task cannot start yet, as the tick decides it (undefined: it is ready): a
   * provider's rate limit, its mission (status, gates, checkpoints, delays, decision and image
   * nodes), dependencies not done. Read only: an external agent's worker asks it before a claim.
   */
  async taskWaitingFor(task: Task, allTasks?: Task[]): Promise<string | undefined> {
    if (task.status !== "pending") return `its status (${task.status})`;
    if (rateLimitWaiting(task, Date.now())) return `a provider's rate limit (until ${task.rateLimit?.retryAt ?? "later"})`;
    const tasks = allTasks ?? await this.ctx.registry.getAllTasks();
    if (task.group) {
      const mission = task.missionId ? await this.ctx.registry.getMission?.(task.missionId) : await this.ctx.registry.getMissionByName?.(task.group);
      const ofGroup = (group: string) => tasks.filter((t) => t.group === group);
      // a finished mission with a pending task is reopened by the tick: not a reason to wait here
      const effective = mission && (mission.status === "completed" || mission.status === "failed") ? { ...mission, status: "active" as const } : mission;
      const held = await this.missionBlock(task as Task & { group: string }, effective, ofGroup);
      if (held) return held;
    }
    const open = task.dependsOn.filter((depId) => tasks.find((t) => t.id === depId)?.status !== "done");
    if (open.length) {
      const names = open.map((id) => {
        const dep = tasks.find((t) => t.id === id);
        // killed with cascade false: it waits for that task's retry, or for dependsOn to change
        const kept = dep?.status === "cancelled" && dep.cancellation?.keepDependents ? " (cancelled without its dependents: retry it, or point dependsOn at another task)" : "";
        return `"${dep?.title ?? id}"${kept}`;
      });
      return `${open.length === 1 ? "its dependency" : "its dependencies"} ${names.join(", ")}`;
    }
    return undefined;
  }

  /**
   * The tick's task snapshot with the tasks changed since it was read replaced by fresh copies
   * (dropped if deleted, appended if created). Equivalent to re-reading every task for changes
   * made in this process; anything else (other processes, removals without an event) shows up
   * in the next tick's snapshot. Stores that don't emit task:transition for every status
   * change, or many changes at once, fall back to a full re-read.
   */
  private async refreshTouchedTasks(snapshot: Task[], touched: Set<string>): Promise<Task[]> {
    const evented = (this.ctx.registry as TaskStore & { __emitsTaskTransitionEvents?: boolean }).__emitsTaskTransitionEvents;
    if (!evented || touched.size > MAX_TOUCHED_REFRESH) return this.ctx.registry.getAllTasks();
    if (touched.size === 0) return snapshot;
    const fresh = new Map<string, Task | undefined>();
    for (const id of touched) fresh.set(id, await this.ctx.registry.getTask(id));
    const tasks: Task[] = [];
    for (const task of snapshot) {
      if (!fresh.has(task.id)) { tasks.push(task); continue; }
      const current = fresh.get(task.id);
      if (current) tasks.push(current);
      fresh.delete(task.id);
    }
    for (const created of fresh.values()) if (created) tasks.push(created);
    return tasks;
  }

  /** Build the minimal facade that the deadlock resolver needs. */
  private buildDeadlockFacade(): DeadlockFacade {
    return {
      getConfig: () => this.getConfig(),
      getMemory: () => this.getMemory(),
      getStore: () => this.getStore(),
      emit: (event, payload) => this.ctx.emitter.emit(event, payload),
      forceFailTask: (taskId: string, reason?: string) => this.forceFailTask(taskId, reason ?? "deadlock"),
      addTask: (opts) => this.addTask(opts),
    };
  }

  /** Replace the tick's queue reasons, announcing each that appeared, changed or went (task:queued). */
  private publishQueueReasons(next: Map<string, TaskQueueReason>): void {
    const prev = this.queueReasons;
    this.queueReasons = next;
    for (const [taskId, queue] of next) {
      if (!sameQueueReason(prev.get(taskId), queue)) this.ctx.emitter.emit("task:queued", { taskId, queue });
    }
    for (const taskId of prev.keys()) {
      if (!next.has(taskId)) this.ctx.emitter.emit("task:queued", { taskId, queue: null });
    }
  }

  /** Why a pending task waits for a free slot (its agent's, its computer's or the instance's cap), as of the last tick. */
  getQueueReason(taskId: string): TaskQueueReason | undefined { return this.queueReasons.get(taskId); }
  /** Every task waiting for a free slot, as of the last tick. */
  getQueueReasons(): ReadonlyMap<string, TaskQueueReason> { return this.queueReasons; }

  /** What each computer runs now: task runs plus live harness sessions, across all agents. */
  async getComputerLoads(): Promise<Map<string, ComputerLoad>> {
    return computerLoads(await this.ctx.runStore.getActiveRuns(), this.ctx.liveComputerSessions?.() ?? []);
  }

  // ── Stop control ────────────────────────────────────────────────────

  stop(): void { this.stopped = true; }
  isStopped(): boolean { return this.stopped; }

  // ── Task Management (delegates to TaskManager) ──────────────────────

  async addTask(opts: {
    title: string; description: string; assignTo: string;
    expectations?: TaskExpectation[]; expectedOutcomes?: ExpectedOutcome[];
    dependsOn?: string[]; group?: string; maxDuration?: number; retryPolicy?: RetryPolicy;
    notifications?: ScopedNotificationRules; sideEffects?: boolean; draft?: boolean; maxRetries?: number;
    toolScope?: import("./task-tool-scope.js").TaskToolScope;
    requestedBy?: string;
    agentVersion?: string;
    origin?: WorkOrigin;
    sandbox?: import("./sandbox.js").SandboxSettings | null;
    engineOverride?: import("./task-engine-override.js").TaskEngineOverride | null;
    outputStorage?: import("./outputs-storage.js").OutputStorageChoice | null;
    userContext?: import("./task-user-context.js").TaskUserContext;
  }): Promise<Task> { return this.taskMgr.addTask(opts); }

  async updateTaskDescription(taskId: string, description: string): Promise<void> { return this.taskMgr.updateTaskDescription(taskId, description); }
  async updateTaskAssignment(taskId: string, agentName: string): Promise<void> { return this.taskMgr.updateTaskAssignment(taskId, agentName); }
  async updateTaskEngineOverride(taskId: string, value: unknown): Promise<Task> { return this.taskMgr.updateTaskEngineOverride(taskId, value); }
  async checkTaskEngineOverride(agentName: string, agentVersion: string | undefined, value: unknown) { return this.taskMgr.checkEngineOverride(agentName, agentVersion, value); }
  async updateTaskExpectations(taskId: string, expectations: TaskExpectation[]): Promise<void> { return this.taskMgr.updateTaskExpectations(taskId, expectations); }
  async retryTask(taskId: string): Promise<void> { return this.taskMgr.retryTask(taskId); }
  async startDraftTask(taskId: string): Promise<Task> { return this.taskMgr.startDraftTask(taskId); }

  async sendDirection(
    taskId: string,
    message: string,
    opts?: { mode?: "auto" | "steer" | "follow_up" | "continue"; confirmSideEffects?: boolean },
  ) { return this.taskMgr.sendDirection(taskId, message, opts); }
  async listDirections(taskId: string) { return this.taskMgr.listDirections(taskId); }
  reassessTask(taskId: string): Promise<void> { return this.taskMgr.reassessTask(taskId); }
  async killTask(taskId: string, opts?: { by?: string; reason?: string; cascade?: boolean }): Promise<TaskKillResult | false> { return this.taskMgr.killTask(taskId, opts); }
  async pauseTask(taskId: string, opts?: Parameters<TaskManager["pauseTask"]>[1]): Promise<Task> { return this.taskMgr.pauseTask(taskId, opts); }
  async resumeTask(taskId: string, opts?: Parameters<TaskManager["resumeTask"]>[1]): Promise<ResumedTask> { return this.taskMgr.resumeTask(taskId, opts); }
  async deleteTask(taskId: string): Promise<boolean> { return this.ctx.registry.removeTask(taskId); }

  async abortGroup(group: string, missionId?: string, opts?: { by?: string; reason?: string }): Promise<number> {
    const count = await this.taskMgr.abortGroup(group, missionId, opts);
    // An aborted mission no longer waits at its checkpoints or delays.
    await this.missionExec.releaseGroupFlow(group);
    // Clean up any schedule tied to this mission group — resolve via task.missionId first
    const groupTasks = (await this.ctx.registry.getAllTasks()).filter(t => t.group === group);
    const mid = missionId ?? groupTasks.find(t => t.missionId)?.missionId;
    const mission = mid ? await this.ctx.registry.getMission?.(mid) : await this.ctx.registry.getMissionByName?.(group);
    if (mission) this.scheduler?.unregisterMission(mission.id);
    return count;
  }

  async clearTasks(filter: (task: Task) => boolean): Promise<number> { return this.taskMgr.clearTasks(filter); }
  async forceFailTask(taskId: string, reason?: string): Promise<void> { return this.taskMgr.forceFailTask(taskId, reason); }

  // ── Approval Management ─────────────────────────────────────────────

  async approveRequest(requestId: string, resolvedBy?: string, note?: string, resolution?: Parameters<ApprovalManager["approve"]>[3]): Promise<ApprovalRequest | null> {
    return (await this.approvalMgr?.approve(requestId, resolvedBy, note, resolution)) ?? null;
  }
  async rejectRequest(requestId: string, feedback: string, resolvedBy?: string, resolution?: Parameters<ApprovalManager["reject"]>[3]): Promise<ApprovalRequest | null> {
    return (await this.approvalMgr?.reject(requestId, feedback, resolvedBy, resolution)) ?? null;
  }
  async canRejectRequest(requestId: string): Promise<{ allowed: boolean; rejectionCount: number; maxRejections: number }> {
    return (await this.approvalMgr?.canReject(requestId)) ?? { allowed: false, rejectionCount: 0, maxRejections: 0 };
  }
  async getPendingApprovals(): Promise<ApprovalRequest[]> {
    return (await this.approvalMgr?.getPending()) ?? [];
  }
  async getAllApprovals(status?: ApprovalStatus): Promise<ApprovalRequest[]> {
    return (await this.approvalMgr?.getAll(status)) ?? [];
  }
  async getApprovalRequest(id: string): Promise<ApprovalRequest | undefined> {
    return this.approvalMgr?.getRequest(id);
  }

  // ── Store Accessors ─────────────────────────────────────────────────

  getStore(): TaskStore { return this.ctx.registry; }
  getRunStore(): RunStore { return this.ctx.runStore; }
  getMemoryStore(): MemoryStore { return this.ctx.memoryStore; }
  getConfig(): PolpoConfig | null { return this.ctx.config; }
  getLogStore(): LogStore | undefined { return this.ctx.logStore; }
  getSessionStore(): SessionStore | undefined { return this.ctx.sessionStore; }
  getTeamStore(): TeamStore { return this.ctx.teamStore; }
  getAgentStore(): AgentStore { return this.ctx.agentStore; }

  // ── Agent Management (delegates to AgentManager) ────────────────────

  async getAgents(): Promise<AgentConfig[]> { return this.agentMgr.getAgents(); }
  async getTeams(): Promise<Team[]> { return this.agentMgr.getTeams(); }
  async getTeam(name?: string): Promise<Team | undefined> { return this.agentMgr.getTeam(name); }
  async addTeam(team: Team): Promise<void> { return this.agentMgr.addTeam(team); }
  async removeTeam(name: string): Promise<boolean> { return this.agentMgr.removeTeam(name); }
  async renameTeam(oldName: string, newName: string): Promise<void> { return this.agentMgr.renameTeam(oldName, newName); }
  async addAgent(agent: AgentConfig, teamName?: string): Promise<void> { return this.agentMgr.addAgent(agent, teamName); }
  async removeAgent(name: string): Promise<boolean> { return this.agentMgr.removeAgent(name); }
  async updateAgent(name: string, updates: AgentUpdate): Promise<AgentConfig> { return this.agentMgr.updateAgent(name, updates); }
  async findAgentTeam(name: string): Promise<Team | undefined> { return this.agentMgr.findAgentTeam(name); }
  async addVolatileAgent(agent: AgentConfig, group: string): Promise<void> { return this.agentMgr.addVolatileAgent(agent, group); }
  async cleanupVolatileAgents(group: string): Promise<number> { return this.agentMgr.cleanupVolatileAgents(group); }

  // ── Mission Management (delegates to MissionExecutor) ───────────────

  async saveMission(opts: { data: string; prompt?: string; name?: string; status?: MissionStatus; notifications?: ScopedNotificationRules; budgetUsd?: number; owner?: string; origin?: WorkOrigin; outputStorage?: import("./outputs-storage.js").OutputStorageChoice }): Promise<Mission> { return this.missionExec.saveMission(opts); }
  async getMission(missionId: string): Promise<Mission | undefined> { return this.missionExec.getMission(missionId); }
  async getMissionByName(name: string): Promise<Mission | undefined> { return this.missionExec.getMissionByName(name); }
  async getAllMissions(): Promise<Mission[]> { return this.missionExec.getAllMissions(); }
  async updateMission(missionId: string, updates: Partial<Omit<Mission, "id">>): Promise<Mission> { return this.missionExec.updateMission(missionId, updates); }
  async deleteMission(missionId: string): Promise<boolean> {
    const result = await this.missionExec.deleteMission(missionId);
    if (result) this.scheduler?.unregisterMission(missionId);
    return result;
  }

  // ── Atomic Mission Data Operations (delegates to MissionExecutor) ───

  async addMissionTask(missionId: string, task: { title: string; description: string; assignTo?: string; dependsOn?: string[]; expectations?: unknown[]; expectedOutcomes?: unknown[]; maxDuration?: number; retryPolicy?: { escalateAfter?: number; fallbackAgent?: string }; notifications?: unknown; sideEffects?: boolean; toolScope?: import("./task-tool-scope.js").TaskToolScope | null; engineOverride?: import("./task-engine-override.js").TaskEngineOverride | null }): Promise<Mission> {
    return this.missionExec.addMissionTask(missionId, task);
  }
  async updateMissionTask(missionId: string, taskTitle: string, updates: { title?: string; description?: string; assignTo?: string; dependsOn?: string[]; expectations?: unknown[]; expectedOutcomes?: unknown[]; maxDuration?: number; retryPolicy?: { escalateAfter?: number; fallbackAgent?: string }; notifications?: unknown; sideEffects?: boolean; toolScope?: import("./task-tool-scope.js").TaskToolScope | null; engineOverride?: import("./task-engine-override.js").TaskEngineOverride | null }): Promise<Mission> {
    return this.missionExec.updateMissionTask(missionId, taskTitle, updates);
  }
  async removeMissionTask(missionId: string, taskTitle: string): Promise<Mission> {
    return this.missionExec.removeMissionTask(missionId, taskTitle);
  }
  async reorderMissionTasks(missionId: string, titles: string[]): Promise<Mission> {
    return this.missionExec.reorderMissionTasks(missionId, titles);
  }
  async addMissionCheckpoint(missionId: string, cp: { name: string; afterTasks: string[]; blocksTasks: string[]; notifyChannels?: string[]; message?: string }): Promise<Mission> {
    return this.missionExec.addMissionCheckpoint(missionId, cp);
  }
  async updateMissionCheckpoint(missionId: string, name: string, updates: { name?: string; afterTasks?: string[]; blocksTasks?: string[]; notifyChannels?: string[]; message?: string }): Promise<Mission> {
    return this.missionExec.updateMissionCheckpoint(missionId, name, updates);
  }
  async removeMissionCheckpoint(missionId: string, name: string): Promise<Mission> {
    return this.missionExec.removeMissionCheckpoint(missionId, name);
  }
  async addMissionQualityGate(missionId: string, gate: { name: string; afterTasks: string[]; blocksTasks: string[]; minScore?: number; requireAllPassed?: boolean; condition?: string; notifyChannels?: string[] }): Promise<Mission> {
    return this.missionExec.addMissionQualityGate(missionId, gate);
  }
  async updateMissionQualityGate(missionId: string, name: string, updates: { name?: string; afterTasks?: string[]; blocksTasks?: string[]; minScore?: number; requireAllPassed?: boolean; condition?: string; notifyChannels?: string[] }): Promise<Mission> {
    return this.missionExec.updateMissionQualityGate(missionId, name, updates);
  }
  async removeMissionQualityGate(missionId: string, name: string): Promise<Mission> {
    return this.missionExec.removeMissionQualityGate(missionId, name);
  }
  async addMissionDelay(missionId: string, delay: { name: string; afterTasks: string[]; blocksTasks: string[]; duration: string; notifyChannels?: string[]; message?: string }): Promise<Mission> {
    return this.missionExec.addMissionDelay(missionId, delay);
  }
  async updateMissionDelay(missionId: string, name: string, updates: { name?: string; afterTasks?: string[]; blocksTasks?: string[]; duration?: string; notifyChannels?: string[]; message?: string }): Promise<Mission> {
    return this.missionExec.updateMissionDelay(missionId, name, updates);
  }
  async removeMissionDelay(missionId: string, name: string): Promise<Mission> {
    return this.missionExec.removeMissionDelay(missionId, name);
  }
  async addMissionTeamMember(missionId: string, member: { name: string; role?: string; model?: string; [key: string]: unknown }): Promise<Mission> {
    return this.missionExec.addMissionTeamMember(missionId, member);
  }
  async updateMissionTeamMember(missionId: string, memberName: string, updates: { name?: string; role?: string; model?: string; [key: string]: unknown }): Promise<Mission> {
    return this.missionExec.updateMissionTeamMember(missionId, memberName, updates);
  }
  async removeMissionTeamMember(missionId: string, memberName: string): Promise<Mission> {
    return this.missionExec.removeMissionTeamMember(missionId, memberName);
  }
  async updateMissionNotifications(missionId: string, notifications: ScopedNotificationRules | null): Promise<Mission> {
    return this.missionExec.updateMissionNotifications(missionId, notifications);
  }

  // ── Shared Memory ──────────────────────────────────────────────────

  async hasMemory(): Promise<boolean> {
    return (await this.ctx.memoryStore?.exists()) ?? false;
  }

  async getMemory(): Promise<string> {
    return (await this.ctx.memoryStore?.get()) ?? "";
  }

  async saveMemory(content: string): Promise<void> {
    await this.ctx.memoryStore?.save(content);
  }

  async appendMemory(line: string): Promise<void> {
    await this.ctx.memoryStore?.append(line);
  }

  async updateMemory(oldText: string, newText: string): Promise<true | string> {
    if (!this.ctx.memoryStore) return "No memory store configured.";
    return this.ctx.memoryStore.update(oldText, newText);
  }

  // ── Agent Memory ───────────────────────────────────────────────────

  async hasAgentMemory(agentName: string): Promise<boolean> {
    return (await this.ctx.memoryStore?.exists(agentMemoryScope(agentName))) ?? false;
  }

  async getAgentMemory(agentName: string): Promise<string> {
    return (await this.ctx.memoryStore?.get(agentMemoryScope(agentName))) ?? "";
  }

  async saveAgentMemory(agentName: string, content: string): Promise<void> {
    await this.ctx.memoryStore?.save(content, agentMemoryScope(agentName));
  }

  async appendAgentMemory(agentName: string, line: string): Promise<void> {
    await this.ctx.memoryStore?.append(line, agentMemoryScope(agentName));
  }

  async updateAgentMemory(agentName: string, oldText: string, newText: string): Promise<true | string> {
    if (!this.ctx.memoryStore) return "No memory store configured.";
    return this.ctx.memoryStore.update(oldText, newText, agentMemoryScope(agentName));
  }

  // ── Mission Resume / Execute ───────────────────────────────────────

  async getResumableMissions(): Promise<Mission[]> { return this.missionExec.getResumableMissions(); }
  async resumeMission(missionId: string, opts?: { retryFailed?: boolean }): Promise<{ retried: number; pending: number }> { return this.missionExec.resumeMission(missionId, opts); }

  /**
   * A mission's budget against what its tasks spent (Task.runs): an active mission at or over its
   * budget pauses (pauseReason "budget": no new task starts, running ones finish) and says so
   * (mission:budget-exceeded, which notification rules can route); a mission the budget paused
   * goes on once the budget is raised or cleared (mission:budget-resumed). Returns the mission as
   * it is now.
   */
  private async settleMissionBudget(mission: Mission, allTasks: Task[]): Promise<Mission> {
    const budget = mission.budgetUsd;
    const hasBudget = isValidBudgetUsd(budget);
    const pausedByBudget = mission.status === "paused" && mission.pauseReason === "budget";
    if (!hasBudget && !pausedByBudget) return mission;
    if (mission.status !== "active" && !pausedByBudget) return mission;
    const spent = missionSpentUsd(tasksOfMission(mission, allTasks));
    const over = hasBudget && spent >= budget;
    if (over && mission.status === "active") {
      const reason = `spent $${spent.toFixed(2)} of its $${budget.toFixed(2)} budget: no new task starts until the budget is raised or cleared`;
      const updated = await this.missionExec.updateMission(mission.id, { status: "paused", pauseReason: "budget" });
      this.ctx.emitter.emit("mission:budget-exceeded", { missionId: mission.id, name: mission.name, spentUsd: spent, budgetUsd: budget, reason });
      this.ctx.emitter.emit("log", { level: "warn", message: `Mission "${mission.name}" paused: it ${reason}` });
      return updated;
    }
    if (!over && pausedByBudget) {
      const updated = await this.missionExec.updateMission(mission.id, { status: "active", pauseReason: undefined });
      this.ctx.emitter.emit("mission:budget-resumed", { missionId: mission.id, name: mission.name, spentUsd: spent, ...(hasBudget ? { budgetUsd: budget } : {}) });
      this.ctx.emitter.emit("log", { level: "info", message: `Mission "${mission.name}" goes on: ${hasBudget ? `budget raised to $${budget.toFixed(2)}` : "budget cleared"} (spent $${spent.toFixed(2)})` });
      return updated;
    }
    return mission;
  }
  async executeMission(missionId: string, opts?: { requestedBy?: string; origin?: WorkOrigin }): Promise<{ tasks: Task[]; group: string }> { return this.missionExec.executeMission(missionId, opts); }

  // ── Checkpoints ────────────────────────────────────────────────────

  getActiveCheckpoints() { return this.missionExec.getActiveCheckpoints(); }

  async resumeCheckpoint(group: string, checkpointName: string): Promise<boolean> {
    return this.missionExec.resumeCheckpoint(group, checkpointName);
  }

  async resumeCheckpointByMissionId(missionId: string, checkpointName: string): Promise<boolean> {
    const mission = await this.missionExec.getMission(missionId);
    if (!mission) return false;
    return this.missionExec.resumeCheckpoint(mission.name, checkpointName);
  }

  // ── Delays ─────────────────────────────────────────────────────────

  getActiveDelays() { return this.missionExec.getActiveDelays(); }

  // ── Recovery ───────────────────────────────────────────────────────

  async recoverOrphanedTasks(): Promise<number> { return this.runner.recoverOrphanedTasks(); }
}

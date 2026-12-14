import { nanoid } from "nanoid";
import type { OrchestratorContext } from "./orchestrator-context.js";
import type { AgentConfig, Task, TaskResult, RunnerConfig } from "./types.js";
import { agentMemoryScope } from "./memory-store.js";
import { reachableAgents, resolveAgentLines } from "./agent-lines.js";
import { remoteEgressProblem, tailnetEgressFor } from "./tailnet.js";
import { userContextProblem, userContextSandbox } from "./task-user-context.js";
import { agentEgressName, computerBrokenOf, computerContext, ephemeralMachineId, isEphemeralRemoteSandbox, normalizeSandboxSettings, normalizeTaskSandbox, resolveSandbox, SandboxVolumeGrantError, type EffectiveSandbox, type ResolvedSandboxVolume, type SandboxSettings } from "./sandbox.js";
import type { RunRecord } from "./run-store.js";
import { buildRunContext, finishRunContext, mergeRunContext, upsertTaskRun } from "./run-context.js";
import { applyTaskEngineOverride, describeTaskEngineOverride, normalizeTaskEngineOverride, type TaskEngineOverride } from "./task-engine-override.js";
import { taskEngineOverrideProblem } from "./task-engine-override-check.js";
import {
  budgetMonthStart, gatewayBudgetStatus, gatewaySpendFromRuns, resolveRunEngine,
  type EngineCatalog, type EngineMissionInput, type GatewayBudgetStatus, type RunEngineResolution,
} from "./engine-runtime.js";
import type { ModelGateway } from "./model-gateways.js";
import type { SubscriptionGateDecision } from "./subscription-usage.js";
import { engineCatalogOf } from "./engine-context.js";
import { activeExternalRun } from "./external-agents.js";
import {
  describeApproval, latestApprovalResolution, normalizeDependencyResultsSettings, renderDependencyResults, resolveDependencies,
  taskApprovals, type TaskApproval,
} from "./dependency-results.js";

// ── Pure path helpers (no node:path dependency) ─────────────────────────

/** Join path segments with '/'. */
function pathJoin(...parts: string[]): string {
  return parts
    .map((p, i) => (i === 0 ? p.replace(/\/+$/, "") : p.replace(/^\/+|\/+$/g, "")))
    .filter(Boolean)
    .join("/");
}

/** Return the directory portion of a path. */
function pathDirname(p: string): string {
  const idx = p.lastIndexOf("/");
  if (idx <= 0) return idx === 0 ? "/" : ".";
  return p.slice(0, idx);
}

/**
 * Spawns, monitors, and collects results from agent runner subprocesses.
 */
export class TaskRunner {
  private staleWarned = new Set<string>();
  /** Tasks already told they wait for an ephemeral machine (settings.sandbox.ephemeralMax): said once. */
  private ephemeralWaitLogged = new Set<string>();
  /** Last known activity snapshot per taskId, used to diff and emit SSE events */
  private lastActivity = new Map<string, string>();
  /** Tracks files already seen per task to emit incremental file:changed events */
  private knownFiles = new Map<string, Set<string>>();
  /** Outcome ids already announced per running task (task:outcome). */
  private knownOutcomes = new Map<string, Set<string>>();
  /** Compactions already announced per running task (context:compacted). */
  private knownCompactions = new Map<string, number>();
  /** The engine's run context last merged into the task, per run (Task.runs). */
  private knownRunContexts = new Map<string, string>();
  /** Tasks already announced as held by a gateway budget (task id → month). */
  private heldAnnounced = new Map<string, string>();
  /** This month's spend per gateway from the tasks' runs (when the shell gives no cost service), briefly cached. */
  private runSpendCache: { at: number; month: string; spend: Record<string, number> } | undefined;

  constructor(private ctx: OrchestratorContext) {}

  /** The instance's gateways and profiles (settings + derived from today's configuration), with this run's agent config. */
  private engineCatalog(agent: AgentConfig): Promise<EngineCatalog> {
    return engineCatalogOf(this.ctx, agent);
  }

  /** The task's mission document (missionId, else its group's mission), parsed; undefined without one. */
  private async missionDocOf(task: Task): Promise<(EngineMissionInput & { sandbox?: unknown; tasks?: Array<{ title?: string; sandbox?: unknown }> }) | undefined> {
    if (!task.missionId && !task.group) return undefined;
    try {
      const mission = task.missionId
        ? await this.ctx.registry.getMission?.(task.missionId)
        : await this.ctx.registry.getMissionByName?.(task.group!);
      return mission?.data ? JSON.parse(mission.data) : undefined;
    } catch { return undefined; }
  }

  /** A gateway's budget at this month's spend (the shell's cost service, else the tasks' recorded runs). */
  private async gatewayBudgetOf(g: ModelGateway): Promise<GatewayBudgetStatus | undefined> {
    if (!g.budget) return undefined;
    if (this.ctx.gatewayBudget) return this.ctx.gatewayBudget(g);
    const month = budgetMonthStart();
    const now = Date.now();
    if (!this.runSpendCache || this.runSpendCache.month !== month || now - this.runSpendCache.at > 30_000) {
      this.runSpendCache = { at: now, month, spend: gatewaySpendFromRuns(await this.ctx.registry.getAllTasks(), month) };
    }
    return gatewayBudgetStatus(g, this.runSpendCache.spend[g.id] ?? 0);
  }

  /** Fail a task that cannot start (before its run): the reason is its result. */
  /** A user's run that cannot start after it was set in progress (sandbox): it fails with the reason. */
  private async failRunForUser(task: Task, message: string): Promise<void> {
    this.ctx.emitter.emit("log", { level: "error", message: `[${task.id}] ${message}` });
    await this.ctx.registry.updateTask(task.id, { result: { exitCode: 1, stdout: "", stderr: message, duration: 0 } }).catch(() => undefined);
    await this.ctx.registry.transition(task.id, "failed").catch(() => undefined);
  }

  private async failBeforeRun(task: Task, message: string): Promise<void> {
    this.ctx.emitter.emit("log", { level: "error", message: `[${task.id}] ${message}` });
    await this.ctx.registry.transition(task.id, "assigned");
    await this.ctx.registry.transition(task.id, "in_progress");
    await this.ctx.registry.updateTask(task.id, { result: { exitCode: 1, stdout: "", stderr: message, duration: 0 } }).catch(() => undefined);
    await this.ctx.registry.transition(task.id, "failed");
  }

  /**
   * Pause a task whose run's cascade names a disabled engine profile, before any run: the record says
   * why (`pause.engineProfile`), no retry is spent; enabling the profile resumes it
   * (Orchestrator.resumeTasksPausedForEngineProfile).
   */
  private async pauseForDisabledProfile(task: Task, profileId: string): Promise<void> {
    const from = task.status;
    const reason = `Engine profile "${profileId}" is disabled: this task's runs are paused until it is enabled again (Settings → Engines), or until the task, its mission or its agent picks another profile`;
    await this.ctx.registry.updateTask(task.id, {
      pause: { at: new Date().toISOString(), from, by: "Polpo", reason, engineProfile: { id: profileId } },
    });
    try {
      await this.ctx.registry.transition(task.id, "paused");
    } catch {
      await this.ctx.registry.unsafeSetStatus(task.id, "paused", "disabled engine profile pause fallback");
    }
    this.ctx.emitter.emit("log", { level: "warn", message: `[${task.id}] Paused: ${reason}` });
    this.ctx.emitter.emit("task:paused", { taskId: task.id, title: task.title, from, reason, pausedBy: "Polpo" });
  }

  /**
   * Pause a task before its run because a usage rule of its subscription account says so: the
   * record says why (`pause.usage`) and, when the rule asks, when it resumes by itself
   * (`pause.autoResume`: the window's reset, the usage checked again first). No retry is spent.
   */
  private async pauseForUsage(task: Task, d: Extract<SubscriptionGateDecision, { action: "pause" }>): Promise<void> {
    const from = task.status;
    const now = Date.now();
    const at = d.resetsAt && Date.parse(d.resetsAt) > now ? d.resetsAt : new Date(now + 30 * 60_000).toISOString();
    await this.ctx.registry.updateTask(task.id, {
      pause: {
        at: new Date(now).toISOString(), from, by: "Polpo", reason: d.reason,
        usage: { account: d.account, window: d.window, usedPercent: d.usedPercent, threshold: d.threshold, ...(d.resetsAt ? { resetsAt: d.resetsAt } : {}) },
        ...(d.autoResume ? { autoResume: { at, check: { kind: "usage" as const, account: d.account, window: d.window, threshold: d.threshold }, setBy: "rule" } } : {}),
      },
    });
    try {
      await this.ctx.registry.transition(task.id, "paused");
    } catch {
      await this.ctx.registry.unsafeSetStatus(task.id, "paused", "subscription usage pause fallback");
    }
    this.ctx.emitter.emit("log", { level: "warn", message: `[${task.id}] Paused: ${d.reason}` });
    this.ctx.emitter.emit("task:paused", { taskId: task.id, title: task.title, from, reason: d.reason, pausedBy: "Polpo" });
  }

  /** The run's communication lines: who the agent may reach (and its manager), for its talk tools. */
  /** The approval gate requests of the given tasks, by task id (none without an approval store). */
  private async loadApprovals(taskIds: readonly string[]): Promise<Map<string, TaskApproval[]>> {
    const out = new Map<string, TaskApproval[]>();
    const store = this.ctx.approvalStore;
    if (!store) return out;
    for (const id of taskIds) {
      try {
        const requests = await store.listByTask(id);
        if (requests.length) out.set(id, taskApprovals(requests));
      } catch { /* best effort */ }
    }
    return out;
  }

  /**
   * The tailnet egress of an ephemeral remote machine (a Daytona/E2B sandbox made for this run):
   * the egress its sandbox asked for (task → mission → agent), else the agent's browserEgress. The
   * VM joins the tailnet as a remote computer does, under a node name of its own (`eph-<run>`).
   * Undefined when the run is not on an ephemeral machine, asks for no egress, or the proxy cannot
   * be reached from a VM (said in the log: the browser then goes out from the VM).
   */
  private ephemeralEgress(sandbox: EffectiveSandbox, agent: AgentConfig, runId: string, taskId: string): ReturnType<typeof tailnetEgressFor> {
    if (!isEphemeralRemoteSandbox(sandbox)) return undefined;
    const name = sandbox.egress ?? agent.browserEgress;
    if (!name) return undefined;
    const settings = this.ctx.config.settings;
    const machine = { id: ephemeralMachineId(runId), kind: sandbox.provider, egress: name };
    const egress = tailnetEgressFor(machine, settings, this.ctx.config.project);
    if (!egress) {
      const why = remoteEgressProblem(name, settings.egressProxies?.[name], settings) ?? "the proxy cannot be used from a VM";
      this.ctx.emitter.emit("log", { level: "warn", message: `[${taskId}] Egress "${name}" not applied to the ephemeral ${sandbox.provider} machine: ${why}` });
    }
    return egress;
  }

  /**
   * settings.sandbox.ephemeralMax: the instance already runs that many ephemeral remote machines
   * and this task would make one more (its sandbox resolved as the run would). Only read when the
   * cap is set.
   */
  private async ephemeralCapReached(task: Task, agent: AgentConfig): Promise<{ max: number; running: number } | undefined> {
    const instance = normalizeSandboxSettings(this.ctx.config.settings.sandbox);
    const max = instance?.ephemeralMax;
    if (max === undefined) return undefined;
    let mission: SandboxSettings | undefined;
    let own: SandboxSettings | undefined = normalizeTaskSandbox(task.sandbox);
    if (task.missionId || task.group) {
      try {
        const m = task.missionId ? await this.ctx.registry.getMission?.(task.missionId) : await this.ctx.registry.getMissionByName?.(task.group!);
        const doc = m?.data ? JSON.parse(m.data) as { sandbox?: unknown; tasks?: Array<{ title?: string; sandbox?: unknown }> } : undefined;
        mission = normalizeSandboxSettings(doc?.sandbox);
        own ??= normalizeTaskSandbox(doc?.tasks?.find((t) => t.title === task.title)?.sandbox);
      } catch { /* no mission sandbox */ }
    }
    let sandbox: EffectiveSandbox;
    try {
      sandbox = resolveSandbox(
        { instance, agent: normalizeSandboxSettings(agent.sandbox), mission, task: own },
        { scope: "task", agentTools: agent.allowedTools, available: this.ctx.sandboxProviders?.(), computers: computerContext(agent, this.ctx.config.settings) },
      );
    } catch { return undefined; }
    if (!isEphemeralRemoteSandbox(sandbox)) return undefined;
    const running = (await this.ctx.runStore.getActiveRuns()).filter((r) => isEphemeralRemoteSandbox(r.config?.sandbox)).length;
    return running >= max ? { max, running } : undefined;
  }

  private async agentLinesFor(agentName: string): Promise<Pick<RunnerConfig, "agentLines">> {
    try {
      const agents = await this.ctx.agentStore.getAgents();
      const self = agents.find((a) => a.name === agentName);
      if (!self) return {};
      const lines = resolveAgentLines(self, agents);
      return { agentLines: { reachable: reachableAgents(agentName, agents), ...(lines.manager ? { manager: lines.manager } : {}), mode: lines.mode } };
    } catch {
      return {};
    }
  }

  /**
   * Collect results from terminal runs and pass them to the callback.
   * The callback is typically the assessment pipeline (handleResult).
   */
  async collectResults(onResult: (taskId: string, result: TaskResult) => Promise<void> | void): Promise<void> {
    const terminalRuns = await this.ctx.runStore.getTerminalRuns();
    for (const run of terminalRuns) {
      const runSandbox = (run.config as { sandbox?: { provider?: string } } | undefined)?.sandbox;
      // remote VMs report their own release (pooled or deleted, running time) from the runner
      if (runSandbox?.provider && runSandbox.provider !== "daytona" && runSandbox.provider !== "e2b") {
        this.ctx.emitter.emit("sandbox:destroyed", {
          workspaceId: run.id, provider: runSandbox.provider,
          durationMs: Math.max(0, Date.now() - Date.parse(run.startedAt)), reason: run.status === "failed" ? "error" : "done",
        });
      }
      const recoveredContinuation = await this.recoverInterruptedDirections(run);
      const task = await this.ctx.registry.getTask(run.taskId);
      // A paused task: the run its pause stopped ends as "paused", never as a result (no review,
      // no retry). Its session and outcomes stay: resuming continues it.
      // The same for the run a pause stopped when the task was resumed before this tick collected
      // it (its continuation is queued, or it starts fresh): it is not a result of the resumed task.
      if (task?.status === "paused" || (task?.status === "pending" && task.pause?.runId === run.id)) {
        await this.finishPausedRun(run, task);
        continue;
      }
      // A run that failed because its computer is broken never applied its continuation (it is
      // queued again above): it is still the task's result, so the task is paused on the computer
      // (assessment) and the continuation runs once it is recovered. Superseding it instead started
      // the same continuation on the same broken computer again, in a loop.
      const brokenComputer = !!run.result && run.result.exitCode !== 0
        && !!computerBrokenOf(`${run.result.stderr}\n${run.result.stdout}`);
      const queuedContinuation = !brokenComputer && (task?.status === "pending" || recoveredContinuation) && this.ctx.taskControlStore
        ? (await this.ctx.taskControlStore.listDirections(run.taskId)).some(
            (direction) => direction.mode === "continue" && direction.status === "queued",
          )
        : false;
      if (queuedContinuation) {
        this.ctx.emitter.emit("log", {
          level: "info",
          message: `[${run.taskId}] Human continuation superseded terminal run ${run.id}`,
        });
        await this.finishTaskRun(run);
        await this.ctx.runStore.deleteRun(run.id);
        this.staleWarned.delete(run.taskId);
        continue;
      }

      // Close the run's entry in Task.runs (where and with what it ran), with what the engine reported
      await this.finishTaskRun(run);
      this.knownRunContexts.delete(run.id);

      // Persist sessionId on the task before deleting the run
      const sid = run.sessionId ?? run.activity.sessionId;
      if (sid) {
        try { await this.ctx.registry.updateTask(run.taskId, { sessionId: sid }); } catch { /* task may already be gone */ }
      }
      // Persist auto-collected outcomes on the task.
      // A new execution (retry, fix, Q&A re-run) REPLACES them: it produces its own definitive
      // outcomes (appending caused "exponential outcome" accumulation across retries/fix cycles).
      // A continuation ("continue" direction claimed by this run) builds on the previous runs'
      // work, so its outcomes are APPENDED to the task's (by id: never twice). Same for Polpo's
      // engine and the agent harnesses.
      if (run.outcomes && run.outcomes.length > 0) {
        try {
          const continued = this.ctx.taskControlStore
            ? (await this.ctx.taskControlStore.listDirections(run.taskId)).some((d) => d.mode === "continue" && d.runId === run.id)
            : false;
          let outcomes = run.outcomes;
          if (continued && task?.outcomes?.length) {
            const fresh = new Set(run.outcomes.map((o) => o.id));
            outcomes = [...task.outcomes.filter((o) => !fresh.has(o.id)), ...run.outcomes];
          }
          await this.ctx.registry.updateTask(run.taskId, { outcomes });
        } catch { /* task may already be gone */ }
      }
      if (run.result) {
        // A killed run must never be treated as successful — force exitCode=1
        // even if the adapter resolved cleanly before the kill took effect.
        if (run.status === "killed" && run.result.exitCode === 0) {
          run.result.exitCode = 1;
          run.result.stderr = (run.result.stderr ? run.result.stderr + "\n" : "") + "Run was killed (timeout or shutdown)";
        }
        // For killed runs, build a diagnosis from the activity log so the retry
        // prompt tells the agent exactly what went wrong (e.g. "you got stuck
        // running `python3 server.py &` for 120s").
        if (run.status === "killed") {
          const diagnosis = this.buildTimeoutDiagnosis(run);
          if (diagnosis) {
            run.result.stderr = (run.result.stderr ? run.result.stderr + "\n" : "") + diagnosis;
          }
        }
        await onResult(run.taskId, run.result);
      }
      await this.ctx.runStore.deleteRun(run.id);
      this.staleWarned.delete(run.taskId);
    }
  }

  /** The run a pause stopped: closed as "paused", its session and outcomes kept, no result. */
  private async finishPausedRun(run: RunRecord, task: Task): Promise<void> {
    await this.finishTaskRun(run, "paused");
    this.knownRunContexts.delete(run.id);
    const sid = run.sessionId ?? run.activity.sessionId;
    const patch: Partial<Task> = {};
    if (sid) patch.sessionId = sid;
    // what it produced before the pause stays; the continuation adds to it (by id: never twice)
    if (run.outcomes?.length) {
      const fresh = new Set(run.outcomes.map((o) => o.id));
      patch.outcomes = [...(task.outcomes ?? []).filter((o) => !fresh.has(o.id)), ...run.outcomes];
    }
    if (Object.keys(patch).length) {
      try { await this.ctx.registry.updateTask(run.taskId, patch); } catch { /* task may already be gone */ }
    }
    this.ctx.emitter.emit("log", { level: "info", message: `[${run.taskId}] Run ${run.id} stopped: the task is paused` });
    await this.ctx.runStore.deleteRun(run.id);
    this.staleWarned.delete(run.taskId);
  }

  /** Close a terminal run's entry in Task.runs (status, end, duration, exit code, engine report). */
  private async finishTaskRun(run: RunRecord, as?: "paused"): Promise<void> {
    try {
      const task = await this.ctx.registry.getTask(run.taskId);
      const entry = task?.runs?.find((r) => r.runId === run.id);
      if (!task || !entry) return;
      const status = as ?? (run.status === "running" ? "failed" : run.status);
      const finished = finishRunContext(entry, {
        status,
        endedAt: run.updatedAt,
        ...(run.result ? { exitCode: run.status === "killed" && !as ? 1 : run.result.exitCode, durationMs: run.result.duration || undefined } : {}),
      }, run.activity?.runContext);
      if (run.activity?.totalTokens && finished.cost?.tokens === undefined) finished.cost = { ...finished.cost, tokens: run.activity.totalTokens };
      await this.ctx.registry.updateTask(run.taskId, { runs: upsertTaskRun(task.runs, finished) });
    } catch { /* the run context is informational: never block the result */ }
  }

  /** Merge what a running engine reported (session, cost, VM id) into its Task.runs entry. */
  private async mergeTaskRun(run: RunRecord): Promise<void> {
    const rt = run.activity?.runContext;
    if (!rt) return;
    // write when something visible changed: not on every token (cost to the cent)
    const { cost, ...rest } = rt;
    const cents = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 100));
    const signature = JSON.stringify({ ...rest, h: cents(cost?.harnessUsd), m: cents(cost?.modelUsd) });
    if (this.knownRunContexts.get(run.id) === signature) return;
    this.knownRunContexts.set(run.id, signature);
    try {
      const task = await this.ctx.registry.getTask(run.taskId);
      const entry = task?.runs?.find((r) => r.runId === run.id);
      if (!task || !entry) return;
      await this.ctx.registry.updateTask(run.taskId, { runs: upsertTaskRun(task.runs, mergeRunContext(entry, rt)) });
    } catch { /* informational */ }
  }

  private async recoverInterruptedDirections(run: RunRecord): Promise<boolean> {
    const controlStore = this.ctx.taskControlStore;
    if (!controlStore) return false;

    let recoveredContinuation = false;
    const directions = await controlStore.listDirections(run.taskId);
    for (const direction of directions) {
      if (direction.runId !== run.id || (direction.status !== "queued" && direction.status !== "delivered")) continue;
      if (direction.mode === "continue") {
        await controlStore.requeueDirection(direction.id);
        recoveredContinuation = true;
      } else {
        await controlStore.failDirection(direction.id, "Runner stopped before the direction was applied");
      }
    }

    if (recoveredContinuation) {
      const task = await this.ctx.registry.getTask(run.taskId);
      // a paused task keeps the continuation queued: it runs when the task is resumed
      if (task && task.status !== "draft" && task.status !== "awaiting_approval" && task.status !== "paused") {
        await this.ctx.registry.unsafeSetStatus(
          run.taskId,
          "pending",
          "recover interrupted human continuation",
        );
      }
    }
    return recoveredContinuation;
  }

  /**
   * Read the JSONL activity log for a killed run and produce a human-readable
   * diagnosis of what the agent was doing when it timed out.
   * This gets appended to stderr so buildRetryPrompt includes it automatically.
   */
  private buildTimeoutDiagnosis(run: RunRecord): string | null {
    try {
      // Use the context port to read log content (shell provides the implementation)
      const content = this.ctx.readRunLog?.(run.id);
      if (!content) return null;

      const lines = content.trim().split("\n");
      // Parse last N entries (skip header)
      const entries: Array<Record<string, unknown>> = [];
      for (const line of lines) {
        try { entries.push(JSON.parse(line)); } catch { /* skip malformed */ }
      }
      if (entries.length === 0) return null;

      // Gather stats
      const toolUses = entries.filter(e => e.type === "tool_use");
      const toolResults = entries.filter(e => e.type === "tool_result");
      const assistantMsgs = entries.filter(e => e.type === "assistant");
      const activitySnaps = entries.filter(e => e.event === "activity");

      // Find the last tool_use (likely the one that blocked)
      const lastToolUse = toolUses[toolUses.length - 1];
      const lastToolResult = toolResults[toolResults.length - 1];

      // Check if last tool_use has no matching result (= it was the blocking call)
      const lastToolId = lastToolUse?.toolId as string | undefined;
      const lastResultId = lastToolResult?.toolId as string | undefined;
      const wasBlocking = lastToolId && lastToolId !== lastResultId;

      // Get activity stats from last snapshot
      const lastSnap = activitySnaps[activitySnaps.length - 1];
      const snapData = lastSnap?.data as Record<string, unknown> | undefined;

      const parts = [
        ``,
        `TIMEOUT DIAGNOSIS:`,
        `- Total tool calls attempted: ${toolUses.length}`,
        `- Total tool results received: ${toolResults.length}`,
        `- Files created: ${(snapData?.filesCreated as string[] | undefined)?.length ?? 0}`,
        `- Files edited: ${(snapData?.filesEdited as string[] | undefined)?.length ?? 0}`,
      ];

      if (wasBlocking && lastToolUse) {
        const tool = lastToolUse.tool as string;
        const input = lastToolUse.input as Record<string, unknown> | undefined;
        parts.push(
          ``,
          `BLOCKED ON: tool="${tool}"`,
        );
        if (tool === "bash" && input?.command) {
          const cmd = String(input.command);
          parts.push(
            `Command that hung: ${cmd.slice(0, 500)}`,
            ``,
            `DO NOT repeat this command. It blocks forever.`,
            `If you need to start a server, use: nohup <cmd> > /tmp/server.log 2>&1 & echo "PID=$!"`,
            `Then verify with a SEPARATE bash call: curl --max-time 5 http://127.0.0.1:<port>/`,
            `NEVER combine server start + verification in one command.`,
            `NEVER use lsof or netstat to check servers — use curl.`,
          );
        } else {
          parts.push(`Input: ${JSON.stringify(input ?? {}).slice(0, 500)}`);
        }
      } else {
        // Last tool completed — agent might have been in a loop or LLM was slow
        const lastAssistant = assistantMsgs[assistantMsgs.length - 1];
        if (lastAssistant?.text) {
          parts.push(`Last agent message: ${String(lastAssistant.text).slice(0, 300)}`);
        }
        if (lastToolUse) {
          parts.push(`Last completed tool: ${lastToolUse.tool}`);
        }
      }

      // List files created so agent knows what's already done
      const filesCreated = (snapData?.filesCreated as string[] | undefined) ?? [];
      const filesEdited = (snapData?.filesEdited as string[] | undefined) ?? [];
      if (filesCreated.length > 0 || filesEdited.length > 0) {
        parts.push(``, `WORK ALREADY DONE (do not redo):`);
        if (filesCreated.length > 0) parts.push(`Created: ${filesCreated.join(", ")}`);
        if (filesEdited.length > 0) parts.push(`Edited: ${filesEdited.join(", ")}`);
      }

      return parts.join("\n");
    } catch {
      return null;
    }
  }

  /**
   * Enforce task timeouts and detect stale agents via RunStore active runs.
   * - Hard kill at maxDuration (or default taskTimeout)
   * - Warn at staleThreshold, kill at 2x staleThreshold
   */
  async enforceHealthChecks(): Promise<void> {
    const defaultTimeout = this.ctx.config.settings.taskTimeout ?? 30 * 60 * 1000;
    const staleThreshold = this.ctx.config.settings.staleThreshold ?? 5 * 60 * 1000;

    const activeRuns = await this.ctx.runStore.getActiveRuns();
    for (const run of activeRuns) {
      // 0. The runner process is gone (crashed, killed by the system) but the run is still open:
      // fail it now instead of waiting for the stale check, so retries start right away.
      if (run.status === "running" && run.pid > 0 && !this.isProcessAlive(run.pid)) {
        const elapsed = Date.now() - new Date(run.startedAt).getTime();
        this.ctx.emitter.emit("log", { level: "error", message: `[${run.taskId}] Runner process ${run.pid} exited unexpectedly` });
        await this.ctx.runStore.completeRun(run.id, "failed", {
          exitCode: 1, stdout: "", duration: elapsed,
          stderr: `The agent process (pid ${run.pid}) exited unexpectedly without reporting a result. It may have crashed or been killed by the system; its error output is in .polpo/tmp/run-${run.id}.stderr.log.`,
        });
        this.staleWarned.delete(run.taskId);
        continue;
      }

      // 1. Task timeout (hard kill)
      const task = await this.ctx.registry.getTask(run.taskId);
      const timeout = task?.maxDuration ?? defaultTimeout;
      if (timeout > 0) {
        const elapsed = Date.now() - new Date(run.startedAt).getTime();
        if (elapsed > timeout) {
          this.ctx.emitter.emit("log", { level: "warn", message: `[${run.taskId}] Timed out (${Math.round(elapsed / 1000)}s)` });
          this.ctx.emitter.emit("task:timeout", { taskId: run.taskId, elapsed, timeout });
          if (run.pid > 0) {
            try { this.ctx.spawner.kill(run.pid); } catch { /* already dead */ }
          }
          // Mark run as killed so we don't retry every tick
          await this.ctx.runStore.completeRun(run.id, "killed", {
            exitCode: 1, stdout: "", stderr: `Timed out after ${Math.round(elapsed / 1000)}s`, duration: elapsed,
          });
          this.staleWarned.delete(run.taskId);
          continue;
        }
      }

      // 2. Stale detection (warning at 1x, kill at 2x)
      if (staleThreshold > 0 && run.activity.lastUpdate) {
        const idle = Date.now() - new Date(run.activity.lastUpdate).getTime();

        if (idle > staleThreshold * 2) {
          this.ctx.emitter.emit("log", { level: "error", message: `[${run.taskId}] Agent unresponsive for ${Math.round(idle / 1000)}s — killing` });
          this.ctx.emitter.emit("agent:stale", { taskId: run.taskId, agentName: run.agentName, idleMs: idle, action: "killed" });
          if (run.pid > 0) {
            try { this.ctx.spawner.kill(run.pid); } catch { /* already dead */ }
          }
          // Mark run as killed so we don't retry every tick
          await this.ctx.runStore.completeRun(run.id, "killed", {
            exitCode: 1, stdout: "", stderr: `Agent unresponsive for ${Math.round(idle / 1000)}s`, duration: idle,
          });
          this.staleWarned.delete(run.taskId);
        } else if (idle > staleThreshold && !this.staleWarned.has(run.taskId)) {
          this.ctx.emitter.emit("agent:stale", { taskId: run.taskId, agentName: run.agentName, idleMs: idle, action: "warning" });
          this.ctx.emitter.emit("log", { level: "warn", message: `[${run.taskId}] Agent idle for ${Math.round(idle / 1000)}s — may be stuck` });
          this.staleWarned.add(run.taskId);
        }
      }
    }
  }

  /** Sync process list from RunStore into the old processes table for backward compat.
   *  Also emits `agent:activity` SSE events when activity changes (diff-based). */
  async syncProcessesFromRunStore(): Promise<void> {
    const active = await this.ctx.runStore.getActiveRuns();

    // Emit agent:activity for each run whose activity snapshot changed
    const seenTaskIds = new Set<string>();
    for (const r of active) {
      seenTaskIds.add(r.taskId);
      const snapshot = JSON.stringify(r.activity);
      const prev = this.lastActivity.get(r.taskId);
      if (prev !== snapshot) {
        this.lastActivity.set(r.taskId, snapshot);
        this.ctx.emitter.emit("agent:activity", {
          taskId: r.taskId,
          agentName: r.agentName,
          tool: r.activity.lastTool,
          file: r.activity.lastFile,
          summary: r.activity.summary,
        });

        // Emit file:changed for newly created/edited files
        let known = this.knownFiles.get(r.taskId);
        if (!known) { known = new Set(); this.knownFiles.set(r.taskId, known); }
        for (const f of r.activity.filesCreated ?? []) {
          if (!known.has(f)) {
            known.add(f);
            this.ctx.emitter.emit("file:changed", { path: f, dir: pathDirname(f), action: "created", source: "agent" });
          }
        }
        for (const f of r.activity.filesEdited ?? []) {
          if (!known.has(f)) {
            known.add(f);
            this.ctx.emitter.emit("file:changed", { path: f, dir: pathDirname(f), action: "modified", source: "agent" });
          }
        }
      }
    }

    // The engine's report of where and with what it runs (harness session, cost, VM id) -> Task.runs
    for (const r of active) await this.mergeTaskRun(r);

    // Announce outcomes as the agent registers them, not only when the task ends
    for (const r of active) {
      if (!r.outcomes?.length) continue;
      let known = this.knownOutcomes.get(r.taskId);
      if (!known) { known = new Set(); this.knownOutcomes.set(r.taskId, known); }
      const fresh = r.outcomes.filter((o) => !known!.has(o.id));
      if (fresh.length === 0) continue;
      for (const o of fresh) known.add(o.id);
      this.ctx.emitter.emit("task:outcome", {
        taskId: r.taskId,
        outcomes: fresh.map((o) => ({ id: o.id, type: o.type, label: o.label, ...(o.mimeType ? { mimeType: o.mimeType } : {}), ...(o.path ? { path: o.path } : {}) })),
      });
    }

    // Announce context compactions of running agents; their durable facts go to the agent's memory
    for (const r of active) {
      const count = r.activity.compactions ?? 0;
      if (count <= (this.knownCompactions.get(r.taskId) ?? 0) || !r.activity.lastCompaction) continue;
      this.knownCompactions.set(r.taskId, count);
      const { at: _at, durableFacts, ...info } = r.activity.lastCompaction;
      let savedFacts = 0;
      if (durableFacts?.length) {
        // a user's run (agent endpoint): its facts are that user's, never the agent's
        const userScope = (await this.ctx.registry.getTask(r.taskId).catch(() => undefined))?.userContext?.memoryScope;
        const scope = userScope ?? agentMemoryScope(r.agentName);
        // incremental summaries repeat earlier facts: only new ones, a few per compaction
        const known = ((await this.ctx.memoryStore.get(scope).catch(() => "")) ?? "").toLowerCase();
        for (const fact of durableFacts.slice(0, 10)) {
          const line = fact.length > 300 ? `${fact.slice(0, 297)}...` : fact;
          if (known.includes(line.toLowerCase())) continue;
          try { await this.ctx.memoryStore.append(line, scope); savedFacts += 1; } catch { /* memory is best effort */ }
        }
      }
      this.ctx.emitter.emit("context:compacted", {
        scope: "task", taskId: r.taskId, runId: r.id, agentName: r.agentName, ...info,
        ...(savedFacts ? { savedFacts } : {}),
      });
    }

    // Cleanup stale entries for tasks no longer active
    for (const taskId of this.knownCompactions.keys()) if (!seenTaskIds.has(taskId)) this.knownCompactions.delete(taskId);
    for (const taskId of this.lastActivity.keys()) {
      if (!seenTaskIds.has(taskId)) {
        this.lastActivity.delete(taskId);
        this.knownFiles.delete(taskId);
      }
    }
    for (const taskId of this.knownOutcomes.keys()) if (!seenTaskIds.has(taskId)) this.knownOutcomes.delete(taskId);

    await this.ctx.registry.setState({
      processes: active.map(r => ({
        agentName: r.agentName,
        pid: r.pid,
        taskId: r.taskId,
        startedAt: r.startedAt,
        alive: true,
        activity: r.activity,
      })),
    });
  }

  /**
   * Recover tasks left in limbo from a previous crash.
   * Resets orphaned tasks to pending WITHOUT burning retry count.
   */
  async recoverOrphanedTasks(): Promise<number> {
    // Check RunStore active runs first
    const activeRuns = await this.ctx.runStore.getActiveRuns();
    for (const run of activeRuns) {
      if (this.isProcessAlive(run.pid)) {
        // Runner still alive — leave it running, work is NOT lost!
        this.ctx.emitter.emit("log", { level: "info", message: `Runner PID ${run.pid} still alive for task ${run.taskId} — reconnecting` });
      } else {
        // Runner died — clean up the run record
        await this.recoverInterruptedDirections(run);
        await this.ctx.runStore.completeRun(run.id, "failed", {
          exitCode: 1, stdout: "", stderr: "Runner process died", duration: 0,
        });
        const paused = (await this.ctx.registry.getTask(run.taskId))?.status === "paused";
        await this.finishTaskRun({ ...run, status: "failed", result: { exitCode: 1, stdout: "", stderr: "Runner process died", duration: 0 } }, paused ? "paused" : undefined);
        await this.ctx.runStore.deleteRun(run.id);
      }
    }

    // Backward compat: kill orphan OS processes from old processes table
    const state = await this.ctx.registry.getState();
    for (const proc of state.processes) {
      if (proc.pid > 0 && proc.alive) {
        this.killOrphanProcess(proc.pid, proc.agentName);
      }
    }

    const tasks = await this.ctx.registry.getAllTasks();
    const orphanStates: Set<string> = new Set(["assigned", "in_progress", "review"]);
    let recovered = 0;

    for (const task of tasks) {
      if (!orphanStates.has(task.status)) continue;
      // claimed by an outside worker (an external agent's task): it runs outside Polpo, not orphaned
      if (activeExternalRun(task)) continue;

      // Check if there's a live runner for this task
      const run = await this.ctx.runStore.getRunByTaskId(task.id);
      if (run && run.status === "running" && this.isProcessAlive(run.pid)) {
        // Runner still working — skip recovery for this task
        continue;
      }

      // Recover: reset to pending WITHOUT incrementing retries.
      // Shutdown interrupts are not real failures — unsafeSetStatus bypasses
      // transition(failed → pending) which would burn a retry.
      this.ctx.emitter.emit("task:recovered", { taskId: task.id, title: task.title, previousStatus: task.status });
      await this.ctx.registry.unsafeSetStatus(task.id, "pending", "orphan recovery — shutdown interrupt");
      recovered++;
    }

    // Clear stale process list
    if (recovered > 0 || tasks.some(t => orphanStates.has(t.status))) {
      await this.ctx.registry.setState({ processes: [] });
    }

    return recovered;
  }

  isProcessAlive(pid: number): boolean {
    return this.ctx.spawner.isAlive(pid);
  }

  async spawnForTask(task: Task, opts?: { computer?: string }): Promise<void> {
    // production's config, or the published version the task is pinned to (agentVersion)
    let agent: AgentConfig | undefined;
    let agentVersion: string | undefined;
    let resolveError: string | undefined;
    if (this.ctx.agentVersions) {
      try {
        const resolved = await this.ctx.agentVersions.resolve(task.assignTo, task.agentVersion);
        agent = resolved?.agent;
        agentVersion = resolved?.version;
      } catch (err) {
        resolveError = err instanceof Error ? err.message : String(err);
      }
    } else {
      agent = await this.ctx.agentStore.getAgent(task.assignTo);
    }
    if (!agent) {
      this.ctx.emitter.emit("log", { level: "error", message: resolveError
        ? `[${task.id}] ${resolveError} (task "${task.title}")`
        : `No agent "${task.assignTo}" for task "${task.title}"` });
      await this.ctx.registry.transition(task.id, "assigned");
      await this.ctx.registry.transition(task.id, "in_progress");
      await this.ctx.registry.transition(task.id, "failed");
      return;
    }

    // Engine profiles: the cascade instance → agent → mission → mission per-agent → task → run
    // (engine-runtime.ts). A run with a profile somewhere in it runs the resolved engine (the agent's
    // identity, skills, vault, grants and computers stay); otherwise the agent's own configuration
    // runs exactly as before and the resolution is only recorded (its snapshot, profile, gateway).
    const missionDoc = await this.missionDocOf(task);
    const baseAgent = agent;
    let engineRun: RunEngineResolution<AgentConfig> | undefined;
    let catalog: EngineCatalog | undefined;
    try {
      catalog = await this.engineCatalog(agent);
      engineRun = resolveRunEngine({ catalog, agent, mission: missionDoc, task, at: new Date().toISOString() });
    } catch (err) {
      this.ctx.emitter.emit("log", { level: "warn", message: `[${task.id}] engine profiles not resolved: ${err instanceof Error ? err.message : String(err)}` });
    }
    if (engineRun?.profileDriven) {
      // the safety switch: a disabled profile anywhere in the cascade pauses the task (never another
      // engine instead); enabling the profile again resumes it
      const disabled = engineRun.resolved.disabledProfiles?.[0];
      if (disabled) {
        await this.pauseForDisabledProfile(task, disabled);
        return;
      }
      if (engineRun.problem) {
        await this.failBeforeRun(task, `Engine profile: ${engineRun.problem}. Fix the profile or gateway (Settings → Engines), or change the task's / mission's / agent's profile.`);
        return;
      }
      for (const w of engineRun.resolved.warnings) this.ctx.emitter.emit("log", { level: "warn", message: `[${task.id}] engine: ${w}` });
      agent = engineRun.agent;
    }

    // Gateway budget: a "hold-new" level reached makes new runs through the gateway wait (the task
    // stays pending); running runs are never stopped.
    const gateway = engineRun?.resolved.gateway ? catalog?.gateways.find((g) => g.id === engineRun!.resolved.gateway) : undefined;
    if (gateway?.budget) {
      let status: GatewayBudgetStatus | undefined;
      try { status = await this.gatewayBudgetOf(gateway); } catch { status = undefined; }
      if (status?.holdsNew) {
        const month = budgetMonthStart();
        if (this.heldAnnounced.get(task.id) !== month) {
          this.heldAnnounced.set(task.id, month);
          this.ctx.emitter.emit("costs:gateway-hold", {
            taskId: task.id, title: task.title, agentName: agent.name, gateway: gateway.id, ...(gateway.label ? { label: gateway.label } : {}),
            spentUsd: status.spentUsd, monthlyUsd: status.monthlyUsd, percent: status.percent,
          });
          this.ctx.emitter.emit("log", { level: "warn", message: `[${task.id}] waits: gateway "${gateway.id}" is at ${status.percent}% of its monthly budget (hold-new)` });
        }
        return;
      }
      this.heldAnnounced.delete(task.id);
    }

    // Subscription usage (settings.subscriptionUsage): the rules of the account this run would use
    // (a CLI plan, a ChatGPT plan) may pause the task or run it on another profile. Nothing happens
    // without rules that say so (the default rules only notify).
    if (this.ctx.subscriptionGate) {
      let d: SubscriptionGateDecision | undefined;
      try { d = await this.ctx.subscriptionGate({ task, agent, ...(gateway ? { gateway } : {}) }); } catch (err) {
        this.ctx.emitter.emit("log", { level: "warn", message: `[${task.id}] subscription usage not checked: ${err instanceof Error ? err.message : String(err)}` });
      }
      if (d?.action === "pause") {
        await this.pauseForUsage(task, d);
        return;
      }
      if (d?.action === "switch-profile" && catalog) {
        const switched = resolveRunEngine({
          catalog, agent: baseAgent, mission: missionDoc, at: new Date().toISOString(),
          task: { ...task, engineOverride: { ...(task.engineOverride ?? {}), run: { ...(task.engineOverride?.run ?? {}), profile: d.profileId } } },
        });
        const disabled = switched.resolved.disabledProfiles?.[0];
        if (switched.problem || disabled || !switched.profileDriven) {
          this.ctx.emitter.emit("log", { level: "warn", message: `[${task.id}] ${d.reason}, but profile "${d.profileId}" cannot run: ${disabled ? `profile "${disabled}" is disabled` : switched.problem ?? "not a profile"} — it runs as resolved` });
        } else {
          this.ctx.emitter.emit("log", { level: "info", message: `[${task.id}] ${d.reason}: this run uses profile "${d.profileId}"` });
          engineRun = switched;
          agent = switched.agent;
        }
      }
    }

    // The task's engine override (effort / model) on top of the resolved config (production or the
    // pinned version): only the overridden fields change, for every engine. It was validated when
    // set; a field the agent's engine no longer accepts (e.g. the task was reassigned) is dropped.
    // (A profile-driven run already has them: they are the task level of the cascade.)
    let engineOverride = normalizeTaskEngineOverride(task.engineOverride);
    if (engineOverride && !engineRun?.profileDriven) {
      if (taskEngineOverrideProblem(agent, engineOverride)) {
        const kept: TaskEngineOverride = {};
        for (const k of ["effort", "model"] as const) {
          if (engineOverride[k] && !taskEngineOverrideProblem(agent, { [k]: engineOverride[k] })) (kept as Record<string, string>)[k] = engineOverride[k]!;
        }
        this.ctx.emitter.emit("log", {
          level: "warn",
          message: `[${task.id}] engine override ${describeTaskEngineOverride(engineOverride)}: ${taskEngineOverrideProblem(agent, engineOverride)} — running with ${describeTaskEngineOverride(kept) || "the agent's own effort and model"}`,
        });
        engineOverride = normalizeTaskEngineOverride(kept);
      }
      agent = applyTaskEngineOverride(agent, engineOverride);
    }

    // A run for a user of an app (agent endpoint): a well-formed context, on Polpo's own engine (a
    // harness or CLI engine brings its own credentials and host access)
    if (task.userContext) {
      const engine = agent.engine;
      const why = userContextProblem(task.userContext)
        ?? (engine && engine !== "polpo" ? "a user's task runs on Polpo's own engine only, and this agent runs on another one" : undefined);
      if (why) { await this.failBeforeRun(task, `This run cannot start: ${why}.`); return; }
    }

    // Fail fast if the agent's model provider has no API key
    if (agent.model && this.ctx.validateProviderKeys) {
      const missing = this.ctx.validateProviderKeys([agent.model]);
      if (missing.length > 0) {
        const detail = missing.map(m => `${m.provider} (${m.modelSpec})`).join(", ");
        this.ctx.emitter.emit("log", {
          level: "error",
          message: `[${task.id}] Missing API key for ${detail} — cannot spawn agent "${agent.name}"`,
        });
        await this.ctx.registry.transition(task.id, "assigned");
        await this.ctx.registry.transition(task.id, "in_progress");
        await this.ctx.registry.transition(task.id, "failed");
        return;
      }
    }

    // settings.sandbox.ephemeralMax: an ephemeral remote machine over the cap waits (stays pending)
    const cap = await this.ephemeralCapReached(task, agent).catch(() => undefined);
    if (cap) {
      if (this.ephemeralWaitLogged.has(task.id)) return;
      this.ephemeralWaitLogged.add(task.id);
      this.ctx.emitter.emit("log", { level: "info", message: `[${task.id}] Waiting: ${cap.running} ephemeral machines already running (settings.sandbox.ephemeralMax ${cap.max})` });
      return;
    }
    this.ephemeralWaitLogged.delete(task.id);

    // Run before:task:spawn hook (sync — tick loop is synchronous)
    const hookResult = this.ctx.hooks.runBeforeSync("task:spawn", { task, agent });
    if (hookResult.cancelled) {
      this.ctx.emitter.emit("log", {
        level: "info",
        message: `[${task.id}] Spawn blocked by hook: ${hookResult.cancelReason ?? "no reason"}`,
      });
      return;  // task stays pending — will be re-evaluated next tick
    }

    try {
      await this.ctx.registry.transition(task.id, "assigned");
      await this.ctx.registry.transition(task.id, "in_progress");
    } catch (err) {
      // paused meanwhile (a person, between the tick's snapshot and now): it waits to be resumed
      if ((await this.ctx.registry.getTask(task.id))?.status === "paused") return;
      throw err;
    }
    // The pause this start began under (if any): preparing the run takes a while (memory, sandbox
    // volumes, the runner's start), and a pause — even paused and resumed again — meanwhile makes
    // this start stale. Its run must not go on behind the resumed (pending) task.
    const startMark = (await this.ctx.registry.getTask(task.id))?.pause?.at;
    const superseded = async (): Promise<Task | undefined | false> => {
      const now = await this.ctx.registry.getTask(task.id);
      return !now || now.status !== "in_progress" || now.pause?.at !== startMark ? now : false;
    };

    // Set phase if not already set (new tasks start in execution phase)
    if (!task.phase) {
      await this.ctx.registry.updateTask(task.id, { phase: "execution" });
    }

    const runId = nanoid();

    // Create per-task output directory for deliverables
    const outputDir = pathJoin(this.ctx.polpoDir, "output", task.id);

    // Inject context into task description for agent awareness.
    // Context is prepended using XML-like tags that the agent prompt can reference.
    const taskWithContext = { ...task };
    const contextParts: string[] = [];

    // A run for a user of an app (agent endpoint, task-user-context.ts): that user's memory only;
    // nothing of the owner's work (shared or agent memory, mission, dependencies, approvals)
    const userCtx = task.userContext;
    if (userCtx) {
      const userMemory = (await this.ctx.memoryStore?.get(userCtx.memoryScope).catch(() => "")) ?? "";
      if (userMemory) contextParts.push(`<user-memory>\nWhat you remember about this user (theirs only):\n${userMemory}\n</user-memory>`);
    }

    // 1. Shared memory (persistent cross-session knowledge, visible to all agents)
    const sharedMemory = userCtx ? "" : (await this.ctx.memoryStore?.get()) ?? "";
    if (sharedMemory) {
      contextParts.push(`<shared-memory>\n${sharedMemory}\n</shared-memory>`);
    }

    // 1b. Agent-specific memory (private knowledge for the assigned agent)
    if (task.assignTo && !userCtx) {
      const agentMem = (await this.ctx.memoryStore?.get(agentMemoryScope(task.assignTo))) ?? "";
      if (agentMem) {
        contextParts.push(`<agent-memory agent="${task.assignTo}">\n${agentMem}\n</agent-memory>`);
      }
    }

    // 2. Mission context — if this task belongs to a mission, include the mission goal and sibling tasks
    if (task.group && !userCtx) {
      try {
        // Resolve mission via direct ID (preferred) or group name (legacy fallback)
        const mission = task.missionId
          ? await this.ctx.registry.getMission?.(task.missionId)
          : await this.ctx.registry.getMissionByName?.(task.group);
        const missionParts: string[] = [];

        // Original user prompt that generated this mission (the "why")
        if (mission?.prompt) {
          missionParts.push(`Mission goal: ${mission.prompt}`);
        }

        // Sibling tasks — just titles and statuses for awareness, not full descriptions
        const allTasks = await this.ctx.registry.getAllTasks();
        const siblings = allTasks.filter(t => t.group === task.group && t.id !== task.id);
        if (siblings.length > 0) {
          missionParts.push(`Other tasks in this mission:`);
          for (const s of siblings) {
            const marker = s.status === "done" ? "[done]"
              : s.status === "in_progress" ? "[in progress]"
              : s.status === "failed" ? "[failed]"
              : "[pending]";
            missionParts.push(`  ${marker} "${s.title}" → ${s.assignTo}`);
          }
        }

        if (missionParts.length > 0) {
          contextParts.push(`<mission-context>\n${missionParts.join("\n")}\n</mission-context>`);
        }
      } catch { /* best effort — mission may have been deleted */ }
    }

    // 3. The results of the tasks this one depends on (missions and standalone tasks, every
    // engine, every run: first, retry, fix, continuation), within the configured budget
    if (task.dependsOn?.length && !userCtx) {
      try {
        const { tasks: deps, missing } = resolveDependencies(task, await this.ctx.registry.getAllTasks());
        const budget = normalizeDependencyResultsSettings(this.ctx.config.settings.dependencyResults);
        // how a human resolved an approval gate on a dependency (outcome, note, who, when): its input too
        const approvals = await this.loadApprovals(deps.map((d) => d.id));
        const section = renderDependencyResults(deps, { ...budget, missing, approvals });
        if (section) contextParts.push(section);
      } catch { /* best effort: the task still runs */ }
    }

    // 4. This task's own approval gate, approved with a note (a gate before its run, or a re-run
    // after approval): the person's decision reaches the run. Rejections already reach it as
    // feedback appended to the description.
    if (!userCtx) try {
      const own = latestApprovalResolution((await this.loadApprovals([task.id])).get(task.id));
      if (own?.status === "approved" && own.note) {
        contextParts.push(`<approval>\nA person resolved an approval gate on this task.\n${describeApproval(own)}\n</approval>`);
      }
    } catch { /* best effort */ }

    if (contextParts.length > 0) {
      taskWithContext.description = contextParts.join("\n\n") + "\n\n" + task.description;
    }

    // Sandbox: resolve the cascade instance → agent → mission → task here, where all levels are
    // known. Mission and task may only tighten; what they cannot get is reported.
    // The mission document holds both levels: `sandbox` for the mission, and per task. A task's
    // own sandbox (Task.sandbox: POST/PATCH /tasks, MCP, Polpo's chat) is the task level when set.
    let missionSandbox: SandboxSettings | undefined;
    let taskSandbox: SandboxSettings | undefined = normalizeTaskSandbox(task.sandbox);
    if (missionDoc) {
      try {
        missionSandbox = normalizeSandboxSettings(missionDoc.sandbox);
        taskSandbox ??= normalizeTaskSandbox(missionDoc.tasks?.find((t) => t.title === task.title)?.sandbox);
      } catch { /* a mission document without a sandbox section */ }
    }
    // a volume selected by a mission or task must be granted above (open Polpo's narrowing),
    // and every volume must be a storage entry granted to the agent: otherwise the run fails
    let sandbox: ReturnType<typeof resolveSandbox>;
    let volumes: ResolvedSandboxVolume[] = [];
    try {
      sandbox = userCtx
        // a user's run: the instance's providers and the task's fresh machine only (no image,
        // egress, volumes or computers of the agent's); no machine of that kind → it fails below
        ? resolveSandbox(
          { instance: normalizeSandboxSettings(this.ctx.config.settings.sandbox), task: taskSandbox },
          { scope: "task", agentTools: [], available: this.ctx.sandboxProviders?.() },
        )
        : resolveSandbox(
        {
          instance: normalizeSandboxSettings(this.ctx.config.settings.sandbox),
          agent: normalizeSandboxSettings(agent.sandbox),
          mission: missionSandbox,
          task: taskSandbox,
        },
        // the agent's default computer, unless the task or mission asks for an ephemeral sandbox;
        // the scheduler's pick among the agent's capped computers (opts.computer) stands for its default
        { scope: "task", agentTools: agent.allowedTools, available: this.ctx.sandboxProviders?.(), computers: computerContext(opts?.computer ? { ...agent, defaultComputer: opts.computer } : agent, this.ctx.config.settings, engineRun?.computers) },
      );
      // temporary bucket keys (remote sandboxes) live as long as the task may run, plus a margin
      const ttlSeconds = task.maxDuration ? Math.ceil(task.maxDuration / 1000) + 300 : undefined;
      if (userCtx) {
        const fit = userContextSandbox(sandbox);
        if ("problem" in fit) {
          await this.failRunForUser(task, `This run cannot start: ${fit.problem}.`);
          return;
        }
        sandbox = fit.sandbox;
      } else if (sandbox.volumes?.length && this.ctx.sandboxVolumes) {
        volumes = await this.ctx.sandboxVolumes(agent.name, sandbox.volumes, sandbox.provider === "daytona" || sandbox.provider === "e2b" ? "remote" : "host", { ttlSeconds });
      }
    } catch (err) {
      if (!(err instanceof SandboxVolumeGrantError)) throw err;
      const message = `${err.message}. Grant the volume to agent "${agent.name}" (Storage → the entry → access) or remove it from the mission/task sandbox.`;
      this.ctx.emitter.emit("log", { level: "error", message: `[${task.id}] ${message}` });
      await this.ctx.registry.updateTask(task.id, { result: { exitCode: 1, stdout: "", stderr: message, duration: 0 } }).catch(() => undefined);
      await this.ctx.registry.transition(task.id, "failed");
      return;
    }
    for (const d of sandbox.denied) {
      this.ctx.emitter.emit("sandbox:override-denied", { scope: "task", taskId: task.id, agentName: agent.name, ...d });
    }

    // WhatsApp tools: if agent has whatsapp_* in allowedTools and a WhatsApp channel is configured,
    // pass the DB path and profile path so the runner can create its own store + connection
    let whatsappDbPath: string | undefined;
    let whatsappProfilePath: string | undefined;
    if (agent.allowedTools?.some(t => t.toLowerCase().startsWith("whatsapp_"))) {
      const channels = this.ctx.config.settings.notifications?.channels;
      if (channels) {
        const waKey = Object.keys(channels).find(k => channels[k]?.type === "whatsapp");
        if (waKey) {
          whatsappDbPath = pathJoin(this.ctx.polpoDir, "whatsapp.db");
          const profileName = channels[waKey].profileDir ?? "default";
          whatsappProfilePath = pathJoin(this.ctx.polpoDir, "whatsapp-profiles", profileName);
        }
      }
    }

    // the browser's egress proxy: a remote computer's (through Tailscale in its VM), an ephemeral
    // remote machine's (the task's, mission's or agent's sandbox.egress, else the agent's
    // browserEgress: its VM joins the tailnet the same way), else the agent's own, else its host
    // computer's
    // (a user's run: none — its machine never joins the tailnet nor goes out through the agent's proxy)
    const remoteEgress = userCtx ? undefined : tailnetEgressFor(sandbox.computer, this.ctx.config.settings, this.ctx.config.project)
      ?? this.ephemeralEgress(sandbox, agent, runId, task.id);
    const egressName = remoteEgress || userCtx ? undefined : agentEgressName(agent, this.ctx.config.settings);
    const runnerConfig: RunnerConfig = {
      runId,
      taskId: task.id,
      agent,
      task: taskWithContext,
      polpoDir: this.ctx.polpoDir,
      cwd: this.ctx.agentWorkDir,
      outputDir,
      storage: this.ctx.config.settings.storage,
      databaseUrl: this.ctx.config.settings.databaseUrl,
      notifySocket: this.ctx.notifySocketPath,
      emailAllowedDomains: agent.emailAllowedDomains ?? this.ctx.config.settings.emailAllowedDomains,
      ...(remoteEgress ? { browserEgress: remoteEgress } : {}),
      ...(egressName && this.ctx.config.settings.egressProxies?.[egressName]
        ? { browserEgress: { name: egressName, url: this.ctx.config.settings.egressProxies[egressName]! } } : {}),
      reasoning: this.ctx.config.settings.reasoning,
      compaction: this.ctx.config.settings.compaction,
      sandbox,
      ...(volumes.length ? { volumes } : {}),
      whatsappDbPath,
      whatsappProfilePath,
      ...(await this.agentLinesFor(agent.name)),
    };

    // paused (or paused and resumed) while the run was being prepared: no runner. A paused task
    // starts fresh on resume (its pause stopped no run); a resumed one is pending for the next tick.
    if ((await superseded()) !== false) {
      this.ctx.emitter.emit("log", { level: "info", message: `[${task.id}] Start abandoned: the task was paused while it was starting` });
      return;
    }

    try {
      const spawnResult = await this.ctx.spawner.spawn(runnerConfig);

      const now = new Date().toISOString();
      const runRecord: RunRecord = {
        id: runId,
        taskId: task.id,
        pid: spawnResult.pid,
        agentName: agent.name,
        status: "running",
        startedAt: now,
        updatedAt: now,
        activity: { filesCreated: [], filesEdited: [], toolCalls: 0, totalTokens: 0, lastUpdate: now },
        config: runnerConfig,
        configPath: spawnResult.configPath,
      };
      await this.ctx.runStore.upsertRun(runRecord);

      // Paused while the runner was starting (no run to stop yet): stop it now, as the pause would
      // have. The run ends as "paused" and resuming continues it.
      const now2 = await superseded();
      if (now2 && now2.status === "paused") {
        if (now2.pause && !now2.pause.runId) {
          await this.ctx.registry.updateTask(task.id, { pause: { ...now2.pause, runId } }).catch(() => undefined);
        }
        try { this.ctx.spawner.kill(spawnResult.pid); } catch { /* already gone */ }
      } else if (now2 !== false) {
        // Paused and already resumed (pending again), or killed, while the runner was starting:
        // this run is stale. Left running it held the task — the tick skips a task with a running
        // run — so the resumed task stayed pending, never scheduled. Stop it and drop its record:
        // a pending task is started afresh by the next tick.
        await this.discardStaleRun(runId, task.id, spawnResult.pid);
        return;
      }

      // where and with what this run executes (no secrets): the task keeps one entry per run
      let runCtx: ReturnType<typeof buildRunContext> | undefined;
      try {
        const continuation = this.ctx.taskControlStore
          ? (await this.ctx.taskControlStore.listDirections(task.id)).some((d) => d.mode === "continue" && d.status === "queued")
          : false;
        runCtx = buildRunContext({
          runId, startedAt: now, agent, settings: this.ctx.config.settings as never, sandbox,
          browserEgress: runnerConfig.browserEgress, continuation,
          ...(agentVersion ? { agentVersion } : {}),
          ...(task.toolScope ? { toolScope: task.toolScope } : {}),
          ...(engineRun?.profileDriven && normalizeTaskEngineOverride(task.engineOverride)
            ? { engineOverride: normalizeTaskEngineOverride(task.engineOverride)! }
            : engineOverride ? { engineOverride } : {}),
          ...(engineRun ? { engineSnapshot: engineRun.snapshot } : {}),
        });
        const fresh = await this.ctx.registry.getTask(task.id);
        // the run level of the cascade (Task.engineOverride.run) is for this run only
        const freshOverride = normalizeTaskEngineOverride(fresh?.engineOverride);
        const clearRun = freshOverride?.run ? { engineOverride: normalizeTaskEngineOverride({ ...freshOverride, run: undefined }) } : {};
        await this.ctx.registry.updateTask(task.id, { runs: upsertTaskRun(fresh?.runs ?? task.runs, runCtx), ...clearRun });
      } catch { /* informational: never block the run */ }

      this.ctx.emitter.emit("agent:spawned", {
        taskId: task.id,
        agentName: agent.name,
        taskTitle: task.title,
        ...(runCtx ? { engine: runCtx.engine, computerId: runCtx.computer.id } : {}),
      });
      this.ctx.emitter.emit("sandbox:created", {
        workspaceId: runId, provider: sandbox.provider, scope: "task", taskId: task.id, runId,
        agentName: agent.name, network: sandbox.network.mode,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.ctx.emitter.emit("log", { level: "error", message: `[${task.id}] Failed to spawn runner: ${message}` });
      await this.ctx.registry.transition(task.id, "failed");
    }
  }

  /**
   * A run started for a task that was paused and resumed (or killed) while the runner was starting:
   * stop the runner, give back what it may have claimed (a continuation runs with the next run),
   * and drop its record so the tick does not see the task as running.
   */
  private async discardStaleRun(runId: string, taskId: string, pid: number): Promise<void> {
    try { this.ctx.spawner.kill(pid); } catch { /* already gone */ }
    const controls = this.ctx.taskControlStore;
    if (controls) {
      try {
        for (const d of await controls.listDirections(taskId)) {
          if (d.runId !== runId || (d.status !== "queued" && d.status !== "delivered")) continue;
          if (d.mode === "continue") await controls.requeueDirection(d.id);
          else await controls.failDirection(d.id, "Runner stopped before the direction was applied");
        }
      } catch { /* best effort */ }
    }
    await this.ctx.runStore.deleteRun(runId);
    this.ctx.emitter.emit("log", { level: "info", message: `[${taskId}] Run ${runId} discarded: the task was paused and resumed while it was starting` });
  }

  private killOrphanProcess(pid: number, agentName: string): void {
    if (!this.ctx.spawner.isAlive(pid)) return;
    this.ctx.emitter.emit("log", { level: "warn", message: `Killing orphan process PID ${pid} (${agentName})` });
    this.ctx.spawner.kill(pid);
  }
}

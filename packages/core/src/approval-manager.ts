import { nanoid } from "nanoid";
import type { OrchestratorContext } from "./orchestrator-context.js";
import type { ApprovalStore } from "./approval-store.js";
import type { ApprovalAnswer, ApprovalGate, ApprovalKind, ApprovalOrigin, ApprovalPreview, ApprovalRequest, ApprovalStatus } from "./types.js";
import type { HookRegistry, LifecycleHook } from "./hooks.js";
import type { NotificationRouterPort } from "./notification-router-port.js";
import { revisedPreview } from "./approval-revisions.js";

/**
 * Gate hooks currently registered on a HookRegistry, by gate id. Kept per registry (not per
 * manager) because the orchestrator builds a new ApprovalManager on every config reload while
 * the HookRegistry lives on: a gate saved again must replace its hook, never add a second one.
 */
const gateHooksByRegistry = new WeakMap<HookRegistry, Map<string, () => void>>();

function gateHooksOf(hooks: HookRegistry): Map<string, () => void> {
  let map = gateHooksByRegistry.get(hooks);
  if (!map) {
    map = new Map();
    gateHooksByRegistry.set(hooks, map);
  }
  return map;
}

/**
 * Manages approval gates — both automatic (condition-based) and human (blocking).
 *
 * Automatic gates evaluate a condition against the hook payload and either
 * allow or block the operation immediately.
 *
 * Human gates pause the operation (task enters "awaiting_approval"),
 * emit a notification event, and wait for external resolution (API call,
 * TUI action, or timeout).
 */
export class ApprovalManager {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private notificationRouter?: NotificationRouterPort;
  private registeredGateRules = new Set<string>();
  /** Hook unregister functions this manager installed (run on dispose). */
  private ownGateHooks = new Map<string, () => void>();
  /** Pending human requests by gate+task, so one completion never asks twice. */
  private pendingByGateTask = new Map<string, string>();

  constructor(
    private ctx: OrchestratorContext,
    private store: ApprovalStore,
  ) {}

  /** Wire the notification router so per-gate notifyChannels work. */
  setNotificationRouter(router: NotificationRouterPort): void {
    this.notificationRouter = router;

    const gates = this.ctx.config.settings.approvalGates;
    if (gates) {
      for (const gate of gates) {
        this.ensureGateNotificationRules(gate);
      }
    }
  }

  /** Initialize: register hooks for all configured approval gates. */
  async init(): Promise<void> {
    const gates = this.ctx.config.settings.approvalGates ?? [];

    // Drop hooks of gates that are no longer configured (deleted while running).
    const registered = gateHooksByRegistry.get(this.ctx.hooks) ?? new Map<string, () => void>();
    for (const [gateId, unregister] of registered) {
      if (!gates.some(g => g.id === gateId)) {
        unregister();
        registered.delete(gateId);
      }
    }
    if (gates.length === 0) return;

    for (const gate of gates) {
      this.registerGate(gate);
    }

    // Resume any pending approval timeouts from previous session
    const pending = await this.store.list("pending");
    for (const req of pending) {
      if (req.taskId) {
        const key = this.gateTaskKey(req.gateId, req.taskId);
        if (!this.pendingByGateTask.has(key)) this.pendingByGateTask.set(key, req.id);
      }
      const gate = gates.find(g => g.id === req.gateId);
      if (gate?.timeoutMs && gate.timeoutMs > 0) {
        const elapsed = Date.now() - new Date(req.requestedAt).getTime();
        const remaining = gate.timeoutMs - elapsed;
        if (remaining <= 0) {
          await this.resolveTimeout(req, gate);
        } else {
          this.startTimer(req.id, remaining, gate);
        }
      }
    }
  }

  private ensureGateNotificationRules(gate: ApprovalGate): void {
    if (!this.notificationRouter) return;
    if (!gate.notifyChannels || gate.notifyChannels.length === 0) return;
    if (this.registeredGateRules.has(gate.id)) return;

    this.registeredGateRules.add(gate.id);

    this.notificationRouter.addRule({
      id: `approval-req-${gate.id}`,
      name: `Approval "${gate.name}" Requested (auto)`,
      events: ["approval:requested"],
      condition: { field: "gateId", op: "==", value: gate.id },
      channels: gate.notifyChannels,
      severity: "warning",
      includeOutcomes: gate.includeOutcomes,
      outcomeFilter: ["media", "file"],
      maxAttachmentSize: 10 * 1024 * 1024,
    });

    this.notificationRouter.addRule({
      id: `approval-res-${gate.id}`,
      name: `Approval "${gate.name}" Resolved (auto)`,
      events: ["approval:resolved"],
      channels: gate.notifyChannels,
      severity: "info",
    });

    this.notificationRouter.addRule({
      id: `approval-timeout-${gate.id}`,
      name: `Approval "${gate.name}" Timed Out (auto)`,
      events: ["approval:timeout"],
      channels: gate.notifyChannels,
      severity: "critical",
    });
  }

  private registerGate(gate: ApprovalGate): void {
    const hook = gate.hook as LifecycleHook;

    this.ensureGateNotificationRules(gate);

    // One hook per gate id: saving a gate again replaces its previous hook.
    const registered = gateHooksOf(this.ctx.hooks);
    registered.get(gate.id)?.();

    const unregister = this.ctx.hooks.register({
      hook,
      phase: "before",
      priority: gate.priority ?? 50,
      name: `approval-gate:${gate.name}`,
      handler: (ctx) => {
        if (gate.condition?.expression) {
          const matches = this.evaluateCondition(gate.condition.expression, ctx.data);
          if (!matches) return;
        }

        if (gate.handler === "auto") {
          if (gate.condition?.expression) {
            ctx.cancel(`Auto gate "${gate.name}" condition matched — blocking`);
            this.ctx.emitter.emit("approval:auto-blocked", {
              gateId: gate.id, gateName: gate.name, hook: gate.hook,
              taskId: this.extractTaskId(ctx.data), missionId: this.extractMissionId(ctx.data),
            });
          }
          return;
        }

        const taskId = this.extractTaskId(ctx.data);

        // Already waiting on a human for this gate and task: keep blocking, don't ask again.
        const existingId = taskId ? this.pendingByGateTask.get(this.gateTaskKey(gate.id, taskId)) : undefined;
        if (existingId) {
          ctx.cancel(`Awaiting human approval: ${gate.name} (request: ${existingId})`);
          return;
        }

        const request = this.createRequest(gate, ctx.data);
        ctx.cancel(`Awaiting human approval: ${gate.name} (request: ${request.id})`);

        if (taskId) {
          // Fire-and-forget async transition
          this.ctx.registry.transition(taskId, "awaiting_approval").catch(() => {
            /* Task may already be in a state that doesn't allow this transition */
          });
        }

        this.ctx.emitter.emit("approval:requested", {
          requestId: request.id,
          gateId: gate.id,
          gateName: gate.name,
          taskId: request.taskId,
          missionId: request.missionId,
        });

        if (gate.timeoutMs && gate.timeoutMs > 0) {
          this.startTimer(request.id, gate.timeoutMs, gate);
        }
      },
    });
    registered.set(gate.id, unregister);
    this.ownGateHooks.set(gate.id, unregister);
  }

  private gateTaskKey(gateId: string, taskId: string): string {
    return `${gateId}\u0000${taskId}`;
  }

  /** A request is no longer pending: the next completion of its task may ask again. */
  private forgetPending(request: ApprovalRequest): void {
    if (!request.taskId) return;
    const key = this.gateTaskKey(request.gateId, request.taskId);
    if (this.pendingByGateTask.get(key) === request.id) this.pendingByGateTask.delete(key);
  }

  private createRequest(gate: ApprovalGate, payload: unknown): ApprovalRequest {
    const request: ApprovalRequest = {
      id: nanoid(),
      gateId: gate.id,
      gateName: gate.name,
      taskId: this.extractTaskId(payload),
      missionId: this.extractMissionId(payload),
      status: "pending",
      payload,
      requestedAt: new Date().toISOString(),
    };
    if (request.taskId) this.pendingByGateTask.set(this.gateTaskKey(gate.id, request.taskId), request.id);
    // Fire-and-forget async store write
    this.store.upsert(request).catch(() => {});
    return request;
  }

  /**
   * A human approval asked by the system itself (no configured gate), e.g. an escalation:
   * stored like any gate request, so /approve, /reject and the API can resolve it.
   */
  async requestHumanApproval(opts: {
    gateId: string; gateName: string; taskId?: string; missionId?: string; payload?: unknown;
    kind?: ApprovalKind; origin?: ApprovalOrigin; preview?: ApprovalPreview; decision?: { reason: string; source: string }; answers?: ApprovalAnswer[];
    /** Earlier requests this one takes the place of: those still waiting are withdrawn. The first is the version it follows. */
    replaces?: string[];
  }): Promise<ApprovalRequest> {
    const replaced = (await Promise.all((opts.replaces ?? []).map((id) => this.store.get(id)))).filter((r): r is ApprovalRequest => !!r);
    const preview = opts.preview && replaced[0] ? revisedPreview(replaced[0], opts.preview) : opts.preview;
    const request: ApprovalRequest = {
      id: nanoid(),
      gateId: opts.gateId,
      gateName: opts.gateName,
      // an action or an intent waits inside a run: it never moves its task (only gates do)
      taskId: opts.kind && opts.kind !== "gate" ? undefined : opts.taskId,
      missionId: opts.kind && opts.kind !== "gate" ? undefined : opts.missionId,
      status: "pending",
      payload: opts.payload ?? null,
      requestedAt: new Date().toISOString(),
      ...(opts.kind ? { kind: opts.kind } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(preview ? { preview } : {}),
      ...(opts.decision ? { decision: opts.decision } : {}),
      ...(opts.answers?.length ? { answers: opts.answers } : {}),
    };
    await this.store.upsert(request);
    for (const old of replaced) await this.withdraw(old.id, { reason: "a newer version took its place", replacedBy: request.id });
    this.ctx.emitter.emit("approval:requested", {
      requestId: request.id,
      gateId: request.gateId,
      gateName: request.gateName,
      taskId: request.taskId ?? request.origin?.taskId,
      missionId: request.missionId ?? request.origin?.missionId,
      ...(request.kind ? { kind: request.kind } : {}),
      ...(request.origin?.sessionId ? { sessionId: request.origin.sessionId } : {}),
      ...(request.origin?.agent ? { agent: request.origin.agent } : {}),
      ...(request.preview?.revision ? { version: request.preview.revision.number } : {}),
    });
    return request;
  }

  /**
   * Take back a request nobody has to answer any more (an action or a plan): a newer version took
   * its place, the agent gave it up, or what it was for is over. Never a task's gate. Null: it was
   * already answered.
   */
  async withdraw(requestId: string, opts: { reason?: string; replacedBy?: string; by?: string } = {}): Promise<ApprovalRequest | null> {
    const request = await this.store.get(requestId);
    if (!request || request.status !== "pending" || !request.kind || request.kind === "gate") return null;
    request.status = "withdrawn";
    request.resolvedAt = new Date().toISOString();
    request.resolvedBy = opts.by ?? request.origin?.agent ?? "system";
    if (opts.reason) request.note = opts.reason;
    if (opts.replacedBy) request.resolution = { replacedBy: opts.replacedBy };
    await this.store.upsert(request);
    this.clearTimer(requestId);
    this.ctx.emitter.emit("approval:withdrawn", {
      requestId,
      ...(opts.reason ? { reason: opts.reason } : {}),
      ...(opts.replacedBy ? { replacedBy: opts.replacedBy } : {}),
      ...(request.resolvedBy ? { by: request.resolvedBy } : {}),
      kind: request.kind,
      ...(request.origin ? { origin: request.origin } : {}),
    });
    return request;
  }

  async approve(requestId: string, resolvedBy?: string, note?: string, resolution?: { answer: ApprovalAnswer; editedArgs?: unknown }): Promise<ApprovalRequest | null> {
    return this.resolve(requestId, "approved", resolvedBy, note, resolution);
  }

  /**
   * Say no, with why. `answer` "revise" on an action or a plan: nothing runs and the agent is asked
   * for a new version (a task's gate always works like that: the task goes back with the feedback).
   */
  async reject(requestId: string, feedback: string, resolvedBy?: string, resolution?: { answer: "revise" | "no" }): Promise<ApprovalRequest | null> {
    const request = await this.store.get(requestId);
    if (!request || request.status !== "pending") return null;
    // a request about no task (an escalation, a hosted MCP server's call, an agent's action): rejecting just resolves it
    if (!request.taskId || (request.kind && request.kind !== "gate")) return this.resolve(requestId, "rejected", resolvedBy, feedback, { answer: resolution?.answer ?? "no" });

    const gate = this.ctx.config.settings.approvalGates?.find(g => g.id === request.gateId);
    const maxRevisions = gate?.maxRevisions ?? 3;
    const task = await this.ctx.registry.getTask(request.taskId);
    if (!task) return null;

    const currentCount = task.revisionCount ?? 0;
    if (currentCount >= maxRevisions) return null;

    request.status = "rejected";
    request.resolvedAt = new Date().toISOString();
    request.resolvedBy = resolvedBy ?? "user";
    request.note = feedback;
    await this.store.upsert(request);
    this.forgetPending(request);

    this.clearTimer(requestId);

    const newCount = currentCount + 1;
    await this.ctx.registry.updateTask(request.taskId, { revisionCount: newCount });

    const separator = "\n\n---\n";
    const feedbackBlock = `**Rejection #${newCount} feedback:** ${feedback}`;
    const updatedDescription = task.description + separator + feedbackBlock;
    await this.ctx.registry.updateTask(request.taskId, { description: updatedDescription });

    this.ctx.emitter.emit("approval:rejected", {
      requestId,
      taskId: request.taskId,
      feedback,
      rejectionCount: newCount,
      resolvedBy: request.resolvedBy,
    });

    await this.ctx.registry.updateTask(request.taskId, { outcomes: [] });

    try {
      await this.ctx.registry.transition(request.taskId, "pending");
    } catch { /* Task may have been modified externally */ }

    return request;
  }

  async canReject(requestId: string): Promise<{ allowed: boolean; rejectionCount: number; maxRejections: number }> {
    const request = await this.store.get(requestId);
    if (!request || request.status !== "pending") {
      return { allowed: false, rejectionCount: 0, maxRejections: 0 };
    }
    if (!request.taskId) return { allowed: true, rejectionCount: 0, maxRejections: 1 };

    const gate = this.ctx.config.settings.approvalGates?.find(g => g.id === request.gateId);
    const maxRejections = gate?.maxRevisions ?? 3;
    const task = await this.ctx.registry.getTask(request.taskId);
    const currentCount = task?.revisionCount ?? 0;

    return { allowed: currentCount < maxRejections, rejectionCount: currentCount, maxRejections };
  }

  private async resolve(
    requestId: string,
    status: "approved" | "rejected",
    resolvedBy?: string,
    note?: string,
    resolution?: { answer: ApprovalAnswer; editedArgs?: unknown },
  ): Promise<ApprovalRequest | null> {
    const request = await this.store.get(requestId);
    if (!request || request.status !== "pending") return null;

    request.status = status;
    request.resolvedAt = new Date().toISOString();
    request.resolvedBy = resolvedBy ?? "user";
    request.note = note;
    if (request.kind && request.kind !== "gate") {
      const answer: ApprovalAnswer = status === "rejected"
        ? (resolution?.answer === "revise" ? "revise" : "no")
        : resolution?.answer && resolution.answer !== "no" && resolution.answer !== "revise" && (request.answers ?? ["once", "always", "edit"]).includes(resolution.answer) ? resolution.answer : "once";
      request.resolution = { answer, ...(answer === "edit" && resolution?.editedArgs !== undefined ? { editedArgs: resolution.editedArgs } : {}) };
    }
    await this.store.upsert(request);
    this.forgetPending(request);

    this.clearTimer(requestId);

    this.ctx.emitter.emit("approval:resolved", {
      requestId,
      status,
      resolvedBy: request.resolvedBy,
      ...(request.kind ? { kind: request.kind } : {}),
      ...(request.resolution?.answer ? { answer: request.resolution.answer } : {}),
      ...(request.origin ? { origin: request.origin } : {}),
    });

    if (request.taskId && (!request.kind || request.kind === "gate")) {
      try {
        if (status === "approved") {
          const gate = this.ctx.config.settings.approvalGates?.find(g => g.id === request.gateId);
          const targetStatus = gate?.hook === "task:complete" ? "done" : "assigned";
          await this.ctx.registry.transition(request.taskId, targetStatus as any);
        } else {
          await this.ctx.registry.transition(request.taskId, "failed");
        }
      } catch { /* Task may have been modified externally */ }
    }

    return request;
  }

  private async resolveTimeout(request: ApprovalRequest, gate: ApprovalGate): Promise<void> {
    if (request.status !== "pending") return;

    const action = gate.timeoutAction ?? "reject";
    request.status = "timeout";
    request.resolvedAt = new Date().toISOString();
    request.resolvedBy = "timeout";
    await this.store.upsert(request);
    this.forgetPending(request);

    this.ctx.emitter.emit("approval:timeout", {
      requestId: request.id,
      action,
    });

    if (request.taskId) {
      try {
        if (action === "approve") {
          await this.ctx.registry.transition(request.taskId, "assigned");
        } else {
          await this.ctx.registry.transition(request.taskId, "failed");
        }
      } catch { /* Task may have been modified externally */ }
    }
  }

  async getPending(): Promise<ApprovalRequest[]> {
    return this.store.list("pending");
  }

  async getAll(status?: ApprovalStatus): Promise<ApprovalRequest[]> {
    return this.store.list(status);
  }

  async getRequest(id: string): Promise<ApprovalRequest | undefined> {
    return this.store.get(id);
  }

  // ─── Helpers ───────────────────────────────────────

  private startTimer(requestId: string, ms: number, gate: ApprovalGate): void {
    const timer = setTimeout(async () => {
      const request = await this.store.get(requestId);
      if (request) await this.resolveTimeout(request, gate);
      this.timers.delete(requestId);
    }, ms);
    this.timers.set(requestId, timer);
  }

  private clearTimer(requestId: string): void {
    const timer = this.timers.get(requestId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(requestId);
    }
  }

  private evaluateCondition(expression: string, data: unknown): boolean {
    try {
      const fn = new Function("data", "task", "mission", `try { return !!(${expression}); } catch { return false; }`);
      const taskData = this.isRecord(data) ? (data as Record<string, unknown>).task : undefined;
      const missionData = this.isRecord(data) ? (data as Record<string, unknown>).mission : undefined;
      return fn(data, taskData, missionData) === true;
    } catch {
      return false;
    }
  }

  private isRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null;
  }

  private extractTaskId(data: unknown): string | undefined {
    if (!this.isRecord(data)) return undefined;
    const d = data as Record<string, unknown>;
    if (typeof d.taskId === "string") return d.taskId;
    if (this.isRecord(d.task) && typeof (d.task as Record<string, unknown>).id === "string") {
      return (d.task as Record<string, unknown>).id as string;
    }
    return undefined;
  }

  private extractMissionId(data: unknown): string | undefined {
    if (!this.isRecord(data)) return undefined;
    const d = data as Record<string, unknown>;
    if (typeof d.missionId === "string") return d.missionId;
    if (this.isRecord(d.mission) && typeof (d.mission as Record<string, unknown>).id === "string") {
      return (d.mission as Record<string, unknown>).id as string;
    }
    return undefined;
  }

  dispose(): void {
    // Remove this manager's gate hooks, unless a newer manager already replaced them.
    const registered = gateHooksByRegistry.get(this.ctx.hooks);
    for (const [gateId, unregister] of this.ownGateHooks) {
      unregister();
      if (registered?.get(gateId) === unregister) registered.delete(gateId);
    }
    this.ownGateHooks.clear();
    this.pendingByGateTask.clear();
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.store.close?.();
  }
}

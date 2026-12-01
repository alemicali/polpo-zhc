/**
 * Two-level concurrency: an agent's cap (AgentConfig.maxConcurrency) and a computer's cap
 * (settings.computers[].maxConcurrentRuns). The scheduler starts a task only when its agent has a
 * free slot AND the computer the run lands on has one.
 *
 * - A computer's load is the task runs running on it (RunRecord.config.sandbox.computer) plus the
 *   live agent harness sessions on it that are not one of those runs (a chat session), across ALL
 *   agents: two agents sharing a computer share its cap.
 * - The computer a task lands on: the one its task or mission names (pinned: it waits while that
 *   computer is full), else the agent's pool. The pool is the agent's computers that have a cap
 *   (its default and its list); when the default computer has no cap it always has room, so
 *   nothing changes. Otherwise the least loaded pool computer with a free slot (ties: the
 *   default, then the agent's list order).
 * - No computer with a cap anywhere: nothing here runs (unchanged behaviour).
 *
 * Pure: no Node.js imports.
 */
import { EPHEMERAL_COMPUTER, HOST_COMPUTER_ID, agentComputerIds, normalizeTaskSandbox, type ComputerConfig } from "./computers.js";
import { normalizeSandboxSettings } from "./sandbox-settings.js";
import type { SandboxSettings } from "./sandbox.js";

/**
 * A task's sandbox levels as its run resolves them (task-runner.ts): its own sandbox
 * (Task.sandbox, else its entry in the mission document) and the mission's.
 */
export function taskSandboxLevels(
  task: { title: string; sandbox?: unknown },
  mission: { data?: string } | undefined,
): { task?: SandboxSettings; mission?: SandboxSettings } {
  let own = normalizeTaskSandbox(task.sandbox);
  let missionLevel: SandboxSettings | undefined;
  if (mission?.data) {
    try {
      const doc = JSON.parse(mission.data) as { sandbox?: unknown; tasks?: Array<{ title?: string; sandbox?: unknown }> };
      missionLevel = normalizeSandboxSettings(doc?.sandbox);
      own ??= normalizeTaskSandbox(doc?.tasks?.find((t) => t.title === task.title)?.sandbox);
    } catch { /* a mission document that is not JSON: no sandbox levels */ }
  }
  return { ...(own ? { task: own } : {}), ...(missionLevel ? { mission: missionLevel } : {}) };
}

/** What one computer runs now. */
export interface ComputerLoad {
  /** Task runs plus live harness sessions (not one of those runs) on it. */
  running: number;
  /** The same, per agent. */
  byAgent: Record<string, number>;
}

/** An active run, as the RunStore keeps it (only what the load needs). */
export interface ComputerLoadRun {
  taskId: string;
  agentName: string;
  config?: { sandbox?: { computer?: { id?: string } } } | unknown;
}

/** A live agent harness session of this server (a chat, or a task run's own session). */
export interface ComputerLoadSession {
  computerId: string;
  agent: string;
  /** The task it runs for, when it is a task run's session (counted once, with its run). */
  taskId?: string;
}

/** The computer an active run runs on (its resolved sandbox), if it was a declared computer. */
export function runComputerId(run: Pick<ComputerLoadRun, "config">): string | undefined {
  const id = (run.config as { sandbox?: { computer?: { id?: unknown } } } | undefined)?.sandbox?.computer?.id;
  return typeof id === "string" && id ? id : undefined;
}

/** The load of every computer something runs on. */
export function computerLoads(runs: readonly ComputerLoadRun[], sessions: readonly ComputerLoadSession[] = []): Map<string, ComputerLoad> {
  const loads = new Map<string, ComputerLoad>();
  const add = (id: string, agent: string) => {
    let l = loads.get(id);
    if (!l) loads.set(id, (l = { running: 0, byAgent: {} }));
    l.running++;
    l.byAgent[agent] = (l.byAgent[agent] ?? 0) + 1;
  };
  const runTasks = new Set<string>();
  for (const run of runs) {
    runTasks.add(run.taskId);
    const id = runComputerId(run);
    if (id) add(id, run.agentName);
  }
  for (const s of sessions) {
    if (s.taskId && runTasks.has(s.taskId)) continue;
    if (s.computerId) add(s.computerId, s.agent);
  }
  return loads;
}

/** A harness session key (task:<id>, cli:task:<id>, chat:…) → the task it belongs to. */
export function sessionKeyTaskId(key: string): string | undefined {
  if (key.startsWith("task:")) return key.slice(5) || undefined;
  if (key.startsWith("cli:task:")) return key.slice(9) || undefined;
  return undefined;
}

/** Whether any computer has a cap (otherwise the scheduler skips all of this). */
export function anyComputerCap(computers: readonly ComputerConfig[]): boolean {
  return computers.some((c) => typeof c.maxConcurrentRuns === "number" && c.maxConcurrentRuns > 0);
}

/** Where a task's run lands, for the computer caps. */
export type TaskComputerTarget =
  /** No declared computer with a cap is involved (ephemeral, a provider, no computer, an uncapped default): nothing to check. */
  | { kind: "free" }
  /** The task or mission names this computer (or the agent's only capped computer is its default): it waits while it is full. */
  | { kind: "pinned"; computer: string }
  /** The agent's capped computers, best first (default, then its list): the least loaded with a free slot. */
  | { kind: "pool"; computers: string[] };

/**
 * Where a task's run lands (as computerSelection in sandbox.ts resolves it, plus the pool).
 * `levels`: the task's own sandbox (Task.sandbox or its mission entry) and the mission's.
 */
export function taskComputerTarget(
  levels: { task?: SandboxSettings; mission?: SandboxSettings },
  agent: { computers?: string[]; defaultComputer?: string },
  computers: readonly ComputerConfig[],
): TaskComputerTarget {
  const allowed = agentComputerIds(agent);
  const capOf = (id: string | undefined) => (id ? computers.find((c) => c.id === id)?.maxConcurrentRuns : undefined);
  const pin = (id: string | undefined): TaskComputerTarget => (id && capOf(id) ? { kind: "pinned", computer: id } : { kind: "free" });
  for (const level of ["task", "mission"] as const) {
    const s = levels[level];
    if (!s) continue;
    if (s.computer === EPHEMERAL_COMPUTER || s.provider || s.isolation === "fresh") return { kind: "free" };
    if (s.computer) {
      // not one of the agent's computers: its default applies (computerSelection)
      return pin(allowed.includes(s.computer) ? s.computer : agent.defaultComputer);
    }
  }
  const def = agent.defaultComputer && agent.defaultComputer !== HOST_COMPUTER_ID ? agent.defaultComputer : undefined;
  // an uncapped default always has room: it is used as before
  if (def && !capOf(def)) return { kind: "free" };
  const ordered = [...new Set([...(def ? [def] : []), ...(agent.computers ?? [])])];
  const pool = ordered.filter((id) => id !== HOST_COMPUTER_ID && !!capOf(id));
  if (pool.length === 0) return { kind: "free" };
  if (pool.length === 1 && pool[0] === def) return { kind: "pinned", computer: def };
  return { kind: "pool", computers: pool };
}

/** A computer that is full: who waits for it. */
export interface FullComputer {
  id: string;
  running: number;
  max: number;
}

/** The computer a task may start on now, or the full computers it waits for. */
export type ComputerPick =
  /** It may start. `computer`: the pool computer it must run on (absent: wherever its sandbox resolves). */
  | { ok: true; computer?: string }
  | { ok: false; full: FullComputer[] };

export function pickComputer(target: TaskComputerTarget, loads: ReadonlyMap<string, ComputerLoad>, computers: readonly ComputerConfig[]): ComputerPick {
  if (target.kind === "free") return { ok: true };
  const state = (id: string): FullComputer => ({ id, running: loads.get(id)?.running ?? 0, max: computers.find((c) => c.id === id)?.maxConcurrentRuns ?? Infinity });
  if (target.kind === "pinned") {
    const s = state(target.computer);
    return s.running < s.max ? { ok: true } : { ok: false, full: [s] };
  }
  const states = target.computers.map(state);
  const free = states.filter((s) => s.running < s.max);
  if (free.length === 0) return { ok: false, full: states };
  // least loaded; the earlier one (default, then list order) on a tie
  let best = free[0]!;
  for (const s of free) if (s.running < best.running) best = s;
  return { ok: true, computer: best.id };
}

/** Count one more run on a computer (the scheduler, within a tick). */
export function addComputerLoad(loads: Map<string, ComputerLoad>, computer: string, agent: string): void {
  let l = loads.get(computer);
  if (!l) loads.set(computer, (l = { running: 0, byAgent: {} }));
  l.running++;
  l.byAgent[agent] = (l.byAgent[agent] ?? 0) + 1;
}

/**
 * Why a ready task waits for a free slot (the scheduler's last tick): its agent is at its
 * maxConcurrency, its computer is at its maxConcurrentRuns (every pool computer, for an agent with
 * several), or the instance is at settings.maxConcurrency. "external": an external agent's ready
 * task waits for an outside worker to claim it (no slot, no cap: running/max are 0).
 */
export interface TaskQueueReason {
  reason: "agent" | "computer" | "instance" | "external";
  /** "Queued: computer ms-nina-01 is full (2/2)". */
  message: string;
  agent: string;
  /** reason computer: the computer it waits for (the least loaded, when several are full). */
  computer?: string;
  /** reason computer: every computer it could run on, all full. */
  computers?: FullComputer[];
  running: number;
  max: number;
  /** When it started waiting for this reason. */
  since: string;
}

export function agentQueueReason(agent: string, running: number, max: number, since: string): TaskQueueReason {
  return { reason: "agent", agent, running, max, since, message: `Queued: agent ${agent} is at its limit (${running}/${max} running)` };
}

export function instanceQueueReason(agent: string, running: number, max: number, since: string): TaskQueueReason {
  return { reason: "instance", agent, running, max, since, message: `Queued: the instance is at its limit (settings.maxConcurrency ${running}/${max})` };
}

/** An external agent's ready task: Polpo never runs it, an outside worker claims it (external-agents.ts). */
export function externalQueueReason(agent: string, since: string): TaskQueueReason {
  return { reason: "external", agent, running: 0, max: 0, since, message: `Waiting for an external worker to claim it (agent ${agent} runs outside Polpo)` };
}

export function computerQueueReason(agent: string, full: FullComputer[], since: string): TaskQueueReason {
  const first = [...full].sort((a, b) => a.running / a.max - b.running / b.max)[0]!;
  const message = full.length === 1
    ? `Queued: computer ${first.id} is full (${first.running}/${first.max})`
    : `Queued: all of ${agent}'s computers are full (${full.map((f) => `${f.id} ${f.running}/${f.max}`).join(", ")})`;
  return {
    reason: "computer", agent, computer: first.id, running: first.running, max: first.max, since, message,
    ...(full.length > 1 ? { computers: full.map((f) => ({ ...f })) } : {}),
  };
}

/** Same reason (since aside): no event when nothing changed. */
export function sameQueueReason(a: TaskQueueReason | undefined, b: TaskQueueReason | undefined): boolean {
  if (!a || !b) return a === b;
  return a.message === b.message;
}

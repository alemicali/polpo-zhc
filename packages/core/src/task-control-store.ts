export type TaskDirectionMode = "steer" | "follow_up" | "continue";
export type TaskDirectionStatus = "queued" | "delivered" | "applied" | "failed";

export interface TaskDirection {
  id: string;
  taskId: string;
  runId?: string;
  mode: TaskDirectionMode;
  message: string;
  status: TaskDirectionStatus;
  createdAt: string;
  deliveredAt?: string;
  appliedAt?: string;
  error?: string;
}

export interface AgentConversationCheckpoint {
  taskId: string;
  runId: string;
  /** Last fully-consistent pi-agent-core message history (empty for a run on a harness or CLI engine). */
  messages: unknown[];
  savedAt: string;
  turnCount: number;
  /**
   * The engine of the run that wrote it (runEngineKey: "polpo", "harness:codex", "cli:claude"…) and
   * the computer it ran on. A continuation resumes a session only on the same engine and computer;
   * absent on checkpoints written before they were recorded (then nothing is compared).
   */
  engine?: string;
  computerId?: string;
}

/** The engine a run uses, as checkpoints record it: "polpo", "harness:<harness>" or "cli:<cli>". */
export function runEngineKey(kinds: { cli?: string; harness?: string }): string {
  if (kinds.cli) return `cli:${kinds.cli}`;
  if (kinds.harness) return `harness:${kinds.harness}`;
  return "polpo";
}

/**
 * Why a continuation cannot resume the previous run's session: the engine or the computer changed
 * since that run (one harness can't resume another's conversation, and another computer has none
 * of the old one's state). Undefined: it may resume (or the checkpoint predates the record).
 */
export function continuationSwitch(previous: Pick<AgentConversationCheckpoint, "engine" | "computerId"> | undefined, current: { engine: string; computerId: string }): string | undefined {
  if (!previous?.engine) return undefined;
  if (previous.engine !== current.engine) return `the previous run was on ${previous.engine}, this one on ${current.engine}`;
  if ((previous.computerId ?? "host") !== current.computerId) return `the previous run was on computer ${previous.computerId ?? "host"}, this one on ${current.computerId}`;
  return undefined;
}

export type BackgroundWaitState = "waiting" | "ready" | "running" | "completed" | "failed" | "cancelled";

export interface BackgroundWait {
  id: string;
  taskId: string;
  sessionId: string;
  targetStatus?: string;
  state: BackgroundWaitState;
  lastTaskStatus?: string;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  triggeredAt?: string;
  completedAt?: string;
  error?: string;
}

export interface BackgroundWaitStore {
  createBackgroundWait(input: { taskId: string; sessionId: string; targetStatus?: string }): Promise<BackgroundWait>;
  getBackgroundWait(id: string): Promise<BackgroundWait | undefined>;
  /**
   * Newest first. `states` narrows the list to waits in those states; a store may ignore it
   * and return every wait, so callers still check `state`.
   */
  listBackgroundWaits(sessionId?: string, states?: readonly BackgroundWaitState[]): Promise<BackgroundWait[]>;
  markBackgroundWaitReady(id: string, taskStatus: string): Promise<boolean>;
  claimBackgroundWait(id: string): Promise<BackgroundWait | undefined>;
  completeBackgroundWait(id: string): Promise<void>;
  failBackgroundWait(id: string, error: string): Promise<void>;
  requeueBackgroundWait(id: string): Promise<void>;
  cancelBackgroundWait(id: string): Promise<boolean>;
  recoverBackgroundWaits(): Promise<number>;
}

export interface TaskControlStore extends Partial<BackgroundWaitStore> {
  enqueueDirection(input: {
    taskId: string;
    runId?: string;
    mode: TaskDirectionMode;
    message: string;
  }): Promise<TaskDirection>;
  /** Atomically claim queued directions for this task and run. */
  claimDirections(taskId: string, runId: string): Promise<TaskDirection[]>;
  markDirectionApplied(id: string): Promise<void>;
  failDirection(id: string, error: string): Promise<void>;
  /** Return an interrupted continuation to the unbound queue for a replacement run. */
  requeueDirection(id: string): Promise<void>;
  listDirections(taskId: string): Promise<TaskDirection[]>;
  saveCheckpoint(checkpoint: AgentConversationCheckpoint): Promise<void>;
  getCheckpoint(taskId: string): Promise<AgentConversationCheckpoint | undefined>;
}

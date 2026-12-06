import type { Task, TaskStatus, PolpoState, Mission } from "./types.js";

/** Largest page GET /tasks (and a store's getTasksPage) returns: a desktop list's first page. */
export const MAX_TASKS_PAGE = 500;

/**
 * A change stamp a store may attach to the tasks it returns (getTasksPage, getAllTasks): a
 * non-enumerable symbol property, so it never reaches JSON. It must change whenever anything in
 * the stored task changes (the SQL stores: the row's `version`, bumped by every writer, and its
 * `updatedAt`). List routes build their ETag from the stamps before projecting and serializing
 * the tasks; a task without a stamp makes them hash the content instead.
 */
export const TASK_STAMP: unique symbol = Symbol.for("polpo.task.stamp") as never;

/** The task's change stamp, if its store attached one. */
export function taskStampOf(task: unknown): string | undefined {
  const v = task && typeof task === "object" ? (task as Record<symbol, unknown>)[TASK_STAMP] : undefined;
  return typeof v === "string" ? v : undefined;
}

/** Attach a change stamp to a task (non-enumerable; returns the task). */
export function withTaskStamp<T extends object>(task: T, stamp: string): T {
  Object.defineProperty(task, TASK_STAMP, { value: stamp, enumerable: false, configurable: true });
  return task;
}

/**
 * Abstract interface for task persistence.
 * Implementations can be JSON file, SQLite, PostgreSQL, or in-memory (for tests).
 *
 * All methods return Promise to support async backends (PostgreSQL, cloud DBs).
 * Synchronous implementations (SQLite, file) can simply use `async` keyword.
 */
export interface TaskStore {
  // State access
  getState(): Promise<PolpoState>;
  setState(partial: Partial<PolpoState>): Promise<void>;

  // Task CRUD
  addTask(task: Omit<Task, "id" | "status" | "retries" | "createdAt" | "updatedAt"> & { status?: TaskStatus }): Promise<Task>;
  getTask(taskId: string): Promise<Task | undefined>;
  getAllTasks(): Promise<Task[]>;
  updateTask(taskId: string, updates: Partial<Omit<Task, "id" | "status">>, opts?: TaskUpdateOptions): Promise<Task>;
  removeTask(taskId: string): Promise<boolean>;
  removeTasks(filter: (task: Task) => boolean): Promise<number>;

  // State machine
  transition(taskId: string, newStatus: TaskStatus): Promise<Task>;

  /** Bypass state machine — sets status directly with mandatory reason logging.
   *  Use ONLY for recovery, race-condition fallbacks, and fix/Q&A re-runs. */
  unsafeSetStatus(taskId: string, newStatus: TaskStatus, reason: string): Promise<Task>;

  // Lifecycle
  close?(): Promise<void> | void;

  // Mission persistence (optional)
  saveMission?(mission: Omit<Mission, "id" | "createdAt" | "updatedAt">): Promise<Mission>;
  getMission?(missionId: string): Promise<Mission | undefined>;
  getMissionByName?(name: string): Promise<Mission | undefined>;
  getAllMissions?(): Promise<Mission[]>;
  updateMission?(missionId: string, updates: Partial<Omit<Mission, "id">>): Promise<Mission>;
  deleteMission?(missionId: string): Promise<boolean>;
  nextMissionName?(): Promise<string>;
}

/**
 * Options of TaskStore.updateTask. `keepUpdatedAt`: a bookkeeping change (e.g. where a moved output
 * file now lives) that is not news about the task: its updatedAt stays as it was, unless `updates`
 * carries one (a repair setting it back).
 */
export interface TaskUpdateOptions {
  keepUpdatedAt?: boolean;
}

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import type { Task, TaskStatus, PolpoState } from "../core/types.js";
import type { TaskStore, TaskUpdateOptions } from "../core/task-store.js";
import { assertValidTransition } from "../core/state-machine.js";

export class JsonTaskStore implements TaskStore {
  private statePath: string;
  private state: PolpoState;

  constructor(polpoDir: string) {
    this.statePath = join(polpoDir, "state.json");
    this.state = this.load();
  }

  private load(): PolpoState {
    if (existsSync(this.statePath)) {
      const raw = readFileSync(this.statePath, "utf-8");
      return JSON.parse(raw) as PolpoState;
    }
    return {
      project: "",
      teams: [{ name: "", agents: [] }],
      tasks: [],
      processes: [],
    };
  }

  private persist(): void {
    const dir = join(this.statePath, "..");
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    // Atomic write: write to temp file, then rename
    const tmp = this.statePath + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf-8");
    renameSync(tmp, this.statePath);
  }

  async getState(): Promise<PolpoState> {
    return this.state;
  }

  async setState(partial: Partial<PolpoState>): Promise<void> {
    Object.assign(this.state, partial);
    this.persist();
  }

  async addTask(
    task: Omit<Task, "id" | "status" | "retries" | "createdAt" | "updatedAt"> & { status?: TaskStatus },
  ): Promise<Task> {
    const now = new Date().toISOString();
    const newTask: Task = {
      ...task,
      id: nanoid(),
      status: task.status ?? "pending",
      retries: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.state.tasks.push(newTask);
    this.persist();
    return newTask;
  }

  async getTask(taskId: string): Promise<Task | undefined> {
    return this.state.tasks.find((t) => t.id === taskId);
  }

  async getAllTasks(): Promise<Task[]> {
    return this.state.tasks;
  }

  async unsafeSetStatus(taskId: string, newStatus: TaskStatus, reason: string): Promise<Task> {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const from = task.status;
    task.status = newStatus;
    task.updatedAt = new Date().toISOString();
    this.persist();
    console.warn(`[unsafeSetStatus] ${taskId}: ${from} → ${newStatus} — ${reason}`);
    return task;
  }

  async updateTask(taskId: string, updates: Partial<Omit<Task, "id" | "status">>, opts?: TaskUpdateOptions): Promise<Task> {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    Object.assign(task, updates, { updatedAt: opts?.keepUpdatedAt ? (updates.updatedAt ?? task.updatedAt) : new Date().toISOString() });
    this.persist();
    return task;
  }

  async removeTask(taskId: string): Promise<boolean> {
    const idx = this.state.tasks.findIndex((t) => t.id === taskId);
    if (idx < 0) return false;
    this.state.tasks.splice(idx, 1);
    this.persist();
    return true;
  }

  async removeTasks(filter: (task: Task) => boolean): Promise<number> {
    const before = this.state.tasks.length;
    this.state.tasks = this.state.tasks.filter((t) => !filter(t));
    const removed = before - this.state.tasks.length;
    if (removed > 0) this.persist();
    return removed;
  }

  async transition(taskId: string, newStatus: TaskStatus): Promise<Task> {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    assertValidTransition(task.status, newStatus);

    if (newStatus === "pending" && task.status === "failed") {
      task.retries += 1;
    }

    task.status = newStatus;
    task.updatedAt = new Date().toISOString();
    this.persist();
    return task;
  }
}

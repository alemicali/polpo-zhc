/**
 * Paused tasks that resume by themselves at their natural deadline (TaskPause.autoResume): ONE
 * timer, set to the earliest due time among the paused tasks, recomputed when a task is paused or
 * resumed, or the setting changes — never a polling loop.
 *
 * At the due time, for each task due:
 * - skipped when it is no longer paused, or paused again since (another pause);
 * - with a check (a subscription usage rule): the condition is verified first (the account's usage
 *   read again). Still at or over the threshold → moved to the next reset; else resumed by Polpo;
 * - without a check: resumed.
 * A resume continues the paused run (or the next phase of the task), as a person's resume does.
 */
import type { Task, TaskPause } from "@polpo-ai/core";

/** The verdict of a check: resume now, or wait until `nextAt` (ISO). */
export type AutoResumeVerdict = { resume: true; message?: string } | { resume: false; nextAt: string; reason: string };

export interface AutoResumeDeps {
  /** The tasks (the paused ones are looked at). */
  tasks: () => Promise<Task[]>;
  /** Resume a task (by "Polpo"), told `message`. */
  resume: (taskId: string, message: string) => Promise<unknown>;
  /** Save a task's pause (the autoResume moved to a later time). */
  savePause: (taskId: string, pause: TaskPause) => Promise<unknown>;
  /** Verify a pause's check (absent: a check is treated as passed; the run's gate checks again anyway). */
  check?: (check: NonNullable<NonNullable<TaskPause["autoResume"]>["check"]>, task: Task) => Promise<AutoResumeVerdict>;
  log?: (level: "info" | "warn", message: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** setTimeout's longest delay (about 24.8 days): later deadlines are reached in steps. */
const MAX_DELAY = 2_147_000_000;
/** After this many failed checks in a row a task stops being rescheduled (it stays paused). */
const MAX_ATTEMPTS = 50;

export class AutoResumeScheduler {
  private timer: unknown;
  private dueAt: number | undefined;
  private running = false;
  private again = false;
  private stopped = false;

  constructor(private readonly deps: AutoResumeDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** When the next task is due (epoch ms), if any. */
  get nextDueAt(): number | undefined { return this.dueAt; }

  /** Look at the paused tasks again and set the one timer (call on every pause / resume / change). */
  async refresh(): Promise<void> {
    if (this.stopped) return;
    const tasks = await this.deps.tasks().catch(() => [] as Task[]);
    let next: number | undefined;
    for (const t of tasks) {
      const at = dueOf(t);
      if (at !== undefined && (next === undefined || at < next)) next = at;
    }
    this.arm(next);
  }

  stop(): void {
    this.stopped = true;
    this.arm(undefined);
  }

  private arm(at: number | undefined): void {
    if (this.timer !== undefined) (this.deps.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
    this.dueAt = at;
    if (at === undefined || this.stopped) return;
    const delay = Math.min(MAX_DELAY, Math.max(0, at - this.now()));
    const fire = () => { this.timer = undefined; void this.fire(); };
    const t = (this.deps.setTimer ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; }))(fire, delay);
    this.timer = t;
  }

  /** Handle the tasks that are due now (exposed for tests and for a manual "check now"). */
  async fire(): Promise<void> {
    if (this.running) { this.again = true; return; }
    this.running = true;
    try {
      const now = this.now();
      const tasks = await this.deps.tasks().catch(() => [] as Task[]);
      for (const t of tasks) {
        const at = dueOf(t);
        if (at === undefined || at > now) continue;
        await this.handle(t).catch((err) => this.deps.log?.("warn", `[${t.id}] automatic resume failed: ${(err as Error).message}`));
      }
    } finally {
      this.running = false;
    }
    if (this.again) { this.again = false; await this.fire(); return; }
    await this.refresh();
  }

  private async handle(t: Task): Promise<void> {
    const pause = t.pause!;
    const ar = pause.autoResume!;
    if (ar.check && this.deps.check) {
      let verdict: AutoResumeVerdict;
      try {
        verdict = await this.deps.check(ar.check, t);
      } catch (err) {
        verdict = { resume: false, nextAt: new Date(this.now() + 15 * 60_000).toISOString(), reason: `the check failed (${(err as Error).message})` };
      }
      if (!verdict.resume) {
        const attempts = (ar.attempts ?? 0) + 1;
        if (attempts >= MAX_ATTEMPTS) {
          const { autoResume: _drop, ...rest } = pause;
          await this.deps.savePause(t.id, rest as TaskPause);
          this.deps.log?.("warn", `[${t.id}] automatic resume given up after ${attempts} checks: ${verdict.reason}`);
          return;
        }
        // never sooner than a minute from now (a reset time already past would loop)
        const nextAt = Math.max(Date.parse(verdict.nextAt) || 0, this.now() + 60_000);
        await this.deps.savePause(t.id, { ...pause, autoResume: { ...ar, at: new Date(nextAt).toISOString(), attempts } });
        this.deps.log?.("info", `[${t.id}] stays paused: ${verdict.reason}; checked again at ${new Date(nextAt).toISOString()}`);
        return;
      }
      await this.deps.resume(t.id, verdict.message ?? "Resumed automatically: the condition it was paused for is over.");
      this.deps.log?.("info", `[${t.id}] resumed automatically`);
      return;
    }
    await this.deps.resume(t.id, ar.check
      ? "Resumed automatically at its deadline (the condition is checked again before the run)."
      : `Resumed automatically at ${ar.at}, as set${ar.setBy ? ` by ${ar.setBy}` : ""}.`);
    this.deps.log?.("info", `[${t.id}] resumed automatically`);
  }
}

/** When a paused task is due to resume by itself (epoch ms), if it is. */
function dueOf(t: Task): number | undefined {
  if (t.status !== "paused") return undefined;
  const at = t.pause?.autoResume?.at;
  if (!at) return undefined;
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Drives the task Live Activity on iPhones by push (docs/mobile-push.md, "Live Activities").
 *
 * The app hands over one push token per activity it shows (POST /apns/live-activity or
 * /expo-push/live-activity, kind "update"). When a followed task changes — its agent reports
 * activity, or the task moves to another status — every token of that task gets an
 * `apns-push-type: liveactivity` push on `<bundle>.push-type.liveactivity`: an `update` (priority 5,
 * at most one per task every 15 s, the latest state wins) or, when the task is over, an `end`
 * (priority 10) with the final state, after which the task's tokens are dropped. Dead tokens
 * (410, BadDeviceToken) are removed as they answer.
 */
import type { LiveActivityTokenStoreLike, LiveActivityTokenRecord } from "../../stores/notification-device-stores.js";
import { maskToken, type ApnsClient } from "./client.js";
import {
  activityLine,
  isTerminalForLiveActivity,
  liveActivityPayload,
  liveActivityStatus,
  type LiveActivityContentState,
} from "./payload.js";

/** What the run of a task is doing now (AgentActivity, the parts the activity shows). */
export interface TaskActivitySnapshot {
  summary?: string;
  lastTool?: string;
  lastFile?: string;
  toolCalls?: number;
}

export interface LiveActivityPusherDeps {
  store: () => LiveActivityTokenStoreLike;
  /** The APNs client, undefined when APNs is not configured. */
  client: () => ApnsClient | undefined;
  /** The current activity of the task's run, if it has one. */
  activity: (taskId: string) => Promise<TaskActivitySnapshot | undefined>;
  /** The task's current status (read once per task, transitions keep it up to date). */
  taskStatus?: (taskId: string) => Promise<string | undefined>;
  log?: (level: "info" | "warn", message: string) => void;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Minimum time between two updates of the same task. Default 15 s. */
  throttleMs?: number;
  /** Timers (tests). */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** Re-read which tasks are followed at least this often (tokens may arrive from another process). */
const FOLLOWED_TTL_MS = 30_000;
/** Without news the system dims the activity after this long. */
const STALE_AFTER_S = 5 * 60;
/** A finished run stays this long on the Lock Screen. */
const DISMISS_AFTER_S = 15 * 60;
/** Same content is sent again only after this long (to push the stale date forward). */
const KEEPALIVE_MS = 2 * 60_000;

interface TaskState {
  status: string;
  /** `status` came from the task or a transition (not the default). */
  statusKnown: boolean;
  line: string;
  toolCalls: number;
  lastSentAt: number;
  lastSentKey?: string;
  timer?: unknown;
}

export class LiveActivityPusher {
  private tasks = new Map<string, TaskState>();
  private followed?: { ids: Set<string>; at: number };
  private now: () => number;
  private throttleMs: number;
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (t: unknown) => void;
  /** Sends in flight (tests await them). */
  private inflight = new Set<Promise<void>>();

  constructor(private deps: LiveActivityPusherDeps) {
    this.now = deps.now ?? Date.now;
    this.throttleMs = deps.throttleMs ?? 15_000;
    this.setTimer = deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  /** A token for this task was just stored: follow it right away. */
  noteFollowed(taskId: string): void {
    this.followed?.ids.add(taskId);
  }

  private async isFollowed(taskId: string): Promise<boolean> {
    if (!this.followed || this.now() - this.followed.at > FOLLOWED_TTL_MS) {
      try {
        this.followed = { ids: new Set(await this.deps.store().followedTaskIds()), at: this.now() };
      } catch {
        return false;
      }
    }
    return this.followed.ids.has(taskId);
  }

  /** `agent:activity`: the agent of a task did something. */
  onActivity(e: { taskId: string; summary?: string; tool?: string; file?: string }): void {
    this.track((async () => {
      if (!(await this.isFollowed(e.taskId))) return;
      const st = this.state(e.taskId);
      const line = activityLine({ summary: e.summary, lastTool: e.tool, lastFile: e.file });
      if (line) st.line = line;
      this.schedule(e.taskId);
    })());
  }

  /** `task:transition`: the task moved to `to`. */
  onTransition(e: { taskId: string; to: string }): void {
    this.track((async () => {
      if (!(await this.isFollowed(e.taskId))) {
        this.tasks.delete(e.taskId);
        return;
      }
      const st = this.state(e.taskId);
      st.status = e.to;
      st.statusKnown = true;
      if (st.timer !== undefined) { this.clearTimer(st.timer); st.timer = undefined; }
      if (isTerminalForLiveActivity(e.to)) await this.end(e.taskId);
      else await this.update(e.taskId, true);
    })());
  }

  /** Wait for every push started so far (tests, shutdown). */
  async flush(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight]);
  }

  stop(): void {
    for (const st of this.tasks.values()) if (st.timer !== undefined) this.clearTimer(st.timer);
    this.tasks.clear();
  }

  private track(p: Promise<void>): void {
    const tracked = p.catch((err) => this.deps.log?.("warn", `[live-activity] ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => this.inflight.delete(tracked));
    this.inflight.add(tracked);
  }

  private state(taskId: string): TaskState {
    let st = this.tasks.get(taskId);
    if (!st) {
      st = { status: "in_progress", statusKnown: false, line: "", toolCalls: 0, lastSentAt: 0 };
      this.tasks.set(taskId, st);
    }
    return st;
  }

  /** Send now if the last update is old enough, else once the throttle window ends (latest state wins). */
  private schedule(taskId: string): void {
    const st = this.state(taskId);
    if (st.timer !== undefined) return;
    const wait = st.lastSentAt + this.throttleMs - this.now();
    if (wait <= 0) {
      this.track(this.update(taskId, false));
      return;
    }
    st.timer = this.setTimer(() => {
      st.timer = undefined;
      this.track(this.update(taskId, false));
    }, wait);
  }

  private async contentState(taskId: string, ended: boolean): Promise<LiveActivityContentState> {
    const st = this.state(taskId);
    if (!st.statusKnown && this.deps.taskStatus) {
      const status = await this.deps.taskStatus(taskId).catch(() => undefined);
      if (status) { st.status = status; st.statusKnown = true; }
    }
    const activity = await this.deps.activity(taskId).catch(() => undefined);
    if (activity) {
      const line = activityLine(activity);
      if (line) st.line = line;
      if (typeof activity.toolCalls === "number") st.toolCalls = activity.toolCalls;
    }
    const now = Math.floor(this.now() / 1000);
    return {
      status: liveActivityStatus(st.status),
      line: st.line,
      toolCalls: st.toolCalls,
      updatedAt: now,
      ...(ended ? { endedAt: now } : {}),
    };
  }

  private async update(taskId: string, statusChanged: boolean): Promise<void> {
    const client = this.deps.client();
    if (!client) return;
    const tokens = await this.deps.store().listForTask(taskId);
    if (!tokens.length) {
      this.followed?.ids.delete(taskId);
      this.tasks.delete(taskId);
      return;
    }
    const st = this.state(taskId);
    const state = await this.contentState(taskId, false);
    const key = `${state.status}\n${state.line}\n${state.toolCalls}`;
    if (!statusChanged && key === st.lastSentKey && this.now() - st.lastSentAt < KEEPALIVE_MS) return;
    st.lastSentAt = this.now();
    st.lastSentKey = key;
    const payload = liveActivityPayload({ event: "update", state, now: state.updatedAt, staleAfter: STALE_AFTER_S });
    await this.sendAll(client, tokens, payload, 5);
  }

  private async end(taskId: string): Promise<void> {
    const client = this.deps.client();
    const store = this.deps.store();
    const tokens = await store.listForTask(taskId);
    if (client && tokens.length) {
      const state = await this.contentState(taskId, true);
      const payload = liveActivityPayload({ event: "end", state, now: state.updatedAt, dismissAfter: DISMISS_AFTER_S });
      await this.sendAll(client, tokens, payload, 10);
    }
    await store.removeForTask(taskId);
    this.followed?.ids.delete(taskId);
    this.tasks.delete(taskId);
  }

  private async sendAll(client: ApnsClient, tokens: LiveActivityTokenRecord[], payload: Record<string, unknown>, priority: 5 | 10): Promise<void> {
    const store = this.deps.store();
    await Promise.all(tokens.map(async (t) => {
      try {
        const res = await client.send({
          token: t.token,
          environment: t.environment,
          topic: `${t.bundleId}.push-type.liveactivity`,
          pushType: "liveactivity",
          priority,
          payload,
        });
        if (res.dead) await store.removeToken(t.token);
        else if (!res.ok) this.deps.log?.("warn", `[live-activity] ${maskToken(t.token)}: ${res.reason ?? res.status}`);
      } catch (err) {
        this.deps.log?.("warn", `[live-activity] ${maskToken(t.token)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }));
  }
}

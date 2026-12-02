/**
 * Egress health, on the server, once a minute: every running remote computer whose egress needs
 * watching (egressMode "full", or a "block" / "pause" failure policy) is checked through
 * tailnetEgress.ensure(), which also puts its full tunnel in the state its policy wants (active,
 * blocked, direct). Each change of state is announced (computer:changed, action "egress") and
 * logged; with the "pause" policy the tasks running on (or pinned to) the computer are paused
 * while the proxy does not answer (Polpo's own pause: the run stops and is continued on resume)
 * and resumed when it answers again. Computers with browser-only egress and the default "direct"
 * policy are never looked at here (they are checked on their browser's use, as before).
 */
import {
  isRemoteComputer, tailnetEgressFor,
  type ComputerConfig, type PolpoEventMap,
} from "@polpo-ai/core";
import type { ComputerManager } from "./computers.js";
import { driverHost } from "./computers.js";
import { tailnetEgress, type TailnetStatus } from "./tailnet-egress.js";
import type { EgressTunnelState, EgressTunnelStatus } from "./egress-tunnel.js";

/** What a paused task's pause says (it is resumed only when its reason is this one). */
export function egressPauseReason(computerId: string, proxy: string): string {
  return `egress proxy "${proxy}" unreachable from computer ${computerId} (failure policy pause)`;
}

export interface EgressHealthDeps {
  computers: () => readonly ComputerConfig[];
  settings: () => { egressProxies?: Record<string, string>; tailscale?: unknown; egressFailurePolicy?: unknown } | undefined;
  instance?: () => string | undefined;
  manager: () => ComputerManager;
  emit: (payload: PolpoEventMap["computer:changed"]) => void;
  /** Pause what runs on (or is pinned to) the computer, with this reason; the ids paused. */
  pauseTasks?: (computerId: string, reason: string) => Promise<string[]>;
  /** Resume the tasks paused with this reason; the ids resumed. */
  resumeTasks?: (computerId: string, reason: string, message: string) => Promise<string[]>;
  log?: (level: "info" | "warn", message: string) => void;
  /** Tests: the check (default: tailnetEgress.ensure on the running machine; undefined when it is not running). */
  check?: (c: ComputerConfig, ref: NonNullable<ReturnType<typeof tailnetEgressFor>>["tailnet"]) => Promise<TailnetStatus | undefined>;
}

/** Each watched computer's last egress state, as this server saw it. */
export interface EgressHealthEntry {
  state: EgressTunnelState;
  tunnel?: EgressTunnelStatus;
  checkedAt: string;
}

/** Whether a computer's egress is watched here (full mode, or a policy other than "direct"). */
export function egressWatched(ref: { mode?: "full"; failurePolicy?: string } | undefined): boolean {
  return !!ref && (ref.mode === "full" || (!!ref.failurePolicy && ref.failurePolicy !== "direct"));
}

export class EgressHealth {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private readonly states = new Map<string, EgressHealthEntry>();
  /** Computers whose tasks this server paused (resumed once the proxy answers, even after a stop in between). */
  private readonly pausedHere = new Set<string>();

  constructor(private readonly deps: EgressHealthDeps, private readonly everyMs = 60_000) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The last state seen of a computer's egress (undefined: not watched, or not checked yet). */
  last(computerId: string): EgressHealthEntry | undefined {
    return this.states.get(computerId);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const settings = this.deps.settings();
      const watched = new Set<string>();
      for (const c of this.deps.computers()) {
        if (!isRemoteComputer(c) || !c.egress) continue;
        const egress = tailnetEgressFor(c, settings, this.deps.instance?.());
        if (!egressWatched(egress?.tailnet)) continue;
        watched.add(c.id);
        await this.checkOne(c, egress!).catch((err) => this.deps.log?.("warn", `Computer "${c.id}": egress check failed: ${(err as Error).message}`));
      }
      // no longer watched (egress mode or policy changed): forgotten, and its egress pauses lifted
      for (const [id, entry] of [...this.states]) {
        if (watched.has(id)) continue;
        this.states.delete(id);
        if (entry.state === "paused" || this.pausedHere.delete(id)) {
          const proxy = this.deps.computers().find((x) => x.id === id)?.egress;
          if (proxy) await this.resume(id, proxy, "its egress failure policy changed");
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async checkOne(c: ComputerConfig, egress: NonNullable<ReturnType<typeof tailnetEgressFor>>): Promise<void> {
    const now = new Date().toISOString();
    const manager = this.deps.manager();
    // only a machine known to run is looked at (never started, never asked to the provider for nothing);
    // while its tasks are paused it is kept up (not idle-stopped), so the proxy's return is seen
    const check = this.deps.check ?? ((x: ComputerConfig, ref: typeof egress.tailnet) => manager.whenRunning(x, async (d) => {
      const st = await tailnetEgress.ensure(driverHost(d), ref);
      if (st.tunnel?.state === "paused") manager.touch(x, d, true);
      return st;
    }));
    const status = manager.live(c.id).status === "running" ? await check(c, egress.tailnet) : undefined;
    const tunnel = status?.tunnel;
    const state: EgressTunnelState = tunnel?.state ?? "off";
    const prev = this.states.get(c.id);
    this.states.set(c.id, { state, ...(tunnel ? { tunnel } : {}), checkedAt: now });
    if (prev?.state !== state && (prev || state !== "off")) {
      const error = tunnel?.error ?? (state === "active" ? undefined : status?.error);
      this.deps.emit({
        id: c.id, action: "egress", egressState: state, ...(prev ? { previousEgressState: prev.state } : {}),
        ...(tunnel?.exitIp ? { exitIp: tunnel.exitIp } : {}), ...(error ? { error } : {}),
      });
      this.deps.log?.(state === "active" || state === "off" ? "info" : "warn",
        `Computer "${c.id}": egress ${prev ? `${prev.state} → ` : ""}${state}${tunnel?.exitIp ? ` (exit ${tunnel.exitIp})` : ""}${error ? `: ${error}` : ""}`);
    }
    if (state === "paused") {
      this.pausedHere.add(c.id);
      // every tick: a task that started meanwhile is paused too
      const paused = await this.deps.pauseTasks?.(c.id, egressPauseReason(c.id, egress.name)).catch((err) => {
        this.deps.log?.("warn", `Computer "${c.id}": its tasks could not be paused: ${(err as Error).message}`);
        return [] as string[];
      }) ?? [];
      if (paused.length) this.deps.log?.("warn", `Computer "${c.id}": paused ${paused.join(", ")} (egress proxy "${egress.name}" unreachable)`);
    } else if (state !== "off" && (prev === undefined || this.pausedHere.has(c.id))) {
      // back (or the first look since this server started): what an egress pause left paused goes on
      this.pausedHere.delete(c.id);
      await this.resume(c.id, egress.name, state === "active" ? `the egress proxy "${egress.name}" answers again` : `its egress failure policy is no longer pause`);
    }
  }

  private async resume(computerId: string, proxy: string, why: string): Promise<void> {
    const resumed = await this.deps.resumeTasks?.(computerId, egressPauseReason(computerId, proxy),
      `Your task was paused because computer ${computerId} could not reach its egress proxy "${proxy}" (its failure policy is pause). Now ${why}: go on where you left off.`,
    ).catch((err) => {
      this.deps.log?.("warn", `Computer "${computerId}": its paused tasks could not be resumed: ${(err as Error).message}`);
      return [] as string[];
    }) ?? [];
    if (resumed.length) this.deps.log?.("info", `Computer "${computerId}": resumed ${resumed.join(", ")} (${why})`);
  }
}

/**
 * The tasks to pause on a computer: those whose active run is on it, and pending / assigned ones
 * pinned to it (their own sandbox.computer, else their agent's default computer). Pure: the
 * server passes its tasks, runs and agents.
 */
export function tasksOnComputer(
  computerId: string,
  tasks: ReadonlyArray<{ id: string; status: string; assignTo?: string; sandbox?: { computer?: string } }>,
  activeRuns: ReadonlyArray<{ taskId: string; computerId?: string }>,
  agents: ReadonlyArray<{ name: string; defaultComputer?: string }>,
): string[] {
  const running = new Set(activeRuns.filter((r) => r.computerId === computerId).map((r) => r.taskId));
  const out: string[] = [];
  for (const t of tasks) {
    if (t.status === "paused" || t.status === "done" || t.status === "failed" || t.status === "cancelled") continue;
    if (running.has(t.id)) { out.push(t.id); continue; }
    if (t.status !== "pending" && t.status !== "assigned") continue;
    const pinned = t.sandbox?.computer ?? agents.find((a) => a.name === t.assignTo)?.defaultComputer;
    if (pinned === computerId) out.push(t.id);
  }
  return out;
}

/**
 * Computers: persistent machines agents work on (settings.computers), for the dashboard, Polpo
 * and API clients. Mounted under the authenticated API (/api/v1/computers).
 *
 *   GET    /computers                 list, with live status (?live=0: the last known status; the providers' answers are
 *                                     reused for 15 s, ?fresh=1 asks again) and the agents using each. Status "deleted":
 *                                     its machine (and snapshots) were deleted at the provider, outside Polpo
 *   POST   /computers                 create { id, name, kind, image?, snapshot?, template?, imageRef?, resources?, lifecycle?, network?, egress?, egressMode?, egressFailurePolicy?, egressDirect?, volumes?, desktop?, maxConcurrentRuns?, connection?, start? }
 *                                     kind "ssh": an always-on machine of your own reached over SSH, with connection { host, port? (22),
 *                                     user? ("root"), keyRef: { owner, service } (the vault entry holding the private key), hostKey? (pinned:
 *                                     a known_hosts line, "type base64" or "SHA256:…") }. Status "running" or "unreachable"; stop, restart,
 *                                     reset and recover are refused (400 NOT_SUPPORTED); delete only forgets it (nothing on it is touched)
 *                                     maxConcurrentRuns: most task runs and live harness sessions at once on it, all agents (absent: no cap);
 *                                     every computer answers `concurrency` { running, max?, agents: [{ name, running }], full }
 *                                     imageRef { image, version? }: a computer image of the registry (/computer-images); the answer's
 *                                     `warning` says when that version is not built (ready) on the computer's provider
 *   GET    /computers/:id             one computer (?detail=1: also its snapshots, activity, harness sessions, recent
 *                                     task runs on it and their cost, the image and region a new machine gets); registryImage:
 *                                     its registry image, the version it resolves to, the build on its provider, a newer version
 *   PATCH  /computers/:id             change name, description, image/snapshot/template or imageRef, resources, lifecycle, network, egress, egressMode, egressFailurePolicy, egressDirect, volumes, desktop { size }, connection (SSH machines: the whole object),
 *                                     maxConcurrentRuns (null: no cap), persistLogins (false: no copy of its sign-ins; the one kept is deleted) (id and kind stay)
 *   DELETE /computers/:id             { confirm: true }: deletes the machine and its disk (Daytona v2: and its snapshots), and the computer
 *   POST   /computers/:id/start       start, resume, or wake it from its snapshot (Daytona v2); created if it has no machine yet
 *   POST   /computers/:id/stop        { force? }: stop (Daytona v0 container), pause (E2B, Daytona v0 VM) or hibernate (Daytona v2:
 *                                     memory and disk snapshot, then the VM is deleted); never loses the machine. 409
 *                                     COMPUTER_BUSY (details.busy: running task runs, live harness sessions) unless force
 *                                     (body or ?force=true); else 202 at once with status "stopping": it goes on in the
 *                                     background (computer:changed), a failure lands in its activity and lastError
 *   POST   /computers/:id/restart     { force? }: refused while busy like stop (waits for the stop and start)
 *   POST   /computers/:id/reset       { confirm: true }: delete the machine (and its snapshots) and create a new one (its disk is lost)
 *   POST   /computers/:id/recover     { confirm: true }: a broken computer (`broken`: its machine cannot start any more, e.g. a
 *                                     Daytona v2 snapshot that failed its integrity check) gets a new machine from its image; the
 *                                     broken snapshot is discarded. Lost: its local disk and memory state; kept: its volumes,
 *                                     settings and other snapshots. Tasks paused because it broke are resumed. 409 NOT_BROKEN
 *                                     when it is not broken (reset wipes a healthy one), 400 CONFIRM_REQUIRED without confirm
 *   GET    /computers/:id/logins      its sign-ins kept across a recreation (persistLogins, default on for remote computers):
 *                                     enabled, when the encrypted copy was taken, its size, the folders and browser profiles it
 *                                     holds, when it was last put back, the last failure. Never the contents
 *   POST   /computers/:id/logins/backup   copy its sign-ins now (CLI accounts' config directories bound to it, browser
 *                                     profiles' sign-in files; 409 NOT_RUNNING when it does not run, 409 DISABLED when persistLogins is false)
 *   POST   /computers/:id/logins/restore  { confirm: true }: put the copy back on its running machine now (overwrites those
 *                                     files; a machine recreated from its image gets it by itself)
 *   DELETE /computers/:id/logins     delete the copy (a new machine then starts signed out)
 *   GET    /computers/:id/egress      a remote computer's egress through Tailscale: tailnet up/down, node, path (direct/DERP),
 *                                     proxy reachable, where its browser goes out now, egress mode / failure policy / tunnel state and exit address
 *                                     (looks inside only a running machine). egressMode "full" + egressFailurePolicy + egressDirect: remote computers with egress only
 *                                     egressDirect: hostnames / "*.domain" suffixes (at most 50) that go out directly even in full mode
 *   GET    /computers/:id/desktop     its live view (desktop.ts: display, VNC, websockify; never starts it, re-attaches after a
 *                                     restart) and who holds it; ?viewer=1 also this person's role (control or view) and the WS path
 *   POST   /computers/:id/desktop/start   start the live view (starts or wakes the computer); /desktop/stop stops it
 *   GET    /computers/:id/control     who holds its desktop (agent, or a person since when) and its agents' takeover requests
 *   POST   /computers/:id/takeover    { force? }: the signed-in person takes control (the agent's browser waits)
 *   POST   /computers/:id/release     { note?, force? }: give control back to the agent, with a note it reads
 *   WS     /computers/:id/desktop/vnc the live view itself (computer-desktop-ws.ts), authorized like the terminal; the server
 *                                     answers the VM's VNC password and lets input through only for the person holding it
 *   GET    /computers/:id/disk        its disk (computer-disk.ts): df of / and /tmp, the biggest directories, files deleted but
 *                                     held open, Polpo's leftovers in /tmp, what each clean target would free. Never starts it
 *                                     (409 NOT_RUNNING) unless ?start=1
 *   POST   /computers/:id/disk/clean  { confirm: true, targets?: polpo-temp | browser-cache | apt-cache | tmp-older-than-1d, start? }:
 *                                     removes only those (never browser profile data, never files in use); freed bytes.
 *                                     Starts a stopped machine unless start: false. Recorded in its activity
 *   POST   /computers/:id/exec        admins: { command, timeoutMs? (<= 120000, default 30000), confirm: true, start? }: one shell
 *                                     command on its machine through the provider (no SSH); exit code, stdout and stderr
 *                                     (64 KB each at most). Nothing of this server (environment, secrets) goes in. Starts a
 *                                     stopped machine unless start: false. Who ran what and its exit code go to its
 *                                     activity, never the output. Refused for "host"
 *
 * "host" (this server) is listed as a built-in computer; it cannot be changed, started or stopped.
 * Machines are created on first use (an agent's chat or task) or on start, never on every call.
 */
import { Hono, type Context } from "hono";
import {
  ComputerConfigError, HOST_COMPUTER, HOST_COMPUTER_ID, agentEgressName, computerEgressMode, computerPersistsLogins, computerEgressProblem, computerUsers, effectiveEgressFailurePolicy, isRemoteComputer, parseComputer, tailnetEgressFor,
  type AgentConfig, type ComputerConfig, type ComputerLoad, type EffectiveSandbox, type PolpoEventMap, type PolpoSettings, type Task,
} from "@polpo-ai/core";
import { computerDesktopSize, daytonaV2HibernateSettings, type DaytonaV2HibernateSettings } from "@polpo-ai/core/sandbox";
import type { HarnessSessionView } from "../../harness/control.js";
import { ComputerBrokenError, ComputerDeletedError, ComputerNotBrokenError, ComputerResetIncompleteError, RECOVER_EFFECT, SshComputerOperationError, SshUnreachableError, sshOperationMessage, computerEgressStatus, computerEgressSummary, driverHost, type ComputerEgressSummary, type ComputerLive, type ComputerManager } from "../../sandbox/computers.js";
import { computerChangeNote, computerNetworkProblem } from "../../sandbox/manager.js";
import { guardComputerEgress, tailnetEgress } from "../../sandbox/tailnet-egress.js";
import { SandboxNetworkConfigError } from "../../sandbox/remote-adapters.js";
import { desktopUnsupported, type ComputerDesktops, type DesktopStatus } from "../../sandbox/desktop.js";
import { ComputerControlError, type ComputerControlView } from "../../sandbox/computer-control.js";
import { computerBusy, computerBusyMessage, isComputerBusy } from "../../sandbox/computer-busy.js";
import type { ComputerTakeoverService } from "../../core/computer-takeover.js";
import type { ComputerImageInfo } from "../../sandbox/computer-images.js";
import type { RemoteDriver } from "../../sandbox/remote-adapters.js";
import { computerLoginBackups, computerLoginSources, loginHostOf, type LoginBackupInfo } from "../../sandbox/computer-logins.js";
import {
  EXEC_DEFAULT_TIMEOUT_MS, EXEC_MAX_TIMEOUT_MS, capOutput, cleanDisk, parseCleanTargets, readDisk, type DiskCleanTarget,
} from "../../sandbox/computer-disk.js";
export type { ComputerBusy } from "../../sandbox/computer-busy.js";

export interface ComputerRouteDeps {
  computers: () => ComputerConfig[];
  settings: () => PolpoSettings | undefined;
  agents: () => Promise<AgentConfig[]>;
  /** What each computer runs now (task runs plus live harness sessions, all agents): `concurrency` against its maxConcurrentRuns. */
  loads?: () => Promise<ReadonlyMap<string, ComputerLoad>>;
  manager: () => ComputerManager;
  /** Write settings.computers to polpo.json and reload the configuration. */
  save: (computers: ComputerConfig[]) => Promise<void>;
  /** The sandbox a computer's machine is created with, or why it cannot be (no API key). */
  sandboxFor: (computer: ComputerConfig) => EffectiveSandbox | { error: string };
  emit: (payload: PolpoEventMap["computer:changed"]) => void;
  /** The live view started or stopped (computer:takeover). */
  emitTakeover?: (payload: PolpoEventMap["computer:takeover"]) => void;
  /** The instance's name (the project): part of the computers' node names in the tailnet. */
  instance?: () => string | undefined;
  /** Tasks (the detail's recent runs on a computer). */
  tasks?: () => Promise<Task[]>;
  /** The agent harness sessions (Claude Code, Codex, OpenCode) bound to a computer. */
  harnessSessions?: (computerId: string) => HarnessSessionView[];
  /** The computers' live views (desktop.ts). */
  desktops?: () => ComputerDesktops;
  /** Who holds each computer's desktop, and agents' requests for a person (computer-takeover.ts). */
  takeover?: () => ComputerTakeoverService | undefined;
  /** The signed-in person (member email), when members sign in. */
  member?: (c: Context) => string | undefined;
  /** A computer's registry image (imageRef): the version it resolves to on its provider, the build there, a newer version, a warning. */
  imageInfo?: (computer: ComputerConfig) => ComputerImageInfo | undefined;
  /** Whether the caller is an admin (POST /:id/exec); without it everyone authenticated is. */
  isAdmin?: (c: Context) => boolean;
  /** Who calls, for the computer's activity (a member's email, an MCP key's name). */
  actor?: (c: Context) => string | undefined;
  /** After a recovery: resume the tasks Polpo paused because this computer broke (their ids). */
  resumePausedFor?: (computerId: string) => Promise<string[]>;
}

/** GET /computers/:id/desktop: the live view, who holds it, and (viewer=1) this viewer's access. */
export interface ComputerDesktopView {
  desktop: DesktopStatus;
  control: ComputerControlView;
  /**
   * viewer=1, while the live view runs: this person's role (control only while they hold the
   * computer; the server lets their input through) and the WebSocket path. Never a password: the
   * server answers the VM's VNC authentication itself.
   */
  viewer?: { mode: "control" | "view"; path: string };
}

/** Runs listed in a computer's detail (newest first). */
const DETAIL_RUNS = 50;

/** A task run on a computer, as its page lists it. */
export interface ComputerRunView {
  taskId: string;
  taskTitle: string;
  taskStatus: string;
  mission?: string;
  runId: string;
  agent?: string;
  engine: string;
  model?: string;
  status: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  costUsd?: number;
  tokens?: number;
  remoteId?: string;
}

/** What GET /computers/:id?detail=1 adds to the computer. */
export interface ComputerDetailView {
  snapshots: Array<{ id: string; name: string; at: string; status: string; diskBytes?: number; memoryBytes?: number }>;
  activity: Array<{ at: string; kind: "status" | "notice"; status?: string; from?: string; level?: string; message?: string; remoteId?: string }>;
  updatedAt?: string;
  runningSince?: string;
  /** Daytona v2: when the current VM's wall clock deletes it (it is rotated before). */
  timeoutAt?: string;
  /** When it hibernates or stops by itself if nobody uses it (running only). */
  idleStopAt?: string;
  /** Daytona v2 hibernation settings (keepSnapshots…). */
  hibernate?: DaytonaV2HibernateSettings;
  /** What a new machine is made from, and where (the instance's defaults when the computer names none). */
  machine?: { image?: string; snapshot?: string; template?: string; region?: string; resources?: { cpus?: number; memoryMb?: number; diskMb?: number } };
  sessions: HarnessSessionView[];
  runs: ComputerRunView[];
  /** Spend on it: task runs (harness or model cost) plus chat harness sessions (task sessions are in their runs). */
  cost: { runsUsd: number; chatSessionsUsd: number; totalUsd: number };
}

const LIVE_TIMEOUT_MS = 8_000;

/**
 * What a computer runs now against its cap: task runs plus live agent harness sessions (chats),
 * across all its agents. `max` absent: no cap (maxConcurrentRuns not set).
 */
export interface ComputerConcurrencyView {
  running: number;
  max?: number;
  /** Per agent, busiest first. */
  agents: Array<{ name: string; running: number }>;
  /** running >= max. */
  full: boolean;
}

export function computerConcurrency(computer: Pick<ComputerConfig, "maxConcurrentRuns">, load: ComputerLoad | undefined): ComputerConcurrencyView {
  const running = load?.running ?? 0;
  const max = computer.maxConcurrentRuns;
  return {
    running, ...(max ? { max } : {}),
    agents: Object.entries(load?.byAgent ?? {}).map(([name, n]) => ({ name, running: n })).sort((a, b) => b.running - a.running || a.name.localeCompare(b.name)),
    full: !!max && running >= max,
  };
}

type View = ComputerConfig & ComputerLive & {
  builtin?: boolean;
  agents: { name: string; isDefault: boolean }[];
  /** Task runs and harness sessions on it now, against maxConcurrentRuns. */
  concurrency: ComputerConcurrencyView;
  /** Daytona: the service its machines run on ("v2": Linux VMs that hibernate). */
  providerApi?: "v0" | "v2";
  /** Its registry image (imageRef): resolved version, provider name, build status on its provider, a newer version, a warning. */
  registryImage?: ComputerImageInfo;
  /** Remote computers with an egress: its mode, the failure policy in effect, the last state seen (active, blocked, direct-fallback, paused, off), the exit address. */
  egressStatus?: ComputerEgressSummary;
  /** Remote computers: its sign-ins kept across a recreation (persistLogins) and the copy kept now. */
  logins?: ComputerLoginsView;
};

/** GET /computers/:id/logins: whether its sign-ins are kept across a recreation, and the copy kept (never its contents). */
export type ComputerLoginsView = { enabled: boolean } & Omit<LoginBackupInfo, "computerId">;

function fail(c: Context, status: 400 | 403 | 404 | 409 | 500 | 502, error: string, code?: string) {
  return c.json({ ok: false, error, ...(code ? { code } : {}) }, status);
}

export function computerRoutes(deps: ComputerRouteDeps): Hono {
  const app = new Hono();

  const find = (id: string): ComputerConfig | undefined => id === HOST_COMPUTER_ID ? HOST_COMPUTER : deps.computers().find((c) => c.id === id);

  /** The Daytona snapshot a new machine of this computer comes from (to report an inactive one). */
  const snapshotOf = (computer: ComputerConfig): string | undefined => {
    if (computer.kind !== "daytona") return undefined;
    const s = deps.sandboxFor(computer);
    return "error" in s || typeof s.providerOptions.snapshot !== "string" ? undefined : s.providerOptions.snapshot;
  };

  /** Live status from the provider, or the last known one when it does not answer in time. */
  const liveOf = async (computer: ComputerConfig, live: boolean, fresh = false): Promise<ComputerLive> => {
    if (!isRemoteComputer(computer)) return { id: computer.id, status: "running", uptimeMinutes: 0 };
    const manager = deps.manager();
    if (!live) return manager.live(computer.id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<ComputerLive>((resolve) => { timer = setTimeout(() => resolve(manager.live(computer.id)), LIVE_TIMEOUT_MS); });
    try {
      return await Promise.race([manager.refresh(computer, snapshotOf(computer), { force: fresh }).catch((err) => ({ ...manager.live(computer.id), status: "unknown" as const, lastError: (err as Error).message })), late]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** registryImage for a computer with imageRef. */
  const imageOf = (computer: ComputerConfig): { registryImage?: ComputerImageInfo } => {
    if (!computer.imageRef) return {};
    const info = deps.imageInfo?.(computer);
    return info ? { registryImage: info } : {};
  };

  const loadsNow = async (): Promise<ReadonlyMap<string, ComputerLoad>> => (await deps.loads?.().catch(() => undefined)) ?? new Map();

  const view = async (computer: ComputerConfig, live = true, agents?: AgentConfig[], fresh = false, loads?: ReadonlyMap<string, ComputerLoad>): Promise<View> => {
    const all = agents ?? await deps.agents();
    const concurrency = computerConcurrency(computer, (loads ?? await loadsNow()).get(computer.id));
    const users = computer.id === HOST_COMPUTER_ID
      ? all.filter((a) => !a.defaultComputer || a.defaultComputer === HOST_COMPUTER_ID).map((a) => ({ name: a.name, isDefault: true }))
      : computerUsers(computer.id, all);
    const api = computer.kind === "daytona" ? (deps.settings()?.sandbox?.providers?.daytona?.api === "v2" ? "v2" : "v0") : undefined;
    const liveNow = await liveOf(computer, live, fresh);
    const egressStatus = computerEgressSummary(computer, deps.settings(), liveNow.status === "running");
    const logins = loginsOf(computer);
    return {
      ...computer, ...liveNow, ...(computer.id === HOST_COMPUTER_ID ? { builtin: true } : {}),
      ...(api ? { providerApi: api } : {}), ...imageOf(computer), agents: users, concurrency, ...(egressStatus ? { egressStatus } : {}),
      ...(logins ? { logins } : {}),
    } as View;
  };

  /** Its sign-ins kept across a recreation (remote computers). */
  const loginsOf = (computer: ComputerConfig): ComputerLoginsView | undefined => {
    if (!isRemoteComputer(computer) || computer.kind === "ssh") return undefined;
    let info: LoginBackupInfo | undefined;
    try { info = computerLoginBackups(deps.manager().polpoDir).info(computer.id); } catch { info = undefined; }
    const { computerId: _id, ...rest } = info ?? { computerId: computer.id };
    return { enabled: computerPersistsLogins(computer), ...rest };
  };

  /** The sandbox to create/start a machine with, or an error response. */
  const sandbox = (c: Context, computer: ComputerConfig): EffectiveSandbox | Response => {
    const s = deps.sandboxFor(computer);
    return "error" in s ? fail(c, 409, s.error, "PROVIDER_UNAVAILABLE") : s;
  };


  const operationError = (c: Context, what: string, err: unknown) => {
    const message = `${what} failed: ${err instanceof Error ? err.message : String(err)}`;
    // a rule the provider refuses is the computer's settings, not a server failure
    if (err instanceof SandboxNetworkConfigError) return fail(c, 400, `${message}. Fix the computer's network rule`, "VALIDATION_ERROR");
    if (err instanceof ComputerDeletedError) return fail(c, 409, message, "DELETED");
    if (err instanceof ComputerNotBrokenError) return fail(c, 409, err.message, "NOT_BROKEN");
    if (err instanceof ComputerBrokenError) return fail(c, 409, message, "COMPUTER_BROKEN");
    if (err instanceof SshComputerOperationError) return fail(c, 400, err.message, "NOT_SUPPORTED");
    if (err instanceof SshUnreachableError) return fail(c, 409, err.message, "UNREACHABLE");
    return fail(c, 502, message, "PROVIDER_ERROR");
  };

  app.get("/", async (c) => {
    const live = c.req.query("live") !== "0";
    const fresh = c.req.query("fresh") === "1";
    const agents = await deps.agents();
    const loads = await loadsNow();
    const computers = await Promise.all([HOST_COMPUTER, ...deps.computers()].map((computer) => view(computer, live, agents, fresh, loads)));
    return c.json({ ok: true, data: { computers } });
  });

  /** Snapshots, activity, sessions, runs and cost of one computer (its page). */
  const detail = async (computer: ComputerConfig, base: View): Promise<ComputerDetailView> => {
    const remote = isRemoteComputer(computer);
    const d = remote ? deps.manager().detail(computer.id) : { snapshots: [], activity: [] };
    const sessions = [...(deps.harnessSessions?.(computer.id) ?? [])].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const tasks = await deps.tasks?.().catch(() => [] as Task[]) ?? [];
    const runs: ComputerRunView[] = [];
    for (const t of tasks) {
      for (const r of t.runs ?? []) {
        if (r.computer?.id !== computer.id) continue;
        const cost = r.cost?.harnessUsd ?? r.cost?.modelUsd;
        runs.push({
          taskId: t.id, taskTitle: t.title, taskStatus: t.status, ...(t.group ? { mission: t.group } : {}),
          runId: r.runId, ...(r.agent ? { agent: r.agent } : {}), engine: r.engine, ...(r.model ? { model: r.model } : {}),
          status: r.status, startedAt: r.startedAt, ...(r.endedAt ? { endedAt: r.endedAt } : {}),
          ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}), ...(cost !== undefined ? { costUsd: cost } : {}),
          ...(r.cost?.tokens !== undefined ? { tokens: r.cost.tokens } : {}), ...(r.computer.remoteId ? { remoteId: r.computer.remoteId } : {}),
        });
      }
    }
    runs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    const runsUsd = runs.reduce((s, r) => s + (r.costUsd ?? 0), 0);
    const chatSessionsUsd = sessions.filter((s) => s.scope === "chat").reduce((s, x) => s + (x.costUsd ?? 0), 0);
    const round = (v: number) => Math.round(v * 10_000) / 10_000;
    const settings = deps.settings();
    const sb = remote ? deps.sandboxFor(computer) : undefined;
    const opts = sb && !("error" in sb) ? sb.providerOptions : undefined;
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    const machine = remote ? Object.fromEntries(Object.entries({
      image: computer.image ?? str(opts?.image), snapshot: computer.snapshot ?? str(opts?.snapshot), template: computer.template ?? str(opts?.template),
      region: str(opts?.region) ?? str((settings?.sandbox?.providers?.[computer.kind as "daytona"] as Record<string, unknown> | undefined)?.region),
      resources: computer.resources ?? (sb && !("error" in sb) && Object.keys(sb.resources ?? {}).length ? sb.resources : undefined),
    }).filter(([, v]) => v !== undefined)) : undefined;
    const idleStopAt = base.status === "running" && base.lastUsedAt
      ? new Date(Date.parse(base.lastUsedAt) + (computer.lifecycle?.idleStopMinutes ?? 15) * 60_000).toISOString() : undefined;
    return {
      ...d,
      ...(idleStopAt ? { idleStopAt } : {}),
      ...(base.providerApi === "v2" ? { hibernate: daytonaV2HibernateSettings(settings?.sandbox?.providers?.daytona as Record<string, unknown> | undefined) } : {}),
      ...(machine && Object.keys(machine).length ? { machine } : {}),
      sessions, runs: runs.slice(0, DETAIL_RUNS),
      cost: { runsUsd: round(runsUsd), chatSessionsUsd: round(chatSessionsUsd), totalUsd: round(runsUsd + chatSessionsUsd) },
    };
  };

  app.get("/:id", async (c) => {
    const computer = find(c.req.param("id"));
    if (!computer) return fail(c, 404, `There is no computer "${c.req.param("id")}"`, "NOT_FOUND");
    const base = await view(computer, c.req.query("live") !== "0", undefined, c.req.query("fresh") === "1");
    if (c.req.query("detail") !== "1") return c.json({ ok: true, data: base });
    return c.json({ ok: true, data: { ...base, ...(await detail(computer, base)) } });
  });

  app.post("/", async (c) => {
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    let computer: ComputerConfig;
    try {
      computer = parseComputer(body);
    } catch (err) {
      return fail(c, 400, (err as Error).message, "VALIDATION_ERROR");
    }
    const existing = deps.computers();
    if (existing.some((x) => x.id === computer.id)) return fail(c, 409, `A computer "${computer.id}" already exists`, "CONFLICT");
    const egressError = checkEgress(computer, deps.settings()) ?? computerNetworkProblem(computer, deps.settings());
    if (egressError) return fail(c, 400, egressError, "VALIDATION_ERROR");
    // a computer created again with a deleted one's id gets machines again
    if (isRemoteComputer(computer)) await deps.manager().revive(computer.id);
    await deps.save([...existing, computer]);
    deps.emit({ id: computer.id, action: "created", status: isRemoteComputer(computer) ? "missing" : "running" });
    if (body.start === true && isRemoteComputer(computer)) {
      const s = sandbox(c, computer);
      if (s instanceof Response) return s;
      // the manager announces the status changes (computer:changed)
      try { await deps.manager().start(computer, s); }
      catch (err) { return operationError(c, `Starting computer "${computer.id}"`, err); }
    }
    const created = await view(computer, false);
    // a registry image not built (ready) on its provider: saved, with a warning
    const imageWarning = created.registryImage?.warning;
    return c.json({ ok: true, data: { ...created, ...(imageWarning ? { warning: imageWarning } : {}) } }, 201);
  });

  app.patch("/:id", async (c) => {
    const id = c.req.param("id");
    if (id === HOST_COMPUTER_ID) return fail(c, 400, "\"host\" is this server: it cannot be changed", "VALIDATION_ERROR");
    const existing = deps.computers();
    const current = existing.find((x) => x.id === id);
    if (!current) return fail(c, 404, `There is no computer "${id}"`, "NOT_FOUND");
    const patch = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    if (patch.id !== undefined && patch.id !== id) return fail(c, 400, "A computer's id cannot change (create a new one)", "VALIDATION_ERROR");
    if (patch.kind !== undefined && patch.kind !== current.kind) return fail(c, 400, "A computer's kind cannot change (create a new one)", "VALIDATION_ERROR");
    // null clears a field
    const merged: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (k === "id" || k === "kind") continue;
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    // a registry image replaces an image / snapshot / template by name, and the other way round
    if (patch.imageRef) for (const k of ["image", "snapshot", "template"]) { if (patch[k] === undefined) delete merged[k]; }
    if (["image", "snapshot", "template"].some((k) => patch[k]) && patch.imageRef === undefined) delete merged.imageRef;
    // no egress any more: its mode, failure policy and direct destinations go with it (unless the patch sets them: then the error says why)
    if (patch.egress === null || patch.egress === "") {
      if (patch.egressMode === undefined) delete merged.egressMode;
      if (patch.egressFailurePolicy === undefined) delete merged.egressFailurePolicy;
      if (patch.egressDirect === undefined) delete merged.egressDirect;
    }
    let next: ComputerConfig;
    try {
      next = parseComputer(merged);
    } catch (err) {
      return fail(c, 400, (err as Error).message, "VALIDATION_ERROR");
    }
    const egressError = checkEgress(next, deps.settings()) ?? computerNetworkProblem(next, deps.settings());
    if (egressError) return fail(c, 400, egressError, "VALIDATION_ERROR");
    await deps.save(existing.map((x) => (x.id === id ? next : x)));
    deps.emit({ id, action: "updated" });
    // out of full mode (or no egress any more): the full tunnel in a running VM is taken down now, in
    // the background (a stopped one: when it next starts); into full mode: set up on the next check
    if (isRemoteComputer(next) && current.egressMode === "full" && (next.egressMode !== "full" || !next.egress)) {
      void deps.manager().whenRunning(next, (d) => tailnetEgress.tunnelDown(driverHost(d), id)).catch(() => undefined);
    }
    // sign-ins no longer kept: the copy goes
    if (computerPersistsLogins(current) && !computerPersistsLogins(next)) {
      try { computerLoginBackups(deps.manager().polpoDir).remove(id); } catch { /* best effort */ }
    }
    const egressChanged = current.egressMode !== next.egressMode || current.egressFailurePolicy !== next.egressFailurePolicy || current.egress !== next.egress
      || (current.egressDirect ?? []).join(",") !== (next.egressDirect ?? []).join(",");
    if (egressChanged) tailnetEgress.invalidate(id);
    // full mode (or a block / pause policy) on a running VM: applied now, not at the next check (a
    // proxy change restarts the forwarder; blocked / direct / active is put in place and verified)
    const ref = egressChanged && isRemoteComputer(next) ? tailnetEgressFor(next, deps.settings(), deps.instance?.())?.tailnet : undefined;
    if (ref && (ref.mode === "full" || (ref.failurePolicy && ref.failurePolicy !== "direct"))) {
      void deps.manager().whenRunning(next, (d) => tailnetEgress.ensure(driverHost(d), ref, { force: true })).catch(() => undefined);
    }
    // image and size are fixed when the machine is created; the network too, except on Daytona
    // v2, where the rule is applied again whenever its VM starts or wakes
    const fixed = ["image", "snapshot", "template", "imageRef", "resources", "network"].filter((k) => JSON.stringify((current as unknown as Record<string, unknown>)[k]) !== JSON.stringify((next as unknown as Record<string, unknown>)[k]));
    const note = isRemoteComputer(next) && deps.manager().live(id).status !== "missing" ? computerChangeNote(next, fixed, deps.settings()) : undefined;
    const updated = await view(next, false);
    const imageWarning = updated.registryImage?.warning;
    return c.json({ ok: true, data: { ...updated, ...(note ? { note } : {}), ...(imageWarning ? { warning: imageWarning } : {}) } });
  });

  app.delete("/:id", async (c) => {
    const id = c.req.param("id");
    if (id === HOST_COMPUTER_ID) return fail(c, 400, "\"host\" is this server: it cannot be deleted", "VALIDATION_ERROR");
    const existing = deps.computers();
    const computer = existing.find((x) => x.id === id);
    if (!computer) return fail(c, 404, `There is no computer "${id}"`, "NOT_FOUND");
    const body = await c.req.json().catch(() => ({})) as { confirm?: unknown };
    if (body.confirm !== true && c.req.query("confirm") !== "true") {
      if (computer.kind === "ssh") return fail(c, 400, `Deleting computer "${id}" makes Polpo forget this SSH machine (nothing on it is deleted): send { "confirm": true }`, "CONFIRM_REQUIRED");
      return fail(c, 400, `Deleting computer "${id}" deletes its machine and everything on its disk: send { "confirm": true }`, "CONFIRM_REQUIRED");
    }
    const users = computerUsers(id, await deps.agents()).filter((u) => u.isDefault);
    if (users.length) {
      return fail(c, 409, `Computer "${id}" is the default of ${users.map((u) => u.name).join(", ")}: choose another default for ${users.length > 1 ? "them" : "it"} first`, "IN_USE");
    }
    try {
      await deps.manager().delete(computer);
    } catch (err) {
      return operationError(c, `Deleting the machine of computer "${id}"`, err);
    }
    await deps.save(existing.filter((x) => x.id !== id));
    deps.emit({ id, action: "deleted" });
    return c.json({ ok: true, data: { deleted: id } });
  });

  /** 409 COMPUTER_BUSY with what runs on it (details.busy), or undefined when it is idle. */
  const busyRefusal = async (c: Context, computer: ComputerConfig, op: "stop" | "restart"): Promise<Response | undefined> => {
    const tasks = await deps.tasks?.().catch(() => [] as Task[]) ?? [];
    const busy = computerBusy(computer.id, tasks, deps.harnessSessions?.(computer.id) ?? []);
    if (!isComputerBusy(busy)) return undefined;
    return c.json({ ok: false, error: computerBusyMessage(computer.id, busy, op), code: "COMPUTER_BUSY", details: { busy } }, 409);
  };

  const control = (op: "start" | "stop" | "restart" | "reset" | "recover") => async (c: Context) => {
    const id = c.req.param("id")!;
    const computer = find(id);
    if (!computer) return fail(c, 404, `There is no computer "${id}"`, "NOT_FOUND");
    if (!isRemoteComputer(computer)) return fail(c, 400, `"${id}" runs on this server: there is no machine to ${op}`, "VALIDATION_ERROR");
    // an SSH machine is always on and yours: start only checks that it answers
    if (computer.kind === "ssh" && op !== "start") return fail(c, 400, sshOperationMessage(id, op), "NOT_SUPPORTED");
    const body = await c.req.json().catch(() => ({})) as { confirm?: unknown; force?: unknown };
    if (op === "reset") {
      if (body.confirm !== true && c.req.query("confirm") !== "true") {
        return fail(c, 400, `Resetting computer "${id}" deletes its machine and everything on its disk, then creates a new one: send { "confirm": true }`, "CONFIRM_REQUIRED");
      }
    }
    if (op === "recover") {
      if (!deps.manager().live(id).broken) return fail(c, 409, new ComputerNotBrokenError(id).message, "NOT_BROKEN");
      if (body.confirm !== true && c.req.query("confirm") !== "true") {
        return fail(c, 400, `Recovering computer "${id}": ${RECOVER_EFFECT}. Send { "confirm": true }`, "CONFIRM_REQUIRED");
      }
      const s = sandbox(c, computer);
      if (s instanceof Response) return s;
      try {
        await deps.manager().recover(computer, s);
      } catch (err) {
        return operationError(c, `Recovery of computer "${id}"`, err);
      }
      const resumed = await deps.resumePausedFor?.(id).catch(() => [] as string[]) ?? [];
      return c.json({ ok: true, data: { ...(await view(computer, false)), recovered: true, effect: RECOVER_EFFECT, resumedTasks: resumed } });
    }
    // a stop or restart interrupts the work on it: refused while busy, unless forced
    if ((op === "stop" || op === "restart") && body.force !== true && c.req.query("force") !== "true") {
      const refused = await busyRefusal(c, computer, op);
      if (refused) return refused;
    }
    const manager = deps.manager();
    if (op === "stop") {
      // started, not awaited: a hibernation snapshot takes minutes. The manager announces each
      // status change (computer:changed); a failure lands in the computer's activity
      try {
        await manager.beginStop(computer);
      } catch (err) {
        return operationError(c, `Stop of computer "${id}"`, err);
      }
      return c.json({ ok: true, data: await view(computer, false) }, 202);
    }
    try {
      // the manager announces each status change (computer:changed)
      const s = sandbox(c, computer);
      if (s instanceof Response) return s;
      await (op === "start" ? manager.start(computer, s) : op === "restart" ? manager.restart(computer, s) : manager.reset(computer, s));
      return c.json({ ok: true, data: await view(computer, false) });
    } catch (err) {
      // the wipe is done: the reset did what was asked, its new machine comes on the next use
      if (err instanceof ComputerResetIncompleteError) return c.json({ ok: true, data: { ...(await view(computer, false)), note: err.message } });
      return operationError(c, `${op[0]!.toUpperCase()}${op.slice(1)} of computer "${id}"`, err);
    }
  };
  app.post("/:id/start", control("start"));
  app.post("/:id/stop", control("stop"));
  app.post("/:id/restart", control("restart"));
  app.post("/:id/reset", control("reset"));
  app.post("/:id/recover", control("recover"));

  // ── Sign-ins kept across a recreation (persistLogins) ───────────────

  const remoteComputer = (c: Context): ComputerConfig | Response => {
    const id = c.req.param("id")!;
    const computer = find(id);
    if (!computer) return fail(c, 404, `There is no computer "${id}"`, "NOT_FOUND");
    if (!isRemoteComputer(computer)) return fail(c, 400, `"${id}" runs on this server: it is never recreated, its sign-ins stay where they are`, "VALIDATION_ERROR");
    return computer;
  };

  app.get("/:id/logins", (c) => {
    const computer = remoteComputer(c);
    if (computer instanceof Response) return computer;
    return c.json({ ok: true, data: loginsOf(computer) });
  });

  app.post("/:id/logins/backup", async (c) => {
    const computer = remoteComputer(c);
    if (computer instanceof Response) return computer;
    if (!computerPersistsLogins(computer)) return fail(c, 409, `Computer "${computer.id}" does not keep its sign-ins (persistLogins is false): turn it on first`, "DISABLED");
    const sources = computerLoginSources(computer) ?? { cliDirs: [], browserProfiles: true };
    const manager = deps.manager();
    const r = await manager.whenRunning(computer, (d) => computerLoginBackups(manager.polpoDir).backup(computer.id, loginHostOf(d), sources))
      .catch((err) => ({ ok: false as const, error: (err as Error).message }));
    if (!r) return fail(c, 409, `Computer "${computer.id}" is not running: start it to copy its sign-ins`, "NOT_RUNNING");
    if (!r.ok) return fail(c, 502, r.error ?? "The sign-ins could not be copied", "BACKUP_FAILED");
    manager.note(computer, "info", `Sign-ins copied (kept across a recreation)${deps.actor?.(c) ? ` by ${deps.actor(c)}` : ""}`);
    return c.json({ ok: true, data: { ...loginsOf(computer), ...("empty" in r && r.empty ? { note: "Nothing signed in on it yet: nothing was copied" } : {}) } });
  });

  app.post("/:id/logins/restore", async (c) => {
    const computer = remoteComputer(c);
    if (computer instanceof Response) return computer;
    const body = await c.req.json().catch(() => ({})) as { confirm?: unknown };
    if (body.confirm !== true && c.req.query("confirm") !== "true") {
      return fail(c, 400, `Putting back the sign-ins of computer "${computer.id}" overwrites its CLI accounts' and browser profiles' sign-in files with the copy: send { "confirm": true }`, "CONFIRM_REQUIRED");
    }
    const manager = deps.manager();
    const store = computerLoginBackups(manager.polpoDir);
    if (!store.has(computer.id)) return fail(c, 404, `No copy of the sign-ins of computer "${computer.id}" is kept`, "NOT_FOUND");
    const r = await manager.whenRunning(computer, (d) => store.restore(computer.id, loginHostOf(d)))
      .catch((err) => ({ restored: false, error: (err as Error).message }));
    if (!r) return fail(c, 409, `Computer "${computer.id}" is not running: start it first (a machine recreated from its image gets its sign-ins back by itself)`, "NOT_RUNNING");
    if (!r.restored) return fail(c, 502, r.error ?? "The sign-ins could not be put back", "RESTORE_FAILED");
    manager.note(computer, "info", `Sign-ins put back from the copy${deps.actor?.(c) ? ` by ${deps.actor(c)}` : ""}`);
    return c.json({ ok: true, data: loginsOf(computer) });
  });

  app.delete("/:id/logins", (c) => {
    const computer = remoteComputer(c);
    if (computer instanceof Response) return computer;
    computerLoginBackups(deps.manager().polpoDir).remove(computer.id);
    return c.json({ ok: true, data: loginsOf(computer) });
  });

  // ── Live view and take control ────────────────────────────────────

  const takeoverService = () => deps.takeover?.();
  /** The person: their member email, or "someone" without member sign-in. */
  const personOf = (c: Context) => deps.member?.(c)?.toLowerCase() || "someone";
  const remoteOr = (c: Context, id: string): ComputerConfig | Response => {
    const computer = find(id);
    if (!computer) return fail(c, 404, `There is no computer "${id}"`, "NOT_FOUND");
    const why = desktopUnsupported(computer);
    if (why) return fail(c, 400, why, "VALIDATION_ERROR");
    return computer;
  };
  const controlError = (c: Context, err: unknown) => {
    if (err instanceof ComputerControlError) {
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "CONFLICT" || err.code === "NOT_HELD" ? 409 : 400;
      return fail(c, status, err.message, err.code);
    }
    return fail(c, 500, err instanceof Error ? err.message : String(err));
  };
  const desktopView = async (c: Context, computer: ComputerConfig, viewer: boolean, status?: DesktopStatus): Promise<ComputerDesktopView> => {
    const desktops = deps.desktops?.();
    const desktop = status ?? (desktops ? await desktops.status(computer) : { computerId: computer.id, state: "unsupported" as const, display: ":99", size: computerDesktopSize(computer), note: "No live view on this server" });
    const control = takeoverService()?.get(computer.id) ?? { computerId: computer.id, holder: "agent" as const, requests: [], open: [] };
    const out: ComputerDesktopView = { desktop, control };
    if (viewer && desktops && desktop.state === "running") {
      const mode = control.holder === "person" && control.person === personOf(c) ? "control" : "view";
      out.viewer = { mode, path: `/api/v1/computers/${encodeURIComponent(computer.id)}/desktop/vnc` };
    }
    return out;
  };

  app.get("/:id/desktop", async (c) => {
    const computer = remoteOr(c, c.req.param("id"));
    if (computer instanceof Response) return computer;
    return c.json({ ok: true, data: await desktopView(c, computer, c.req.query("viewer") === "1") });
  });

  app.post("/:id/desktop/start", async (c) => {
    const computer = remoteOr(c, c.req.param("id"));
    if (computer instanceof Response) return computer;
    const desktops = deps.desktops?.();
    if (!desktops) return fail(c, 409, "No live view on this server", "NOT_AVAILABLE");
    try {
      const status = await desktops.start(computer);
      deps.emitTakeover?.({ id: computer.id, action: "desktop-started", holder: takeoverService()?.get(computer.id).holder ?? "agent" });
      return c.json({ ok: true, data: await desktopView(c, computer, true, status) });
    } catch (err) {
      return operationError(c, `Starting the live view of computer "${computer.id}"`, err);
    }
  });

  app.post("/:id/desktop/stop", async (c) => {
    const computer = remoteOr(c, c.req.param("id"));
    if (computer instanceof Response) return computer;
    const desktops = deps.desktops?.();
    if (!desktops) return fail(c, 409, "No live view on this server", "NOT_AVAILABLE");
    const status = await desktops.stop(computer);
    deps.emitTakeover?.({ id: computer.id, action: "desktop-stopped", holder: takeoverService()?.get(computer.id).holder ?? "agent" });
    return c.json({ ok: true, data: await desktopView(c, computer, false, status) });
  });

  /** Who holds it and its agents' requests (open first). */
  app.get("/:id/control", async (c) => {
    const computer = remoteOr(c, c.req.param("id"));
    if (computer instanceof Response) return computer;
    return c.json({ ok: true, data: takeoverService()?.get(computer.id) ?? { computerId: computer.id, holder: "agent", requests: [], open: [] } });
  });

  app.post("/:id/takeover", async (c) => {
    const computer = remoteOr(c, c.req.param("id"));
    if (computer instanceof Response) return computer;
    const service = takeoverService();
    if (!service) return fail(c, 409, "Take control is not available on this server", "NOT_AVAILABLE");
    const body = await c.req.json().catch(() => ({})) as { force?: unknown };
    try {
      await service.takeover(computer.id, personOf(c), { force: body.force === true });
      return c.json({ ok: true, data: await desktopView(c, computer, true) });
    } catch (err) {
      return controlError(c, err);
    }
  });

  app.post("/:id/release", async (c) => {
    const computer = remoteOr(c, c.req.param("id"));
    if (computer instanceof Response) return computer;
    const service = takeoverService();
    if (!service) return fail(c, 409, "Take control is not available on this server", "NOT_AVAILABLE");
    const body = await c.req.json().catch(() => ({})) as { note?: unknown; force?: unknown };
    if (body.note !== undefined && typeof body.note !== "string") return fail(c, 400, "note must be text", "VALIDATION_ERROR");
    try {
      await service.release(computer.id, personOf(c), body.note as string | undefined, { force: body.force === true });
      return c.json({ ok: true, data: await desktopView(c, computer, true) });
    } catch (err) {
      return controlError(c, err);
    }
  });

  app.get("/:id/egress", async (c) => {
    const id = c.req.param("id");
    const computer = find(id);
    if (!computer) return fail(c, 404, `There is no computer "${id}"`, "NOT_FOUND");
    if (!computer.egress) return c.json({ ok: true, data: { computerId: id, egress: null } });
    if (!isRemoteComputer(computer)) {
      return c.json({ ok: true, data: { computerId: id, proxy: computer.egress, tailnet: null, note: "a computer on this server uses the proxy directly (egress_status)" } });
    }
    const status = await computerEgressStatus(deps.manager(), computer, deps.settings(), deps.instance?.());
    return c.json({ ok: true, data: status });
  });


  // ── Its machine's disk, and a command (admins): without SSH ──────────

  /** A remote computer, or 404 / 400 for "host" (this server has its own terminal). */
  const machineComputer = (c: Context, id: string, what: string): ComputerConfig | Response => {
    const computer = find(id);
    if (!computer) return fail(c, 404, `There is no computer "${id}"`, "NOT_FOUND");
    if (!isRemoteComputer(computer)) return fail(c, 400, `"${id}" runs on this server: ${what} works on a remote computer's machine only`, "VALIDATION_ERROR");
    return computer;
  };

  /** Its running machine's driver: started (resumed, woken) only when `start`; else 409 NOT_RUNNING. */
  const machineDriver = async (c: Context, computer: ComputerConfig, start: boolean): Promise<RemoteDriver | Response> => {
    const manager = deps.manager();
    let running: RemoteDriver | undefined;
    try {
      running = await manager.whenRunning(computer, async (d) => d);
    } catch (err) {
      return operationError(c, `Reaching the machine of computer "${computer.id}"`, err);
    }
    // a machine this process has not looked at yet (full mode, block / pause): blocked before the command runs
    if (running) { await guardComputerEgress(computer, driverHost(running)).catch(() => undefined); return running; }
    const status = manager.live(computer.id).status;
    if (status === "missing" || status === "deleted") {
      return fail(c, 409, `Computer "${computer.id}" has no machine (${status}): there is nothing to look at until it is used or started`, "NOT_RUNNING");
    }
    if (!start) return fail(c, 409, `Computer "${computer.id}" is not running (${status}): start it, or ask again with start (?start=1)`, "NOT_RUNNING");
    const s = sandbox(c, computer);
    if (s instanceof Response) return s;
    try {
      return await manager.ensure(computer, s);
    } catch (err) {
      return operationError(c, `Starting computer "${computer.id}"`, err);
    }
  };

  const actorOf = (c: Context) => deps.actor?.(c) || deps.member?.(c) || "someone";
  const mb = (bytes: number) => `${(bytes / 1048576).toFixed(bytes >= 100 * 1048576 ? 0 : 1)} MB`;

  app.get("/:id/disk", async (c) => {
    const computer = machineComputer(c, c.req.param("id"), "the disk report");
    if (computer instanceof Response) return computer;
    const driver = await machineDriver(c, computer, c.req.query("start") === "1" || c.req.query("start") === "true");
    if (driver instanceof Response) return driver;
    const release = deps.manager().hold(computer, () => driver);
    try {
      return c.json({ ok: true, data: await readDisk(driver, computer.id) });
    } catch (err) {
      return operationError(c, `The disk report of computer "${computer.id}"`, err);
    } finally {
      release();
    }
  });

  app.post("/:id/disk/clean", async (c) => {
    const computer = machineComputer(c, c.req.param("id"), "cleaning the disk");
    if (computer instanceof Response) return computer;
    const body = await c.req.json().catch(() => ({})) as { confirm?: unknown; targets?: unknown; start?: unknown };
    let targets: DiskCleanTarget[];
    try {
      targets = parseCleanTargets(body.targets);
    } catch (err) {
      return fail(c, 400, (err as Error).message, "VALIDATION_ERROR");
    }
    if (body.confirm !== true) {
      return fail(c, 400, `Cleaning the disk of computer "${computer.id}" removes ${targets.join(", ")} (never browser profiles, never files in use): send { "confirm": true }`, "CONFIRM_REQUIRED");
    }
    const driver = await machineDriver(c, computer, body.start !== false);
    if (driver instanceof Response) return driver;
    const manager = deps.manager();
    const release = manager.hold(computer, () => driver);
    try {
      const result = await cleanDisk(driver, computer.id, targets);
      await manager.logActivity(computer, "info", `${actorOf(c)} cleaned the disk (${targets.join(", ")}): ${mb(result.freedBytes)} freed`);
      return c.json({ ok: true, data: result });
    } catch (err) {
      await manager.logActivity(computer, "warn", `${actorOf(c)} tried to clean the disk (${targets.join(", ")}): ${(err as Error).message}`);
      return operationError(c, `Cleaning the disk of computer "${computer.id}"`, err);
    } finally {
      release();
    }
  });

  app.post("/:id/exec", async (c) => {
    if (deps.isAdmin && !deps.isAdmin(c)) return fail(c, 403, "Running a command on a computer's machine is for admins", "FORBIDDEN");
    const computer = machineComputer(c, c.req.param("id"), "running a command");
    if (computer instanceof Response) return computer;
    const body = await c.req.json().catch(() => ({})) as { command?: unknown; timeoutMs?: unknown; confirm?: unknown; start?: unknown };
    if (typeof body.command !== "string" || !body.command.trim()) return fail(c, 400, "command must be a shell command line", "VALIDATION_ERROR");
    if (body.command.length > 8000) return fail(c, 400, "command is longer than 8000 characters", "VALIDATION_ERROR");
    if (body.timeoutMs !== undefined && (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs) || body.timeoutMs < 1000 || body.timeoutMs > EXEC_MAX_TIMEOUT_MS)) {
      return fail(c, 400, `timeoutMs must be between 1000 and ${EXEC_MAX_TIMEOUT_MS}`, "VALIDATION_ERROR");
    }
    if (body.confirm !== true) {
      return fail(c, 400, `This runs the command on computer "${computer.id}" as its user, with no undo: send { "confirm": true }`, "CONFIRM_REQUIRED");
    }
    const command = body.command;
    const timeoutMs = (body.timeoutMs as number | undefined) ?? EXEC_DEFAULT_TIMEOUT_MS;
    const driver = await machineDriver(c, computer, body.start !== false);
    if (driver instanceof Response) return driver;
    const manager = deps.manager();
    const shown = command.replace(/\s+/g, " ").trim();
    const what = shown.length > 300 ? `${shown.slice(0, 299)}…` : shown;
    const release = manager.hold(computer, () => driver);
    const t0 = Date.now();
    try {
      // the machine's own environment only: nothing of this server goes in
      const r = await driver.exec(command, { timeoutMs });
      const exitCode = r.timedOut ? 124 : r.exitCode;
      await manager.logActivity(computer, exitCode === 0 ? "info" : "warn", `${actorOf(c)} ran a command: ${what} → exit ${exitCode}${r.timedOut ? " (timed out)" : ""}`);
      const stdout = capOutput(r.stdout ?? "");
      const stderr = capOutput(r.stderr ?? "");
      return c.json({ ok: true, data: {
        computerId: computer.id, remoteId: driver.remoteId, exitCode, timedOut: !!r.timedOut, durationMs: Date.now() - t0,
        stdout: stdout.text, stderr: stderr.text, truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
        bytes: { stdout: stdout.bytes, stderr: stderr.bytes },
      } });
    } catch (err) {
      await manager.logActivity(computer, "warn", `${actorOf(c)} ran a command: ${what} → failed (${(err as Error).message.slice(0, 200)})`);
      return operationError(c, `Running a command on computer "${computer.id}"`, err);
    } finally {
      release();
    }
  });

  return app;
}

/**
 * An error when a computer's egress cannot work: an unknown proxy; for a remote computer, no
 * Tailscale settings, a proxy that is not SOCKS5 on a tailnet address, or no network.
 */
function checkEgress(computer: ComputerConfig, settings: PolpoSettings | undefined): string | null {
  return computerEgressProblem(computer, settings);
}

/** One egress proxy as the overview shows it (never its URL: it may carry a password). */
export interface EgressProxyView {
  name: string;
  /** A TCP connection to it opens from this server. */
  reachable: boolean;
  /** Agents whose browser runs on this server and goes out through it. */
  agents: string[];
  /** Computers on this server ("host" kind) with this egress. */
  hostComputers: string[];
}

export interface EgressOverview {
  proxies: EgressProxyView[];
  /** Agents naming a proxy that does not exist (their browser goes out directly). */
  unknown: Array<{ agent: string; proxy: string }>;
  /** Remote computers with an egress: what each sees from its VM (never started for this). */
  computers: Array<Awaited<ReturnType<typeof computerEgressStatus>> & { kind: string }>;
}

/**
 * GET /egress: every egress proxy (reachable from this server, the agents and host computers
 * using it) and every remote computer's egress through Tailscale. Read-only: looks inside only
 * running machines.
 */
export function egressRoutes(deps: ComputerRouteDeps & { reachable?: (url: string) => Promise<boolean> }): Hono {
  const app = new Hono();
  app.get("/", async (c) => {
    const settings = deps.settings();
    const proxies = settings?.egressProxies ?? {};
    const agents = await deps.agents();
    const computers = deps.computers();
    const reachable = deps.reachable ?? (async (url: string) => (await import("../../tools/browser-egress.js")).proxyReachable(url));
    const remoteDefault = (a: AgentConfig) => computers.some((x) => x.id === a.defaultComputer && isRemoteComputer(x));
    // agents whose browser runs on this server (a remote default computer's browser runs in its VM)
    const hostAgents = agents.filter((a) => !remoteDefault(a)).map((a) => ({ name: a.name, proxy: agentEgressName(a, settings) }));
    const view: EgressProxyView[] = await Promise.all(Object.entries(proxies).map(async ([name, url]) => ({
      name,
      reachable: await reachable(url).catch(() => false),
      agents: hostAgents.filter((a) => a.proxy === name).map((a) => a.name),
      hostComputers: computers.filter((x) => x.kind === "host" && x.egress === name).map((x) => x.id),
    })));
    const unknown = hostAgents.filter((a) => a.proxy && !proxies[a.proxy]).map((a) => ({ agent: a.name, proxy: a.proxy! }));
    const remote = await Promise.all(computers.filter((x) => isRemoteComputer(x) && x.egress).map(async (x) => {
      const status = await computerEgressStatus(deps.manager(), x, settings, deps.instance?.()).catch((err) => ({
        computerId: x.id, proxy: x.egress!, tailnet: "unknown" as const, proxyReachable: false, effective: `direct (${x.egress} could not be checked)`, machine: "unknown" as const, error: (err as Error).message,
        mode: computerEgressMode(x), failurePolicy: effectiveEgressFailurePolicy(x, settings),
      }));
      return status ? { ...status, kind: x.kind } : undefined;
    }));
    const data: EgressOverview = { proxies: view, unknown, computers: remote.filter((x): x is NonNullable<typeof x> => !!x) };
    return c.json({ ok: true, data });
  });
  return app;
}

export { ComputerConfigError };

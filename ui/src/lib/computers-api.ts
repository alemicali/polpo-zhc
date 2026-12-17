/**
 * Computers (persistent machines agents work on) — thin client for /api/v1/computers plus the
 * pure helpers the Computers page and the agent's Computer tab share (status labels and tones,
 * uptime, the create/edit form and its validation).
 *
 * Same envelope ({ ok, data } / { ok, error }) and auth as the other page clients.
 */
import { apiUrl, config } from "@/lib/config";
import type { HarnessSession } from "@/lib/harnesses-api";
import type {
  ComputerConcurrency, ComputerDesktopView, ComputerDiskCleanResult, ComputerDiskCleanTarget, ComputerDiskReport, ComputerExecResult, ComputerRegistryImage,
  ComputerWebhookEvent, ComputerWebhookEventPage, ComputerWebhookOutcome, ComputerWebhookStatus,
} from "@polpo-ai/react";
export type { ComputerConcurrency, ComputerDiskCleanResult, ComputerDiskCleanTarget, ComputerDiskReport, ComputerExecResult } from "@polpo-ai/react";

// ── Types (mirror @polpo-ai/core computers.ts and src/server/routes/computers.ts) ──

export type ComputerKind = "host" | "daytona" | "e2b" | "ssh";

/** kind "ssh": how the server reaches an always-on machine of your own (the key stays in the vault). */
export interface ComputerConnection {
  host: string;
  port?: number;
  user?: string;
  keyRef: { owner: string; service: string };
  hostKey?: string;
}

/** GET /computers/:id/logins: the copy of its CLI accounts' and browser profiles' sign-ins the server keeps. */
export interface ComputerLogins {
  enabled: boolean;
  at?: string;
  bytes?: number;
  entries?: number;
  tier?: "full" | "essential";
  sources?: string[];
  profiles?: string[];
  restoredAt?: string;
  lastError?: string;
  lastErrorAt?: string;
  note?: string;
}
export type ComputerStatus =
  | "running" | "stopped" | "paused" | "hibernated" | "archived" | "creating" | "starting" | "stopping" | "error" | "missing" | "deleted" | "unreachable" | "unknown";

export interface ComputerNetwork {
  mode: "deny" | "allowlist" | "open" | "unrestricted";
  allow?: string[];
}

export interface Computer {
  id: string;
  name: string;
  kind: ComputerKind;
  description?: string;
  /** kind "ssh": host, port, user, the vault entry with its key, the pinned host key. */
  connection?: ComputerConnection;
  image?: string;
  snapshot?: string;
  template?: string;
  /** A computer image of the registry (Computers → Images): its id and a version (none: the image's production). */
  imageRef?: { image: string; version?: string };
  /** Its registry image as the server resolves it: the version, the build on its provider, a newer version, a warning. */
  registryImage?: ComputerRegistryImage;
  /** After a save: its registry image is not ready on its provider (it is saved anyway). */
  warning?: string;
  resources?: { cpus?: number; memoryMb?: number; diskMb?: number };
  lifecycle?: { idleStopMinutes?: number; autoArchiveDays?: number };
  network?: ComputerNetwork;
  egress?: string;
  /** Remote computers with an egress: "browser" (default) only the browser goes out through it; "full" the whole computer. */
  egressMode?: ComputerEgressMode;
  /** Remote computers with an egress: while the proxy does not answer (absent: the settings' default, else block in full mode, direct in browser mode). */
  egressFailurePolicy?: ComputerEgressFailurePolicy;
  /** Full mode: destinations that go out directly from the provider's address, not through the proxy (hostnames or "*.domain"). */
  egressDirect?: string[];
  /** Remote computers with an egress: mode, policy in effect, last state seen, exit address (the server's last check). */
  egressStatus?: ComputerEgressSummary;
  volumes?: Array<string | { name: string; access?: string }>;
  /** Its desktop (remote computers): the screen size, "WIDTHxHEIGHT" (default 1280x800). */
  desktop?: { size?: string };
  /** Most task runs and live harness sessions at once on it, all agents (absent: no cap). */
  maxConcurrentRuns?: number;
  /** What runs on it now against its cap: task runs plus live harness sessions, per agent. */
  concurrency?: ComputerConcurrency;
  /** Remote computers: false = its sign-ins are not kept across a recreation (absent: kept). */
  persistLogins?: boolean;
  /** Remote computers: its sign-ins kept across a recreation and the copy kept now (never the contents). */
  logins?: ComputerLogins;
  /** Live. */
  status: ComputerStatus;
  remoteId?: string;
  lastUsedAt?: string;
  uptimeMinutes: number;
  createdAt?: string;
  lastError?: string;
  /** Daytona: the snapshot a new machine comes from is not active ("inactive": activated on the next start). */
  snapshotState?: string;
  /** Daytona v2: the newest memory and disk snapshot of its VM (what a hibernated computer wakes from). */
  lastSnapshot?: { at: string; diskBytes?: number; memoryBytes?: number };
  /** Daytona v2: how many snapshots of it are kept (snapshot storage is billed). */
  snapshotCount?: number;
  /** Status "deleted": when Polpo found its machine deleted at the provider. */
  deletedAtProvider?: string;
  /**
   * Its machine cannot start any more (status "error"; e.g. a Daytona v2 snapshot that failed its
   * integrity check): its tasks are paused until it is recovered (Recreate from image).
   */
  broken?: { at: string; reason: string; snapshotId?: string; snapshotName?: string };
  /** Daytona: the service its machines run on ("v2": Linux VMs that hibernate). */
  providerApi?: "v0" | "v2";
  /** Something worth knowing that is not an error (e.g. its VM vanished and was restored from the snapshot). */
  notice?: string;
  /** "host": this server, always there. */
  builtin?: boolean;
  agents: Array<{ name: string; isDefault: boolean }>;
  /** After an update: fields that apply to a new machine only. */
  note?: string;
}


/** Highest maxConcurrentRuns the server accepts. */
export const MAX_COMPUTER_CONCURRENT_RUNS = 100;

/** "2/2", "1" (no cap): what runs on a computer now against its cap. */
export function concurrencyText(c: Pick<Computer, "concurrency" | "maxConcurrentRuns">): string {
  const running = c.concurrency?.running ?? 0;
  const max = c.concurrency?.max ?? c.maxConcurrentRuns;
  return max ? `${running}/${max}` : String(running);
}

/** Whether a computer is at its cap (new tasks for it wait). */
export function concurrencyFull(c: Pick<Computer, "concurrency" | "maxConcurrentRuns">): boolean {
  const max = c.concurrency?.max ?? c.maxConcurrentRuns;
  return !!max && (c.concurrency?.running ?? 0) >= max;
}

/** A task run on a computer (its page's run list). */
export interface ComputerRun {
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

export interface ComputerActivity {
  at: string;
  kind: "status" | "notice";
  status?: ComputerStatus;
  from?: ComputerStatus;
  level?: "info" | "warn";
  message?: string;
  remoteId?: string;
}

export interface ComputerSnapshotInfo { id: string; name: string; at: string; status: string; diskBytes?: number; memoryBytes?: number }

/** GET /computers/:id?detail=1: the computer and what its page shows. */
export interface ComputerDetail extends Computer {
  snapshots: ComputerSnapshotInfo[];
  activity: ComputerActivity[];
  updatedAt?: string;
  runningSince?: string;
  /** Daytona v2: when the VM's wall clock deletes it (it is rotated before). */
  timeoutAt?: string;
  /** When it stops or hibernates by itself if nobody uses it (running). */
  idleStopAt?: string;
  hibernate?: { keepSnapshots: number; safetySnapshotHours: number; rotateBeforeMinutes: number };
  machine?: { image?: string; snapshot?: string; template?: string; region?: string; resources?: { cpus?: number; memoryMb?: number; diskMb?: number } };
  sessions: HarnessSession[];
  runs: ComputerRun[];
  cost: { runsUsd: number; chatSessionsUsd: number; totalUsd: number };
}

export type ComputerEgressMode = "browser" | "full";
export type ComputerEgressFailurePolicy = "block" | "direct" | "pause";
export type ComputerEgressState = "active" | "blocked" | "direct-fallback" | "paused" | "off";

export interface ComputerEgressSummary {
  proxy: string;
  mode: ComputerEgressMode;
  failurePolicy: ComputerEgressFailurePolicy;
  state?: ComputerEgressState;
  exitIp?: string;
  checkedAt?: string;
  error?: string;
}

/** The egress state as people read it. */
export const EGRESS_STATE_LABELS: Record<ComputerEgressState, string> = {
  active: "Attiva", blocked: "Bloccata", "direct-fallback": "Diretta (ripiego)", paused: "In pausa", off: "Spenta",
};
export const EGRESS_POLICY_LABELS: Record<ComputerEgressFailurePolicy, string> = {
  block: "Blocca tutto", direct: "Esci diretto", pause: "Metti in pausa i task",
};
/** The badge tone of an egress state (theme tokens only). */
export function egressStateTone(state: ComputerEgressState | undefined): "success" | "warning" | "destructive" | "muted" {
  return state === "active" ? "success" : state === "direct-fallback" ? "warning" : state === "blocked" || state === "paused" ? "destructive" : "muted";
}

/** GET /computers/:id/egress (a remote computer with an egress proxy). */
export interface ComputerEgress {
  mode?: ComputerEgressMode;
  failurePolicy?: ComputerEgressFailurePolicy;
  /** Full mode or a block / pause policy: the tunnel's state and exit address. */
  tunnel?: { mode: ComputerEgressMode; failurePolicy: ComputerEgressFailurePolicy; state: ComputerEgressState; exitIp?: string; directIp?: string; verifiedAt?: string; exemption?: "cgroup" | "uid"; direct?: { domains: string[]; addresses: number; unresolved?: string[]; error?: string }; checkedAt: string; error?: string };
  computerId: string;
  proxy?: string;
  egress?: null;
  tailnet?: string | null;
  node?: string;
  path?: string;
  relay?: string;
  proxyReachable?: boolean;
  effective?: string;
  machine?: string;
  checkedAt?: string;
  error?: string;
  /** A stale tailnet node is re-joining (effective and error say so). */
  rejoining?: boolean;
  note?: string;
}

export type ComputerInput = Partial<Pick<Computer, "id" | "name" | "kind" | "description" | "image" | "snapshot" | "template" | "imageRef" | "resources" | "lifecycle" | "network" | "egress" | "egressMode" | "egressFailurePolicy" | "egressDirect" | "desktop" | "maxConcurrentRuns" | "persistLogins" | "connection">> & { start?: boolean };

/**
 * "recreate": a reset of a computer whose machine was deleted at the provider (a new one from the image).
 * "recover": a broken computer gets a new machine from its image (the broken snapshot discarded, volumes kept).
 */
export type ComputerAction = "start" | "stop" | "restart" | "reset" | "recreate" | "recover";

export class ComputerRequestError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  constructor(message: string, code?: string, details?: unknown) { super(message); this.name = "ComputerRequestError"; this.code = code; this.details = details; }
}

/** What runs on a computer: Stop and Restart are refused (COMPUTER_BUSY) with this, unless forced. */
export interface ComputerBusy {
  tasks: Array<{ taskId: string; title: string; status: string; runId: string; agent?: string }>;
  sessions: Array<{ key: string; sessionId?: string; agent: string; harness: string; scope: "task" | "chat"; state: string; taskId?: string; chatSessionId?: string }>;
}

/** The busy list of a COMPUTER_BUSY refusal, or undefined for any other error. */
export function computerBusyOf(err: unknown): ComputerBusy | undefined {
  if (!(err instanceof ComputerRequestError) || err.code !== "COMPUTER_BUSY") return undefined;
  const busy = (err.details as { busy?: Partial<ComputerBusy> } | undefined)?.busy;
  return { tasks: busy?.tasks ?? [], sessions: busy?.sessions ?? [] };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body) headers.set("content-type", "application/json");
  if (config.apiKey) headers.set("authorization", `Bearer ${config.apiKey}`);
  let response: Response;
  try {
    response = await fetch(apiUrl(`/api/v1${path}`), { ...init, headers, credentials: "include" });
  } catch {
    throw new Error("Could not reach the Polpo server");
  }
  const body = await response.json().catch(() => null) as { ok?: boolean; data?: unknown; error?: unknown; code?: unknown; details?: unknown } | null;
  if (!response.ok || !body?.ok) {
    const error = typeof body?.error === "string" ? body.error : (body?.error as { message?: string } | undefined)?.message;
    throw new ComputerRequestError(error || `Computers request failed (${response.status})`, typeof body?.code === "string" ? body.code : undefined, body?.details);
  }
  return body.data as T;
}

const at = (id: string) => `/computers/${encodeURIComponent(id)}`;
const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const computersApi = {
  /** live: ask the providers (their answers are reused for a few seconds; fresh: ask again now). */
  list: (live = true, fresh = false) => request<{ computers: Computer[] }>(`/computers${!live ? "?live=0" : fresh ? "?fresh=1" : ""}`).then((d) => d.computers),
  get: (id: string) => request<Computer>(at(id)),
  /** The computer with its snapshots, activity, harness sessions, task runs and cost (its page). */
  detail: (id: string, fresh = false) => request<ComputerDetail>(`${at(id)}?detail=1${fresh ? "&fresh=1" : ""}`),
  egress: (id: string) => request<ComputerEgress>(`${at(id)}/egress`),
  /** What fills its disk (a scan on the machine): never starts it (ComputerRequestError NOT_RUNNING) unless start. */
  disk: (id: string, start = false) => request<ComputerDiskReport>(`${at(id)}/disk${start ? "?start=1" : ""}`),
  /** Remove only safe files (Polpo tarballs, browser caches — never profiles —, apt caches, old /tmp files); every target when none is named. */
  cleanDisk: (id: string, targets?: ComputerDiskCleanTarget[]) => request<ComputerDiskCleanResult>(`${at(id)}/disk/clean`, json("POST", { confirm: true, ...(targets ? { targets } : {}) })),
  /** Admins: one shell command on its machine (exit code, stdout/stderr capped at 64 KB). */
  exec: (id: string, command: string, timeoutMs?: number) => request<ComputerExecResult>(`${at(id)}/exec`, json("POST", { command, confirm: true, ...(timeoutMs ? { timeoutMs } : {}) })),
  /** Copy its sign-ins now (it must be running). */
  backupLogins: (id: string) => request<ComputerLogins>(`${at(id)}/logins/backup`, json("POST")),
  /** Put the copy back on the running machine (overwrites those files). */
  restoreLogins: (id: string) => request<ComputerLogins>(`${at(id)}/logins/restore`, json("POST", { confirm: true })),
  create: (input: ComputerInput) => request<Computer>("/computers", json("POST", input)),
  update: (id: string, patch: Record<string, unknown>) => request<Computer>(at(id), json("PATCH", patch)),
  remove: (id: string) => request<{ deleted: string }>(at(id), json("DELETE", { confirm: true })),
  /** The computer images a computer can be created from (Computers → Images), for the dialog's picker. */
  images: () => request<{ images: Array<{ id: string; name: string; description: string; production?: string; latest?: string }> }>("/computer-images").then((d) => d.images),
  /**
   * Stop answers at once with status "stopping" (it goes on in the background). Stop and Restart
   * are refused while tasks or sessions run on it (ComputerRequestError COMPUTER_BUSY, computerBusyOf)
   * unless force.
   */
  control: (id: string, action: ComputerAction, o: { force?: boolean } = {}) => {
    // Recreate is a reset: its machine (and snapshots) are gone already, a new one comes from the image
    const op = action === "recreate" ? "reset" : action;
    const body = op === "reset" || op === "recover" ? { confirm: true } : o.force && (op === "stop" || op === "restart") ? { force: true } : undefined;
    return request<Computer & { resumedTasks?: string[] }>(`${at(id)}/${op}`, json("POST", body));
  },
  /** An agent's default computer ("host" or "" for this server) and the computers it may use. */
  assign: (agent: string, defaultComputer: string, computers?: string[]) =>
    request<unknown>(`/agents/${encodeURIComponent(agent)}`, json("PATCH", { defaultComputer: defaultComputer === "host" ? "" : defaultComputer, ...(computers ? { computers } : {}), publish: false })),
  /** The live view and who holds the desktop; viewer: also this person's role and the WS path while it runs. Never starts it. */
  desktop: (id: string, viewer = false) => request<ComputerDesktopView>(`/computers/${encodeURIComponent(id)}/desktop${viewer ? "?viewer=1" : ""}`),
  /** Start the live view (starts or wakes the computer) / stop it (the display stays). */
  desktopStart: (id: string) => request<ComputerDesktopView>(`/computers/${encodeURIComponent(id)}/desktop/start`, json("POST", {})),
  desktopStop: (id: string) => request<ComputerDesktopView>(`/computers/${encodeURIComponent(id)}/desktop/stop`, json("POST", {})),
  /** Take control (the agent's browser waits) / give it back with a note for the agent. */
  takeover: (id: string, force = false) => request<ComputerDesktopView>(`/computers/${encodeURIComponent(id)}/takeover`, json("POST", force ? { force: true } : {})),
  release: (id: string, note?: string) => request<ComputerDesktopView>(`/computers/${encodeURIComponent(id)}/release`, json("POST", note ? { note } : {})),
  /** The agent's browser headed (a window on its computer's display, watchable live) or headless. */
  setBrowserHeaded: (agent: string, browserHeaded: boolean) =>
    request<unknown>(`/agents/${encodeURIComponent(agent)}`, json("PATCH", { browserHeaded, publish: false })),
};

// ── Presentation ──────────────────────────────────────────────────────────

export const KIND_LABELS: Record<ComputerKind, string> = { host: "This server", daytona: "Daytona", e2b: "E2B", ssh: "SSH machine" };

/** An SSH machine's address: "root@1.2.3.4", "debian@vm.example.com:2222". */
export function sshAddressOf(c: Pick<Computer, "connection">): string | undefined {
  const k = c.connection;
  if (!k) return undefined;
  return `${k.user ?? "root"}@${k.host}${k.port && k.port !== 22 ? `:${k.port}` : ""}`;
}

/** What a computer runs from, for its card and row: an SSH machine's address, else its image / snapshot / template. */
export function computerSourceLabel(c: Pick<Computer, "connection" | "snapshot" | "image" | "template">): string | undefined {
  return sshAddressOf(c) ?? c.snapshot ?? c.image ?? c.template;
}

/** "Daytona v2", "Daytona", "E2B", "This server". */
export function kindLabel(c: Pick<Computer, "kind" | "providerApi">): string {
  return c.kind === "daytona" && c.providerApi === "v2" ? "Daytona v2" : KIND_LABELS[c.kind];
}

export const STATUS_LABELS: Record<ComputerStatus, string> = {
  running: "Running", stopped: "Stopped", paused: "Paused", hibernated: "Hibernated (resumes in a few seconds)", archived: "Archived", creating: "Creating", starting: "Starting",
  stopping: "Stopping", error: "Error", missing: "Not created yet", deleted: "Deleted at provider", unreachable: "Unreachable (SSH)", unknown: "Unknown",
};

/** Short labels for the list's status column and filter. */
export const STATUS_SHORT_LABELS: Record<ComputerStatus, string> = { ...STATUS_LABELS, hibernated: "Hibernated", unreachable: "Unreachable" };

export type StatusTone = "ok" | "idle" | "busy" | "bad";

export function statusTone(status: ComputerStatus): StatusTone {
  switch (status) {
    case "running": return "ok";
    case "creating": case "starting": case "stopping": return "busy";
    case "error": case "unknown": case "deleted": case "unreachable": return "bad";
    default: return "idle";
  }
}

/** Which buttons make sense for a status (host has none). */
export function availableActions(c: Pick<Computer, "status" | "builtin" | "kind" | "broken">): ComputerAction[] {
  if (c.builtin || c.kind === "host") return [];
  // an SSH machine is always on and yours: Polpo only checks that it answers (never stops, resets or deletes it)
  if (c.kind === "ssh") return c.status === "running" ? [] : ["start"];
  // its machine cannot start any more: a new one from its image (Reset also wipes its snapshots)
  if (c.broken) return ["recover", "reset"];
  switch (c.status) {
    case "running": return ["stop", "restart", "reset"];
    case "creating": case "starting": case "stopping": return [];
    case "missing": return ["start"];
    // its machine is gone: a new one from the image (Remove from Polpo is the other way out)
    case "deleted": return ["recreate"];
    default: return ["start", "reset"];
  }
}

/** What Stop does on this computer: Daytona v2 hibernates (a snapshot, the VM deleted), E2B pauses. */
export function stopLabel(c: Pick<Computer, "kind" | "providerApi">): string {
  return c.kind === "daytona" && c.providerApi === "v2" ? "Hibernate" : c.kind === "e2b" ? "Pause" : "Stop";
}

/** Status order for sorting: what needs attention first, then running, then the resting ones. */
export const STATUS_ORDER: ComputerStatus[] = [
  "deleted", "error", "unreachable", "unknown", "creating", "starting", "stopping", "running", "paused", "hibernated", "stopped", "archived", "missing",
];

export type ComputerSortKey = "name" | "status" | "lastUsed" | "uptime";

/** The list's order (host always first). */
export function sortComputers(list: Computer[], key: ComputerSortKey): Computer[] {
  const by: Record<ComputerSortKey, (a: Computer, b: Computer) => number> = {
    name: (a, b) => a.name.localeCompare(b.name),
    status: (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.name.localeCompare(b.name),
    lastUsed: (a, b) => (Date.parse(b.lastUsedAt ?? "") || 0) - (Date.parse(a.lastUsedAt ?? "") || 0) || a.name.localeCompare(b.name),
    uptime: (a, b) => b.uptimeMinutes - a.uptimeMinutes || a.name.localeCompare(b.name),
  };
  return [...list].sort((a, b) => Number(!!b.builtin) - Number(!!a.builtin) || by[key](a, b));
}

/** Whether a computer matches the search (name, id, kind, image, agents, egress). */
export function matchesComputer(c: Computer, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [c.name, c.id, kindLabel(c), c.image, c.snapshot, c.template, c.connection?.host, c.imageRef?.image, c.registryImage?.name, c.egress, c.description, ...c.agents.map((a) => a.name)]
    .some((v) => v?.toLowerCase().includes(q));
}

/** "2 snapshots · 1.7 GB" (memory + disk of the newest), "—". */
export function formatSnapshotSummary(c: Pick<Computer, "lastSnapshot" | "snapshotCount">): string {
  if (!c.lastSnapshot) return "—";
  const bytes = (c.lastSnapshot.memoryBytes ?? 0) + (c.lastSnapshot.diskBytes ?? 0);
  const count = c.snapshotCount ?? 1;
  return `${count} snapshot${count === 1 ? "" : "s"}${bytes ? ` · ${formatBytes(bytes)}` : ""}`;
}

/** "3 h 20 min", "45 min", "—". */
export function formatUptime(minutes: number | undefined): string {
  if (!minutes) return "—";
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** "1.4 GB", "230 MB". */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** A snapshot as the card shows it: "5 min ago · 224 MB memory + 1.4 GB disk". */
export function formatSnapshot(s: NonNullable<Computer["lastSnapshot"]>, now = Date.now()): string {
  const sizes = [s.memoryBytes !== undefined ? `${formatBytes(s.memoryBytes)} memory` : "", s.diskBytes !== undefined ? `${formatBytes(s.diskBytes)} disk` : ""].filter(Boolean).join(" + ");
  return `${formatLastUsed(s.at, now)}${sizes ? ` · ${sizes}` : ""}`;
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", "never". */
export function formatLastUsed(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / (24 * 60))} d ago`;
}

// ── Create / edit form ───────────────────────────────────────────────────

export interface ComputerForm {
  id: string;
  name: string;
  kind: ComputerKind;
  /** Daytona snapshot, Daytona image or E2B template, by kind ("" = the instance's default). */
  image: string;
  imageKind: "snapshot" | "image";
  /** A computer image of the registry ("" = none: the image / snapshot / template above). */
  imageRef: string;
  /** Its version ("" = latest: the image's production version). */
  imageRefVersion: string;
  idleStopMinutes: string;
  autoArchiveDays: string;
  egress: string;
  /** "browser" (only the browser) or "full" (the whole computer). */
  egressMode: ComputerEgressMode;
  /** "" = the default (settings.egressFailurePolicy, else block in full mode, direct in browser mode). */
  egressFailurePolicy: "" | ComputerEgressFailurePolicy;
  /** Full mode: destinations that go out directly, one per line or comma separated ("" = none). */
  egressDirect: string;
  /** The desktop's screen "WIDTHxHEIGHT" ("" = 1280x800). */
  desktopSize: string;
  /** "" = the agent's or the instance's rule. */
  networkMode: "" | ComputerNetwork["mode"];
  /** Allowlist: host names, one per line or comma separated. */
  networkAllow: string;
  /** Daytona with an image ("" = the provider's default). */
  cpus: string;
  memoryGb: string;
  diskGb: string;
  /** Most runs at once on it, all agents ("" = no cap). */
  maxConcurrentRuns: string;
  /** Remote computers: keep its sign-ins across a recreation (default true). */
  persistLogins: boolean;
  /** kind "ssh": host name or address, port ("" = 22), user ("" = root), the vault entry with the private key, the pinned host key ("" = remembered on first connection). */
  sshHost: string;
  sshPort: string;
  sshUser: string;
  sshKeyOwner: string;
  sshKeyService: string;
  sshHostKey: string;
  start: boolean;
}

export const EMPTY_COMPUTER_FORM: ComputerForm = {
  id: "", name: "", kind: "daytona", image: "", imageKind: "snapshot", imageRef: "", imageRefVersion: "", idleStopMinutes: "15", autoArchiveDays: "", egress: "", egressMode: "browser", egressFailurePolicy: "", egressDirect: "", desktopSize: "",
  networkMode: "", networkAllow: "", cpus: "", memoryGb: "", diskGb: "", maxConcurrentRuns: "", persistLogins: true,
  sshHost: "", sshPort: "", sshUser: "", sshKeyOwner: "", sshKeyService: "", sshHostKey: "", start: false,
};

const gbOf = (mb: number | undefined) => (mb ? String(Math.round((mb / 1024) * 100) / 100) : "");

export function formFromComputer(c: Computer): ComputerForm {
  return {
    id: c.id, name: c.name, kind: c.kind,
    image: c.snapshot ?? c.image ?? c.template ?? "",
    imageKind: c.image ? "image" : "snapshot",
    imageRef: c.imageRef?.image ?? "", imageRefVersion: c.imageRef?.version ?? "",
    idleStopMinutes: c.lifecycle?.idleStopMinutes ? String(c.lifecycle.idleStopMinutes) : "15",
    autoArchiveDays: c.lifecycle?.autoArchiveDays ? String(c.lifecycle.autoArchiveDays) : "",
    egress: c.egress ?? "",
    egressMode: c.egressMode === "full" ? "full" : "browser",
    egressFailurePolicy: c.egressFailurePolicy ?? "",
    egressDirect: (c.egressDirect ?? []).join("\n"),
    desktopSize: c.desktop?.size ?? "",
    networkMode: c.network?.mode ?? "", networkAllow: (c.network?.allow ?? []).join("\n"),
    cpus: c.resources?.cpus ? String(c.resources.cpus) : "", memoryGb: gbOf(c.resources?.memoryMb), diskGb: gbOf(c.resources?.diskMb),
    maxConcurrentRuns: c.maxConcurrentRuns ? String(c.maxConcurrentRuns) : "",
    persistLogins: c.persistLogins !== false,
    sshHost: c.connection?.host ?? "", sshPort: c.connection?.port ? String(c.connection.port) : "", sshUser: c.connection?.user ?? "",
    sshKeyOwner: c.connection?.keyRef.owner ?? "", sshKeyService: c.connection?.keyRef.service ?? "", sshHostKey: c.connection?.hostKey ?? "",
    start: false,
  };
}

/** Allowlist entries from the form's text (lines or commas). */
export function allowEntries(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
}

/** Most entries in egressDirect (the server's EGRESS_DIRECT_MAX). */
export const MAX_EGRESS_DIRECT = 50;

/**
 * egressDirect entries from the form's text (lines or commas), lowercased: a hostname
 * ("sitoinchat.it") or a domain suffix ("*.sitoinchat.it"; ".sitoinchat.it" is read as that).
 */
export function egressDirectEntries(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((x) => x.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean).map((x) => (x.startsWith(".") ? `*${x}` : x)))];
}

/** A hostname or "*.domain" the server accepts as an egressDirect entry (no address, port, path or scheme). */
export function egressDirectEntryValid(entry: string): boolean {
  const host = entry.startsWith("*.") ? entry.slice(2) : entry;
  const labels = host.split(".");
  return host.length <= 253 && labels.length >= 2 && !/^\d+$/.test(labels[labels.length - 1]!)
    && labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
}

const RESERVED_COMPUTER_IDS = ["host", "ephemeral", "webhooks", "images"];

/** A free computer id from an agent's name ("Nina Bot" → "nina-bot", "nina-bot-2" if taken). */
export function suggestComputerId(name: string, taken: string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "computer";
  let id = base;
  for (let i = 2; taken.includes(id) || RESERVED_COMPUTER_IDS.includes(id); i++) id = `${base}-${i}`;
  return id;
}

/** The desktop's default screen, and the sizes people pick from (any WIDTHxHEIGHT in range works). */
export const DEFAULT_DESKTOP_SIZE = "1280x800";
export const DESKTOP_SIZE_PRESETS = ["1280x800", "1366x768", "1440x900", "1600x900", "1920x1080"] as const;

/** A desktop size Polpo accepts: WIDTHxHEIGHT from 800x600 to 3840x2160. */
export function desktopSizeValid(size: string): boolean {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(size.trim().toLowerCase());
  if (!m) return false;
  const w = Number(m[1]), h = Number(m[2]);
  return w >= 800 && h >= 600 && w <= 3840 && h <= 2160;
}

export function validateComputerForm(form: ComputerForm, existingIds: string[] = [], editing = false): Partial<Record<keyof ComputerForm, string>> {
  const errors: Partial<Record<keyof ComputerForm, string>> = {};
  if (!editing) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(form.id)) errors.id = "Lowercase letters, digits and -, e.g. nina";
    else if (RESERVED_COMPUTER_IDS.includes(form.id)) errors.id = "This id is reserved";
    else if (existingIds.includes(form.id)) errors.id = "A computer with this id exists";
  }
  if (form.maxConcurrentRuns.trim() !== "") {
    const n = Number(form.maxConcurrentRuns);
    if (!Number.isInteger(n) || n < 1 || n > MAX_COMPUTER_CONCURRENT_RUNS) errors.maxConcurrentRuns = `Un numero intero da 1 a ${MAX_COMPUTER_CONCURRENT_RUNS} (vuoto: senza limite)`;
  }
  if (form.kind === "ssh") {
    const host = form.sshHost.trim();
    if (!host) errors.sshHost = "The machine's host name or IP address";
    else if (/[@/\s]|:\/\//.test(host)) errors.sshHost = "Only the host (e.g. 51.75.1.2 or vm.example.com): user and port go in their own fields";
    if (form.sshPort.trim() !== "") {
      const port = Number(form.sshPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) errors.sshPort = "A port from 1 to 65535 (empty: 22)";
    }
    if (form.sshUser.trim() && !/^[a-z_][a-z0-9_.-]{0,31}$/i.test(form.sshUser.trim())) errors.sshUser = "A Linux user name, e.g. root or debian";
    if (!form.sshKeyOwner.trim() || !form.sshKeyService.trim()) errors.sshKeyService = "Choose the vault entry holding the private key";
    if (form.egress.trim() && form.egressMode === "full") {
      const direct = egressDirectEntries(form.egressDirect);
      const bad = direct.find((d) => !egressDirectEntryValid(d));
      if (bad) errors.egressDirect = `"${bad}" non è un dominio: es. sitoinchat.it o *.sitoinchat.it (niente indirizzi IP, porte, percorsi o https://)`;
      else if (direct.length > MAX_EGRESS_DIRECT) errors.egressDirect = `Al massimo ${MAX_EGRESS_DIRECT} domini (ora ${direct.length})`;
    }
    if (form.desktopSize.trim() !== "" && !desktopSizeValid(form.desktopSize)) errors.desktopSize = "WIDTHxHEIGHT from 800x600 to 3840x2160, e.g. 1600x900";
  } else if (form.kind !== "host") {
    const idle = Number(form.idleStopMinutes);
    if (!Number.isInteger(idle) || idle < 1 || idle > 1440) errors.idleStopMinutes = "Whole minutes, 1 to 1440";
    if (form.kind === "daytona" && form.autoArchiveDays !== "") {
      const days = Number(form.autoArchiveDays);
      if (!Number.isInteger(days) || days < 1 || days > 30) errors.autoArchiveDays = "Whole days, 1 to 30";
    }
    if (form.imageRef && form.imageRefVersion.trim() && !/^v?\d+\.\d+\.\d+$/.test(form.imageRefVersion.trim())) errors.imageRefVersion = "A published version, e.g. 1.2.0 (empty: latest)";
    if (form.desktopSize.trim() !== "" && !desktopSizeValid(form.desktopSize)) errors.desktopSize = "WIDTHxHEIGHT from 800x600 to 3840x2160, e.g. 1600x900";
    if (form.networkMode === "allowlist" && allowEntries(form.networkAllow).length === 0) errors.networkAllow = "Add at least one host (e.g. github.com)";
    if (form.egress.trim() && form.egressMode === "full") {
      const direct = egressDirectEntries(form.egressDirect);
      const bad = direct.find((d) => !egressDirectEntryValid(d));
      if (bad) errors.egressDirect = `"${bad}" non è un dominio: es. sitoinchat.it o *.sitoinchat.it (niente indirizzi IP, porte, percorsi o https://)`;
      else if (direct.length > MAX_EGRESS_DIRECT) errors.egressDirect = `Al massimo ${MAX_EGRESS_DIRECT} domini (ora ${direct.length})`;
    }
    for (const key of ["cpus", "memoryGb", "diskGb"] as const) {
      if (form[key] !== "" && !(Number(form[key]) > 0)) errors[key] = "A positive number";
    }
  }
  return errors;
}

/** The API body for a form (create: everything; edit: the changeable fields, null clears). */
export function computerInput(form: ComputerForm, editing = false): Record<string, unknown> {
  const out: Record<string, unknown> = { name: form.name.trim() || form.id };
  if (!editing) { out.id = form.id; out.kind = form.kind; }
  // a registry image replaces the image / snapshot / template by name
  const image = form.imageRef ? "" : form.image.trim();
  if (form.kind === "daytona") {
    out.snapshot = form.imageKind === "snapshot" && image ? image : editing ? null : undefined;
    out.image = form.imageKind === "image" && image ? image : editing ? null : undefined;
  }
  if (form.kind === "e2b") out.template = image || (editing ? null : undefined);
  if (form.kind === "ssh") {
    const port = form.sshPort.trim() ? Number(form.sshPort) : undefined;
    out.connection = {
      host: form.sshHost.trim(),
      ...(port && port !== 22 ? { port } : {}),
      ...(form.sshUser.trim() && form.sshUser.trim() !== "root" ? { user: form.sshUser.trim() } : {}),
      keyRef: { owner: form.sshKeyOwner.trim(), service: form.sshKeyService.trim() },
      ...(form.sshHostKey.trim() ? { hostKey: form.sshHostKey.trim() } : {}),
    };
  }
  if (form.kind !== "host" && form.kind !== "ssh") {
    const version = form.imageRefVersion.trim().replace(/^v/, "");
    out.imageRef = form.imageRef ? { image: form.imageRef, ...(version ? { version } : {}) } : editing ? null : undefined;
  }
  // remote computers reach their egress proxy through Tailscale in their VM (settings.tailscale)
  out.egress = form.egress.trim() || (editing ? null : undefined);
  // the egress mode and failure policy: remote computers with an egress only (null clears)
  const withEgress = form.kind !== "host" && !!form.egress.trim();
  out.egressMode = withEgress && form.egressMode === "full" ? "full" : editing ? null : undefined;
  out.egressFailurePolicy = withEgress && form.egressFailurePolicy ? form.egressFailurePolicy : editing ? null : undefined;
  // the direct destinations: full mode only (switching back to browser clears them)
  const direct = withEgress && form.egressMode === "full" ? egressDirectEntries(form.egressDirect) : [];
  out.egressDirect = direct.length ? direct : editing ? null : undefined;
  out.maxConcurrentRuns = form.maxConcurrentRuns.trim() ? Number(form.maxConcurrentRuns) : editing ? null : undefined;
  if (form.kind === "ssh") {
    // an SSH machine is never recreated, nor stopped: no sign-in copy, lifecycle, network rule or size
    const size = form.desktopSize.trim().toLowerCase();
    out.desktop = size ? { size } : editing ? null : undefined;
  } else if (form.kind !== "host") {
    // its sign-ins kept across a recreation: on by default (only false is written)
    out.persistLogins = form.persistLogins ? (editing ? null : undefined) : false;
    const lifecycle: Record<string, number> = { idleStopMinutes: Number(form.idleStopMinutes) };
    if (form.kind === "daytona" && form.autoArchiveDays !== "") lifecycle.autoArchiveDays = Number(form.autoArchiveDays);
    out.lifecycle = lifecycle;
    const network = form.networkMode
      ? { mode: form.networkMode, ...(form.networkMode === "allowlist" ? { allow: allowEntries(form.networkAllow) } : {}) }
      : undefined;
    out.network = network ?? (editing ? null : undefined);
    const resources = Object.fromEntries(Object.entries({
      cpus: form.cpus !== "" ? Number(form.cpus) : undefined,
      memoryMb: form.memoryGb !== "" ? Math.round(Number(form.memoryGb) * 1024) : undefined,
      diskMb: form.diskGb !== "" ? Math.round(Number(form.diskGb) * 1024) : undefined,
    }).filter(([, v]) => v !== undefined));
    out.resources = Object.keys(resources).length ? resources : editing ? null : undefined;
    const size = form.desktopSize.trim().toLowerCase();
    out.desktop = size ? { size } : editing ? null : undefined;
  }
  if (!editing && form.start && form.kind !== "host") out.start = true;
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

// ── Provider webhooks (Settings → Computers) ─────────────────────────────

export type {
  ComputerWebhookStatus, ComputerWebhookOutcome, ComputerWebhookEvent, ComputerWebhookEventSummary, ComputerWebhookEventPage,
} from "@polpo-ai/react";

export const COMPUTER_WEBHOOK_OUTCOMES: ComputerWebhookOutcome[] = ["accepted", "ignored", "rejected", "error"];

/** "7 ignored, 1 rejected": the deliveries counted before the event log existed (the non-zero ones). */
export function formatWebhookCountsBefore(b: NonNullable<ComputerWebhookStatus["before"]>): string {
  const accepted = Math.max(0, b.received - b.ignored - b.errors);
  return ([[accepted, "accepted"], [b.ignored, "ignored"], [b.rejected, "rejected"], [b.errors, b.errors === 1 ? "error" : "errors"]] as const)
    .filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`).join(", ");
}

export const computerWebhooksApi = {
  /** A provider's event log, newest first (no payloads); `outcome`: only these. */
  events: (provider: string, o: { limit?: number; cursor?: string; outcome?: ComputerWebhookOutcome[] } = {}) => {
    const q = new URLSearchParams();
    if (o.limit) q.set("limit", String(o.limit));
    if (o.cursor) q.set("cursor", o.cursor);
    if (o.outcome?.length) q.set("outcome", o.outcome.join(","));
    const qs = q.toString();
    return request<ComputerWebhookEventPage>(`/computer-webhooks/${encodeURIComponent(provider)}/events${qs ? `?${qs}` : ""}`);
  },
  /** One delivery with its redacted payload and safe headers. */
  event: (provider: string, id: string) => request<ComputerWebhookEvent>(`/computer-webhooks/${encodeURIComponent(provider)}/events/${encodeURIComponent(id)}`),
  status: () => request<{ providers: ComputerWebhookStatus[]; note: string; reconcileOnly: string[] }>("/computer-webhooks"),
  setSecret: (provider: string, secret: string) => request<ComputerWebhookStatus>(`/computer-webhooks/${encodeURIComponent(provider)}/secret`, json("PUT", { secret })),
  removeSecret: (provider: string) => request<ComputerWebhookStatus>(`/computer-webhooks/${encodeURIComponent(provider)}/secret`, json("DELETE")),
  registerE2b: () => request<ComputerWebhookStatus>("/computer-webhooks/e2b/register", json("POST")),
  unregisterE2b: () => request<ComputerWebhookStatus>("/computer-webhooks/e2b/register", json("DELETE")),
};

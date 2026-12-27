/**
 * Sandboxes: where an agent's "hands" run (shell, files, browser, code), isolated from the host.
 *
 * The agent loop (model calls, vault, database, memory, events) always stays on the host; the
 * tools that act on files and processes go through a Workspace, whose adapter decides where they
 * run: the host itself ("local"), a bubblewrap jail ("bwrap"), a container ("docker"), or a
 * remote sandbox ("daytona", "e2b": task runs, and chats where a person opted in with chatRemote).
 *
 * Design: /home/alessio/dev/polpo/polpo-arch/SANDBOX.md
 */
import { resolveRuntimeSandboxOptions, type RuntimeSandboxLifecycleOptions, type RuntimeSandboxOptions, type RuntimeSandboxVolumeSelection, type SandboxIsolation, type SandboxVolumeAccess, type SandboxVolumeWriteBack } from "./runtime-sandbox.js";
import type { SandboxVolumeStrategy } from "./sandbox-provider.js";
import {
  EPHEMERAL_COMPUTER, HOST_COMPUTER_ID, computerImageField, computerImageTarget, isRemoteComputer, resolveComputerImageRef, type ComputerConfig, type ComputerContext, type ComputerImageRef,
} from "./computers.js";

// ── Workspace ────────────────────────────────────────────────────────────

export interface ExecOptions {
  /** Working directory inside the workspace (default: its root). */
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
  signal?: AbortSignal;
  /** The command changes no file: nothing is copied back after it (see ShellOptions.readOnly). */
  readOnly?: boolean;
  /** Streamed output (stdout and stderr interleaved). */
  onOutput?: (chunk: string) => void;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  durationMs: number;
}

export interface WorkspaceFileStat {
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtimeMs: number;
}

export interface WorkspaceEntry {
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size?: number;
}

/** A place where an agent's tools act. Paths are absolute inside the workspace. */
export interface Workspace {
  readonly id: string;
  readonly provider: SandboxProviderId;
  /** The agent's working directory, as the agent sees it. */
  readonly root: string;
  /** Extra directories the agent can read (and maybe write), as the agent sees them. */
  readonly paths: Array<{ path: string; readOnly: boolean }>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array | string, opts?: { mode?: number }): Promise<void>;
  stat(path: string): Promise<WorkspaceFileStat | null>;
  list(path: string, opts?: { recursive?: boolean; maxEntries?: number }): Promise<WorkspaceEntry[]>;
  mkdir(path: string): Promise<void>;
  remove(path: string, opts?: { recursive?: boolean }): Promise<void>;
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  /** Host ↔ workspace copies (context transfer for remote sandboxes; no-ops when shared). */
  upload(hostPath: string, path: string): Promise<void>;
  download(path: string, hostPath: string): Promise<void>;
  dispose(): Promise<void>;
}

// ── Settings and the cascade ─────────────────────────────────────────────

/**
 * "ssh" is never chosen in the sandbox settings: it is the provider of runs on an SSH machine
 * (a computer of kind "ssh"), set by the computer itself.
 */
export type SandboxProviderId = "local" | "bwrap" | "docker" | "daytona" | "e2b" | "ssh";
/**
 * "unrestricted": the full network of this machine, local services included. "open": every
 * public destination, through the proxy (no loopback, private, Tailscale or metadata addresses).
 * "allowlist": only the listed hosts. "deny": nothing.
 */
export type SandboxNetworkMode = "deny" | "allowlist" | "open" | "unrestricted";

/** Providers that run on this machine (usable by chats). */
export const LOCAL_PROVIDERS: ReadonlySet<SandboxProviderId> = new Set(["local", "bwrap", "docker"]);

/** Isolation strength, weakest first: "tightening" means moving right. */
export const PROVIDER_ISOLATION: Record<SandboxProviderId, number> = { local: 0, bwrap: 1, docker: 2, daytona: 3, e2b: 3, ssh: 3 };

/** Whether a provider runs commands on a machine other than this server (Daytona, E2B, an SSH machine). */
export function isRemoteSandboxProvider(provider: string | undefined): provider is RemoteSandboxProvider {
  return provider === "daytona" || provider === "e2b" || provider === "ssh";
}
const NETWORK_STRICTNESS: Record<SandboxNetworkMode, number> = { unrestricted: 0, open: 1, allowlist: 2, deny: 3 };

export interface SandboxNetwork {
  mode: SandboxNetworkMode;
  /** Hosts for "allowlist": "example.com", "*.example.com", optionally with a port ("example.com:22"). */
  allow?: string[];
}

export interface SandboxResources {
  cpus?: number;
  memoryMb?: number;
  diskMb?: number;
  timeoutMin?: number;
}

/** One level of the cascade (instance, agent, mission, task). Every field is optional. */
export interface SandboxSettings {
  provider?: SandboxProviderId;
  /** Instance and agent levels only: the providers lower levels may pick. */
  allowedProviders?: SandboxProviderId[];
  network?: SandboxNetwork;
  resources?: SandboxResources;
  /**
   * Instance level, opt-in: agents that read external content (web, email, messaging, or no
   * tool list) and Polpo itself run at least in "bwrap", even when the default is "local".
   */
  confineExternalContent?: boolean;
  /**
   * Set by a person, only meaningful with confineExternalContent: on an agent, let it run on
   * "local" anyway; on the instance, the same for Polpo.
   */
  allowLocal?: boolean;
  /** Chat workspaces close after this idle time (instance level). */
  chatIdleMinutes?: number;
  /**
   * Opt-in "Cowork" chats: a chat with this agent (or, on the instance, with every agent) may run
   * its sandbox tools on a remote provider (Daytona, E2B). Without it chats stay on this machine.
   */
  chatRemote?: boolean;
  /**
   * How a run gets its remote sandbox (open Polpo semantics): "reuse" takes a warm sandbox this
   * agent released (exclusive while in use), "fresh" a clean one for the run, "shared" a
   * project-scoped sandbox that concurrent runs may use together.
   */
  isolation?: SandboxIsolation;
  /** What happens after the run releases the sandbox (pool or destroy, idle stop, deletion). */
  lifecycle?: SandboxLifecycleSettings;
  /**
   * Persistent volumes for this run, by name (open Polpo semantics): the first level that sets
   * them defines the list, lower levels may only remove volumes or narrow them (read-only,
   * manual write-back). A name must also be granted to the agent on its storage entry.
   */
  volumes?: SandboxVolumeSelection[];
  /** Instance level: remote VMs kept ready per provider (default 0: none, they cost money). */
  warm?: Partial<Record<RemoteSandboxProvider, number>>;
  /** Provider-specific options (image, template, region…); never secrets. */
  providers?: Partial<Record<SandboxProviderId, Record<string, unknown>>>;
  /**
   * Mission and task levels: the machine this run uses instead of the agent's default computer.
   * "ephemeral": a sandbox from the cascade (not the agent's computer); a computer id: that one,
   * if the agent may use it; "host": this server.
   */
  computer?: string;
  /**
   * Agent, mission and task levels: the egress proxy (a name in settings.egressProxies) the run's
   * remote machine goes out through when it is an ephemeral one (a declared computer has its own
   * `egress`). The VM joins the tailnet (settings.tailscale) as a remote computer does. The most
   * specific level wins (task → mission → agent); absent: the agent's browserEgress.
   */
  egress?: string;
  /**
   * What goes through the egress proxy on a remote machine: "browser" (default: Polpo's browser
   * only) or "all" (also the commands: HTTP_PROXY / HTTPS_PROXY / ALL_PROXY in their environment).
   */
  egressScope?: SandboxEgressScope;
  /**
   * Instance level: the most ephemeral remote machines (a Daytona/E2B sandbox made for one task
   * run) this instance runs at once; a task that would go over waits in the queue. Absent: no cap.
   */
  ephemeralMax?: number;
  /**
   * Agent, mission and task levels: a computer image from the registry (.polpo/computer-images)
   * an ephemeral remote machine is created from, instead of the runner image (or
   * providers.<provider>.image). The most specific level wins.
   */
  imageRef?: ComputerImageRef;
}

/** What a remote machine sends through its egress proxy (SandboxSettings.egressScope). */
export type SandboxEgressScope = "browser" | "all";
export const SANDBOX_EGRESS_SCOPES: readonly SandboxEgressScope[] = ["browser", "all"];

/**
 * A provider whose machine is not this server. "daytona" and "e2b" also make ephemeral sandboxes
 * (REMOTE_SANDBOX_PROVIDERS); "ssh" is only ever an SSH machine (a computer of kind "ssh").
 */
export type RemoteSandboxProvider = "daytona" | "e2b" | "ssh";
// REMOTE_SANDBOX_PROVIDERS and normalizeSandboxSettings live in sandbox-settings.ts: computers.ts needs
// them, and importing them from here would close a sandbox.ts <-> computers.ts import cycle.
export { REMOTE_SANDBOX_PROVIDERS, normalizeSandboxSettings } from "./sandbox-settings.js";

// ── Daytona API versions ─────────────────────────────────────────────────

/**
 * Which Daytona service `providers.daytona` talks to:
 * - "v0" (default, what every instance used so far): https://app.daytona.io/api (or a custom
 *   `apiUrl`, e.g. self-hosted), organization API keys, `snapshot` images, container or linux-vm
 *   class depending on the snapshot.
 * - "v2": Daytona's new service (https://api.daytona.com, Daytona Cloud only, no custom URL),
 *   project API keys, registered `image`s, and every sandbox is a Linux VM. On the plans seen so
 *   far a Linux v2 sandbox is NOT persistent: pause and stop are refused (409), the lifecycle
 *   policy accepts only "delete", and its wall-clock timeout (at most the plan's, 86400 s) deletes
 *   it. Polpo never pauses a v2 VM. Computers (persistent machines) HIBERNATE instead: a memory
 *   and disk snapshot, then the VM is deleted; their next use creates a VM from that snapshot
 *   (files and running processes kept, a few seconds). See providers.daytona.hibernate.
 */
export type DaytonaApiVersion = "v0" | "v2";
export const DAYTONA_API_VERSIONS: readonly DaytonaApiVersion[] = ["v0", "v2"];
/** The class every Daytona v2 sandbox Polpo creates has (v2 `create()` makes Linux VMs only). */
export const DAYTONA_V2_SANDBOX_CLASS = "linux-vm";
/**
 * The runner image (scripts/build-sandbox-images.mjs --provider daytona-v2) a v2 sandbox is
 * created from when `providers.daytona.image` is not set. The suffix is the recipe revision: it
 * changes only when the image contents change, not with every Polpo release.
 */
export const DAYTONA_V2_RUNNER_IMAGE = "polpo-runner-vm-5";
/** The runner image before it: used when DAYTONA_V2_RUNNER_IMAGE is not built in the project yet. */
export const DAYTONA_V2_PREVIOUS_RUNNER_IMAGE = "polpo-runner-vm-4";

/** Default (and the plans' usual maximum) wall-clock budget of a v2 sandbox: providers.daytona.maxTimeoutSeconds. */
export const DAYTONA_V2_MAX_TIMEOUT_SECONDS = 86_400;

/**
 * How Daytona v2 computers hibernate (providers.daytona.hibernate). A v2 Linux VM cannot pause
 * and its wall clock (at most maxTimeoutSeconds) deletes it, so a computer is kept as memory and
 * disk snapshots of its VM:
 * - keepSnapshots: snapshots kept per computer (the newest; storage is billed, roughly the VM's
 *   memory plus its disk each). Older ones are deleted only after a VM woke from a newer one.
 * - safetySnapshotHours: while it runs, a snapshot this often (0: never), so a VM that vanishes
 *   (wall clock, provider) loses at most that window.
 * - rotateBeforeMinutes: this long before the VM's wall clock ends it is rotated (snapshot, new
 *   VM from it): at once when idle, else at the first quiet gap of rotateIdleGapSeconds, and in
 *   any case once forceRotateMinutes are left (a pause of a few seconds; running commands break).
 * - snapshotTimeoutSeconds: how long a snapshot may take to become ready; past it the hibernation
 *   fails, the VM keeps running and it is tried again after retryMinutes.
 */
export interface DaytonaV2HibernateSettings {
  keepSnapshots: number;
  safetySnapshotHours: number;
  rotateBeforeMinutes: number;
  rotateIdleGapSeconds: number;
  forceRotateMinutes: number;
  snapshotTimeoutSeconds: number;
  retryMinutes: number;
}

export const DAYTONA_V2_HIBERNATE_DEFAULTS: Readonly<DaytonaV2HibernateSettings> = Object.freeze({
  keepSnapshots: 1,
  safetySnapshotHours: 6,
  rotateBeforeMinutes: 60,
  rotateIdleGapSeconds: 90,
  forceRotateMinutes: 10,
  snapshotTimeoutSeconds: 300,
  retryMinutes: 10,
});

/** Bounds of each hibernate setting (whole numbers). */
const HIBERNATE_BOUNDS: Record<keyof DaytonaV2HibernateSettings, [number, number]> = {
  keepSnapshots: [1, 10],
  safetySnapshotHours: [0, 24],
  rotateBeforeMinutes: [5, 600],
  rotateIdleGapSeconds: [10, 3600],
  forceRotateMinutes: [2, 120],
  snapshotTimeoutSeconds: [30, 3600],
  retryMinutes: [1, 1440],
};

/** providers.daytona.hibernate with the defaults filled in (invalid values fall back to them). */
export function daytonaV2HibernateSettings(options: Record<string, unknown> | undefined): DaytonaV2HibernateSettings {
  const raw = options?.hibernate && typeof options.hibernate === "object" ? options.hibernate as Record<string, unknown> : {};
  const out = { ...DAYTONA_V2_HIBERNATE_DEFAULTS };
  for (const key of Object.keys(HIBERNATE_BOUNDS) as (keyof DaytonaV2HibernateSettings)[]) {
    const v = raw[key];
    const [min, max] = HIBERNATE_BOUNDS[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) out[key] = v;
  }
  // forced rotation happens inside the rotation window
  if (out.forceRotateMinutes >= out.rotateBeforeMinutes) out.forceRotateMinutes = Math.max(2, Math.floor(out.rotateBeforeMinutes / 2));
  return out;
}

function hibernateErrors(raw: unknown, where: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) return [`${where} must be an object`];
  const errors: string[] = [];
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    const bounds = HIBERNATE_BOUNDS[key as keyof DaytonaV2HibernateSettings];
    if (!bounds) { errors.push(`${where}.${key} is not a hibernate setting (${Object.keys(HIBERNATE_BOUNDS).join(", ")})`); continue; }
    if (typeof v !== "number" || !Number.isInteger(v) || v < bounds[0] || v > bounds[1]) errors.push(`${where}.${key} must be a whole number from ${bounds[0]} to ${bounds[1]}`);
  }
  return errors;
}

/** The wall-clock cap for v2 sandboxes (providers.daytona.maxTimeoutSeconds, default 86400). */
export function daytonaV2MaxTimeoutSeconds(options: Record<string, unknown> | undefined): number {
  const v = options?.maxTimeoutSeconds;
  return typeof v === "number" && Number.isInteger(v) && v >= 60 ? v : DAYTONA_V2_MAX_TIMEOUT_SECONDS;
}

/** The Daytona API version of provider options (settings.sandbox.providers.daytona). */
export function daytonaApiVersion(options: Record<string, unknown> | undefined): DaytonaApiVersion {
  return options?.api === "v2" ? "v2" : "v0";
}

/**
 * Problems with settings.sandbox.providers.daytona (empty when fine). `where` prefixes the
 * messages. Unknown keys are left alone (other options live there too).
 */
export function daytonaProviderErrors(raw: unknown, where = "settings.sandbox.providers.daytona"): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) return [`${where} must be an object`];
  const r = raw as Record<string, unknown>;
  const errors: string[] = [];
  if (r.api !== undefined && r.api !== null && !(DAYTONA_API_VERSIONS as readonly unknown[]).includes(r.api)) {
    errors.push(`${where}.api must be "v0" (app.daytona.io, the default) or "v2" (Daytona's new service, Linux VMs)`);
  }
  for (const key of ["apiUrl", "target", "region", "image", "snapshot"] as const) {
    if (r[key] !== undefined && r[key] !== null && typeof r[key] !== "string") errors.push(`${where}.${key} must be a string`);
  }
  if (r.maxTimeoutSeconds !== undefined && r.maxTimeoutSeconds !== null
    && (typeof r.maxTimeoutSeconds !== "number" || !Number.isInteger(r.maxTimeoutSeconds) || r.maxTimeoutSeconds < 60)) {
    errors.push(`${where}.maxTimeoutSeconds must be a whole number of seconds, at least 60 (v2: the plan's maximum sandbox lifetime, default ${DAYTONA_V2_MAX_TIMEOUT_SECONDS})`);
  }
  errors.push(...hibernateErrors(r.hibernate, `${where}.hibernate`));
  if (r.api === "v2") {
    if (typeof r.apiUrl === "string" && r.apiUrl.trim()) {
      errors.push(`${where}.apiUrl: Daytona v2 only talks to Daytona Cloud (https://api.daytona.com) and takes no API URL. Remove apiUrl, or keep api "v0" for a custom or self-hosted Daytona`);
    }
    for (const key of ["class", "sandboxClass"] as const) {
      if (r[key] !== undefined && r[key] !== null && r[key] !== DAYTONA_V2_SANDBOX_CLASS) {
        errors.push(`${where}.${key}: Daytona v2 sandboxes are always Linux VMs ("${DAYTONA_V2_SANDBOX_CLASS}")`);
      }
    }
  }
  return errors;
}

// Isolation, lifecycle and volume selection: open Polpo's runtime-sandbox.ts (copied as is) is
// the source of truth for the names, the validation and how levels combine.
export type {
  SandboxIsolation, SandboxReleasePolicy, SandboxVolumeAccess, SandboxVolumeWriteBack,
  RuntimeSandboxOptions,
} from "./runtime-sandbox.js";
export { SANDBOX_VOLUME_NAME_PATTERN, SANDBOX_VOLUMES_MAX, SANDBOX_IDLE_TTL_MINUTES_MAX, SandboxVolumeGrantError, resolveRuntimeSandboxOptions } from "./runtime-sandbox.js";
export type { SandboxVolumeStrategy } from "./sandbox-provider.js";
export * from "./computers.js";
/** What happens after a run releases its remote sandbox (open Polpo's lifecycle options). */
export type SandboxLifecycleSettings = RuntimeSandboxLifecycleOptions;
/** One selected volume (open Polpo's volume selection). */
export type SandboxVolumeSelection = RuntimeSandboxVolumeSelection;

/** Where every volume appears inside a sandbox (and in bubblewrap jails on this machine). */
export const SANDBOX_VOLUME_ROOT = "/volumes";

// Defaults are the host's choice (open Polpo leaves them to the host).
export const DEFAULT_ISOLATION: SandboxIsolation = "reuse";
export const DEFAULT_LIFECYCLE: Required<Omit<SandboxLifecycleSettings, "idleTtlMinutes">> = {
  onRelease: "pool",
  stopAfterIdleMinutes: 5,
  deleteAfterStopMinutes: 30,
};

/**
 * Effective lifecycle with this host's defaults. The deprecated idleTtlMinutes keeps its
 * historical meaning here: stop after that idle time, delete right away.
 */
export function effectiveLifecycle(l: SandboxLifecycleSettings | undefined): Required<Omit<SandboxLifecycleSettings, "idleTtlMinutes">> {
  if (l?.idleTtlMinutes !== undefined && l.stopAfterIdleMinutes === undefined && l.deleteAfterStopMinutes === undefined) {
    return { onRelease: l.onRelease ?? DEFAULT_LIFECYCLE.onRelease, stopAfterIdleMinutes: l.idleTtlMinutes, deleteAfterStopMinutes: 0 };
  }
  return { ...DEFAULT_LIFECYCLE, ...Object.fromEntries(Object.entries(l ?? {}).filter(([k, v]) => k !== "idleTtlMinutes" && v !== undefined)) };
}

/**
 * Isolation, lifecycle and volumes through our four levels with open Polpo's resolver
 * (settings → agent → request): instance → agent → mission, then the task on top.
 * Throws SandboxVolumeGrantError when a lower level selects a volume not granted above.
 */
export function resolveRuntimeLevels(levels: { instance?: SandboxSettings; agent?: SandboxSettings; mission?: SandboxSettings; task?: SandboxSettings }): RuntimeSandboxOptions | undefined {
  const pick = (s?: SandboxSettings): RuntimeSandboxOptions | undefined =>
    s ? { ...(s.isolation ? { isolation: s.isolation } : {}), ...(s.lifecycle ? { lifecycle: s.lifecycle } : {}), ...(s.volumes ? { volumes: s.volumes } : {}) } : undefined;
  const upper = resolveRuntimeSandboxOptions({ sandbox: pick(levels.instance) }, { sandbox: pick(levels.agent) }, { sandbox: pick(levels.mission) });
  return resolveRuntimeSandboxOptions({ sandbox: upper }, undefined, { sandbox: pick(levels.task) });
}

export interface EffectiveSandbox {
  provider: SandboxProviderId;
  network: SandboxNetwork;
  resources: SandboxResources;
  providerOptions: Record<string, unknown>;
  /** Requests a lower level made that were not allowed (they became the stricter option). */
  denied: Array<{ level: "mission" | "task"; field: string; requested: unknown; applied: unknown }>;
  /** Remote providers: how the sandbox is acquired and released (absent on older callers = defaults). */
  isolation?: SandboxIsolation;
  lifecycle?: Required<Omit<SandboxLifecycleSettings, "idleTtlMinutes">>;
  /** Selected volumes (names, narrowed); resolved against the agent's grants by the host. */
  volumes?: SandboxVolumeSelection[];
  /** The provider the settings chose is not available here: `provider` is what runs instead. */
  fallback?: { from: SandboxProviderId; reason: "unavailable" };
  /**
   * The computer this run uses (see computers.ts). Remote kinds: the persistent VM found by its
   * label, never deleted by the run; "host" kinds: this server (provider from the cascade).
   */
  computer?: ComputerConfig;
  /** The egress proxy an ephemeral remote machine asked for (task → mission → agent; see SandboxSettings.egress). */
  egress?: string;
  /** What goes through the egress proxy on a remote machine (absent: "browser"). */
  egressScope?: SandboxEgressScope;
}

/**
 * Whether a resolved sandbox is an ephemeral remote machine: a Daytona/E2B sandbox made for this
 * run (created at its start, deleted at its end), not a declared computer.
 */
export function isEphemeralRemoteSandbox(sandbox: Pick<EffectiveSandbox, "provider" | "computer"> | undefined): boolean {
  return !!sandbox && (sandbox.provider === "daytona" || sandbox.provider === "e2b") && !sandbox.computer;
}

/**
 * The sandbox a chat of an agent on a harness (Claude Code, Codex, OpenCode) runs in: chats never
 * create ephemeral machines (those are for task runs only). A remote provider without a declared
 * computer (an ephemeral machine) becomes a jail on this server ("bwrap"); a persistent computer
 * (woken when the chat needs it) and local providers are kept as they are.
 */
export function harnessChatSandbox(sandbox: EffectiveSandbox): EffectiveSandbox {
  if (!isEphemeralRemoteSandbox(sandbox)) return sandbox;
  const { egress: _egress, egressScope: _scope, ...rest } = sandbox;
  return { ...rest, provider: "bwrap", providerOptions: {} };
}

/**
 * A remote sandbox's provider options with the registry image the cascade names (imageRef: task →
 * mission → agent): its provider name for this provider (Daytona v2 → image, v0 → snapshot, E2B →
 * template). An image that does not resolve leaves the options as they are (the runner image).
 */
function ephemeralImageOptions(provider: SandboxProviderId, options: Record<string, unknown>, cascade: SandboxCascade): Record<string, unknown> {
  if (provider !== "daytona" && provider !== "e2b") return options;
  const ref = [cascade.task, cascade.mission, cascade.agent].find((l) => l?.imageRef)?.imageRef;
  if (!ref) return options;
  const target = computerImageTarget(provider, daytonaApiVersion(cascade.instance?.providers?.daytona as Record<string, unknown> | undefined));
  const name = resolveComputerImageRef(ref, target);
  if (!target || !name) return options;
  const field = computerImageField(target);
  const out = { ...options };
  if (field !== "template") { delete out.image; delete out.snapshot; }
  out[field] = name;
  return out;
}

/** The most specific level's egress and egress scope (task → mission → agent). */
function cascadeEgress(cascade: SandboxCascade): Pick<EffectiveSandbox, "egress" | "egressScope"> {
  const levels = [cascade.task, cascade.mission, cascade.agent];
  const egress = levels.find((l) => l?.egress)?.egress;
  const egressScope = levels.find((l) => l?.egressScope)?.egressScope;
  return { ...(egress ? { egress } : {}), ...(egressScope ? { egressScope } : {}) };
}

export interface SandboxCascade {
  instance?: SandboxSettings;
  agent?: SandboxSettings;
  mission?: SandboxSettings;
  task?: SandboxSettings;
}

// ── Where each tool runs ─────────────────────────────────────────────────

/**
 * Same semantics as open Polpo's `requiresSandbox` (packages/tools/src/runtime-requirements.ts):
 *
 * - "sandbox": works on the agent's files or runs programs, so it acts in the agent's sandbox.
 *   Commands (and the browser, with a remote VM) run there; the other tools read and write the
 *   agent's files through the sandbox's FileSystem, so with a remote VM the bytes live in the VM.
 * - "host": runs on this machine because it uses keys or integrations that must not reach the
 *   sandbox (vault, email, messaging, storage, data sources…), or manages the instance.
 */
export type ToolPlacement = "sandbox" | "host";

export const TOOL_PLACEMENT: ReadonlyArray<{ pattern: string; placement: ToolPlacement }> = [
  ...["read", "write", "edit", "bash", "glob", "grep", "ls", "http_download", "email_download_attachment", "run_command", "run_with_vault",
    "browser_*", "image_*", "video_*", "audio_*", "excel_*", "pdf_*", "docx_*"].map((pattern) => ({ pattern, placement: "sandbox" as const })),
];

export function toolPlacement(name: string): ToolPlacement {
  for (const { pattern, placement } of TOOL_PLACEMENT) {
    if (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name) return placement;
  }
  return "host";
}

/** Tools that bring other people's content into the agent's context (prompt-injection risk). */
export const EXTERNAL_CONTENT_TOOLS = [
  "browser_*", "http_fetch", "http_download", "search_*", "email_*", "whatsapp_*", "wabiz_*", "web_*",
];

function matches(pattern: string, name: string): boolean {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name;
}

/** True when an agent's allowed tools include one that reads external content. */
export function readsExternalContent(allowedTools: string[] | undefined): boolean {
  // No list means every core tool, http_fetch and http_download included.
  if (allowedTools === undefined) return true;
  if (!allowedTools.length) return false;
  return allowedTools.some((tool) => EXTERNAL_CONTENT_TOOLS.some((pattern) =>
    matches(pattern, tool) || (tool.endsWith("*") && pattern.startsWith(tool.slice(0, -1)))));
}

/** "host" or "host:port" (the port is the digits after the last colon, so IPv6 literals stay whole). */
export function splitHostPort(entry: string): { host: string; port?: number } {
  const e = entry.trim();
  const m = /^(.*):(\d{1,5})$/.exec(e);
  // a bare IPv6 literal has colons of its own: with a port it must be written [::1]:22
  const withPort = m && (!m[1]!.includes(":") || (m[1]!.startsWith("[") && m[1]!.endsWith("]")));
  const host = (withPort ? m![1]! : e).replace(/^\[(.*)\]$/, "$1");
  return withPort ? { host, port: Number(m![2]) } : { host };
}

/** True when an upper-level allowlist entry covers the requested one (same or broader host, same or any port). */
function domainAllowed(requested: string, allow: string[]): boolean {
  const want = splitHostPort(requested);
  return allow.some((entry) => {
    const have = splitHostPort(entry);
    if (have.port !== undefined && have.port !== want.port) return false;
    const pattern = have.host;
    return pattern === want.host || (pattern.startsWith("*.") && (want.host === pattern.slice(2) || want.host.endsWith(pattern.slice(1))));
  });
}

/**
 * Resolve the cascade instance → agent → mission → task for a chat or a task run.
 *
 * Instance and agent (written by people) set and loosen; mission and task (often written by a
 * model) may only pick among what is allowed and tighten. Whatever they request beyond that is
 * replaced by the stricter option and reported in `denied`.
 */
export function resolveSandbox(
  cascade: SandboxCascade,
  context: { scope: "chat" | "task"; agentTools?: string[]; available?: ReadonlySet<SandboxProviderId>; computers?: ComputerContext },
): EffectiveSandbox {
  const denied: EffectiveSandbox["denied"] = [];
  // computers first (precedence in computers.ts): a remote computer is the whole answer
  const selection = computerSelection(cascade, context.computers);
  if (selection.denied) denied.push(selection.denied);
  if (selection.computer && isRemoteComputer(selection.computer)) {
    const remote = remoteComputerSandbox(selection.computer, cascade, context);
    if (remote) return { ...remote, denied: [...denied, ...remote.denied] };
  }
  // a task or mission that named "host" while the agent's own sandbox is remote: the cascade keeps
  // the agent's isolation (a fresh remote machine), never this server; said, not hidden
  const namedHost = (["task", "mission"] as const).find((l) => cascade[l]?.computer === HOST_COMPUTER_ID);
  const agentProvider = cascade.agent?.provider;
  if (namedHost && selection.computer?.id === HOST_COMPUTER_ID && agentProvider && !LOCAL_PROVIDERS.has(agentProvider)) {
    denied.push({ level: namedHost, field: "computer", requested: HOST_COMPUTER_ID, applied: `ephemeral ${agentProvider} (the agent's sandbox.provider)` });
  }
  // a host computer is this server: its network (if it has one) stands for the agent level's
  const hostComputer = selection.computer?.kind === "host" && selection.computer.id !== HOST_COMPUTER_ID ? selection.computer : undefined;
  if (hostComputer?.network) cascade = { ...cascade, agent: { ...(cascade.agent ?? {}), network: hostComputer.network } };
  const instance = cascade.instance ?? {};
  const agent = cascade.agent ?? {};

  const allowed = new Set<SandboxProviderId>(agent.allowedProviders ?? instance.allowedProviders ?? ["local", "bwrap", "docker", "daytona", "e2b"]);
  let provider: SandboxProviderId = agent.provider ?? instance.provider ?? "local";
  // "ephemeral" without a provider, for an agent whose default computer is a remote machine: a
  // fresh machine of that provider (the run was going to be remote anyway), not this server
  const ephemeralKind = ephemeralDefaultKind(cascade, context.computers);
  if (ephemeralKind && LOCAL_PROVIDERS.has(provider) && (!context.available || context.available.has(ephemeralKind))) provider = ephemeralKind;
  allowed.add(provider);
  let network: SandboxNetwork = agent.network ?? instance.network ?? { mode: "open" };
  const resources: SandboxResources = { ...(instance.resources ?? {}), ...(agent.resources ?? {}) };
  const ceiling: SandboxResources = { ...resources };
  // isolation, lifecycle and volumes: open Polpo's resolver (later levels override isolation and
  // lifecycle; volumes can only be removed or narrowed)
  const runtime = resolveRuntimeLevels(cascade);
  const isolation: SandboxIsolation = runtime?.isolation ?? DEFAULT_ISOLATION;
  const lifecycle = effectiveLifecycle(runtime?.lifecycle);
  const volumes = runtime?.volumes;

  for (const level of ["mission", "task"] as const) {
    const s = cascade[level];
    if (!s) continue;
    if (s.provider && s.provider !== provider) {
      if (allowed.has(s.provider) && PROVIDER_ISOLATION[s.provider] >= PROVIDER_ISOLATION[provider]) provider = s.provider;
      else denied.push({ level, field: "provider", requested: s.provider, applied: provider });
    }
    if (s.network) {
      if (s.network.mode === "allowlist" && (network.mode === "allowlist" || network.mode === "open" || network.mode === "unrestricted")) {
        // An allowlist below an allowlist keeps only the domains the upper level allows.
        const requested = s.network.allow ?? [];
        const kept = network.mode === "open" || network.mode === "unrestricted" ? requested : requested.filter((d) => domainAllowed(d, network.allow ?? []));
        if (kept.length < requested.length) denied.push({ level, field: "network", requested: s.network, applied: { mode: "allowlist", allow: kept } });
        network = { mode: "allowlist", allow: kept };
      } else if (NETWORK_STRICTNESS[s.network.mode] >= NETWORK_STRICTNESS[network.mode]) {
        network = s.network;
      } else denied.push({ level, field: "network", requested: s.network, applied: network });
    }
    for (const key of ["cpus", "memoryMb", "diskMb", "timeoutMin"] as const) {
      const requested = s.resources?.[key];
      if (requested === undefined) continue;
      const max = ceiling[key];
      if (max === undefined || requested <= max) resources[key] = requested;
      else { resources[key] = max; denied.push({ level, field: `resources.${key}`, requested, applied: max }); }
    }
  }

  // Opt-in: agents that read other people's content never run unconfined, unless a person said so.
  if (provider === "local" && instance.confineExternalContent && readsExternalContent(context.agentTools) && !agent.allowLocal) {
    provider = "bwrap";
  }
  // Chats stay on this machine unless a person opted in to remote chats ("Cowork"): then a
  // remote provider is kept; otherwise it falls back to the best local isolation.
  const chatRemote = agent.chatRemote ?? instance.chatRemote ?? false;
  if (context.scope === "chat" && !LOCAL_PROVIDERS.has(provider) && !chatRemote) {
    provider = context.available?.has("docker") ? "docker" : "bwrap";
  }
  // A provider this host cannot run falls back to a local jail (bwrap or docker). For a remote
  // provider that is weaker isolation than asked for: it is reported in `fallback`, not hidden.
  let fallbackFrom: SandboxProviderId | undefined;
  if (context.available && !context.available.has(provider)) {
    const fallback = (["bwrap", "docker"] as SandboxProviderId[]).find((p) => context.available!.has(p) && PROVIDER_ISOLATION[p] >= Math.min(PROVIDER_ISOLATION[provider], 1));
    if (fallback) { fallbackFrom = provider; provider = fallback; }
  }

  return {
    provider,
    network,
    resources,
    providerOptions: ephemeralImageOptions(provider, { ...(instance.providers?.[provider] ?? {}), ...(agent.providers?.[provider] ?? {}) }, cascade),
    denied,
    isolation,
    lifecycle,
    ...(volumes ? { volumes } : {}),
    ...(fallbackFrom ? { fallback: { from: fallbackFrom, reason: "unavailable" as const } } : {}),
    ...(hostComputer ? { computer: hostComputer } : {}),
    ...cascadeEgress(cascade),
  };
}

/**
 * The provider of the agent's default computer when the task or mission asks for
 * `computer: "ephemeral"` and names no provider at any level, and that computer is a remote one
 * (Daytona, E2B); undefined otherwise.
 */
function ephemeralDefaultKind(cascade: SandboxCascade, ctx: ComputerContext | undefined): RemoteSandboxProvider | undefined {
  if (!ctx?.defaultComputer) return undefined;
  const levels = [cascade.task, cascade.mission];
  if (!levels.some((l) => l?.computer === EPHEMERAL_COMPUTER)) return undefined;
  if ([...levels, cascade.agent, cascade.instance].some((l) => l?.provider && !LOCAL_PROVIDERS.has(l.provider))) return undefined;
  if (levels.some((l) => l?.provider)) return undefined;
  const c = ctx.computers.find((x) => x.id === ctx.defaultComputer);
  return c && isRemoteComputer(c) ? c.kind as RemoteSandboxProvider : undefined;
}

/** True when `requested` is a stricter network than `have` (or an allowlist `have` does not cover). */
function stricterNetwork(requested: SandboxNetwork, have: SandboxNetwork): boolean {
  if (NETWORK_STRICTNESS[requested.mode] > NETWORK_STRICTNESS[have.mode]) return true;
  if (requested.mode === "allowlist" && have.mode === "allowlist") {
    const want = new Set(requested.allow ?? []);
    return (have.allow ?? []).some((d) => !want.has(d));
  }
  return false;
}

/**
 * Which computer a run uses (precedence in computers.ts): none when the task or mission asks for
 * an ephemeral sandbox, one it names (if the agent may use it), else the agent's default, else the
 * first of its engine profile's preferred computers the agent may use.
 */
export function computerSelection(cascade: SandboxCascade, ctx: ComputerContext | undefined): { computer?: ComputerConfig; denied?: EffectiveSandbox["denied"][number] } {
  if (!ctx) return {};
  const find = (id: string): ComputerConfig | undefined => id === HOST_COMPUTER_ID ? { id: HOST_COMPUTER_ID, name: "This server", kind: "host" } : ctx.computers.find((c) => c.id === id);
  for (const level of ["task", "mission"] as const) {
    const s = cascade[level];
    if (!s) continue;
    if (s.computer === EPHEMERAL_COMPUTER || s.provider || s.isolation === "fresh") return {};
    if (s.computer) {
      const c = find(s.computer);
      if (c && ctx.allowed.includes(c.id)) return { computer: c };
      // not one of the agent's computers: its default applies
      const fallback = ctx.defaultComputer ? find(ctx.defaultComputer) : undefined;
      return { ...(fallback ? { computer: fallback } : {}), denied: { level, field: "computer", requested: s.computer, applied: fallback?.id ?? HOST_COMPUTER_ID } };
    }
  }
  if (ctx.defaultComputer) return { computer: find(ctx.defaultComputer) };
  // the engine profile's preferred computers (the first the agent may use)
  for (const id of ctx.preferred ?? []) {
    const c = find(id);
    if (c && ctx.allowed.includes(c.id)) return { computer: c };
  }
  return {};
}

/**
 * The sandbox of a run on a remote computer: its provider, image and network, the volumes it
 * attaches. Undefined when it cannot be used here (the provider has no key on this server) or a
 * task/mission asked for a stricter network than the computer has: the cascade applies then.
 */
function remoteComputerSandbox(
  computer: ComputerConfig,
  cascade: SandboxCascade,
  context: { available?: ReadonlySet<SandboxProviderId> },
): EffectiveSandbox | undefined {
  const provider = computer.kind as RemoteSandboxProvider;
  if (context.available && !context.available.has(provider)) return undefined;
  const instance = cascade.instance ?? {};
  const agent = cascade.agent ?? {};
  // a computer may serve several agents: its own rule, else the instance default (never one agent's).
  // An SSH machine's network is its own (Polpo cannot restrict it): "unrestricted", so a task or
  // mission asking for any rule gets an ephemeral sandbox that enforces it instead
  const network: SandboxNetwork = computer.kind === "ssh" ? { mode: "unrestricted" } : computer.network ?? instance.network ?? { mode: "open" };
  for (const level of ["mission", "task"] as const) {
    const requested = cascade[level]?.network;
    if (requested && stricterNetwork(requested, network)) return undefined;
  }
  const denied: EffectiveSandbox["denied"] = [];
  for (const level of ["mission", "task"] as const) {
    const r = cascade[level]?.resources;
    for (const key of ["cpus", "memoryMb", "diskMb"] as const) {
      if (r?.[key] !== undefined && r[key] !== computer.resources?.[key]) denied.push({ level, field: `resources.${key}`, requested: r[key], applied: computer.resources?.[key] ?? "the computer's size" });
    }
  }
  const providerOptions: Record<string, unknown> = { ...(instance.providers?.[provider] ?? {}) };
  if (computer.image) { providerOptions.image = computer.image; delete providerOptions.snapshot; }
  if (computer.snapshot) { providerOptions.snapshot = computer.snapshot; delete providerOptions.image; }
  if (computer.template) providerOptions.template = computer.template;
  // a registry image: the provider name of its version for this computer's kind (and Daytona service)
  if (computer.imageRef) {
    const target = computerImageTarget(computer.kind, daytonaApiVersion(instance.providers?.daytona as Record<string, unknown> | undefined));
    const name = resolveComputerImageRef(computer.imageRef, target);
    if (target && name) {
      const field = computerImageField(target);
      if (field !== "template") { delete providerOptions.image; delete providerOptions.snapshot; }
      providerOptions[field] = name;
    }
  }
  const runtime = resolveRuntimeLevels(cascade);
  const timeoutMin = cascade.task?.resources?.timeoutMin ?? cascade.mission?.resources?.timeoutMin ?? agent.resources?.timeoutMin ?? instance.resources?.timeoutMin;
  const scope = cascadeEgress(cascade).egressScope;
  return {
    provider,
    network,
    resources: { ...(computer.resources ?? {}), ...(timeoutMin ? { timeoutMin } : {}) },
    providerOptions,
    denied,
    isolation: "reuse",
    lifecycle: effectiveLifecycle(undefined),
    ...(computer.volumes ? { volumes: computer.volumes } : runtime?.volumes ? { volumes: runtime.volumes } : {}),
    computer,
    // a computer goes out through its own egress: only the scope applies
    ...(scope ? { egressScope: scope } : {}),
  };
}

// ── Storage mounts (provided by the storage feature, applied by the workspace) ─────────

/** A bucket (or part of it) to show as a directory inside a workspace. */
export interface StorageMountSpec {
  /** Storage entry name. */
  name: string;
  /** Where the agent sees it (default /mnt/storage/<name>). */
  path: string;
  readOnly: boolean;
  /** Mounted on the host (local, bwrap, docker bind it in). */
  hostPath?: string;
  /**
   * For remote sandboxes: mount inside the sandbox with FUSE. Credentials are the dedicated,
   * limited "sandbox credentials" of the storage entry; a bucket without them is not mounted
   * remotely.
   */
  remote?: {
    driver: "rclone" | "mountpoint-s3";
    endpoint?: string;
    region?: string;
    bucket: string;
    prefix?: string;
    pathStyle?: boolean;
    credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  };
}

export interface StorageMountOptions {
  /**
   * How long remote mounts must work (the task's timeout): the lifetime of temporary keys, for
   * entries that mint them. Default 2 hours, at most 12.
   */
  ttlSeconds?: number;
}

/** Object in the volume's prefix holding its revision (bumped by every hydrated write-back). */
export const VOLUME_REVISION_OBJECT = ".polpo-volume.json";

/**
 * A selected volume resolved by the host (open Polpo's ResolvedSandboxVolumeAttachment): where it
 * appears, how it gets there, and — for remote sandboxes — the limited keys to reach its bucket.
 */
export interface ResolvedSandboxVolume {
  name: string;
  /** "local": a folder of this server (never attached to remote VMs); "bucket": S3/R2. */
  kind?: "local" | "bucket";
  strategy: SandboxVolumeStrategy;
  /** Where the run sees it: /volumes/<name> in remote VMs, the host mount directory on this machine. */
  mountPath: string;
  access: SandboxVolumeAccess;
  writeBack?: SandboxVolumeWriteBack;
  /** Mount driver for "mounted" volumes. */
  driver: "rclone" | "mountpoint-s3";
  /** The bucket mounted on this machine (local sandboxes bind it at mountPath). */
  hostPath?: string;
  /**
   * Remote sandboxes: the same folder as this server's Files show it (<polpoDir>/mounts/<slug>, with
   * the grant's prefix), mounted or browsed directly. A file a remote run registers under mountPath
   * is opened there, without a copy.
   */
  hostRoot?: string;
  /** Remote sandboxes: the bucket (prefix) and keys; absent when the entry has no sandbox keys. */
  remote?: {
    endpoint?: string;
    region?: string;
    bucket: string;
    prefix?: string;
    pathStyle?: boolean;
    credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  };
}

/** What a workspace asks the storage feature: the mounts this agent may see. */
export interface StorageMountProvider {
  /**
   * The volumes a run selected, checked against the agent's grants and narrowed by them; throws
   * SandboxVolumeGrantError for a name that is not a volume granted to the agent.
   */
  volumesFor(agentName: string | undefined, selections: SandboxVolumeSelection[], target: "host" | "remote", options?: StorageMountOptions): Promise<ResolvedSandboxVolume[]>;
  mountsFor(agentName: string | undefined, target: "host" | "remote", options?: StorageMountOptions): Promise<StorageMountSpec[]>;
}


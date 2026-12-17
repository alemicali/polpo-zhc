/**
 * A computer's live view and take control (src/sandbox/desktop.ts, computer-control.ts on the
 * server): who holds its desktop, agents' requests for a person, and a viewer's access (never a
 * VNC password: the server answers the VM's VNC authentication itself).
 */

/** Who holds a computer's desktop: the agent (default; people watch view-only) or a person. */
export type ComputerControlHolder = "agent" | "person";

export type ComputerTakeoverStatus = "pending" | "in_control" | "released" | "timeout" | "cancelled";

/**
 * soft: optional help (when nobody takes over in time the agent goes on without it); hard: blocking
 * (a CAPTCHA, a phone or app verification, a login wall): when nobody takes over in time its task is
 * paused and the request stays open until a person completes it (which resumes the task).
 */
export type ComputerTakeoverLevel = "soft" | "hard";

/** An agent's request for a person to take control (request_computer_takeover: a login, 2FA, a CAPTCHA). */
export interface ComputerTakeoverRequest {
  id: string;
  computerId: string;
  agent: string;
  reason: string;
  url?: string;
  whatToDo?: string;
  createdAt: string;
  /** When the agent stops waiting (hard, in a task: when its task pauses). */
  expiresAt: string;
  status: ComputerTakeoverStatus;
  /** Absent: soft. */
  level?: ComputerTakeoverLevel;
  /** A hard request nobody took in time: its task is paused, the request stays open (never expires). */
  parkedAt?: string;
  taskId?: string;
  runId?: string;
  sessionId?: string;
  takenBy?: string;
  takenAt?: string;
  endedAt?: string;
  /** The person's note to the agent when giving control back. */
  note?: string;
}

export interface ComputerControl {
  computerId: string;
  holder: ComputerControlHolder;
  /** The person holding it (member email, or "someone" without member sign-in). */
  person?: string;
  since?: string;
  lastNote?: string;
  lastReleasedAt?: string;
  /** Open requests first, then the recent ones. */
  requests: ComputerTakeoverRequest[];
  open: ComputerTakeoverRequest[];
}

export type ComputerDesktopState = "running" | "stopped" | "machine-off" | "unsupported";

export interface ComputerDesktopStatus {
  computerId: string;
  state: ComputerDesktopState;
  /** The X display headed browsers open on (":99"). */
  display: string;
  /** Its screen, "WIDTHxHEIGHT": the running display's, else the computer's desktop.size (default "1280x800"). */
  size?: string;
  processes?: {
    display: boolean; wm: boolean; vnc: boolean; ws: boolean; installed: boolean;
    /** The desktop session: XFCE, or openbox when XFCE could not be installed. */
    session?: "xfce" | "openbox";
    /** The running display's size. */
    size?: string;
  };
  note?: string;
  error?: string;
  startedAt?: string;
}

/** GET /computers/:id/desktop (and the start, stop, takeover and release answers). */
export interface ComputerDesktopView {
  desktop: ComputerDesktopStatus;
  control: ComputerControl;
  /**
   * viewer=1 (and start/takeover/release), while the live view runs: this person's role (control
   * only while they hold the computer: the server lets their input through, decided per message)
   * and the WebSocket path for noVNC (security type None: no password ever reaches the browser).
   */
  viewer?: { mode: "control" | "view"; path: string };
}

/** The computer:takeover event. */
export interface ComputerTakeoverEvent {
  id: string;
  action: "requested" | "taken" | "released" | "timeout" | "cancelled" | "desktop-started" | "desktop-stopped";
  holder: ComputerControlHolder;
  person?: string;
  requestId?: string;
  agent?: string;
  reason?: string;
  url?: string;
  note?: string;
  taskId?: string;
  sessionId?: string;
}

/**
 * What runs on a computer now: POST /computers/:id/stop and /restart refuse with 409
 * COMPUTER_BUSY and this in the error's details.busy, unless { force: true }.
 */
export interface ComputerBusy {
  /** Task runs in progress on it (assigned or in_progress tasks whose running run is on it). */
  tasks: Array<{ taskId: string; title: string; status: string; runId: string; agent?: string }>;
  /** Live agent harness sessions on it (tasks and chats). */
  sessions: Array<{ key: string; sessionId?: string; agent: string; harness: string; scope: "task" | "chat"; state: string; taskId?: string; chatSessionId?: string }>;
}

/**
 * A computer whose machine cannot start any more (e.g. a Daytona v2 snapshot that failed its
 * integrity check): status "error" until it is recovered (POST /computers/:id/recover) or reset.
 */
export interface ComputerBroken {
  at: string;
  reason: string;
  snapshotId?: string;
  snapshotName?: string;
}

/** POST /computers/:id/{start,stop,restart,reset,recover}: the computer (stop: 202 at once, status "stopping"). */
export interface ComputerControlResult {
  id: string;
  name?: string;
  kind: string;
  status: string;
  lastError?: string;
  notice?: string;
  /** reset: the wipe is done, the new machine comes on its next use. */
  note?: string;
  /** Its machine cannot start any more: recover it. */
  broken?: ComputerBroken;
  /** recover: done, what it lost and kept, and the tasks paused because it broke that were resumed. */
  recovered?: boolean;
  effect?: string;
  resumedTasks?: string[];
  [key: string]: unknown;
}

// ── Disk and commands: without SSH (GET /computers/:id/disk, POST /disk/clean, POST /exec) ──

/** What POST /computers/:id/disk/clean may remove (all of them when none is named). */
export type ComputerDiskCleanTarget = "polpo-temp" | "browser-cache" | "apt-cache" | "tmp-older-than-1d";

/** One filesystem of the disk report (df). */
export interface ComputerDiskFilesystem {
  /** Asked for: "/" or "/tmp". */
  path: string;
  filesystem: string;
  mount: string;
  sizeBytes: number;
  usedBytes: number;
  availBytes: number;
  usedPercent: number;
}

/** GET /computers/:id/disk: what fills a remote computer's disk (never starts it unless start). */
export interface ComputerDiskReport {
  computerId: string;
  remoteId: string;
  at: string;
  filesystems: ComputerDiskFilesystem[];
  /** The biggest directories on the root filesystem, biggest first. */
  top: Array<{ path: string; bytes: number }>;
  /** Files deleted but still held open (their space returns when the process closes them). */
  deletedOpen: Array<{ pid: number; command: string; path: string; bytes: number }>;
  /** Polpo's files in /tmp (transfer tarballs, markers). */
  polpoTemp: Array<{ path: string; bytes: number; modifiedAt: string }>;
  /** What each clean target would remove now. */
  reclaimable: Record<ComputerDiskCleanTarget, { files: number; bytes: number }>;
}

/** POST /computers/:id/disk/clean. */
export interface ComputerDiskCleanResult {
  computerId: string;
  remoteId: string;
  at: string;
  targets: ComputerDiskCleanTarget[];
  /** Space that came back on /. */
  freedBytes: number;
  removed: Partial<Record<ComputerDiskCleanTarget, { files: number; bytes: number }>>;
  before?: ComputerDiskFilesystem;
  after?: ComputerDiskFilesystem;
}

/** POST /computers/:id/exec (admins). */
export interface ComputerExecResult {
  computerId: string;
  remoteId: string;
  /** 124 when it timed out. */
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  /** 64 KB each at most (truncated says when cut; bytes is the full size). */
  stdout: string;
  stderr: string;
  truncated: { stdout: boolean; stderr: boolean };
  bytes: { stdout: number; stderr: number };
}

/**
 * What a computer runs now against its cap (settings.computers[].maxConcurrentRuns): task runs
 * plus live agent harness sessions (chats), across all its agents. `max` absent: no cap.
 */
export interface ComputerConcurrency {
  running: number;
  max?: number;
  /** Per agent, busiest first. */
  agents: Array<{ name: string; running: number }>;
  /** running >= max: new tasks for it wait in the queue. */
  full: boolean;
}

/**
 * kind "ssh": an always-on machine of your own reached over SSH. keyRef names the vault entry
 * holding the private key (credential privateKey); the key never leaves the server.
 */
export interface ComputerConnection {
  host: string;
  /** Default 22. */
  port?: number;
  /** Default "root". */
  user?: string;
  keyRef: { owner: string; service: string };
  /** Pinned host key: a known_hosts line, "type base64" or "SHA256:…" (absent: the first key seen is remembered). */
  hostKey?: string;
}

/** GET /computers (and /computers/:id): a computer with its live status, its agents and what runs on it. Status "unreachable": an SSH machine that does not answer. */
export interface ComputerSummary {
  id: string;
  name: string;
  kind: "host" | "daytona" | "e2b" | "ssh";
  /** kind "ssh": how the server reaches the machine (never the key itself, only its vault entry). */
  connection?: ComputerConnection;
  status: string;
  description?: string;
  builtin?: boolean;
  /** Most task runs and live harness sessions at once on it, all agents (absent: no cap). */
  maxConcurrentRuns?: number;
  concurrency: ComputerConcurrency;
  agents: Array<{ name: string; isDefault: boolean }>;
  lastUsedAt?: string;
  uptimeMinutes?: number;
  lastError?: string;
  /** Its machine cannot start any more (status "error"): recover it (recoverComputer) or reset it. */
  broken?: ComputerBroken;
  /** Egress proxy name (settings.egressProxies). */
  egress?: string;
  /** Remote computers with an egress: "browser" (default) or "full" (all its traffic through the proxy). */
  egressMode?: ComputerEgressMode;
  /** Remote computers with an egress: what happens while the proxy does not answer (absent: the settings' / mode's default). */
  egressFailurePolicy?: ComputerEgressFailurePolicy;
  /**
   * Remote computers in full mode: destinations that go out directly from the provider's address,
   * not through the proxy (hostnames or "*.domain" suffixes, at most 50; kept but unused in browser mode).
   */
  egressDirect?: string[];
  /** Remote computers with an egress: mode, policy in effect, last state seen, exit address. */
  egressStatus?: ComputerEgressSummary;
  /** Remote computers: false = its sign-ins are not kept across a recreation (absent: kept). */
  persistLogins?: boolean;
  /** Remote computers: its sign-ins kept across a recreation and the copy kept now. */
  logins?: ComputerLogins;
  [key: string]: unknown;
}

/**
 * GET /computers/:id/logins: a remote computer's sign-ins kept across a recreation (persistLogins):
 * the encrypted copy of its CLI accounts' config directories and browser profiles' sign-in files the
 * server keeps and puts back on a machine recreated from its image. Never the contents.
 */
export interface ComputerLogins {
  enabled: boolean;
  /** When the copy kept now was taken (absent: none yet). */
  at?: string;
  bytes?: number;
  entries?: number;
  /** "essential": IndexedDB / Session Storage left out to stay under the size cap. */
  tier?: "full" | "essential";
  sources?: string[];
  profiles?: string[];
  restoredAt?: string;
  lastError?: string;
  lastErrorAt?: string;
  note?: string;
}

/** What goes out through a remote computer's egress proxy: only the browser, or all its traffic. */
export type ComputerEgressMode = "browser" | "full";
/** While the proxy does not answer: nothing goes out, out directly, or blocked with its tasks paused. */
export type ComputerEgressFailurePolicy = "block" | "direct" | "pause";
/** Where a computer's egress is: active (through the proxy), blocked, direct-fallback, paused, off. */
export type ComputerEgressState = "active" | "blocked" | "direct-fallback" | "paused" | "off";

/** A remote computer's egress in its view (the last check, no command run). */
export interface ComputerEgressSummary {
  proxy: string;
  mode: ComputerEgressMode;
  failurePolicy: ComputerEgressFailurePolicy;
  /** Absent: not checked by the server yet. */
  state?: ComputerEgressState;
  exitIp?: string;
  /** Full mode: the destinations that go out directly (egressDirect). */
  direct?: string[];
  checkedAt?: string;
  error?: string;
}

/** GET /computers/:id/egress: what its VM sees now (a stopped computer is not started). */
export interface ComputerEgressStatus {
  computerId: string;
  proxy?: string;
  /** null: the computer has no egress. */
  egress?: null;
  tailnet?: "up" | "down" | "starting" | "off" | "unknown" | null;
  node?: string;
  tailnetIp?: string;
  path?: "direct" | "derp" | "unknown";
  relay?: string;
  proxyReachable?: boolean;
  /** Where its traffic (or its browser) goes out now, in words. */
  effective?: string;
  machine?: string;
  mode?: ComputerEgressMode;
  failurePolicy?: ComputerEgressFailurePolicy;
  tunnel?: {
    mode: ComputerEgressMode; failurePolicy: ComputerEgressFailurePolicy; state: ComputerEgressState;
    exitIp?: string; directIp?: string; verifiedAt?: string; checkedAt: string; error?: string;
    /** How the tailnet's own traffic stays direct in the VM: net_cls cgroup, or the network user's uid (E2B). */
    exemption?: "cgroup" | "uid";
    /** egressDirect: the names, how many of their addresses go out directly now, the names that did not resolve. */
    direct?: { domains: string[]; addresses: number; unresolved?: string[]; error?: string };
  };
  checkedAt?: string;
  error?: string;
  note?: string;
}

/** PATCH /computers/:id: the fields to change (null clears one, e.g. maxConcurrentRuns: null = no cap). */
export interface ComputerUpdate {
  name?: string;
  description?: string | null;
  maxConcurrentRuns?: number | null;
  egress?: string | null;
  egressMode?: ComputerEgressMode | null;
  egressFailurePolicy?: ComputerEgressFailurePolicy | null;
  /** Full mode: destinations that go out directly (replaces the list; null or []: none). */
  egressDirect?: string[] | null;
  /** false: its sign-ins are not kept across a recreation (the copy kept is deleted); null: back to the default (kept). */
  persistLogins?: boolean | null;
  /** SSH machines: replaces the whole connection. */
  connection?: ComputerConnection;
  [key: string]: unknown;
}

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

/** A machine's size: vCPUs, MB. */
export interface ComputerResources { cpus?: number; memoryMb?: number; diskMb?: number }

/** One size a Daytona v2 computer is set to that its machine does not have. */
export interface ComputerResourceChange { resource: "cpus" | "memory" | "disk"; from: number; to: number; unit: "vCPU" | "GiB" }

/**
 * Daytona v2: the computer is set to a size its machine does not have. Daytona v2 cannot resize a
 * machine made from a snapshot (every wake from hibernation and every rotation), so only a reset
 * applies it (a new machine: its disk is lost).
 */
export interface ComputerPendingResources {
  /** What a new machine (after a reset) gets. */
  configured: Required<ComputerResources>;
  /** What its machine (and the snapshots it wakes from) has. */
  machine: ComputerResources;
  changes: ComputerResourceChange[];
  /** Some size is smaller than now. */
  shrink: boolean;
  message: string;
}

/** POST /computers/:id/{start,stop,restart,reset}: the computer (stop: 202 at once, status "stopping"). */
export interface ComputerControlResult {
  id: string;
  name?: string;
  kind: string;
  status: string;
  lastError?: string;
  notice?: string;
  /** reset: the wipe is done, the new machine comes on its next use. PATCH: fields that apply to a new machine only. */
  note?: string;
  /** Daytona v2: the size its machine has, as the provider reports it. */
  machineResources?: ComputerResources;
  /** Daytona v2: set to a size its machine does not have (only a reset applies it). */
  pendingResources?: ComputerPendingResources;
  [key: string]: unknown;
}

/** GET /computers/:id: one computer with its live status. */
export interface ComputerView extends ComputerControlResult {
  resources?: ComputerResources;
  /** Daytona: "v2" for Linux VMs that hibernate. */
  providerApi?: "v0" | "v2";
}

/** PATCH /computers/:id: the computer, a note (fields that apply to a new machine) and a warning (Daytona v2: a size only a reset applies; a registry image not built). */
export interface ComputerUpdateResult extends ComputerView {
  warning?: string;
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

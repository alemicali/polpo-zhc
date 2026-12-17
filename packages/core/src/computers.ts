/**
 * Computers: a persistent machine an agent works on (settings.computers in polpo.json).
 *
 * A sandbox is per run (created, reused for a while, deleted); a computer stays: the same remote
 * VM every time, found again by its provider label, started when it is stopped, stopped (never
 * deleted) when nobody used it for a while, its working directory kept between runs. "host" is
 * the implicit computer every agent has: this server, with the sandbox cascade as before.
 *
 * Which machine a run uses (resolveSandbox applies it, see computerSelection):
 *   1. A task or mission that asks for an ephemeral sandbox gets one: `sandbox.computer:
 *      "ephemeral"`, an explicit `sandbox.provider`, or `sandbox.isolation: "fresh"`.
 *   2. A task or mission may name one of the agent's computers (`sandbox.computer: "<id>"`).
 *   3. Otherwise the agent's defaultComputer, for its chats and its tasks alike.
 *   4. Otherwise the first of the run's engine profile's preferred computers the agent may use.
 *   5. None (or "host"): the sandbox cascade instance → agent → mission → task, as before.
 * A computer's network is fixed when it is created: a task or mission asking for a stricter
 * network than the computer has gets an ephemeral sandbox with that network instead.
 */
import type { SandboxNetwork, SandboxResources, SandboxSettings, SandboxVolumeSelection } from "./sandbox.js";
import { normalizeSandboxSettings } from "./sandbox-settings.js";
import { EGRESS_FAILURE_POLICIES, EGRESS_MODES, isEgressFailurePolicy, parseEgressDirect, remoteEgressProblem, type EgressFailurePolicy, type EgressMode } from "./tailnet.js";
import { normalizeVaultRef, type VaultRef } from "./vault-ref.js";

export * from "./tailnet.js";

/**
 * "host": this server. "daytona", "e2b": a machine Polpo creates at that provider. "ssh": an
 * always-on Linux machine of your own (a VPS, a cloud VM such as OVH Public Cloud, a box at home)
 * that Polpo reaches over SSH (settings.computers[].connection): nothing is created, stopped or
 * deleted on it.
 */
export type ComputerKind = "host" | "daytona" | "e2b" | "ssh";
export const COMPUTER_KINDS: readonly ComputerKind[] = ["host", "daytona", "e2b", "ssh"];
/** The kinds whose machine is not this server. */
export type RemoteComputerKind = "daytona" | "e2b" | "ssh";
export const REMOTE_COMPUTER_KINDS: readonly RemoteComputerKind[] = ["daytona", "e2b", "ssh"];

/**
 * Live state. Daytona containers stop (disk kept) and archive after a while stopped (disk moved
 * to object storage: slower to start, not billed); E2B and Daytona VM-class sandboxes pause
 * (memory kept). Daytona v2 computers hibernate: their VM is saved as a memory and disk snapshot
 * and deleted ("hibernated"); the next use makes a VM from the snapshot (a few seconds).
 * "missing": not created yet (it is created on first use or on start).
 * "deleted": it had a machine, but the provider has neither it nor (Daytona v2) a snapshot to wake
 *   from: it was deleted outside Polpo (the provider's dashboard, API, or its own clean-up). Its
 *   next use or start makes a new machine from the image (its files are lost); or remove it.
 * "unknown": the provider cannot be asked (no API key).
 * "unreachable": an SSH machine (kind "ssh") that does not answer over SSH now (down, the
 *   network, a key or host key it refuses: lastError says which). It is always on: Polpo never
 *   starts or stops it, it checks it again on its next use.
 */
export type ComputerStatus =
  | "running" | "stopped" | "paused" | "hibernated" | "archived" | "creating" | "starting" | "stopping" | "error" | "missing" | "deleted" | "unknown" | "unreachable";

/**
 * A computer whose machine cannot start any more (e.g. a Daytona v2 snapshot that failed its
 * integrity check): status "error" with this record until it is recovered (recreated from its
 * image) or reset. Its runs fail at once with computerBrokenMessage, and their tasks are paused
 * (no retry spent) until it is recovered.
 */
export interface ComputerBroken {
  /** When it broke (ISO). */
  at: string;
  /** What the provider said, in a line. */
  reason: string;
  /** Daytona v2: the snapshot that cannot be restored (discarded by the recovery). */
  snapshotId?: string;
  snapshotName?: string;
}

/** What a run on a broken computer fails with (and what computerBrokenOf reads back). */
export function computerBrokenMessage(id: string, reason: string): string {
  return `Computer "${id}" is broken: ${reason.replace(/\.\s*$/, "")}. Recover it by recreating its machine from its image `
    + `(Computers → ${id} → Recreate from image, or POST /computers/${id}/recover with confirm: true): its local disk and memory state are lost, its volumes are kept`;
}

/** The broken computer a failed run's output names (computerBrokenMessage), if any. */
export function computerBrokenOf(text: string | undefined): { id: string; reason: string } | undefined {
  const m = /Computer "([^"]+)" is broken: ([\s\S]*?)\. Recover it by recreating/.exec(text ?? "");
  return m ? { id: m[1]!, reason: m[2]!.trim() } : undefined;
}

/**
 * Whether a provider's error says a saved machine state can never be restored (Daytona v2: "the
 * saved sandbox state failed its integrity check and cannot be restored"): retrying cannot help.
 */
export function isUnrestorableSnapshotError(message: string | undefined): boolean {
  return /integrity check|cannot be restored|could not be restored|snapshot[^.]*corrupt/i.test(message ?? "");
}

export interface ComputerLifecycle {
  /** Stop (Daytona v0 container), pause (E2B, Daytona v0 VM) or hibernate (Daytona v2: snapshot, VM deleted) after this many minutes without use. Default 15. */
  idleStopMinutes?: number;
  /** Daytona v0: archive after this many days stopped (disk kept in object storage, not billed). Default: Daytona's (7). Ignored on v2. */
  autoArchiveDays?: number;
}

export interface ComputerConfig {
  /** Slug: lowercase letters, digits and -, e.g. "nina". "host" is reserved (this server). */
  id: string;
  /** Display name. */
  name: string;
  kind: ComputerKind;
  description?: string;
  /** Daytona: a Docker image (sized by `resources`); otherwise the instance's snapshot. */
  image?: string;
  /** Daytona snapshot (its size and class — container or linux-vm — come with it). */
  snapshot?: string;
  /** E2B template. */
  template?: string;
  /**
   * A computer image from the registry (.polpo/computer-images): its id and a published version
   * ("1.2.0"; absent: the image's production version, "latest published"). It resolves to the
   * provider name of that version for the computer's kind (Daytona v2 → image, Daytona v0 →
   * snapshot, E2B → template); not combined with image / snapshot / template. Applies to a new machine.
   */
  imageRef?: ComputerImageRef;
  /** CPU, memory, disk (Daytona with an image; E2B and snapshots have a fixed size). */
  resources?: Pick<SandboxResources, "cpus" | "memoryMb" | "diskMb">;
  lifecycle?: ComputerLifecycle;
  /** Network rule, fixed when the remote machine is created (default: the agent's/instance's). */
  network?: SandboxNetwork;
  /**
   * Egress proxy name (settings.egressProxies): the browser of agents on this computer goes out
   * through it. A remote computer (Daytona, E2B) reaches it through Tailscale inside its VM: that
   * needs settings.tailscale and a SOCKS5 proxy on a tailnet address (computerEgressProblem).
   */
  egress?: string;
  /**
   * What goes out through `egress` (remote computers with an egress only): "browser" (default)
   * only its agents' browsers; "full" all the machine's traffic (harnesses, shell, git, npm,
   * scripts, the browser), transparently through a TUN device and tun2socks in its VM.
   */
  egressMode?: EgressMode;
  /**
   * While the proxy does not answer (remote computers with an egress only): "block" (nothing goes
   * out until it answers again), "direct" (out from the provider's address meanwhile) or "pause"
   * (block, and its tasks are paused until it answers again). Absent: settings.egressFailurePolicy,
   * else "block" in full mode and "direct" in browser mode.
   */
  egressFailurePolicy?: EgressFailurePolicy;
  /**
   * Destinations that go out DIRECTLY from the provider's address even in egressMode "full"
   * (remote computers with an egress only; kept but unused in browser mode): hostnames
   * ("sitoinchat.it") or domain suffixes ("*.sitoinchat.it"), at most EGRESS_DIRECT_MAX. The VM
   * resolves them and routes their addresses outside the tunnel, also while the proxy is down and
   * the machine is blocked; they are left out of the proxy variables too (NO_PROXY).
   */
  egressDirect?: string[];
  /** Volumes attached to runs on this computer (names granted to the agent on their storage entry). */
  volumes?: SandboxVolumeSelection[];
  /** Its desktop (remote computers): the screen the live view shows and headed browsers open on. */
  desktop?: ComputerDesktopConfig;
  /**
   * SSH through the tailnet (remote computers; off by default): Tailscale SSH is turned on in its
   * VM so the owner can `ssh <user>@<node>` from his tailnet devices. No public port, no key kept
   * by Polpo: who may connect is the tailnet policy's "ssh" rules (`allowed` is what they should
   * name). Needs settings.tailscale.
   */
  ssh?: ComputerSshConfig;
  /**
   * Most task runs and live agent harness sessions at once on this computer, across all its agents
   * (two agents sharing it share the cap). Absent: no cap (each agent's maxConcurrency only). The
   * scheduler starts a task only when its agent has a free slot AND the computer it runs on does;
   * an agent with several computers gets the least loaded one with a free slot (computer-capacity.ts).
   */
  maxConcurrentRuns?: number;
  /**
   * How Polpo reaches an SSH machine (kind "ssh" only, required there): its address, the user, the
   * private key (a vault reference, never the key itself) and, optionally, its host key pinned.
   */
  connection?: ComputerConnectionConfig;
  /**
   * Keep its sign-ins across a recreation (remote computers; default on): the server keeps an
   * encrypted copy of the CLI engine accounts' config directories bound to it and of its browser
   * profiles' sign-in files, refreshed while it runs, and puts it back on every new machine made
   * from its image (recover, reset, a VM lost at the provider). false: no copy is kept (an
   * existing one is deleted) and a new machine starts signed out.
   */
  persistLogins?: boolean;
}

/** Whether a computer's sign-ins are kept across a recreation (remote computers, unless persistLogins is false). */
export function computerPersistsLogins(c: Pick<ComputerConfig, "kind" | "persistLogins"> | undefined): boolean {
  // an SSH machine is never recreated by Polpo: nothing to put back, so no copy of its sign-ins
  return isRemoteComputer(c) && c.kind !== "ssh" && c.persistLogins !== false;
}

/**
 * settings.computers[].connection: how Polpo reaches an SSH machine (kind "ssh"). Named
 * `connection` because `ssh` is the Tailscale SSH setting every remote computer has.
 */
export interface ComputerConnectionConfig {
  /** Host name or IP address (no user, no port: they have their own fields). */
  host: string;
  /** SSH port (default 22). */
  port?: number;
  /** The user Polpo logs in as (default "root"). Its home holds the working directory and the tools. */
  user?: string;
  /**
   * The vault entry holding the private key (OpenSSH or PEM, without a passphrase), as a
   * reference { owner, service }: the key stays in the vault and is written to a private file
   * (0600) only while Polpo talks to the machine. Credential names read: privateKey,
   * private_key, sshKey, ssh_key, key (SSH_PRIVATE_KEY_NAMES).
   */
  keyRef: VaultRef;
  /**
   * The machine's host key, pinned: a known_hosts line ("host ssh-ed25519 AAAA…"), the key alone
   * ("ssh-ed25519 AAAA…") or its fingerprint ("SHA256:…", as `ssh-keygen -lf` prints it). Absent:
   * the key seen on the first connection is remembered for this computer (trust on first use) and
   * a different one later is refused.
   */
  hostKey?: string;
}

/** Credential names a private key is read from in its vault entry. */
export const SSH_PRIVATE_KEY_NAMES = ["privateKey", "private_key", "sshKey", "ssh_key", "sshPrivateKey", "ssh_private_key", "key", "secret"];
export const DEFAULT_SSH_PORT = 22;
export const DEFAULT_SSH_USER = "root";
/** An SSH host: a DNS name or an IPv4 / IPv6 address (brackets allowed around IPv6). */
const SSH_HOST_PATTERN = /^(?:\[[0-9a-f:.]+\]|[0-9a-f]*:[0-9a-f:.]+|[a-z0-9_](?:[a-z0-9_-]{0,62})(?:\.[a-z0-9_](?:[a-z0-9_-]{0,62}))*\.?)$/i;
const SSH_USER_PATTERN = /^[a-z_][a-z0-9_.-]{0,31}\$?$/i;
const SSH_KEY_TYPE_PATTERN = /^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$/;

/** A pinned host key: a fingerprint, or the key's type and base64 blob. */
export type SshHostKeyPin = { fingerprint: string } | { type: string; key: string };

/**
 * A hostKey setting as a pin: "SHA256:…" (a fingerprint), "<type> <base64>" or a known_hosts line
 * ("<hosts> <type> <base64> [comment]"); undefined when it is none of these.
 */
export function parseSshHostKey(value: string | undefined): SshHostKeyPin | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  const fp = /^SHA256:([A-Za-z0-9+/]{43})=?$/.exec(v);
  if (fp) return { fingerprint: `SHA256:${fp[1]}` };
  const fields = v.split(/\s+/);
  const at = fields.findIndex((f) => SSH_KEY_TYPE_PATTERN.test(f));
  if (at < 0 || at > 1) return undefined;
  const key = fields[at + 1];
  if (!key || !/^[A-Za-z0-9+/]+={0,2}$/.test(key) || key.length < 40) return undefined;
  return { type: fields[at]!, key };
}

/** Whether a computer is an SSH machine (kind "ssh"). */
export function isSshComputer(c: Pick<ComputerConfig, "kind"> | undefined): c is ComputerConfig & { kind: "ssh"; connection: ComputerConnectionConfig } {
  return c?.kind === "ssh";
}

/** `user@host[:port]` of an SSH machine (what the dashboard shows instead of a provider). */
export function sshAddress(c: Pick<ComputerConfig, "connection"> | undefined): string | undefined {
  const conn = c?.connection;
  if (!conn) return undefined;
  const host = conn.host.includes(":") ? `[${conn.host}]` : conn.host;
  return `${conn.user ?? DEFAULT_SSH_USER}@${host}${(conn.port ?? DEFAULT_SSH_PORT) !== DEFAULT_SSH_PORT ? `:${conn.port}` : ""}`;
}

/** settings.computers[].connection from raw input, or an error naming the field. */
export function parseComputerConnection(raw: unknown, where = "connection"): ComputerConnectionConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ComputerConfigError(`${where} must be an object { host, port?, user?, keyRef: { owner, service }, hostKey? }`);
  }
  const r = raw as Record<string, unknown>;
  let host = typeof r.host === "string" ? r.host.trim() : "";
  if (host.includes("@") || /^[a-z][a-z0-9+.-]*:\/\//i.test(host)) throw new ComputerConfigError(`${where}.host must be a host name or an address only (the user and the port have their own fields)`);
  if (!host || host.length > 253 || !SSH_HOST_PATTERN.test(host)) throw new ComputerConfigError(`${where}.host must be a host name or an IP address, e.g. "203.0.113.10" or "vm.example.com"`);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  let port: number | undefined;
  if (r.port !== undefined && r.port !== null && r.port !== "") {
    const p = typeof r.port === "string" && /^\d+$/.test(r.port.trim()) ? Number(r.port) : r.port;
    if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > 65535) throw new ComputerConfigError(`${where}.port must be a port number from 1 to 65535 (default ${DEFAULT_SSH_PORT})`);
    if (p !== DEFAULT_SSH_PORT) port = p;
  }
  let user: string | undefined;
  if (r.user !== undefined && r.user !== null && r.user !== "") {
    const u = typeof r.user === "string" ? r.user.trim() : "";
    if (!SSH_USER_PATTERN.test(u)) throw new ComputerConfigError(`${where}.user must be a Linux user name, e.g. "root" or "debian" (default "${DEFAULT_SSH_USER}")`);
    if (u !== DEFAULT_SSH_USER) user = u;
  }
  if (typeof r.keyRef === "string" || typeof r.privateKey === "string" || typeof r.key === "string") {
    throw new ComputerConfigError(`${where}.keyRef must be a vault reference { owner, service }, never the key itself: store the private key in an agent's vault and point to that entry`);
  }
  const keyRef = normalizeVaultRef(r.keyRef);
  if (!keyRef) throw new ComputerConfigError(`${where}.keyRef must be a vault reference { owner: <agent>, service: <entry> } (the entry holds the private key)`);
  let hostKey: string | undefined;
  if (r.hostKey !== undefined && r.hostKey !== null && r.hostKey !== "") {
    const h = typeof r.hostKey === "string" ? r.hostKey.trim().split(/\r?\n/)[0]!.trim() : "";
    if (!parseSshHostKey(h)) {
      throw new ComputerConfigError(`${where}.hostKey must be the machine's host key: a known_hosts line, "ssh-ed25519 AAAA…" or a fingerprint "SHA256:…" (ssh-keyscan and ssh-keygen -lf print them)`);
    }
    hostKey = h.slice(0, 4000);
  }
  return { host, ...(port ? { port } : {}), ...(user ? { user } : {}), keyRef, ...(hostKey ? { hostKey } : {}) };
}

/** settings.computers[].ssh: Tailscale SSH on a remote computer. */
export interface ComputerSshConfig {
  enabled: boolean;
  /** Tailnet users (emails), groups (group:x), tags (tag:x) or autogroups allowed to connect: the source of the policy's ssh rule. */
  allowed?: string[];
}

/** A tailnet SSH source: a user email, a group, a tag or an autogroup. */
export const COMPUTER_SSH_SOURCE_PATTERN = /^(?:[^\s@]+@[^\s@]+|(?:group|tag|autogroup):[a-z0-9][a-z0-9.@_-]{0,62})$/i;

/** A computer's registry image: { image: "<registry id>", version?: "1.2.0" } (no version: the production one). */
export interface ComputerImageRef {
  image: string;
  version?: string;
}

/** Where a registry image is built: Daytona v2 (an image), Daytona v0 (a snapshot), E2B (a template). */
export type ComputerImageTarget = "daytona-v2" | "daytona-v0" | "e2b";
export const COMPUTER_IMAGE_TARGETS: readonly ComputerImageTarget[] = ["daytona-v2", "daytona-v0", "e2b"];
/** A registry image id: a slug (part of the provider-side names, which have length limits). */
export const COMPUTER_IMAGE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const IMAGE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** The target a computer's machine is made on: its kind, and for Daytona the service (providers.daytona.api). */
export function computerImageTarget(kind: ComputerKind, daytonaApi: string | undefined): ComputerImageTarget | undefined {
  if (kind === "e2b") return "e2b";
  if (kind === "daytona") return daytonaApi === "v2" ? "daytona-v2" : "daytona-v0";
  return undefined;
}

/** The provider option a target's name goes in: Daytona v2 → image, Daytona v0 → snapshot, E2B → template. */
export function computerImageField(target: ComputerImageTarget): "image" | "snapshot" | "template" {
  return target === "e2b" ? "template" : target === "daytona-v0" ? "snapshot" : "image";
}

/**
 * The registry's resolver (installed by the server, which knows the instance's .polpo): the
 * provider name of a registry image version on a target, or undefined when the image or the
 * version does not exist. Synchronous: it runs while a run's sandbox is resolved.
 */
export type ComputerImageResolver = (ref: ComputerImageRef, target: ComputerImageTarget) => string | undefined;
let imageResolver: ComputerImageResolver | undefined;

export function setComputerImageResolver(resolver: ComputerImageResolver | undefined): void {
  imageResolver = resolver;
}

/** The provider name a computer's registry image resolves to on a target (undefined: none, or no resolver installed). */
export function resolveComputerImageRef(ref: ComputerImageRef | undefined, target: ComputerImageTarget | undefined): string | undefined {
  if (!ref || !target || !imageResolver) return undefined;
  try { return imageResolver(ref, target); } catch { return undefined; }
}

export interface ComputerDesktopConfig {
  /**
   * The screen size, "WIDTHxHEIGHT" (default "1280x800"): the virtual display's (Xvfb) and its
   * agents' Chrome windows. A running display keeps its size until its machine restarts.
   */
  size?: string;
}

/** The desktop's default screen size. */
export const DEFAULT_COMPUTER_DESKTOP_SIZE = "1280x800";
export const COMPUTER_DESKTOP_SIZE_PATTERN = /^(\d{3,4})x(\d{3,4})$/;
/** Smallest and largest desktop: [width, height]. */
export const COMPUTER_DESKTOP_MIN_SIZE: readonly [number, number] = [800, 600];
export const COMPUTER_DESKTOP_MAX_SIZE: readonly [number, number] = [3840, 2160];

/** A desktop size ("1600x900") as [width, height], undefined when it is not one Polpo accepts. */
export function parseDesktopSize(size: string | undefined): [number, number] | undefined {
  const m = COMPUTER_DESKTOP_SIZE_PATTERN.exec(size?.trim() ?? "");
  if (!m) return undefined;
  const w = Number(m[1]), h = Number(m[2]);
  if (w < COMPUTER_DESKTOP_MIN_SIZE[0] || h < COMPUTER_DESKTOP_MIN_SIZE[1] || w > COMPUTER_DESKTOP_MAX_SIZE[0] || h > COMPUTER_DESKTOP_MAX_SIZE[1]) return undefined;
  return [w, h];
}

/** A computer's desktop size ("1280x800" when it sets none). */
export function computerDesktopSize(c: Pick<ComputerConfig, "desktop"> | undefined): string {
  const size = c?.desktop?.size?.trim();
  return size && parseDesktopSize(size) ? size : DEFAULT_COMPUTER_DESKTOP_SIZE;
}

/** The implicit computer every agent has: this server. */
export const HOST_COMPUTER_ID = "host";
/** `sandbox.computer` value with which a task or mission asks for an ephemeral sandbox. */
export const EPHEMERAL_COMPUTER = "ephemeral";
/**
 * The label an ephemeral remote machine (a sandbox made for one task run and deleted at its end)
 * carries at its provider besides polpo-instance: its run id, so a machine whose run is gone is
 * found and deleted (src/sandbox/reaper.ts).
 */
export const EPHEMERAL_RUN_LABEL = "polpo-run";
/** The id an ephemeral machine goes by where a computer id is expected (tailnet node name, status): `eph-<run>`. */
export function ephemeralMachineId(runId: string): string {
  return `eph-${runId.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 12) || "run"}`;
}
export const COMPUTER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const DEFAULT_COMPUTER_IDLE_STOP_MINUTES = 15;
export const MAX_COMPUTER_IDLE_STOP_MINUTES = 24 * 60;
export const MAX_COMPUTER_ARCHIVE_DAYS = 30;
/** Highest settings.computers[].maxConcurrentRuns. */
export const MAX_COMPUTER_CONCURRENT_RUNS = 100;
/** Provider label (Daytona) / metadata (E2B) that finds a computer's machine: `<instance>:<id>`. */
export const COMPUTER_LABEL = "polpo-computer";

export const HOST_COMPUTER: ComputerConfig = Object.freeze({ id: HOST_COMPUTER_ID, name: "This server", kind: "host" }) as ComputerConfig;

export class ComputerConfigError extends Error {
  constructor(message: string) { super(message); this.name = "ComputerConfigError"; }
}

/** Whether a computer's machine is not this server: one at a provider (Daytona, E2B) or an SSH machine. */
export function isRemoteComputer(c: Pick<ComputerConfig, "kind"> | undefined): c is ComputerConfig & { kind: RemoteComputerKind } {
  return c?.kind === "daytona" || c?.kind === "e2b" || c?.kind === "ssh";
}

export function computerIdleStopMinutes(c: Pick<ComputerConfig, "lifecycle">): number {
  return c.lifecycle?.idleStopMinutes ?? DEFAULT_COMPUTER_IDLE_STOP_MINUTES;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * One computer from raw input (config file or API), or an error naming the field. `where`
 * prefixes messages ("settings.computers[2]").
 */
export function parseComputer(raw: unknown, where = "computer"): ComputerConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ComputerConfigError(`${where} must be an object`);
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  if (!id || !COMPUTER_ID_PATTERN.test(id)) throw new ComputerConfigError(`${where}.id must be a slug of lowercase letters, digits and - (up to 40), e.g. "nina"`);
  // "images": the dashboard's Computers → Images page (/computers/images)
  if (id === HOST_COMPUTER_ID || id === EPHEMERAL_COMPUTER || id === "webhooks" || id === "images") throw new ComputerConfigError(`${where}.id "${id}" is reserved`);
  const kind = r.kind;
  if (typeof kind !== "string" || !(COMPUTER_KINDS as string[]).includes(kind)) throw new ComputerConfigError(`${where}.kind must be one of ${COMPUTER_KINDS.join(", ")}`);
  const out: ComputerConfig = { id, name: str(r.name) ?? id, kind: kind as ComputerKind };
  const description = str(r.description);
  if (description) out.description = description.slice(0, 500);
  for (const key of ["image", "snapshot", "template"] as const) {
    if (r[key] === undefined || r[key] === null || r[key] === "") continue;
    const v = str(r[key]);
    if (!v) throw new ComputerConfigError(`${where}.${key} must be a string`);
    out[key] = v;
  }
  if (out.kind !== "daytona" && (out.image || out.snapshot)) throw new ComputerConfigError(`${where}: image and snapshot are Daytona options`);
  if (out.kind !== "e2b" && out.template) throw new ComputerConfigError(`${where}: template is an E2B option`);
  if (out.image && out.snapshot) throw new ComputerConfigError(`${where}: give an image or a snapshot, not both`);
  if (r.imageRef !== undefined && r.imageRef !== null) {
    const ref = r.imageRef as Record<string, unknown>;
    if (typeof ref !== "object" || Array.isArray(ref)) throw new ComputerConfigError(`${where}.imageRef must be { image: "<computer image id>", version?: "1.2.0" | "latest" }`);
    const image = str(ref.image);
    if (!image || !COMPUTER_IMAGE_ID_PATTERN.test(image)) throw new ComputerConfigError(`${where}.imageRef.image must be a computer image id (lowercase letters, digits and -, up to 32)`);
    const version = ref.version === undefined || ref.version === null || ref.version === "" ? undefined : str(ref.version)?.replace(/^v/, "");
    if (version !== undefined && version !== "latest" && !IMAGE_VERSION_PATTERN.test(version)) {
      throw new ComputerConfigError(`${where}.imageRef.version must be a published version (e.g. "1.2.0") or "latest"`);
    }
    if (out.kind === "host") throw new ComputerConfigError(`${where}: a computer on this server ("host") has no image`);
    if (out.image || out.snapshot || out.template) throw new ComputerConfigError(`${where}: give a registry image (imageRef) or an image / snapshot / template by name, not both`);
    out.imageRef = { image, ...(version && version !== "latest" ? { version } : {}) };
  }
  if (r.resources !== undefined && r.resources !== null) {
    if (typeof r.resources !== "object") throw new ComputerConfigError(`${where}.resources must be an object`);
    const res: Record<string, number> = {};
    for (const key of ["cpus", "memoryMb", "diskMb"] as const) {
      const v = (r.resources as Record<string, unknown>)[key];
      if (v === undefined || v === null) continue;
      if (typeof v !== "number" || !(v > 0)) throw new ComputerConfigError(`${where}.resources.${key} must be a positive number`);
      res[key] = v;
    }
    if (Object.keys(res).length) out.resources = res;
  }
  if (r.lifecycle !== undefined && r.lifecycle !== null) {
    if (typeof r.lifecycle !== "object") throw new ComputerConfigError(`${where}.lifecycle must be an object`);
    const l = r.lifecycle as Record<string, unknown>;
    const lifecycle: ComputerLifecycle = {};
    if (l.idleStopMinutes !== undefined && l.idleStopMinutes !== null) {
      const v = l.idleStopMinutes;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_COMPUTER_IDLE_STOP_MINUTES) {
        throw new ComputerConfigError(`${where}.lifecycle.idleStopMinutes must be a whole number of minutes from 1 to ${MAX_COMPUTER_IDLE_STOP_MINUTES}`);
      }
      lifecycle.idleStopMinutes = v;
    }
    if (l.autoArchiveDays !== undefined && l.autoArchiveDays !== null) {
      const v = l.autoArchiveDays;
      if (out.kind !== "daytona") throw new ComputerConfigError(`${where}.lifecycle.autoArchiveDays is a Daytona option`);
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_COMPUTER_ARCHIVE_DAYS) {
        throw new ComputerConfigError(`${where}.lifecycle.autoArchiveDays must be a whole number of days from 1 to ${MAX_COMPUTER_ARCHIVE_DAYS}`);
      }
      lifecycle.autoArchiveDays = v;
    }
    if (Object.keys(lifecycle).length) out.lifecycle = lifecycle;
  }
  if (r.network !== undefined && r.network !== null) {
    const network = normalizeSandboxSettings({ network: r.network })?.network;
    if (!network) throw new ComputerConfigError(`${where}.network must be { mode: "deny" | "allowlist" | "open" | "unrestricted", allow?: [hosts] }`);
    out.network = network;
  }
  if (r.egress !== undefined && r.egress !== null && r.egress !== "") {
    const egress = str(r.egress);
    if (!egress || !/^[A-Za-z0-9_-]+$/.test(egress)) throw new ComputerConfigError(`${where}.egress must be the name of a proxy in settings.egressProxies`);
    out.egress = egress;
  }
  if (r.egressMode !== undefined && r.egressMode !== null && r.egressMode !== "") {
    if (typeof r.egressMode !== "string" || !(EGRESS_MODES as readonly string[]).includes(r.egressMode)) {
      throw new ComputerConfigError(`${where}.egressMode must be "browser" (only the browser goes out through the egress proxy) or "full" (all the machine's traffic)`);
    }
    if (r.egressMode === "full") out.egressMode = "full";
  }
  if (r.egressFailurePolicy !== undefined && r.egressFailurePolicy !== null && r.egressFailurePolicy !== "") {
    if (!isEgressFailurePolicy(r.egressFailurePolicy)) {
      throw new ComputerConfigError(`${where}.egressFailurePolicy must be one of ${EGRESS_FAILURE_POLICIES.join(", ")} (what happens while the egress proxy does not answer)`);
    }
    out.egressFailurePolicy = r.egressFailurePolicy;
  }
  if (r.egressDirect !== undefined && r.egressDirect !== null) {
    const direct = parseEgressDirect(r.egressDirect);
    if (!direct.ok) throw new ComputerConfigError(`${where}.egressDirect ${direct.error}`);
    if (direct.value.length) out.egressDirect = direct.value;
  }
  if (out.egressMode || out.egressFailurePolicy || out.egressDirect) {
    const field = out.egressMode ? "egressMode" : out.egressFailurePolicy ? "egressFailurePolicy" : "egressDirect";
    if (out.kind === "host") {
      throw new ComputerConfigError(`${where}.${field}: a computer on this server ("host") uses its egress proxy only for the browser; egress modes and failure policies are for remote computers (Daytona, E2B)`);
    }
    if (!out.egress) throw new ComputerConfigError(`${where}.${field} needs an egress proxy: set egress to a proxy in settings.egressProxies first`);
  }
  if (r.volumes !== undefined && r.volumes !== null) {
    const volumes = normalizeSandboxSettings({ volumes: r.volumes })?.volumes;
    if (!volumes) throw new ComputerConfigError(`${where}.volumes must be a list of volume names (or { name, access })`);
    out.volumes = volumes;
  }
  if (r.desktop !== undefined && r.desktop !== null) {
    if (typeof r.desktop !== "object" || Array.isArray(r.desktop)) throw new ComputerConfigError(`${where}.desktop must be an object, e.g. { "size": "1600x900" }`);
    const d = r.desktop as Record<string, unknown>;
    const desktop: ComputerDesktopConfig = {};
    if (d.size !== undefined && d.size !== null && d.size !== "") {
      const size = typeof d.size === "string" ? d.size.trim() : "";
      if (!parseDesktopSize(size)) {
        throw new ComputerConfigError(`${where}.desktop.size must be WIDTHxHEIGHT from ${COMPUTER_DESKTOP_MIN_SIZE.join("x")} to ${COMPUTER_DESKTOP_MAX_SIZE.join("x")}, e.g. "1600x900"`);
      }
      desktop.size = size;
    }
    if (Object.keys(desktop).length) out.desktop = desktop;
  }
  if (r.ssh !== undefined && r.ssh !== null) {
    if (typeof r.ssh !== "object" || Array.isArray(r.ssh)) throw new ComputerConfigError(`${where}.ssh must be an object, e.g. { "enabled": true, "allowed": ["you@example.com"] }`);
    const sraw = r.ssh as Record<string, unknown>;
    if (sraw.enabled !== undefined && typeof sraw.enabled !== "boolean") throw new ComputerConfigError(`${where}.ssh.enabled must be true or false`);
    const ssh: ComputerSshConfig = { enabled: sraw.enabled === true };
    if (sraw.allowed !== undefined && sraw.allowed !== null) {
      if (!Array.isArray(sraw.allowed) || sraw.allowed.some((a) => typeof a !== "string" || !COMPUTER_SSH_SOURCE_PATTERN.test(a.trim()))) {
        throw new ComputerConfigError(`${where}.ssh.allowed must be a list of tailnet users (emails), group:<name>, tag:<name> or autogroup:<name>`);
      }
      const allowed = [...new Set((sraw.allowed as string[]).map((a) => a.trim().toLowerCase()))].slice(0, 50);
      if (allowed.length) ssh.allowed = allowed;
    }
    if (out.kind === "host") throw new ComputerConfigError(`${where}: a computer on this server ("host") has no tailnet SSH of its own`);
    if (ssh.enabled || ssh.allowed) out.ssh = ssh;
  }
  if (r.maxConcurrentRuns !== undefined && r.maxConcurrentRuns !== null) {
    const v = r.maxConcurrentRuns;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_COMPUTER_CONCURRENT_RUNS) {
      throw new ComputerConfigError(`${where}.maxConcurrentRuns must be a whole number from 1 to ${MAX_COMPUTER_CONCURRENT_RUNS} (null: no cap)`);
    }
    out.maxConcurrentRuns = v;
  }
  if (r.persistLogins !== undefined && r.persistLogins !== null) {
    if (typeof r.persistLogins !== "boolean") throw new ComputerConfigError(`${where}.persistLogins must be true or false (keep its sign-ins across a recreation; default true)`);
    if (out.kind === "host") throw new ComputerConfigError(`${where}: a computer on this server ("host") is never recreated: persistLogins is for remote computers`);
    if (r.persistLogins === false) out.persistLogins = false;
  }
  if (r.connection !== undefined && r.connection !== null) {
    if (out.kind !== "ssh") throw new ComputerConfigError(`${where}.connection is for SSH machines (kind "ssh")`);
    out.connection = parseComputerConnection(r.connection, `${where}.connection`);
  }
  if (out.kind === "ssh") {
    if (!out.connection) throw new ComputerConfigError(`${where}.connection is required for an SSH machine: { host, port?, user?, keyRef: { owner, service }, hostKey? }`);
    if (out.imageRef) throw new ComputerConfigError(`${where}: an SSH machine has no image (it is your own machine, as it is)`);
    if (out.resources) throw new ComputerConfigError(`${where}: an SSH machine's size is the machine's own (resources are for Daytona and E2B)`);
    if (out.lifecycle) throw new ComputerConfigError(`${where}: an SSH machine is always on: Polpo never stops it, so it has no lifecycle`);
    if (out.network) throw new ComputerConfigError(`${where}: Polpo cannot restrict an SSH machine's network (network is for Daytona and E2B): use the machine's firewall`);
  }
  if (out.kind === "host" && out.desktop) throw new ComputerConfigError(`${where}: a computer on this server ("host") has no desktop of its own`);
  if (out.kind === "host" && (out.resources || out.volumes || out.lifecycle)) {
    throw new ComputerConfigError(`${where}: a computer on this server ("host") has no size, lifecycle or volumes of its own (the agent's sandbox settings apply)`);
  }
  return out;
}

/**
 * Why a computer's egress cannot work with these settings (null: it can, or it has none): the
 * proxy must exist; a remote computer reaches it through Tailscale in its VM (settings.tailscale,
 * a SOCKS5 proxy on a tailnet address, and a network that lets the VM out).
 */
export function computerEgressProblem(
  computer: Pick<ComputerConfig, "id" | "kind" | "egress" | "network">,
  settings: { egressProxies?: Record<string, string>; tailscale?: unknown } | undefined,
): string | null {
  if (!computer.egress) return null;
  const url = settings?.egressProxies?.[computer.egress];
  const proxies = Object.keys(settings?.egressProxies ?? {});
  if (!url) return `There is no egress proxy "${computer.egress}" (settings.egressProxies${proxies.length ? `: ${proxies.join(", ")}` : " is empty"})`;
  if (!isRemoteComputer(computer)) return null;
  const problem = remoteEgressProblem(computer.egress, url, settings);
  if (problem) return `Computer "${computer.id}": ${problem}`;
  if (computer.network?.mode === "deny") {
    return `Computer "${computer.id}" has no network (network.mode "deny"): Tailscale in its VM cannot reach the tailnet, so it cannot go out through "${computer.egress}"`;
  }
  return null;
}

/** settings.computers from raw input: valid computers with unique ids, or an error. */
export function parseComputers(raw: unknown): ComputerConfig[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ComputerConfigError("settings.computers must be a list of computers");
  const out: ComputerConfig[] = [];
  const seen = new Set<string>();
  raw.forEach((item, i) => {
    const c = parseComputer(item, `settings.computers[${i}]`);
    if (seen.has(c.id)) throw new ComputerConfigError(`settings.computers: "${c.id}" appears twice`);
    seen.add(c.id);
    out.push(c);
  });
  return out;
}

/** A computer by id ("host" is always there). */
export function findComputer(computers: readonly ComputerConfig[] | undefined, id: string | undefined): ComputerConfig | undefined {
  if (!id) return undefined;
  if (id === HOST_COMPUTER_ID) return HOST_COMPUTER;
  return computers?.find((c) => c.id === id);
}

/** The computers an agent may use: its list plus its default ("host" always). */
export function agentComputerIds(agent: { computers?: string[]; defaultComputer?: string }): string[] {
  const ids = new Set<string>([HOST_COMPUTER_ID, ...(agent.computers ?? [])]);
  if (agent.defaultComputer) ids.add(agent.defaultComputer);
  return [...ids];
}

/**
 * What resolveSandbox needs to pick a computer: the instance's computers and the agent's choice.
 * Build it with computerContext(agent, settings).
 */
export interface ComputerContext {
  computers: readonly ComputerConfig[];
  defaultComputer?: string;
  allowed: string[];
  /**
   * The engine profile's preferred computers (engine-profiles.ts), in order: used when neither the
   * task, the mission nor the agent (defaultComputer) names one. Ones the agent may not use are skipped.
   */
  preferred?: string[];
}

export function computerContext(
  agent: { computers?: string[]; defaultComputer?: string } | undefined,
  settings: { computers?: unknown } | undefined,
  preferred?: readonly string[],
): ComputerContext | undefined {
  if (!agent) return undefined;
  let computers: ComputerConfig[];
  try { computers = parseComputers(settings?.computers); } catch { computers = []; }
  return { computers, defaultComputer: agent.defaultComputer, allowed: agentComputerIds(agent), ...(preferred?.length ? { preferred: [...preferred] } : {}) };
}

/**
 * The egress proxy name for an agent's browser on this server: its own browserEgress, else the
 * egress of its default computer when that computer runs on this server. (A remote computer's
 * egress goes through Tailscale in its VM: tailnetEgressFor.)
 */
export function agentEgressName(
  agent: { browserEgress?: string; defaultComputer?: string },
  settings: { computers?: unknown } | undefined,
): string | undefined {
  if (agent.browserEgress) return agent.browserEgress;
  if (!agent.defaultComputer || agent.defaultComputer === HOST_COMPUTER_ID) return undefined;
  let computers: ComputerConfig[];
  try { computers = parseComputers(settings?.computers); } catch { return undefined; }
  const c = computers.find((x) => x.id === agent.defaultComputer);
  return c?.kind === "host" ? c.egress : undefined;
}

/**
 * An error for an agent's computers / defaultComputer naming computers the instance does not have
 * (`known`: the settings' computer ids; "host" is always there), else null. Used by the agents API
 * and by Polpo's add_agent / update_agent.
 */
export function unknownComputersProblem(known: readonly string[], body: { computers?: readonly string[] | null; defaultComputer?: string | null }): string | null {
  if (!body.computers && !body.defaultComputer) return null;
  const ids = new Set([HOST_COMPUTER_ID, ...known]);
  const unknown = [...(body.computers ?? []), ...(body.defaultComputer ? [body.defaultComputer] : [])].filter((id) => !ids.has(id));
  return unknown.length ? `Unknown computer${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")} (create ${unknown.length > 1 ? "them" : "it"} first)` : null;
}

// ── A task's own computer (Task.sandbox.computer) ──────────────────────────────

/** Sandbox fields only the instance or an agent sets: a task's (or mission task's) sandbox drops them. */
const INSTANCE_ONLY_SANDBOX_FIELDS = ["allowedProviders", "confineExternalContent", "allowLocal", "chatIdleMinutes", "chatRemote", "warm", "ephemeralMax"] as const;

/** A task's sandbox settings, normalized (unknown keys, wrong types and instance-only fields dropped). */
export function normalizeTaskSandbox(raw: unknown): SandboxSettings | undefined {
  const s = normalizeSandboxSettings(raw);
  if (!s) return undefined;
  for (const k of INSTANCE_ONLY_SANDBOX_FIELDS) delete (s as Record<string, unknown>)[k];
  return Object.keys(s).length ? s : undefined;
}

/** A task (or mission task) names a computer its agent may not use: the API answers 400 INVALID_COMPUTER. */
export class TaskComputerError extends Error {
  readonly code = "INVALID_COMPUTER";
  constructor(message: string, readonly allowed: string[] = []) { super(message); this.name = "TaskComputerError"; }
}

/** What of an agent the task-computer checks read. */
export interface TaskComputerAgent {
  name: string;
  computers?: string[];
  defaultComputer?: string;
  sandbox?: { provider?: string };
}

/**
 * The remote provider an agent's own sandbox setting puts its runs on ("daytona", "e2b"), if any.
 * Such an agent's runs on "host" still go to a fresh machine of that provider (the cascade keeps
 * the agent's isolation), so a task cannot name "host" for it.
 */
export function agentRemoteSandboxProvider(agent: { sandbox?: { provider?: string } } | undefined): string | undefined {
  const provider = agent?.sandbox?.provider;
  return provider === "daytona" || provider === "e2b" ? provider : undefined;
}

/** The computers a task assigned to this agent may name: the agent's (with "host", unless its sandbox is remote) and "ephemeral". */
export function taskComputerChoices(agent: TaskComputerAgent): string[] {
  const remote = agentRemoteSandboxProvider(agent);
  return [...agentComputerIds(agent).filter((id) => !(remote && id === HOST_COMPUTER_ID)), EPHEMERAL_COMPUTER];
}

/**
 * Why a task's `sandbox.computer` cannot be used by its agent, else null: it must be one of the
 * agent's computers (agent.computers, defaultComputer, "host") or "ephemeral".
 */
export function taskComputerProblem(
  agent: TaskComputerAgent | undefined,
  computer: unknown,
  agentName?: string,
): string | null {
  if (computer === undefined || computer === null || computer === "") return null;
  if (typeof computer !== "string" || !COMPUTER_ID_PATTERN.test(computer)) return `sandbox.computer must be a computer id (lowercase letters, digits and dashes), got ${JSON.stringify(computer)}`;
  if (computer === EPHEMERAL_COMPUTER) return null;
  if (!agent) return `Agent "${agentName ?? "?"}" not found: cannot check computer "${computer}"`;
  const remote = agentRemoteSandboxProvider(agent);
  if (computer === HOST_COMPUTER_ID && remote) {
    return `Agent "${agent.name}" runs in a ${remote} sandbox (its sandbox.provider): its runs are not on this server, and a task cannot take it out of that isolation. `
      + `Leave the computer out (or "ephemeral") for a fresh ${remote} machine, name one of its computers, or change the agent's sandbox (a person) to run it here.`;
  }
  const allowed = agentComputerIds(agent);
  if (allowed.includes(computer)) return null;
  return `Computer "${computer}" is not one agent "${agent.name}" may use (its computers: ${allowed.join(", ")}; "ephemeral" for a fresh sandbox). Add it to the agent's computers first.`;
}

/**
 * A task's sandbox validated against its agent: normalized, or undefined when it sets nothing.
 * Throws TaskComputerError when it names a computer the agent may not use.
 */
export function requireTaskSandbox(
  agent: TaskComputerAgent | undefined,
  raw: unknown,
  agentName?: string,
): SandboxSettings | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new TaskComputerError("sandbox must be an object, e.g. { \"computer\": \"<id>\" }");
  const problem = taskComputerProblem(agent, (raw as { computer?: unknown }).computer, agentName);
  if (problem) throw new TaskComputerError(problem, agent ? taskComputerChoices(agent) : []);
  return normalizeTaskSandbox(raw);
}

/** The agents that use a computer (as default or in their list). */
export function computerUsers(id: string, agents: ReadonlyArray<{ name: string; computers?: string[]; defaultComputer?: string }>): { name: string; isDefault: boolean }[] {
  return agents
    .filter((a) => a.defaultComputer === id || a.computers?.includes(id))
    .map((a) => ({ name: a.name, isDefault: a.defaultComputer === id }));
}

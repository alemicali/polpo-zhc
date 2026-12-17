/**
 * SSH machines (computers of kind "ssh"): an always-on Linux machine of the user's own (a VPS, a
 * cloud VM, a box at home) that Polpo reaches with the system `ssh` binary.
 *
 * - One connection per computer, shared by every command (ControlMaster / ControlPersist), with a
 *   config of its own (`-F /dev/null`: nothing from the server's ~/.ssh is used).
 * - The private key comes from the vault entry the computer references (connection.keyRef) and is
 *   written, mode 0600, in a private temporary directory (0700) only while Polpo uses it. It never
 *   appears in an argument, a log or an error (the secret masker runs over every message).
 * - Host keys: a pinned key (connection.hostKey: a known_hosts line or "type base64") is the only
 *   one accepted; a pinned fingerprint ("SHA256:…") is checked right after the first handshake,
 *   before any command runs; without a pin the first key seen is remembered for this computer
 *   (.polpo/ssh/<id>-<host hash>.known_hosts) and a different one later is refused.
 * - Nothing is ever created, stopped or deleted on the machine: remove, suspend, resume and
 *   destroy do nothing. Polpo writes only its own files (its working directory, the logs of the
 *   processes it starts in ~/.cache/polpo/procs, temporary scripts it deletes at once).
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VaultStore } from "@polpo-ai/core";
import {
  COMPUTER_LABEL, DEFAULT_SSH_PORT, DEFAULT_SSH_USER, SSH_PRIVATE_KEY_NAMES, parseSshHostKey,
  type ComputerConfig, type ComputerConnectionConfig,
} from "@polpo-ai/core/sandbox";
import { pickCredential, resolveVaultRef } from "@polpo-ai/core/vault-ref";
import { createSecretMasker } from "../vault/env-from-vault.js";
import type { CreateSpec, RemoteAdapter, RemoteDriver, RemoteExecResult, RemotePortEndpoint, RemoteProcess, RemotePty, RemoteVmSummary } from "./remote-adapters.js";

/** The remote id of an SSH machine (there is one per computer: the computer's own machine). */
export function sshRemoteId(computerId: string): string {
  return `ssh:${computerId}`;
}

function computerIdOf(remoteId: string): string {
  return remoteId.startsWith("ssh:") ? remoteId.slice(4) : remoteId;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** How long a reachability answer is reused (list / refresh of the dashboard). */
const REACHABLE_TTL_MS = 15_000;
/** The default timeout of a command without one (Daytona's is unbounded; a hung SSH is not). */
const DEFAULT_EXEC_TIMEOUT_MS = 30 * 60_000;
const CONNECT_TIMEOUT_SECONDS = 15;
/** stderr of ssh itself failing (exit 255), not of the command run. */
const SSH_TRANSPORT_ERROR = /(^ssh: |Permission denied \(|Connection (refused|timed out|closed)|Host key verification failed|kex_exchange_identification|REMOTE HOST IDENTIFICATION)/m;

export interface SshComputersOptions {
  /** The vault the private keys are read from. */
  vaultStore?: VaultStore;
  /** The computers as configured now (the server: settings.computers; a task runner: its own). */
  computers: () => readonly ComputerConfig[];
  /** Where remembered host keys are kept (trust on first use): .polpo/ssh. */
  stateDir?: string;
  /** Tests: the ssh binary, and how processes are started. */
  sshBinary?: string;
  spawn?: typeof nodeSpawn;
}

let options: SshComputersOptions = { computers: () => [] };
/** Computers a create() named (a task runner's own computer, in case the reader does not list it). */
const named = new Map<string, ComputerConfig>();

/** Where SSH machines' settings and keys are read from (server start, task runner start, tests). */
export function configureSshComputers(o: SshComputersOptions): void {
  // connections stay: one whose computer's settings changed is replaced on its next use
  options = o;
}

function computerConfig(id: string): (ComputerConfig & { connection: ComputerConnectionConfig }) | undefined {
  const c = options.computers().find((x) => x.id === id && x.kind === "ssh") ?? named.get(id);
  return c?.kind === "ssh" && c.connection ? c as ComputerConfig & { connection: ComputerConnectionConfig } : undefined;
}

/** The private key text as ssh wants it (LF line ends, a final newline; a pasted "\n" literal undone). */
export function normalizePrivateKey(raw: string): string {
  let k = raw.trim();
  if (!k.includes("\n") && k.includes("\\n")) k = k.replace(/\\n/g, "\n");
  k = k.replace(/\r\n?/g, "\n");
  return `${k}\n`;
}

/** "SHA256:…" of a public key blob (base64), as ssh-keygen -lf prints it. */
export function sshFingerprint(base64Key: string): string {
  return `SHA256:${createHash("sha256").update(Buffer.from(base64Key, "base64")).digest("base64").replace(/=+$/, "")}`;
}

/** Why ssh failed, in words a person can act on (never the key: the masker runs over it). */
function describeSshFailure(stderr: string, address: string): string {
  const s = stderr.trim();
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key .* differs/i.test(s)) {
    return `the host key of ${address} is not the one Polpo knows for this computer (a reinstalled machine, or someone in between). If the machine was reinstalled, set its new host key (connection.hostKey) or forget the remembered one`;
  }
  if (/Permission denied/i.test(s)) return `${address} refused the key (add its public key to ~/.ssh/authorized_keys of that user)`;
  if (/Connection refused/i.test(s)) return `${address} refused the connection (is sshd running on that port?)`;
  if (/timed out|No route to host|Network is unreachable/i.test(s)) return `${address} does not answer (down, or a firewall in between)`;
  if (/Could not resolve hostname|Name or service not known/i.test(s)) return `the host name of ${address} does not resolve`;
  if (/invalid format|error in libcrypto|load key/i.test(s)) return `the private key in the vault is not a usable OpenSSH / PEM key without a passphrase`;
  return s.split("\n").filter(Boolean).slice(-3).join(" ") || `ssh to ${address} failed`;
}

interface RunResult { code: number; stdout: Buffer; stderr: Buffer; timedOut: boolean }

/** A stream that is pushed into (the output of a followed process, a PTY). */
function pushStream(): { push(d: Uint8Array): void; end(): void; stream: ReadableStream<Uint8Array> } {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
  return {
    push: (d) => { try { ctl.enqueue(d); } catch { /* closed */ } },
    end: () => { try { ctl.close(); } catch { /* closed */ } },
    stream,
  };
}

/** A free local TCP port on 127.0.0.1. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const a = srv.address();
      const port = typeof a === "object" && a ? a.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no free local port"))));
    });
  });
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = netConnect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    s.setTimeout(1_000, () => done(false));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A computer's SSH connection: its key file, known hosts, control socket and port forwards. */
class SshConnection {
  private dir: string | undefined;
  private keyHash: string | undefined;
  private mask: (text: string) => string = (t) => t;
  private verified = false;
  private reachableAt = 0;
  private reachable = false;
  lastError: string | undefined;
  private readonly forwards = new Map<string, { child: ChildProcess; url: string }>();
  private readonly children = new Set<ChildProcess>();

  constructor(readonly id: string, readonly signature: string) {}

  private get spawnFn(): typeof nodeSpawn { return options.spawn ?? nodeSpawn; }
  private get bin(): string { return options.sshBinary ?? "ssh"; }

  private conn(): ComputerConnectionConfig {
    const c = computerConfig(this.id);
    if (!c) throw new Error(`Computer "${this.id}" is not an SSH machine of this instance (no connection settings)`);
    return c.connection;
  }

  address(): string {
    const c = this.conn();
    const host = c.host.includes(":") ? `[${c.host}]` : c.host;
    return `${c.user ?? DEFAULT_SSH_USER}@${host}${(c.port ?? DEFAULT_SSH_PORT) !== DEFAULT_SSH_PORT ? `:${c.port}` : ""}`;
  }

  private alias(): string { return `polpo-computer-${this.id}`; }

  /** The durable known_hosts of an unpinned computer (one per host and port: a new address starts fresh). */
  private rememberedHostsFile(): string {
    const c = this.conn();
    const h = createHash("sha256").update(`${c.host}:${c.port ?? DEFAULT_SSH_PORT}`).digest("hex").slice(0, 10);
    const base = options.stateDir ?? join(this.privateDir(), "remembered");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    return join(base, `${this.id}-${h}.known_hosts`);
  }

  private privateDir(): string {
    if (!this.dir || !existsSync(this.dir)) {
      this.dir = mkdtempSync(join(tmpdir(), "polpo-ssh-"));
      chmodSync(this.dir, 0o700);
      this.keyHash = undefined;
    }
    return this.dir;
  }

  /** The key from the vault, written to its private file (again when the vault entry changed). */
  private async keyFile(): Promise<string> {
    const c = this.conn();
    const creds = await resolveVaultRef(options.vaultStore, c.keyRef);
    let key = pickCredential(creds, SSH_PRIVATE_KEY_NAMES);
    if (!key && creds) key = Object.values(creds).find((v) => typeof v === "string" && /PRIVATE KEY-----/.test(v));
    if (!key) {
      throw new Error(`Computer "${this.id}": the vault entry ${c.keyRef.owner} / ${c.keyRef.service} holds no private key (store it as "privateKey")`);
    }
    const text = normalizePrivateKey(key);
    const file = join(this.privateDir(), "id");
    const hash = createHash("sha256").update(text).digest("hex");
    if (hash !== this.keyHash || !existsSync(file)) {
      // a different key: the shared connection made with the old one goes
      if (this.keyHash) this.closeMaster();
      writeFileSync(file, text, { mode: 0o600 });
      chmodSync(file, 0o600);
      this.keyHash = hash;
      this.verified = false;
    }
    this.mask = createSecretMasker([key, text.trim()]);
    return file;
  }

  /** known_hosts and StrictHostKeyChecking for the pin (or its absence). */
  private hostKeyOptions(): string[] {
    const c = this.conn();
    const pin = parseSshHostKey(c.hostKey);
    if (pin && "key" in pin) {
      const file = join(this.privateDir(), "pinned_hosts");
      writeFileSync(file, `${this.alias()} ${pin.type} ${pin.key}\n`, { mode: 0o600 });
      return ["-o", `UserKnownHostsFile=${file}`, "-o", "StrictHostKeyChecking=yes"];
    }
    if (pin) return ["-o", `UserKnownHostsFile=${join(this.privateDir(), "seen_hosts")}`, "-o", "StrictHostKeyChecking=accept-new"];
    return ["-o", `UserKnownHostsFile=${this.rememberedHostsFile()}`, "-o", "StrictHostKeyChecking=accept-new"];
  }

  private async baseArgs(o: { master?: boolean } = {}): Promise<string[]> {
    const c = this.conn();
    const key = await this.keyFile();
    const dir = this.privateDir();
    return [
      "-F", "/dev/null",
      "-o", "BatchMode=yes",
      "-o", `ConnectTimeout=${CONNECT_TIMEOUT_SECONDS}`,
      "-o", "ServerAliveInterval=30",
      "-o", "ServerAliveCountMax=4",
      "-o", "IdentitiesOnly=yes",
      "-o", "IdentityAgent=none",
      "-o", `IdentityFile=${key}`,
      "-o", "PasswordAuthentication=no",
      "-o", "KbdInteractiveAuthentication=no",
      "-o", "GlobalKnownHostsFile=/dev/null",
      "-o", "UpdateHostKeys=no",
      "-o", `HostKeyAlias=${this.alias()}`,
      ...this.hostKeyOptions(),
      ...(o.master === false
        ? ["-o", "ControlMaster=no", "-o", "ControlPath=none"]
        : ["-o", "ControlMaster=auto", "-o", `ControlPath=${join(dir, "cm-%C")}`, "-o", "ControlPersist=600"]),
      "-o", "LogLevel=ERROR",
      "-p", String(c.port ?? DEFAULT_SSH_PORT),
      "-l", c.user ?? DEFAULT_SSH_USER,
      c.host,
    ];
  }

  /** Run `remote` (a shell command line on the machine), with `input` on its stdin. */
  async run(remote: string, o: { input?: Uint8Array | string; timeoutMs?: number; tty?: boolean } = {}): Promise<RunResult> {
    await this.verify();
    return this.raw(remote, o);
  }

  private async raw(remote: string, o: { input?: Uint8Array | string; timeoutMs?: number } = {}): Promise<RunResult> {
    const args = [...(await this.baseArgs()), "--", remote];
    return new Promise<RunResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnFn(this.bin, args, { stdio: ["pipe", "pipe", "pipe"] });
      } catch (err) {
        reject(new Error(this.mask(`Could not start ssh: ${(err as Error).message}`)));
        return;
      }
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      const timer = o.timeoutMs ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, o.timeoutMs) : undefined;
      timer?.unref?.();
      child.stdout?.on("data", (d: Buffer) => out.push(d));
      child.stderr?.on("data", (d: Buffer) => err.push(d));
      child.on("error", (e) => { clearTimeout(timer); reject(new Error(this.mask(`Could not start ssh: ${e.message}`))); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: timedOut ? 124 : code ?? 255, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut });
      });
      child.stdin?.on("error", () => undefined);
      if (o.input !== undefined) child.stdin?.end(o.input);
      else child.stdin?.end();
    });
  }

  /** A connection error (exit 255 of ssh itself), worded and masked. */
  private failure(r: RunResult): Error {
    const message = this.mask(describeSshFailure(r.stderr.toString("utf8"), this.address()));
    this.lastError = message;
    return new Error(message);
  }

  /** The first handshake: the machine answers and, with a pinned fingerprint, its key is that one. */
  async verify(): Promise<void> {
    if (this.verified) return;
    const r = await this.raw("true", { timeoutMs: (CONNECT_TIMEOUT_SECONDS + 15) * 1000 });
    if (r.code !== 0) {
      this.reachable = false;
      this.reachableAt = Date.now();
      throw r.timedOut ? (this.lastError = `${this.address()} does not answer (timed out)`, new Error(this.lastError)) : this.failure(r);
    }
    const pin = parseSshHostKey(this.conn().hostKey);
    if (pin && "fingerprint" in pin) {
      const seen = join(this.privateDir(), "seen_hosts");
      const keys = existsSync(seen) ? readFileSync(seen, "utf8").split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 3) : [];
      if (!keys.some((f) => sshFingerprint(f[2]!) === pin.fingerprint)) {
        this.closeMaster();
        rmSync(seen, { force: true });
        const got = keys.map((f) => sshFingerprint(f[2]!)).join(", ") || "none";
        this.lastError = `the host key of ${this.address()} is ${got}, not the pinned ${pin.fingerprint}: nothing was run on it`;
        throw new Error(this.lastError);
      }
    }
    this.verified = true;
    this.reachable = true;
    this.reachableAt = Date.now();
    this.lastError = undefined;
  }

  /** Whether it answers now (cached a few seconds: the dashboard asks often). */
  async isReachable(): Promise<boolean> {
    if (Date.now() - this.reachableAt < REACHABLE_TTL_MS) return this.reachable;
    try {
      if (!this.verified) await this.verify();
      else {
        const r = await this.raw("true", { timeoutMs: (CONNECT_TIMEOUT_SECONDS + 15) * 1000 });
        if (r.code !== 0) { this.verified = false; throw r.timedOut ? new Error(`${this.address()} does not answer (timed out)`) : this.failure(r); }
      }
      this.reachable = true;
      this.lastError = undefined;
    } catch (err) {
      this.reachable = false;
      this.lastError = (err as Error).message;
    }
    this.reachableAt = Date.now();
    return this.reachable;
  }

  /** A long-lived ssh (a followed process, a forward, a stdin writer), killed with the connection. */
  async longLived(remote: string | undefined, extra: string[] = [], o: { master?: boolean; stdin?: "pipe" | "ignore" } = {}): Promise<ChildProcess> {
    await this.verify();
    const args = [...(await this.baseArgs({ master: o.master })), ...extra, ...(remote !== undefined ? ["--", remote] : [])];
    const child = this.spawnFn(this.bin, args, { stdio: [o.stdin ?? "pipe", "pipe", "pipe"] });
    this.children.add(child);
    child.on("close", () => this.children.delete(child));
    child.on("error", () => this.children.delete(child));
    child.stdin?.on("error", () => undefined);
    return child;
  }

  async ptyArgs(remote: string): Promise<string[]> {
    await this.verify();
    return [...(await this.baseArgs()), "-tt", "--", remote];
  }

  get maskText(): (t: string) => string { return this.mask; }

  /** A local port forwarded to `port` on the machine's loopback (one per port, restarted when it died). */
  async forward(port: number): Promise<string> {
    const key = String(port);
    const cur = this.forwards.get(key);
    if (cur && cur.child.exitCode === null && !cur.child.killed && await portOpen(Number(new URL(cur.url).port))) return cur.url;
    cur?.child.kill();
    this.forwards.delete(key);
    const local = await freePort();
    const child = await this.longLived(undefined, ["-N", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${local}:127.0.0.1:${port}`], { master: false, stdin: "ignore" });
    const err: Buffer[] = [];
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    const url = `http://127.0.0.1:${local}`;
    const deadline = Date.now() + (CONNECT_TIMEOUT_SECONDS + 5) * 1000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      if (await portOpen(local)) {
        this.forwards.set(key, { child, url });
        child.on("close", () => { if (this.forwards.get(key)?.child === child) this.forwards.delete(key); });
        return url;
      }
      await sleep(150);
    }
    child.kill();
    throw new Error(this.mask(`Could not forward port ${port} of ${this.address()}: ${describeSshFailure(Buffer.concat(err).toString("utf8"), this.address())}`));
  }

  private closeMaster(): void {
    if (!this.dir) return;
    try {
      const c = this.conn();
      // best effort: the shared connection ends (the next command opens a new one)
      const child = this.spawnFn(this.bin, ["-F", "/dev/null", "-o", `ControlPath=${join(this.dir, "cm-%C")}`, "-O", "exit", "-p", String(c.port ?? DEFAULT_SSH_PORT), "-l", c.user ?? DEFAULT_SSH_USER, c.host], { stdio: "ignore" });
      child.on("error", () => undefined);
      child.unref?.();
    } catch { /* no settings any more */ }
  }

  /** Everything of this connection goes: forwards, followers, the shared connection, the key file. */
  close(): void {
    for (const f of this.forwards.values()) f.child.kill();
    this.forwards.clear();
    for (const c of this.children) c.kill();
    this.children.clear();
    this.closeMaster();
    if (this.dir) {
      const dir = this.dir;
      // the master needs a moment to read its socket path before the directory goes
      setTimeout(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }, 1_000).unref?.();
    }
    this.dir = undefined;
    this.keyHash = undefined;
    this.verified = false;
  }

  /** Synchronous cleanup at process exit: the key file must not outlive the server. */
  closeSync(): void {
    for (const f of this.forwards.values()) f.child.kill();
    for (const c of this.children) c.kill();
    if (this.dir) { try { rmSync(this.dir, { recursive: true, force: true }); } catch { /* gone */ } }
  }
}

const connections = new Map<string, SshConnection>();
let exitHook = false;

function connectionFor(id: string): SshConnection {
  const c = computerConfig(id);
  if (!c) throw new Error(`Computer "${id}" is not an SSH machine of this instance (no connection settings)`);
  const signature = JSON.stringify(c.connection);
  let conn = connections.get(id);
  // its address, user, key reference or host key changed: a new connection
  if (conn && conn.signature !== signature) { conn.close(); conn = undefined; }
  if (!conn) {
    conn = new SshConnection(id, signature);
    connections.set(id, conn);
  }
  if (!exitHook) {
    exitHook = true;
    process.once("exit", () => { for (const x of connections.values()) x.closeSync(); });
  }
  return conn;
}

let sshOnPath: boolean | undefined;

/** Whether this server has an ssh client (SSH machines need nothing else here). */
export function sshClientAvailable(): boolean {
  if (options.sshBinary) return true;
  if (sshOnPath === undefined) {
    sshOnPath = (process.env.PATH ?? "").split(":").some((d) => d && existsSync(join(d, "ssh")));
  }
  return sshOnPath;
}

/** Why the computer's last SSH attempt failed (cleared when it answers again). */
export function sshComputerLastError(id: string): string | undefined {
  return connections.get(id)?.lastError;
}

/** Forget every connection (settings changed, tests). */
export function closeSshConnections(): void {
  for (const c of connections.values()) c.close();
  connections.clear();
}

/** The script a command runs as: its directory, its environment (sent on stdin: never in an argument), the command. */
function commandScript(command: string, o: { cwd?: string; env?: Record<string, string> }): string {
  const lines: string[] = [];
  if (o.cwd) lines.push(`cd -- ${q(o.cwd)} || exit 1`);
  for (const [k, v] of Object.entries(o.env ?? {})) {
    if (!ENV_NAME.test(k)) throw new Error(`Invalid environment variable name: ${k}`);
    lines.push(`export ${k}=${q(String(v))}`);
  }
  lines.push(command);
  return `${lines.join("\n")}\n`;
}

const PROCS_DIR = `"$HOME"/.cache/polpo/procs`;

/** A driver for an SSH machine. */
function sshDriver(conn: SshConnection): RemoteDriver {
  const remoteId = sshRemoteId(conn.id);

  const exec = async (command: string, o: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<RemoteExecResult> => {
    const timeoutMs = o.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
    // the script goes on stdin (its env may hold secrets), runs from a private temp file with the
    // machine's own timeout; the local timer is a backstop for a connection that hangs
    const remote = `t=$(mktemp) && cat > "$t" && { timeout -k 5 ${secs} bash "$t" </dev/null; rc=$?; rm -f "$t"; exit $rc; }`;
    const r = await conn.run(remote, { input: commandScript(command, o), timeoutMs: timeoutMs + 20_000 });
    const mask = conn.maskText;
    if (r.code === 255 && SSH_TRANSPORT_ERROR.test(r.stderr.toString("utf8"))) throw new Error(mask(describeSshFailure(r.stderr.toString("utf8"), conn.address())));
    const timedOut = r.timedOut || r.code === 124;
    return { exitCode: timedOut ? 124 : r.code, stdout: mask(r.stdout.toString("utf8")), stderr: mask(r.stderr.toString("utf8")), ...(timedOut ? { timedOut: true } : {}) };
  };

  const follow = async (procId: string, fromStart: boolean, stdinWriter?: ChildProcess): Promise<RemoteProcess> => {
    const dir = `${PROCS_DIR}/${procId}`;
    // its pid, and where each output file stands now (following again starts at the current end)
    const head = await conn.run(`cat ${dir}/pid 2>/dev/null; stat -c %s ${dir}/out ${dir}/err 2>/dev/null`, { timeoutMs: 60_000 });
    const [pidLine, outSize, errSize] = head.stdout.toString("utf8").trim().split(/\s+/);
    const pid = Number.parseInt(pidLine ?? "", 10);
    if (!Number.isInteger(pid) || pid <= 1) throw new Error(`No process "${procId}" on computer "${conn.id}"`);
    const out = pushStream();
    const err = pushStream();
    // byte offsets already delivered (1-based for tail -c +N)
    const offset = { out: fromStart ? 0 : Number(outSize) || 0, err: fromStart ? 0 : Number(errSize) || 0 };
    // tail follows the file until the process ends; when Polpo stops following (its ssh ends, so
    // its stdin closes) the tail goes too
    const tailOf = (file: "out" | "err") => `tail --pid=${pid} -c +${offset[file] + 1} -F ${dir}/${file} 2>/dev/null & t=$!; ( cat >/dev/null; kill $t 2>/dev/null ) >/dev/null 2>&1 & wait $t`;
    const followers = await Promise.all([conn.longLived(tailOf("out")), conn.longLived(tailOf("err"))]);
    const [fo, fe] = followers;
    fo!.stdout?.on("data", (d: Buffer) => { offset.out += d.byteLength; out.push(new Uint8Array(d)); });
    fe!.stdout?.on("data", (d: Buffer) => { offset.err += d.byteLength; err.push(new Uint8Array(d)); });
    const ended = (c: ChildProcess) => new Promise<void>((r) => { if (c.exitCode !== null) r(); else c.once("close", () => r()); });
    let detached = false;
    // a process that ended before (or while) tail started can leave output tail never printed:
    // read what is left past what was delivered, then close the stream
    const drain = async (file: "out" | "err", stream: ReturnType<typeof pushStream>) => {
      if (!detached) {
        const rest = await conn.run(`tail -c +${offset[file] + 1} ${dir}/${file} 2>/dev/null`, { timeoutMs: 60_000 }).catch(() => undefined);
        const bytes = rest?.stdout;
        if (bytes && bytes.byteLength) { offset[file] += bytes.byteLength; stream.push(new Uint8Array(bytes)); }
      }
      stream.end();
    };
    const drained = {
      out: ended(fo!).then(() => drain("out", out)),
      err: ended(fe!).then(() => drain("err", err)),
    };
    const done = (async (): Promise<{ exitCode: number }> => {
      await ended(fo!);
      await drained.out.catch(() => undefined);
      for (;;) {
        const r = await conn.run(`if [ -f ${dir}/exit ]; then cat ${dir}/exit; elif kill -0 ${pid} 2>/dev/null; then echo alive; else echo gone; fi`, { timeoutMs: 60_000 }).catch(() => undefined);
        const s = r?.stdout.toString("utf8").trim() ?? "";
        if (/^\d+$/.test(s)) return { exitCode: Number(s) };
        if (s === "gone") return { exitCode: 137 };
        // still running (the follow ended with the connection) or the machine does not answer: asked again
        if (detached) return { exitCode: 137 };
        await sleep(2_000);
      }
    })();
    const detach = () => {
      detached = true;
      for (const f of followers) { f.stdin?.end(); f.kill(); }
      stdinWriter?.kill();
      out.end();
      err.end();
    };
    void done.finally(() => { stdinWriter?.kill(); });
    return {
      id: procId,
      stdout: out.stream,
      stderr: err.stream,
      wait: () => done,
      kill: async () => {
        await conn.run(`kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null; i=0; while [ $i -lt 30 ] && kill -0 ${pid} 2>/dev/null; do sleep 0.1; i=$((i+1)); done; kill -KILL -- -${pid} 2>/dev/null; kill -KILL ${pid} 2>/dev/null; true`, { timeoutMs: 60_000 }).catch(() => undefined);
      },
      detach,
      ...(stdinWriter ? {
        writeStdin: (data: string) => new Promise<void>((resolve, reject) => {
          if (!stdinWriter.stdin || stdinWriter.stdin.destroyed) { reject(new Error("The process's input is closed")); return; }
          stdinWriter.stdin.write(data, (e) => (e ? reject(e) : resolve()));
        }),
        closeStdin: async () => { stdinWriter.stdin?.end(); },
      } : {}),
    };
  };

  return {
    remoteId,
    exec,
    readFile: async (path) => {
      const r = await conn.run(`cat -- ${q(path)}`, { timeoutMs: 10 * 60_000 });
      if (r.code !== 0) throw new Error(conn.maskText(`Cannot read ${path}: ${r.stderr.toString("utf8").trim() || `exit ${r.code}`}`));
      return new Uint8Array(r.stdout);
    },
    writeFile: async (path, data) => {
      const r = await conn.run(`mkdir -p -- "$(dirname -- ${q(path)})" && cat > ${q(path)}`, { input: data, timeoutMs: 10 * 60_000 });
      if (r.code !== 0) throw new Error(conn.maskText(`Cannot write ${path}: ${r.stderr.toString("utf8").trim() || `exit ${r.code}`}`));
    },
    // always on: Polpo never suspends, resumes or deletes an SSH machine
    suspend: async () => undefined,
    resume: async () => undefined,
    destroy: async () => undefined,
    spawn: async (command, o) => {
      const procId = `p${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
      const dir = `${PROCS_DIR}/${procId}`;
      const eof = `POLPO_EOF_${randomBytes(8).toString("hex")}`;
      // detached from this connection (nohup, its own session): it outlives Polpo's ssh and a
      // restart of this server; its output in files connectProcess follows again; its exit code
      // in a file. The script deletes itself once bash has it open (its env may hold secrets)
      const start = [
        "set -e",
        `D=${dir}`,
        `mkdir -p "$D" && chmod 700 "$D"`,
        `cat > "$D/run.sh" <<'${eof}'`,
        `rm -f -- "$0"`,
        commandScript(command, { cwd: o.cwd, env: o.env }).trimEnd(),
        eof,
        `chmod 600 "$D/run.sh"`,
        `: > "$D/out"; : > "$D/err"`,
        ...(o.stdin ? [`mkfifo "$D/in"`] : []),
        `nohup setsid bash -c 'bash "$1" < "$3"; s=$?; echo $s > "$2/exit.tmp"; mv "$2/exit.tmp" "$2/exit"' polpo-proc "$D/run.sh" "$D" ${o.stdin ? `"$D/in"` : "/dev/null"} > "$D/out" 2> "$D/err" < /dev/null &`,
        `echo $! > "$D/pid"`,
        "",
      ].join("\n");
      const r = await conn.run("bash -s", { input: start, timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(conn.maskText(`Could not start the process on computer "${conn.id}": ${r.stderr.toString("utf8").trim() || `exit ${r.code}`}`));
      // its input: one ssh writing into the process's FIFO while Polpo follows it
      const writer = o.stdin ? await conn.longLived(`exec cat > ${dir}/in`) : undefined;
      return follow(procId, true, writer);
    },
    connectProcess: (procId) => {
      if (!/^p[a-z0-9]+$/.test(procId)) return Promise.reject(new Error(`Invalid process id "${procId}"`));
      return follow(procId, false);
    },
    pty: async (command, o) => {
      const pty = await import("node-pty");
      const remote = `${o.cwd ? `cd -- ${q(o.cwd)} 2>/dev/null; ` : ""}${Object.entries(o.env ?? {}).filter(([k]) => ENV_NAME.test(k)).map(([k, v]) => `export ${k}=${q(String(v))}; `).join("")}exec bash -lc ${q(command)}`;
      const args = await conn.ptyArgs(remote);
      const term = pty.spawn(options.sshBinary ?? "ssh", args, { name: "xterm-256color", cols: o.cols, rows: o.rows, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? tmpdir(), TERM: "xterm-256color", LANG: process.env.LANG ?? "C.UTF-8" } });
      const out = pushStream();
      const enc = new TextEncoder();
      term.onData((d) => out.push(enc.encode(d)));
      const exited = new Promise<{ exitCode: number }>((resolve) => term.onExit((e) => { out.end(); resolve({ exitCode: e.exitCode }); }));
      const result: RemotePty = {
        output: out.stream as unknown as AsyncIterable<Uint8Array>,
        write: async (data) => { term.write(data); },
        resize: async (cols, rows) => { term.resize(cols, rows); },
        kill: async () => { term.kill(); },
        wait: () => exited,
      };
      return result;
    },
    portEndpoint: async (port, o): Promise<RemotePortEndpoint> => {
      const url = await conn.forward(port);
      return { url: o?.protocol === "ws" ? url.replace(/^http:/, "ws:") : url };
    },
    hold: () => () => undefined,
  };
}

/** The "ssh" provider: an SSH machine is the computer's one machine, always there. */
export class SshAdapter implements RemoteAdapter {
  readonly provider = "ssh" as const;
  readonly fastSuspend = false;

  async suspendById(): Promise<void> { /* always on: never stopped */ }

  async create(spec: CreateSpec): Promise<RemoteDriver> {
    const c = spec.sandbox.computer;
    if (!c || c.kind !== "ssh") throw new Error("An SSH machine is never created: it is a computer of kind \"ssh\" with its connection");
    named.set(c.id, c);
    return this.connect(sshRemoteId(c.id));
  }

  async connect(remoteId: string): Promise<RemoteDriver> {
    const conn = connectionFor(computerIdOf(remoteId));
    await conn.verify();
    return sshDriver(conn);
  }

  /**
   * By its computer label: its machine, "running" when it answers, "unreachable" otherwise. Any
   * other query (the reconcile of every computer): none (SSH machines are checked when used).
   */
  async list(labels: Record<string, string>): Promise<RemoteVmSummary[]> {
    const value = labels[COMPUTER_LABEL];
    if (!value) return [];
    const id = value.slice(value.lastIndexOf(":") + 1);
    if (!computerConfig(id)) return [];
    const conn = connectionFor(id);
    const state = (await conn.isReachable()) ? "running" : "unreachable";
    return [{ remoteId: sshRemoteId(id), state, labels: { [COMPUTER_LABEL]: value, "polpo-scope": "computer" } }];
  }

  /** Never deletes anything: the machine is the user's. Polpo only stops talking to it. */
  async remove(remoteId: string): Promise<void> {
    const id = computerIdOf(remoteId);
    connections.get(id)?.close();
    connections.delete(id);
    named.delete(id);
  }
}

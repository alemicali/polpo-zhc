/**
 * A remote computer's sign-ins, kept across a recreation (settings.computers[].persistLogins,
 * default on). A Daytona v2 computer whose snapshot fails its integrity check can only be
 * recovered by recreating its machine from its image (recover, reset), and that wipes its disk:
 * the CLI engine accounts' sign-ins (Claude Code's CLAUDE_CONFIG_DIR, Codex's CODEX_HOME, e.g.
 * ~/.polpo-cli/claude/claude-max-01) and the agents' browser profiles (~/.polpo/browser-profiles/<agent>,
 * Chrome signed in to Instagram, Facebook…) were gone, and a person had to sign in again.
 *
 * Why not a volume: volumes survive a recreation, but they are object-storage mounts granted per
 * agent and attached to runs (not to the machine's home), and Chrome's SQLite databases on such a
 * mount are not safe. A small server-side copy of only the sign-in files is simpler and works on
 * every provider.
 *
 * What is copied (never caches, never session transcripts):
 *   - each CLI account bound to the computer: its config directory, without projects/, sessions/,
 *     shell-snapshots/, todos/, statsig/, logs, caches, plugins and files of 8 MB or more;
 *   - each browser profile: Local State, and in Default / Profile N: Cookies, Network/ (newer Chrome
 *     keeps its cookies there), Login Data, Preferences, Secure Preferences, Local Storage, Web Data,
 *     Extension Cookies, Accounts; IndexedDB and Session Storage too while the archive stays under
 *     the cap (dropped first when it does not).
 * Chrome on these VMs runs without a system keyring, so its cookies are encrypted with Chrome's
 * fixed "basic" key and a copy works on another machine (copying a profile by hand did).
 *
 * Where it is kept: <.polpo>/computer-logins/<computer>.bin, the gzipped tar encrypted with the
 * vault's key (AES-256-GCM, @polpo-ai/vault-crypto: POLPO_VAULT_KEY or ~/.polpo/vault.key), 0600;
 * <computer>.json beside it says when it was taken, its size and what it holds (paths only, never
 * contents). Capped at LOGIN_BACKUP_MAX_BYTES compressed. Its contents are never logged.
 *
 * When it is taken (the server only: it knows the accounts): periodically while the computer
 * runs, soon after a CLI account on it is seen signed in and after an agent's run on it ends
 * (markComputerLoginsDirty), and before an idle stop / hibernation. When it is put back: right
 * after a new machine is made from the image (recover, reset, a VM lost at the provider, a wake
 * with no snapshot left), before the machine is handed out; on request (POST
 * /computers/:id/logins/restore).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decrypt, encrypt, resolveKey } from "@polpo-ai/vault-crypto";
import { computerPersistsLogins, type ComputerConfig } from "@polpo-ai/core";

/** The largest archive kept (compressed). */
export const LOGIN_BACKUP_MAX_BYTES = 64 * 1024 * 1024;
/** How old a copy may get while the computer runs before it is taken again. */
export const LOGIN_BACKUP_REFRESH_MS = 6 * 3_600_000;
/** After a sign-in or a run (dirty), how long before the copy is taken (debounce). */
export const LOGIN_BACKUP_DIRTY_DELAY_MS = 2 * 60_000;
export const COMPUTER_LOGINS_DIR = "computer-logins";
/** The browser profiles in the VM (under $HOME): agent-chrome.ts AGENT_CHROME_PROFILES_DIR. */
export const LOGIN_BROWSER_PROFILES = "~/.polpo/browser-profiles";
/** The VM's scratch folder for the archive (0700, removed right after). */
const VM_DIR = "/tmp/polpo-logins";

/** What a CLI account's config directory leaves out (big, or not a sign-in). */
const CLI_EXCLUDES = ["projects", "sessions", "shell-snapshots", "todos", "statsig", "log", "logs", "cache", ".cache", "debug", "file-history", "plugins", "ide", "tmp"];
/** A Chrome profile directory's sign-in files (always kept). */
const BROWSER_FILES = [
  "Cookies", "Cookies-journal", "Network", "Login Data", "Login Data-journal", "Login Data For Account", "Login Data For Account-journal",
  "Preferences", "Secure Preferences", "Local Storage", "Web Data", "Web Data-journal", "Extension Cookies", "Extension Cookies-journal", "Accounts",
];
/** Kept while the archive stays under the cap. */
const BROWSER_EXTRA = ["IndexedDB", "Session Storage"];

/** What is copied from a computer: CLI config directories (as configured: absolute or ~/…) and the browser profiles' root. */
export interface LoginSources {
  cliDirs: string[];
  browserProfiles: boolean;
}

/** settings.computers[].persistLogins state, as the API shows it (never contents). */
export interface LoginBackupInfo {
  computerId: string;
  /** When the copy kept now was taken (ISO); absent: none yet. */
  at?: string;
  /** Its size, compressed and encrypted. */
  bytes?: number;
  /** Files and folders it holds. */
  entries?: number;
  /** "full", or "essential" (IndexedDB / Session Storage left out to stay under the cap). */
  tier?: "full" | "essential";
  /** The folders it was taken from (CLI config directories, the browser profiles' root). */
  sources?: string[];
  /** The browser profiles it holds. */
  profiles?: string[];
  /** When it was last put back on a new machine. */
  restoredAt?: string;
  /** The last failure (a backup or a restore), and when. */
  lastError?: string;
  lastErrorAt?: string;
}

/** What the backup and the restore need of a machine. */
export interface LoginHost {
  exec(command: string, opts?: { timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The capture, run in the VM (POSIX sh, GNU tar): the list of files (absolute paths, written
 * relative to /), then VM_DIR/b.tgz, first with the extras, without them when that is over the
 * cap. Prints key=value lines; exit 3: too large even without the extras.
 */
export function loginBackupCommand(sources: LoginSources, maxBytes = LOGIN_BACKUP_MAX_BYTES): string {
  const args = [...sources.cliDirs.map((d) => `cli:${d}`), ...(sources.browserProfiles ? [`browser:${LOGIN_BROWSER_PROFILES}`] : [])];
  if (!args.length) return "echo profiles=; echo entries=0";
  const prune = CLI_EXCLUDES.map((n) => `-name ${q(n)}`).join(" -o ");
  return [
    `set -u; O=${VM_DIR}; MAX=${maxBytes}; umask 077; rm -rf "$O"; mkdir -p "$O"; L="$O/list"; X="$O/extra"; : > "$L"; : > "$X"; P=""`,
    `ex() { case "$1" in "~/"*) printf '%s/%s' "$HOME" "\${1#\\~/}";; *) printf '%s' "$1";; esac; }`,
    `for a in ${args.map(q).join(" ")}; do case "$a" in`,
    `  cli:*) d=$(ex "\${a#cli:}"); [ -d "$d" ] || continue; find "$d" \\( ${prune} \\) -prune -o -type f -size -8M -print 2>/dev/null | sed 's|^/||' >> "$L";;`,
    `  browser:*) R=$(ex "\${a#browser:}"); [ -d "$R" ] || continue; for prof in "$R"/*/; do prof=\${prof%/}; [ -d "$prof" ] || continue; P="$P \${prof##*/}"; `
    + `[ -f "$prof/Local State" ] && echo "\${prof#/}/Local State" >> "$L"; `
    + `for p in "$prof/Default" "$prof"/Profile\\ *; do [ -d "$p" ] || continue; `
    + `for f in ${BROWSER_FILES.map(q).join(" ")}; do [ -e "$p/$f" ] && echo "\${p#/}/$f" >> "$L"; done; `
    + `for f in ${BROWSER_EXTRA.map(q).join(" ")}; do [ -e "$p/$f" ] && echo "\${p#/}/$f" >> "$X"; done; done; done;;`,
    `esac; done`,
    `echo "profiles=$P"`,
    `N=$(cat "$L" "$X" | wc -l | tr -d ' '); [ "$N" -gt 0 ] || { echo entries=0; exit 0; }`,
    // GNU tar: exit 1 only means a file changed while it was read (a live Chrome profile): the copy is kept
    `pack() { tar czf "$O/b.tgz" -C / --ignore-failed-read -T "$1" 2>"$O/tar.err"; [ $? -le 1 ]; }`,
    `size() { wc -c < "$O/b.tgz" | tr -d ' '; }`,
    `cat "$L" "$X" > "$O/all"; T=full`,
    `if ! pack "$O/all" || [ "$(size)" -gt "$MAX" ]; then T=essential; N=$(wc -l < "$L" | tr -d ' '); `
    + `pack "$L" || { echo "tar failed: $(tail -c 300 "$O/tar.err")" >&2; exit 1; }; `
    + `[ "$(size)" -le "$MAX" ] || { echo "the sign-in files are $(size) bytes compressed, over the cap of $MAX even without IndexedDB and Session Storage" >&2; exit 3; }; fi`,
    `echo "entries=$N"; echo "tier=$T"; echo "bytes=$(size)"`,
  ].join("\n");
}

/** The restore, run in the VM: the archive (already uploaded to VM_DIR/r.tgz) unpacked over /, then removed. */
export const LOGIN_RESTORE_COMMAND = `F=${VM_DIR}/r.tgz; tar xzf "$F" -C / 2>"${VM_DIR}/tar.err"; rc=$?; `
  + `[ $rc -eq 0 ] || tail -c 300 "${VM_DIR}/tar.err" >&2; rm -rf ${VM_DIR}; exit $rc`;

const kvOf = (stdout: string) => Object.fromEntries(stdout.split("\n").map((l) => l.trim()).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const why = (r: { stdout: string; stderr: string; exitCode: number }) => (r.stderr || r.stdout).trim().slice(-400) || `exit ${r.exitCode}`;

/** The copies kept for this instance's computers (<.polpo>/computer-logins). */
export class ComputerLoginBackups {
  private readonly dir: string;
  private key?: Buffer;
  /** One backup or restore at a time per computer (this process). */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(polpoDir: string, private readonly opts: { key?: Buffer; now?: () => number } = {}) {
    this.dir = join(polpoDir, COMPUTER_LOGINS_DIR);
  }

  private now(): number { return (this.opts.now ?? Date.now)(); }
  private keyOf(): Buffer { return (this.key ??= this.opts.key ?? resolveKey()); }
  private bin(id: string): string { return join(this.dir, `${id}.bin`); }
  private meta(id: string): string { return join(this.dir, `${id}.json`); }

  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.chains.set(id, run.catch(() => undefined));
    return run;
  }

  /** What is kept for a computer (undefined: nothing, and no failure recorded). */
  info(computerId: string): LoginBackupInfo | undefined {
    try {
      const m = JSON.parse(readFileSync(this.meta(computerId), "utf8")) as LoginBackupInfo;
      return { ...m, computerId, ...(m.at && !existsSync(this.bin(computerId)) ? { at: undefined, bytes: undefined } : {}) };
    } catch { return undefined; }
  }

  has(computerId: string): boolean {
    return existsSync(this.bin(computerId));
  }

  private writeMeta(computerId: string, next: LoginBackupInfo): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.meta(computerId)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, this.meta(computerId));
  }

  private recordError(computerId: string, error: string): void {
    const cur = this.info(computerId) ?? { computerId };
    this.writeMeta(computerId, { ...cur, computerId, lastError: error.slice(0, 500), lastErrorAt: new Date(this.now()).toISOString() });
  }

  /** Take the copy now (the machine runs). Never throws: a failure is recorded and returned. */
  backup(computerId: string, host: LoginHost, sources: LoginSources): Promise<{ ok: boolean; info?: LoginBackupInfo; error?: string; empty?: boolean }> {
    return this.serial(computerId, async () => {
      try {
        const r = await host.exec(loginBackupCommand(sources), { timeoutMs: 180_000 });
        if (r.exitCode !== 0) throw new Error(why(r));
        const kv = kvOf(r.stdout);
        const entries = Number(kv.entries) || 0;
        const profiles = (kv.profiles ?? "").split(/\s+/).filter(Boolean);
        const sourceList = [...sources.cliDirs, ...(sources.browserProfiles ? [LOGIN_BROWSER_PROFILES] : [])];
        if (entries === 0) {
          // nothing signed in on it (yet): a copy kept from before stays
          await host.exec(`rm -rf ${VM_DIR}`, { timeoutMs: 15_000 }).catch(() => undefined);
          return { ok: true, empty: true, ...(this.info(computerId) ? { info: this.info(computerId) } : {}) };
        }
        let data: Uint8Array;
        try {
          data = await host.readFile(`${VM_DIR}/b.tgz`);
        } finally {
          await host.exec(`rm -rf ${VM_DIR}`, { timeoutMs: 15_000 }).catch(() => undefined);
        }
        if (data.byteLength > LOGIN_BACKUP_MAX_BYTES) throw new Error(`the archive is ${data.byteLength} bytes, over the cap of ${LOGIN_BACKUP_MAX_BYTES}`);
        const sealed = encrypt(Buffer.from(data), this.keyOf());
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const tmp = `${this.bin(computerId)}.${process.pid}.tmp`;
        writeFileSync(tmp, sealed, { mode: 0o600 });
        renameSync(tmp, this.bin(computerId));
        try { chmodSync(this.bin(computerId), 0o600); } catch { /* best effort */ }
        const prev = this.info(computerId);
        const info: LoginBackupInfo = {
          computerId, at: new Date(this.now()).toISOString(), bytes: sealed.byteLength, entries,
          tier: kv.tier === "essential" ? "essential" : "full", sources: sourceList, profiles,
          ...(prev?.restoredAt ? { restoredAt: prev.restoredAt } : {}),
        };
        this.writeMeta(computerId, info);
        return { ok: true, info };
      } catch (err) {
        const error = `The sign-ins could not be copied: ${(err as Error).message ?? String(err)}`;
        this.recordError(computerId, error);
        return { ok: false, error };
      }
    });
  }

  /** Put the copy back on a (new) machine. Never throws. `restored: false` without error: nothing kept. */
  restore(computerId: string, host: LoginHost): Promise<{ restored: boolean; error?: string; info?: LoginBackupInfo }> {
    return this.serial(computerId, async () => {
      if (!this.has(computerId)) return { restored: false };
      try {
        const plain = decrypt(readFileSync(this.bin(computerId)), this.keyOf());
        const mk = await host.exec(`umask 077; rm -rf ${VM_DIR}; mkdir -p ${VM_DIR} && chmod 700 ${VM_DIR}`, { timeoutMs: 30_000 });
        if (mk.exitCode !== 0) throw new Error(why(mk));
        await host.writeFile(`${VM_DIR}/r.tgz`, new Uint8Array(plain));
        const r = await host.exec(LOGIN_RESTORE_COMMAND, { timeoutMs: 180_000 });
        if (r.exitCode !== 0) throw new Error(why(r));
        const cur = this.info(computerId) ?? { computerId };
        const { lastError: _e, lastErrorAt: _a, ...rest } = cur;
        const info = { ...rest, computerId, restoredAt: new Date(this.now()).toISOString() };
        this.writeMeta(computerId, info);
        return { restored: true, info };
      } catch (err) {
        await host.exec(`rm -rf ${VM_DIR}`, { timeoutMs: 15_000 }).catch(() => undefined);
        const error = `The sign-ins could not be put back: ${(err as Error).message ?? String(err)}`;
        this.recordError(computerId, error);
        return { restored: false, error };
      }
    });
  }

  /** Delete what is kept for a computer (persistLogins turned off, the computer deleted). */
  remove(computerId: string): void {
    rmSync(this.bin(computerId), { force: true });
    rmSync(this.meta(computerId), { force: true });
  }
}

// ── This process ───────────────────────────────────────────────────────

const stores = new Map<string, ComputerLoginBackups>();
/** The copies of an instance (one store per .polpo directory and process). */
export function computerLoginBackups(polpoDir: string): ComputerLoginBackups {
  let s = stores.get(polpoDir);
  if (!s) { s = new ComputerLoginBackups(polpoDir); stores.set(polpoDir, s); }
  return s;
}

let sourcesFor: ((c: ComputerConfig) => LoginSources) | undefined;
const dirty = new Map<string, number>();

/** The server: which CLI accounts are bound to each computer (task runners take no copies). */
export function configureComputerLogins(opts: { sourcesFor: (c: ComputerConfig) => LoginSources }): void {
  sourcesFor = opts.sourcesFor;
}

/** The sources of a computer (undefined: this process takes no copies). */
export function computerLoginSources(c: ComputerConfig): LoginSources | undefined {
  return sourcesFor?.(c);
}

/** Something on the computer may have signed in (a CLI account seen signed in, a run ended): copied soon. */
export function markComputerLoginsDirty(computerId: string, at = Date.now()): void {
  if (!dirty.has(computerId)) dirty.set(computerId, at);
}

/** When the computer was marked dirty (undefined: not since its last copy). */
export function computerLoginsDirtySince(computerId: string): number | undefined {
  return dirty.get(computerId);
}

export function clearComputerLoginsDirty(computerId: string): void {
  dirty.delete(computerId);
}

/** A driver as a LoginHost. */
export function loginHostOf(driver: { exec(command: string, opts: { timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut?: boolean }>; readFile(path: string): Promise<Uint8Array>; writeFile(path: string, data: Uint8Array): Promise<void> }): LoginHost {
  return {
    exec: async (command, o = {}) => {
      const r = await driver.exec(command, { timeoutMs: o.timeoutMs });
      return { exitCode: r.timedOut ? 124 : r.exitCode, stdout: r.stdout, stderr: r.stderr };
    },
    readFile: (path) => driver.readFile(path),
    writeFile: (path, data) => driver.writeFile(path, data),
  };
}

/**
 * A new machine was made from the computer's image (recover, reset, a VM lost at the provider):
 * its sign-ins are put back, when a copy is kept and persistLogins is not false. Never throws.
 */
export async function restoreComputerLogins(polpoDir: string, c: ComputerConfig, host: LoginHost, log?: (level: "info" | "warn", message: string) => void): Promise<void> {
  if (!computerPersistsLogins(c)) return;
  const store = computerLoginBackups(polpoDir);
  if (!store.has(c.id)) return;
  const r = await store.restore(c.id, host);
  if (r.restored) log?.("info", `Sign-ins put back on the new machine (copy of ${r.info?.at ?? "an earlier run"}${r.info?.profiles?.length ? `; browser profiles ${r.info.profiles.join(", ")}` : ""})`);
  else if (r.error) log?.("warn", `${r.error}. Sign in again, or POST /computers/${c.id}/logins/restore`);
}

/**
 * Take a copy now when one is due: none yet, older than LOGIN_BACKUP_REFRESH_MS, or marked dirty
 * (at least LOGIN_BACKUP_DIRTY_DELAY_MS ago, unless `force`). Server only (it knows the sources).
 */
export async function backupComputerLoginsIfDue(polpoDir: string, c: ComputerConfig, host: LoginHost, o: { force?: boolean; now?: number } = {}): Promise<{ ok: boolean; skipped?: boolean; error?: string; info?: LoginBackupInfo }> {
  if (!computerPersistsLogins(c)) return { ok: true, skipped: true };
  const sources = computerLoginSources(c);
  if (!sources) return { ok: true, skipped: true };
  const now = o.now ?? Date.now();
  const store = computerLoginBackups(polpoDir);
  const info = store.info(c.id);
  const last = info?.at ? Date.parse(info.at) : undefined;
  const since = dirty.get(c.id);
  const due = o.force || last === undefined || now - last >= LOGIN_BACKUP_REFRESH_MS || (since !== undefined && now - since >= LOGIN_BACKUP_DIRTY_DELAY_MS);
  // a failure is retried after a while, not every tick
  const failedAt = info?.lastErrorAt ? Date.parse(info.lastErrorAt) : undefined;
  if (!o.force && failedAt !== undefined && (last === undefined || failedAt > last) && now - failedAt < 30 * 60_000 && since === undefined) return { ok: true, skipped: true };
  if (!due) return { ok: true, skipped: true };
  dirty.delete(c.id);
  const r = await store.backup(c.id, host, sources);
  return { ok: r.ok, ...(r.info ? { info: r.info } : {}), ...(r.error ? { error: r.error } : {}) };
}

/**
 * The server's upkeep of the copies, every few minutes: each running remote computer that keeps
 * its sign-ins gets a copy when one is due (none yet, older than LOGIN_BACKUP_REFRESH_MS, or marked
 * dirty a little while ago). Never starts a machine; one computer at a time.
 */
export class ComputerLoginKeeper {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly deps: {
    polpoDir: () => string;
    computers: () => readonly ComputerConfig[];
    /** Whether the computer runs now, and fn on its machine (never starts it). */
    isRunning: (c: ComputerConfig) => boolean;
    whenRunning: <T>(c: ComputerConfig, fn: (host: LoginHost) => Promise<T>) => Promise<T | undefined>;
    log?: (level: "info" | "warn", message: string) => void;
  }, private readonly everyMs = 5 * 60_000) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const c of this.deps.computers()) {
        if (!computerPersistsLogins(c) || !this.deps.isRunning(c)) continue;
        const r = await this.deps.whenRunning(c, (host) => backupComputerLoginsIfDue(this.deps.polpoDir(), c, host)).catch((err) => ({ ok: false, error: (err as Error).message }));
        if (r && !r.ok && r.error) this.deps.log?.("warn", `Computer "${c.id}": ${r.error}`);
      }
    } finally {
      this.running = false;
    }
  }
}

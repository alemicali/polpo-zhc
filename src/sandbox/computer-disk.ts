/**
 * A remote computer's disk, without SSH: what fills it (df of / and /tmp, the biggest directories,
 * files deleted but still held open, Polpo's own leftovers in /tmp) and a cleaner that removes only
 * what is safe to lose. Everything runs as one shell script through the computer's provider driver
 * (driver.exec, as tailnet-egress.ts and remote.ts do): nothing is written to the disk while it
 * runs (it may be full), and nothing of this server (its environment, its secrets) goes in.
 *
 * Clean targets:
 *   polpo-temp          Polpo's transfer tarballs and stderr files in /tmp (/tmp/.polpo-up-*.tgz,
 *                       .polpo-back-*.tgz, .polpo-stderr-*) older than 10 minutes (a transfer in flight
 *                       is younger). Never the sync markers (.polpo-context-*) a run still needs.
 *   browser-cache       Chrome / Chromium cache directories (Cache, Code Cache, GPUCache, Service
 *                       Worker/CacheStorage) under a browser's directory. NEVER profile data: cookies,
 *                       Login Data, Local Storage, Session Storage, IndexedDB, History, Preferences.
 *   apt-cache           apt's downloaded packages and package caches (/var/cache/apt: what apt-get
 *                       clean removes).
 *   tmp-older-than-1d   regular files in /tmp not modified for a day, except sockets, X/ICE/tmux and
 *                       systemd private directories and Polpo's markers.
 * Every target skips files a process holds open (removing them would free nothing and could break it).
 */
import type { RemoteDriver } from "./remote-adapters.js";

export const DISK_CLEAN_TARGETS = ["polpo-temp", "browser-cache", "apt-cache", "tmp-older-than-1d"] as const;
export type DiskCleanTarget = (typeof DISK_CLEAN_TARGETS)[number];

/** Chrome / Chromium cache directory names (only under a browser's directory). */
export const BROWSER_CACHE_DIRS = ["Cache", "Code Cache", "GPUCache", "Service Worker/CacheStorage"] as const;
/** Profile data a clean never touches, even if found inside a cache directory. */
export const BROWSER_PROFILE_KEEP = ["Cookies", "Login Data", "Local Storage", "Session Storage", "IndexedDB", "History", "Preferences", "Web Data", "Bookmarks"] as const;

/** Output caps of POST /computers/:id/exec (each of stdout and stderr). */
export const EXEC_OUTPUT_CAP = 64 * 1024;
export const EXEC_MAX_TIMEOUT_MS = 120_000;
export const EXEC_DEFAULT_TIMEOUT_MS = 30_000;
/** The disk report and the clean walk the whole root filesystem: give them time. */
export const DISK_SCRIPT_TIMEOUT_MS = 110_000;

export interface DiskFilesystem {
  /** Asked for: "/" or "/tmp". */
  path: string;
  filesystem: string;
  mount: string;
  sizeBytes: number;
  usedBytes: number;
  availBytes: number;
  usedPercent: number;
}

export interface DiskReport {
  computerId: string;
  remoteId: string;
  at: string;
  filesystems: DiskFilesystem[];
  /** The biggest directories on the root filesystem (du -x, four levels deep), biggest first. */
  top: Array<{ path: string; bytes: number }>;
  /** Files deleted but still held open by a process (their space comes back when it closes them). */
  deletedOpen: Array<{ pid: number; command: string; path: string; bytes: number }>;
  /** Polpo's files in /tmp (transfer tarballs, markers). */
  polpoTemp: Array<{ path: string; bytes: number; modifiedAt: string }>;
  /** What each clean target would remove now (files, bytes). */
  reclaimable: Record<DiskCleanTarget, { files: number; bytes: number }>;
}

export interface DiskCleanResult {
  computerId: string;
  remoteId: string;
  at: string;
  targets: DiskCleanTarget[];
  /** Space that came back on / (available after − before). */
  freedBytes: number;
  /** What was removed per target (bytes as listed before removing). */
  removed: Partial<Record<DiskCleanTarget, { files: number; bytes: number }>>;
  before?: DiskFilesystem;
  after?: DiskFilesystem;
}

/** Parse targets: unknown names are an error; none → every target. */
export function parseCleanTargets(input: unknown): DiskCleanTarget[] {
  if (input === undefined || input === null) return [...DISK_CLEAN_TARGETS];
  if (!Array.isArray(input) || input.some((t) => typeof t !== "string")) throw new Error(`targets must be a list of: ${DISK_CLEAN_TARGETS.join(", ")}`);
  const unknown = input.filter((t) => !(DISK_CLEAN_TARGETS as readonly string[]).includes(t as string));
  if (unknown.length) throw new Error(`Unknown clean target ${unknown.join(", ")}: choose among ${DISK_CLEAN_TARGETS.join(", ")}`);
  if (!input.length) throw new Error("targets is empty: leave it out to clean every target");
  return DISK_CLEAN_TARGETS.filter((t) => input.includes(t));
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The shared part of both scripts: the test root (POLPO_DISK_ROOT, tests only: an empty prefix on a
 * computer), sudo when it is passwordless (to see /root and /var/cache/apt), the set of open files,
 * and one function per target listing its candidate files as "size<TAB>path".
 */
function prelude(): string {
  const cacheNames = BROWSER_CACHE_DIRS.filter((d) => !d.includes("/")).map((d) => `-name ${sq(d)}`).join(" -o ");
  const cachePaths = BROWSER_CACHE_DIRS.filter((d) => d.includes("/")).map((d) => `-path ${sq(`*/${d}`)}`).join(" -o ");
  const keepNames = BROWSER_PROFILE_KEEP.map((n) => `! -name ${sq(`${n}*`)} ! -path ${sq(`*/${n}/*`)}`).join(" ");
  return [
    `R="\${POLPO_DISK_ROOT:-}"`,
    // passwordless sudo where there is one (Daytona's user has it); never in tests (a root is set)
    `S=""; if [ -z "$R" ] && [ "$(id -u)" != 0 ] && sudo -n true 2>/dev/null; then S="sudo -n"; fi`,
    // files some process holds open (in memory: the disk may be full)
    `OPEN=$($S find /proc/[0-9]*/fd -maxdepth 1 -type l -printf '%l\\n' 2>/dev/null | sort -u)`,
    // size<TAB>path lines on stdin → those not held open
    `pick() { awk 'NR==FNR{o[$0]=1;next} { p=substr($0, index($0, "\\t")+1); if (!(p in o)) print }' <(printf '%s\\n' "$OPEN") -; }`,
    `c_polpo_temp() { $S find "$R/tmp/" -maxdepth 1 -type f \\( -name '.polpo-up-*.tgz' -o -name '.polpo-back-*.tgz' -o -name '.polpo-stderr-*' \\) -mmin +10 -printf '%s\\t%p\\n' 2>/dev/null; }`,
    // cache directories under a browser's directory (Chrome, Chromium, agent-browser, Playwright…)
    `c_browser_cache() {`,
    `  $S find "$R/root" "$R/home" "$R/tmp/" "$R/opt" -xdev -maxdepth 10 -type d \\( ${cacheNames} -o ${cachePaths} \\) \\( -ipath '*chrom*' -o -ipath '*browser*' -o -ipath '*playwright*' -o -ipath '*puppeteer*' \\) -prune -print 2>/dev/null \\`,
    `  | while IFS= read -r d; do $S find "$d" -type f ${keepNames} -printf '%s\\t%p\\n' 2>/dev/null; done; }`,
    `c_apt_cache() { $S find "$R/var/cache/apt" -type f \\( -name '*.deb' -o -name '*.bin' -o -name '*.bin.*' \\) -printf '%s\\t%p\\n' 2>/dev/null; }`,
    `c_tmp_old() { $S find "$R/tmp/" -xdev -mindepth 1 -type f -mtime +0 ! -name '.polpo-*' ! -name '.X*-lock' ! -path '*/.X11-unix/*' ! -path '*/.ICE-unix/*' ! -path '*/.font-unix/*' ! -path '*/tmux-*' ! -path '*/systemd-private-*' ! -path '*/snap-private-tmp/*' -printf '%s\\t%p\\n' 2>/dev/null; }`,
    `cands() { case "$1" in polpo-temp) c_polpo_temp;; browser-cache) c_browser_cache;; apt-cache) c_apt_cache;; tmp-older-than-1d) c_tmp_old;; esac | pick; }`,
    `count() { awk -F'\\t' -v t="$1" '$0!=""{n++; s+=$1} END{printf "T|%s|%d|%.0f\\n", t, n, s}'; }`,
    `dfline() { df -Pk "$1" 2>/dev/null | awk -v a="$2" 'NR==2{printf "DF|%s|%s|%s|%s|%s|%s\\n", a, $1, $2, $3, $4, $6}'; }`,
  ].join("\n");
}

/** The read-only report (one line per fact, prefixed; paths last so a "|" in one cannot shift fields). */
export function diskReportScript(): string {
  return [
    prelude(),
    `dfline "$R/" /; dfline "$R/tmp/" /tmp`,
    `$S du -xk -d 4 "$R/" 2>/dev/null | sort -rn | head -n 40 | awk -F'\\t' '{printf "DU|%s|%s\\n", $1, $2}'`,
    `$S find /proc/[0-9]*/fd -maxdepth 1 -type l -lname '* (deleted)' -printf '%p\\t%l\\n' 2>/dev/null | while IFS="$(printf '\\t')" read -r fd l; do`,
    `  case "$l" in /memfd:*|/dev/*|*SYSV*) continue;; esac`,
    `  s=$($S stat -L -c %s "$fd" 2>/dev/null || echo 0); [ "\${s:-0}" -ge 1048576 ] 2>/dev/null || continue`,
    `  p=\${fd#/proc/}; p=\${p%%/*}; c=$(cat /proc/$p/comm 2>/dev/null | tr '|' ' ')`,
    `  printf 'DEL|%s|%s|%s|%s\\n' "$p" "$s" "$c" "\${l% (deleted)}"`,
    `done | sort -t'|' -k3 -rn | head -n 30`,
    `$S find "$R/tmp/" -maxdepth 1 -type f -name '.polpo-*' -printf 'POLPO|%s|%T@|%p\\n' 2>/dev/null | head -n 200`,
    ...DISK_CLEAN_TARGETS.map((t) => `cands ${t} | count ${t}`),
    `echo END`,
  ].join("\n");
}

/** The clean: lists each target's files (not held open), removes them, reports what went and df before/after. */
export function diskCleanScript(targets: readonly DiskCleanTarget[]): string {
  for (const t of targets) if (!(DISK_CLEAN_TARGETS as readonly string[]).includes(t)) throw new Error(`Unknown clean target ${t}`);
  return [
    prelude(),
    `dfline "$R/" before`,
    ...targets.map((t) => [
      `L=$(cands ${t})`,
      `printf '%s\\n' "$L" | count ${t}`,
      `[ -n "$L" ] && printf '%s\\n' "$L" | cut -f2- | $S xargs -r -d '\\n' rm -f -- 2>/dev/null`,
    ].join("\n")),
    // cache directories emptied above are left in place (the browser expects them)
    `dfline "$R/" after`,
    `echo END`,
  ].join("\n");
}

function lastField(line: string, fixed: number): string[] {
  const parts = line.split("|");
  return [...parts.slice(0, fixed), parts.slice(fixed).join("|")];
}

function parseDf(fields: string[]): DiskFilesystem {
  const [, path, filesystem, size, used, avail, mount] = fields;
  const sizeBytes = Number(size) * 1024;
  const usedBytes = Number(used) * 1024;
  return {
    path: path!, filesystem: filesystem!, mount: mount!, sizeBytes, usedBytes, availBytes: Number(avail) * 1024,
    usedPercent: sizeBytes > 0 ? Math.round((usedBytes / sizeBytes) * 1000) / 10 : 0,
  };
}

const emptyReclaimable = (): DiskReport["reclaimable"] =>
  Object.fromEntries(DISK_CLEAN_TARGETS.map((t) => [t, { files: 0, bytes: 0 }])) as DiskReport["reclaimable"];

/** Strip the test root from paths (tests run the scripts under POLPO_DISK_ROOT). */
const unroot = (path: string, root: string) => (root && path.startsWith(root) ? path.slice(root.length) || "/" : path);

export function parseDiskReport(stdout: string, meta: { computerId: string; remoteId: string; root?: string }): DiskReport {
  const root = meta.root ?? "";
  const report: DiskReport = {
    computerId: meta.computerId, remoteId: meta.remoteId, at: new Date().toISOString(),
    filesystems: [], top: [], deletedOpen: [], polpoTemp: [], reclaimable: emptyReclaimable(),
  };
  for (const line of stdout.split("\n")) {
    if (line.startsWith("DF|")) {
      const df = parseDf(lastField(line, 6));
      report.filesystems.push({ ...df, mount: unroot(df.mount, root) });
    } else if (line.startsWith("DU|")) {
      const [, kb, path] = lastField(line, 2);
      if (path) report.top.push({ path: unroot(path.replace(/\/+$/, "") || "/", root), bytes: Number(kb) * 1024 });
    } else if (line.startsWith("DEL|")) {
      const [, pid, bytes, command, path] = lastField(line, 4);
      report.deletedOpen.push({ pid: Number(pid), bytes: Number(bytes), command: command ?? "", path: path ?? "" });
    } else if (line.startsWith("POLPO|")) {
      const [, bytes, epoch, path] = lastField(line, 3);
      report.polpoTemp.push({ path: unroot(path ?? "", root), bytes: Number(bytes), modifiedAt: new Date(Number(epoch) * 1000).toISOString() });
    } else if (line.startsWith("T|")) {
      const [, target, files, bytes] = lastField(line, 3);
      if ((DISK_CLEAN_TARGETS as readonly string[]).includes(target!)) report.reclaimable[target as DiskCleanTarget] = { files: Number(files), bytes: Number(bytes) };
    }
  }
  report.top = report.top.filter((t) => t.path !== "/").slice(0, 30);
  report.polpoTemp.sort((a, b) => b.bytes - a.bytes);
  return report;
}

export function parseDiskClean(stdout: string, meta: { computerId: string; remoteId: string; targets: DiskCleanTarget[]; root?: string }): DiskCleanResult {
  const out: DiskCleanResult = { computerId: meta.computerId, remoteId: meta.remoteId, at: new Date().toISOString(), targets: meta.targets, freedBytes: 0, removed: {} };
  for (const line of stdout.split("\n")) {
    if (line.startsWith("DF|")) {
      const df = parseDf(lastField(line, 6));
      const view = { ...df, path: "/", mount: unroot(df.mount, meta.root ?? "") };
      if (df.path === "before") out.before = view; else if (df.path === "after") out.after = view;
    } else if (line.startsWith("T|")) {
      const [, target, files, bytes] = lastField(line, 3);
      if ((meta.targets as string[]).includes(target!)) out.removed[target as DiskCleanTarget] = { files: Number(files), bytes: Number(bytes) };
    }
  }
  if (out.before && out.after) out.freedBytes = Math.max(0, out.after.availBytes - out.before.availBytes);
  // df may not see it yet (or another writer took the space): what was removed, at least
  if (!out.freedBytes) out.freedBytes = Object.values(out.removed).reduce((s, r) => s + (r?.bytes ?? 0), 0);
  return out;
}

/** The disk report of a running machine. */
export async function readDisk(driver: RemoteDriver, computerId: string): Promise<DiskReport> {
  const r = await driver.exec(diskReportScript(), { timeoutMs: DISK_SCRIPT_TIMEOUT_MS });
  if (!r.stdout.includes("END") && !r.stdout.includes("DF|")) {
    throw new Error(r.timedOut ? "The disk report timed out" : `The disk report failed: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.exitCode}`}`);
  }
  return parseDiskReport(r.stdout, { computerId, remoteId: driver.remoteId });
}

/** Clean targets on a running machine. */
export async function cleanDisk(driver: RemoteDriver, computerId: string, targets: DiskCleanTarget[]): Promise<DiskCleanResult> {
  const r = await driver.exec(diskCleanScript(targets), { timeoutMs: DISK_SCRIPT_TIMEOUT_MS });
  if (!r.stdout.includes("T|") && !r.stdout.includes("END")) {
    throw new Error(r.timedOut ? "The clean timed out" : `The clean failed: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.exitCode}`}`);
  }
  return parseDiskClean(r.stdout, { computerId, remoteId: driver.remoteId, targets });
}

/** Cap one output stream (UTF-8 bytes) for the exec route. */
export function capOutput(s: string, cap = EXEC_OUTPUT_CAP): { text: string; truncated: boolean; bytes: number } {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= cap) return { text: s, truncated: false, bytes: buf.length };
  // never cut a multi-byte character in half
  let end = cap;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true, bytes: buf.length };
}

/** "No space left on device" as the providers and tools word it. */
export function isNoSpaceError(message: string): boolean {
  return /ENOSPC|No space left on device|disk quota exceeded|not enough space on (the )?disk/i.test(message);
}

/** The task error for a full disk: names the computer (or sandbox) and, for a computer, where to look. */
export function diskFullMessage(machine: { computerId?: string; name: string }, detail: string): string {
  const head = `disco pieno su ${machine.name}: the disk is full (${detail.trim().slice(0, 200)}).`;
  const id = machine.computerId;
  if (!id) return `${head} A new sandbox starts with an empty disk: run the task again.`;
  return `${head} See what fills it and remove temporary files: dashboard → Computers → ${id} → Disco, `
    + `GET /api/v1/computers/${id}/disk and POST /api/v1/computers/${id}/disk/clean (MCP polpo_computer_disk / polpo_computer_disk_clean).`;
}

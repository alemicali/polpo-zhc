/**
 * Operator control of a remote computer (Daytona, E2B): what a person (the owner, an admin) does
 * on its machine from the dashboard, the API, MCP or Polpo's chat, next to the agents.
 *
 *   - Files: list a directory (name, type, size, mtime, mode; the disk it is on; mount points,
 *     volumes under /volumes highlighted), preview a text file (capped), download, upload (capped),
 *     delete (confirm), mkdir, move. Through the provider's file API (readFile / writeFile) for
 *     contents and short shell commands (find, stat, du, rm, mkdir, mv) for the rest: the drivers
 *     have no listing API. Every path is absolute and normalized; `..`, `//`, NUL and control
 *     characters are refused before anything runs, and the system's top directories cannot be deleted.
 *   - Computer use: a screenshot of its desktop (PNG of the virtual display :99), input (click,
 *     double click, move, type, key, scroll with xdotool) and opening a URL in a browser window on
 *     the desktop. The same display the agents' headed browsers and the live view use (desktop.ts);
 *     input and browser are allowed only to the person holding the computer (take control first):
 *     the routes check it, never the agent's turn.
 *
 * No secret is ever sent: commands carry paths and coordinates, never the server's environment.
 */
import { posix } from "node:path";
import { DESKTOP_DIR, DESKTOP_DISPLAY } from "./desktop.js";
import { SANDBOX_CHROME_PATH } from "../tools/agent-chrome.js";

/** What these operations need of a machine: a computer's driver. */
export interface OperatorHost {
  exec(command: string, opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
}

export type OperatorErrorCode = "INVALID_PATH" | "NOT_FOUND" | "CONFLICT" | "FORBIDDEN" | "TOO_LARGE" | "NOT_A_DIRECTORY" | "IS_A_DIRECTORY" | "NO_DISPLAY" | "VALIDATION_ERROR" | "FAILED";

export class OperatorError extends Error {
  constructor(public readonly code: OperatorErrorCode, message: string) { super(message); this.name = "OperatorError"; }
}

/** Longest path accepted (PATH_MAX). */
export const MAX_PATH_LENGTH = 4096;
/** Text preview: at most this many bytes of a file are returned. */
export const PREVIEW_MAX_BYTES = 256 * 1024;
/** Download through the API: larger files are refused (copy them with SSH, or split them). */
export const DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** Upload through the API. */
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
/** Entries listed per directory (the answer says when there are more). */
export const LIST_MAX_ENTRIES = 2000;
/** Where volumes are mounted in a computer's machine. */
export const VOLUMES_ROOT = "/volumes";

/** Paths that are never deleted or moved (their contents can be). */
export const PROTECTED_PATHS: ReadonlySet<string> = new Set([
  "/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/libx32", "/media", "/mnt", "/opt", "/proc", "/root",
  "/run", "/sbin", "/srv", "/sys", "/tmp", "/usr", "/var", VOLUMES_ROOT,
]);

export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * An absolute, normalized path, or an error: no relative path, no `.` or `..` segment, no empty
 * segment (`//`), no NUL or control character, at most MAX_PATH_LENGTH. A trailing slash is dropped
 * ("/home/x/" is "/home/x"). What is accepted is exactly what runs.
 */
export function safeRemotePath(raw: unknown, what = "path"): string {
  if (typeof raw !== "string" || !raw) throw new OperatorError("INVALID_PATH", `${what} is required (an absolute path, e.g. /home/daytona)`);
  if (raw.length > MAX_PATH_LENGTH) throw new OperatorError("INVALID_PATH", `${what} is longer than ${MAX_PATH_LENGTH} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new OperatorError("INVALID_PATH", `${what} contains control characters`);
  if (!raw.startsWith("/")) throw new OperatorError("INVALID_PATH", `${what} must be absolute (start with /)`);
  const trimmed = raw.length > 1 ? raw.replace(/\/$/, "") : raw;
  const segments = trimmed.split("/").slice(1);
  if (trimmed !== "/" && segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new OperatorError("INVALID_PATH", `${what} must be normalized: no "..", "." or empty segments`);
  }
  if (posix.normalize(trimmed) !== trimmed) throw new OperatorError("INVALID_PATH", `${what} must be normalized`);
  return trimmed;
}

/** A file name for a new entry (upload, mkdir): one segment, no slash. */
export function safeName(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new OperatorError("VALIDATION_ERROR", "name is required");
  const name = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (name.includes("/") || name === "." || name === ".." || /[\u0000-\u001f\u007f]/.test(name) || name.length > 255) {
    throw new OperatorError("VALIDATION_ERROR", "name must be one file name (no /, at most 255 characters)");
  }
  return name;
}

export function isVolumePath(path: string): boolean {
  return path === VOLUMES_ROOT || path.startsWith(`${VOLUMES_ROOT}/`);
}

export type RemoteEntryType = "file" | "dir" | "link" | "other";

export interface RemoteFileEntry {
  name: string;
  path: string;
  type: RemoteEntryType;
  /** Bytes (a directory's own entry size unless sizes were asked: then everything under it, same disk). */
  size: number;
  /** du -sb of a directory (sizes=1), when it answered in time. */
  totalSize?: number;
  /** ISO time of the last change. */
  mtime: string;
  /** Octal permission bits ("755"). */
  mode: string;
  /** A symbolic link's target. */
  target?: string;
  /** A mount point (a volume, a provider disk). */
  mount?: boolean;
  /** Under /volumes (a Polpo volume). */
  volume?: boolean;
}

export interface RemoteDiskUsage {
  /** The mount the listed directory is on. */
  mount: string;
  sizeBytes: number;
  usedBytes: number;
  availBytes: number;
  /** used / size, 0..100. */
  usedPercent: number;
}

export interface RemoteDirListing {
  path: string;
  parent?: string;
  entries: RemoteFileEntry[];
  /** More entries than LIST_MAX_ENTRIES: the rest is not listed. */
  truncated: boolean;
  disk?: RemoteDiskUsage;
  /** Mount points under the listed directory and the volumes (for highlighting). */
  mounts: string[];
  /** Whether sizes (du) were computed, and finished in time. */
  sizes?: "computed" | "partial";
}

const TYPE: Record<string, RemoteEntryType> = { f: "file", d: "dir", l: "link" };

/** `ls` of a directory: find -printf records (\0-separated), df of its disk, the mount table. */
export function listCommand(path: string, sizes: boolean): string {
  return `P=${q(path)}; `
    + `[ -e "$P" ] || { echo "no such directory: $P" >&2; exit 3; }; [ -d "$P" ] || { echo "not a directory: $P" >&2; exit 4; }; `
    + `[ -r "$P" ] && [ -x "$P" ] || { echo "permission denied: $P" >&2; exit 5; }; `
    + `find -H "$P" -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%m\\t%l\\t%f\\0' 2>/dev/null | head -z -n ${LIST_MAX_ENTRIES + 1}; `
    + `printf '\\n---df---\\n'; df -PB1 "$P" 2>/dev/null | tail -n 1; `
    + `printf '\\n---mounts---\\n'; awk '{print $2}' /proc/mounts 2>/dev/null; `
    + (sizes
      ? `printf '\\n---du---\\n'; find "$P" -mindepth 1 -maxdepth 1 -print0 2>/dev/null | head -z -n 500 | timeout 25 xargs -0 -r du -sxb -- 2>/dev/null; echo "du-exit=$?"; `
      : "")
    + `true`;
}

/** /proc/mounts escapes spaces and tabs as octal (\040). */
const unescapeMount = (s: string) => s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));

export function parseListing(path: string, stdout: string): RemoteDirListing {
  const at = (marker: string) => stdout.indexOf(`\n---${marker}---\n`);
  const dfAt = at("df");
  const records = (dfAt >= 0 ? stdout.slice(0, dfAt) : stdout).split("\0").filter((r) => r.length > 0);
  const truncated = records.length > LIST_MAX_ENTRIES;
  const section = (marker: string, next?: string) => {
    const start = at(marker);
    if (start < 0) return "";
    const from = start + marker.length + 8;
    const end = next ? at(next) : -1;
    return stdout.slice(from, end > from ? end : undefined);
  };
  const mountsAll = section("mounts", "du").split("\n").map((l) => unescapeMount(l.trim())).filter((l) => l.startsWith("/"));
  const mountSet = new Set(mountsAll);
  const join = (name: string) => (path === "/" ? `/${name}` : `${path}/${name}`);
  const entries: RemoteFileEntry[] = [];
  for (const rec of records.slice(0, LIST_MAX_ENTRIES)) {
    const parts = rec.replace(/^\n/, "").split("\t");
    if (parts.length < 6) continue;
    const [y, size, mtime, mode, target] = parts as [string, string, string, string, string];
    const name = parts.slice(5).join("\t");
    if (!name) continue;
    const full = join(name);
    const secs = Number(mtime);
    entries.push({
      name, path: full, type: TYPE[y] ?? "other", size: Number(size) || 0,
      mtime: Number.isFinite(secs) ? new Date(Math.round(secs * 1000)).toISOString() : new Date(0).toISOString(),
      mode, ...(y === "l" && target ? { target } : {}),
      ...(mountSet.has(full) ? { mount: true } : {}), ...(isVolumePath(full) ? { volume: true } : {}),
    });
  }
  const df = section("df", "mounts").trim().split(/\s+/);
  let disk: RemoteDiskUsage | undefined;
  if (df.length >= 6) {
    const [, total, used, avail] = df.map(Number) as [number, number, number, number];
    if ([total, used, avail].every(Number.isFinite) && total > 0) {
      disk = { mount: df.slice(5).join(" "), sizeBytes: total, usedBytes: used, availBytes: avail, usedPercent: Math.round((used / total) * 1000) / 10 };
    }
  }
  let sizes: RemoteDirListing["sizes"];
  if (at("du") >= 0) {
    const du = section("du");
    const totals = new Map<string, number>();
    for (const line of du.split("\n")) {
      const m = /^(\d+)\t(.+)$/.exec(line);
      if (m) totals.set(m[2]!, Number(m[1]));
    }
    for (const e of entries) {
      const t = totals.get(e.path);
      if (t !== undefined) e.totalSize = t;
    }
    sizes = /du-exit=0/.test(du) ? "computed" : "partial";
  }
  const prefix = path === "/" ? "/" : `${path}/`;
  const mounts = mountsAll.filter((m) => m !== path && (m.startsWith(prefix) || isVolumePath(m))).slice(0, 200);
  const parent = path === "/" ? undefined : posix.dirname(path);
  return { path, ...(parent ? { parent } : {}), entries, truncated, ...(disk ? { disk } : {}), mounts, ...(sizes ? { sizes } : {}) };
}

/** A command's failure as an OperatorError (exit 3: not found, 4: wrong type, 5: permission). */
function failure(r: { exitCode: number; stdout: string; stderr: string }, what: string): OperatorError {
  const why = (r.stderr || r.stdout).trim().slice(-400) || `exit ${r.exitCode}`;
  if (r.exitCode === 3) return new OperatorError("NOT_FOUND", why);
  if (r.exitCode === 4) return new OperatorError("NOT_A_DIRECTORY", why);
  if (r.exitCode === 5) return new OperatorError("FORBIDDEN", why);
  if (r.exitCode === 6) return new OperatorError("CONFLICT", why);
  if (r.exitCode === 7) return new OperatorError("IS_A_DIRECTORY", why);
  return new OperatorError("FAILED", `${what}: ${why}`);
}

export async function listDir(host: OperatorHost, rawPath: unknown, o: { sizes?: boolean } = {}): Promise<RemoteDirListing> {
  const path = safeRemotePath(rawPath);
  const r = await host.exec(listCommand(path, !!o.sizes), { timeoutMs: o.sizes ? 45_000 : 20_000 });
  if (r.exitCode !== 0) throw failure(r, `Listing ${path}`);
  return parseListing(path, r.stdout);
}

export interface RemoteStat { type: RemoteEntryType; size: number; mtime: string }

/** stat of one path; undefined when it does not exist. */
export async function statPath(host: OperatorHost, path: string, o: { follow?: boolean } = {}): Promise<RemoteStat | undefined> {
  const r = await host.exec(`P=${q(path)}; [ -e "$P" ] || [ -L "$P" ] || exit 3; stat ${o.follow ? "-L " : ""}-c '%F\t%s\t%Y' -- "$P"`, { timeoutMs: 15_000 });
  if (r.exitCode === 3) return undefined;
  if (r.exitCode !== 0) throw failure(r, `Reading ${path}`);
  const [kind = "", size = "0", mtime = "0"] = r.stdout.trim().split("\t");
  const type: RemoteEntryType = kind.startsWith("regular") ? "file" : kind === "directory" ? "dir" : kind === "symbolic link" ? "link" : "other";
  return { type, size: Number(size) || 0, mtime: new Date(Number(mtime) * 1000).toISOString() };
}

export interface RemoteFilePreview {
  path: string;
  size: number;
  mtime: string;
  /** Not text (a NUL byte or invalid UTF-8 in what was read): download it instead. */
  binary: boolean;
  /** Only the first PREVIEW_MAX_BYTES were read. */
  truncated: boolean;
  /** The text (absent when binary). */
  text?: string;
  /** A guess from the extension, for images the UI can show through download. */
  mime: string;
}

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", pdf: "application/pdf",
  json: "application/json", txt: "text/plain", md: "text/markdown", html: "text/html", css: "text/css", js: "text/javascript", csv: "text/csv",
  log: "text/plain", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
};

export function mimeOf(path: string): string {
  const ext = posix.extname(path).slice(1).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

/** The first bytes are text: no NUL, valid UTF-8 (a character cut at the end is fine). */
export function looksBinary(bytes: Uint8Array): boolean {
  if (bytes.subarray(0, 8192).includes(0)) return true;
  try {
    // a multibyte character cut by the cap is not binary: drop up to 3 trailing bytes
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, Math.max(0, bytes.length - 3)));
    return false;
  } catch {
    return true;
  }
}

export async function previewFile(host: OperatorHost, rawPath: unknown, max = PREVIEW_MAX_BYTES): Promise<RemoteFilePreview> {
  const path = safeRemotePath(rawPath);
  const st = await statPath(host, path, { follow: true });
  if (!st) throw new OperatorError("NOT_FOUND", `There is no file ${path}`);
  if (st.type === "dir") throw new OperatorError("IS_A_DIRECTORY", `${path} is a directory: list it instead`);
  const cap = Math.max(1, Math.min(max, PREVIEW_MAX_BYTES));
  const r = await host.exec(`head -c ${cap} -- ${q(path)} | base64 -w0`, { timeoutMs: 20_000 });
  if (r.exitCode !== 0) throw failure(r, `Reading ${path}`);
  const bytes = new Uint8Array(Buffer.from(r.stdout.trim(), "base64"));
  const binary = looksBinary(bytes);
  return {
    path, size: st.size, mtime: st.mtime, binary, truncated: st.size > bytes.length, mime: mimeOf(path),
    ...(binary ? {} : { text: new TextDecoder().decode(bytes) }),
  };
}

/** The whole file (provider file API), refused over `max` bytes. */
export async function downloadFile(host: OperatorHost, rawPath: unknown, max = DOWNLOAD_MAX_BYTES): Promise<{ path: string; bytes: Uint8Array; mime: string; size: number }> {
  const path = safeRemotePath(rawPath);
  const st = await statPath(host, path, { follow: true });
  if (!st) throw new OperatorError("NOT_FOUND", `There is no file ${path}`);
  if (st.type === "dir") throw new OperatorError("IS_A_DIRECTORY", `${path} is a directory: only files can be downloaded`);
  if (st.size > max) throw new OperatorError("TOO_LARGE", `${path} is ${st.size} bytes: downloads through the API stop at ${max} bytes (use SSH, or split it)`);
  const bytes = await host.readFile(path);
  return { path, bytes, mime: mimeOf(path), size: bytes.byteLength };
}

/** Write a file (its directory is created); an existing file only with overwrite, never a directory. */
export async function uploadFile(host: OperatorHost, rawPath: unknown, data: Uint8Array, o: { overwrite?: boolean } = {}): Promise<{ path: string; size: number; replaced: boolean }> {
  const path = safeRemotePath(rawPath);
  if (path === "/") throw new OperatorError("INVALID_PATH", "path must name a file");
  if (data.byteLength > UPLOAD_MAX_BYTES) throw new OperatorError("TOO_LARGE", `Uploads through the API stop at ${UPLOAD_MAX_BYTES} bytes`);
  const st = await statPath(host, path);
  if (st?.type === "dir") throw new OperatorError("IS_A_DIRECTORY", `${path} is a directory`);
  if (st && !o.overwrite) throw new OperatorError("CONFLICT", `${path} exists: send overwrite to replace it`);
  const dir = posix.dirname(path);
  const mk = await host.exec(`mkdir -p -- ${q(dir)}`, { timeoutMs: 15_000 });
  if (mk.exitCode !== 0) throw failure(mk, `Creating ${dir}`);
  await host.writeFile(path, data);
  return { path, size: data.byteLength, replaced: !!st };
}

/** Delete a file, a link or (recursive) a directory; never a protected path. */
export async function deletePath(host: OperatorHost, rawPath: unknown, o: { recursive?: boolean } = {}): Promise<{ path: string; type: RemoteEntryType }> {
  const path = safeRemotePath(rawPath);
  if (PROTECTED_PATHS.has(path)) throw new OperatorError("FORBIDDEN", `${path} is a system directory: it cannot be deleted (its contents can)`);
  const st = await statPath(host, path);
  if (!st) throw new OperatorError("NOT_FOUND", `There is no ${path}`);
  if (st.type === "dir" && !o.recursive) {
    const r = await host.exec(`rmdir -- ${q(path)} 2>&1 || exit 6`, { timeoutMs: 15_000 });
    if (r.exitCode === 6) throw new OperatorError("CONFLICT", `${path} is not empty: send recursive to delete it with everything in it`);
    if (r.exitCode !== 0) throw failure(r, `Deleting ${path}`);
    return { path, type: st.type };
  }
  // a mount point (a volume) is never descended into from its parent: --one-file-system
  const r = await host.exec(st.type === "dir" ? `rm -rf --one-file-system -- ${q(path)}` : `rm -f -- ${q(path)}`, { timeoutMs: 120_000 });
  if (r.exitCode !== 0) throw failure(r, `Deleting ${path}`);
  return { path, type: st.type };
}

export async function makeDir(host: OperatorHost, rawPath: unknown): Promise<{ path: string; created: boolean }> {
  const path = safeRemotePath(rawPath);
  const st = await statPath(host, path);
  if (st && st.type !== "dir") throw new OperatorError("CONFLICT", `${path} exists and is not a directory`);
  if (st) return { path, created: false };
  const r = await host.exec(`mkdir -p -- ${q(path)}`, { timeoutMs: 15_000 });
  if (r.exitCode !== 0) throw failure(r, `Creating ${path}`);
  return { path, created: true };
}

/** Move or rename; an existing destination only with overwrite (never onto a directory). */
export async function movePath(host: OperatorHost, rawFrom: unknown, rawTo: unknown, o: { overwrite?: boolean } = {}): Promise<{ from: string; to: string }> {
  const from = safeRemotePath(rawFrom, "from");
  const to = safeRemotePath(rawTo, "to");
  if (PROTECTED_PATHS.has(from)) throw new OperatorError("FORBIDDEN", `${from} is a system directory: it cannot be moved`);
  if (from === to) throw new OperatorError("VALIDATION_ERROR", "from and to are the same path");
  if (to.startsWith(`${from}/`)) throw new OperatorError("VALIDATION_ERROR", "A directory cannot be moved inside itself");
  const src = await statPath(host, from);
  if (!src) throw new OperatorError("NOT_FOUND", `There is no ${from}`);
  const dst = await statPath(host, to);
  if (dst?.type === "dir") throw new OperatorError("CONFLICT", `${to} is a directory: give the full new path (e.g. ${to}/${posix.basename(from)})`);
  if (dst && !o.overwrite) throw new OperatorError("CONFLICT", `${to} exists: send overwrite to replace it`);
  const r = await host.exec(`mkdir -p -- ${q(posix.dirname(to))} && mv -fT -- ${q(from)} ${q(to)}`, { timeoutMs: 120_000 });
  if (r.exitCode !== 0) throw failure(r, `Moving ${from}`);
  return { from, to };
}

// ── Computer use: screenshot, input, browser ─────────────────────────

const X_SOCKET = `/tmp/.X11-unix/X${DESKTOP_DISPLAY.slice(1)}`;
export const OPERATOR_SCREENSHOT_FILE = `${DESKTOP_DIR}/operator-screenshot.png`;
const SUDO = `SUDO=""; [ "$(id -u)" = 0 ] || SUDO="sudo -n"; `;
const NEED_DISPLAY = `export DISPLAY=${DESKTOP_DISPLAY}; [ -S ${X_SOCKET} ] || { echo "the desktop is not running: start the live view first" >&2; exit 3; }; `;
/** Install a package once when its binary is missing (apt-get, sudo when not root, no recommends). */
const ensureBin = (bin: string, pkg: string) =>
  `command -v ${bin} >/dev/null 2>&1 || { ${SUDO}$SUDO sh -c "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ${pkg} || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ${pkg}; }" >/dev/null 2>&1; }; `
  + `command -v ${bin} >/dev/null 2>&1 || { echo "${bin} is not installed and could not be installed (${pkg})" >&2; exit 4; }; `;

/** A PNG of the whole display: scrot, else ImageMagick's import (scrot is installed once when neither is there). */
export const SCREENSHOT_COMMAND = NEED_DISPLAY
  + `D=${DESKTOP_DIR}; mkdir -p "$D"; F=${OPERATOR_SCREENSHOT_FILE}; rm -f "$F"; `
  + `if command -v scrot >/dev/null 2>&1; then scrot "$F" >/dev/null 2>&1; `
  + `elif command -v import >/dev/null 2>&1; then import -window root "$F" >/dev/null 2>&1; `
  + `else ${ensureBin("scrot", "scrot")}scrot "$F" >/dev/null 2>&1; fi; `
  + `[ -s "$F" ] || { echo "the screenshot could not be taken" >&2; exit 5; }`;

export async function screenshot(host: OperatorHost): Promise<Uint8Array> {
  const r = await host.exec(SCREENSHOT_COMMAND, { timeoutMs: 120_000 });
  if (r.exitCode === 3) throw new OperatorError("NO_DISPLAY", (r.stderr || "the desktop is not running").trim());
  if (r.exitCode !== 0) throw new OperatorError("FAILED", `Screenshot: ${(r.stderr || r.stdout).trim().slice(-400) || `exit ${r.exitCode}`}`);
  const png = await host.readFile(OPERATOR_SCREENSHOT_FILE);
  void host.exec(`rm -f ${OPERATOR_SCREENSHOT_FILE}`, { timeoutMs: 10_000 }).catch(() => undefined);
  return png;
}

export const INPUT_ACTIONS = ["click", "double_click", "right_click", "move", "type", "key", "scroll"] as const;
export type InputAction = (typeof INPUT_ACTIONS)[number];

export interface InputRequest {
  action: InputAction;
  x?: number;
  y?: number;
  text?: string;
  /** xdotool key names joined with + ("ctrl+l", "Return", "alt+Tab"); several separated by spaces. */
  keys?: string;
  /** scroll: up, down, left, right (default down). */
  direction?: "up" | "down" | "left" | "right";
  /** scroll: wheel clicks (default 3). */
  amount?: number;
}

export const MAX_TYPE_LENGTH = 2000;
const KEYS_PATTERN = /^[A-Za-z0-9_+\- ]{1,200}$/;

/** A validated input request (coordinates inside the screen), or an error. */
export function parseInput(raw: unknown, screen: [number, number]): InputRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new OperatorError("VALIDATION_ERROR", "Send { action, x?, y?, text?, keys? }");
  const r = raw as Record<string, unknown>;
  const action = r.action;
  if (typeof action !== "string" || !(INPUT_ACTIONS as readonly string[]).includes(action)) {
    throw new OperatorError("VALIDATION_ERROR", `action must be one of ${INPUT_ACTIONS.join(", ")}`);
  }
  const out: InputRequest = { action: action as InputAction };
  const coord = (k: "x" | "y", max: number) => {
    const v = r[k];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v >= max) throw new OperatorError("VALIDATION_ERROR", `${k} must be a whole number from 0 to ${max - 1} (the screen is ${screen[0]}x${screen[1]})`);
    return v;
  };
  const x = coord("x", screen[0]);
  const y = coord("y", screen[1]);
  if ((x === undefined) !== (y === undefined)) throw new OperatorError("VALIDATION_ERROR", "give both x and y, or neither");
  if (x !== undefined) { out.x = x; out.y = y; }
  if (out.action === "move" && x === undefined) {
    throw new OperatorError("VALIDATION_ERROR", "move needs x and y");
  }
  if (out.action === "type") {
    if (typeof r.text !== "string" || !r.text) throw new OperatorError("VALIDATION_ERROR", "type needs text");
    if (r.text.length > MAX_TYPE_LENGTH) throw new OperatorError("VALIDATION_ERROR", `text is longer than ${MAX_TYPE_LENGTH} characters`);
    out.text = r.text;
  }
  if (out.action === "key") {
    if (typeof r.keys !== "string" || !KEYS_PATTERN.test(r.keys.trim())) throw new OperatorError("VALIDATION_ERROR", "key needs keys, xdotool names joined with + (e.g. \"ctrl+l\", \"Return\")");
    out.keys = r.keys.trim();
  }
  if (out.action === "scroll") {
    const d = r.direction ?? "down";
    if (d !== "up" && d !== "down" && d !== "left" && d !== "right") throw new OperatorError("VALIDATION_ERROR", "direction must be up, down, left or right");
    out.direction = d;
    const a = r.amount ?? 3;
    if (typeof a !== "number" || !Number.isInteger(a) || a < 1 || a > 50) throw new OperatorError("VALIDATION_ERROR", "amount must be a whole number from 1 to 50");
    out.amount = a;
  }
  return out;
}

/** The xdotool command line of an input request. */
export function inputCommand(i: InputRequest): string {
  const move = i.x !== undefined ? `xdotool mousemove --sync ${i.x} ${i.y}; ` : "";
  const body = (() => {
    switch (i.action) {
      case "move": return move;
      case "click": return `${move}xdotool click 1`;
      case "double_click": return `${move}xdotool click --repeat 2 --delay 80 1`;
      case "right_click": return `${move}xdotool click 3`;
      case "type": return `${move}xdotool type --delay 12 -- ${q(i.text ?? "")}`;
      case "key": return `${move}xdotool key --delay 30 -- ${(i.keys ?? "").split(/\s+/).filter(Boolean).map(q).join(" ")}`;
      case "scroll": {
        const button = { up: 4, down: 5, left: 6, right: 7 }[i.direction ?? "down"];
        return `${move}xdotool click --repeat ${i.amount ?? 3} --delay 40 ${button}`;
      }
    }
  })();
  return NEED_DISPLAY + ensureBin("xdotool", "xdotool") + body;
}

export async function sendInput(host: OperatorHost, i: InputRequest): Promise<void> {
  const r = await host.exec(inputCommand(i), { timeoutMs: 60_000 });
  if (r.exitCode === 3) throw new OperatorError("NO_DISPLAY", (r.stderr || "the desktop is not running").trim());
  if (r.exitCode !== 0) throw new OperatorError("FAILED", `Input: ${(r.stderr || r.stdout).trim().slice(-400) || `exit ${r.exitCode}`}`);
}

/** An http(s) URL to open, or an error. */
export function parseOpenUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new OperatorError("VALIDATION_ERROR", "url is required");
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new OperatorError("VALIDATION_ERROR", "url is not a valid URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new OperatorError("VALIDATION_ERROR", "url must be http or https");
  if (u.href.length > 4000) throw new OperatorError("VALIDATION_ERROR", "url is too long");
  return u.href;
}

/** The operator's own Chrome profile on the computer (never an agent's: their sign-ins stay theirs). */
export const OPERATOR_CHROME_PROFILE = ".polpo/operator-chrome";

/** A new Chrome window on the desktop with the URL (real Google Chrome, the operator's profile). */
export function browserOpenCommand(url: string): string {
  return NEED_DISPLAY
    + `C=$(command -v google-chrome 2>/dev/null || { [ -x ${SANDBOX_CHROME_PATH} ] && echo ${SANDBOX_CHROME_PATH}; }); `
    + `[ -n "$C" ] || { echo "Google Chrome is not installed on this computer (an agent's first browser use installs it)" >&2; exit 4; }; `
    + `mkdir -p "$HOME/${OPERATOR_CHROME_PROFILE}"; S=$(command -v setsid 2>/dev/null || true); `
    + `$S nohup "$C" --user-data-dir="$HOME/${OPERATOR_CHROME_PROFILE}" --no-first-run --no-default-browser-check --new-window ${q(url)} >/dev/null 2>&1 </dev/null & `
    + `sleep 1; true`;
}

export async function openBrowser(host: OperatorHost, rawUrl: unknown): Promise<{ url: string }> {
  const url = parseOpenUrl(rawUrl);
  const r = await host.exec(browserOpenCommand(url), { timeoutMs: 30_000 });
  if (r.exitCode === 3) throw new OperatorError("NO_DISPLAY", (r.stderr || "the desktop is not running").trim());
  if (r.exitCode !== 0) throw new OperatorError("FAILED", `Opening the browser: ${(r.stderr || r.stdout).trim().slice(-400) || `exit ${r.exitCode}`}`);
  return { url };
}

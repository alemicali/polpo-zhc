/**
 * Files between Polpo's server and the remote computer an agent works on.
 *
 * On a remote computer the agent's file tools, its shell and its browser are on the computer, while
 * what people send (chat and channel attachments) and what connectors download are saved on this
 * server. These tools move a file across, server-side: the bytes never go through the model.
 *
 *   server_files       what is on the server: a folder of the workspace, or files found by name
 *   copy_to_computer   a server file or folder → the computer (then: browser_upload, scripts, apps)
 *   copy_from_computer a computer file → the server's attachments (then: `$file:` in a connector call, chat)
 */
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { nanoid } from "nanoid";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { FileSystem } from "@polpo-ai/core/filesystem";
import { isPathAllowed, isRemoteRoots, remoteAllowedRoots, withAllowedPaths } from "./path-sandbox.js";
import { readBytes, writeBytes } from "./tool-fs.js";

/** Largest file moved in one call. */
export const MAX_TRANSFER_BYTES = 100 * 1024 * 1024;
/** A folder copied in one call: at most this many files and bytes. */
export const MAX_FOLDER_FILES = 200;
export const MAX_FOLDER_BYTES = 300 * 1024 * 1024;
/** Entries server_files shows by default, and at most. */
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;
/** Folders and files a search looks at before it stops (a workspace can be huge). */
const MAX_SEARCH_ENTRIES = 50_000;
/** Never listed or copied: Polpo's own data, repositories' internals, installed dependencies. */
const PRIVATE_DIRS = new Set([".polpo"]);
const SKIPPED_IN_SEARCH = new Set([".polpo", ".git", "node_modules", ".venv", "__pycache__", ".next", ".turbo"]);
/** Where files from the server land on the computer when no destination is given. */
export const COMPUTER_INBOX = "/tmp/polpo-files";
/** Folders of a remote computer the tools write to and read from, when the run gives none. */
const DEFAULT_COMPUTER_ROOTS = ["/tmp", "/home", "/root", "/volumes", "/workspace"];

export const ALL_COMPUTER_FILE_TOOL_NAMES = ["server_files", "copy_to_computer", "copy_from_computer"] as const;

export interface ServerFileRoots {
  /** The agent's working directory on this server. */
  cwd: string;
  /** Where chat and channel attachments are saved (workspace/attachments): files from the computer land here. */
  attachmentsDir: string;
  /**
   * What agents delivered (register_outcome, task outputs: <.polpo>/output). Only this part of
   * .polpo: it is how an agent takes a file another one handed over. Absent: not reachable.
   */
  outputsDir?: string;
}

const serverRoots = (roots: ServerFileRoots): string[] => [roots.cwd, roots.attachmentsDir, ...(roots.outputsDir ? [roots.outputsDir] : [])];

/** <.polpo>/output: the files agents delivered, in chats and tasks. */
export function serverOutputsDir(polpoDir: string): string {
  return join(polpoDir, "output");
}

/**
 * Folders of a remote computer for an agent without limits of its own: the usual ones, and the same
 * working directory (and deliveries folder) it has on the server, where its shell and tools work.
 */
export function defaultComputerRoots(roots: ServerFileRoots): string[] {
  return [...DEFAULT_COMPUTER_ROOTS, roots.cwd, ...(roots.outputsDir ? [roots.outputsDir] : [])];
}

/**
 * Where a chat's file tools (image_analyze, pdf_*, excel_*, audio_*, read, write…) reach on the
 * agent's remote computer: the same folders as copy_to_computer and browser_upload there, marked as
 * the computer's (`outputs: false` for an agent limited by its own allowedPaths). A task run has its
 * own (remoteRunRoots in adapters/engine.ts).
 */
export function chatComputerRoots(cwd: string, polpoDir: string | undefined, o: { outputs?: boolean } = {}): string[] {
  const roots = defaultComputerRoots({
    cwd, attachmentsDir: serverAttachmentsDir(cwd, polpoDir),
    ...(polpoDir && o.outputs !== false ? { outputsDir: serverOutputsDir(polpoDir) } : {}),
  });
  return withAllowedPaths(remoteAllowedRoots({ cwd }), ...roots);
}

/** The attachments folder of a project: <workDir>/workspace/attachments, workDir being .polpo's parent. */
export function serverAttachmentsDir(cwd: string, polpoDir?: string): string {
  return polpoDir ? join(dirname(polpoDir), "workspace", "attachments") : join(cwd, "attachments");
}

function fileName(path: string): string {
  const name = basename(path).replace(/[^\w.@+-]+/g, "_").replace(/^\.+/, "");
  return name || "file";
}

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Inside the working directory, the attachments or what agents delivered, and not Polpo's own data (the rest of .polpo). */
function isServerPathAllowed(roots: ServerFileRoots, full: string): boolean {
  return serverRoots(roots).some((root) => isPathAllowed(full, [root])
    && !relative(resolve(root), full).split(sep).some((part) => PRIVATE_DIRS.has(part)));
}

function refuseServerPath(roots: ServerFileRoots, path: string): Error {
  return new Error(`"${path}" is not a file on Polpo's server you can use: they are the files people sent (chat attachments, under ${roots.attachmentsDir}), your working directory ${roots.cwd}${roots.outputsDir ? ` and what agents delivered (${roots.outputsDir})` : ""}.`);
}

/**
 * A path on this server the agent may use, as it is on disk. People write names from memory ("BIGO",
 * "spillo film.mp4"): a part that does not exist is matched without regard to case, when only one does.
 * undefined: nothing there. Links are followed only while they stay inside the usable folders.
 */
export async function findServerPath(roots: ServerFileRoots, path: string): Promise<string | undefined> {
  const full = resolve(roots.cwd, path);
  if (!isServerPathAllowed(roots, full)) return undefined;
  const root = serverRoots(roots).map((r) => resolve(r)).find((r) => isPathAllowed(full, [r]))!;
  let current = root;
  for (const part of relative(root, full).split(sep).filter(Boolean)) {
    const exact = join(current, part);
    if (await stat(exact).catch(() => undefined)) { current = exact; continue; }
    const names = await readdir(current).catch(() => [] as string[]);
    const same = names.filter((name) => name.toLowerCase() === part.toLowerCase());
    if (same.length !== 1) return undefined;
    current = join(current, same[0]!);
  }
  if (!isServerPathAllowed(roots, current) || !(await staysInside(roots, current))) return undefined;
  return current;
}

/** The path's real location (links followed) is inside the usable folders too. */
async function staysInside(roots: ServerFileRoots, full: string): Promise<boolean> {
  const real = await realpath(full).catch(() => undefined);
  if (!real) return false;
  const realRoot = async (dir: string) => realpath(dir).catch(() => resolve(dir));
  return isServerPathAllowed({
    cwd: await realRoot(roots.cwd), attachmentsDir: await realRoot(roots.attachmentsDir),
    ...(roots.outputsDir ? { outputsDir: await realRoot(roots.outputsDir) } : {}),
  }, real);
}

/** A file on this server the agent may use (see ServerFileRoots). */
export async function readServerFile(roots: ServerFileRoots, path: string): Promise<{ path: string; bytes: Buffer }> {
  if (!isServerPathAllowed(roots, resolve(roots.cwd, path))) throw refuseServerPath(roots, path);
  const full = await findServerPath(roots, path);
  const info = full ? await stat(full).catch(() => undefined) : undefined;
  if (!full || !info?.isFile()) throw new Error(`There is no file "${path}" on Polpo's server.`);
  if (info.size > MAX_TRANSFER_BYTES) throw new Error(`"${path}" is ${formatSize(info.size)}: at most ${formatSize(MAX_TRANSFER_BYTES)} per file.`);
  return { path: full, bytes: await readFile(full) };
}

export interface ServerEntry { path: string; isDirectory: boolean; size: number; modifiedAt: Date }

/** Files and folders under a folder of the server, folders first in each one. `query`: by name, in every subfolder. */
export async function listServerFiles(roots: ServerFileRoots, dir: string, o: { query?: string; recursive?: boolean } = {}): Promise<{ entries: ServerEntry[]; partial: boolean }> {
  const words = (o.query ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const deep = o.recursive || words.length > 0;
  const entries: ServerEntry[] = [];
  let seen = 0;
  let partial = false;
  const queue = [dir];
  while (queue.length > 0) {
    const folder = queue.shift()!;
    const found = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const d of found) {
      if (PRIVATE_DIRS.has(d.name) || (deep && SKIPPED_IN_SEARCH.has(d.name))) continue;
      if (++seen > MAX_SEARCH_ENTRIES) { partial = true; break; }
      const path = join(folder, d.name);
      // the folder and the name together: "bigo film" finds bigo/Spillo-Film.mp4
      const target = relative(dir, path).toLowerCase();
      if (words.every((w) => target.includes(w))) {
        const info = await stat(path).catch(() => undefined);
        if (info && (!d.isSymbolicLink() || await staysInside(roots, path))) {
          entries.push({ path, isDirectory: info.isDirectory(), size: info.size, modifiedAt: info.mtime });
        }
      }
      // links to folders are shown, never walked (loops)
      if (deep && d.isDirectory()) queue.push(path);
    }
    if (partial) break;
  }
  return { entries, partial };
}

/** A path of the remote computer, absolute and inside its usable folders. */
export function computerPath(path: string, roots?: readonly string[]): string {
  if (!posix.isAbsolute(path)) throw new Error(`"${path}": give an absolute path of the computer (e.g. ${COMPUTER_INBOX}/photo.jpg or /home/<user>/Downloads/photo.jpg).`);
  const full = posix.resolve(path);
  const usable = roots && roots.length > 0 ? [...roots] : DEFAULT_COMPUTER_ROOTS;
  const inside = roots && isRemoteRoots(roots)
    ? isPathAllowed(full, roots as string[])
    : usable.some((root) => full === root || full.startsWith(root.endsWith("/") ? root : `${root}/`));
  if (!inside) throw new Error(`"${path}" is outside the computer's folders you can use (${usable.join(", ")}).`);
  return full;
}

/** Where a server file lands on the computer when no destination is given (one folder per copy: no clash). */
export function computerInboxPath(name: string): string {
  return posix.join(COMPUTER_INBOX, nanoid(8), fileName(name));
}

/** Copy a server file to the computer; the computer's path. */
export async function copyServerFileToComputer(fs: FileSystem, roots: ServerFileRoots, from: string, to?: string, computerRoots?: readonly string[]): Promise<{ path: string; size: number }> {
  const source = await readServerFile(roots, from);
  const target = to ? computerPath(to, computerRoots) : computerInboxPath(source.path);
  await writeBytes(fs, target, source.bytes);
  return { path: target, size: source.bytes.byteLength };
}

/** Copy a server folder (its files, subfolders included) to the computer; one file at a time in memory. */
export async function copyServerFolderToComputer(fs: FileSystem, roots: ServerFileRoots, folder: string, to?: string, computerRoots?: readonly string[]): Promise<{ path: string; files: Array<{ path: string; size: number }> }> {
  const { entries, partial } = await listServerFiles(roots, folder, { recursive: true });
  const files = entries.filter((e) => !e.isDirectory);
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  if (files.length === 0) throw new Error(`"${folder}" has no files on Polpo's server.`);
  if (partial || files.length > MAX_FOLDER_FILES || bytes > MAX_FOLDER_BYTES) {
    throw new Error(`"${folder}" has ${partial ? "too many" : files.length} files (${formatSize(bytes)}): a folder copied in one call has at most ${MAX_FOLDER_FILES} files and ${formatSize(MAX_FOLDER_BYTES)}. Copy the files or subfolders you need.`);
  }
  const target = to ? computerPath(to, computerRoots) : computerInboxPath(folder);
  const copied: Array<{ path: string; size: number }> = [];
  for (const f of files) {
    copied.push(await copyServerFileToComputer(fs, roots, f.path, posix.join(target, relative(folder, f.path).split(sep).join("/")), computerRoots));
  }
  return { path: target, files: copied };
}

function text(value: string, isError = false): AgentToolResult<any> {
  return { content: [{ type: "text", text: value }], details: isError ? { error: true } : undefined };
}

const CopyToComputerSchema = Type.Object({
  path: Type.String({ description: "The file or folder on Polpo's server: a chat or channel attachment as it appears in the message ([file: …]), or a path server_files gave" }),
  to: Type.Optional(Type.String({ description: `Absolute path on your computer: the file's, or the folder's for a folder (default: ${COMPUTER_INBOX}/<id>/<name>)` })),
});

const ServerFilesSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Folder on Polpo's server, relative to the workspace or absolute (default: the whole workspace)" })),
  query: Type.Optional(Type.String({ description: "Words of the file's or folder's name, in any order and case: searches every subfolder" })),
  limit: Type.Optional(Type.Number({ description: `Entries to show (default ${DEFAULT_LIST_LIMIT}, at most ${MAX_LIST_LIMIT})` })),
});

const CopyFromComputerSchema = Type.Object({
  path: Type.String({ description: "Absolute path of the file on your computer" }),
});

export function createComputerFileTools(o: { fs: FileSystem; roots: ServerFileRoots; computerRoots?: readonly string[]; allowedTools?: string[]; /** false: an agent limited to some folders (allowedPaths) does not browse the workspace. */ browse?: boolean }): AgentTool<any>[] {
  const allowed = (name: string) => !o.allowedTools || o.allowedTools.some((a) => a.toLowerCase() === name);
  const computerRoots = o.computerRoots ?? defaultComputerRoots(o.roots);
  const tools: AgentTool<any>[] = [];
  // who may copy a server file may find it: the grant is the same
  if (o.browse !== false && (allowed("server_files") || allowed("copy_to_computer"))) {
    tools.push({
      name: "server_files",
      label: "Server Files",
      description: "See the files on Polpo's server: the workspace people see in Files (what they put there or name in chat), the chat attachments and what agents delivered. "
        + "Your computer has its own disk: read, ls and bash never show these. Lists a folder, or finds files by name in every subfolder with query. "
        + "Then copy_to_computer copies the file or folder you need.",
      parameters: ServerFilesSchema,
      async execute(_id, params) {
        try {
          const asked = params.path?.trim() || ".";
          if (!isServerPathAllowed(o.roots, resolve(o.roots.cwd, asked))) throw refuseServerPath(o.roots, asked);
          const dir = await findServerPath(o.roots, asked);
          if (!dir) return text(`There is no "${asked}" on Polpo's server. Search by name with query (path empty: the whole workspace).`, true);
          const info = await stat(dir);
          if (!info.isDirectory()) return text(`${dir} (${formatSize(info.size)}) is a file: copy_to_computer copies it to your computer.`);
          const { entries, partial } = await listServerFiles(o.roots, dir, { ...(params.query ? { query: params.query } : {}) });
          // a search of the whole workspace looks among the agents' deliveries too
          if (params.query && !params.path?.trim() && o.roots.outputsDir && !partial) {
            entries.push(...(await listServerFiles(o.roots, o.roots.outputsDir, { query: params.query })).entries);
          }
          const more = partial ? `\n\n[The search stopped after ${MAX_SEARCH_ENTRIES} entries: give a narrower path]` : "";
          if (entries.length === 0) return text((params.query ? `Nothing named "${params.query}" in ${dir} on Polpo's server.` : `${dir} on Polpo's server is empty.`) + more);
          // a search: the latest first (what somebody just put there); a folder: folders, then names
          entries.sort(params.query
            ? (a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime()
            : (a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.path.localeCompare(b.path));
          const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(params.limit ?? DEFAULT_LIST_LIMIT)));
          const lines = entries.slice(0, limit).map((e) => `${e.path}${e.isDirectory ? "/" : `  ${formatSize(e.size)}`}  ${e.modifiedAt.toISOString().slice(0, 16).replace("T", " ")}Z`);
          const cut = entries.length > limit ? `\n\n[${limit} of ${entries.length} shown: use query or a subfolder]` : "";
          return text(`On Polpo's server (copy_to_computer copies them to your computer):\n${lines.join("\n")}${cut}${more}`);
        } catch (err) {
          return text(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    });
  }
  if (allowed("copy_to_computer")) {
    tools.push({
      name: "copy_to_computer",
      label: "Copy To Computer",
      description: "Copy a file or a folder from Polpo's server to your computer: what people send you (chat and channel attachments, [file: …] in their messages) "
        + "the workspace's files (server_files finds them) and the files other agents hand you (the server path in their message) are on Polpo's server, not on your computer. Copy it here before using it with programs or scripts on the computer. "
        + "To attach files in a web page, browser_upload copies them itself.",
      parameters: CopyToComputerSchema,
      async execute(_id, params) {
        try {
          const folder = await findServerPath(o.roots, params.path);
          if (folder && (await stat(folder)).isDirectory()) {
            const done = await copyServerFolderToComputer(o.fs, o.roots, folder, params.to, computerRoots);
            return text(`Copied to your computer: ${done.path} (${done.files.length} file${done.files.length === 1 ? "" : "s"}).\n${done.files.map((f) => `${f.path} (${formatSize(f.size)})`).join("\n")}`);
          }
          const done = await copyServerFileToComputer(o.fs, o.roots, params.path, params.to, computerRoots);
          return text(`Copied to your computer: ${done.path} (${formatSize(done.size)}).`);
        } catch (err) {
          return text(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    });
  }
  if (allowed("copy_from_computer")) {
    tools.push({
      name: "copy_from_computer",
      label: "Copy From Computer",
      description: "Copy a file from your computer to Polpo's server (saved with the attachments). Use the server path it returns "
        + "where a server file is needed: `$file:<path>` in a connector call's argument, or to hand the file to another agent (they take it with copy_to_computer). "
        + "Tools that run on your computer (whatsapp_send_file, email attachments, read) take the computer's path directly.",
      parameters: CopyFromComputerSchema,
      async execute(_id, params) {
        try {
          const source = computerPath(params.path, computerRoots);
          const bytes = await readBytes(o.fs, source);
          if (bytes.byteLength > MAX_TRANSFER_BYTES) return text(`Error: "${source}" is ${formatSize(bytes.byteLength)}: at most ${formatSize(MAX_TRANSFER_BYTES)} per file.`, true);
          const target = join(o.roots.attachmentsDir, "computer", nanoid(10), fileName(source));
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, bytes, { mode: 0o640 });
          return text(`Copied to Polpo's server: ${target} (${formatSize(bytes.byteLength)}).`);
        } catch (err) {
          return text(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    });
  }
  return tools;
}

/** Tools whose "not found" is about the computer's disk, where a person's file may well not be. */
const HINTED_TOOLS = new Set(["read", "ls", "read_attachment"]);

/**
 * On a remote computer, "not found" for a path that is on Polpo's server says so and how to get it:
 * both disks have the same workspace path, so an agent cannot tell them apart by itself.
 */
export function withServerFileHints(tools: AgentTool<any>[], roots: ServerFileRoots): AgentTool<any>[] {
  const browse = tools.some((t) => t.name === "server_files");
  if (!browse || !tools.some((t) => t.name === "copy_to_computer")) return tools;
  return tools.map((tool) => !HINTED_TOOLS.has(tool.name) ? tool : {
    ...tool,
    async execute(id: string, params: any, ...rest: any[]) {
      const result = await (tool.execute as any)(id, params, ...rest);
      const first = result?.content?.[0];
      if (typeof params?.path !== "string" || first?.type !== "text" || !/^Error.*(not found|no such file|ENOENT)/i.test(first.text)) return result;
      const there = await findServerPath(roots, params.path).catch(() => undefined);
      const hint = there
        ? `It is on Polpo's server: ${there}. copy_to_computer copies it to your computer.`
        : "This is your computer's disk. If somebody put the file in the workspace, look for it with server_files (Polpo's server).";
      return { ...result, content: [{ ...first, text: `${first.text}\n${hint}` }, ...result.content.slice(1)] };
    },
  } as AgentTool<any>);
}

/** What the prompt of an agent with server_files (one on a remote computer) says about the server's files. */
export function serverFilesPromptNote(): string {
  return [
    "",
    "## Files people give you",
    "- Your computer has its own disk. The workspace people see in Polpo (Files) and what they send in chat are on Polpo's server: the paths look the same, the files are not.",
    "- When somebody names a file or a folder you do not have, look for it with server_files before saying it does not exist; copy_to_computer then copies it (a whole folder too). "
      + "Your copy does not follow later changes: copy again when the file may have changed.",
    "- Other agents work on computers of their own. To hand one a file, put it on Polpo's server (register_outcome or copy_from_computer) and give them the server path; "
      + "when one gives you a server path, copy_to_computer (or browser_upload, for a web page) takes the file from there.",
  ].join("\n");
}

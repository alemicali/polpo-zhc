/**
 * Files between Polpo's server and the remote computer an agent works on.
 *
 * On a remote computer the agent's file tools, its shell and its browser are on the computer, while
 * what people send (chat and channel attachments) and what connectors download are saved on this
 * server. These tools move a file across, server-side: the bytes never go through the model.
 *
 *   copy_to_computer   a server file (a chat attachment…) → the computer (then: browser_upload, scripts, apps)
 *   copy_from_computer a computer file → the server's attachments (then: `$file:` in a connector call, chat)
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix, resolve } from "node:path";
import { nanoid } from "nanoid";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { FileSystem } from "@polpo-ai/core/filesystem";
import { isPathAllowed, isRemoteRoots } from "./path-sandbox.js";
import { readBytes, writeBytes } from "./tool-fs.js";

/** Largest file moved in one call. */
export const MAX_TRANSFER_BYTES = 100 * 1024 * 1024;
/** Where files from the server land on the computer when no destination is given. */
export const COMPUTER_INBOX = "/tmp/polpo-files";
/** Folders of a remote computer the tools write to and read from, when the run gives none. */
const DEFAULT_COMPUTER_ROOTS = ["/tmp", "/home", "/root", "/volumes", "/workspace"];

export const ALL_COMPUTER_FILE_TOOL_NAMES = ["copy_to_computer", "copy_from_computer"] as const;

export interface ServerFileRoots {
  /** The agent's working directory on this server. */
  cwd: string;
  /** Where chat and channel attachments are saved (workspace/attachments): files from the computer land here. */
  attachmentsDir: string;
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

/** A file on this server the agent may use: inside its working directory or the attachments. */
export async function readServerFile(roots: ServerFileRoots, path: string): Promise<{ path: string; bytes: Buffer }> {
  const full = resolve(roots.cwd, path);
  if (!isPathAllowed(full, [roots.cwd, roots.attachmentsDir])) {
    throw new Error(`"${path}" is not a file on Polpo's server you can use: they are the files people sent (chat attachments, under ${roots.attachmentsDir}) and your working directory ${roots.cwd}.`);
  }
  const info = await stat(full).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`There is no file "${path}" on Polpo's server.`);
  if (info.size > MAX_TRANSFER_BYTES) throw new Error(`"${path}" is ${formatSize(info.size)}: at most ${formatSize(MAX_TRANSFER_BYTES)} per file.`);
  return { path: full, bytes: await readFile(full) };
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

function text(value: string, isError = false): AgentToolResult<any> {
  return { content: [{ type: "text", text: value }], details: isError ? { error: true } : undefined };
}

const CopyToComputerSchema = Type.Object({
  path: Type.String({ description: "The file on Polpo's server: a chat or channel attachment as it appears in the message ([file: …]), or a file of your working directory there" }),
  to: Type.Optional(Type.String({ description: `Absolute path on your computer (default: ${COMPUTER_INBOX}/<id>/<name>)` })),
});

const CopyFromComputerSchema = Type.Object({
  path: Type.String({ description: "Absolute path of the file on your computer" }),
});

export function createComputerFileTools(o: { fs: FileSystem; roots: ServerFileRoots; computerRoots?: readonly string[]; allowedTools?: string[] }): AgentTool<any>[] {
  const allowed = (name: string) => !o.allowedTools || o.allowedTools.some((a) => a.toLowerCase() === name);
  const tools: AgentTool<any>[] = [];
  if (allowed("copy_to_computer")) {
    tools.push({
      name: "copy_to_computer",
      label: "Copy To Computer",
      description: "Copy a file from Polpo's server to your computer: what people send you (chat and channel attachments, [file: …] in their messages) "
        + "is saved on Polpo's server, not on your computer. Copy it here before using it with programs or scripts on the computer. "
        + "To attach files in a web page, browser_upload copies them itself.",
      parameters: CopyToComputerSchema,
      async execute(_id, params) {
        try {
          const done = await copyServerFileToComputer(o.fs, o.roots, params.path, params.to, o.computerRoots);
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
        + "where a server file is needed: `$file:<path>` in a connector call's argument, or to hand the file to someone in the chat. "
        + "Tools that run on your computer (whatsapp_send_file, email attachments, read) take the computer's path directly.",
      parameters: CopyFromComputerSchema,
      async execute(_id, params) {
        try {
          const source = computerPath(params.path, o.computerRoots);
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

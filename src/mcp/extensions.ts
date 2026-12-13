/**
 * Polpo's own tools on some connectors, and files in and out of connector calls.
 *
 * - Extensions: tools Polpo adds to a connector whose server lacks them, run by Polpo with the
 *   connector's own credentials (its OAuth token). They are listed with the server's tools, so the
 *   tool policy, an agent's connectorTools selection, allowedTools (`mcp__gmail__*`) and a task's
 *   connector scope treat them like any other tool of that connector. Today: Gmail's
 *   `download_attachment` (Google's Gmail MCP reads messages but cannot fetch attachments).
 * - Files in: any string argument of a connector tool written as `$file:<path>` is replaced, before
 *   the call, by that file's content in base64 (the path checked like the agent's own file tools).
 *   That is how an agent hands a downloaded PDF to a tool that takes base64 (a printer's
 *   `data_base64`, an upload API…).
 */
import type { ConnectorConfig } from "@polpo-ai/core";
import type { McpToolInfo } from "./tools.js";

/** Where a caller's files live: what extensions save to, and what `$file:` reads from. */
export interface ConnectorFiles {
  /** Save bytes under a file name; returns the path to show the model (readable by its file tools). */
  save(name: string, bytes: Uint8Array): Promise<string>;
  /** Read a file the model names (relative to the caller's working directory, inside its allowed paths). */
  read(path: string): Promise<Buffer>;
}

/** What an extension runs with. */
export interface ExtensionContext {
  /** A valid access token for the connector (refreshed when expired). */
  accessToken(opts?: { refresh?: boolean }): Promise<string>;
  files: ConnectorFiles;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface ConnectorExtension {
  tool: McpToolInfo;
  run(args: Record<string, unknown>, ctx: ExtensionContext): Promise<Record<string, unknown>>;
}

/** The largest file `$file:` reads or an extension saves (base64 is a third larger). */
export const MAX_CONNECTOR_FILE_BYTES = 20 * 1024 * 1024;

export const FILE_ARG_PREFIX = "$file:";

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";

/** Whether a connector is Gmail (the catalog entry, or Google's Gmail MCP by URL). */
export function isGmailConnector(connector: ConnectorConfig): boolean {
  if (connector.catalogId === "gmail") return true;
  try {
    return new URL(connector.transport.url ?? "").hostname === "gmailmcp.googleapis.com";
  } catch {
    return false;
  }
}

/** The extensions a connector has (none for most). */
export function connectorExtensions(connector: ConnectorConfig): ConnectorExtension[] {
  if (connector.auth.type !== "oauth") return [];
  if (isGmailConnector(connector)) return [gmailDownloadAttachment];
  return [];
}

export function findExtension(connector: ConnectorConfig, toolName: string): ConnectorExtension | undefined {
  return connectorExtensions(connector).find((e) => e.tool.name === toolName);
}

const text = (t: string, isError = false): Record<string, unknown> => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
}

/** A message's attachments, in order (parts with a file name). */
export function gmailAttachments(payload: GmailPart | undefined): Array<{ filename: string; mimeType: string; size: number; attachmentId?: string; data?: string }> {
  const out: Array<{ filename: string; mimeType: string; size: number; attachmentId?: string; data?: string }> = [];
  const walk = (part: GmailPart | undefined) => {
    if (!part) return;
    if (part.filename && (part.body?.attachmentId || part.body?.data)) {
      out.push({
        filename: part.filename, mimeType: part.mimeType ?? "application/octet-stream", size: part.body?.size ?? 0,
        ...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {}), ...(part.body?.data ? { data: part.body.data } : {}),
      });
    }
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);
  return out;
}

/** A file name safe to save under (no directories, no control characters). */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f<>:"|?*]/g, "_").replace(/^\.+/, "").trim().slice(0, 180);
  return clean || "attachment";
}

async function gmailGet(path: string, ctx: ExtensionContext): Promise<any> {
  const doFetch = ctx.fetch ?? fetch;
  const attempt = async (refresh: boolean) => {
    const token = await ctx.accessToken(refresh ? { refresh: true } : undefined);
    return doFetch(`${GMAIL_API}${path}`, { headers: { Authorization: `Bearer ${token}` }, ...(ctx.signal ? { signal: ctx.signal } : {}) });
  };
  let res = await attempt(false);
  if (res.status === 401) res = await attempt(true);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    let message = body.slice(0, 300);
    try { message = JSON.parse(body)?.error?.message ?? message; } catch { /* not JSON */ }
    throw new Error(`Gmail API ${res.status}: ${message}`);
  }
  return res.json();
}

const gmailDownloadAttachment: ConnectorExtension = {
  tool: {
    name: "download_attachment",
    title: "Download attachment (Polpo)",
    description: "Save an email attachment (PDF, image, document…) as a file you can read or pass on. Give the message id "
      + "(from search_threads / get_thread / get_message) and the attachment's file name as get_message listed it; with "
      + "no name, the message's only attachment (several: the list, then call again with filename or attachment_index). "
      + "Returns the saved file's path. To hand the file to another connector tool that takes base64, pass the string "
      + "\"$file:<path>\" as that argument.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "The email's message id" },
        filename: { type: "string", description: "The attachment's file name (as get_message listed it)" },
        attachment_index: { type: "integer", minimum: 1, description: "The attachment's number in this tool's list (1-based), when names repeat" },
      },
      required: ["message_id"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async run(args, ctx) {
    const messageId = typeof args.message_id === "string" ? args.message_id.trim() : "";
    if (!messageId || !/^[A-Za-z0-9_-]+$/.test(messageId)) return text("message_id is required (the id search_threads / get_message gave)", true);
    const message = await gmailGet(`/messages/${encodeURIComponent(messageId)}?format=full`, ctx);
    const attachments = gmailAttachments(message?.payload);
    if (attachments.length === 0) return text(`Message ${messageId} has no attachments.`, true);
    const list = () => attachments.map((a, i) => `${i + 1}. ${a.filename} (${a.mimeType}, ${a.size} bytes)`).join("\n");
    let picked: typeof attachments[number] | undefined;
    const index = typeof args.attachment_index === "number" ? args.attachment_index : undefined;
    const filename = typeof args.filename === "string" ? args.filename.trim() : "";
    if (index !== undefined) picked = attachments[index - 1];
    else if (filename) {
      const same = attachments.filter((a) => a.filename === filename);
      const matches = same.length ? same : attachments.filter((a) => a.filename.toLowerCase() === filename.toLowerCase());
      if (matches.length > 1) return text(`Several attachments are named "${filename}": call again with attachment_index.\n${list()}`, true);
      picked = matches[0];
    } else if (attachments.length === 1) picked = attachments[0];
    else return text(`Message ${messageId} has ${attachments.length} attachments: call again with filename or attachment_index.\n${list()}`, true);
    if (!picked) return text(`No such attachment. The message's attachments:\n${list()}`, true);
    if (picked.size > MAX_CONNECTOR_FILE_BYTES) return text(`${picked.filename} is ${picked.size} bytes: over the ${MAX_CONNECTOR_FILE_BYTES} byte limit.`, true);
    const data = picked.data ?? (await gmailGet(`/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(picked.attachmentId!)}`, ctx))?.data;
    if (typeof data !== "string") throw new Error("Gmail returned no data for the attachment");
    const bytes = Buffer.from(data, "base64url");
    if (bytes.byteLength > MAX_CONNECTOR_FILE_BYTES) return text(`${picked.filename} is over the ${MAX_CONNECTOR_FILE_BYTES} byte limit.`, true);
    const path = await ctx.files.save(safeFileName(picked.filename), bytes);
    return {
      content: [{ type: "text", text: `Saved ${picked.filename} (${picked.mimeType}, ${bytes.byteLength} bytes) to ${path}\nTo pass it to a tool that takes base64: "${FILE_ARG_PREFIX}${path}"` }],
      structuredContent: { path, filename: picked.filename, mimeType: picked.mimeType, bytes: bytes.byteLength },
    };
  },
};

/** Whether an argument tree has a `$file:` string anywhere. */
export function hasFileArgs(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith(FILE_ARG_PREFIX);
  if (Array.isArray(value)) return value.some(hasFileArgs);
  if (value && typeof value === "object") return Object.values(value).some(hasFileArgs);
  return false;
}

/**
 * Replace every `$file:<path>` string in the arguments by the file's content in base64. Without
 * `files` (no file access for this caller), such an argument is an error, never sent as is.
 */
export async function expandFileArgs<T>(value: T, files: ConnectorFiles | undefined): Promise<T> {
  if (!hasFileArgs(value)) return value;
  if (!files) throw new Error(`"${FILE_ARG_PREFIX}…" arguments are not available here (no file access)`);
  let total = 0;
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === "string" && v.startsWith(FILE_ARG_PREFIX)) {
      const path = v.slice(FILE_ARG_PREFIX.length).trim();
      if (!path) throw new Error(`"${FILE_ARG_PREFIX}" needs a path`);
      const bytes = await files.read(path);
      total += bytes.byteLength;
      if (total > MAX_CONNECTOR_FILE_BYTES) throw new Error(`Files passed with "${FILE_ARG_PREFIX}" are over ${MAX_CONNECTOR_FILE_BYTES} bytes in all`);
      return bytes.toString("base64");
    }
    if (Array.isArray(v)) return Promise.all(v.map(walk));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, child] of Object.entries(v)) out[k] = await walk(child);
      return out;
    }
    return v;
  };
  return await walk(value) as T;
}

/**
 * Approval cards: pure helpers (age and urgency, attachment groups, CSV preview, links to the
 * files API, the pending ids in a chat tool result). The reading of what is asked — options,
 * recommendation, summary — lives in @polpo-ai/core/approval-context and comes with the context.
 */
import type { ApprovalAttachment, ApprovalAttachmentKind, ApprovalOption } from "@polpo-ai/react";
import { approvalChoiceNote } from "@polpo-ai/core/approval-context";
import { config } from "@/lib/config";

export { approvalChoiceNote };

// ── Age ──

export type ApprovalUrgency = "fresh" | "waiting" | "overdue";

/** How long a request has waited, and how urgent that is: under an hour fresh, under a day waiting, then overdue. */
export function approvalAge(requestedAt: string, now: number = Date.now()): { label: string; urgency: ApprovalUrgency; minutes: number } {
  const minutes = Math.max(0, Math.floor((now - new Date(requestedAt).getTime()) / 60_000));
  let span: string;
  if (minutes < 1) span = "just now";
  else if (minutes < 60) span = `${minutes} min`;
  else if (minutes < 24 * 60) span = `${Math.floor(minutes / 60)} h`;
  else span = `${Math.floor(minutes / (24 * 60))} d`;
  const urgency: ApprovalUrgency = minutes < 60 ? "fresh" : minutes < 24 * 60 ? "waiting" : "overdue";
  return { label: minutes < 1 ? "Waiting since just now" : `Waiting ${span}`, urgency, minutes };
}

// ── Attachments ──

export const ATTACHMENT_GROUP_LABEL: Record<ApprovalAttachmentKind, string> = {
  image: "Images", svg: "Vector graphics", text: "Notes", markdown: "Documents", csv: "Tables", json: "Data",
  pdf: "PDF", html: "Pages", audio: "Audio", video: "Video", url: "Links", file: "Other files",
};

const ORDER: ApprovalAttachmentKind[] = ["image", "svg", "text", "markdown", "csv", "json", "pdf", "html", "audio", "video", "url", "file"];

/** Attachments grouped by kind, in reading order (pictures first, other files last). */
export function attachmentGroups(attachments: readonly ApprovalAttachment[]): Array<{ kind: ApprovalAttachmentKind; label: string; items: ApprovalAttachment[] }> {
  return ORDER
    .map((kind) => ({ kind, label: ATTACHMENT_GROUP_LABEL[kind], items: attachments.filter((a) => a.kind === kind) }))
    .filter((g) => g.items.length > 0);
}

const COUNT_NOUN: Record<ApprovalAttachmentKind, [string, string]> = {
  image: ["image", "images"], svg: ["SVG", "SVGs"], text: ["note", "notes"], markdown: ["document", "documents"],
  csv: ["table", "tables"], json: ["data set", "data sets"], pdf: ["PDF", "PDFs"], html: ["page", "pages"],
  audio: ["audio", "audio"], video: ["video", "videos"], url: ["link", "links"], file: ["file", "files"],
};

/** "2 images · 1 SVG · 3 tables": the material at a glance. */
export function attachmentCountsLabel(attachments: readonly ApprovalAttachment[]): string {
  return attachmentGroups(attachments)
    .map((g) => `${g.items.length} ${COUNT_NOUN[g.kind][g.items.length === 1 ? 0 : 1]}`)
    .join(" · ");
}

/** The first picture to show in a compact card (a raster image, else an SVG). */
export function firstThumbnail(attachments: readonly ApprovalAttachment[]): ApprovalAttachment | undefined {
  return attachments.find((a) => a.kind === "image" && a.fileUrl) ?? attachments.find((a) => a.kind === "svg" && a.fileUrl);
}

export function formatBytes(size?: number): string | undefined {
  if (size == null) return undefined;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** A files API path from the server ("/api/v1/files/read?…") as a URL this dashboard can load. */
export function apiHref(path: string | undefined): string | undefined {
  if (!path) return undefined;
  return path.startsWith("/api/") ? `${config.baseUrl || ""}${path}` : path;
}

/** The agent's markdown with its files API links pointing at this dashboard's API base. */
export function withApiBase(markdown: string): string {
  const base = config.baseUrl || "";
  return base ? markdown.replace(/\]\(\/api\/v1\//g, `](${base}/api/v1/`) : markdown;
}

// ── CSV ──

/** RFC 4180-ish CSV parsing (quotes, escaped quotes, CRLF); the delimiter is guessed (, ; or tab). */
export function parseCsv(text: string, maxRows = 200): { header: string[]; rows: string[][]; truncated: boolean } {
  const firstLine = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length);
  const counts = { ",": firstLine.split(",").length, ";": firstLine.split(";").length, "\t": firstLine.split("\t").length };
  const delim = (Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? ",") as string;
  const out: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let truncated = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "") { quoted = true; continue; }
    if (ch === delim) { row.push(field); field = ""; continue; }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((c) => c !== "")) out.push(row);
      row = [];
      if (out.length > maxRows) { truncated = true; break; }
      continue;
    }
    field += ch;
  }
  if (!truncated && (field !== "" || row.length)) { row.push(field); if (row.some((c) => c !== "")) out.push(row); }
  const [header = [], ...rows] = out;
  if (rows.length > maxRows) { rows.length = maxRows; truncated = true; }
  return { header: header.map((h) => h.replace(/^\uFEFF/, "")), rows, truncated };
}

/** A number in a cell, Italian or English formatted ("1.234,5", "1,234.5", "78"); undefined if not a number. */
export function cellNumber(cell: string): number | undefined {
  const s = cell.trim().replace(/\s/g, "");
  if (!s || !/^-?[\d.,]+%?$/.test(s)) return undefined;
  const body = s.replace(/%$/, "");
  let norm = body;
  if (/,\d{1,2}$/.test(body) || (body.includes(".") && body.includes(",") && body.lastIndexOf(",") > body.lastIndexOf("."))) {
    norm = body.replace(/\./g, "").replace(",", ".");
  } else norm = body.replace(/,/g, "");
  const n = Number(norm);
  return Number.isFinite(n) ? n : undefined;
}

/** Rows sorted by one column: numbers numerically, the rest alphabetically (Italian collation). */
export function sortRows(rows: readonly string[][], column: number, dir: "asc" | "desc"): string[][] {
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[column] ?? "";
    const y = b[column] ?? "";
    const nx = cellNumber(x);
    const ny = cellNumber(y);
    if (nx != null && ny != null) return (nx - ny) * sign;
    if (nx != null) return -1;
    if (ny != null) return 1;
    return x.localeCompare(y, "it", { sensitivity: "base", numeric: true }) * sign;
  });
}

// ── Choices ──

/** The note an approval with a chosen option sends on: "Scelta: A «EC»", plus what the person added. */
export function choiceNote(option: Pick<ApprovalOption, "key" | "label">, extra?: string): string {
  return approvalChoiceNote(option, extra);
}

/** Whether a note is just the prefilled choice of some option (so picking another one may replace it). */
export function isChoiceNote(note: string, options: readonly Pick<ApprovalOption, "key" | "label">[]): boolean {
  const t = note.trim();
  return !t || options.some((o) => t === approvalChoiceNote(o));
}

// ── Chat ──

/** Ids of the pending requests in a list_approvals / polpo_approvals_list result. */
export function pendingApprovalIds(result: string | undefined, max = 3): string[] {
  if (!result) return [];
  const ids: string[] = [];
  for (const m of result.matchAll(/^\s*(?:-\s*)?\[?([A-Za-z0-9_-]{6,40})\]?\s+\[?PENDING\b/gim)) {
    if (!ids.includes(m[1])) ids.push(m[1]);
    if (ids.length >= max) break;
  }
  return ids;
}

// ── Origin (an agent's action: the chat or the task that asked) ──

/** Where an action request was asked, as a dashboard link. */
export function approvalOriginLink(request: { origin?: { sessionId?: string; taskId?: string; agent?: string; context?: string }; taskId?: string }):
  { kind: "chat" | "task"; to: string; label: string } | undefined {
  const o = request.origin;
  if (o?.sessionId) return { kind: "chat", to: `/chat?session=${encodeURIComponent(o.sessionId)}`, label: o.agent ? `In the chat with ${o.agent}` : "In the chat" };
  const taskId = o?.taskId ?? request.taskId;
  if (taskId) return { kind: "task", to: `/tasks/${encodeURIComponent(taskId)}`, label: "In the task" };
  return undefined;
}

/** A chat message that tells the agent how an approval was answered (`[approval:<id>] …`, server chat-resume.ts). */
export function approvalNotice(content: string): { id: string; approved: boolean; /** The person asked for a new version. */ revise?: boolean; text: string } | undefined {
  const m = /^\[approval:([\w-]+)\]\s*(.*)$/s.exec(content.trim());
  if (!m) return undefined;
  const rest = m[2];
  if (/^Changes requested/i.test(rest)) return { id: m[1], approved: false, revise: true, text: "Changes asked" };
  const intent = /^Intent (not )?approved/i.exec(rest);
  if (intent) return { id: m[1], approved: !intent[1], text: intent[1] ? "Intent not approved" : "Intent approved" };
  const approved = !/^Not approved/i.test(rest);
  const tool = /(?:approved(?: \(and allowed from now on\)| with their changes)?|Not approved:) ([\w.:-]+)/.exec(rest)?.[1]?.replace(/[.:]+$/, "");
  const how = /allowed from now on/.test(rest) ? "Approved, always" : /with their changes/.test(rest) ? "Approved with changes" : approved ? "Approved" : "Not approved";
  return { id: m[1], approved, text: tool ? `${how} · ${tool}` : how };
}

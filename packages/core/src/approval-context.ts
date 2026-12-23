/**
 * Approval context: what a person needs to decide an approval request at a glance.
 *
 * An ApprovalRequest only carries the gate, the task/mission ids and a raw hook payload. This
 * module turns it into something readable: the question (the gate's name), who asks (the agent),
 * about what (task, mission, lead/zone codes), what exactly is asked (the options the agent wrote
 * after «SCELTA RICHIESTA:» and its recommendation, or the summary of its result) and the material
 * to decide with (the task's outcomes, by kind).
 *
 * Pure: no Node imports, so the dashboard, the MCP server and the chat share the same reading.
 */
import type { AgentConfig, ApprovalGate, ApprovalRequest, MissionStatus, Task, TaskOutcome, TaskStatus } from "./types.js";

// ── Decision (what is asked) ─────────────────────────────────────────

/** One choice the agent offers (A, B, …). */
export interface ApprovalOption {
  /** The option's key as the agent wrote it: "A", "B", "1"… */
  key: string;
  /** Short name: the «quoted» name when there is one ("EC"), else the text before the first colon. */
  label: string;
  /** The rest of the option's text (markdown, emphasis kept). */
  detail?: string;
  /** The agent recommends this option. */
  recommended?: boolean;
}

export interface ApprovalDecision {
  /** "choice": the agent asked to pick between options; "summary": approve or reject what it did. */
  kind: "choice" | "summary";
  /** The question as the agent wrote it after the marker ("l'icona."), with its context lines. */
  prompt?: string;
  options: ApprovalOption[];
  /** Key of the recommended option, when the agent gave one. */
  recommended?: string;
  /** Why the agent recommends it (the text after «raccomando»), when it said so. */
  recommendationReason?: string;
  /** First paragraph of the result (markdown): what the agent did, in its words. */
  summary?: string;
}

/** Lines that open the decision block (Italian and English). */
const MARKER = /\b(SCELTA RICHIESTA|SCELTA DA FARE|DECISIONE RICHIESTA|CHOICE REQUIRED|DECISION REQUIRED)\b\s*[:：]?/i;
/** A recommendation inside an option's text. */
const RECOMMENDS = /\b(?:la |lo |le |li )?(?:raccomand[oaie]\w*|consiglio|consigliat[aoie]|preferibile|recommend(?:ed|s)?)\b/i;
/** "raccomando A", "raccomando l'opzione B", "Raccomandazione: A", "I recommend option A". */
const RECOMMENDS_KEY = /\b(?:raccomando|consiglio|raccomandazione|consigliata|consigliato|recommendation|recommended|i recommend|recommend)\s*[:：]?\s*(?:la\s+|il\s+|l['’]\s*)?(?:opzione\s+|option\s+|proposta\s+|variante\s+)?\**«?([A-H]\d?)\b/i;

function stripEmphasis(s: string): string {
  return s.replace(/\*\*|__/g, "").replace(/(^|\s)[*_](\S)/g, "$1$2").replace(/(\S)[*_](\s|$)/g, "$1$2");
}

function bulletless(line: string): string {
  return line.replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, "");
}

const OPTION_LINE = /^(?:opzione|option|proposta|variante|scelta)?\s*([A-H]\d?)\s*(?:[),.:·\-–—]|(?=\s*«))\s*(.*)$/i;

function parseOptionText(key: string, rest: string): ApprovalOption {
  const raw = rest.trim();
  const plain = stripEmphasis(raw).trim();
  let label = "";
  let detail = "";
  const quoted = /^«([^»]{1,80})»\s*[:：,.\-–—]?\s*([\s\S]*)$/.exec(plain);
  if (quoted) {
    label = quoted[1].trim();
    detail = quoted[2].trim();
  } else {
    const colon = plain.indexOf(":");
    // the name ends at the first colon, sentence end, comma, bracket or dash ("Marchio verticale. Raccomandato…")
    const stop = /[.,;(](?:\s|$)|\s[—–-]\s|[,;(]/.exec(plain);
    if (colon > 0 && colon <= 80 && (!stop || colon < stop.index)) {
      label = plain.slice(0, colon).trim();
      detail = plain.slice(colon + 1).trim();
    } else if (stop && stop.index > 0 && stop.index <= 80) {
      label = plain.slice(0, stop.index).trim();
      detail = plain.slice(stop.index).replace(/^[\s.,;—–-]+/, "").trim();
    } else {
      const words = plain.split(/\s+/);
      label = words.slice(0, 8).join(" ") + (words.length > 8 ? "…" : "");
      detail = words.length > 8 ? plain : "";
    }
  }
  // Keep the emphasis of the original in the detail when it is the same text.
  const rawDetail = raw.replace(/^\**\s*«[^»]*»\s*\**\s*[:：,.\-–—]?\s*\**\s*/, "");
  if (quoted && stripEmphasis(rawDetail).trim() === detail) detail = rawDetail.replace(/^\*\*\s*/, "").trim();
  const option: ApprovalOption = { key: key.toUpperCase(), label: label.replace(/[:：]\s*$/, "") };
  if (detail) option.detail = detail;
  if (RECOMMENDS.test(plain)) option.recommended = true;
  return option;
}

/** The first paragraph of a markdown text that reads as prose (not a heading, table, list or rule). */
export function firstParagraph(text: string | undefined, maxChars = 700): string | undefined {
  if (!text?.trim()) return undefined;
  const blocks = text.replace(/\r\n/g, "\n").split(/\n\s*\n/);
  for (const block of blocks) {
    const b = block.trim();
    if (!b) continue;
    if (/^(#{1,6}\s|\||```|---|\*\*\*|>\s*$)/.test(b)) {
      // A heading alone, a table or a fence: skip. A heading followed by prose: keep the prose.
      const lines = b.split("\n").filter((l) => !/^#{1,6}\s/.test(l.trim()));
      if (lines.length && !/^(\||```|[-*+]\s)/.test(lines[0].trim())) return clip(lines.join("\n").trim(), maxChars);
      continue;
    }
    if (/^[-*+]\s/.test(b)) continue;
    return clip(b, maxChars);
  }
  return undefined;
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
  return (stop > max * 0.5 ? cut.slice(0, stop + 1) : cut).trimEnd() + "…";
}

/** Keys that read as a list of options: at least two, all different, the first one A (or A1…). */
function plausibleKeys(keys: string[]): boolean {
  const k = keys.map((x) => x.toUpperCase());
  return k.length >= 2 && new Set(k).size === k.length && /^[A-H]/.test(k[0]) && k.some((x) => x.startsWith("A") || x.startsWith("B"));
}

/** The matches up to the first key seen again: a later «raccomando A · …» is prose, not a new option. */
function firstRun<T extends RegExpMatchArray>(matches: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const m of matches) {
    const k = m[1].toUpperCase();
    if (seen.has(k)) break;
    seen.add(k);
    out.push(m);
  }
  return out;
}

/** Keys in alphabetical sequence (A, B, C… with the same suffix): a stricter test for loose shapes. */
function sequentialKeys(keys: string[]): boolean {
  return keys.every((k, i) => i === 0 || k.toUpperCase().charCodeAt(0) === keys[i - 1].toUpperCase().charCodeAt(0) + 1);
}

/** One inline option from the text after its key: the name up to the first clause end, the rest as detail. */
function inlineOption(key: string, chunk: string): ApprovalOption {
  const text = chunk.replace(/^[\s,;:·—–-]+/, "").replace(/[\s,;/]+(?:oppure|o|or|e|and)?\s*$/i, "").trim();
  // the option ends at its sentence: what follows is the agent's prose ("Raccomando B perché…")
  const sentence = /^([\s\S]*?[^\s.][.!?])(?:\s|$)/.exec(text)?.[1] ?? text;
  const stop = /\s*(?:[,;(/]|\.(?:\s|$)|\s(?:oppure|o|or)\s)/i.exec(sentence);
  let label = (stop ? sentence.slice(0, stop.index) : sentence).trim().replace(/[.:]+$/, "");
  let detail = (stop ? sentence.slice(stop.index) : "").replace(/^[\s,;.]+/, "").replace(/[\s,;]+(?:oppure|o|or)?\s*$/i, "").trim();
  const words = label.split(/\s+/);
  if (label.length > 80) { detail = [label, detail].filter(Boolean).join(" "); label = words.slice(0, 8).join(" ") + "…"; }
  const o: ApprovalOption = { key: key.toUpperCase(), label: label || `Opzione ${key.toUpperCase()}` };
  if (detail && detail !== "(raccomandata)" && detail !== "(raccomandato)") o.detail = detail;
  if (RECOMMENDS.test(sentence)) o.recommended = true;
  return o;
}

/** Inline options the line-by-line reading missed (see the call site for the shapes). */
function inlineOptions(markerLine: string, rest: string[]): ApprovalOption[] {
  const rawJoined = [markerLine, ...rest].join(" ");
  const at = MARKER.exec(stripEmphasis(rawJoined));
  const plain = stripEmphasis(rawJoined).slice(at ? at.index + at[0].length : 0);
  // 1. "A · name", "A — name", "A – name"
  const labelled = firstRun([...plain.matchAll(/(?:^|[\s(,;:/])([A-H]\d?)\s*[·—–]\s*/g)]);
  if (plausibleKeys(labelled.map((m) => m[1]))) {
    return labelled.map((m, i) => inlineOption(m[1], plain.slice(m.index! + m[0].length, labelled[i + 1]?.index ?? plain.length)));
  }
  // 2. "**A**, text …, oppure **B**, text"
  const rawFrom = at ? rawJoined.slice(Math.max(0, rawJoined.search(MARKER))) : rawJoined;
  const bold = firstRun([...rawFrom.matchAll(/\*\*([A-H]\d?)(?:\*\*|[,\s]+(?=[^*]{1,80}\*\*))/g)]);
  if (plausibleKeys(bold.map((m) => m[1]))) {
    return bold.map((m, i) => inlineOption(m[1], stripEmphasis(rawFrom.slice(m.index! + m[0].length, bold[i + 1]?.index ?? rawFrom.length))));
  }
  // 2b. "A completa (raccomandata), B compatta o C orizzontale", "A, marchio …, oppure B, …": keys in sequence
  const loose = firstRun([...plain.matchAll(/(?:^|[\s(;:/]|,\s)([A-H]\d?)(?:,\s+|\s+)(?!(?:oppure|o|or|e|and)\b)(?=[a-zà-ù«(])/g)]);
  if (plausibleKeys(loose.map((m) => m[1])) && sequentialKeys(loose.map((m) => m[1])) && /^\s*\**\s*A/i.test(plain.slice(0, 12))) {
    return loose.map((m, i) => inlineOption(m[1], plain.slice(m.index! + m[0].length, loose[i + 1]?.index ?? plain.length)));
  }
  // 3. keys only: "A, B o C", "A o B", "tra A, B e C"
  const list = /(?:^|[\s(:])([A-H]\d?)((?:\s*,\s*[A-H]\d?)*)\s*,?\s+(?:o|oppure|or|e|and)\s+([A-H]\d?)\b/.exec(plain.slice(0, 200));
  if (list) {
    const keys = [list[1], ...list[2].split(",").map((k) => k.trim()).filter(Boolean), list[3]];
    if (plausibleKeys(keys)) return keys.map((k) => ({ key: k.toUpperCase(), label: `Opzione ${k.toUpperCase()}` }));
  }
  return [];
}

/**
 * Read what is asked from the agent's text(s): the result first, then text outcomes.
 * With a «SCELTA RICHIESTA:» block, its options (bullet lines "A, «EC»: …" or inline
 * "A «EC» … B «MM»") and the recommended one; otherwise just the summary.
 */
export function extractApprovalDecision(texts: ReadonlyArray<string | undefined>): ApprovalDecision {
  const list = texts.filter((t): t is string => !!t && !!t.trim());
  const summary = firstParagraph(list[0]) ?? (list.length > 1 ? firstParagraph(list[1]) : undefined);

  for (const text of list) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const at = lines.findIndex((l) => MARKER.test(stripEmphasis(l)));
    if (at < 0) continue;

    const markerLine = stripEmphasis(lines[at]);
    const m = MARKER.exec(markerLine)!;
    const head = markerLine.slice(m.index + m[0].length).trim();
    const promptLines: string[] = head ? [head] : [];
    const options: ApprovalOption[] = [];
    const block: string[] = [lines[at]];

    let i = at + 1;
    let blank = 0;
    for (; i < lines.length && i <= at + 40; i++) {
      const line = lines[i];
      if (!line.trim()) {
        blank++;
        // A blank line ends the block once options were found and prose follows.
        if (options.length && blank >= 1) {
          const next = lines.slice(i + 1).find((l) => l.trim());
          if (!next || !OPTION_LINE.test(stripEmphasis(bulletless(next)).trim())) break;
        }
        continue;
      }
      if (/^#{1,6}\s/.test(line.trim()) && (options.length || promptLines.length)) break;
      blank = 0;
      block.push(line);
      const content = bulletless(line).trim();
      const opt = OPTION_LINE.exec(stripEmphasis(content));
      if (opt && opt[2].trim()) {
        // The raw text after the key, emphasis kept.
        const raw = content.replace(/^\**\s*(?:opzione|option|proposta|variante|scelta)?\s*[A-H]\d?\s*(?:[),.:·\-–—])?\s*\**\s*/i, "");
        options.push(parseOptionText(opt[1], raw || opt[2]));
      } else if (options.length) {
        // A continuation line of the last option.
        const last = options[options.length - 1];
        const plain = stripEmphasis(content);
        last.detail = last.detail ? `${last.detail} ${content}` : content;
        if (RECOMMENDS.test(plain)) last.recommended = true;
      } else {
        promptLines.push(stripEmphasis(content));
      }
    }

    // Inline options on the marker line or the prompt: "A «EC» … B «MM» …".
    if (options.length < 2) {
      const joined = stripEmphasis([lines[at], ...block.slice(1)].join(" "));
      const inline = [...joined.matchAll(/(?:^|[\s(,;:])([A-H]\d?)\s*[),:.]?\s*«([^»]{1,80})»([^«]*?)(?=(?:[\s(,;:][A-H]\d?\s*[),:.]?\s*«)|$)/g)];
      if (inline.length >= 2) {
        options.length = 0;
        for (const x of inline) {
          const detail = x[3].replace(/^[\s:,.\-–—]+/, "").replace(/[\s,;]+$/, "").trim();
          const o: ApprovalOption = { key: x[1].toUpperCase(), label: x[2].trim() };
          if (detail && !/^(?:…|\.\.\.)?$/.test(detail)) o.detail = detail.replace(/,?\s*(?:raccomando|consiglio|recommend)\b.*$/i, "").trim() || undefined;
          if (!o.detail) delete o.detail;
          options.push(o);
        }
        promptLines.length = 0;
        const before = joined.slice(joined.search(MARKER)).replace(MARKER, "").split(/(?:^|[\s(,;:])[A-H]\d?\s*[),:.]?\s*«/)[0].trim();
        if (before && !/^[…:.\s]*$/.test(before)) promptLines.push(before.replace(/[\s…:]+$/, ""));
      }
    }

    // Other inline shapes: "A · Ciocca, B · Iniziali o C · Doppia O", "**A — bianco (raccomandata)**, oppure **B — …**",
    // "**A**, marchio completo, oppure **B**, solo simbolo", "A, B o C. Raccomando B".
    if (options.length < 2) {
      const found = inlineOptions(lines[at], block.slice(1));
      if (found.length >= 2) {
        options.length = 0;
        options.push(...found);
        promptLines.length = 0;
      }
    }

    // The recommended key: an option that says so, else "raccomando A" anywhere in the block or text.
    let recommended = options.find((o) => o.recommended)?.key;
    if (!recommended) {
      const fromBlock = RECOMMENDS_KEY.exec(stripEmphasis(block.join("\n"))) ?? RECOMMENDS_KEY.exec(stripEmphasis(text));
      const key = fromBlock?.[1]?.toUpperCase();
      if (key && options.some((o) => o.key === key)) recommended = key;
    }
    for (const o of options) {
      if (recommended && o.key === recommended) o.recommended = true;
      else delete o.recommended;
    }

    let recommendationReason: string | undefined;
    const rec = options.find((o) => o.recommended);
    if (rec?.detail) {
      const plain = stripEmphasis(rec.detail);
      const r = /(?:la |lo )?(?:raccomand\w*|consiglio|consigliat\w*|recommend\w*)\s*[:：]?\s*(.*)$/i.exec(plain);
      if (r?.[1]?.trim()) {
        recommendationReason = r[1].trim();
        // The option's own detail without the recommendation sentence.
        const idx = plain.search(/(?:la |lo )?(?:raccomand\w*|consiglio|consigliat\w*|recommend\w*)/i);
        const own = plain.slice(0, idx).trim().replace(/[\s.,;:]+$/, "");
        rec.detail = own ? `${own}.` : undefined;
        if (!rec.detail) delete rec.detail;
      }
    }

    if (options.length >= 2 || head) {
      const decision: ApprovalDecision = { kind: options.length >= 2 ? "choice" : "summary", options: options.length >= 2 ? options : [] };
      const prompt = promptLines.join(" ").replace(/\s+/g, " ").trim();
      if (prompt) decision.prompt = prompt;
      if (options.length >= 2 && recommended) decision.recommended = recommended;
      if (options.length >= 2 && recommendationReason) decision.recommendationReason = recommendationReason;
      if (summary) decision.summary = summary;
      return decision;
    }
  }

  return { kind: "summary", options: [], ...(summary ? { summary } : {}) };
}

/** The note an approval with a chosen option carries to the next task: "Scelta: A «EC»". */
export function approvalChoiceNote(option: Pick<ApprovalOption, "key" | "label">, extra?: string): string {
  const head = `Scelta: ${option.key} «${option.label}»`;
  return extra?.trim() ? `${head}. ${extra.trim()}` : head;
}

// ── Header bits ──────────────────────────────────────────────────────

/** The gate's name as a question: a slug ("logo-scelta") becomes words ("Logo scelta"). */
export function approvalQuestion(gateName: string | undefined, gateId?: string): string {
  const name = (gateName ?? "").trim() || (gateId ?? "").trim();
  if (!name) return "Approval requested";
  if (/^[a-z0-9]+(?:[-_.][a-z0-9]+)+$/i.test(name) && !/\s/.test(name)) {
    const words = name.replace(/[-_.]+/g, " ").trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  return name;
}

/** Lead / zone codes in a title ("LAV-001", "TP-91100G", "RM-00141A-085"), in order, once each. */
export function approvalCodes(title: string | undefined): string[] {
  if (!title) return [];
  const out: string[] = [];
  for (const m of title.matchAll(/\b[A-Z]{2,5}-[0-9][0-9A-Z]{1,9}(?:-[0-9A-Z]{1,6})*\b/g)) {
    if (!out.includes(m[0])) out.push(m[0]);
  }
  return out;
}

// ── Attachments (supporting material) ────────────────────────────────

export type ApprovalAttachmentKind =
  | "image" | "svg" | "csv" | "markdown" | "pdf" | "html" | "json" | "text" | "audio" | "video" | "url" | "file";

export interface ApprovalAttachment {
  id: string;
  label: string;
  kind: ApprovalAttachmentKind;
  /** The outcome's file path: read it through GET /api/v1/files/read?path=… (fileUrl). */
  path?: string;
  /** File name, for chips. */
  fileName?: string;
  mimeType?: string;
  size?: number;
  /** text outcomes: the content. */
  text?: string;
  /** json outcomes: the data. */
  data?: unknown;
  /** External link (url outcomes, or media with a remote url). */
  url?: string;
  /** API path to read the file inline (relative to the server root). */
  fileUrl?: string;
  /** API path to download the file. */
  downloadUrl?: string;
}

const EXT_KIND: Record<string, ApprovalAttachmentKind> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", avif: "image", bmp: "image", heic: "image", heif: "image",
  svg: "svg", csv: "csv", tsv: "csv", md: "markdown", markdown: "markdown", mdx: "markdown", pdf: "pdf",
  html: "html", htm: "html", json: "json", txt: "text", log: "text",
  mp3: "audio", wav: "audio", ogg: "audio", m4a: "audio", mp4: "video", webm: "video", mov: "video",
};

/** What kind of material an outcome is, from its type, MIME type and extension. */
export function approvalAttachmentKind(o: Pick<TaskOutcome, "type" | "mimeType" | "path" | "label" | "url" | "text">): ApprovalAttachmentKind {
  const mime = (o.mimeType ?? "").toLowerCase();
  const ext = (o.path ?? "").split(/[?#]/)[0].split(".").pop()?.toLowerCase() ?? "";
  if (mime === "image/svg+xml" || ext === "svg") return "svg";
  if (mime.startsWith("image/")) return "image";
  if (mime === "text/csv" || mime === "text/tab-separated-values" || ext === "csv" || ext === "tsv") return "csv";
  if (mime === "text/markdown" || ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (mime === "text/html" || ext === "html" || ext === "htm") return "html";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (o.path && EXT_KIND[ext]) return EXT_KIND[ext];
  if (o.type === "json" || mime === "application/json") return "json";
  if (o.type === "text" && o.text != null) return "text";
  if (o.type === "url" || (!o.path && o.url)) return "url";
  if (mime.startsWith("text/")) return "text";
  return "file";
}

/** The files API path that reads (or downloads) a file. */
export function approvalFileUrl(path: string, download = false): string {
  const qs = new URLSearchParams({ path });
  if (download) qs.set("download", "1");
  // iPhone photos: a version every browser shows
  else if (/\.hei[cf]$/i.test(path)) qs.set("view", "1");
  return `/api/v1/files/read?${qs.toString()}`;
}

export function approvalAttachments(outcomes: readonly TaskOutcome[] | undefined): ApprovalAttachment[] {
  return (outcomes ?? []).map((o) => {
    const kind = approvalAttachmentKind(o);
    const a: ApprovalAttachment = { id: o.id, label: o.label || (o.path?.split("/").pop() ?? o.id), kind };
    if (o.path) {
      a.path = o.path;
      a.fileName = o.path.split("/").pop();
      a.fileUrl = approvalFileUrl(o.path);
      a.downloadUrl = approvalFileUrl(o.path, true);
    }
    if (o.mimeType) a.mimeType = o.mimeType;
    if (o.size != null) a.size = o.size;
    if (o.text != null) a.text = o.text;
    if (o.data !== undefined) a.data = o.data;
    if (o.url) a.url = o.url;
    return a;
  });
}

/** Display order of the groups of material. */
export const APPROVAL_ATTACHMENT_ORDER: ApprovalAttachmentKind[] = [
  "image", "svg", "text", "markdown", "csv", "json", "pdf", "html", "audio", "video", "url", "file",
];

/** Attachment counts by kind, for compact views ("3 images · 2 CSV"). */
export function approvalAttachmentCounts(attachments: readonly ApprovalAttachment[]): Partial<Record<ApprovalAttachmentKind, number>> {
  const out: Partial<Record<ApprovalAttachmentKind, number>> = {};
  for (const a of attachments) out[a.kind] = (out[a.kind] ?? 0) + 1;
  return out;
}

/**
 * Links in the agent's markdown that point at one of its outcome files on disk become files API
 * links, so "[Classifica](/data/…/ranking.csv)" opens the file instead of a dead route.
 */
export function rewriteOutcomeLinks(markdown: string, outcomes: readonly Pick<TaskOutcome, "path">[] | undefined, toUrl: (path: string) => string = approvalFileUrl): string {
  const paths = new Set((outcomes ?? []).map((o) => o.path).filter((p): p is string => !!p));
  return markdown.replace(/\]\((\/[^)\s]+)\)/g, (all, target: string) => {
    if (paths.has(target) || /\/\.polpo\/output\//.test(target)) return `](${toUrl(target)})`;
    return all;
  });
}

// ── The whole context ────────────────────────────────────────────────

export interface ApprovalContextAgent {
  name: string;
  displayName?: string;
  title?: string;
  avatar?: string;
  color?: string;
}

export interface ApprovalContext {
  /** The request itself (payload included, for "technical details"). */
  request: ApprovalRequest;
  /** The question to show: the gate's human name. */
  question: string;
  gate?: { id: string; name: string; hook: string; handler: string; maxRevisions?: number; includeOutcomes?: boolean };
  task?: {
    id: string;
    title: string;
    status: TaskStatus;
    assignTo?: string;
    group?: string;
    missionId?: string;
    revisionCount?: number;
    /** The agent's final message (markdown), links to its outcome files rewritten to the files API. */
    resultText?: string;
  };
  mission?: { id: string; name: string; status?: MissionStatus };
  agent?: ApprovalContextAgent;
  /** Lead / zone codes found in the task title. */
  codes: string[];
  decision: ApprovalDecision;
  attachments: ApprovalAttachment[];
  /** Rejections so far and the limit: past it only approve is left. */
  rejections?: { count: number; max: number; allowed: boolean };
  /** The task snapshot came from the request payload (the task no longer exists). */
  fromSnapshot?: boolean;
}

export interface ApprovalContextDeps {
  getTask?: (id: string) => Promise<Task | undefined>;
  getMission?: (id: string) => Promise<{ id: string; name: string; status?: MissionStatus } | undefined>;
  getAgent?: (name: string) => Promise<AgentConfig | undefined>;
  getGate?: (id: string) => ApprovalGate | undefined;
  canReject?: (id: string) => Promise<{ allowed: boolean; rejectionCount: number; maxRejections: number }>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The task in a request's hook payload ({ task } or the task itself), if it looks like one. */
export function approvalPayloadTask(payload: unknown): Task | undefined {
  if (!isRecord(payload)) return undefined;
  const t = isRecord(payload.task) ? payload.task : payload;
  return typeof t.id === "string" && typeof t.title === "string" ? (t as unknown as Task) : undefined;
}

/** Everything a person needs to decide a request: see ApprovalContext. Never throws on missing data. */
export async function buildApprovalContext(request: ApprovalRequest, deps: ApprovalContextDeps = {}): Promise<ApprovalContext> {
  const snapshot = approvalPayloadTask(request.payload);
  const taskId = request.taskId ?? snapshot?.id;
  let task: Task | undefined;
  if (taskId && deps.getTask) task = await deps.getTask(taskId).catch(() => undefined);
  const fromSnapshot = !task && !!snapshot;
  // A pending request reads the live task; the snapshot only when the task is gone.
  task = task ?? snapshot;

  const gate = deps.getGate?.(request.gateId);
  const missionId = request.missionId ?? task?.missionId;
  const mission = missionId && deps.getMission ? await deps.getMission(missionId).catch(() => undefined) : undefined;

  let agent: ApprovalContextAgent | undefined;
  if (task?.assignTo) {
    const cfg = deps.getAgent ? await deps.getAgent(task.assignTo).catch(() => undefined) : undefined;
    agent = { name: task.assignTo };
    const id = cfg?.identity;
    if (id?.displayName) agent.displayName = id.displayName;
    if (id?.title) agent.title = id.title;
    else if (cfg?.role) agent.title = cfg.role;
    if (id?.avatar) agent.avatar = id.avatar;
    if (id?.color) agent.color = id.color;
  }

  const outcomes = task?.outcomes ?? [];
  const resultRaw = task?.result?.stdout?.trim() || undefined;
  const textOutcomes = outcomes.filter((o) => o.type === "text" && o.text).map((o) => o.text as string);
  const decision = extractApprovalDecision([resultRaw, ...textOutcomes]);

  let rejections: ApprovalContext["rejections"];
  if (request.status === "pending" && deps.canReject) {
    const r = await deps.canReject(request.id).catch(() => undefined);
    if (r) rejections = { count: r.rejectionCount, max: r.maxRejections, allowed: r.allowed };
  }

  const ctx: ApprovalContext = {
    request,
    question: approvalQuestion(request.gateName || gate?.name, request.gateId),
    codes: approvalCodes(task?.title),
    decision,
    attachments: approvalAttachments(outcomes),
  };
  if (gate) {
    ctx.gate = { id: gate.id, name: gate.name, hook: gate.hook, handler: gate.handler };
    if (gate.maxRevisions != null) ctx.gate.maxRevisions = gate.maxRevisions;
    if (gate.includeOutcomes != null) ctx.gate.includeOutcomes = gate.includeOutcomes;
  }
  if (task) {
    ctx.task = { id: task.id, title: task.title, status: task.status };
    if (task.assignTo) ctx.task.assignTo = task.assignTo;
    if (task.group) ctx.task.group = task.group;
    if (task.missionId) ctx.task.missionId = task.missionId;
    if (task.revisionCount != null) ctx.task.revisionCount = task.revisionCount;
    if (resultRaw) ctx.task.resultText = rewriteOutcomeLinks(resultRaw, outcomes);
  }
  if (mission) ctx.mission = { id: mission.id, name: mission.name, ...(mission.status ? { status: mission.status } : {}) };
  else if (missionId) ctx.mission = { id: missionId, name: task?.group ?? missionId };
  if (agent) ctx.agent = agent;
  if (rejections) ctx.rejections = rejections;
  if (fromSnapshot) ctx.fromSnapshot = true;
  return ctx;
}

/** One line for a list (MCP, chat): the question, then the recommendation or the summary. */
export function approvalContextLine(ctx: ApprovalContext): string {
  const d = ctx.decision;
  const parts = [ctx.question];
  if (ctx.task) parts.push(`task «${ctx.task.title}»${ctx.agent ? ` by ${ctx.agent.displayName ?? ctx.agent.name}` : ""}`);
  if (d.kind === "choice") {
    const opts = d.options.map((o) => `${o.key} «${o.label}»${o.recommended ? " (recommended)" : ""}`).join(" / ");
    parts.push(`options: ${opts}`);
  }
  const counts = approvalAttachmentCounts(ctx.attachments);
  const c = Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(", ");
  if (c) parts.push(`attachments: ${c}`);
  return parts.join(" · ");
}

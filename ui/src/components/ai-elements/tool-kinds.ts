/**
 * What a tool call is about, read from its name, arguments and result, so chat can draw it as
 * people think of it: a page the browser opened (title, host, screenshot), the images a model
 * made, the file a call read or changed, a command and its exit code, the pages a search found,
 * the agent that was asked and its answer. Pure helpers (no React), shared by tool.tsx and
 * tool-cards.tsx; unknown tools are "generic" and keep the plain rendering.
 */
import type { ToolCallInfo } from "./tool-summary";

export type ToolKind =
  | "browser" | "image" | "file" | "shell" | "search" | "fetch" | "agent"
  | "data" | "decide" | "outcome" | "plan" | "skill" | "generic";

const FILE_NAMES = new Set([
  "read", "read_file", "write", "write_file", "edit", "edit_file", "multiedit", "filechange",
  "notebookedit", "apply_patch", "glob", "grep", "grep_files", "ls",
]);
const SHELL_NAMES = new Set(["bash", "shell", "run_with_vault", "exec_command"]);
const SEARCH_NAMES = new Set(["search_web", "web_search", "websearch", "search_find_similar", "polpo_search"]);
const FETCH_NAMES = new Set(["http_fetch", "web_fetch", "webfetch", "http_download"]);
const AGENT_NAMES = new Set(["ask_agent", "message_agent", "escalate"]);

export function toolKind(name: string): ToolKind {
  const n = name.toLowerCase();
  if (n.startsWith("browser_")) return "browser";
  if (n.startsWith("image_") || n.startsWith("polpo_image_")) return "image";
  if (FILE_NAMES.has(n)) return "file";
  if (SHELL_NAMES.has(n)) return "shell";
  if (SEARCH_NAMES.has(n) || n.endsWith("web_run") || n.endsWith(".web_search")) return "search";
  if (FETCH_NAMES.has(n)) return "fetch";
  if (AGENT_NAMES.has(n)) return "agent";
  if (n.startsWith("data_") || n.startsWith("polpo_data_")) return "data";
  if (n === "decide" || n === "polpo_decide") return "decide";
  if (n === "register_outcome") return "outcome";
  if (n === "todowrite" || n === "update_plan") return "plan";
  if (n === "skill") return "skill";
  return "generic";
}

// ── Small readers ──

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

/** A tool result parsed as JSON, when it is JSON (and not huge). */
export function parseResultJson(result?: string): unknown {
  if (!result || result.length > 400_000) return undefined;
  const t = result.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return undefined;
  try { return JSON.parse(t); } catch { return undefined; }
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

/** "https://www.example.com/a?b" → "example.com" (undefined when not a URL). */
export function hostOf(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const host = new URL(url).hostname;
    return host.replace(/^www\./, "") || undefined;
  } catch { return undefined; }
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif|bmp|heic|heif)$/i;
export const isImagePath = (p?: string): p is string => !!p && IMAGE_EXT.test(p.trim());

function lineCount(text: string): number {
  if (!text) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// ── Browser ──

export interface BrowserPage { url?: string; title?: string; host?: string }

/** The page a browser call reports (navigate, eval, tabs) or was given (navigate's url). */
export function browserPageOf(tool: ToolCallInfo): BrowserPage | undefined {
  const json = asRecord(parseResultJson(tool.result));
  let url = str(json?.url) ?? str(json?.origin);
  let title = str(json?.title);
  const inner = asRecord(json?.result);
  if (inner) { url = url ?? str(inner.url); title = title ?? str(inner.title); }
  const tabs = Array.isArray(json?.tabs) ? json.tabs.map(asRecord).filter(Boolean) : [];
  const active = tabs.find((t) => t?.active) ?? undefined;
  if (active) { url = url ?? str(active.url); title = title ?? str(active.title); }
  if (tool.name.toLowerCase() === "browser_navigate") url = url ?? str(tool.arguments?.url);
  if (!url && !title) return undefined;
  return { url, title, host: hostOf(url) };
}

/** Where a screenshot was saved: the result's path, else the one it was asked for. */
export function screenshotPathOf(tool: ToolCallInfo): string | undefined {
  if (tool.name.toLowerCase() !== "browser_screenshot" || tool.state !== "completed") return undefined;
  const json = asRecord(parseResultJson(tool.result));
  const fromResult = str(json?.path) ?? str(json?.file) ?? tool.result?.match(/([^\s"'`]+\.(?:png|jpe?g|webp))/i)?.[1];
  const p = fromResult ?? str(tool.arguments?.path);
  return isImagePath(p) ? p : undefined;
}

/** The accessible name of a snapshot ref ("@e12" → "Accedi") from the page's last snapshot. */
export function refNameIn(snapshot: string | undefined, selector: string | undefined): string | undefined {
  if (!snapshot || !selector) return undefined;
  const ref = selector.match(/^@?(e\d+)$/)?.[1];
  if (!ref) return undefined;
  const block = snapshot.match(new RegExp(`"${ref}"\\s*:\\s*\\{([^}]*)\\}`))?.[1];
  if (!block) return undefined;
  const name = block.match(/"name"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1];
  if (!name) return undefined;
  try { return clip(JSON.parse(`"${name}"`) as string, 48) || undefined; } catch { return clip(name, 48) || undefined; }
}

/** What each browser call happened on: the page open at that point, the element a ref named. */
export interface BrowserContext { page?: BrowserPage; element?: string }

/** Walk a message's tool calls in order: the current page and last snapshot, for each browser call. */
export function browserContexts(tools: ToolCallInfo[]): Map<string, BrowserContext> {
  const out = new Map<string, BrowserContext>();
  let page: BrowserPage | undefined;
  let snapshot: string | undefined;
  for (const tool of tools) {
    if (toolKind(tool.name) !== "browser") continue;
    const name = tool.name.toLowerCase();
    const reported = browserPageOf(tool);
    if (reported) page = { ...page, ...reported, host: reported.host ?? page?.host };
    if (name === "browser_snapshot" && tool.result) snapshot = tool.result;
    const element = refNameIn(snapshot, str(tool.arguments?.selector) ?? str(tool.arguments?.ref));
    out.set(tool.id, { page, element });
    if (name === "browser_navigate" || name === "browser_back" || name === "browser_forward" || name === "browser_close") snapshot = undefined;
  }
  return out;
}

/** A browser call as one readable sentence ("Clicked «Accedi»", "Typed into «Search»"). */
export function browserSentence(tool: ToolCallInfo, ctx?: BrowserContext): { label: string; target?: string } | undefined {
  const running = tool.state === "preparing" || tool.state === "calling";
  const args = tool.arguments ?? {};
  const name = tool.name.toLowerCase();
  const selector = str(args.selector) ?? str(args.ref);
  const element = ctx?.element ? `«${ctx.element}»` : selector && !/^@?e\d+$/.test(selector) ? selector : undefined;
  const v = (now: string, done: string) => (running ? now : done);
  switch (name) {
    case "browser_navigate": {
      const page = browserPageOf(tool);
      // the page card under the line carries the title: the line names the site
      return { label: v("Opening", "Opened"), target: page?.host ?? page?.title ?? str(args.url) };
    }
    case "browser_click": return { label: v("Clicking", "Clicked"), target: element ?? "an element" };
    case "browser_hover": return { label: v("Hovering", "Hovered"), target: element ?? "an element" };
    case "browser_fill":
    case "browser_type":
      return { label: v("Typing into", "Typed into"), target: element ?? "a field" };
    case "browser_select": return { label: v("Choosing", "Chose"), target: str(args.value) ?? str(args.values) ?? element };
    case "browser_press": return { label: v("Pressing", "Pressed"), target: str(args.key) };
    case "browser_scroll": return { label: v("Scrolling", "Scrolled"), target: str(args.direction) };
    case "browser_screenshot": return { label: v("Taking a screenshot", "Took a screenshot"), target: ctx?.page?.host };
    case "browser_snapshot": return { label: v("Reading the page", "Read the page"), target: ctx?.page?.host };
    case "browser_eval": return { label: v("Running a script on the page", "Ran a script on the page"), target: ctx?.page?.host };
    case "browser_get": return { label: v("Reading", "Read"), target: str(args.what) ? `the page's ${String(args.what)}` : undefined };
    case "browser_wait": return { label: v("Waiting for", "Waited for"), target: str(args.text) ?? str(args.url) ?? str(args.load_state) ?? element ?? (typeof args.timeout_ms === "number" ? `${Math.round(args.timeout_ms / 100) / 10} s` : undefined) };
    case "browser_tabs": return { label: v("Checking tabs", "Checked tabs"), target: str(args.action) && args.action !== "list" ? String(args.action) : undefined };
    case "browser_back": return { label: v("Going back", "Went back") };
    case "browser_forward": return { label: v("Going forward", "Went forward") };
    case "browser_reload": return { label: v("Reloading the page", "Reloaded the page") };
    case "browser_close": return { label: v("Closing the browser", "Closed the browser") };
    default: return undefined;
  }
}

// ── Images ──

/** Images a call produced (image_generate / image_edit: "Image saved: <path> (…)"). */
export function producedImagesOf(tool: ToolCallInfo): string[] {
  if (tool.state !== "completed" || !tool.result) return [];
  const out: string[] = [];
  for (const m of tool.result.matchAll(/Image (?:saved|edited|written)\s*:\s*(\S+?\.(?:png|jpe?g|webp|gif|avif))\b/gi)) out.push(m[1]);
  if (out.length === 0) {
    const json = asRecord(parseResultJson(tool.result));
    const p = str(json?.path);
    if (isImagePath(p)) out.push(p);
  }
  if (out.length === 0 && toolKind(tool.name) === "image" && !/analy[sz]e|show/i.test(tool.name)) {
    const p = str(tool.arguments?.path);
    if (isImagePath(p)) out.push(p);
  }
  return Array.from(new Set(out)).slice(0, 8);
}

/** The images a call looked at (image_analyze's path, image_edit's source images). */
export function inputImagesOf(tool: ToolCallInfo): string[] {
  const args = tool.arguments ?? {};
  const raw = [args.image, args.images, /analy[sz]e|show/i.test(tool.name) ? args.path : undefined]
    .flatMap((v) => (Array.isArray(v) ? v : [v]));
  return raw.filter((p): p is string => isImagePath(typeof p === "string" ? p : undefined)).slice(0, 4);
}

/** A registered outcome's image (its stored path, servable from the project). */
export function outcomeImageOf(tool: ToolCallInfo): string | undefined {
  if (tool.state !== "completed") return undefined;
  const stored = tool.result?.match(/^\s*Path:\s*(\S+)/m)?.[1];
  if (isImagePath(stored)) return stored;
  return undefined;
}

/** Every picture a call can show as a thumbnail, in order. */
export function thumbnailsOf(tool: ToolCallInfo): string[] {
  const shot = screenshotPathOf(tool);
  if (shot) return [shot];
  const kind = toolKind(tool.name);
  if (kind === "image") {
    const made = producedImagesOf(tool);
    return made.length ? made : tool.state === "completed" ? inputImagesOf(tool) : [];
  }
  if (kind === "outcome") {
    const img = outcomeImageOf(tool);
    return img ? [img] : [];
  }
  return [];
}

// ── Shell ──

/** "Exit code: 1" → 1; a timeout → "timeout"; nothing known → undefined. */
export function shellExitOf(tool: ToolCallInfo): number | "timeout" | undefined {
  if (toolKind(tool.name) !== "shell" || !tool.result) return undefined;
  if (/^\s*Error: the command timed out/i.test(tool.result)) return "timeout";
  const m = tool.result.match(/^\s*(?:Exit code|exit_code|Process exited with code)\s*[:=]?\s*(-?\d+)/im);
  return m ? Number(m[1]) : undefined;
}

export function shellCommandOf(tool: ToolCallInfo): string | undefined {
  const raw = tool.arguments?.command ?? tool.arguments?.cmd;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw.map(String).join(" ");
  return undefined;
}

// ── Files ──

export interface FileInfo {
  path: string;
  name: string;
  /** read: lines shown; write: lines written; edit: lines removed / added. */
  lines?: number;
  removed?: number;
  added?: number;
  /** write: the content written. */
  content?: string;
  /** edit: a small unified-like diff built from the old and new text. */
  diff?: string;
}

const PATH_KEYS = ["path", "file_path", "filePath", "file", "notebook_path"];

export function fileInfoOf(tool: ToolCallInfo): FileInfo | undefined {
  const name = tool.name.toLowerCase();
  if (toolKind(name) !== "file" || ["glob", "grep", "grep_files", "ls", "apply_patch"].includes(name)) return undefined;
  const args = tool.arguments ?? {};
  let path: string | undefined;
  for (const k of PATH_KEYS) { path = path ?? str(args[k]); }
  if (!path && name === "read" && tool.result) path = tool.result.match(/<path>([^<]+)<\/path>/)?.[1];
  if (!path) return undefined;
  const info: FileInfo = { path, name: baseName(path) };
  if ((name === "read" || name === "read_file") && tool.state === "completed" && tool.result) {
    const numbered = tool.result.match(/^\s*\d+[:|→\t]/gm);
    info.lines = numbered?.length || lineCount(tool.result);
  }
  const content = str(args.content);
  if ((name === "write" || name === "write_file") && content !== undefined) {
    info.content = content;
    info.lines = lineCount(content);
  }
  const oldText = typeof (args.oldString ?? args.old_string) === "string" ? String(args.oldString ?? args.old_string) : undefined;
  const newText = typeof (args.newString ?? args.new_string) === "string" ? String(args.newString ?? args.new_string) : undefined;
  if (oldText !== undefined && newText !== undefined) {
    const oldLines = oldText ? oldText.split("\n") : [];
    const newLines = newText ? newText.split("\n") : [];
    // lines both sides share at the start and end are context, not change
    let head = 0;
    while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head++;
    let tail = 0;
    while (
      tail < oldLines.length - head && tail < newLines.length - head
      && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
    ) tail++;
    const removed = oldLines.slice(head, oldLines.length - tail);
    const added = newLines.slice(head, newLines.length - tail);
    info.removed = removed.length;
    info.added = added.length;
    info.diff = [
      ...oldLines.slice(0, head).map((l) => ` ${l}`),
      ...removed.map((l) => `-${l}`),
      ...added.map((l) => `+${l}`),
      ...oldLines.slice(oldLines.length - tail).map((l) => ` ${l}`),
    ].join("\n");
  }
  return info;
}

// ── Web search / fetch ──

export interface WebResult { title: string; url: string; host?: string }

/** Up to `max` result links from a search result (JSON, Polpo's numbered list, or "Title (url)" lines). */
export function webResultsOf(tool: ToolCallInfo, max = 5): WebResult[] {
  const result = tool.result;
  if (!result || tool.state !== "completed") return [];
  const out: WebResult[] = [];
  const seen = new Set<string>();
  const add = (title: string | undefined, url: string | undefined) => {
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url) || out.length >= max) return;
    seen.add(url);
    out.push({ title: clip(title || hostOf(url) || url, 90), url, host: hostOf(url) });
  };
  const json = parseResultJson(result);
  if (json !== undefined) {
    const visit = (v: unknown, depth: number) => {
      if (out.length >= max || depth > 6) return;
      if (Array.isArray(v)) { v.forEach((x) => visit(x, depth + 1)); return; }
      const r = asRecord(v);
      if (!r) return;
      if (typeof r.url === "string") add(str(r.title) ?? str(r.name), r.url);
      // text blocks (MCP content) that carry their own "Title (url)" lines
      if (typeof r.text === "string") scanText(r.text);
      for (const [k, child] of Object.entries(r)) if (k !== "url" && k !== "text" && typeof child === "object") visit(child, depth + 1);
    };
    const scanText = (text: string) => {
      for (const m of text.matchAll(/^(.{3,140}?) \((https?:\/\/[^\s)]+)\)\s*$/gm)) add(m[1].replace(/^[-*\d.\s]+/, ""), m[2]);
    };
    visit(json, 0);
    if (out.length) return out;
  }
  for (const m of result.matchAll(/\*\*(.+?)\*\*\s*\n\s*(https?:\/\/\S+)/g)) add(m[1], m[2]);
  for (const m of result.matchAll(/^(.{3,140}?) \((https?:\/\/[^\s)]+)\)\s*$/gm)) add(m[1].replace(/^[-*\d.\s]+/, ""), m[2]);
  return out;
}

/** A search call's query (also Codex's web_run, which takes several). */
export function searchQueryOf(tool: ToolCallInfo): string | undefined {
  const args = tool.arguments ?? {};
  const q = str(args.query) ?? str(args.q) ?? str(args.url);
  if (q) return q;
  const many = args.system2_search_query ?? args.search_query ?? args.queries;
  if (Array.isArray(many)) {
    const first = many.map((x) => (typeof x === "string" ? x : str(asRecord(x)?.q))).find(Boolean);
    if (first) return many.length > 1 ? `${first} (+${many.length - 1})` : first;
  }
  return undefined;
}

/** "Status: 200 OK" from http_fetch; "Downloaded 414904 bytes" from http_download. */
export function fetchStatusOf(tool: ToolCallInfo): string | undefined {
  if (!tool.result) return undefined;
  const status = tool.result.match(/^\s*Status:\s*(\d{3})/m)?.[1];
  if (status) return status;
  const bytes = tool.result.match(/^Downloaded (\d+) bytes/)?.[1];
  if (bytes) return formatBytes(Number(bytes));
  return undefined;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
  return `${Math.round(n / (1024 * 102.4)) / 10} MB`;
}

// ── Agents ──

export function agentTargetOf(tool: ToolCallInfo): string | undefined {
  const args = tool.arguments ?? {};
  return str(args.agent) ?? str(args.agentName) ?? str(args.to) ?? str(args.target);
}

export function agentQuestionOf(tool: ToolCallInfo): string | undefined {
  const args = tool.arguments ?? {};
  return str(args.question) ?? str(args.message) ?? str(args.reason) ?? str(args.text);
}

/** The other agent's answer, without the "foreman answered:" opener. */
export function agentAnswerOf(tool: ToolCallInfo): string | undefined {
  if (tool.state !== "completed" || !tool.result) return undefined;
  // the note that the message went out ("Asked foreman. Their answer will arrive…") is not an answer
  if (/^\s*(?:(?:Asked|Handed to|Escalated to) .+?(?:\.|:) |.+ has not answered yet: )/.test(tool.result)) return undefined;
  return tool.result.replace(/^\s*[\w.-]+ (?:answered|replied|says)\s*:\s*\n?/i, "").trim() || undefined;
}

// ── Data, decisions, outcomes, plans ──

/** Rows a data call returned ("rows": […]) or changed ("rowCount"). */
export function dataRowsOf(tool: ToolCallInfo): number | undefined {
  const json = asRecord(parseResultJson(tool.result));
  if (!json) return undefined;
  if (Array.isArray(json.rows)) return json.rows.length;
  for (const k of ["rowCount", "rowsAffected", "affectedRows", "count"]) if (typeof json[k] === "number") return json[k] as number;
  return undefined;
}

export function sqlOf(tool: ToolCallInfo): string | undefined {
  const args = tool.arguments ?? {};
  const sql = str(args.sql) ?? str(args.query);
  if (sql) return sql;
  if (Array.isArray(args.statements)) {
    return args.statements.map((s) => str(asRecord(s)?.sql) ?? "").filter(Boolean).join(";\n") || undefined;
  }
  return undefined;
}

/** The human part of decide's result (its list), without the JSON tail. */
export function decisionLinesOf(tool: ToolCallInfo): { lines: string[]; uncertain: number } | undefined {
  if (!tool.result || tool.state !== "completed") return undefined;
  const human = tool.result.split(/\n\s*\n(?=[[{])/)[0];
  const lines = human.split("\n").filter((l) => /^\s*-\s/.test(l)).map((l) => l.replace(/^\s*-\s*/, ""));
  if (lines.length === 0) {
    const first = human.split("\n").find((l) => l.trim());
    return first ? { lines: [first.trim()], uncertain: /uncertain/i.test(first) ? 1 : 0 } : undefined;
  }
  return { lines, uncertain: lines.filter((l) => /uncertain/i.test(l)).length };
}

export interface PlanItem { content: string; status: string }

export function planItemsOf(tool: ToolCallInfo): PlanItem[] {
  const raw = tool.arguments?.todos ?? tool.arguments?.plan ?? tool.arguments?.items;
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => {
    const r = asRecord(x);
    return { content: str(r?.content) ?? str(r?.step) ?? str(r?.title) ?? "", status: str(r?.status) ?? "pending" };
  }).filter((x) => x.content).slice(0, 30);
}

// ── The line ──

/** A friendlier [label, target] for the kinds above; undefined: keep the generic line. */
export function friendlyLine(tool: ToolCallInfo, ctx?: BrowserContext): { label: string; target?: string } | undefined {
  const running = tool.state === "preparing" || tool.state === "calling";
  const v = (now: string, done: string) => (running ? now : done);
  const name = tool.name.toLowerCase();
  const kind = toolKind(name);
  const args = tool.arguments ?? {};
  switch (kind) {
    case "browser": return browserSentence(tool, ctx);
    case "image":
      if (/analy[sz]e/.test(name)) return { label: v("Looking at image", "Looked at image"), target: inputImagesOf(tool)[0] ? baseName(inputImagesOf(tool)[0]) : undefined };
      if (/edit/.test(name)) return { label: v("Editing image", "Edited image"), target: str(args.prompt) ? clip(String(args.prompt), 80) : undefined };
      if (/show/.test(name)) return { label: v("Showing image", "Showed image") };
      return { label: v("Generating image", "Generated image"), target: str(args.prompt) ? clip(String(args.prompt), 80) : undefined };
    case "shell":
      if (name === "run_with_vault") return { label: v("Running with vault secrets", "Ran with vault secrets"), target: shellCommandOf(tool) ? clip(shellCommandOf(tool)!.split("\n")[0], 80) : undefined };
      return undefined;
    case "file":
      if (name === "filechange") {
        const ev = str(args.event);
        const verb = ev === "create" || ev === "add" ? v("Creating file", "Created file") : ev === "delete" || ev === "remove" ? v("Deleting file", "Deleted file") : v("Changing file", "Changed file");
        return { label: verb, target: str(args.path) };
      }
      return undefined;
    case "search": {
      if (name.endsWith("web_run")) return { label: v("Searching the web for", "Searched the web for"), target: searchQueryOf(tool) ? `“${clip(searchQueryOf(tool)!, 80)}”` : undefined };
      return undefined;
    }
    case "agent": {
      const who = agentTargetOf(tool);
      if (name === "escalate") return { label: v("Escalating to", "Escalated to"), target: who };
      if (name === "message_agent") return { label: v("Messaging", "Messaged"), target: who };
      return { label: v("Asking", "Asked"), target: who };
    }
    case "data": {
      const sql = sqlOf(tool);
      if (name.endsWith("list_sources")) return { label: v("Listing data sources", "Listed data sources") };
      if (name.endsWith("describe")) return { label: v("Reading the schema", "Read the schema"), target: str(args.table) ?? str(args.sourceId) };
      if (name.endsWith("transaction")) {
        const n = Array.isArray(args.statements) ? args.statements.length : undefined;
        return { label: v("Updating data", "Updated data"), target: n ? `${n} ${n === 1 ? "statement" : "statements"}` : undefined };
      }
      if (name.endsWith("mutate")) return { label: v("Changing data", "Changed data"), target: str(args.table) ?? (sql ? clip(sql, 80) : undefined) };
      return { label: v("Querying data", "Queried data"), target: sql ? clip(sql, 80) : str(args.view) };
    }
    case "decide": {
      const d = decisionLinesOf(tool);
      const items = asRecord(args.state) ? Object.keys(args.state as object).length : undefined;
      const target = d && d.lines.length > 1
        ? `${d.lines.length} items${d.uncertain ? `, ${d.uncertain} uncertain` : ""}`
        : d?.lines[0] ? clip(d.lines[0], 80) : items ? `${items} items` : str(args.question) ? clip(String(args.question), 80) : undefined;
      return { label: v("Deciding", "Decided"), target };
    }
    case "outcome": return { label: v("Registering outcome", "Registered outcome"), target: str(args.label) ? clip(String(args.label), 80) : undefined };
    case "plan": {
      const items = planItemsOf(tool);
      const done = items.filter((i) => i.status === "completed").length;
      return { label: v("Updating the plan", "Updated the plan"), target: items.length ? `${done}/${items.length} done` : undefined };
    }
    case "skill": return { label: v("Using skill", "Used skill"), target: str(args.name) ?? str(args.skill) };
    default: return undefined;
  }
}

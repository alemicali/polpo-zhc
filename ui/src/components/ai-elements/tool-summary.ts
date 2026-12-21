/**
 * The single muted line a tool call collapses to in chat ("Read file · src/app.ts",
 * "Searched the web for “polpo”", "Ran bash · npm test"), like claude.ai. Pure helpers,
 * kept out of tool.tsx so that file only exports components.
 */

import { friendlyLine, toolKind, type BrowserContext } from "./tool-kinds";

export type ToolState = "preparing" | "calling" | "completed" | "error" | "interrupted";

export interface ToolCallInfo {
  id: string;
  name: string;
  argumentsText?: string;
  arguments?: Record<string, unknown>;
  result?: string;
  progress?: {
    message: string;
    taskId?: string;
    status?: string;
    elapsedMs?: number;
  };
  state: ToolState;
  /** An edit's unified diff (coding chats: Edit, Write, apply_patch…). */
  diff?: string;
  /** Images the tool returned (a connector's camera snapshot), saved in the media log. */
  images?: Array<{ mediaId: string; index: number; url: string; mimeType: string }>;
}

/** Convert tool_name to "Tool name" (sentence case, like the rest of the line). */
export function formatToolName(name: string): string {
  const spaced = name.replace(/[_-]+/g, " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : name;
}

/** [while running, once done] verbs for the tools people see most. Others: "Tool name". */
const TOOL_VERBS: Record<string, [string, string]> = {
  read: ["Reading file", "Read file"],
  read_file: ["Reading file", "Read file"],
  write: ["Writing file", "Wrote file"],
  write_file: ["Writing file", "Wrote file"],
  edit: ["Editing file", "Edited file"],
  edit_file: ["Editing file", "Edited file"],
  bash: ["Running bash", "Ran bash"],
  glob: ["Finding files", "Found files"],
  grep: ["Searching files", "Searched files"],
  grep_files: ["Searching files", "Searched files"],
  ls: ["Listing", "Listed"],
  search_web: ["Searching the web for", "Searched the web for"],
  web_search: ["Searching the web for", "Searched the web for"],
  search_find_similar: ["Finding similar pages to", "Found similar pages to"],
  http_fetch: ["Fetching", "Fetched"],
  web_fetch: ["Fetching", "Fetched"],
  http_download: ["Downloading", "Downloaded"],
  browser_navigate: ["Opening", "Opened"],
  browser_screenshot: ["Taking a screenshot", "Took a screenshot"],
  browser_snapshot: ["Reading the page", "Read the page"],
  browser_click: ["Clicking", "Clicked"],
  browser_type: ["Typing", "Typed"],
  memory_save: ["Saving memory", "Saved memory"],
  memory_get: ["Reading memory", "Read memory"],
  create_task: ["Creating task", "Created task"],
  wait_for_task: ["Waiting for task", "Waited for task"],
  ask_agent: ["Asking", "Asked"],
  message_agent: ["Messaging", "Messaged"],
  image_generate: ["Generating image", "Generated image"],
  artifact_create: ["Creating artifact", "Created artifact"],
  artifact_update: ["Updating artifact", "Updated artifact"],
  artifact_from_file: ["Publishing artifact from a file", "Published artifact from a file"],
  render_widget: ["Rendering widget", "Rendered widget"],
  // Claude Code's and Codex's own tools (coding chats), looked up in lower case
  multiedit: ["Editing file", "Edited file"],
  notebookedit: ["Editing notebook", "Edited notebook"],
  shell: ["Running", "Ran"],
  apply_patch: ["Changing files", "Changed files"],
  webfetch: ["Fetching", "Fetched"],
  websearch: ["Searching the web for", "Searched the web for"],
  todowrite: ["Updating the plan", "Updated the plan"],
  // Polpo's own autonomy tools (plans to approve, the thread's notes)
  intent_propose: ["Proposing a plan", "Proposed a plan"],
  intent_list: ["Checking the plans", "Checked the plans"],
  intent_update: ["Updating a plan", "Updated a plan"],
  thread_update: ["Updating the thread notes", "Updated the thread notes"],
  thread_get: ["Reading the thread notes", "Read the thread notes"],
};

/** "mcp__gmail-personale__search_threads" → the connector ("Gmail personale") and its tool ("Search threads"). */
function mcpParts(name: string): { connector: string; action: string } | undefined {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!m) return undefined;
  return { connector: formatToolName(m[1]), action: formatToolName(m[2]) };
}

/** The tool's verbs: its own name, else in lower case (Claude Code names them Edit, Bash, Read…). */
function verbsOf(name: string): [string, string] | undefined {
  return TOOL_VERBS[name] ?? TOOL_VERBS[name.toLowerCase()];
}

/** Tools whose target reads like a phrase ("Searched the web for “x”"), not "Verb · x". */
const QUOTED_TARGET = new Set(["search_web", "web_search", "search_find_similar", "websearch"]);

/** Argument keys that name what a call is about, in order of preference. */
const TARGET_KEYS = [
  "path", "file_path", "filePath", "file", "command", "query", "pattern", "url",
  "title", "name", "agent", "agentName", "taskId", "task_id", "id",
];

const PATTERN_FIRST = new Set(["grep", "grep_files", "glob"]);

function oneLine(value: string, max = 80): string {
  const first = value.split(/\r?\n/).find((l) => l.trim()) ?? "";
  const trimmed = first.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** What the call is about: the path, command, query, URL… from its arguments. */
function toolTarget(tool: ToolCallInfo): string | undefined {
  const args = tool.arguments;
  if (!args) return undefined;
  // searches are about their pattern, not the folder they look in
  const keys = PATTERN_FIRST.has(tool.name.toLowerCase()) ? ["pattern", ...TARGET_KEYS] : TARGET_KEYS;
  for (const key of keys) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return oneLine(v);
    if (typeof v === "number") return String(v);
  }
  return undefined;
}

/** Short reason for a failed call: the first line of its error output. */
export function toolErrorReason(tool: ToolCallInfo): string | undefined {
  if (!tool.result) return undefined;
  const line = oneLine(tool.result.replace(/^\s*(?:error|failed)\s*:\s*/i, ""), 72);
  return line || undefined;
}

export interface ToolSummary {
  /** "Read file", "Ran bash", "Searched the web for", "Get status"… */
  label: string;
  /** "src/app.ts", "npm test", "“polpo”"… */
  target?: string;
  /** Whole line as plain text: "Read file · src/app.ts". */
  text: string;
}

/** The single muted line a tool call collapses to, like claude.ai. */
export function describeTool(tool: ToolCallInfo, ctx?: BrowserContext): ToolSummary {
  // browser actions, images, agents, data, decisions…: a sentence of their own
  const friendly = friendlyLine(tool, ctx);
  if (friendly) {
    const target = friendly.target ? oneLine(friendly.target) : undefined;
    const quoted = !!target && target.startsWith("“");
    const text = target ? (quoted ? `${friendly.label} ${target}` : `${friendly.label} · ${target}`) : friendly.label;
    return { label: friendly.label, target, text };
  }
  const running = tool.state === "preparing" || tool.state === "calling";
  const verbs = verbsOf(tool.name);
  // a connector's tool: what it does, then where ("Search threads in Gmail personale")
  const mcp = verbs ? undefined : mcpParts(tool.name);
  const label = verbs ? verbs[running ? 0 : 1] : mcp ? `${mcp.action} in ${mcp.connector}` : formatToolName(tool.name);
  const raw = toolTarget(tool);
  const target = raw && QUOTED_TARGET.has(tool.name.toLowerCase()) ? `“${raw}”` : raw;
  const text = target
    ? QUOTED_TARGET.has(tool.name.toLowerCase()) ? `${label} ${target}` : `${label} · ${target}`
    : label;
  return { label, target, text };
}

export function isRunning(state: ToolState) {
  return state === "preparing" || state === "calling";
}


/** "a file" / "4 files": a count in words for the summary of a group. */
function counted(n: number, one: string, many: string): string {
  return n === 1 ? `${/^[aeiou]/i.test(one) ? "an" : "a"} ${one}` : `${n} ${many}`;
}

/** The activity a call stands for in a group's summary, with its noun when it counts things. */
function activityOf(tool: ToolCallInfo): { key: string; phrase: (n: number) => string } {
  const name = tool.name.toLowerCase();
  const kind = toolKind(name);
  switch (kind) {
    case "file":
      if (/^(read|read_file)$/.test(name)) return { key: "read", phrase: (n) => `read ${counted(n, "file", "files")}` };
      if (/^(glob|grep|grep_files|ls)$/.test(name)) return { key: "find", phrase: (n) => (n === 1 ? "searched files" : `searched files ${n} times`) };
      if (/^(write|write_file)$/.test(name)) return { key: "write", phrase: (n) => `wrote ${counted(n, "file", "files")}` };
      return { key: "edit", phrase: (n) => `edited ${counted(n, "file", "files")}` };
    case "shell": return { key: "shell", phrase: (n) => `ran ${counted(n, "command", "commands")}` };
    case "search": return { key: "search", phrase: (n) => (n === 1 ? "searched the web" : `searched the web ${n} times`) };
    case "fetch": return { key: "fetch", phrase: (n) => `fetched ${counted(n, "page", "pages")}` };
    case "browser": return { key: "browser", phrase: () => "used the browser" };
    case "image": return { key: "image", phrase: (n) => `worked on ${counted(n, "image", "images")}` };
    case "agent": return { key: "agent", phrase: (n) => (n === 1 ? "talked to an agent" : `talked to agents ${n} times`) };
    case "data": return { key: "data", phrase: (n) => (n === 1 ? "queried data" : `queried data ${n} times`) };
    case "decide": return { key: "decide", phrase: (n) => (n === 1 ? "made a decision" : `made ${n} decisions`) };
    case "plan": return { key: "plan", phrase: () => "updated the plan" };
    case "skill": return { key: "skill", phrase: (n) => `used ${counted(n, "skill", "skills")}` };
    case "outcome": return { key: "outcome", phrase: (n) => `registered ${counted(n, "outcome", "outcomes")}` };
    default: return { key: "other", phrase: (n) => `used ${counted(n, "tool", "tools")}` };
  }
}

/**
 * What a finished group of calls did, in words, like claude.ai: "Searched the web, read 4 files,
 * edited 4 files". The first three activities in the order they happened, then "and N more steps".
 */
export function groupSummary(tools: ToolCallInfo[]): string {
  const order: string[] = [];
  const counts = new Map<string, { n: number; phrase: (n: number) => string }>();
  for (const t of tools) {
    const a = activityOf(t);
    const entry = counts.get(a.key);
    if (entry) entry.n += 1;
    else { counts.set(a.key, { n: 1, phrase: a.phrase }); order.push(a.key); }
  }
  // "other" tools go last: the named activities read first
  const keys = [...order.filter((k) => k !== "other"), ...order.filter((k) => k === "other")];
  const parts = keys.map((k) => { const e = counts.get(k)!; return e.phrase(e.n); });
  const shown = parts.slice(0, 3);
  let text = shown.join(", ");
  if (parts.length > 3) {
    const rest = keys.slice(3).reduce((sum, k) => sum + counts.get(k)!.n, 0);
    text += ` and ${rest} more ${rest === 1 ? "step" : "steps"}`;
  }
  if (parts.length === 1 && keys[0] === "other") text = `used ${tools.length} ${tools.length === 1 ? "tool" : "tools"}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

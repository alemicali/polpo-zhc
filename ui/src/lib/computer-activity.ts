/**
 * What a conversation or a task run did on a computer or in a browser, for the side panel
 * (chat and task detail): the browser calls (browser_navigate, browser_click, browser_screenshot…)
 * and the computer calls (computer_exec, computer_input, computer_screenshot…), in order, each as
 * one readable line with its page, time, outcome and pictures. Pure: no React, no I/O.
 *
 * - Chat: the messages' tool calls (their segments, else toolCalls), with the message's time.
 * - Task runs: the activity log's tool_use / tool_result entries, matched by id, with their times.
 * - Harness and MCP names count too: mcp__polpo__browser_click, polpo_computer_screenshot.
 *
 * Arguments and results are shown as the server sent them (secrets are masked there).
 */
import type { RunActivityEntry } from "@polpo-ai/react";
import type { ToolCallInfo } from "@/components/ai-elements/tool-summary";
import {
  browserContexts,
  browserPageOf,
  browserSentence,
  hostOf,
  screenshotPathOf,
  type BrowserPage,
} from "@/components/ai-elements/tool-kinds";

export type PanelActivityKind = "browser" | "computer";
export type PanelActivityState = "running" | "ok" | "error" | "interrupted";

export interface PanelActivityImage { mediaId: string; index: number; url: string; mimeType: string }

export interface PanelActivityItem {
  id: string;
  /** The tool as called (mcp__polpo__browser_click). */
  tool: string;
  /** Its plain name (browser_click). */
  name: string;
  kind: PanelActivityKind;
  /** "Clicked", "Opened", "Ran a command". */
  label: string;
  /** What it acted on: «Accedi», example.com, the command. */
  target?: string;
  /** The page it was on, when known (opens in a new tab). */
  page?: BrowserPage;
  ts?: string;
  state: PanelActivityState;
  args?: Record<string, unknown>;
  result?: string;
  /** A screenshot saved as a file (browser_screenshot): served by the files API. */
  screenshotPath?: string;
  /** Images the tool returned, kept in the media log (computer_screenshot, connector images). */
  images: PanelActivityImage[];
  /** The computer it named (computer_* calls: their id). */
  computerId?: string;
}

/** mcp__polpo__browser_click → browser_click; polpo_computer_exec → computer_exec. */
export function plainToolName(tool: string): string {
  const last = tool.split("__").pop() ?? tool;
  return last.toLowerCase().replace(/^polpo_(?=(?:computer|browser|request_computer)_)/, "");
}

const COMPUTER_TOOLS = new Set([
  "computer_exec", "computer_input", "computer_screenshot", "computer_desktop", "computer_takeover",
  "computer_release", "computer_control", "computer_files", "computer_file_manage", "computer_terminals",
  "request_computer_takeover",
]);

/** Whether a tool belongs in the panel, and as what. */
export function panelKindOf(tool: string): PanelActivityKind | undefined {
  const name = plainToolName(tool);
  if (name.startsWith("browser_")) return "browser";
  if (COMPUTER_TOOLS.has(name)) return "computer";
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const clip = (text: string, max: number) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function stateOf(state: ToolCallInfo["state"]): PanelActivityState {
  if (state === "preparing" || state === "calling") return "running";
  if (state === "error") return "error";
  if (state === "interrupted") return "interrupted";
  return "ok";
}

/** A computer call as a line: "Ran a command · df -h", "Clicked at 120,48 · nina". */
function computerSentence(name: string, args: Record<string, unknown>, running: boolean): { label: string; target?: string } {
  const v = (now: string, done: string) => (running ? now : done);
  const id = str(args.id) ?? str(args.computer);
  switch (name) {
    case "computer_exec": return { label: v("Running a command", "Ran a command"), target: str(args.command) ? clip(String(args.command), 80) : id };
    case "computer_screenshot": return { label: v("Taking a desktop screenshot", "Took a desktop screenshot"), target: id };
    case "computer_input": {
      const action = str(args.action) ?? "input";
      if (action === "open_url") return { label: v("Opening", "Opened"), target: str(args.url) ?? id };
      if (action === "type") return { label: v("Typing on the desktop", "Typed on the desktop"), target: id };
      if (action === "key") return { label: v("Pressing", "Pressed"), target: str(args.keys) ?? id };
      if (action === "scroll") return { label: v("Scrolling the desktop", "Scrolled the desktop"), target: str(args.direction) ?? id };
      const at = typeof args.x === "number" && typeof args.y === "number" ? ` at ${args.x},${args.y}` : "";
      return { label: `Desktop ${action.replace(/_/g, " ")}${at}`, target: id };
    }
    case "computer_desktop": return { label: v("Changing the live view", "Changed the live view"), target: [str(args.action), id].filter(Boolean).join(" · ") || undefined };
    case "computer_takeover": return { label: v("Taking control", "Took control"), target: id };
    case "computer_release": return { label: v("Giving control back", "Gave control back"), target: id };
    case "computer_control": return { label: v("Changing the computer", "Changed the computer"), target: [str(args.action), id].filter(Boolean).join(" · ") || undefined };
    case "computer_files": return { label: v("Reading files", "Read files"), target: str(args.path) ?? id };
    case "computer_file_manage": return { label: v("Changing files", "Changed files"), target: str(args.path) ?? id };
    case "computer_terminals": return { label: v("Checking terminals", "Checked terminals"), target: id };
    case "request_computer_takeover": return { label: v("Asking you to take control", "Asked you to take control"), target: str(args.reason) ? clip(String(args.reason), 80) : undefined };
    default: return { label: name.replace(/_/g, " "), target: id };
  }
}

/** Turn ordered tool calls (with the time each happened, when known) into panel items. */
export function activityFromToolCalls(calls: Array<{ tool: ToolCallInfo; ts?: string }>): PanelActivityItem[] {
  // browserContexts walks the calls in order: the page each browser call happened on
  const named = calls.map(({ tool }) => ({ ...tool, name: plainToolName(tool.name) }));
  const contexts = browserContexts(named.filter((t) => panelKindOf(t.name) === "browser"));
  const out: PanelActivityItem[] = [];
  calls.forEach(({ tool: original, ts }, i) => {
    const kind = panelKindOf(original.name);
    if (!kind) return;
    const tool = named[i]!;
    const args = tool.arguments ?? {};
    const state = stateOf(tool.state);
    let line: { label: string; target?: string };
    let page: BrowserPage | undefined;
    if (kind === "browser") {
      const ctx = contexts.get(tool.id);
      line = browserSentence(tool, ctx) ?? { label: tool.name.replace(/^browser_/, "").replace(/_/g, " ") };
      page = browserPageOf(tool) ?? ctx?.page;
    } else {
      line = computerSentence(tool.name, args, state === "running");
      const url = tool.name === "computer_input" ? str(args.url) : undefined;
      if (url) page = { url, host: hostOf(url) };
    }
    out.push({
      id: tool.id,
      tool: original.name,
      name: tool.name,
      kind,
      label: line.label,
      target: line.target,
      page,
      ts,
      state,
      args: tool.arguments,
      result: tool.result,
      screenshotPath: screenshotPathOf(tool),
      images: tool.images ?? [],
      computerId: kind === "computer" ? str(args.id) ?? str(args.computer) : undefined,
    });
  });
  return out;
}

/** The chat's messages (segments in order, else toolCalls), with each message's time. */
export function activityFromChatMessages(messages: ReadonlyArray<{
  ts?: string;
  toolCalls?: ToolCallInfo[];
  segments?: ReadonlyArray<{ type: string; tool?: ToolCallInfo }>;
}>): PanelActivityItem[] {
  const calls: Array<{ tool: ToolCallInfo; ts?: string }> = [];
  for (const msg of messages) {
    const fromSegments = (msg.segments ?? []).flatMap((s) => (s.type === "tool" && s.tool ? [s.tool] : []));
    const tools = fromSegments.length ? fromSegments : msg.toolCalls ?? [];
    for (const tool of tools) if (panelKindOf(tool.name)) calls.push({ tool, ts: msg.ts });
  }
  return activityFromToolCalls(calls);
}

/**
 * A task's activity log: tool_use entries with their tool_result (by id), each with the time it
 * started. `active`: the latest run still goes (its calls without a result are running).
 */
export function activityFromRunEntries(entries: ReadonlyArray<RunActivityEntry>, active = false): PanelActivityItem[] {
  const calls: Array<{ tool: ToolCallInfo; ts?: string }> = [];
  const byId = new Map<string, ToolCallInfo>();
  let lastRunStart = -1;
  entries.forEach((entry, index) => {
    if (entry._run) { lastRunStart = calls.length; return; }
    if (entry.type === "tool_use" && entry.tool && panelKindOf(entry.tool)) {
      const tool: ToolCallInfo = { id: entry.toolId ?? `tool-${index}`, name: entry.tool, arguments: entry.input, state: "calling" };
      if (entry.toolId) byId.set(entry.toolId, tool);
      calls.push({ tool, ts: entry.ts });
      return;
    }
    if (entry.type === "tool_result" && entry.toolId) {
      const tool = byId.get(entry.toolId);
      if (!tool) return;
      tool.result = entry.content ?? entry.text;
      tool.state = entry.isError ? "error" : "completed";
    }
  });
  // calls of an ended run (or of an earlier run) never stay "running"
  calls.forEach(({ tool }, i) => {
    if (tool.state === "calling" && (!active || i < Math.max(0, lastRunStart))) tool.state = "interrupted";
  });
  return activityFromToolCalls(calls);
}

/** The newest picture of the activity: a screenshot file or a returned image. */
export function latestPicture(items: ReadonlyArray<PanelActivityItem>): PanelActivityItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.screenshotPath || it.images.length) return it;
  }
  return undefined;
}

/** The computer the activity last named (computer_* calls), else undefined. */
export function lastNamedComputer(items: ReadonlyArray<PanelActivityItem>): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (items[i]!.computerId) return items[i]!.computerId;
  return undefined;
}

/** Ids that are not a computer of the Computers page ("host" is this server, "ephemeral" a throwaway machine). */
export const NOT_A_REMOTE_COMPUTER = new Set(["", "host", "ephemeral"]);

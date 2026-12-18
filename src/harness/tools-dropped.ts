/**
 * Claude Code dropping Polpo's host tools mid-run.
 *
 * Polpo's tools reach Claude Code through the harness bridge's in-process MCP server
 * `harness-tools` (tools `mcp__harness-tools__*`). Live (Claude Code 2.1.319, bridge
 * @ai-sdk/harness-claude-code 1.0.194): right after a built-in tool call that needed approval (the
 * bridge's PreToolUse hook defers it, then starts a new query that resumes the conversation), Claude
 * Code opens a meta turn «Continue from where you left off.», writes a `deferred_tools_delta`
 * attachment retracting every `mcp__harness-tools__*` tool (cause "not_configured") and the system
 * message «MCP server removed from the configuration: mcp__harness-tools__* (57)». From then on the
 * agent has only its built-in tools: no vault, no register_outcome; the turn ends as a success
 * having done nothing.
 *
 * Nothing in the bridge's stream says so (its `system` messages other than init/status are
 * dropped): the evidence is Claude Code's own session transcript on the computer
 * (`$CLAUDE_CONFIG_DIR|~/.claude/projects/<cwd slug>/<session id>.jsonl`), plus, when the model
 * still tries a host tool, the runtime's «No such tool available: mcp__harness-tools__…» answer.
 */
import type { HarnessMachine } from "./sandbox-session.js";

/** The bridge's MCP server for Polpo's tools, as Claude Code names its tools. */
export const CLAUDE_CODE_HOST_TOOL_PREFIX = "mcp__harness-tools__";
/** Its tools' names: `harness-tools` (@ai-sdk/harness-claude-code 1.x), `harness` (2.x). */
const HOST_TOOL_NAME = /^mcp__harness(?:-tools)?__/;
const hostToolName = (n: string): string | undefined => (HOST_TOOL_NAME.test(n) ? n.replace(HOST_TOOL_NAME, "") : undefined);

export interface HostToolsDropped {
  /** Host tools Claude Code retracted (without the prefix), when it listed them. */
  tools: string[];
  /** How many it retracted (the list, or the count in its system message). */
  count: number;
  /** Why, as Claude Code says it ("not_configured"). */
  causes: string[];
  /** Where it was seen: the session transcript, or a host tool call the runtime no longer knows. */
  source: "transcript" | "stream";
}

/** The lines of a session transcript worth reading (the rest is the conversation). */
export const TRANSCRIPT_MARKERS = ["deferred_tools_delta", "MCP server removed from the configuration"] as const;

const REMOVED_MESSAGE = /MCP server removed from the configuration:?\s*mcp__harness(?:-tools)?__\S*(?:\s*\((\d+)\))?/;

const nameOf = (x: unknown): string | undefined =>
  typeof x === "string" ? x : x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string" ? (x as { name: string }).name : undefined;

/** Every `deferred_tools_delta` object in a parsed transcript line (wherever Claude Code nests it). */
function deltasIn(v: unknown, out: Array<Record<string, unknown>> = [], depth = 0): Array<Record<string, unknown>> {
  if (!v || typeof v !== "object" || depth > 6) return out;
  if (Array.isArray(v)) { for (const x of v) deltasIn(x, out, depth + 1); return out; }
  const o = v as Record<string, unknown>;
  if (o.type === "deferred_tools_delta") out.push(o);
  for (const [k, x] of Object.entries(o)) if (k !== "retractedTools" && !/^added/i.test(k)) deltasIn(x, out, depth + 1);
  return out;
}

/**
 * Whether Claude Code's session transcript (JSON lines, or only its marker lines) shows the host
 * tools retracted and not given back. A line cut short (a bounded read) is read with a regex.
 */
export function detectHostToolsDroppedInTranscript(jsonl: string): HostToolsDropped | undefined {
  /** Host tools retracted and not added back since, with the cause. */
  const retracted = new Map<string, string>();
  let sawDelta = false;
  let removedMessage: { count?: number } | undefined;
  for (const line of jsonl.split("\n")) {
    if (!line.includes("deferred_tools_delta") && !line.includes("MCP server removed")) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { parsed = undefined; }
    const deltas = parsed !== undefined ? deltasIn(parsed) : [];
    if (deltas.length) {
      for (const d of deltas) {
        sawDelta = true;
        for (const [k, v] of Object.entries(d)) {
          if (!/^added/i.test(k) || !Array.isArray(v)) continue;
          for (const x of v) { const n = nameOf(x); if (n) retracted.delete(n); }
        }
        if (Array.isArray(d.retractedTools)) {
          for (const x of d.retractedTools) {
            const n = nameOf(x);
            if (!n || !hostToolName(n)) continue;
            const cause = x && typeof x === "object" && typeof (x as { cause?: unknown }).cause === "string" ? (x as { cause: string }).cause : "";
            retracted.set(n, cause);
          }
        }
      }
    } else if (parsed === undefined && line.includes("retractedTools")) {
      // a line cut short: the retracted host tools after "retractedTools"
      sawDelta = true;
      const tail = line.slice(line.indexOf("retractedTools"));
      for (const m of tail.matchAll(/"name"\s*:\s*"(mcp__harness(?:-tools)?__[^"]+)"(?:\s*,\s*"cause"\s*:\s*"([^"]*)")?/g)) retracted.set(m[1]!, m[2] ?? "");
    }
    const msg = line.match(REMOVED_MESSAGE);
    if (msg) removedMessage = { ...(msg[1] ? { count: Number(msg[1]) } : {}) };
  }
  if (retracted.size) {
    return {
      tools: [...retracted.keys()].map((n) => hostToolName(n) ?? n),
      count: retracted.size,
      causes: [...new Set([...retracted.values()].filter(Boolean))],
      source: "transcript",
    };
  }
  // only the system message (no delta read, or none listed): it says the server went away
  if (removedMessage && !sawDelta) return { tools: [], count: removedMessage.count ?? 0, causes: [], source: "transcript" };
  return undefined;
}

/** A host tool call the runtime answered «No such tool available» (its tools were retracted). */
export function hostToolUnavailable(toolName: string, output: unknown, hostTools: ReadonlySet<string>): HostToolsDropped | undefined {
  const name = hostToolName(toolName) ?? toolName;
  if (!hostTools.has(name)) return undefined;
  const text = typeof output === "string" ? output : (() => { try { return JSON.stringify(output); } catch { return String(output); } })();
  if (!/No such tool available/i.test(text ?? "")) return undefined;
  return { tools: [name], count: 0, causes: ["not available"], source: "stream" };
}

/** Claude Code's session ids are UUIDs: anything else is not put in a shell command. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;

/**
 * The shell command that prints the marker lines of a Claude Code session transcript on the
 * computer (each cut at 200 000 characters, at most 2 MB in all). Empty output: none.
 */
export function claudeTranscriptCheckCommand(runtimeSessionId: string): string | undefined {
  if (!SESSION_ID.test(runtimeSessionId)) return undefined;
  const pattern = TRANSCRIPT_MARKERS.join("|");
  return `for f in "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/'${runtimeSessionId}.jsonl'; do [ -f "$f" ] && grep -E '${pattern}' "$f" | cut -c1-200000; done 2>/dev/null | head -c 2000000; true`;
}

/** Reads the session transcript on the computer: the drop, or undefined (none, or it could not be read). */
export async function checkClaudeCodeHostTools(
  machine: Pick<HarnessMachine, "exec">,
  runtimeSessionId: string,
  o: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<HostToolsDropped | undefined> {
  const command = claudeTranscriptCheckCommand(runtimeSessionId);
  if (!command) return undefined;
  const r = await machine.exec(command, { timeoutMs: o.timeoutMs ?? 20_000, ...(o.signal ? { signal: o.signal } : {}) }).catch(() => undefined);
  if (!r?.stdout) return undefined;
  return detectHostToolsDroppedInTranscript(r.stdout);
}

/** The run's error when it happens (the run is retried in a new session). */
export function hostToolsDroppedMessage(harnessName: string, d: HostToolsDropped, runtimeSessionId?: string): string {
  const what = d.source === "stream"
    ? `a call to ${d.tools[0]} was answered «No such tool available»`
    : `${d.count || "all"} host tool${d.count === 1 ? "" : "s"} retracted${d.causes.length ? ` (${d.causes.join(", ")})` : ""}, «MCP server removed from the configuration»`;
  return `${harnessName}: Polpo's tools were removed by the runtime mid-run (${what}${runtimeSessionId ? `; ${harnessName} session ${runtimeSessionId}` : ""}); the run failed so that it is retried in a new session, not ended as done without them`;
}

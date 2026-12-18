/**
 * Claude Code dropping Polpo's host tools mid-run (harness/tools-dropped.ts): live, after a
 * built-in tool call that needed approval, the bridge resumed the conversation in a new query and
 * Claude Code retracted every mcp__harness-tools__* tool ("not_configured"); the run then ended
 * "done" having done nothing. The detector reads Claude Code's session transcript on the computer;
 * the engine fails the run (retryable) and never resumes that conversation.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@ai-sdk/harness-claude-code", () => ({ createClaudeCode: (s: any) => ({ harnessId: "claude-code", settings: s }) }));

const {
  checkClaudeCodeHostTools, claudeTranscriptCheckCommand, detectHostToolsDroppedInTranscript, hostToolUnavailable, hostToolsDroppedMessage,
} = await import("../harness/tools-dropped.js");
const { mapStreamPart } = await import("../harness/sdk.js");
const { liveHarnessSessions } = await import("../harness/live-sessions.js");
const { HarnessSessionStore, HARNESS_VAULT_OWNER } = await import("../harness/session-store.js");
const { spawnHarnessEngine } = await import("../adapters/harness-engine.js");

const dirs: string[] = [];
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
beforeEach(() => { liveHarnessSessions.clear(); });
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const SID = "5b0f3c1e-6a3d-4a8e-9a54-1f0c2d7e9b11";
const HOST = ["vault_list", "run_with_vault", "register_outcome"];
const added = JSON.stringify({ type: "attachment", attachment: { type: "deferred_tools_delta", addedNames: HOST.map((n) => `mcp__harness-tools__${n}`), retractedTools: [] }, sessionId: SID });
const retracted = JSON.stringify({
  type: "attachment", isMeta: true,
  attachment: { type: "deferred_tools_delta", addedNames: [], retractedTools: HOST.map((n) => ({ name: `mcp__harness-tools__${n}`, cause: "not_configured" })) },
  sessionId: SID,
});
const removedMessage = JSON.stringify({ type: "system", subtype: "informational", content: "MCP server removed from the configuration: mcp__harness-tools__* (57)", sessionId: SID });

describe("detector: Claude Code's session transcript", () => {
  it("host tools retracted (not_configured) and not given back: dropped", () => {
    const d = detectHostToolsDroppedInTranscript([added, retracted, removedMessage].join("\n"));
    expect(d).toEqual({ tools: HOST, count: 3, causes: ["not_configured"], source: "transcript" });
  });

  it("the 2.x adapter's server name (mcp__harness__*) too", () => {
    const v2 = JSON.stringify({ type: "attachment", attachment: { type: "deferred_tools_delta", retractedTools: [{ name: "mcp__harness__vault_list", cause: "not_configured" }] } });
    expect(detectHostToolsDroppedInTranscript(v2)).toMatchObject({ tools: ["vault_list"], count: 1 });
    expect(detectHostToolsDroppedInTranscript(JSON.stringify({ type: "system", content: "MCP server removed from the configuration: mcp__harness__* (12)" }))).toMatchObject({ count: 12 });
    expect(hostToolUnavailable("mcp__harness__vault_list", "No such tool available: mcp__harness__vault_list", new Set(HOST))).toMatchObject({ tools: ["vault_list"] });
  });

  it("only the tools at the start, or retracted then added back: not dropped", () => {
    expect(detectHostToolsDroppedInTranscript(added)).toBeUndefined();
    const back = JSON.stringify({ type: "attachment", attachment: { type: "deferred_tools_delta", addedTools: HOST.map((n) => ({ name: `mcp__harness-tools__${n}` })), retractedTools: [] } });
    expect(detectHostToolsDroppedInTranscript([added, retracted, back].join("\n"))).toBeUndefined();
    expect(detectHostToolsDroppedInTranscript("")).toBeUndefined();
  });

  it("other MCP servers' tools retracted: not Polpo's", () => {
    const other = JSON.stringify({ type: "attachment", attachment: { type: "deferred_tools_delta", retractedTools: [{ name: "mcp__github__search", cause: "not_configured" }] } });
    expect(detectHostToolsDroppedInTranscript(other)).toBeUndefined();
    expect(detectHostToolsDroppedInTranscript(JSON.stringify({ type: "system", content: "MCP server removed from the configuration: mcp__github__* (4)" }))).toBeUndefined();
  });

  it("a line cut short (bounded read) and the system message alone are read too", () => {
    const cut = retracted.slice(0, retracted.indexOf("register_outcome") - 5);
    expect(detectHostToolsDroppedInTranscript(cut)).toMatchObject({ tools: ["vault_list", "run_with_vault"], causes: ["not_configured"] });
    expect(detectHostToolsDroppedInTranscript(removedMessage)).toEqual({ tools: [], count: 57, causes: [], source: "transcript" });
  });

  it("the check command reads only the marker lines of that session's transcript, and refuses a session id that is not one", () => {
    const c = claudeTranscriptCheckCommand(SID)!;
    expect(c).toContain(`projects/*/'${SID}.jsonl'`);
    expect(c).toContain("${CLAUDE_CONFIG_DIR:-$HOME/.claude}");
    expect(c).toMatch(/grep -E 'deferred_tools_delta\|MCP server removed from the configuration'/);
    expect(claudeTranscriptCheckCommand("x'; rm -rf / #")).toBeUndefined();
  });

  it("checkClaudeCodeHostTools: what the computer printed, an exec failure is no detection", async () => {
    const seen: string[] = [];
    await expect(checkClaudeCodeHostTools({ exec: async (c) => { seen.push(c); return { exitCode: 0, stdout: `${added}\n${retracted}\n`, stderr: "" }; } }, SID))
      .resolves.toMatchObject({ count: 3 });
    expect(seen[0]).toContain(SID);
    await expect(checkClaudeCodeHostTools({ exec: async () => { throw new Error("sandbox not available"); } }, SID)).resolves.toBeUndefined();
    await expect(checkClaudeCodeHostTools({ exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }, SID)).resolves.toBeUndefined();
  });

  it("a host tool answered «No such tool available»; the message", () => {
    const hosts = new Set(HOST);
    expect(hostToolUnavailable("vault_list", "<tool_use_error>Error: No such tool available: mcp__harness-tools__vault_list</tool_use_error>", hosts))
      .toEqual({ tools: ["vault_list"], count: 0, causes: ["not available"], source: "stream" });
    expect(hostToolUnavailable("bash", "No such tool available: x", hosts)).toBeUndefined();
    expect(hostToolUnavailable("vault_list", "ok", hosts)).toBeUndefined();
    expect(hostToolsDroppedMessage("Claude Code", { tools: HOST, count: 57, causes: ["not_configured"], source: "transcript" }, SID))
      .toMatch(/^Claude Code: Polpo's tools were removed by the runtime mid-run \(57 host tools retracted \(not_configured\), «MCP server removed from the configuration»; Claude Code session 5b0f3c1e-[^)]+\); the run failed so that it is retried in a new session/);
  });

  it("the bridge's raw system init becomes a runtime-init event (its conversation id)", () => {
    expect(mapStreamPart({ type: "raw", rawValue: { type: "system", subtype: "init", sessionId: SID } }, new Set())).toEqual({ type: "runtime-init", runtimeSessionId: SID });
    expect(mapStreamPart({ type: "raw", rawValue: { type: "system", subtype: "status" } }, new Set())).toBeUndefined();
    expect(mapStreamPart({ type: "raw", rawValue: { type: "stream_event" } }, new Set())).toBeUndefined();
  });
});

// ── the engine: the run fails (retryable) and the conversation is never resumed ──

function memoryVault(seed: Record<string, Record<string, string>> = {}) {
  const m = new Map<string, any>(Object.entries(seed).map(([k, credentials]) => [k, { type: "api_key", credentials }]));
  return {
    m,
    get: async (o: string, s: string) => m.get(`${o}/${s}`),
    set: async (o: string, s: string, e: any) => { m.set(`${o}/${s}`, e); },
    remove: async (o: string, s: string) => m.delete(`${o}/${s}`),
    getAllForAgent: async () => ({}), list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
  } as any;
}

describe("harness engine: Claude Code drops Polpo's tools", () => {
  const settings = {
    harnesses: { enabled: ["claude-code"], allowHost: true, "claude-code": { auth: "bedrock", credentialRef: { owner: "ops", service: "bedrock" }, bedrock: { region: "us-east-1" } } },
  } as any;
  const task = { id: "t-drop", title: "05.4 preview", description: "Create the prospect", expectations: [], status: "in_progress" } as any;
  const agent = { name: "claudio", role: "dev", engine: { harness: "claude-code" } } as any;
  const done = (text: string) => ({ text, finishReason: "stop", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120 }, costUsd: 0.05, runtimeSessionId: SID });

  function setup(turn: (onEvent: (e: any) => void, x: any) => Promise<any>, transcriptLines: () => string) {
    const root = tmp("polpo-tools-dropped-");
    const polpoDir = join(root, ".polpo");
    mkdirSync(polpoDir, { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "x");
    const vault = memoryVault({ "ops/bedrock": { apiKey: "bedrock-secret-xyz" } });
    const checks: string[] = [];
    const machine = {
      id: "fy-claudio-02", description: "", workDir: root,
      exec: async (c: string) => {
        if (c.includes("deferred_tools_delta")) { checks.push(c); return { exitCode: 0, stdout: transcriptLines(), stderr: "" }; }
        return { exitCode: 0, stdout: c.startsWith("for p in") ? "4007" : "", stderr: "" };
      },
      readFile: async () => null, writeFile: async () => {}, stat: async () => null, list: async () => null, remove: async () => false,
      spawn: async () => { throw new Error("no"); }, portEndpoint: async () => ({ url: "ws://x" }), close: vi.fn(),
    };
    const sessions: any[] = [];
    const runtime = {
      harness: "claude-code",
      createSession: async (o: any) => {
        const s: any = {
          sessionId: o.sessionId ?? "hs-1", workDir: root, isResume: !!o.resumeFrom,
          turn: async (_prompt: string, x: any) => turn(x.onEvent, x),
          steer: async () => {}, detach: vi.fn(async () => ({})),
          stop: vi.fn(async () => ({ type: "resume-session", data: {} })), destroy: vi.fn(async () => {}),
        };
        sessions.push(s);
        return s;
      },
    };
    const transcript: any[] = [];
    const handle = spawnHarnessEngine(agent, task, root, { polpoDir, outputDir: join(polpoDir, "output", "t-drop"), vaultStore: vault } as any, {
      settings: () => settings,
      openMachine: async () => ({ machine: machine as any, computerId: "fy-claudio-02", hold: () => () => {} }),
      runtimeFactory: () => runtime as any,
      recordUsage: async () => {},
      hostToolsCheckMs: { first: 0, every: 0 },
    });
    handle.onTranscript = (e) => transcript.push(e);
    return { handle, transcript, checks, sessions, vault, polpoDir };
  }

  it("the transcript shows the tools retracted at the end of the turn: the run fails, retryable, and the conversation is not kept", async () => {
    const env = setup(async (onEvent) => {
      onEvent({ type: "runtime-init", runtimeSessionId: SID });
      onEvent({ type: "tool-call", toolCallId: "c1", toolName: "bash", input: { command: "ls" }, host: false });
      onEvent({ type: "tool-result", toolCallId: "c1", toolName: "bash", output: "ok", isError: false });
      onEvent({ type: "text", text: "Blocked: the vault tools are not available in this session." });
      return done("Blocked: the vault tools are not available in this session.");
    }, () => `${added}\n${retracted}\n${removedMessage}\n`);
    const r = await env.handle.done;
    expect(r.exitCode).toBe(1);
    expect(r.retryable).toBeUndefined();
    expect(r.stderr).toMatch(/^Claude Code: Polpo's tools were removed by the runtime mid-run \(3 host tools retracted \(not_configured\)/);
    expect(env.checks.at(-1)).toContain(SID);
    expect(env.transcript.some((e) => e.type === "log" && /^Claude Code: Polpo's tools were removed by the runtime mid-run/.test(e.message))).toBe(true);
    // the broken conversation is discarded: destroyed, not stopped for a continuation, no resume state
    expect(env.sessions[0].destroy).toHaveBeenCalled();
    expect(env.sessions[0].stop).not.toHaveBeenCalled();
    expect(env.vault.m.has(`${HARNESS_VAULT_OWNER}/task:t-drop`)).toBe(false);
    const status = new HarnessSessionStore(env.polpoDir).get("task:t-drop")!;
    expect(status).toMatchObject({ resumable: false, state: "stopped" });
    expect(status.sessionId).toBeUndefined();
    expect(status.runtimeSessionId).toBeUndefined();
    expect(status.lastError).toBe(r.stderr);
  });

  it("after an approval the bridge resumes in a new query: the check runs while the turn goes and closes it", async () => {
    let dropped = false;
    let aborted = false;
    const env = setup(async (onEvent, x) => {
      onEvent({ type: "runtime-init", runtimeSessionId: SID });
      onEvent({ type: "tool-call", toolCallId: "c1", toolName: "bash", input: { command: "cd /volumes && ls" }, host: false });
      await x.onApproval({ type: "tool-approval-request", approvalId: "c1", toolCallId: "c1", toolName: "bash", input: { command: "ls" } });
      // the new query: Claude Code retracts the host tools
      dropped = true;
      onEvent({ type: "runtime-init", runtimeSessionId: SID });
      // the model goes on with built-in tools until Polpo closes the turn
      for (let i = 0; i < 200 && !x.abortSignal.aborted; i++) {
        await new Promise((res) => setTimeout(res, 2));
        onEvent({ type: "tool-call", toolCallId: `b${i}`, toolName: "bash", input: { command: "true" }, host: false });
      }
      aborted = !!x.abortSignal.aborted;
      return { ...done("stopped"), finishReason: "aborted" };
    }, () => (dropped ? `${added}\n${retracted}\n` : `${added}\n`));
    const r = await env.handle.done;
    expect(aborted).toBe(true);
    expect(r.exitCode).toBe(1);
    expect(r.retryable).toBeUndefined();
    expect(r.stderr).toMatch(/Polpo's tools were removed by the runtime mid-run/);
    expect(env.transcript.filter((e) => e.type === "log" && /removed by the runtime mid-run/.test(e.message))).toHaveLength(1);
    expect(env.sessions[0].stop).not.toHaveBeenCalled();
  });

  it("a host tool the runtime no longer knows («No such tool available»): the run fails the same way", async () => {
    const env = setup(async (onEvent) => {
      onEvent({ type: "tool-call", toolCallId: "c1", toolName: "vault_list", input: {}, host: true });
      onEvent({ type: "tool-result", toolCallId: "c1", toolName: "vault_list", output: "<tool_use_error>Error: No such tool available: mcp__harness-tools__vault_list</tool_use_error>", isError: true });
      return done("I can't reach the vault.");
    }, () => "");
    const r = await env.handle.done;
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/a call to vault_list was answered «No such tool available»/);
  });

  it("tools kept: the run completes and the conversation stays resumable", async () => {
    const env = setup(async (onEvent) => {
      onEvent({ type: "runtime-init", runtimeSessionId: SID });
      onEvent({ type: "text", text: "Preview uploaded." });
      return done("Preview uploaded.");
    }, () => `${added}\n`);
    const r = await env.handle.done;
    expect(r).toMatchObject({ exitCode: 0, stdout: "Preview uploaded." });
    expect(env.checks).toHaveLength(1);
    expect(env.sessions[0].stop).toHaveBeenCalled();
    expect(new HarnessSessionStore(env.polpoDir).get("task:t-drop")).toMatchObject({ resumable: true, runtimeSessionId: SID });
  });
});

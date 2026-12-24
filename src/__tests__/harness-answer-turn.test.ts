/**
 * An agent on a harness answers other agents on its harness (src/harness/answer-turn.ts), never with
 * Polpo's model: ask_agent → AgentTalk → the completions route → a turn of the target's harness
 * (faked runtime and machine), resumed answer after answer, within its maxConcurrency, its errors
 * returned to the asker, each answer's cost logged on the target with the asker as caller.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_CHAIN_HEADER, completionRoutes, internalCallHeaders, type CompletionRouteDeps } from "@polpo-ai/server";
import { harnessChatCostEntries } from "@polpo-ai/core";
import { FileSessionStore } from "../stores/file-session-store.js";
import { HarnessSessionStore } from "../harness/session-store.js";
import { liveHarnessSessions } from "../harness/live-sessions.js";
import { ANSWER_NOTE, answersInFlight, harnessAnswerRunner, type HarnessAnswerDeps } from "../harness/answer-turn.js";
import { AgentTalk } from "../server/agent-talk.js";

const dirs: string[] = [];
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };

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

const settings = {
  harnesses: { enabled: ["claude-code"], allowHost: true, "claude-code": { auth: "bedrock", credentialRef: { owner: "ops", service: "bedrock" }, bedrock: { region: "us-east-1" } } },
} as any;
const nina: any = { name: "nina", role: "researcher", engine: { harness: "claude-code", maxBudgetUsd: 3 } };
const ada: any = { name: "ada", role: "writer" };

type TurnScript = (prompt: string, onEvent: (e: any) => void, x: { abortSignal?: AbortSignal }) => Promise<any>;

function harness(turns: TurnScript[]) {
  const created: any[] = [];
  const specs: any[] = [];
  const usage: any[] = [];
  const prompts: string[] = [];
  let n = 0;
  const machine = {
    id: "nina-pc", description: "", workDir: "/w",
    exec: async (c: string) => ({ exitCode: 0, stdout: c.startsWith("for p in") ? "4007" : "", stderr: "" }),
    readFile: async () => null, writeFile: async () => {}, stat: async () => null, list: async () => null, remove: async () => false,
    spawn: async () => { throw new Error("no"); }, portEndpoint: async () => ({ url: "ws://x" }), close: vi.fn(),
  };
  const runtime = {
    harness: "claude-code",
    createSession: async (o: any) => {
      created.push(o);
      const s: any = {
        sessionId: o.sessionId ?? `hs-${created.length}`, workDir: "/w", isResume: !!o.resumeFrom,
        turn: async (prompt: string, x: any) => { prompts.push(prompt); return turns[n++]!(prompt, x.onEvent, x); },
        steer: async () => {}, detach: async () => ({ type: "resume-session", data: {} }),
        stop: async () => ({ type: "resume-session", data: { conversation: "kept" } }), destroy: async () => {},
      };
      return s;
    },
  };
  return {
    created, specs, usage, prompts,
    engine: {
      openMachine: async () => ({ machine: machine as any, computerId: "nina-pc", hold: () => () => {} }),
      runtimeFactory: (s: any) => { specs.push(s); return runtime as any; },
      recordUsage: async (r: any) => { usage.push(r); },
    },
  };
}

const answer = (text: string, cost = 0.04) => async (_p: string, onEvent: (e: any) => void) => {
  onEvent({ type: "text", text });
  return { text, finishReason: "stop", usage: { inputTokens: 300, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 340 }, costUsd: cost, runtimeSessionId: "cc-1" };
};

let root: string;
let polpoDir: string;
let vault: any;
let sessions: FileSessionStore;
let polpoModelCalls: number;

function answerDeps(h: ReturnType<typeof harness>, extra: Partial<HarnessAnswerDeps> = {}): HarnessAnswerDeps {
  return { polpoDir, workDir: () => root, settings: () => settings, vaultStore: () => vault, engine: h.engine, ...extra };
}

function routeDeps(h: ReturnType<typeof harness>, extra: Partial<HarnessAnswerDeps> = {}): CompletionRouteDeps {
  return {
    getAgents: async () => [ada, nina],
    getConfig: () => ({ settings }),
    getMemoryStore: () => undefined,
    getSessionStore: () => sessions,
    getStore: () => undefined,
    emit: () => {},
    resolveAgentModel: async () => { polpoModelCalls++; throw new Error("Polpo's model was asked to answer"); },
    buildAgentPrompt: () => "prompt",
    resolveAgentTools: async () => ({ tools: [], executor: async () => "" }),
    streamLLM: () => { throw new Error("no Polpo model call"); },
    cliChat: (a, context) => harnessAnswerRunner(a, answerDeps(h, extra), context ?? { chain: [] }),
  };
}

function talk(h: ReturnType<typeof harness>, extra: Partial<HarnessAnswerDeps> = {}) {
  const route = completionRoutes(() => routeDeps(h, extra));
  return new AgentTalk(polpoDir, {
    turn: async ({ agent, sessionId, messages, chain, signal }) => {
      const res = await route.request("/", {
        method: "POST", ...(signal ? { signal } : {}),
        headers: { "content-type": "application/json", "x-session-id": sessionId, [AGENT_CHAIN_HEADER]: chain.join(","), ...internalCallHeaders() },
        body: JSON.stringify({ stream: false, agent, messages }),
      });
      const payload = await res.json() as any;
      if (!res.ok) throw new Error(payload?.error?.message ?? `turn failed (${res.status})`);
      return { text: payload.choices[0].message.content, sessionId: res.headers.get("x-session-id") ?? sessionId };
    },
    history: async (sessionId) => (await sessions.getMessages(sessionId))
      .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
    agents: async () => [ada, nina],
  });
}

beforeEach(() => {
  root = tmp("polpo-answer-");
  polpoDir = join(root, ".polpo");
  mkdirSync(polpoDir, { recursive: true });
  vault = memoryVault({ "ops/bedrock": { apiKey: "bedrock-secret-xyz" } });
  sessions = new FileSessionStore(polpoDir);
  polpoModelCalls = 0;
  liveHarnessSessions.clear();
});
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("harness agents answer other agents on their harness", () => {
  it("only a harness agent, only for a turn from another agent", () => {
    const h = harness([]);
    expect(harnessAnswerRunner(ada, answerDeps(h), { chain: ["polpo"] })).toBeUndefined();
    expect(harnessAnswerRunner(nina, answerDeps(h), { chain: [] })).toBeUndefined();
    expect(harnessAnswerRunner(nina, answerDeps(h), { chain: ["ada"] })).toMatchObject({ harness: "claude-code" });
  });

  it("ask_agent: the answer is the target's harness turn (its instructions, its budget), resumed next time; cost on the target, the asker as caller", async () => {
    const h = harness([answer("The lead is in Milan."), answer("Yes, confirmed on their site.", 0.06)]);
    const agents = talk(h);
    const first = await agents.askAndWait({ agent: "ada", chain: [] }, "nina", "Where is the lead based?");
    expect(first.answer).toBe("The lead is in Milan.");
    expect(polpoModelCalls).toBe(0);
    // the target's own harness: its identity in the instructions, how to answer, its spend limit
    expect(h.specs[0]).toMatchObject({ harness: "claude-code", id: "nina", maxBudgetUsd: 3, maxTurns: 60 });
    expect(h.specs[0].instructions).toContain(ANSWER_NOTE);
    expect(h.specs[0].auth.env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1" });
    expect(h.created[0].resumeFrom).toBeUndefined();

    // the pair's conversation is a harness chat session of the target, priced per turn with the caller
    const store = new HarnessSessionStore(polpoDir);
    const [rec] = store.list();
    expect(rec).toMatchObject({ agent: "nina", scope: "chat", harness: "claude-code", caller: "ada", turns: 1, resumable: true });
    expect(rec!.key).toBe(`chat:nina:${rec!.chatSessionId}`);
    expect(rec!.turnLog).toEqual([expect.objectContaining({ usd: 0.04, tokens: 340, caller: "ada" })]);
    // the usage record never prices the chat session twice (its session is not the chat's)
    expect(h.usage[0]).toMatchObject({ source: "agent_harness", provider: "claude-code", cost: 0.04 });
    expect(h.usage[0].sessionId).not.toBe(rec!.chatSessionId);

    // the second question resumes the runtime's conversation: only the new message is sent
    const second = await agents.askAndWait({ agent: "ada", chain: [] }, "nina", "Are you sure?");
    expect(second.answer).toBe("Yes, confirmed on their site.");
    expect(h.created[1]).toMatchObject({ sessionId: rec!.sessionId, resumeFrom: { type: "resume-session" } });
    expect(h.prompts[0]).toMatch(/^\[ada asks you, in the middle of their work: answer briefly and to the point\]\nWhere is the lead based\?\n\n<now>[^<]+<\/now>$/);
    expect(h.prompts[1]).toMatch(/^\[ada asks you, in the middle of their work: answer briefly and to the point\]\nAre you sure\?\n\n<now>[^<]+<\/now>$/);
    const rec2 = store.get(rec!.key)!;
    expect(rec2.turnLog).toHaveLength(2);
    expect(rec2.costUsd).toBeCloseTo(0.1);

    // the costs page: one entry per answer, on nina, dated at the turn, with who asked
    const entries = harnessChatCostEntries(store.list() as any);
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => [e.agent, e.usd, e.caller, e.source])).toEqual([["nina", 0.04, "ada", "harness_chat"], ["nina", 0.06, "ada", "harness_chat"]]);
  });

  it("a session another harness produced is never resumed: the next turn starts a new conversation", async () => {
    const h = harness([answer("The lead is in Milan."), answer("Yes.")]);
    const agents = talk(h);
    await agents.askAndWait({ agent: "ada", chain: [] }, "nina", "Where is the lead based?");
    // the stored conversation came from another harness (the agent was moved or switched harness)
    const store = new HarnessSessionStore(polpoDir);
    const [rec] = store.list();
    await store.update(rec!.key, (cur) => ({ ...cur!, harness: "opencode" } as any));
    const second = await agents.askAndWait({ agent: "ada", chain: [] }, "nina", "Are you sure?");
    expect(second.answer).toBe("Yes.");
    expect(h.created[1].resumeFrom).toBeUndefined();
    expect(h.created[1].sessionId).toBeUndefined();
  });

  it("the prompt: who asks and the question; a conversation the runtime lost comes as text", async () => {
    const h = harness([answer("ok")]);
    const prompts = h.prompts;
    const runner = harnessAnswerRunner(nina, answerDeps(h), { chain: ["ada"] })!;
    const r = await runner.turn({ sessionId: "dm-1", prompt: "[ada asks you]\nWhat now?", history: "User: hi\n\nYou: hello", signal: new AbortController().signal });
    expect(r.text).toBe("ok");
    expect(prompts[0]).toMatch(/^Our conversation so far \(for context\):\n\nUser: hi/);
    expect(prompts[0]).toMatch(/\[ada asks you\]\nWhat now\?$/);
  });

  it("an engine that cannot answer: the asker gets the error, Polpo's model is never used", async () => {
    const h = harness([async () => { throw new Error("The security token included in the request is invalid"); }]);
    const agents = talk(h);
    const r = await agents.askAndWait({ agent: "ada", chain: [] }, "nina", "Where is the lead based?");
    expect(r.answer).toMatch(/^\(no answer: nina could not answer on Claude Code: .*security token/);
    expect(polpoModelCalls).toBe(0);
  });

  it("a person's chat with a harness agent stays on Polpo's engine (no chain: no harness turn)", async () => {
    const h = harness([answer("should not run")]);
    const route = completionRoutes(() => routeDeps(h));
    const res = await route.request("/", {
      method: "POST", headers: { "content-type": "application/json", "x-session-id": "new" },
      body: JSON.stringify({ stream: false, agent: "nina", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(400);
    expect(polpoModelCalls).toBe(1);
    expect(h.specs).toHaveLength(0);
  });

  it("maxConcurrency: a busy agent's answer waits for a free slot, and fails saying so when none frees up in time", async () => {
    let runs = 1;
    const h = harness([answer("done after the task")]);
    const busy = { ...nina, maxConcurrency: 1 };
    const runner = harnessAnswerRunner(busy, answerDeps(h, { activeRuns: async () => runs, slotPollMs: 5 }), { chain: ["ada"] })!;
    // none frees up: the time limit ends the wait
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await expect(runner.turn({ sessionId: "dm-2", prompt: "q", signal: ac.signal })).rejects.toThrow(/nina is busy: all 1 of its slots \(maxConcurrency\)/);
    expect(h.specs).toHaveLength(0);
    expect(answersInFlight("nina")).toBe(0);
    // the task ends while it waits: the answer goes on
    setTimeout(() => { runs = 0; }, 20);
    const r = await runner.turn({ sessionId: "dm-2", prompt: "q", signal: new AbortController().signal });
    expect(r.text).toBe("done after the task");
    expect(answersInFlight("nina")).toBe(0);
  });

  it("the caller's time limit stops the harness turn", async () => {
    const h = harness([async (_p, _e, x) => new Promise((_, reject) => { x.abortSignal?.addEventListener("abort", () => reject(new Error("aborted"))); })]);
    const runner = harnessAnswerRunner(nina, answerDeps(h), { chain: ["polpo"] })!;
    const ac = new AbortController();
    const p = runner.turn({ sessionId: "dm-3", prompt: "q", signal: ac.signal });
    await vi.waitFor(() => expect(h.created).toHaveLength(1));
    ac.abort();
    await expect(p).rejects.toThrow(/Stopped: the time to answer ran out while nina was working on Claude Code/);
  });
});

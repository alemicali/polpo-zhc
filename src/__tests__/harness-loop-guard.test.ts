/**
 * The loop guard and the per-step budget of the harness engine: a runtime (OpenCode on the Vercel AI
 * Gateway's native API, live) whose turn never ends, the model repeating its final answer at every
 * step without a tool call. The fake OpenCode event stream below never sends a finish part.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LOOP_GUARD_STEPS, loopGuardStepsOf, parseAgentEngine } from "@polpo-ai/core";

const sdk = vi.hoisted(() => ({
  /** One stream per turn: an (async) iterable of AI SDK fullStream parts. */
  streams: [] as Array<(signal?: AbortSignal) => AsyncIterable<any>>,
  pulled: 0,
  returned: 0,
}));
vi.mock("@ai-sdk/harness-opencode", async () => {
  const actual = await vi.importActual<typeof import("@ai-sdk/harness-opencode")>("@ai-sdk/harness-opencode");
  return { ...actual, createOpenCode: (s: any) => ({ harnessId: "opencode", settings: s }) };
});
vi.mock("@ai-sdk/harness/agent", () => ({
  HarnessAgent: class {
    constructor(readonly settings: any) {}
    async createSession(o: any) {
      return { sessionId: o.sessionId ?? "oc-1", isResume: false, getSessionWorkDir: () => "/w", detach: async () => ({}), stop: async () => ({}), destroy: async () => {} };
    }
    async stream(o: any) { const make = sdk.streams.shift(); return { fullStream: make ? make(o.abortSignal) : (async function* () {})() }; }
    async continueStream() { return { fullStream: (async function* () {})() }; }
    async experimental_steer() {}
  },
}));

const { createSdkHarnessRuntime, untilAborted, mapStreamPart, finishReasonText } = await import("../harness/sdk.js");
const { HarnessRelayLease } = await import("../harness/relay.js");
const { spawnHarnessEngine } = await import("../adapters/harness-engine.js");

const dirs: string[] = [];
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
beforeEach(() => { sdk.streams.length = 0; sdk.pulled = 0; sdk.returned = 0; });
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const FINAL = "Step 05.1 not done: the lead is still discarded. Outcome registered.";
const usage = { inputTokens: 1000, outputTokens: 50, totalTokens: 1050 };
/** OpenCode's step boundary as the bridge sends it ("unknown": the finish reason OpenCode could not map). */
const step = (o: { cost?: number; reason?: string; inferred?: boolean } = {}) => ({
  type: "finish-step", finishReason: { unified: o.reason ?? "other", raw: o.reason ?? "unknown" },
  // the bridge reports no usage on a step it inferred
  usage: o.inferred ? { inputTokens: 0, outputTokens: 0, totalTokens: 0 } : usage,
  harnessMetadata: { opencode: { ...(o.cost !== undefined ? { cost: o.cost } : {}), ...(o.inferred ? { inferredStep: true } : {}) } },
});

/**
 * A turn that never ends: a tool step (a host tool call, the bridge's inferred boundary, the real
 * one), then the final answer again and again, each step without a tool call, until aborted.
 */
function endlessFinalAnswer(o: { cost?: number; onStep?: (n: number) => void; max?: number } = {}) {
  return (signal?: AbortSignal) => ({
    async *[Symbol.asyncIterator]() {
      try {
        yield { type: "tool-call", toolCallId: "c1", toolName: "register_outcome", input: { type: "text" } };
        yield step({ reason: "tool-calls", inferred: true });
        yield { type: "tool-result", toolCallId: "c1", toolName: "register_outcome", output: "ok" };
        yield step({ reason: "tool-calls", cost: o.cost });
        for (let n = 1; !signal?.aborted && n <= (o.max ?? 10_000); n++) {
          sdk.pulled = n;
          await new Promise((r) => setTimeout(r, 1));
          yield { type: "reasoning-delta", text: "Done." };
          yield { type: "reasoning-end" };
          yield { type: "text-delta", text: n === 1 ? FINAL : `${FINAL} (${n})` };
          yield { type: "text-end" };
          o.onStep?.(n);
          yield step({ cost: o.cost });
        }
        // a finite stream (the guard off): the turn ends normally
        yield { type: "finish", finishReason: "stop", totalUsage: usage };
      } finally {
        sdk.returned++;
      }
    },
  });
}

describe("untilAborted", () => {
  it("lets go of a stream that never yields again once the signal aborts", async () => {
    const ac = new AbortController();
    let released = false;
    const stuck = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<number>>(() => {}), return: async () => { released = true; return { done: true as const, value: undefined }; } }) };
    const seen: unknown[] = [];
    setTimeout(() => ac.abort(), 5);
    for await (const x of untilAborted(stuck, ac.signal)) seen.push(x);
    expect(seen).toHaveLength(1);
    expect(typeof seen[0]).toBe("symbol");
    await new Promise((r) => setTimeout(r, 1));
    expect(released).toBe(true);
  });

  it("passes a stream through untouched without a signal", async () => {
    const out: unknown[] = [];
    for await (const x of untilAborted((async function* () { yield 1; yield 2; })())) out.push(x);
    expect(out).toEqual([1, 2]);
  });
});

describe("step-finish mapping", () => {
  it("carries the step's price, finish reason and whether the bridge inferred it", () => {
    expect(mapStreamPart(step({ cost: 0.02 }), new Set())).toMatchObject({ type: "step-finish", costUsd: 0.02, finishReason: "other (unknown)" });
    expect(mapStreamPart(step({ inferred: true, reason: "tool-calls" }), new Set())).toMatchObject({ inferred: true, finishReason: "tool-calls" });
    expect(finishReasonText("stop")).toBe("stop");
    expect(finishReasonText({ unified: "stop", raw: "end_turn" }, false)).toBe("stop");
  });
});

describe("SDK turn cut short", () => {
  it("an abort under a never-ending stream returns what the turn did (steps' usage and cost), not a throw", async () => {
    const runtime = createSdkHarnessRuntime({
      harness: "opencode", id: "kim", instructions: "x", skills: [], permissionMode: "allow-all", tools: [],
      auth: { auth: {}, env: {}, secrets: [] },
    } as any);
    const session = await runtime.createSession({ sandbox: { id: "x", defaultWorkingDirectory: "/w", ports: [4000] } as any });
    const ac = new AbortController();
    sdk.streams.push(endlessFinalAnswer({ cost: 0.1, onStep: (n) => { if (n === 2) ac.abort(); } }));
    const texts: string[] = [];
    const r = await session.turn("go", { abortSignal: ac.signal, onEvent: (e) => { if (e.type === "text") texts.push(e.text); } });
    expect(r.finishReason).toBe("aborted");
    expect(texts).toEqual([FINAL, `${FINAL} (2)`]);
    // the tool step and the first answer's step were priced and counted; the cut step was not
    expect(r.costUsd).toBeCloseTo(0.2);
    expect(r.usage.totalTokens).toBe(2 * 1050);
    await new Promise((res) => setTimeout(res, 5));
    expect(sdk.returned).toBe(1);
  });
});

describe("loop guard settings", () => {
  it("engine.loopGuardSteps: a whole number 0–100; the default is on for OpenCode only", () => {
    expect(parseAgentEngine({ harness: "opencode", loopGuardSteps: 5 })).toMatchObject({ loopGuardSteps: 5 });
    expect(parseAgentEngine({ harness: "opencode", loopGuardSteps: 0 })).toMatchObject({ loopGuardSteps: 0 });
    expect(() => parseAgentEngine({ harness: "opencode", loopGuardSteps: -1 })).toThrow(/loopGuardSteps/);
    expect(() => parseAgentEngine({ harness: "opencode", loopGuardSteps: 2.5 })).toThrow(/loopGuardSteps/);
    expect(loopGuardStepsOf({ harness: "opencode" })).toBe(DEFAULT_LOOP_GUARD_STEPS);
    expect(loopGuardStepsOf({ harness: "claude-code" })).toBe(0);
    expect(loopGuardStepsOf({ harness: "codex", loopGuardSteps: 4 })).toBe(4);
  });
});

describe("harness engine: a turn the runtime never ends", () => {
  const task = { id: "t-loop", title: "Brief", description: "x", expectations: [], status: "in_progress" } as any;
  const harnesses = {
    enabled: ["opencode"], allowHost: true,
    opencode: { auth: "bedrock", credentialRef: { owner: "ops", service: "bedrock" }, bedrock: { region: "us-east-1" }, model: "amazon-bedrock/global.moonshotai.kimi-k3.1" },
  };
  function run(engine: Record<string, unknown>, stream: (leases: InstanceType<typeof HarnessRelayLease>[]) => (signal?: AbortSignal) => AsyncIterable<any>) {
    const root = tmp("polpo-loop-");
    const polpoDir = join(root, ".polpo");
    mkdirSync(polpoDir, { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "x");
    const vault = {
      get: async () => ({ type: "api_key", credentials: { apiKey: "ABSKQmVkcm9ja0FQSUtleS1REAL-bedrock-bearer" } }), set: async () => {}, remove: async () => true,
      getAllForAgent: async () => ({}), list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
    } as any;
    const leases: InstanceType<typeof HarnessRelayLease>[] = [];
    sdk.streams.push(stream(leases));
    const machine = {
      id: "nina", description: "", workDir: root,
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      readFile: async () => null, writeFile: async () => {}, stat: async () => null, list: async () => null, remove: async () => false,
      spawn: async () => { throw new Error("no"); }, portEndpoint: async () => ({ url: "ws://x" }), close: () => {},
    };
    const transcript: any[] = [];
    const usage: any[] = [];
    const handle = spawnHarnessEngine({ name: "kim", role: "dev", engine: { harness: "opencode", ...engine } } as any, task, root, { polpoDir, outputDir: join(polpoDir, "output", "t-loop"), vaultStore: vault } as any, {
      settings: () => ({ harnesses }) as any,
      publicUrl: () => "https://host.ts.net/polpo",
      openRelayLease: async (x) => { const l = new HarnessRelayLease({ ...x, listen: false }); leases.push(l); return l; },
      openMachine: async () => ({ machine: machine as any, computerId: "nina", hold: () => () => {} }),
      modelPrice: async () => undefined,
      runtimeFactory: (s) => createSdkHarnessRuntime(s),
      recordUsage: async (r) => { usage.push(r); },
    });
    handle.onTranscript = (e) => transcript.push(e);
    return { handle, transcript, usage };
  }

  it("the loop guard closes the turn after 3 answers without a tool call: completed, the last answer is the result", async () => {
    const env = run({}, () => endlessFinalAnswer({ cost: 0.01 }));
    const r = await env.handle.done;
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe(`${FINAL} (3)`);
    // closed at the third tool-less step (the fourth may have started; it was cut)
    expect(sdk.pulled).toBeLessThanOrEqual(4);
    const log = env.transcript.find((e) => e.type === "log" && /loop guard/.test(e.message));
    expect(log.message).toMatch(/loop guard: model repeated its final answer, turn closed \(3 model steps in a row without a tool call; finish reasons: other \(unknown\)\)/);
    expect(env.transcript.filter((e) => e.type === "assistant")).toHaveLength(3);
    expect(env.transcript.some((e) => e.type === "error")).toBe(false);
    // the turn's spend is recorded (4 priced steps)
    expect(env.usage[0]).toMatchObject({ provider: "opencode", totalTokens: 4 * 1050 });
    expect(env.usage[0].cost).toBeCloseTo(0.04);
  });

  it("engine.loopGuardSteps sets how many (0: off, the turn runs until the runtime ends it)", async () => {
    const five = run({ loopGuardSteps: 5 }, () => endlessFinalAnswer());
    expect((await five.handle.done).stdout).toBe(`${FINAL} (5)`);
    const off = run({ loopGuardSteps: 0 }, () => endlessFinalAnswer({ max: 8 }));
    const r = await off.handle.done;
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe(`${FINAL} (8)`);
    expect(off.transcript.some((e) => e.type === "log" && /loop guard/.test(e.message))).toBe(false);
  });

  it("maxBudgetUsd stops the run at the step that passes it (the runtime's step prices): failed, not retryable", async () => {
    const env = run({ maxBudgetUsd: 1, loopGuardSteps: 0 }, () => endlessFinalAnswer({ cost: 0.3 }));
    const r = await env.handle.done;
    expect(r.exitCode).toBe(1);
    expect(r.retryable).toBe(false);
    expect(r.stderr).toMatch(/reached its spend limit \(engine maxBudgetUsd \$1\): about \$1\.20 spent/);
    // tool step 0.3 + 3 answers → 1.2 ≥ 1 at the third answer
    expect(sdk.pulled).toBeLessThanOrEqual(4);
    expect(env.usage[0].cost).toBeCloseTo(1.2);
  });

  it("maxBudgetUsd counts what the gateway billed through the relay, live", async () => {
    const env = run({ maxBudgetUsd: 2, loopGuardSteps: 0 }, (leases) => endlessFinalAnswer({ onStep: () => { leases[0]!.costUsd += 0.75; } }));
    const r = await env.handle.done;
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/spend limit.*about \$2\.25 spent/);
    expect(sdk.pulled).toBeLessThanOrEqual(4);
    expect(env.transcript.find((e) => e.type === "usage")).toMatchObject({ costSource: "gateway", costUsd: 2.25 });
  });
});

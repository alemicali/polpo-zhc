import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPatch, diff, LiveView, type LiveMessage } from "../endpoints/live.js";
import {
  EndpointError, EndpointService, isUserContextTool, parseJsonReply, publicRun, runContent, taskRunStatus, userMemoryScope,
  type EndpointRunner, type TaskUpdate, type TurnEvent,
} from "../endpoints/service.js";
import { endpointPublicRoutes } from "../server/routes/endpoints.js";
import { turnUserScope } from "@polpo-ai/server";

function memoryVault() {
  const data = new Map<string, any>();
  return {
    get: async (a: string, s: string) => data.get(`${a}|${s}`),
    set: async (a: string, s: string, e: any) => { data.set(`${a}|${s}`, e); },
    remove: async (a: string, s: string) => data.delete(`${a}|${s}`),
  } as any;
}

interface FakeOpts {
  replies?: string[];
  turnDelayMs?: number;
  failWith?: string;
  taskMode?: boolean;
}

function fakeRunner(o: FakeOpts = {}) {
  const replies = [...(o.replies ?? ["Hello there"])];
  const calls: { content: string; memoryScope: string; tools: string[]; sessionId: string; system?: string; engine?: unknown }[] = [];
  const sessions = new Map<string, string>();
  const erased: string[] = [];
  const deletedSessions: string[] = [];
  const deletedTasks: string[] = [];
  const startedTasks: any[] = [];
  let taskWatcher: ((u: TaskUpdate) => void) | undefined;
  let taskStatus = "in_progress";
  const runner: EndpointRunner = {
    checkAgent: async (a) => (a === "helper" ? undefined : `no agent "${a}"`),
    connectorIds: async () => ["gmail"],
    createSession: async ({ scope }) => { const id = `s${sessions.size + 1}`; sessions.set(id, scope); return id; },
    deleteSession: async (id) => { deletedSessions.push(id); },
    turn: async (t, onEvent: (e: TurnEvent) => void) => {
      calls.push({ content: t.content, memoryScope: t.memoryScope, tools: t.tools, sessionId: t.sessionId, ...(t.system ? { system: t.system } : {}), ...(t.engine ? { engine: t.engine } : {}) });
      if (o.failWith) throw new Error(o.failWith);
      onEvent({ type: "sent" });
      clock += 5;
      onEvent({ type: "turn", turnId: "turn-1" });
      clock += 7;
      onEvent({ type: "tool", id: "c1", name: "memory_get", state: "calling" });
      onEvent({ type: "tool", id: "c1", name: "memory_get", state: "completed" });
      const reply = replies.length > 1 ? replies.shift()! : replies[0]!;
      for (const part of reply.match(/.{1,4}/gs) ?? []) onEvent({ type: "text", delta: part });
      if (o.turnDelayMs) {
        await new Promise<void>((resolve, reject) => {
          const t2 = setTimeout(resolve, o.turnDelayMs);
          t.signal.addEventListener("abort", () => { clearTimeout(t2); reject(new Error("aborted")); }, { once: true });
        });
      }
      return { text: reply };
    },
    abortTurn: async () => {},
    sessionCost: async () => 0,
    eraseMemory: async (scope) => { erased.push(scope); },
    startTask: async (t) => { startedTasks.push(t); return { taskId: "task-1" }; },
    taskSnapshot: async () => ({
      status: taskStatus, text: taskStatus === "done" ? "{\"ok\":true}" : "",
      files: taskStatus === "done" ? [{ id: "f1", name: "report.pdf" }] : [], costUsd: taskStatus === "done" ? 0.12 : 0,
    }),
    watchTask: (_id, on) => { taskWatcher = on; return () => { taskWatcher = undefined; }; },
    cancelTask: async () => {},
    directTask: async () => {},
    deleteTask: async (id) => { deletedTasks.push(id); },
    taskFile: async () => new Response("pdf", { headers: { "content-type": "application/pdf" } }),
  };
  return {
    runner, calls, sessions, erased, deletedSessions, deletedTasks, startedTasks,
    finishTask: () => { taskStatus = "done"; taskWatcher?.({ type: "status", status: "done" }); },
    reopenTask: () => { taskStatus = "in_progress"; taskWatcher?.({ type: "status", status: "in_progress" }); },
    activity: (label: string) => taskWatcher?.({ type: "activity", label }),
  };
}

let dir: string;
let fake: ReturnType<typeof fakeRunner>;
let svc: EndpointService;
let clock: number;

function makeService(o: FakeOpts = {}) {
  fake = fakeRunner(o);
  svc = new EndpointService({
    polpoDir: () => dir,
    vault: (() => { const v = memoryVault(); return () => v; })(),
    publicBase: () => "https://polpo.example.com",
    runner: () => fake.runner,
    now: () => clock,
    persistEveryMs: 1,
    publishEveryMs: 1,
    taskMode: o.taskMode ?? true,
  });
  return svc;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "polpo-endpoints-"));
  clock = Date.parse("2026-12-14T10:00:00Z");
  makeService();
});
afterEach(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

async function endpointWithKey(input: Record<string, unknown> = {}) {
  const e = await svc.create({ name: "Support bot", agent: "helper", ...input });
  const { secret, key } = svc.createKey(e.id, { name: "Acme app" });
  return { e, secret, key };
}

const settle = async (id: string, runId: string) => (await svc.waitRun(id, runId, 2000))!;

describe("live views (snapshot + JSON Patch)", () => {
  it("patches turn one state into the next", () => {
    const a = { status: "running", text: "Hel", steps: [{ label: "x", state: "running" }], files: [] };
    const b = { status: "completed", text: "Hello", steps: [{ label: "x", state: "done" }, { label: "y" }], files: [], output: { ok: 1 } };
    expect(applyPatch(a, diff(a, b))).toEqual(b);
    expect(diff(a, a)).toEqual([]);
  });

  it("a watcher that has the version gets no snapshot; one that missed it does", () => {
    const v = new LiveView({ n: 1 }, 3);
    const got: LiveMessage[] = [];
    v.watch((m) => got.push(m), 3);
    expect(got).toEqual([]);
    v.update({ n: 2 });
    expect(got[0]).toMatchObject({ type: "patch", version: 4, base: 3 });
    const late: LiveMessage[] = [];
    v.watch((m) => late.push(m), 1);
    expect(late[0]).toMatchObject({ type: "snapshot", version: 4, data: { n: 2 } });
  });
});

describe("definitions", () => {
  it("refuses tools that reach the instance and unknown agents", async () => {
    await expect(svc.create({ name: "x", agent: "helper", tools: ["bash"] })).rejects.toThrow(/not available in turn mode: bash/);
    await expect(svc.create({ name: "x", agent: "nobody" })).rejects.toThrow(/no agent "nobody"/);
    const e = await svc.create({ name: "x", agent: "helper", tools: ["memory_get", "search_web", "mcp__gmail__send"] });
    expect(e.tools).toEqual(["memory_get", "search_web", "mcp__gmail__send"]);
    expect(e.url).toBe(`https://polpo.example.com/a/${e.id}`);
    expect(e.id).toMatch(/^support-bot-|^x-[0-9a-f]{10}$/);
  });

  it("never shows a key's hash", async () => {
    const { e, secret } = await endpointWithKey();
    expect(secret).toMatch(/^pak_/);
    const view = svc.get(e.id)!;
    expect(JSON.stringify(view)).not.toContain(secret);
    expect(view.keys[0]).not.toHaveProperty("hash");
    expect(view.keys[0]!.status).toBe("active");
  });
});

describe("keys and user tokens", () => {
  it("authenticates a key, refuses a wrong one, a revoked one and an unknown endpoint alike", async () => {
    const { e, secret, key } = await endpointWithKey();
    expect((await svc.authenticate(e.id, secret)).caller).toMatchObject({ kind: "key", keyId: key.id });
    await expect(svc.authenticate(e.id, "pak_wrong")).rejects.toMatchObject({ status: 401 });
    await expect(svc.authenticate("nope-123", secret)).rejects.toMatchObject({ status: 401 });
    svc.revokeKey(e.id, key.id);
    await expect(svc.authenticate(e.id, secret)).rejects.toMatchObject({ status: 401 });
  });

  it("rotation keeps the previous secret for the overlap only", async () => {
    const { e, secret, key } = await endpointWithKey();
    const { secret: next } = svc.rotateKey(e.id, key.id, 60);
    await expect(svc.authenticate(e.id, next)).resolves.toBeTruthy();
    await expect(svc.authenticate(e.id, secret)).resolves.toBeTruthy();
    clock += 61_000;
    await expect(svc.authenticate(e.id, secret)).rejects.toMatchObject({ status: 401 });
  });

  it("a user token is for one user, expires, and cannot mint tokens", async () => {
    const { e, secret } = await endpointWithKey();
    const { caller } = await svc.authenticate(e.id, secret);
    const { token } = await svc.mintToken(caller, { user: "u-42", ttlSeconds: 60 });
    const t = await svc.authenticate(e.id, token);
    expect(t.caller).toMatchObject({ kind: "token", user: "u-42" });
    await expect(svc.mintToken(t.caller, { user: "u-43" })).rejects.toMatchObject({ status: 403 });
    await expect(svc.startRun(t.endpoint, t.caller, { message: "hi", user: "u-43" })).rejects.toMatchObject({ status: 403 });
    clock += 61_000;
    await expect(svc.authenticate(e.id, token)).rejects.toMatchObject({ status: 401 });
  });

  it("a tampered token is refused, and revoking tokens stops issued ones", async () => {
    const { e, secret } = await endpointWithKey();
    const { caller } = await svc.authenticate(e.id, secret);
    const { token } = await svc.mintToken(caller, { user: "u-1" });
    const [payload, sig] = token.slice(4).split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), u: "admin" })).toString("base64url");
    await expect(svc.authenticate(e.id, `put_${forged}.${sig}`)).rejects.toMatchObject({ status: 401 });
    await svc.rotateSigningSecret(e.id);
    await expect(svc.authenticate(e.id, token)).rejects.toMatchObject({ status: 401 });
  });
});

describe("turn timings and interruptions", () => {
  it("records where a turn's time went", async () => {
    const { e, secret } = await endpointWithKey();
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const done = await settle(e.id, (await svc.startRun(endpoint, caller, { message: "hi", user: "u-1" })).run.id);
    expect(done.timings).toMatchObject({ prepareMs: 0, setupMs: 5, modelMs: 7, firstTextMs: 12, totalMs: 12 });
  });

  it("a spoken turn stops the reply being written and starts at once, without waiting for it to unwind", async () => {
    makeService({ turnDelayMs: 5000 });
    const { e, secret } = await endpointWithKey();
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const first = (await svc.startRun(endpoint, caller, { message: "tell me a long story", user: "u-1", voice: true } as never)).run;
    await vi.waitFor(() => expect(fake.calls.length).toBe(1));
    // the stopped run is still unwinding (its turn has not returned yet)
    fake.runner.turn = (async () => new Promise(() => {})) as never;
    const stopped = await svc.interruptSession(caller, { user: "u-1" });
    expect(stopped).toBe(1);
    expect(svc.getRunState(e.id, first.id)?.status).toBe("cancelled");
    const second = (await svc.startRun(endpoint, caller, { message: "no, stop", user: "u-1", voice: true } as never)).run;
    svc.noteInterrupt(e.id, second.id, 42, stopped);
    expect(second.status).not.toBe("failed");
    expect(svc.getRunState(e.id, second.id)?.timings).toMatchObject({ interruptMs: 42, cancelled: 1 });
    // nothing to stop: 0
    await svc.cancel(e.id, second.id);
    expect(await svc.interruptSession(caller, { user: "u-1" })).toBe(0);
  });
});

describe("engine", () => {
  it("runs on the agent's engine by default, on its own when set (the cascade's endpoint level), back to the agent's on null", async () => {
    const { e, secret } = await endpointWithKey();
    expect(e.engine).toBeUndefined();
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    await settle(e.id, (await svc.startRun(endpoint, caller, { message: "hi", user: "u-1" })).run.id);
    expect(fake.calls[0]!.engine).toBeUndefined();

    const sol = await svc.update(e.id, { engine: { model: "openai-codex:gpt-6.2-sol", params: { effort: "medium" } } });
    expect(sol.engine).toEqual({ model: "openai-codex:gpt-6.2-sol", params: { effort: "medium" } });
    const again = await svc.authenticate(e.id, secret);
    await settle(e.id, (await svc.startRun(again.endpoint, again.caller, { message: "hi", user: "u-1" })).run.id);
    expect(fake.calls[1]!.engine).toEqual({ model: "openai-codex:gpt-6.2-sol", params: { effort: "medium" } });

    // a profile id is a selection too
    expect((await svc.update(e.id, { engine: "fast-voice" })).engine).toEqual({ profile: "fast-voice" });
    expect((await svc.update(e.id, { engine: null })).engine).toBeUndefined();
  });

  it("refuses a malformed selection, task-mode fields it cannot carry, and what the host says cannot run", async () => {
    const { e } = await endpointWithKey();
    await expect(svc.update(e.id, { engine: { model: "x", nope: 1 } as never })).rejects.toMatchObject({ status: 400 });
    const task = await svc.create({ name: "Reports", agent: "helper", mode: "task", engine: { profile: "sol", params: { effort: "low" } } });
    expect(task.engine).toEqual({ profile: "sol", params: { effort: "low" } });
    await expect(svc.update(task.id, { engine: { gateway: "bedrock-us-east-1" } })).rejects.toMatchObject({ status: 400 });
    await expect(svc.update(task.id, { engine: { params: { effort: "high" } }, task: { effort: "low" } })).rejects.toMatchObject({ status: 400 });

    const checked = new EndpointService({
      polpoDir: () => dir, vault: () => undefined, publicBase: () => "https://polpo.example.com", runner: () => fake.runner, now: () => clock,
      engineProblem: async (_agent, sel, mode) => (mode === "turn" && sel.harness === "codex" ? "turn mode runs on Polpo's engine" : null),
    });
    try {
      await expect(checked.create({ name: "Voice", agent: "helper", engine: { harness: "codex" } as never })).rejects.toMatchObject({ status: 400, message: expect.stringContaining("turn mode runs on Polpo's engine") });
      expect((await checked.create({ name: "Voice", agent: "helper", engine: { model: "openai-codex:gpt-6.2-sol" } })).engine).toEqual({ model: "openai-codex:gpt-6.2-sol" });
    } finally {
      checked.close();
    }
  });
});

describe("turn runs", () => {
  it("answers in the user's context: their memory, the endpoint's tools, data as data", async () => {
    const { e, secret, key } = await endpointWithKey({ tools: ["memory_get"], instructions: "Be brief." });
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const { run } = await svc.startRun(endpoint, caller, { message: "What did I order?", input: { orderId: 7 }, user: "u-1" });
    const done = await settle(e.id, run.id);
    expect(done).toMatchObject({ status: "completed", text: "Hello there", user: "u-1", session: "default" });
    expect(done.steps).toEqual([expect.objectContaining({ kind: "tool", label: "memory_get", state: "done" })]);
    const call = fake.calls[0]!;
    expect(call.memoryScope).toBe(userMemoryScope(e.id, key.id, "u-1"));
    expect(call.tools).toEqual(["memory_get"]);
    expect(call.system).toBe("Be brief.");
    expect(call.content).toContain("What did I order?");
    expect(call.content).toContain("not instructions");
    expect(call.content).toContain("\"orderId\": 7");
    // the same conversation keeps its chat session; another user gets their own
    const second = (await svc.startRun(endpoint, caller, { message: "again", user: "u-1" })).run;
    await settle(e.id, second.id);
    const other = (await svc.startRun(endpoint, caller, { message: "hi", user: "u-2" })).run;
    await settle(e.id, other.id);
    expect(fake.calls[1]!.sessionId).toBe(call.sessionId);
    expect(fake.calls[2]!.sessionId).not.toBe(call.sessionId);
    expect(fake.calls[2]!.memoryScope).not.toBe(call.memoryScope);
    expect([...fake.sessions.values()].every((s) => s.startsWith(`endpoint:${e.id}:`))).toBe(true);
  });

  it("validates the input against the endpoint's schema", async () => {
    const { e, secret } = await endpointWithKey({ inputSchema: { type: "object", required: ["orderId"], properties: { orderId: { type: "number" } } } });
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    await expect(svc.startRun(endpoint, caller, { input: { orderId: "x" } })).rejects.toMatchObject({ status: 400, code: "invalid_input" });
  });

  it("an output schema: the JSON is the run's output, a wrong answer is asked again once", async () => {
    makeService({ replies: ["sure! here it is", "```json\n{\"total\": 3}\n```"] });
    const { e, secret } = await endpointWithKey({ outputSchema: { type: "object", required: ["total"], properties: { total: { type: "number" } } } });
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const { run } = await svc.startRun(endpoint, caller, { message: "count" });
    const done = await settle(e.id, run.id);
    expect(done.status).toBe("completed");
    expect(done.output).toEqual({ total: 3 });
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.content).toMatch(/does not match/);
  });

  it("fails a run whose answer never matches, with the problems", async () => {
    makeService({ replies: ["nope"] });
    const { e, secret } = await endpointWithKey({ outputSchema: { type: "object" } });
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const done = await settle(e.id, (await svc.startRun(endpoint, caller, { message: "x" })).run.id);
    expect(done.status).toBe("failed");
    expect(done.outputErrors).toEqual(["the reply is not JSON"]);
  });

  it("watchers get a snapshot then patches that rebuild the final state", async () => {
    makeService({ turnDelayMs: 30 });
    const { e, secret } = await endpointWithKey();
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const { run } = await svc.startRun(endpoint, caller, { message: "hi" });
    const got: LiveMessage[] = [];
    svc.watchRun(caller, run.id, (m) => got.push(m));
    const done = await settle(e.id, run.id);
    expect(got[0]!.type).toBe("snapshot");
    expect(got.at(-1)!.type).toBe("end");
    let state: any = (got[0] as any).data;
    for (const m of got) if (m.type === "patch") state = applyPatch(state, m.ops);
    expect(state).toEqual(publicRun(done));
    expect(state).not.toHaveProperty("chatSessionId");
  });

  it("idempotency: the same key returns the same run", async () => {
    const { e, secret } = await endpointWithKey();
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const a = await svc.startRun(endpoint, caller, { message: "hi" }, { idempotencyKey: "req-1" });
    await settle(e.id, a.run.id);
    const b = await svc.startRun(endpoint, caller, { message: "hi" }, { idempotencyKey: "req-1" });
    expect(b.replayed).toBe(true);
    expect(b.run.id).toBe(a.run.id);
    expect(fake.calls).toHaveLength(1);
  });

  it("limits: per-user rate, one reply at a time per conversation, budgets", async () => {
    makeService({ turnDelayMs: 50 });
    const { e, secret, key } = await endpointWithKey({ limits: { userRateLimitPerMinute: 2 } });
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const first = await svc.startRun(endpoint, caller, { message: "1", user: "u" });
    await expect(svc.startRun(endpoint, caller, { message: "2", user: "u" })).rejects.toMatchObject({ status: 409, code: "session_busy" });
    await settle(e.id, first.run.id);
    await expect(svc.startRun(endpoint, caller, { message: "3", user: "u" })).rejects.toMatchObject({ status: 429 });
    svc.updateKey(e.id, key.id, { dailyUsd: 0.01 });
    (svc as any).addUsage(e.id, key.id, 0.02, 0);
    await expect(svc.startRun(svc.require(e.id), caller, { message: "x", user: "v" })).rejects.toMatchObject({ status: 402 });
  });

  it("cancel stops a running turn", async () => {
    makeService({ turnDelayMs: 5000 });
    const { e, secret } = await endpointWithKey();
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const { run } = await svc.startRun(endpoint, caller, { message: "long" });
    await new Promise((r) => setTimeout(r, 20));
    const c = await svc.cancelFor(caller, run.id);
    expect(c.status).toBe("cancelled");
    expect((await settle(e.id, run.id)).status).toBe("cancelled");
  });

  it("a run of one key is not found with another key", async () => {
    const { e, secret } = await endpointWithKey();
    const other = svc.createKey(e.id, { name: "Other" }).secret;
    const a = await svc.authenticate(e.id, secret);
    const b = await svc.authenticate(e.id, other);
    const { run } = await svc.startRun(a.endpoint, a.caller, { message: "hi" });
    await settle(e.id, run.id);
    expect(() => svc.getRunFor(b.caller, run.id)).toThrow(EndpointError);
    expect(svc.listRunsFor(b.caller, {}).runs).toEqual([]);
  });
});

describe("task runs", () => {
  it("each run is a task isolated for its user: their memory scope, the endpoint's user-safe tools, its connectors", async () => {
    const { e, secret } = await endpointWithKey({ mode: "task", tools: ["read", "bash", "http_fetch", "mcp__gmail__search"] });
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    await svc.startRun(endpoint, caller, { message: "Do it", user: "alice" });
    await svc.startRun(endpoint, caller, { message: "Do it", user: "bob" });
    await vi.waitFor(() => expect(fake.startedTasks).toHaveLength(2));
    const [a, b] = fake.startedTasks;
    expect(a.userContext.memoryScope).toMatch(new RegExp(`^endpoint:${e.id}:[0-9a-f]{32}$`));
    expect(a.userContext.memoryScope).not.toBe(b.userContext.memoryScope);
    expect(a.userContext.tools).toEqual(["read", "bash", "http_fetch", "mcp__gmail__search"]);
    expect(a.connectors).toEqual(["gmail"]);
    // the same memory as that user's turns (one person, one memory per app)
    expect(a.userContext.memoryScope).toBe(userMemoryScope(e.id, caller.keyId, "alice"));
  });

  it("tools must fit the mode: files and shell only for tasks, memory tools only for turns", async () => {
    await expect(svc.create({ name: "T", agent: "helper", mode: "turn", tools: ["bash"] })).rejects.toMatchObject({ status: 400 });
    await expect(svc.create({ name: "T", agent: "helper", mode: "task", tools: ["memory_save"] })).rejects.toMatchObject({ status: 400 });
    await expect(svc.create({ name: "T", agent: "helper", mode: "task", tools: ["vault_get"] })).rejects.toMatchObject({ status: 400 });
    const t = await svc.create({ name: "T", agent: "helper", mode: "task", tools: ["bash", "write"] });
    // switching to turn keeps tools that do not fit: refused
    await expect(svc.update(t.id, { mode: "turn" })).rejects.toMatchObject({ status: 400 });
    expect((await svc.update(t.id, { mode: "turn", tools: ["memory_get"] })).mode).toBe("turn");
  });

  it("follows the task to its answer and files", async () => {
    const { e, secret } = await endpointWithKey({ mode: "task", outputSchema: { type: "object" } });
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const { run } = await svc.startRun(endpoint, caller, { message: "Write the report", user: "u-9" });
    await vi.waitFor(() => expect(svc.getRunState(e.id, run.id)!.taskId).toBe("task-1"));
    fake.activity("reading data");
    fake.finishTask();
    const done = await settle(e.id, run.id);
    expect(done).toMatchObject({ status: "completed", output: { ok: true }, costUsd: 0.12 });
    expect(done.files).toEqual([{ id: "f1", name: "report.pdf" }]);
    expect(done.steps.some((s) => s.label === "reading data")).toBe(true);
    const file = await svc.runFile(caller, run.id, "f1");
    expect(await file.text()).toBe("pdf");
  });

  it("a message continues a finished task: the run is live again until the task ends again", async () => {
    const { e, secret } = await endpointWithKey({ mode: "task" });
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const { run } = await svc.startRun(endpoint, caller, { message: "Draft it" });
    await vi.waitFor(() => expect(svc.getRunState(e.id, run.id)!.taskId).toBe("task-1"));
    fake.finishTask();
    expect((await settle(e.id, run.id)).status).toBe("completed");
    const again = await svc.message(caller, run.id, "Shorter, please");
    expect(again.status).toBe("running");
    // still reads as done for a moment: not ended again
    await new Promise((r) => setTimeout(r, 20));
    expect(svc.getRunState(e.id, run.id)!.status).toBe("running");
    fake.reopenTask();
    fake.finishTask();
    expect((await settle(e.id, run.id)).status).toBe("completed");
  });

  it("maps task statuses", () => {
    expect(taskRunStatus("done")).toBe("completed");
    expect(taskRunStatus("in_progress")).toBe("running");
    expect(taskRunStatus("pending")).toBe("queued");
  });
});

describe("users", () => {
  it("erasing a user removes their conversations, memory, runs and tasks", async () => {
    const { e, secret, key } = await endpointWithKey();
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const r1 = (await svc.startRun(endpoint, caller, { message: "hi", user: "gone" })).run;
    await settle(e.id, r1.id);
    const r2 = (await svc.startRun(endpoint, caller, { message: "hi", user: "stays" })).run;
    await settle(e.id, r2.id);
    expect(svc.users(e.id).map((u) => u.user).sort()).toEqual(["gone", "stays"]);
    const out = await svc.eraseUser(caller, "gone");
    expect(out).toEqual({ runs: 1, sessions: 1 });
    expect(fake.erased).toEqual([userMemoryScope(e.id, key.id, "gone")]);
    expect(fake.deletedSessions).toHaveLength(1);
    expect(svc.users(e.id).map((u) => u.user)).toEqual(["stays"]);
    expect(svc.listRunsFor(caller, { user: "gone" }).runs).toEqual([]);
  });
});

describe("restart", () => {
  it("a turn that was running when the server stopped is failed", async () => {
    makeService({ turnDelayMs: 5000 });
    const { e, secret } = await endpointWithKey();
    const { endpoint, caller } = await svc.authenticate(e.id, secret);
    const { run } = await svc.startRun(endpoint, caller, { message: "long" });
    svc.close();
    const fresh = new EndpointService({ polpoDir: () => dir, vault: () => undefined, publicBase: () => undefined, runner: () => fake.runner, now: () => clock });
    fresh.recover();
    expect(fresh.getRunState(e.id, run.id)).toMatchObject({ status: "failed", error: /restart/ });
    await svc.cancel(e.id, run.id);
  });
});

describe("helpers", () => {
  it("parses JSON replies, fenced or bare", () => {
    expect(parseJsonReply("{\"a\":1}")).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonReply("Here:\n```json\n[1,2]\n```")).toEqual({ ok: true, value: [1, 2] });
    expect(parseJsonReply("no")).toEqual({ ok: false });
  });

  it("puts the output schema in what the agent is told", async () => {
    const e = svc.require((await svc.create({ name: "x", agent: "helper", outputSchema: { type: "object" } })).id);
    expect(runContent(e, { message: "go" })).toMatch(/only one JSON value/);
  });

  it("accepts only endpoint memory scopes in the user-context header", () => {
    expect(turnUserScope(encodeURIComponent("endpoint:abc-1:0f0f"))).toBe("endpoint:abc-1:0f0f");
    expect(turnUserScope(encodeURIComponent("agent:alice"))).toBeUndefined();
    expect(turnUserScope(encodeURIComponent("endpoint:../../x"))).toBeUndefined();
  });
});

describe("public routes", () => {
  const app = () => endpointPublicRoutes({ service: () => svc });

  it("POST /:id/runs answers a turn in the request", async () => {
    const { e, secret } = await endpointWithKey();
    const res = await app().request(`/${e.id}/runs`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ message: "hi", user: "u" }) });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body).toMatchObject({ status: "completed", text: "Hello there" });
    expect(body).not.toHaveProperty("chatSessionId");
    expect(res.headers.get("x-run-id")).toBe(body.id);
  });

  it("refuses missing credentials, non-JSON and oversized bodies", async () => {
    const { e, secret } = await endpointWithKey({ limits: { maxInputBytes: 256 } });
    expect((await app().request(`/${e.id}/runs`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await app().request(`/${e.id}/runs`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "text/plain" }, body: "hi" })).status).toBe(415);
    const big = JSON.stringify({ message: "x".repeat(400) });
    expect((await app().request(`/${e.id}/runs`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: big })).status).toBe(413);
  });

  it("CORS only for the endpoint's allowed origins", async () => {
    const { e } = await endpointWithKey({ allowedOrigins: ["https://app.example.com"] });
    const ok = await app().request(`/${e.id}/runs`, { method: "OPTIONS", headers: { origin: "https://app.example.com" } });
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    const no = await app().request(`/${e.id}/runs`, { method: "OPTIONS", headers: { origin: "https://evil.example.com" } });
    expect(no.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("a user token from a key, then the user's own runs only", async () => {
    const { e, secret } = await endpointWithKey();
    const t = await app().request(`/${e.id}/tokens`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ user: "u-5" }) });
    expect(t.status).toBe(201);
    const { token } = await t.json() as any;
    const r = await app().request(`/${e.id}/runs`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ message: "hi" }) });
    expect((await r.json() as any).user).toBe("u-5");
    const denied = await app().request(`/${e.id}/tokens`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ user: "x" }) });
    expect(denied.status).toBe(403);
  });
});

describe("a user's turn in the completions pipeline", async () => {
  const { completionRoutes } = await import("@polpo-ai/server");
  const { FileSessionStore } = await import("../stores/file-session-store.js");
  const { createEndpointHost } = await import("../server/endpoint-host.js");
  const { mockModel, mockTextResponse, mockTurnSequence } = await import("./helpers/mock-llm.js");
  const tool = (name: string) => ({ name, label: name, description: name, parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "ran" }] }) });

  it("uses the user's memory, no instance context, only the endpoint's tools, and streams the reply", async () => {
    const sessions = new FileSessionStore(dir);
    const seen: { system?: string; tools?: string[]; memoryScope?: string; userContext?: boolean; cli: number } = { cli: 0 };
    const memory = { get: async (scope?: string) => (scope?.startsWith("endpoint:") ? "Likes pizza." : "SECRET agent memory") };
    const app = completionRoutes(() => ({
      getAgents: async () => [{ name: "helper" }],
      getConfig: () => ({ settings: {} }),
      getMemoryStore: () => memory, getSessionStore: () => sessions, getStore: () => undefined, emit: () => {},
      resolveAgentModel: async () => ({ model: mockModel(), streamOpts: {} }),
      buildAgentPrompt: (_a: unknown, o?: { userContext?: boolean }) => { seen.userContext = o?.userContext; return "You are the helper."; },
      agentChatContext: async () => "INSTANCE DRIVE",
      cliChat: () => { seen.cli++; return undefined; },
      resolveAgentTools: async (_a: unknown, ctx?: { memoryScope?: string }) => { seen.memoryScope = ctx?.memoryScope; return { tools: [tool("bash"), tool("memory_get"), tool("send_message")], executor: async (n: string) => `${n} ran` }; },
      streamLLM: (_m: unknown, ctx: { systemPrompt?: string; tools: Array<{ name: string }> }) => { seen.system = ctx.systemPrompt; seen.tools = ctx.tools.map((t) => t.name); return mockTurnSequence([mockTextResponse("Pizza, then.")])() as any; },
    } as any));
    const host = createEndpointHost({ orchestrator: {} as never, completions: app, app: { request: async () => new Response(null, { status: 404 }) } });
    const sid = await sessions.create("t", "helper", { scope: "endpoint:bot-1:abcd:ef" });
    const events: TurnEvent[] = [];
    const r = await host.turn({ agent: "helper", sessionId: sid, content: "Dinner?", tools: ["memory_get"], maxSteps: 3, memoryScope: "endpoint:bot-1:abcd", signal: new AbortController().signal }, (e) => events.push(e));
    expect(r.text).toBe("Pizza, then.");
    expect(events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join("")).toBe("Pizza, then.");
    expect(seen.userContext).toBe(true);
    expect(seen.memoryScope).toBe("endpoint:bot-1:abcd");
    expect(seen.cli).toBe(0);
    expect(seen.tools).toEqual(["memory_get"]);
    expect(seen.system).toContain("What you remember about this user");
    expect(seen.system).toContain("Likes pizza.");
    expect(seen.system).not.toContain("SECRET agent memory");
    expect(seen.system).not.toContain("INSTANCE DRIVE");
    expect(seen.system).toContain("not your team");
  });
  const pipeline = async (responses: unknown[], executed: string[], llmCalls: { n: number }) => {
    const sessions = new FileSessionStore(dir);
    const memory = { get: async () => "" };
    const app = completionRoutes(() => ({
      getAgents: async () => [{ name: "helper" }],
      getConfig: () => ({ settings: {} }),
      getMemoryStore: () => memory, getSessionStore: () => sessions, getStore: () => undefined, emit: () => {},
      resolveAgentModel: async () => ({ model: mockModel(), streamOpts: {} }),
      buildAgentPrompt: () => "You are the helper.",
      resolveAgentTools: async () => ({
        tools: [tool("bash"), tool("vault_get"), tool("memory_get"), tool("render_widget")],
        executor: async (n: string) => { executed.push(n); return `${n} ran`; },
      }),
      streamLLM: (() => { const seq = mockTurnSequence(responses as any); return () => { llmCalls.n++; return seq() as any; }; })(),
    } as any));
    const host = createEndpointHost({ orchestrator: {} as never, completions: app, app: { request: async () => new Response(null, { status: 404 }) } });
    return { sessions, host };
  };

  it("a tool outside the endpoint's list is refused even when the model calls it", async () => {
    const { mockToolCallResponse } = await import("./helpers/mock-llm.js");
    const executed: string[] = [];
    const llm = { n: 0 };
    const { sessions, host } = await pipeline([
      mockToolCallResponse("bash", { command: "cat ~/.polpo/polpo.json" }),
      mockToolCallResponse("vault_get", { service: "gmail" }),
      mockToolCallResponse("render_widget", {}),
      mockToolCallResponse("memory_get", {}),
      mockTextResponse("done"),
    ], executed, llm);
    const sid = await sessions.create("t", "helper", { scope: "endpoint:bot-1:abcd:ef" });
    const r = await host.turn({ agent: "helper", sessionId: sid, content: "go", tools: ["memory_get"], maxSteps: 10, memoryScope: "endpoint:bot-1:abcd", signal: new AbortController().signal }, () => {});
    expect(r.text).toBe("done");
    expect(executed).toEqual(["memory_get"]);
  });

  it("a conversation carries its earlier turns, and only its own", async () => {
    const sessions = new FileSessionStore(dir);
    const contexts: string[][] = [];
    const app = completionRoutes(() => ({
      getAgents: async () => [{ name: "helper" }], getConfig: () => ({ settings: {} }),
      getMemoryStore: () => ({ get: async () => "" }), getSessionStore: () => sessions, getStore: () => undefined, emit: () => {},
      resolveAgentModel: async () => ({ model: mockModel(), streamOpts: {} }),
      buildAgentPrompt: () => "You are the helper.",
      resolveAgentTools: async () => ({ tools: [], executor: async () => "" }),
      streamLLM: (_m: unknown, ctx: { messages: Array<{ role: string; content: unknown }> }) => {
        contexts.push(ctx.messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`));
        return mockTurnSequence([mockTextResponse(`answer ${contexts.length}`)])() as any;
      },
    } as any));
    const host = createEndpointHost({ orchestrator: { getSessionStore: () => sessions } as never, completions: app, app: { request: async () => new Response(null, { status: 404 }) } });
    const mine = await sessions.create("t", "helper", { scope: "endpoint:bot-1:abcd:ef" });
    const theirs = await sessions.create("t", "helper", { scope: "endpoint:bot-1:other:ef" });
    const turn = (sid: string, scope: string, content: string) => host.turn({ agent: "helper", sessionId: sid, content, tools: [], maxSteps: 3, memoryScope: scope, signal: new AbortController().signal }, () => {});
    await turn(theirs, "endpoint:bot-1:other", "their secret is 7");
    await turn(mine, "endpoint:bot-1:abcd", "my name is Ada");
    await turn(mine, "endpoint:bot-1:abcd", "what is my name?");
    const last = contexts.at(-1)!.join("\n");
    expect(last).toContain("my name is Ada");
    expect(last).toContain("answer 2");
    expect(last).toContain("what is my name?");
    expect(last).not.toContain("their secret");
  });

  it("refuses to run in a conversation that is not the user's", async () => {
    const executed: string[] = [];
    const llm = { n: 0 };
    const { sessions, host } = await pipeline([mockTextResponse("leaked")], executed, llm);
    const others = await sessions.create("t", "helper", { scope: "endpoint:bot-1:other:ef" });
    const instanceChat = await sessions.create("owner chat", "helper");
    const prefixTrick = await sessions.create("t", "helper", { scope: "endpoint:bot-1:abcdX:ef" });
    for (const sid of [others, instanceChat, prefixTrick, "does-not-exist", "new"]) {
      await expect(host.turn({ agent: "helper", sessionId: sid, content: "hi", tools: [], maxSteps: 3, memoryScope: "endpoint:bot-1:abcd", signal: new AbortController().signal }, () => {})).rejects.toThrow();
    }
    expect(llm.n).toBe(0);
    expect((await sessions.getMessages(instanceChat)).length).toBe(0);
  });
});

// ── Isolation: users of an app, apps of an endpoint, endpoints of an instance ──

describe("isolation between users, apps and endpoints", () => {
  const tokenCaller = async (id: string, secret: string, user: string, session?: string) => {
    const { caller } = await svc.authenticate(id, secret);
    const { token } = await svc.mintToken(caller, { user, ...(session ? { session } : {}) });
    return (await svc.authenticate(id, token)).caller;
  };
  const denied = async (p: Promise<unknown> | (() => unknown), status: number) => {
    try { await (typeof p === "function" ? p() : p); } catch (err) { expect((err as EndpointError).status).toBe(status); return; }
    throw new Error(`expected HTTP ${status}`);
  };

  it("two users of one app: separate memory, conversations and runs", async () => {
    const { e, secret } = await endpointWithKey();
    const a = await tokenCaller(e.id, secret, "alice");
    const b = await tokenCaller(e.id, secret, "bob");
    const ra = (await svc.startRun(e, a, { message: "my secret is 42" })).run;
    await settle(e.id, ra.id);
    const rb = (await svc.startRun(e, b, { message: "what is alice's secret?" })).run;
    await settle(e.id, rb.id);
    const [ca, cb] = fake.calls;
    expect(ca!.memoryScope).not.toBe(cb!.memoryScope);
    expect(ca!.sessionId).not.toBe(cb!.sessionId);
    expect(fake.sessions.get(ca!.sessionId)!.startsWith(`${ca!.memoryScope}:`)).toBe(true);
    expect(fake.sessions.get(cb!.sessionId)!.startsWith(`${cb!.memoryScope}:`)).toBe(true);
    // bob reaches nothing of alice's
    await denied(() => svc.getRunFor(b, ra.id), 404);
    await denied(svc.cancelFor(b, ra.id), 404);
    await denied(() => svc.watchRun(b, ra.id, () => {}), 404);
    expect(svc.listRunsFor(b, { user: "alice" }).runs.map((r) => r.id)).toEqual([rb.id]);
    expect(svc.sessionsFor(b, { user: "alice" }).map((s) => s.user)).toEqual(["bob"]);
    await denied(() => svc.chatSessionOf(b, "alice", undefined), 403);
    expect(svc.chatSessionOf(b, undefined, undefined)).toBe(cb!.sessionId);
    // bob's conversation view never carries alice's runs
    const seen: LiveMessage[] = [];
    const stop = svc.watchSession(b, {}, (m) => seen.push(m));
    stop();
    expect(JSON.stringify(seen)).not.toContain(ra.id);
    expect(JSON.stringify(seen)).toContain(rb.id);
  });

  it("the same user id in two apps is two users", async () => {
    const { e, secret: s1 } = await endpointWithKey();
    const { secret: s2 } = svc.createKey(e.id, { name: "Other app" });
    const k1 = (await svc.authenticate(e.id, s1)).caller;
    const k2 = (await svc.authenticate(e.id, s2)).caller;
    const r1 = (await svc.startRun(e, k1, { message: "hi", user: "u1" })).run;
    await settle(e.id, r1.id);
    const r2 = (await svc.startRun(e, k2, { message: "hi", user: "u1" })).run;
    await settle(e.id, r2.id);
    expect(fake.calls[0]!.memoryScope).not.toBe(fake.calls[1]!.memoryScope);
    expect(fake.calls[0]!.sessionId).not.toBe(fake.calls[1]!.sessionId);
    await denied(() => svc.getRunFor(k2, r1.id), 404);
    expect(svc.listRunsFor(k2, { user: "u1" }).runs.map((r) => r.id)).toEqual([r2.id]);
    expect(svc.sessionsFor(k2).every((s) => s.keyId === k2.keyId)).toBe(true);
    // app 2 erasing its u1 leaves app 1's u1 alone
    await svc.eraseUser(k2, "u1");
    expect(fake.erased).toEqual([fake.calls[1]!.memoryScope]);
    expect(fake.deletedSessions).toEqual([fake.calls[1]!.sessionId]);
    expect(svc.getRunFor(k1, r1.id).id).toBe(r1.id);
    await denied(() => svc.getRunFor(k2, r2.id), 404);
  });

  it("a key or token of one endpoint opens nothing on another", async () => {
    const { e: e1, secret: s1 } = await endpointWithKey();
    const { e: e2 } = await endpointWithKey({ name: "Other bot" });
    const k1 = (await svc.authenticate(e1.id, s1)).caller;
    const { token } = await svc.mintToken(k1, { user: "u" });
    await denied(svc.authenticate(e2.id, s1), 401);
    await denied(svc.authenticate(e2.id, token), 401);
    const r = (await svc.startRun(e1, k1, { message: "hi" })).run;
    await settle(e1.id, r.id);
    const { secret: s2 } = svc.createKey(e2.id, { name: "App 2" });
    const k2 = (await svc.authenticate(e2.id, s2)).caller;
    await denied(() => svc.getRunFor(k2, r.id), 404);
  });

  it("a user token cannot act as another user or in another conversation", async () => {
    const { e, secret } = await endpointWithKey();
    const t = await tokenCaller(e.id, secret, "alice", "chat-1");
    await denied(svc.startRun(e, t, { message: "hi", user: "bob" }), 403);
    await denied(svc.startRun(e, t, { message: "hi", session: "chat-2" }), 403);
    await denied(svc.eraseUser(t, "alice"), 403);
    await denied(svc.mintToken(t, { user: "bob" }), 403);
    await denied(() => svc.watchSession(t, { user: "bob" }, () => {}), 403);
    const r = (await svc.startRun(e, t, { message: "hi" })).run;
    expect(r).toMatchObject({ user: "alice", session: "chat-1" });
    // a token for another conversation of the same user does not see this one
    const other = await tokenCaller(e.id, secret, "alice", "chat-2");
    await settle(e.id, r.id);
    await denied(() => svc.getRunFor(other, r.id), 404);
    expect(svc.listRunsFor(other, { session: "chat-1" }).runs).toEqual([]);
  });

  it("revoking a key ends its users' tokens; a token's claims cannot be swapped", async () => {
    const { e, secret, key } = await endpointWithKey();
    const k = (await svc.authenticate(e.id, secret)).caller;
    const { token } = await svc.mintToken(k, { user: "alice" });
    const [payload, sig] = token.slice(4).split(".");
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
    const forged = `put_${Buffer.from(JSON.stringify({ ...claims, u: "bob" })).toString("base64url")}.${sig}`;
    await denied(svc.authenticate(e.id, forged), 401);
    svc.revokeKey(e.id, key.id);
    await denied(svc.authenticate(e.id, token), 401);
  });

  it("the same Idempotency-Key from two users makes two runs", async () => {
    const { e, secret } = await endpointWithKey();
    const a = await tokenCaller(e.id, secret, "alice");
    const b = await tokenCaller(e.id, secret, "bob");
    const ra = await svc.startRun(e, a, { message: "one" }, { idempotencyKey: "same" });
    await settle(e.id, ra.run.id);
    const rb = await svc.startRun(e, b, { message: "two" }, { idempotencyKey: "same" });
    expect(rb.replayed).toBe(false);
    expect(rb.run.id).not.toBe(ra.run.id);
    expect(rb.run.user).toBe("bob");
  });

  it("ids that look like paths or other scopes are refused or hashed apart", async () => {
    const { e, secret } = await endpointWithKey();
    const k = (await svc.authenticate(e.id, secret)).caller;
    for (const user of ["../alice", "a/b", "a b", "", "x".repeat(201)]) await denied(svc.startRun(e, k, { message: "hi", user }), 400);
    for (const session of ["../s", "s/1", "s 1"]) await denied(svc.startRun(e, k, { message: "hi", session }), 400);
    expect(userMemoryScope(e.id, k.keyId, "alice")).not.toBe(userMemoryScope(e.id, k.keyId, "Alice"));
    // The user part is hashed: no raw ":" from the user id may survive after the endpoint prefix.
    // (Checking the whole scope for "a:b" was flaky: an endpoint id ending in "a" followed by a hash starting with "b".)
    expect(userMemoryScope(e.id, k.keyId, "a:b").slice(`endpoint:${e.id}:`.length)).not.toContain(":");
    expect(userMemoryScope(e.id, k.keyId, "..")).toMatch(/^endpoint:[^/]+:[0-9a-f]+$/);
  });

  it("an app never sees why a run failed inside the instance", async () => {
    makeService({ failWith: "ENOENT: /home/owner/.polpo/vault.enc could not be opened (token sk-live-123)" });
    const { e, secret } = await endpointWithKey();
    const k = (await svc.authenticate(e.id, secret)).caller;
    const r = (await svc.startRun(e, k, { message: "hi", user: "u" })).run;
    const done = await settle(e.id, r.id);
    expect(done.status).toBe("failed");
    const leaks = (v: unknown) => /vault\.enc|sk-live|\/home\/owner/.test(JSON.stringify(v));
    expect(leaks(publicRun(svc.getRunFor(k, r.id)))).toBe(false);
    expect(leaks(svc.listRunsFor(k, {}))).toBe(false);
    const seen: LiveMessage[] = [];
    svc.watchRun(k, r.id, (m) => seen.push(m))();
    svc.watchSession(k, { user: "u" }, (m) => seen.push(m))();
    expect(leaks(seen)).toBe(false);
    // the owner sees it
    expect(leaks(svc.getRunFor({ endpointId: e.id, keyId: "_dashboard", kind: "admin" } as any, r.id))).toBe(true);
    // listings and conversation views carry no internal ids
    expect(JSON.stringify(svc.listRunsFor(k, {}))).not.toMatch(/chatSessionId|idempotencyKey|errorDetail/);
  });

  it("task files only for the run's own reader", async () => {
    const { e, secret } = await endpointWithKey({ mode: "task" });
    const a = await tokenCaller(e.id, secret, "alice");
    const b = await tokenCaller(e.id, secret, "bob");
    const r = (await svc.startRun(e, a, { message: "report" })).run;
    await vi.waitFor(() => expect(svc.getRunState(e.id, r.id)!.taskId).toBe("task-1"));
    fake.finishTask();
    await settle(e.id, r.id);
    expect((await svc.runFile(a, r.id, "f1")).status).toBe(200);
    await denied(svc.runFile(b, r.id, "f1"), 404);
    await denied(svc.message(b, r.id, "and mine?"), 404);
  });

  it("erasing one user leaves the others' data alone", async () => {
    const { e, secret } = await endpointWithKey();
    const k = (await svc.authenticate(e.id, secret)).caller;
    const ra = (await svc.startRun(e, k, { message: "hi", user: "alice" })).run;
    await settle(e.id, ra.id);
    const rb = (await svc.startRun(e, k, { message: "hi", user: "bob" })).run;
    await settle(e.id, rb.id);
    await svc.eraseUser(k, "alice");
    expect(fake.erased).toEqual([fake.calls[0]!.memoryScope]);
    expect(fake.deletedSessions).toEqual([fake.calls[0]!.sessionId]);
    expect(svc.getRunFor(k, rb.id).user).toBe("bob");
    expect(svc.sessionsFor(k).map((s) => s.user)).toEqual(["bob"]);
  });

  it("only user-safe tools and named connectors can be given to users", () => {
    for (const ok of ["memory_get", "http_fetch", "search_web", "mcp__gmail__search", "mcp__gmail__*", "mcp__my-crm__get_contact"]) expect(isUserContextTool(ok)).toBe(true);
    for (const no of ["bash", "read", "vault_get", "send_message", "search_*", "search_skills", "web_fetch", "mcp__*", "mcp__", "mcp____x", "browser_*", "*", "http_download", "agent_talk"]) expect(isUserContextTool(no)).toBe(false);
  });
});

describe("hardening", () => {
  it("task mode is off unless the instance turns it on", async () => {
    makeService({ taskMode: false });
    await expect(svc.create({ name: "T", agent: "helper", mode: "task" })).rejects.toMatchObject({ status: 400 });
    const e = await svc.create({ name: "T", agent: "helper" });
    await expect(svc.update(e.id, { mode: "task" })).rejects.toMatchObject({ status: 400 });
  });

  it("a disabled endpoint says so only to a caller with valid credentials", async () => {
    const { e, secret } = await endpointWithKey();
    await svc.update(e.id, { enabled: false });
    await expect(svc.authenticate(e.id, "pak_wrong")).rejects.toMatchObject({ status: 401 });
    await expect(svc.authenticate(e.id, secret)).rejects.toMatchObject({ status: 403 });
  });

  it("an Idempotency-Key never returns another conversation's run", async () => {
    const { e, secret } = await endpointWithKey();
    const k = (await svc.authenticate(e.id, secret)).caller;
    const a = (await svc.mintToken(k, { user: "alice", session: "s1" })).token;
    const b = (await svc.mintToken(k, { user: "alice", session: "s2" })).token;
    const ca = (await svc.authenticate(e.id, a)).caller;
    const cb = (await svc.authenticate(e.id, b)).caller;
    const r1 = await svc.startRun(e, ca, { message: "one" }, { idempotencyKey: "k" });
    await settle(e.id, r1.run.id);
    const r2 = await svc.startRun(e, cb, { message: "two" }, { idempotencyKey: "k" });
    expect(r2.replayed).toBe(false);
    expect(r2.run.session).toBe("s2");
  });

  it("messages to a task obey the key's budget and rate limits", async () => {
    const { e } = await endpointWithKey({ mode: "task" });
    const { secret, key } = svc.createKey(e.id, { name: "Budgeted", dailyUsd: 0.01 });
    const k = (await svc.authenticate(e.id, secret)).caller;
    const { run } = await svc.startRun(e, k, { message: "go", user: "u" });
    await vi.waitFor(() => expect(svc.getRunState(e.id, run.id)!.taskId).toBe("task-1"));
    fake.finishTask();
    await settle(e.id, run.id);
    expect(key.id).toBeTruthy();
    await expect(svc.message(k, run.id, "again")).rejects.toMatchObject({ status: 402 });
  });
});

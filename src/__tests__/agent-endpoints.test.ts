import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPatch, diff, LiveView, type LiveMessage } from "../endpoints/live.js";
import {
  EndpointError, EndpointService, parseJsonReply, publicRun, runContent, taskRunStatus, userMemoryScope,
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
}

function fakeRunner(o: FakeOpts = {}) {
  const replies = [...(o.replies ?? ["Hello there"])];
  const calls: { content: string; memoryScope: string; tools: string[]; sessionId: string; system?: string }[] = [];
  const sessions = new Map<string, string>();
  const erased: string[] = [];
  const deletedSessions: string[] = [];
  const deletedTasks: string[] = [];
  let taskWatcher: ((u: TaskUpdate) => void) | undefined;
  let taskStatus = "in_progress";
  const runner: EndpointRunner = {
    checkAgent: async (a) => (a === "helper" ? undefined : `no agent "${a}"`),
    connectorIds: async () => ["gmail"],
    createSession: async ({ scope }) => { const id = `s${sessions.size + 1}`; sessions.set(id, scope); return id; },
    deleteSession: async (id) => { deletedSessions.push(id); },
    turn: async (t, onEvent: (e: TurnEvent) => void) => {
      calls.push({ content: t.content, memoryScope: t.memoryScope, tools: t.tools, sessionId: t.sessionId, ...(t.system ? { system: t.system } : {}) });
      onEvent({ type: "turn", turnId: "turn-1" });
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
    startTask: async () => ({ taskId: "task-1" }),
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
    runner, calls, sessions, erased, deletedSessions, deletedTasks,
    finishTask: () => { taskStatus = "done"; taskWatcher?.({ type: "status", status: "done" }); },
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
    await expect(svc.create({ name: "x", agent: "helper", tools: ["bash"] })).rejects.toThrow(/not available to an app's users: bash/);
    await expect(svc.create({ name: "x", agent: "nobody" })).rejects.toThrow(/no agent "nobody"/);
    const e = await svc.create({ name: "x", agent: "helper", tools: ["memory_get", "search_*", "mcp__gmail__send"] });
    expect(e.tools).toEqual(["memory_get", "search_*", "mcp__gmail__send"]);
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
});

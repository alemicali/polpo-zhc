import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ApprovalRequest } from "@polpo-ai/core";
import { AutonomyService } from "../autonomy/service.js";
import { directAutonomy } from "../autonomy/bridge.js";
import { wrapToolsWithGate } from "../autonomy/gate.js";
import { autonomyRoutes } from "../server/routes/autonomy.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

/** A service over an in-memory approvals store; `answer` resolves the next request. */
async function setup(settings: Record<string, unknown> = {}, agentPolicy?: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), "polpo-autonomy-"));
  dirs.push(dir);
  const approvals = new Map<string, ApprovalRequest>();
  const listeners: Array<(e: { requestId: string; status: string; resolvedBy?: string }) => void> = [];
  let n = 0;
  const service = new AutonomyService({
    polpoDir: dir,
    settings: () => settings as never,
    agent: async (name) => (name === "ada" ? { name, ...(agentPolicy ? { autonomy: agentPolicy } : {}) } as never : undefined),
    teams: async () => [],
    requestApproval: async (opts) => {
      const r = { id: `apr_${++n}`, gateId: opts.gateId, gateName: opts.gateName, status: "pending", kind: opts.kind, origin: opts.origin, preview: opts.preview, payload: opts.payload, requestedAt: new Date().toISOString() } as unknown as ApprovalRequest;
      approvals.set(r.id, r);
      return r;
    },
    getApproval: async (id) => approvals.get(id),
    onApprovalResolved: (l) => { listeners.push(l); },
    pollMs: 20,
  });
  const resolve = (id: string, status: "approved" | "rejected", resolution?: ApprovalRequest["resolution"], note?: string) => {
    const r = approvals.get(id)!;
    Object.assign(r, { status, resolvedBy: "alessio", ...(resolution ? { resolution } : {}), ...(note ? { note } : {}) });
    for (const l of listeners) l({ requestId: id, status, resolvedBy: "alessio" });
  };
  return { service, approvals, resolve, dir };
}

function fakeTool(name: string, calls: unknown[]): AgentTool<any> {
  return {
    name, label: name, description: name, parameters: { type: "object", properties: {} } as never,
    execute: async (_id: string, params: unknown) => { calls.push(params); return { content: [{ type: "text" as const, text: `ran ${name}` }], details: {} }; },
  } as AgentTool<any>;
}

const textOf = (r: { content?: Array<{ type: string; text?: string }> }) => (r.content ?? []).map((c) => c.text ?? "").join("\n");

describe("autonomy gate", () => {
  it("keeps today's behaviour: a task runs side effects alone, a read always runs", async () => {
    const { service } = await setup();
    const calls: unknown[] = [];
    const [bash, read] = wrapToolsWithGate([fakeTool("bash", calls), fakeTool("read", calls)], {
      access: directAutonomy(service), agent: "ada", context: "task", origin: { taskId: "t1" }, waitMs: 0,
    });
    expect(textOf(await bash.execute("c1", { command: "ls" }))).toBe("ran bash");
    expect(textOf(await read.execute("c2", { path: "a" }))).toBe("ran read");
    expect(calls).toHaveLength(2);
  });

  it("deny refuses without running", async () => {
    const { service } = await setup({ autonomy: { rules: [{ id: "no-bash", match: { tools: ["bash"] }, decision: "deny", note: "No shell" }] } });
    const calls: unknown[] = [];
    const [bash] = wrapToolsWithGate([fakeTool("bash", calls)], { access: directAutonomy(service), agent: "ada", context: "task", origin: {} });
    const r = await bash.execute("c1", { command: "rm -rf /" });
    expect(textOf(r)).toMatch(/Not allowed: No shell/);
    expect(calls).toHaveLength(0);
  });

  it("ask waits for the person: pending, then the same call runs once approved", async () => {
    const { service, approvals, resolve } = await setup({}, { rules: [{ id: "ask-bash", match: { tools: ["bash"] }, decision: "ask" }] });
    const calls: unknown[] = [];
    const [bash] = wrapToolsWithGate([fakeTool("bash", calls)], { access: directAutonomy(service), agent: "ada", context: "task", origin: { taskId: "t1" }, waitMs: 0 });
    const first = await bash.execute("c1", { command: "ls" });
    expect(textOf(first)).toMatch(/Waiting for a person's approval \(request apr_1/);
    expect(calls).toHaveLength(0);
    const req = approvals.get("apr_1")!;
    expect(req).toMatchObject({ kind: "action", origin: { taskId: "t1", agent: "ada", context: "task" }, preview: { tool: "bash" } });
    resolve("apr_1", "approved", { answer: "once" });
    expect(textOf(await bash.execute("c2", { command: "ls" }))).toBe("ran bash");
    expect(approvals.size).toBe(1); // the same request, not a new one
  });

  it("edit runs the person's arguments; no refuses with the note", async () => {
    const { service, resolve } = await setup({}, { rules: [{ id: "ask-bash", match: { tools: ["bash"] }, decision: "ask" }] });
    const calls: unknown[] = [];
    const [bash] = wrapToolsWithGate([fakeTool("bash", calls)], { access: directAutonomy(service), agent: "ada", context: "task", origin: {}, waitMs: 2_000 });
    setTimeout(() => resolve("apr_1", "approved", { answer: "edit", editedArgs: { command: "ls -la" } }), 50);
    const r = await bash.execute("c1", { command: "ls" });
    expect(textOf(r)).toMatch(/edited the arguments/);
    expect(calls).toEqual([{ command: "ls -la" }]);
    setTimeout(() => resolve("apr_2", "rejected", undefined, "not now"), 50);
    expect(textOf(await bash.execute("c2", { command: "pwd" }))).toMatch(/The person said no \(alessio\): not now/);
    expect(calls).toHaveLength(1);
  });

  it("always: the agent does it alone from then on", async () => {
    const { service, resolve } = await setup({}, { rules: [{ id: "ask-bash", match: { tools: ["bash"] }, decision: "ask" }] });
    const calls: unknown[] = [];
    const [bash] = wrapToolsWithGate([fakeTool("bash", calls)], { access: directAutonomy(service), agent: "ada", context: "task", origin: {}, waitMs: 2_000 });
    setTimeout(() => resolve("apr_1", "approved", { answer: "always" }), 50);
    await bash.execute("c1", { command: "ls" });
    await new Promise((r) => setTimeout(r, 30));
    expect(service.alwaysRules("ada").map((r) => r.id)).toEqual(["always-apr_1"]);
    const d = await service.decide({ tool: "bash" }, { agent: "ada", context: "task", dryRun: true });
    expect(d.decision).toBe("auto");
    expect(service.removeAlways("ada", "always-apr_1")).toBe(true);
  });

  it("a connector tool set to ask is gated; one with its own approval is not asked twice", async () => {
    const { service, approvals } = await setup();
    const calls: unknown[] = [];
    const ask = Object.assign(fakeTool("mcp__crm__update_deal", calls), { autonomyMeta: { ask: true } });
    const own = Object.assign(fakeTool("mcp__hosted__drop_table", calls), { autonomyMeta: { requiresApproval: true } });
    const [a, o] = wrapToolsWithGate([ask, own], { access: directAutonomy(service), agent: "ada", context: "task", origin: {}, waitMs: 0 });
    expect(textOf(await a.execute("c1", {}))).toMatch(/Waiting/);
    expect(textOf(await o.execute("c2", {}))).toBe("ran mcp__hosted__drop_table");
    expect(approvals.size).toBe(1);
  });

  it("a chat message keeps the chat's own preview (no second approval)", async () => {
    const { service, approvals } = await setup();
    const calls: unknown[] = [];
    const [wa] = wrapToolsWithGate([fakeTool("whatsapp_send", calls)], { access: directAutonomy(service), agent: "ada", context: "chat", origin: { sessionId: "s1" } });
    expect(textOf(await wa.execute("c1", { to: "x", text: "hi" }))).toBe("ran whatsapp_send");
    expect(approvals.size).toBe(0);
  });

  it("logs decisions that are not plain reads", async () => {
    const { service } = await setup();
    await service.decide({ tool: "bash" }, { agent: "ada", context: "task", thread: { kind: "task", id: "t9" } });
    await service.decide({ tool: "read" }, { agent: "ada", context: "task" });
    const log = service.decisions({ agent: "ada" });
    expect(log.map((d) => d.tool)).toEqual(["bash"]);
    expect(service.decisions({ taskId: "t9" })).toHaveLength(1);
  });
});

describe("autonomy routes", () => {
  it("get, set, simulate and validate", async () => {
    const settings: { autonomy?: unknown } = {};
    const { service } = await setup(settings);
    let saved: unknown;
    const app = autonomyRoutes({
      service: () => service, settings: () => saved as never, saveSettings: async (p) => { saved = p; settings.autonomy = p; },
      agent: async (name) => (name === "ada" ? { name } as never : undefined), saveAgent: async () => {},
    });
    const get = await (await app.request("/")).json() as { data: { table: unknown[]; seeded: unknown[]; defaults: Record<string, string> } };
    expect(get.data.defaults).toMatchObject({ chat: "L2", task: "L3" });
    expect(get.data.seeded.length).toBeGreaterThan(0);
    const bad = await app.request("/", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ceiling: "L9" }) });
    expect(bad.status).toBe(400);
    const put = await app.request("/", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ceiling: "L1" }) });
    expect(put.status).toBe(200);
    expect(saved).toEqual({ ceiling: "L1" });
    const sim = await (await app.request("/simulate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool: "bash", context: "task" }) })).json() as { data: { decision: string; level: string } };
    expect(sim.data).toMatchObject({ level: "L1", decision: "ask" });
    expect((await app.request("/agents/nobody")).status).toBe(404);
  });
});

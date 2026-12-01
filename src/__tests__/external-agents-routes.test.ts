/**
 * The outside worker's REST API (/api/v1/external) end to end: a scoped key (polpo:external) can
 * list, claim, heartbeat, complete (outcomes inline as base64) and release, and nothing else; a key
 * without the scope is refused; the recorded run shows on the task and in the costs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";

const API_KEY = "full-api-key-for-tests";
const WORKER_KEY = "external-worker-key";
let tmpDir: string;
let app: Hono;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the orchestrator
let orchestrator: any;

beforeAll(async () => {
  process.env.POLPO_MCP_KEY = WORKER_KEY;
  process.env.POLPO_MCP_KEY_SCOPES = "polpo:external";
  tmpDir = await mkdtemp(join(tmpdir(), "polpo-external-routes-"));
  await mkdir(join(tmpDir, ".polpo"), { recursive: true });
  const agents = [{ name: "outside", role: "External worker", engine: "external", model: "claude-opus-4-5" }];
  await writeFile(join(tmpDir, ".polpo", "polpo.json"), JSON.stringify({ project: "ext", team: { name: "t", agents }, settings: { logLevel: "quiet" } }));
  const { Orchestrator } = await import("../core/orchestrator.js");
  const { SSEBridge } = await import("../server/sse-bridge.js");
  const { createApp } = await import("../server/app.js");
  orchestrator = new Orchestrator(tmpDir);
  await orchestrator.initInteractive("ext", { name: "t", agents });
  app = createApp(orchestrator, new SSEBridge(orchestrator), { workDir: tmpDir, apiKeys: [API_KEY] });
}, 30_000);

afterAll(async () => {
  delete process.env.POLPO_MCP_KEY;
  delete process.env.POLPO_MCP_KEY_SCOPES;
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

const call = (method: string, path: string, key: string | undefined, body?: unknown) => app.request(`/api/v1${path}`, {
  method,
  headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

describe("external agents' REST API", () => {
  it("needs a key; the worker's scoped key opens /external and nothing else", async () => {
    expect((await call("GET", "/external/tasks", undefined)).status).toBe(401);
    expect((await call("GET", "/external/tasks", "wrong")).status).toBe(401);
    expect((await call("GET", "/external/tasks", WORKER_KEY)).status).toBe(200);
    expect((await call("GET", "/external/tasks", API_KEY)).status).toBe(200);
    // the rest of the API stays closed to the worker's key
    expect((await call("GET", "/tasks", WORKER_KEY)).status).toBe(401);
    expect((await call("GET", "/tasks", API_KEY)).status).toBe(200);
  });

  it("a key without the polpo:external scope is refused (403)", async () => {
    process.env.POLPO_MCP_KEY_SCOPES = "polpo:read";
    try {
      const res = await call("GET", "/external/tasks", WORKER_KEY);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/polpo:external/);
    } finally {
      process.env.POLPO_MCP_KEY_SCOPES = "polpo:external";
    }
  });

  it("list → claim → heartbeat → complete: the run, the outcomes and the costs", async () => {
    const a = await orchestrator.addTask({ title: "Logo", description: "Draw the logo", assignTo: "outside", expectedOutcomes: [{ type: "file", label: "Logo" }] });
    const b = await orchestrator.addTask({ title: "Site", description: "Use the logo", assignTo: "outside", dependsOn: [a.id] });

    const agents = await (await call("GET", "/external/agents", WORKER_KEY)).json();
    expect(agents.data).toEqual([expect.objectContaining({ name: "outside", claimable: 1, waiting: 1, claimed: 0 })]);
    const list = await (await call("GET", "/external/tasks?agent=outside", WORKER_KEY)).json();
    expect(list.data.map((t: { id: string }) => t.id)).toEqual([a.id]);

    const claimRes = await call("POST", `/external/tasks/${a.id}/claim`, WORKER_KEY, { note: "on it" });
    expect(claimRes.status).toBe(200);
    const { claimId, task } = (await claimRes.json()).data;
    // no worker label given: the key's name
    expect(task.claim).toMatchObject({ claimId, worker: "POLPO_MCP_KEY" });
    expect((await call("POST", `/external/tasks/${a.id}/claim`, WORKER_KEY, { worker: "x" })).status).toBe(409);

    // the task as the dashboard sees it: in progress with the claim
    const full = await (await call("GET", `/tasks/${a.id}`, API_KEY)).json();
    expect(full.data).toMatchObject({ status: "in_progress", externalClaim: { claimId, worker: "POLPO_MCP_KEY" } });
    const slim = await (await call("GET", "/tasks?slim=true", API_KEY)).json();
    const rows = Array.isArray(slim.data) ? slim.data : slim.data.tasks;
    expect(rows.find((t: { id: string }) => t.id === a.id).externalClaim.claimId).toBe(claimId);

    expect((await call("POST", `/external/tasks/${a.id}/heartbeat`, WORKER_KEY, { claimId, note: "drawing" })).status).toBe(200);

    // a bad outcome is refused before anything is recorded
    const bad = await call("POST", `/external/tasks/${a.id}/complete`, WORKER_KEY, { claimId, status: "done", outcomes: [{ type: "file", label: "Logo", path: "/etc/passwd" }] });
    expect(bad.status).toBe(400);
    expect((await call("POST", `/external/tasks/${a.id}/complete`, WORKER_KEY, { claimId: "ext-nope", status: "done" })).status).toBe(409);

    const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
    const done = await call("POST", `/external/tasks/${a.id}/complete`, WORKER_KEY, {
      claimId, status: "done", result: "Logo drawn.",
      outcomes: [
        { type: "file", label: "Logo", filename: "logo.svg", mimeType: "image/svg+xml", contentBase64: Buffer.from(svg).toString("base64") },
        { type: "json", label: "Palette", data: { primary: "#123456" } },
      ],
      usage: { tokens: { input: 2000, output: 800, cacheRead: 10_000, cacheWrite: 0 }, model: "claude-opus-4-5", costUsd: 0, equivalentCostUsd: 0.9, note: "Max plan" },
    });
    expect(done.status).toBe(200);
    expect((await done.json()).data.run).toMatchObject({ engine: "external", status: "completed", cost: { harnessUsd: 0, equivalentUsd: 0.9, tokens: 2800 } });

    // assessed (no expectations) → done; the logo was stored in the task's output directory
    for (let i = 0; i < 50 && (await orchestrator.getStore().getTask(a.id)).status !== "done"; i++) await new Promise((r) => setTimeout(r, 20));
    const after = await (await call("GET", `/tasks/${a.id}`, API_KEY)).json();
    expect(after.data.status).toBe("done");
    expect(after.data.externalClaim).toBeUndefined();
    expect(after.data.cost).toMatchObject({ usd: 0, tokens: 2800, equivalentUsd: 0.9 });
    const logo = after.data.outcomes.find((o: { label: string }) => o.label === "Logo");
    expect(logo.path).toBe(join(tmpDir, ".polpo", "output", a.id, "logo.svg"));
    expect(existsSync(logo.path) && readFileSync(logo.path, "utf8")).toBe(svg);
    expect(after.data.outcomes.find((o: { label: string }) => o.label === "Palette").data).toEqual({ primary: "#123456" });

    // the dependent is claimable now
    const next = await (await call("GET", "/external/tasks", WORKER_KEY)).json();
    expect(next.data.map((t: { id: string }) => t.id)).toEqual([b.id]);

    // the costs: provider external, actual $0, equivalent $0.90
    const summary = await (await call("GET", "/costs/summary?range=today", API_KEY)).json();
    expect(summary.data.totals.externalWorkers).toMatchObject({ actualUsd: 0, equivalentUsd: 0.9, tokens: 2800, entries: 1 });
    const providers = await (await call("GET", "/costs/by-provider?range=today", API_KEY)).json();
    expect(providers.data.providers.map((p: { key: string }) => p.key)).toContain("external");

    // release the dependent's claim: claimable again
    const c2 = (await (await call("POST", `/external/tasks/${b.id}/claim`, WORKER_KEY, { worker: "script-1" })).json()).data;
    const rel = await call("POST", `/external/tasks/${b.id}/release`, WORKER_KEY, { claimId: c2.claimId, reason: "later" });
    expect(rel.status).toBe(200);
    expect((await rel.json()).data).toMatchObject({ state: "claimable" });
  });

  it("documents the routes in the OpenAPI spec", async () => {
    const spec = await (await app.request("/api/v1/openapi.json", { headers: { authorization: `Bearer ${API_KEY}` } })).json();
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining([
      "/api/v1/external/tasks", "/api/v1/external/tasks/{taskId}/claim", "/api/v1/external/tasks/{taskId}/complete", "/api/v1/external/tasks/{taskId}/release",
    ]));
  });
});

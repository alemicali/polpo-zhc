/**
 * REST: a killed task and an aborted mission's tasks are `cancelled` (not `failed`), with the
 * reason; `status=cancelled` lists them (slim rows carry `cancellation`), `status=failed` does not;
 * retry puts a cancelled task back to pending. Against the real app.
 */
import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";

let tmpDir: string;
let app: Hono;
const api = (path: string) => `/api/v1${path}`;
const jsonReq = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "polpo-cancel-api-"));
  await mkdir(join(tmpDir, ".polpo"), { recursive: true });
  await writeFile(join(tmpDir, ".polpo", "polpo.json"), JSON.stringify({ project: "cancel-api", team: { name: "t", agents: [{ name: "agent-1", role: "Test agent" }] }, settings: { logLevel: "quiet" } }));
  const { Orchestrator } = await import("../core/orchestrator.js");
  const { SSEBridge } = await import("../server/sse-bridge.js");
  const { createApp } = await import("../server/app.js");
  const orchestrator = new Orchestrator(tmpDir);
  await orchestrator.initInteractive("cancel-api", { name: "t", agents: [{ name: "agent-1", role: "Test agent" }] });
  const bridge = new SSEBridge(orchestrator);
  bridge.start();
  app = createApp(orchestrator, bridge);
}, 30_000);

afterAll(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

describe("Cancelled tasks API", () => {
  test("POST /tasks/:id/kill with a reason: cancelled, listed under status=cancelled (not failed), retried to pending", async () => {
    const created = await (await app.request(api("/tasks"), jsonReq("POST", { title: "Cancel me", description: "x", assignTo: "agent-1" }))).json();
    const taskId = created.data.id;

    const killed = await app.request(api(`/tasks/${taskId}/kill`), jsonReq("POST", { reason: "duplicate of another task" }));
    expect(killed.status).toBe(200);
    const task = (await (await app.request(api(`/tasks/${taskId}`))).json()).data;
    expect(task.status).toBe("cancelled");
    expect(task.cancellation).toMatchObject({ cause: "kill", reason: "duplicate of another task", from: "pending" });

    const cancelled = await (await app.request(api("/tasks?status=cancelled&slim=true"))).json();
    const row = (cancelled.data as Array<{ id: string; cancellation?: { reason?: string } }>).find((t) => t.id === taskId);
    expect(row?.cancellation?.reason).toBe("duplicate of another task");
    const failed = await (await app.request(api("/tasks?status=failed&slim=true"))).json();
    expect((failed.data as Array<{ id: string }>).some((t) => t.id === taskId)).toBe(false);

    const retried = await app.request(api(`/tasks/${taskId}/retry`), { method: "POST" });
    expect(retried.status).toBe(200);
    const after = (await (await app.request(api(`/tasks/${taskId}`))).json()).data;
    expect(after.status).toBe("pending");
    expect(after.retries).toBe(0);
    await app.request(api(`/tasks/${taskId}`), { method: "DELETE" });
  });

  test("PATCH status: cancelled is the real cancel (recorded), not a bare status write", async () => {
    const created = await (await app.request(api("/tasks"), jsonReq("POST", { title: "Patch cancel", description: "x", assignTo: "agent-1" }))).json();
    const taskId = created.data.id;
    const patched = await app.request(api(`/tasks/${taskId}`), jsonReq("PATCH", { status: "cancelled" }));
    expect(patched.status).toBe(200);
    const task = (await (await app.request(api(`/tasks/${taskId}`))).json()).data;
    expect(task).toMatchObject({ status: "cancelled", cancellation: { cause: "kill", from: "pending" } });
  });

  test("POST /missions/:id/abort with a reason: its tasks are cancelled, the mission too", async () => {
    const made = await app.request(api("/missions"), jsonReq("POST", {
      name: "Abort API · test",
      data: JSON.stringify({ tasks: [{ title: "A", description: "a", assignTo: "agent-1" }, { title: "B", description: "b", assignTo: "agent-1", dependsOn: ["A"] }] }),
    }));
    expect(made.status).toBeLessThan(300);
    const missionId = (await made.json()).data.id;
    expect((await app.request(api(`/missions/${missionId}/execute`), { method: "POST" })).status).toBe(200);

    const aborted = await app.request(api(`/missions/${missionId}/abort`), jsonReq("POST", { reason: "the client cancelled" }));
    expect(aborted.status).toBe(200);
    expect((await aborted.json()).data.aborted).toBe(2);

    const list = await (await app.request(api(`/tasks?missionId=${missionId}`))).json();
    const tasks = list.data as Array<{ status: string; cancellation?: { cause: string; reason?: string } }>;
    expect(tasks).toHaveLength(2);
    for (const t of tasks) {
      expect(t.status).toBe("cancelled");
      expect(t.cancellation).toMatchObject({ cause: "mission_abort", reason: "the client cancelled" });
    }
    const mission = (await (await app.request(api(`/missions/${missionId}`))).json()).data;
    expect(mission.status).toBe("cancelled");
  });
});

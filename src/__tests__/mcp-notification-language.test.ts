// One app per file keeps each under the server's 200 req/min limit.
/**
 * The language of the default notification texts (settings.notifications.language): set through
 * PATCH /config/settings and polpo_config_update, read back with polpo_config_get, applied by the
 * notification router; channels and rules stay as they are.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import type { Orchestrator as OrchestratorType } from "../core/orchestrator.js";

const PUBLIC = "https://polpo.example.com";
const DASHBOARD = "https://dash.example.com:5174";
const MCP_KEY = "mcp-key-for-notification-language";
let tmpDir: string;
let app: Hono;
let orchestrator: OrchestratorType;

beforeAll(async () => {
  process.env.POLPO_PUBLIC_URL = PUBLIC;
  process.env.POLPO_MCP_KEY = MCP_KEY;
  process.env.POLPO_DASHBOARD_URL = DASHBOARD;
  tmpDir = await mkdtemp(join(tmpdir(), "polpo-notif-lang-"));
  await mkdir(join(tmpDir, ".polpo"), { recursive: true });
  await writeFile(join(tmpDir, ".polpo", "polpo.json"), JSON.stringify({
    project: "notif-lang", team: { name: "t", agents: [{ name: "agent-1", role: "Test agent" }] }, settings: { logLevel: "quiet", notifications: { channels: { hook: { type: "webhook", url: "http://127.0.0.1:9/never" } }, rules: [{ id: "done", name: "Done", events: ["agent:finished"], channels: ["hook"] }] } },
  }));
  const { Orchestrator } = await import("../core/orchestrator.js");
  const { SSEBridge } = await import("../server/sse-bridge.js");
  const { createApp } = await import("../server/app.js");
  orchestrator = new Orchestrator(tmpDir);
  await orchestrator.initInteractive("notif-lang", { name: "t", agents: [{ name: "agent-1", role: "Test agent" }] });
  app = createApp(orchestrator, new SSEBridge(orchestrator), { workDir: tmpDir });
}, 30_000);

afterAll(async () => {
  delete process.env.POLPO_PUBLIC_URL;
  delete process.env.POLPO_MCP_KEY;
  delete process.env.POLPO_DASHBOARD_URL;
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

const request = (authorization: string, name: string, args: Record<string, unknown> = {}) => app.request("/mcp", {
  method: "POST",
  headers: { "x-forwarded-host": "polpo.example.com", "x-forwarded-proto": "https", "content-type": "application/json", accept: "application/json, text/event-stream", authorization },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool results are checked field by field
const tool = async (name: string, args: Record<string, unknown> = {}): Promise<any> => (await (await request(`Bearer ${MCP_KEY}`, name, args)).json()).result;
const text = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? "").join("");
const settingsFile = async () => (await (await app.request("/api/v1/config", { headers: { authorization: `Bearer ${MCP_KEY}` } })).json());

describe("notification language", () => {
  const patch = (body: unknown) => app.request("/api/v1/config/settings", {
    method: "PATCH", headers: { authorization: `Bearer ${MCP_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });

  it("is English by default, set and validated through PATCH /config/settings, channels and rules kept", async () => {
    expect(orchestrator.getNotificationRouter()?.getLanguage()).toBe("en");
    const get = await tool("polpo_config_get");
    expect(get.structuredContent.notificationLanguage).toBe("en");
    expect(text(get)).toContain("notification language: en (default)");

    expect((await patch({ notifications: { language: "fr" } })).status).toBe(400);
    expect((await patch({ notifications: { channels: {} } })).status).toBe(400);
    expect((await patch({ notifications: { language: "it" } })).status).toBe(200);
    const saved = (await settingsFile()).data.settings.notifications;
    expect(saved.language).toBe("it");
    expect(Object.keys(saved.channels)).toEqual(["hook"]);
    expect(saved.rules.map((r: { id: string }) => r.id)).toEqual(["done"]);
    expect(orchestrator.getNotificationRouter()?.getLanguage()).toBe("it");

    expect((await patch({ notifications: { language: null } })).status).toBe(200);
    expect((await settingsFile()).data.settings.notifications.language).toBeUndefined();
    expect(orchestrator.getNotificationRouter()?.getLanguage()).toBe("en");
  });

  it("is changed with polpo_config_update and read back with polpo_config_get", async () => {
    const r = await tool("polpo_config_update", { notification_language: "it" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.changed).toEqual(["notifications"]);
    expect(text(r)).toContain('notification language: "default" → "it"');
    expect(text(r)).not.toContain("127.0.0.1");
    expect((await tool("polpo_config_get")).structuredContent.notificationLanguage).toBe("it");
    expect(await tool("polpo_config_update", { notification_language: "de" })).toMatchObject({ isError: true });
    const reset = await tool("polpo_config_update", { notification_language: null });
    expect(reset.structuredContent.changed).toEqual(["notifications"]);
    expect((await tool("polpo_config_get")).structuredContent.notificationLanguage).toBe("en");
  });

  it("names the task behind an event's ids", async () => {
    const task = await orchestrator.addTask({ title: "Controlla la stampante", description: "x", assignTo: "agent-1" });
    expect(await orchestrator.notificationNames({ taskId: task.id, agentName: "agent-1", exitCode: 0, duration: 1 }))
      .toMatchObject({ taskTitle: "Controlla la stampante", agentName: "agent-1" });
    expect(await orchestrator.notificationNames({ taskId: "missing" })).toBeUndefined();
  });
});

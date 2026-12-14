/**
 * Native iOS push (APNs) on every surface but the dashboard: the MCP tools polpo_apns_status and
 * polpo_apns_test over the real routes (a fake APNs client, never Apple), the card (polpo_apns_show,
 * an MCP App that polpo_apns_test renders in too), their scopes, and Polpo's own chat tools
 * (channel_apns_status, channel_apns_test) through the bridge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { isDeadTokenResponse, type ApnsClient, type ApnsRequest, type ApnsResult } from "../notifications/apns/client.js";
import { apnsRoutes } from "../server/routes/apns.js";
import { expoPushRoutes } from "../server/routes/expo-push.js";
import { handleMcpRequest, toolScopeMatrix, type McpDeps } from "../server/mcp.js";
import { apnsStatusText } from "../server/mcp-server/mobile-push.js";
import { BRIDGED_TOOLS, bridgedReadOnly, bridgedTools, executeBridgedTool, setPolpoApi } from "../llm/polpo-mcp-bridge.js";
import { expectValidOutput } from "./helpers/mcp-output.js";

const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);
const KEY_PEM = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "polpo-mcp-apns-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); setPolpoApi(undefined); });

/** A fake APNs client: TOKEN_B is dead. */
function fakeClient() {
  const sent: ApnsRequest[] = [];
  const client = {
    config: { keyPem: KEY_PEM, keyId: "ABC123DEFG", teamId: "49RNJ77FL6", bundleId: "zhc.polpo.ios", expoBundleId: "zhc.polpo.sh" },
    send: vi.fn(async (req: ApnsRequest): Promise<ApnsResult> => {
      sent.push(req);
      const dead = req.token === TOKEN_B;
      return { token: req.token, status: dead ? 410 : 200, ok: !dead, dead: dead && isDeadTokenResponse(410, "Unregistered"), ...(dead ? { reason: "Unregistered" } : {}) };
    }),
  };
  return { client: client as unknown as ApnsClient, sent };
}

/** /api/v1/apns and /api/v1/expo-push as the server mounts them; `configured` gives the routes a client. */
function instance(configured: boolean) {
  const fake = fakeClient();
  const root = new Hono();
  root.route("/api/v1/apns", apnsRoutes({ polpoDir: () => dir, settings: () => undefined, ...(configured ? { client: () => fake.client } : {}) }));
  root.route("/api/v1/expo-push", expoPushRoutes(() => ({ polpoDir: dir })));
  const api: McpDeps["api"] = async (method, path, body) => {
    const res = await root.request(path, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };
  const deps: McpDeps = { api, version: "x", toolsets: ["channels"], principal: { kind: "oauth", actor: "test", scopes: ["polpo"] } };
  const rpc = async (method: string, params: Record<string, unknown> = {}) => (await (await handleMcpRequest(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), deps)).json()).result;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- results are checked field by field
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = await rpc("tools/call", { name, arguments: args });
    await expectValidOutput(deps, async () => (await rpc("tools/list")).tools, name, result);
    return result;
  };
  const register = (token: string, environment: "sandbox" | "production", deviceId: string) =>
    api("POST", "/api/v1/apns/register-token", { token, environment, deviceId });
  return { api, rpc, call, register, ...fake };
}
const text = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? "").join("\n");

describe("MCP: polpo_apns_status", () => {
  it("says what is missing when APNs is not configured, with the devices and Live Activities", async () => {
    const { call, register, api } = instance(false);
    await register(TOKEN_A, "sandbox", "d1");
    await api("POST", "/api/v1/apns/live-activity", { deviceId: "d1", kind: "update", taskId: "t1", activityId: "a1", token: "ab".repeat(40) });
    const r = await call("polpo_apns_status");
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      configured: false, bundle_id: "zhc.polpo.ios", expo_bundle_id: "zhc.polpo.sh",
      devices: { total: 1, active: 1, sandbox: 1, production: 0 },
      live_activities: { start: 0, update: 1, followed_tasks: 1 },
      expo_app: { total: 0, active: 0 },
    });
    expect(r.structuredContent.missing.length).toBeGreaterThan(0);
    expect(text(r)).toMatch(/APNs: not configured, missing APNS_/);
    expect(text(r)).toContain("docs/mobile-push.md");
  });

  it("formats a configured instance", () => {
    const t = apnsStatusText({
      configured: true, missing: [], bundleId: "zhc.polpo.ios", expoBundleId: "zhc.polpo.sh", keyId: "ABC123DEFG", teamId: "49RNJ77FL6",
      tokens: 3, active: 2, environments: { sandbox: 1, production: 2 }, liveActivities: { start: 1, update: 1, followedTasks: 1 },
    }, { tokens: 1, active: 1, expoSdkAvailable: false });
    expect(t).toContain("APNs: configured (key ABC123DEFG, team 49RNJ77FL6)");
    expect(t).toContain("Native iOS devices: 2 active of 3 (sandbox 1, production 2).");
    expect(t).toContain("1 running activity on 1 task, 1 push-to-start token.");
    expect(t).toContain("Expo SDK is not installed");
  });
});

describe("MCP: polpo_apns_test", () => {
  it("explains a server without the key", async () => {
    const r = await instance(false).call("polpo_apns_test");
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/APNs is not configured.*APNS_KEY_ID/s);
  });

  it("explains an instance with no device, then reports per device and prunes a dead token", async () => {
    const { call, register, sent } = instance(true);
    const none = await call("polpo_apns_test");
    expect(none.isError).toBe(true);
    expect(text(none)).toContain("registers itself");

    await register(TOKEN_A, "sandbox", "d1");
    await register(TOKEN_B, "production", "d2");
    const r = await call("polpo_apns_test", { title: "Ciao", event: "approval:requested", data: { requestId: "r1" } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ sent: 1, failed: 1, removed: 1 });
    expect(r.structuredContent.results).toHaveLength(2);
    expect(r.structuredContent.results.every((x: { token: string }) => x.token.includes("…"))).toBe(true);
    expect(text(r)).toMatch(/1 sent, 1 failed, 1 dead token removed/);
    expect(text(r)).toMatch(/d2 \(production, .*\): 410 Unregistered/);
    expect((sent[0]!.payload.aps as { alert: { title: string }; category?: string })).toMatchObject({ alert: { title: "Ciao" }, category: "approval" });

    const one = await call("polpo_apns_test", { device: TOKEN_A });
    expect(one.structuredContent).toMatchObject({ sent: 1, failed: 0, removed: 0 });
    expect(sent.at(-1)!.token).toBe(TOKEN_A);
  });

  it("rejects an event that is not an event name", async () => {
    const { call } = instance(true);
    const r = await call("polpo_apns_test", { event: "rm -rf" });
    expect(r.isError).toBe(true);
  });
});

describe("MCP: the APNs card (polpo_apns_show)", () => {
  it("returns the card for the UI and the status as text; the test tool renders in the same card", async () => {
    const { call, rpc, register } = instance(true);
    await register(TOKEN_A, "sandbox", "d1");
    await register(TOKEN_B, "production", "d2");
    const r = await call("polpo_apns_show");
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      kind: "apns", bundleId: "zhc.polpo.ios", expoBundleId: "zhc.polpo.sh",
      devices: { total: 2, active: 2, sandbox: 1, production: 1 }, expo: { total: 0, active: 0 },
    });
    expect(r.structuredContent.link).toContain("/config?section=channels");
    expect(text(r)).toContain("Native iOS devices: 2 active of 2 (sandbox 1, production 1).");

    const tools = (await rpc("tools/list")).tools as Array<{ name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } }>;
    const show = tools.find((t) => t.name === "polpo_apns_show")!;
    const test = tools.find((t) => t.name === "polpo_apns_test")!;
    expect(show._meta?.ui?.resourceUri).toBe("ui://polpo/apns-card.html");
    expect(test._meta?.ui?.resourceUri).toBe("ui://polpo/apns-card.html");
    expect(test._meta?.["ui/resourceUri"]).toBe("ui://polpo/apns-card.html");
    const resources = (await rpc("resources/list")).resources as Array<{ uri: string; mimeType: string }>;
    expect(resources).toContainEqual(expect.objectContaining({ uri: "ui://polpo/apns-card.html", mimeType: "text/html;profile=mcp-app" }));
    const html = (await rpc("resources/read", { uri: "ui://polpo/apns-card.html" })).contents[0].text as string;
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("polpo-apns-card");
  });

  it("says what is missing on a server without the key", async () => {
    const r = await instance(false).call("polpo_apns_show");
    expect(r.structuredContent).toMatchObject({ kind: "apns", configured: false, devices: { total: 0 } });
    expect(r.structuredContent.missing.length).toBeGreaterThan(0);
    expect(text(r)).toMatch(/APNs: not configured, missing APNS_/);
  });
});

describe("scopes and Polpo's chat tools", () => {
  it("status needs read, a test push needs messages", () => {
    const m = Object.fromEntries(toolScopeMatrix().map((t) => [t.name, t]));
    expect(m.polpo_apns_status).toMatchObject({ toolset: "channels", scope: "polpo:read", readOnly: true });
    expect(m.polpo_apns_test).toMatchObject({ toolset: "channels", scope: "polpo:messages", readOnly: false });
    expect(m.polpo_apns_show).toMatchObject({ toolset: "channels", scope: "polpo:read", readOnly: true });
  });

  it("Polpo runs the same tools in chat (channel_apns_status / channel_apns_test)", async () => {
    expect(BRIDGED_TOOLS).toEqual(expect.arrayContaining([
      { mcp: "polpo_apns_status", name: "channel_apns_status", group: "channels" },
      { mcp: "polpo_apns_test", name: "channel_apns_test", group: "channels" },
    ]));
    expect(bridgedReadOnly("channel_apns_status")).toBe(true);
    expect(bridgedReadOnly("channel_apns_test")).toBe(false);

    const { api, register } = instance(true);
    setPolpoApi(api);
    await register(TOKEN_A, "production", "d1");
    expect(await executeBridgedTool("channel_apns_status", {})).toMatch(/Native iOS devices: 1 active of 1 \(sandbox 0, production 1\)/);
    // tool names in texts are Polpo's own
    expect(bridgedTools().find((t) => t.name === "channel_apns_status")!.description).toContain("channel_apns_test");
    expect(await executeBridgedTool("channel_apns_test", { body: "Hello" })).toMatch(/^APNs test: 1 sent, 0 failed/);
  });
});

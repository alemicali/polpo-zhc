/**
 * Agent endpoints over MCP (src/server/mcp-server/endpoints.ts, endpoint-cards.ts) on the real
 * admin routes (/api/v1/endpoints) and service, with a fake runner: tools per scope, list / create /
 * get, a key's secret shown once (admin only) and never again, destructive actions behind
 * confirm: true, test runs, runs, users and their erasure, the endpoint card; and the same tools in
 * Polpo's chat (the bridge).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EndpointService, type EndpointRunner } from "../endpoints/service.js";
import { endpointAdminRoutes } from "../server/routes/endpoints.js";
import { handleMcpRequest, type McpDeps } from "../server/mcp.js";
import { endpointCardText, type EndpointDetailCard } from "../server/mcp-endpoint-card.js";
import { expectValidOutput } from "./helpers/mcp-output.js";

let dir: string;
let svc: EndpointService;
let api: McpDeps["api"];

function fakeRunner(): EndpointRunner {
  let n = 0;
  return {
    checkAgent: async (a) => (a === "helper" ? undefined : `no agent "${a}"`),
    connectorIds: async () => [],
    createSession: async () => `s${++n}`,
    deleteSession: async () => {},
    turn: async (_t, onEvent) => {
      onEvent({ type: "turn", turnId: "turn-1" });
      onEvent({ type: "text", delta: "Hello from helper" });
      return { text: "Hello from helper" };
    },
    abortTurn: async () => {},
    sessionCost: async () => 0.0012,
    eraseMemory: async () => {},
    startTask: async () => ({ taskId: "task-1" }),
    taskSnapshot: async () => ({ status: "in_progress", text: "", files: [], costUsd: 0 }),
    watchTask: () => () => {},
    cancelTask: async () => {},
    directTask: async () => {},
    deleteTask: async () => {},
    taskFile: async () => undefined,
  } as EndpointRunner;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "polpo-mcp-endpoints-"));
  const data = new Map<string, unknown>();
  const vault = {
    get: async (a: string, s: string) => data.get(`${a}|${s}`),
    set: async (a: string, s: string, e: unknown) => { data.set(`${a}|${s}`, e); },
    remove: async (a: string, s: string) => data.delete(`${a}|${s}`),
  } as never;
  const runner = fakeRunner();
  svc = new EndpointService({ polpoDir: () => dir, vault: () => vault, publicBase: () => "https://polpo.example.com", runner: () => runner, persistEveryMs: 1, publishEveryMs: 1 });
  const app = new Hono();
  app.route("/api/v1/endpoints", endpointAdminRoutes({ service: () => svc }));
  api = async (method, path, body) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, body: parsed, headers: res.headers };
  };
});

afterEach(() => {
  svc.close();
  rmSync(dir, { recursive: true, force: true });
});

const mcp = (scopes: string[]) => {
  const deps: McpDeps = { api, version: "x", toolsets: ["all"], principal: { kind: "oauth", actor: "ada@example.com via Claude", scopes } };
  const rpc = async (method: string, params: Record<string, unknown>) => (await (await handleMcpRequest(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), deps)).json()).result;
  const list = () => rpc("tools/list", {});
  return {
    list,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await rpc("tools/call", { name, arguments: args });
      await expectValidOutput(deps, async () => (await list()).tools, name, result);
      return result as { content: Array<{ text: string }>; structuredContent?: any; isError?: boolean };
    },
  };
};
const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join("\n");

describe("agent endpoint tools over MCP", () => {
  it("offers reads to read, changes to work, a key's secret (create, rotate) to admin only", async () => {
    const names = async (scopes: string[]) => ((await mcp(scopes).list()).tools as Array<{ name: string }>).map((t) => t.name).filter((n) => n.includes("endpoint"));
    expect((await names(["polpo:read"])).sort()).toEqual(["polpo_endpoint_get", "polpo_endpoint_run_get", "polpo_endpoint_runs", "polpo_endpoint_show", "polpo_endpoint_users", "polpo_endpoints_list"]);
    const work = await names(["polpo:work"]);
    expect(work).toEqual(expect.arrayContaining(["polpo_endpoint_create", "polpo_endpoint_update", "polpo_endpoint_delete", "polpo_endpoint_key_update", "polpo_endpoint_key_revoke",
      "polpo_endpoint_tokens_revoke", "polpo_endpoint_run_cancel", "polpo_endpoint_test", "polpo_endpoint_user_erase"]));
    expect(work).not.toContain("polpo_endpoint_key_create");
    expect(work).not.toContain("polpo_endpoint_key_rotate");
    expect(await names(["polpo:admin"])).toEqual(expect.arrayContaining(["polpo_endpoint_key_create", "polpo_endpoint_key_rotate"]));
    // the descriptions say what an endpoint is
    const tools = (await mcp(["polpo:admin"]).list()).tools as Array<{ name: string; description: string; annotations: Record<string, unknown> }>;
    const create = tools.find((t) => t.name === "polpo_endpoint_create")!;
    for (const s of ["POST {url}/runs", "Mode turn", "Mode task", "user context", "pak_", "put_"]) expect(create.description).toContain(s);
    for (const n of ["polpo_endpoint_delete", "polpo_endpoint_key_revoke", "polpo_endpoint_tokens_revoke", "polpo_endpoint_user_erase"]) {
      expect(tools.find((t) => t.name === n)!.annotations, n).toMatchObject({ destructiveHint: true });
    }
  });

  it("lists, creates, gets; a key's secret is shown once and never again; delete needs confirm", async () => {
    const work = mcp(["polpo:read", "polpo:work"]);
    const admin = mcp(["polpo:admin"]);
    expect(text(await work.call("polpo_endpoints_list"))).toMatch(/No agent endpoints yet/);

    const bad = await work.call("polpo_endpoint_create", { name: "Support", agent: "nobody" });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/no agent "nobody"/);

    const created = await work.call("polpo_endpoint_create", {
      name: "Support", agent: "helper", tools: ["memory_get", "search_web"], instructions: "Be brief.",
      limits: { sync_timeout_seconds: 30, max_steps: 5 }, allowed_origins: ["https://app.example.com"],
    });
    expect(created.isError, text(created)).toBeFalsy();
    const e = created.structuredContent.endpoint;
    expect(e).toMatchObject({ name: "Support", agent: "helper", mode: "turn", tools: ["memory_get", "search_web"], limits: { syncTimeoutSeconds: 30, maxSteps: 5 }, allowedOrigins: ["https://app.example.com"] });
    expect(text(created)).toContain(`POST https://polpo.example.com/a/${e.id}/runs`);
    expect(text(created)).toMatch(/no keys yet/);

    // a tool not safe for a user is refused, as the API refuses it
    const unsafe = await work.call("polpo_endpoint_update", { id: e.id, tools: ["run_command"] });
    expect(unsafe.isError).toBe(true);
    expect(text(unsafe)).toMatch(/not available to an app's users: run_command/);

    const listed = await work.call("polpo_endpoints_list");
    expect(text(listed)).toMatch(new RegExp(`Support \\[${e.id}\\] · agent helper · turn mode · runs · POST .* · no active key`));
    expect(listed.structuredContent.endpoints).toHaveLength(1);

    // the key: its secret in this answer only
    const key = await admin.call("polpo_endpoint_key_create", { id: e.id, name: "Acme website", daily_usd: 5 });
    const secret = key.structuredContent.secret as string;
    expect(secret).toMatch(/^pak_/);
    expect(text(key)).toContain(secret);
    expect(text(key)).toMatch(/shown only now/);
    expect(key.structuredContent.key).toMatchObject({ name: "Acme website", status: "active", budget: { dailyUsd: 5 } });
    expect(JSON.stringify(key.structuredContent.key)).not.toContain(secret);
    const keyId = key.structuredContent.key.id as string;

    const got = await work.call("polpo_endpoint_get", { id: e.id });
    expect(JSON.stringify(got)).not.toContain(secret);
    expect(text(got)).toMatch(/Acme website \[key_[0-9a-f]+\] pak_.{4}… active · budget \$5\.00\/day · never used/);
    expect(text(got)).toContain(`curl -X POST 'https://polpo.example.com/a/${e.id}/runs'`);
    // the key works on the public side: the service authenticates it
    await expect(svc.authenticate(e.id, secret)).resolves.toMatchObject({ caller: { keyId, kind: "key" } });

    // rotate: a new secret, the previous one still works for the overlap
    const rotated = await admin.call("polpo_endpoint_key_rotate", { id: e.id, key_id: keyId });
    expect(rotated.structuredContent.secret).toMatch(/^pak_/);
    expect(rotated.structuredContent.secret).not.toBe(secret);
    expect(text(rotated)).toMatch(/The previous one works until/);

    // revoke needs confirm
    const noRevoke = await work.call("polpo_endpoint_key_revoke", { id: e.id, key_id: keyId });
    expect(noRevoke.isError).toBe(true);
    expect(text(noRevoke)).toMatch(/confirm: true/);
    expect(svc.get(e.id)!.keys[0]!.status).toBe("active");
    expect((await work.call("polpo_endpoint_key_revoke", { id: e.id, key_id: keyId, confirm: true })).structuredContent.key.status).toBe("revoked");
    await expect(svc.authenticate(e.id, rotated.structuredContent.secret)).rejects.toThrow();

    // revoke every user token needs confirm
    expect(text(await work.call("polpo_endpoint_tokens_revoke", { id: e.id }))).toMatch(/confirm: true/);
    expect((await work.call("polpo_endpoint_tokens_revoke", { id: e.id, confirm: true })).structuredContent).toEqual({ revoked: true });

    // delete needs confirm
    const noDelete = await work.call("polpo_endpoint_delete", { id: e.id });
    expect(noDelete.isError).toBe(true);
    expect(text(noDelete)).toMatch(/Ask the person, then call again with confirm: true/);
    expect(svc.get(e.id)).toBeTruthy();
    expect((await work.call("polpo_endpoint_delete", { id: e.id, confirm: true })).structuredContent).toEqual({ deleted: true });
    expect(svc.get(e.id)).toBeUndefined();
    const gone = await work.call("polpo_endpoint_get", { id: e.id });
    expect(gone.isError).toBe(true);
    expect(text(gone)).toMatch(/polpo_endpoints_list/);
  });

  it("test runs, runs, users and erasing a user (confirm); the card shows URL, keys, stats and last runs", async () => {
    const work = mcp(["polpo:read", "polpo:work"]);
    const admin = mcp(["polpo:admin"]);
    const e = (await work.call("polpo_endpoint_create", { name: "Support", agent: "helper" })).structuredContent.endpoint;
    const keyRes = await admin.call("polpo_endpoint_key_create", { id: e.id, name: "Acme" });

    expect((await work.call("polpo_endpoint_test", { id: e.id })).isError).toBe(true);
    const tested = await work.call("polpo_endpoint_test", { id: e.id, message: "hi", user: "ada" });
    expect(tested.structuredContent.run).toMatchObject({ status: "completed", text: "Hello from helper", user: "ada", test: true });
    expect(text(tested)).toMatch(/reply: Hello from helper/);
    const runId = tested.structuredContent.run.id as string;

    const runs = await work.call("polpo_endpoint_runs", { id: e.id });
    expect(runs.structuredContent.runs.map((r: { id: string }) => r.id)).toEqual([runId]);
    expect(text(runs)).toMatch(/completed \(test\) · turn · user ada/);
    expect(text(await work.call("polpo_endpoint_runs", { id: e.id, status: ["failed"] }))).toBe("No runs.");
    const one = await work.call("polpo_endpoint_run_get", { id: e.id, run_id: runId });
    expect(text(one)).toMatch(/reply: Hello from helper/);
    expect((await work.call("polpo_endpoint_run_get", { id: e.id, run_id: "run_nope" })).isError).toBe(true);
    expect((await work.call("polpo_endpoint_run_cancel", { id: e.id, run_id: runId })).structuredContent.run.status).toBe("completed");

    const users = await work.call("polpo_endpoint_users", { id: e.id });
    expect(users.structuredContent.users).toEqual([expect.objectContaining({ user: "ada", keyId: "_dashboard", runs: 1 })]);
    const sessions = await work.call("polpo_endpoint_users", { id: e.id, user: "ada" });
    expect(sessions.structuredContent.sessions).toEqual([expect.objectContaining({ user: "ada", session: "default" })]);

    // the card: one endpoint, never a secret
    const card = await work.call("polpo_endpoint_show", { id: e.id });
    const c = card.structuredContent as EndpointDetailCard;
    expect(c.kind).toBe("endpoint");
    expect(c.endpoint).toMatchObject({ name: "Support", agent: "helper", mode: "turn", runsUrl: `https://polpo.example.com/a/${e.id}/runs`, activeKeys: 1 });
    expect(c.endpoint.keys).toEqual([expect.objectContaining({ name: "Acme", status: "active" })]);
    expect(c.runs.map((r) => r.id)).toEqual([runId]);
    expect(JSON.stringify(card)).not.toContain(keyRes.structuredContent.secret);
    expect(text(card)).toBe(endpointCardText(c));
    expect(text(card)).toContain(`POST https://polpo.example.com/a/${e.id}/runs`);
    const list = await work.call("polpo_endpoint_show", {});
    expect(list.structuredContent).toMatchObject({ kind: "endpoints", endpoints: [expect.objectContaining({ id: e.id, activeKeys: 1 })] });
    expect((await work.call("polpo_endpoint_show", { id: "nope" })).isError).toBe(true);

    // erase needs confirm
    const noErase = await work.call("polpo_endpoint_user_erase", { id: e.id, user: "ada", key_id: "_dashboard" });
    expect(noErase.isError).toBe(true);
    expect(text(noErase)).toMatch(/confirm: true/);
    expect(svc.users(e.id)).toHaveLength(1);
    const erased = await work.call("polpo_endpoint_user_erase", { id: e.id, user: "ada", key_id: "_dashboard", confirm: true });
    expect(erased.structuredContent).toEqual({ erased: true, runs: 1, sessions: 1 });
    expect(svc.users(e.id)).toEqual([]);
  });
});

describe("agent endpoint tools in Polpo's chat", () => {
  it("are bridged in the endpoints group, named as Polpo knows them; destructive ones need confirm", async () => {
    const { BRIDGED_TOOLS, executeBridgedTool, setPolpoApi } = await import("../llm/polpo-mcp-bridge.js");
    const ours = BRIDGED_TOOLS.filter((b) => b.mcp.startsWith("polpo_endpoint"));
    expect(ours).toHaveLength(17);
    expect(new Set(ours.map((b) => b.group))).toEqual(new Set(["endpoints"]));
    setPolpoApi(api);
    try {
      const created = await executeBridgedTool("endpoint_create", { name: "Support", agent: "helper" });
      expect(created).toMatch(/Created endpoint Support/);
      // tool names in texts are Polpo's
      expect(created).toMatch(/endpoint_key_create/);
      expect(created).not.toMatch(/polpo_endpoint/);
      const id = svc.list()[0]!.id;
      expect(await executeBridgedTool("endpoint_delete", { id })).toMatch(/^Error: .*confirm: true/);
      expect(svc.get(id)).toBeTruthy();
      const key = await executeBridgedTool("endpoint_key_create", { id, name: "Acme" });
      expect(key).toMatch(/Secret \(shown only now.*\): pak_/);
      expect(await executeBridgedTool("endpoint_delete", { id, confirm: true })).toMatch(/Deleted endpoint/);
      expect(svc.get(id)).toBeUndefined();
    } finally {
      setPolpoApi(undefined);
    }
  });
});

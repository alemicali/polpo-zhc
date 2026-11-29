/**
 * run_with_vault through OpenCode's tool relay. OpenCode's bridge serves host tools from an MCP
 * server in the VM that rebuilds each tool's schema as zod and posts the parsed input to the
 * bridge's tool relay; the relay only runs a call OpenCode itself authorized with the same input
 * (tool name + canonical JSON). A map field (env_from_vault: `{ VAR: "service.key" }`) came out
 * of the zod rebuild as `{}`: the inputs never matched and the relay answered 401 "unauthorized
 * tool relay request" (sitoinchat, agent kimi). These tests drive the bridge's own modules.
 */
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { asSchema } from "ai";
import { createRunWithVaultTool } from "../tools/system-tools.js";
import { openCodeToolSchema, toHarnessHostTools } from "../harness/host-tools.js";
import { buildTools } from "../harness/sdk.js";

/** The bridge sources shipped with @ai-sdk/harness-opencode (what runs in the VM). */
const bridgeDir = join(dirname(createRequire(import.meta.url).resolve("@ai-sdk/harness-opencode")), "..", "src", "bridge");
const bridge = async <T>(file: string): Promise<T> => import(pathToFileURL(join(bridgeDir, file)).href) as Promise<T>;

const dir = mkdtempSync(join(tmpdir(), "polpo-oc-relay-"));
const runWithVault = toHarnessHostTools([createRunWithVaultTool(dir, {} as any, dir)])[0]!;
/** What the model wrote, and what OpenCode's tool part shows (and authorizes). */
const modelInput = { command: "curl -s -H \"Authorization: Bearer $SITOINCHAT_API_KEY\" \"$SITOINCHAT_API_URL/v1/sites\"", env_from_vault: { SITOINCHAT_API_KEY: "sitoinchat-api.apiKey", SITOINCHAT_API_URL: "sitoinchat-api.apiUrl" } };

/** The schema the bridge receives for run_with_vault on this harness. */
async function bridgeSchema(harness: "opencode" | "claude-code"): Promise<Record<string, unknown>> {
  const tools = buildTools({ harness, tools: [runWithVault] }) as Record<string, any>;
  return (await asSchema(tools.run_with_vault.inputSchema).jsonSchema) as Record<string, unknown>;
}

/** One call through the bridge: MCP server (zod parse of the schema) → relay, authorized by OpenCode's event. */
async function relayStatus(schema: Record<string, unknown>): Promise<{ status: number; input: unknown; body: string }> {
  const { jsonSchemaToZodShape } = await bridge<any>("json-schema-to-zod.ts");
  const { z } = await import(pathToFileURL(createRequire(join(bridgeDir, "json-schema-to-zod.ts")).resolve("zod/v4")).href);
  const { startAuthorizedToolRelay } = await bridge<any>("tool-relay.ts");
  const { ToolRelayAuthorizer } = await bridge<any>("tool-relay-auth.ts");
  // the MCP SDK validates the arguments with z.object(shape) before the tool callback runs
  const input = z.object(jsonSchemaToZodShape(schema)).parse(modelInput);
  const relay = await startAuthorizedToolRelay({
    tools: [{ name: "run_with_vault" }],
    emit: () => {},
    requestToolResult: async () => ({ output: "ok" }),
    authorizer: new ToolRelayAuthorizer({ ttlMs: 300 }),
  });
  try {
    relay.authorizeToolCall({ toolName: "run_with_vault", input: modelInput });
    const res = await fetch(`http://127.0.0.1:${relay.port}/`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: "r1", toolName: "run_with_vault", input }),
    });
    return { status: res.status, input, body: await res.text() };
  } finally {
    relay.close();
  }
}

describe("OpenCode tool relay: run_with_vault", () => {
  it("reproduces the 401: with the schema unchanged the bridge drops env_from_vault's keys", async () => {
    const r = await relayStatus(await bridgeSchema("claude-code"));
    expect(r.input).toEqual({ command: modelInput.command, env_from_vault: {} });
    expect(r.status).toBe(401);
    expect(r.body).toContain("unauthorized tool relay request");
  });

  it("OpenCode's schema keeps the map: the relay accepts the call with the secrets' names intact", async () => {
    const r = await relayStatus(await bridgeSchema("opencode"));
    expect(r.input).toEqual(modelInput);
    expect(r.status).toBe(200);
  });

  it("openCodeToolSchema only untypes map fields (records), keeps described objects, arrays and the root", () => {
    const s = openCodeToolSchema({
      type: "object",
      properties: {
        env: { type: "object", description: "map", patternProperties: { "^(.*)$": { type: "string" } } },
        headers: { type: "object", additionalProperties: { type: "string" } },
        point: { type: "object", properties: { x: { type: "number" } } },
        list: { type: "array", items: { type: "object", additionalProperties: true } },
        name: { type: "string" },
      },
      required: ["env"],
      additionalProperties: false,
    }) as any;
    expect(s.type).toBe("object");
    expect(s.properties.env).toEqual({ description: "map", patternProperties: { "^(.*)$": { type: "string" } } });
    expect(s.properties.headers.type).toBeUndefined();
    expect(s.properties.point.type).toBe("object");
    expect(s.properties.list.items.type).toBeUndefined();
    expect(s.properties.name.type).toBe("string");
    expect(s.required).toEqual(["env"]);
  });
});

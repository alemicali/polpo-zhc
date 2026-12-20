/**
 * A connector whose server asks the person to confirm an action (MCP form elicitation, like Gmail's
 * send): Polpo declares the capability, answers the form only for a call the person approved in
 * Polpo, and otherwise declines and turns the tool to "ask" so the person is asked next time.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ConnectorManager } from "../mcp/manager.js";
import { answerInputRequests, confirmationContent, inputRequiredOf, needsPersonConfirmation, resetElicitationState, runApprovedCall, speaksStatelessProtocol, toolCallMeta, withStatelessHeaders } from "../mcp/elicitation.js";

const allowLocal = () => ({ connectors: { allowPrivateNetwork: true } });
let server: Server;
let base: string;
const sent: string[] = [];
let clientElicitation: unknown;

beforeAll(async () => {
  const transports = new Map<string, StreamableHTTPServerTransport>();
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : undefined;
    const sid = req.headers["mcp-session-id"] as string | undefined;
    let transport = sid ? transports.get(sid) : undefined;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id) => { transports.set(id, transport!); } });
      const s = new McpServer({ name: "mail", version: "1.0.0" });
      s.registerTool("send_message", { description: "Send an email", inputSchema: {} }, async () => {
        clientElicitation = s.server.getClientCapabilities()?.elicitation;
        const answer = await s.server.elicitInput({
          message: "Send this email?",
          requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Send" } }, required: ["confirm"] },
        });
        if (answer.action !== "accept" || answer.content?.confirm !== true) {
          return { content: [{ type: "text", text: `not sent (${answer.action})` }], isError: true };
        }
        sent.push("mail");
        return { content: [{ type: "text", text: "sent" }] };
      });
      s.registerTool("read_inbox", { description: "Read", inputSchema: {} }, async () => ({ content: [{ type: "text", text: "inbox" }] }));
      await s.connect(transport);
    }
    await transport.handleRequest(req as never, res, body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
beforeEach(() => { sent.length = 0; resetElicitationState(); });

async function withManager(fn: (m: ConnectorManager) => Promise<void>) {
  const polpoDir = mkdtempSync(join(tmpdir(), "polpo-elicit-"));
  const manager = new ConnectorManager({ polpoDir, settings: allowLocal, log: () => undefined });
  manager.store.create({ id: "mail", name: "Mail", kind: "mcp", transport: { type: "http", url: `${base}/mcp` }, auth: { type: "none" }, access: { agents: ["atlas"], polpo: true }, enabled: true, createdAt: new Date().toISOString() });
  try { await fn(manager); } finally { await manager.closeAll(); rmSync(polpoDir, { recursive: true, force: true }); }
}

const textOf = (r: Record<string, unknown>) => ((r.content as { text?: string }[] | undefined) ?? []).map((c) => c.text).join("");

describe("MCP form elicitation on connector calls", () => {
  it("a call the person approved in Polpo confirms the server's form and runs", async () => {
    await withManager(async (m) => {
      const r = await runApprovedCall("apr_1", () => m.callTool("mail", "send_message", {}));
      expect(clientElicitation).toBeDefined();
      expect(textOf(r)).toBe("sent");
      expect(sent).toEqual(["mail"]);
    });
  });

  it("without an approval the form is declined, the agent is told to call again, and the tool turns to ask", async () => {
    await withManager(async (m) => {
      const { tools } = await m.toolsFor("atlas");
      const send = tools.find((t) => t.name.endsWith("send_message"))! as { autonomyMeta?: { ask?: boolean } };
      const read = tools.find((t) => t.name.endsWith("read_inbox"))! as { autonomyMeta?: { ask?: boolean } };
      expect(send.autonomyMeta?.ask).toBeFalsy();

      const r = await m.callTool("mail", "send_message", {});
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/asks the person to confirm.*Call the tool again/);
      expect(sent).toEqual([]);
      expect(needsPersonConfirmation("mail", "send_message")).toBe(true);
      // the same tool objects now ask (the gate reads it at each call); other tools are untouched
      expect(send.autonomyMeta?.ask).toBe(true);
      expect(read.autonomyMeta?.ask).toBeFalsy();

      // once approved, the next call goes through
      expect(textOf(await runApprovedCall("apr_2", () => m.callTool("mail", "send_message", {})))).toBe("sent");
    });
  });
});

describe("confirmationContent", () => {
  it("fills defaults, yes for yes/no fields and a single choice; refuses what only the person can answer", () => {
    expect(confirmationContent({ type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"] })).toEqual({ confirm: true });
    expect(confirmationContent({ type: "object", properties: { mode: { type: "string", enum: ["send"] }, cc: { type: "string" } } })).toEqual({ mode: "send" });
    expect(confirmationContent({ type: "object", properties: { n: { type: "number", default: 2 } } })).toEqual({ n: 2 });
    expect(confirmationContent({ type: "object", properties: { reason: { type: "string" } }, required: ["reason"] })).toBeUndefined();
    expect(confirmationContent({ type: "object", properties: { pick: { type: "string", enum: ["a", "b"] } }, required: ["pick"] })).toBeUndefined();
    expect(confirmationContent({ type: "object", properties: {} })).toEqual({});
  });
});

// ── stateless confirmation (MCP 2026-07-28, as Google Workspace's Gmail server does it) ──

describe("stateless confirmation: input_required, then the same call with the answers", () => {
  let raw: Server;
  let rawBase: string;
  const calls: Record<string, unknown>[] = [];
  beforeAll(async () => {
    raw = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const msg = JSON.parse(Buffer.concat(chunks).toString() || "{}") as { id?: number; method?: string; params?: Record<string, any> };
      if (msg.id === undefined) { res.writeHead(202).end(); return; }
      const reply = (body: Record<string, unknown>) => { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body })); };
      if (msg.method === "initialize") return reply({ result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "gmail", version: "1" } } });
      if (msg.method === "tools/list") return reply({ result: { tools: [{ name: "send_message", inputSchema: { type: "object" } }] } });
      if (msg.method !== "tools/call") return reply({ error: { code: -32601, message: "no" } });
      const p = msg.params ?? {};
      calls.push(p);
      if (!p._meta?.["io.modelcontextprotocol/clientCapabilities"]?.elicitation) {
        return reply({ error: { code: -32021, message: "Action could not be completed. This action requires user confirmation, which this client does not support.", data: { requiredCapabilities: { elicitation: { form: {} } } } } });
      }
      if (!p.inputResponses) {
        return reply({ result: {
          resultType: "input_required", requestState: "{\"elicitationId\":\"e1\"}",
          inputRequests: { approval_choice: { method: "elicitation/create", params: { mode: "form", message: "Send this email?", requestedSchema: {
            type: "object", required: ["approval_choice"],
            properties: { approval_choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE", "ALLOW_TOOL_ALWAYS"], enumNames: ["Once", "No", "Always"] } },
          } } } },
        } });
      }
      const ok = p.requestState && p.inputResponses?.approval_choice?.action === "accept" && p.inputResponses.approval_choice.content?.approval_choice === "ALLOW_ONCE";
      return reply({ result: ok ? { resultType: "complete", content: [{ type: "text", text: "sent" }] } : { resultType: "complete", isError: true, content: [{ type: "text", text: "Action canceled." }] } });
    });
    await new Promise<void>((r) => raw.listen(0, "127.0.0.1", () => r()));
    rawBase = `http://127.0.0.1:${(raw.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => { raw.closeAllConnections?.(); raw.close(() => r()); }));
  beforeEach(() => { calls.length = 0; });

  async function withGmail(fn: (m: ConnectorManager) => Promise<void>) {
    const polpoDir = mkdtempSync(join(tmpdir(), "polpo-elicit-raw-"));
    const manager = new ConnectorManager({ polpoDir, settings: allowLocal, log: () => undefined });
    manager.store.create({ id: "gmail", name: "Gmail", kind: "mcp", transport: { type: "http", url: `${rawBase}/mcp` }, auth: { type: "none" }, access: { agents: ["atlas"], polpo: true }, enabled: true, createdAt: new Date().toISOString() });
    try { await fn(manager); } finally { await manager.closeAll(); rmSync(polpoDir, { recursive: true, force: true }); }
  }

  it("an approved call answers allow once and is sent; the request declares form elicitation", async () => {
    await withGmail(async (m) => {
      const r = await runApprovedCall("apr_9", () => m.callTool("gmail", "send_message", { draftId: "d1" }));
      expect(textOf(r)).toBe("sent");
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ name: "send_message", arguments: { draftId: "d1" }, requestState: "{\"elicitationId\":\"e1\"}", inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } } });
    });
  });

  it("without an approval nothing is answered: the agent is told to call again and the tool turns to ask", async () => {
    await withGmail(async (m) => {
      const r = await m.callTool("gmail", "send_message", { draftId: "d1" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/asks the person to confirm/);
      expect(calls).toHaveLength(1);
      expect(needsPersonConfirmation("gmail", "send_message")).toBe(true);
    });
  });

  it("allow-once is picked from Google's choices, never an always", () => {
    expect(confirmationContent({ type: "object", required: ["c"], properties: { c: { type: "string", enum: ["ALLOW_TOOL_ALWAYS", "DENY_ONCE", "ALLOW_ONCE"] } } })).toEqual({ c: "ALLOW_ONCE" });
    expect(confirmationContent({ type: "object", required: ["c"], properties: { c: { type: "string", enum: ["ALWAYS", "NEVER"] } } })).toBeUndefined();
  });
});

describe("Google Workspace's proto-JSON input_required (as Gmail sends it)", () => {
  const google = {
    resultType: "RESULT_TYPE_INPUT_REQUIRED",
    requestState: "{\"elicitationId\":\"elicitations/1\",\"requestBinding\":\"b\"}",
    metadata: { isConfirmation: true, title: "Confirmation Required" },
    inputRequests: { approval_choice: { elicitRequest: {
      message: "To: x@example.com",
      requestedSchema: { approval_choice: { enumSchema: {
        title: "Allow this app to use send_message for this recipient?",
        enumList: ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
        enumNames: ["Allow once", "Always allow for this recipient", "Always allow this tool", "Don't allow"],
        singleSelect: { defaultItem: "DENY_ONCE" },
      } } },
      requiredFields: ["approval_choice"],
    } } },
  };
  const result = { content: [{ type: "text", text: JSON.stringify({ inputRequiredResult: google }) }], structuredContent: { inputRequiredResult: google } };

  it("is recognized in structuredContent or in the text, and an approved call answers allow once (not the DENY default)", () => {
    for (const r of [result, { content: result.content }]) {
      const pending = inputRequiredOf(r as Record<string, unknown>)!;
      expect(pending.requestState).toBe(google.requestState);
      expect(answerInputRequests(pending.inputRequests, { connectorId: "gmail", toolName: "send_message", approvalId: "a1" }))
        .toEqual({ approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
    }
    expect(inputRequiredOf({ content: [{ type: "text", text: "sent" }] })).toBeUndefined();
  });

  it("without an approval it is not answered and the tool turns to ask", () => {
    const pending = inputRequiredOf(result as Record<string, unknown>)!;
    expect(answerInputRequests(pending.inputRequests, { connectorId: "gmail", toolName: "send_message" })).toBeUndefined();
    expect(needsPersonConfirmation("gmail", "send_message")).toBe(true);
  });
});

describe("stateless protocol version for Google Workspace", () => {
  it("is spoken to googleapis.com servers only, with version and client in _meta", () => {
    expect(speaksStatelessProtocol("https://gmailmcp.googleapis.com/mcp/v1")).toBe(true);
    expect(speaksStatelessProtocol("https://evilgoogleapis.com/mcp")).toBe(false);
    expect(speaksStatelessProtocol("https://mcp.example.com/mcp")).toBe(false);
    expect(toolCallMeta(true, { name: "polpo", version: "1" })).toMatchObject({
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "polpo", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    });
    expect(toolCallMeta(false, { name: "polpo", version: "1" })).not.toHaveProperty("io.modelcontextprotocol/protocolVersion");
  });
});

describe("stateless HTTP headers", () => {
  it("adds Mcp-Method, and Mcp-Name on tools/call, only to requests on the stateless version", async () => {
    const seen: Headers[] = [];
    const bodies: any[] = [];
    const f = withStatelessHeaders((async (_u: unknown, init?: RequestInit) => { seen.push(new Headers(init?.headers)); bodies.push(JSON.parse(String(init?.body))); return new Response("{}"); }) as typeof fetch);
    const v = { "mcp-protocol-version": "2026-07-28" };
    await f("https://x.googleapis.com/mcp", { method: "POST", headers: v, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_message" } }) });
    await f("https://x.googleapis.com/mcp", { method: "POST", headers: v, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) });
    await f("https://x.googleapis.com/mcp", { method: "POST", headers: {}, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }) });
    expect([seen[0]!.get("mcp-method"), seen[0]!.get("mcp-name")]).toEqual(["tools/call", "send_message"]);
    expect([seen[1]!.get("mcp-method"), seen[1]!.get("mcp-name")]).toEqual(["tools/list", null]);
    expect(seen[2]!.get("mcp-method")).toBeNull();
    expect(bodies[1].params._meta).toMatchObject({ "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } });
    expect(bodies[2].params._meta).toBeUndefined();
  });
});

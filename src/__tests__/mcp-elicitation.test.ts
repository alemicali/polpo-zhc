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
import { confirmationContent, needsPersonConfirmation, resetElicitationState, runApprovedCall } from "../mcp/elicitation.js";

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

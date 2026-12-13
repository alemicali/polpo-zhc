/**
 * Polpo's own tools on connectors (Gmail's download_attachment) and `$file:` arguments.
 */
import { describe, expect, it } from "vitest";
import type { ConnectorConfig } from "@polpo-ai/core";
import {
  connectorExtensions, expandFileArgs, findExtension, gmailAttachments, hasFileArgs, isGmailConnector, safeFileName, type ConnectorFiles,
} from "../mcp/extensions.js";
import { connectorsPromptSection } from "../mcp/runtime.js";

const gmail = { id: "gmail", name: "Gmail", catalogId: "gmail", enabled: true, transport: { type: "http", url: "https://gmailmcp.googleapis.com/mcp/v1" }, auth: { type: "oauth" }, access: { agents: ["pa"], polpo: true }, status: "connected", toolCount: 30 } as unknown as ConnectorConfig;

function memFiles(): ConnectorFiles & { saved: Map<string, Buffer> } {
  const saved = new Map<string, Buffer>();
  return {
    saved,
    async save(name, bytes) { const path = `/out/attachments/${name}`; saved.set(path, Buffer.from(bytes)); return path; },
    async read(path) { const b = saved.get(path); if (!b) throw new Error(`no ${path}`); return b; },
  };
}

const pdf = Buffer.from("%PDF-1.7 Vinted label");
const message = {
  id: "m1",
  payload: {
    mimeType: "multipart/mixed",
    parts: [
      { mimeType: "text/html", body: { size: 10, data: Buffer.from("<p>hi</p>").toString("base64url") } },
      { mimeType: "application/pdf", filename: "Vinted-Label-1.pdf", body: { attachmentId: "att-1", size: pdf.byteLength } },
      { mimeType: "multipart/related", parts: [{ mimeType: "image/png", filename: "logo.png", body: { attachmentId: "att-2", size: 4 } }] },
    ],
  },
};

function fakeGmail(opts: { expireFirst?: boolean } = {}) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  let first = true;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ url, auth });
    if (opts.expireFirst && first) { first = false; return new Response("{}", { status: 401 }); }
    if (url.endsWith("/messages/m1?format=full")) return Response.json(message);
    if (url.endsWith("/messages/m1/attachments/att-1")) return Response.json({ size: pdf.byteLength, data: pdf.toString("base64url") });
    if (url.endsWith("/messages/m1/attachments/att-2")) return Response.json({ size: 4, data: Buffer.from("png!").toString("base64url") });
    return Response.json({ error: { message: "Requested entity was not found." } }, { status: 404 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe("connector extensions", () => {
  it("adds download_attachment to Gmail connectors only", () => {
    expect(isGmailConnector(gmail)).toBe(true);
    expect(isGmailConnector({ ...gmail, catalogId: undefined } as ConnectorConfig)).toBe(true);
    expect(connectorExtensions(gmail).map((e) => e.tool.name)).toEqual(["download_attachment"]);
    expect(connectorExtensions({ ...gmail, id: "linear", catalogId: "linear", transport: { type: "http", url: "https://mcp.linear.app/mcp" } } as ConnectorConfig)).toEqual([]);
    expect(connectorExtensions({ ...gmail, auth: { type: "bearer" } } as ConnectorConfig)).toEqual([]);
  });

  it("lists a message's attachments in order, nested parts included", () => {
    expect(gmailAttachments(message.payload).map((a) => a.filename)).toEqual(["Vinted-Label-1.pdf", "logo.png"]);
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName("a<b>:c.pdf")).toBe("a_b__c.pdf");
    expect(safeFileName("")).toBe("attachment");
  });

  it("downloads the named attachment with the connector's token and saves it", async () => {
    const { calls, fetchFn } = fakeGmail();
    const files = memFiles();
    const ext = findExtension(gmail, "download_attachment")!;
    const result = await ext.run({ message_id: "m1", filename: "Vinted-Label-1.pdf" }, { accessToken: async () => "tok", files, fetch: fetchFn });
    expect(result.isError).toBeUndefined();
    expect(files.saved.get("/out/attachments/Vinted-Label-1.pdf")?.toString()).toBe(pdf.toString());
    expect(result.structuredContent).toMatchObject({ path: "/out/attachments/Vinted-Label-1.pdf", mimeType: "application/pdf", bytes: pdf.byteLength });
    expect(calls.every((c) => c.auth === "Bearer tok")).toBe(true);
  });

  it("asks which one when there are several, and refreshes the token once on 401", async () => {
    const files = memFiles();
    const ext = findExtension(gmail, "download_attachment")!;
    const several = await ext.run({ message_id: "m1" }, { accessToken: async () => "tok", files, fetch: fakeGmail().fetchFn });
    expect(several.isError).toBe(true);
    expect(JSON.stringify(several.content)).toContain("1. Vinted-Label-1.pdf");

    const { calls, fetchFn } = fakeGmail({ expireFirst: true });
    const refreshes: boolean[] = [];
    const byIndex = await ext.run({ message_id: "m1", attachment_index: 2 }, {
      accessToken: async (o) => { refreshes.push(!!o?.refresh); return o?.refresh ? "fresh" : "stale"; }, files, fetch: fetchFn,
    });
    expect(byIndex.isError).toBeUndefined();
    expect(refreshes).toEqual([false, true, false]);
    expect(calls[1]!.auth).toBe("Bearer fresh");
    expect(files.saved.get("/out/attachments/logo.png")?.toString()).toBe("png!");

    const bad = await ext.run({ message_id: "../x" }, { accessToken: async () => "tok", files, fetch: fetchFn });
    expect(bad.isError).toBe(true);
  });

  it("expands $file: strings anywhere in the arguments, and refuses them without file access", async () => {
    const files = memFiles();
    files.saved.set("/out/a.pdf", pdf);
    const args = { source: { data_base64: "$file:/out/a.pdf" }, list: ["x", "$file:/out/a.pdf"], n: 1 };
    expect(hasFileArgs(args)).toBe(true);
    expect(await expandFileArgs(args, files)).toEqual({ source: { data_base64: pdf.toString("base64") }, list: ["x", pdf.toString("base64")], n: 1 });
    expect(await expandFileArgs({ text: "plain" }, undefined)).toEqual({ text: "plain" });
    await expect(expandFileArgs(args, undefined)).rejects.toThrow(/no file access/);
  });

  it("tells the agent about attachments and $file in its prompt", () => {
    const prompt = connectorsPromptSection([gmail], "pa");
    expect(prompt).toContain("download_attachment");
    expect(prompt).toContain("$file:<path>");
  });
});

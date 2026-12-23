/**
 * Phase 3 (docs/autonomy.md §4): an action asked in a chat — one request per call (no duplicates
 * while waiting), the answer picked up by the agent's next call with the same arguments (edits
 * applied, used once), the chat continued with a short `[approval:<id>]` message; the approval and
 * connector-connect cards (MCP Apps) built from the requests.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalRequest } from "@polpo-ai/core";
import { AutonomyService, registerAutonomy, sameArgs } from "../autonomy/service.js";
import { gateChatCall } from "../autonomy/chat-gate.js";
import { approvalMessage, chatToContinue } from "../autonomy/chat-resume.js";
import { approvalCardText, buildApprovalCard } from "../server/mcp-approval-card.js";
import { connectorConnectCardText } from "../server/mcp-connector-connect-card.js";
import { pushExtras } from "../notifications/push-payload.js";

const dirs: string[] = [];
const unregister: Array<() => void> = [];
afterEach(async () => {
  for (const u of unregister.splice(0)) u();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(agentPolicy: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), "polpo-autonomy-chat-"));
  dirs.push(dir);
  const approvals = new Map<string, ApprovalRequest>();
  const listeners: Array<(e: { requestId: string; status: string; resolvedBy?: string }) => void> = [];
  let n = 0;
  const service = new AutonomyService({
    polpoDir: dir,
    settings: () => undefined,
    agent: async (name) => (name === "ada" ? { name, autonomy: agentPolicy } as never : undefined),
    teams: async () => [],
    requestApproval: async (opts) => {
      const r = { id: `apr_${++n}`, gateId: opts.gateId, gateName: opts.gateName, status: "pending", kind: opts.kind, origin: opts.origin, preview: opts.preview,
        decision: opts.decision, answers: opts.answers, payload: opts.payload, requestedAt: new Date(Date.now() + n).toISOString() } as unknown as ApprovalRequest;
      approvals.set(r.id, r);
      return r;
    },
    getApproval: async (id) => approvals.get(id),
    listApprovals: async () => [...approvals.values()],
    onApprovalResolved: (l) => { listeners.push(l); },
    pollMs: 20,
  });
  unregister.push(registerAutonomy(dir, service));
  const resolve = (id: string, status: "approved" | "rejected", resolution?: ApprovalRequest["resolution"], note?: string) => {
    const r = approvals.get(id)!;
    Object.assign(r, { status, resolvedBy: "alessio", resolvedAt: new Date().toISOString(), ...(resolution ? { resolution } : {}), ...(note ? { note } : {}) });
    for (const l of listeners) l({ requestId: id, status, resolvedBy: "alessio" });
  };
  return { dir, service, approvals, resolve };
}

const ASK_SEND = { rules: [{ id: "ask-send", match: { tools: ["gmail_send"] }, decision: "ask" }] };

describe("an action asked in a chat", () => {
  it("asks once, shows where (session + tool call), and waits without blocking the turn", async () => {
    const { dir, approvals } = await setup(ASK_SEND);
    const call = { agent: "ada", sessionId: "s1", toolCallId: "tc1", tool: "gmail_send", args: { to: "a@b.it", body: "ciao" } };
    const first = await gateChatCall(dir, call);
    expect(first.run).toBe(false);
    expect(first.run === false && first.text).toMatch(/shown to them as a card in this chat \(request apr_1\)/);
    expect(approvals.get("apr_1")?.origin).toMatchObject({ sessionId: "s1", toolCallId: "tc1", context: "chat", agent: "ada" });
    // the agent tries again before the person answered: the same request, not a second one
    const again = await gateChatCall(dir, { ...call, toolCallId: "tc2", args: { body: "ciao", to: "a@b.it" } });
    expect(again).toMatchObject({ run: false, approvalId: "apr_1" });
    expect(approvals.size).toBe(1);
  });

  it("approved with edits: the next call with the same arguments runs the person's version, once", async () => {
    const { dir, resolve, approvals } = await setup(ASK_SEND);
    const call = { agent: "ada", sessionId: "s1", tool: "gmail_send", args: { to: "a@b.it", body: "ciao" } };
    await gateChatCall(dir, call);
    resolve("apr_1", "approved", { answer: "edit", editedArgs: { to: "a@b.it", body: "Buongiorno" } });
    const next = await gateChatCall(dir, call);
    expect(next).toEqual({ run: true, args: { to: "a@b.it", body: "Buongiorno" }, approvalId: "apr_1" });
    // used: the same call asks again
    const third = await gateChatCall(dir, call);
    expect(third).toMatchObject({ run: false, approvalId: "apr_2" });
    expect(approvals.size).toBe(2);
  });

  it("approved, then called again with reworded arguments: the approved arguments run, once, no new request", async () => {
    const { dir, resolve, approvals } = await setup(ASK_SEND);
    const call = { agent: "ada", sessionId: "s1", tool: "gmail_send", args: { to: "a@b.it", body: "ciao" } };
    await gateChatCall(dir, call);
    resolve("apr_1", "approved", { answer: "once" });
    const reworded = await gateChatCall(dir, { ...call, args: { to: "a@b.it", body: "Ciao, ecco il file" } });
    expect(reworded).toEqual({ run: true, args: { to: "a@b.it", body: "ciao" }, approvalId: "apr_1" });
    expect(approvals.size).toBe(1);
    // used: the next one asks again
    expect(await gateChatCall(dir, { ...call, args: { to: "a@b.it", body: "altro" } })).toMatchObject({ run: false, approvalId: "apr_2" });
  });

  it("refused: the next call is told no (with the note), once; other arguments are a new request", async () => {
    const { dir, resolve } = await setup(ASK_SEND);
    const call = { agent: "ada", sessionId: "s1", tool: "gmail_send", args: { to: "a@b.it" } };
    await gateChatCall(dir, call);
    resolve("apr_1", "rejected", { answer: "no" }, "not now");
    const other = await gateChatCall(dir, { ...call, args: { to: "c@d.it" } });
    expect(other).toMatchObject({ run: false, approvalId: "apr_2" });
    const next = await gateChatCall(dir, call);
    expect(next.run === false && next.text).toMatch(/The person said no: not now/);
  });

  it("always: the tool runs alone from then on", async () => {
    const { dir, resolve, service } = await setup(ASK_SEND);
    const call = { agent: "ada", sessionId: "s1", tool: "gmail_send", args: { to: "a@b.it" } };
    await gateChatCall(dir, call);
    // the "always" rule is added when the service hears the answer
    resolve("apr_1", "approved", { answer: "always" });
    await new Promise((r) => setTimeout(r, 30));
    expect(service.alwaysRules("ada").map((r) => r.id)).toEqual(["always-apr_1"]);
    expect(await gateChatCall(dir, { ...call, args: { to: "x@y.it" } })).toEqual({ run: true });
  });

  it("sameArgs ignores key order", () => {
    expect(sameArgs({ a: 1, b: { c: 2, d: [1, 2] } }, { b: { d: [1, 2], c: 2 }, a: 1 })).toBe(true);
    expect(sameArgs({ a: 1 }, { a: 2 })).toBe(false);
  });
});

describe("the chat goes on after the answer", () => {
  it("continues chats and channel conversations, with a message the chat shows as a line", () => {
    expect(chatToContinue({ requestId: "r", status: "approved", kind: "action", origin: { sessionId: "s1", context: "chat" } })).toBe("s1");
    expect(chatToContinue({ requestId: "r", status: "approved", kind: "action", origin: { sessionId: "s1", context: "channel_peer" } })).toBe("s1");
    expect(chatToContinue({ requestId: "r", status: "approved", kind: "gate", origin: { sessionId: "s1" } })).toBeUndefined();
    expect(chatToContinue({ requestId: "r", status: "approved", kind: "action", origin: { taskId: "t1", context: "task" } })).toBeUndefined();
    expect(approvalMessage({ requestId: "apr_1", status: "approved", answer: "edit", tool: "gmail_send" }))
      .toBe("[approval:apr_1] The person approved with their changes gmail_send. Call gmail_send again now with the same arguments: it runs with their changes. Then go on.");
    expect(approvalMessage({ requestId: "apr_1", status: "rejected", tool: "gmail_send", note: "not now" })).toMatch(/^\[approval:apr_1\] Not approved: gmail_send\. The person said: "not now"\./);
  });

  it("push for an action asked in a chat carries the chat", () => {
    const p = pushExtras("approval:requested", { requestId: "apr_1", kind: "action", sessionId: "s 1" });
    expect(p.data).toMatchObject({ kind: "approval", approvalId: "apr_1", sessionId: "s 1", chat: "chat/s%201" });
  });
});

describe("cards (MCP Apps)", () => {
  it("the approval card lists an action with its preview, where it was asked and its answers", () => {
    const req = {
      id: "apr_1", gateId: "autonomy-action", gateName: "ada wants to use gmail_send", status: "pending", kind: "action", requestedAt: "2026-12-17T10:00:00.000Z",
      origin: { agent: "ada", sessionId: "s1", context: "chat" }, preview: { title: "ada wants to use gmail_send", tool: "gmail_send", args: { to: "a@b.it" }, fields: [{ label: "to", value: "a@b.it" }] },
      decision: { reason: "Agent rule ask-send: ask", source: "agent:ask-send" }, answers: ["once", "always", "edit", "no"], payload: null,
    } as unknown as ApprovalRequest;
    const card = buildApprovalCard({ requests: [req], single: false, key: { createdAt: 1, seq: 1 }, link: "https://x/approvals", linkFor: (p) => `https://x${p}` });
    expect(card.items[0]).toMatchObject({ kind: "action", agent: "ada", tool: "gmail_send", args: { to: "a@b.it" }, where: { kind: "chat", link: "https://x/chat?session=s1" } });
    const text = approvalCardText(card);
    expect(text).toContain("[apr_1] PENDING action: ada wants to use gmail_send (ada)");
    expect(text).toContain("answers: once, always, edit, revise, no (polpo_approval_resolve)");
    expect(approvalCardText({ ...card, items: [], total: 0 })).toMatch(/^Nothing is waiting/);
  });

  it("the connector-connect card says what to do", () => {
    const base = { kind: "connector-connect" as const, key: { createdAt: 1, seq: 1 }, generatedAt: "", id: "gmail", name: "Gmail" };
    expect(connectorConnectCardText({ ...base, state: "sign_in", authorizationUrl: "https://accounts.example/auth" })).toContain("https://accounts.example/auth");
    expect(connectorConnectCardText({ ...base, state: "connected", toolCount: 12 })).toBe("Gmail (gmail) is connected: 12 tools.");
  });
});


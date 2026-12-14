/**
 * Channels answered by an agent endpoint (gateway.endpoint): each person, or group, is one of the
 * endpoint's users (their own memory and conversation), the channel is the caller (its own key).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelGateway, type ChannelEndpointRunner } from "../notifications/channel-gateway.js";
import { EndpointService, userMemoryScope, type EndpointRunner } from "../endpoints/service.js";
import type { Orchestrator } from "../core/orchestrator.js";
import type { PeerStore } from "../core/peer-store.js";
import type { SessionStore } from "../core/session-store.js";
import type { ChannelGatewayConfig } from "../core/types.js";

// ── The endpoint service side ──

let dir: string;
let svc: EndpointService;
let turns: Array<{ content: unknown; memoryScope: string; sessionId: string }>;
let taskStatus: string;
let watcher: ((u: { type: "status"; status: string }) => void) | undefined;
const directed: string[] = [];

function runner(): EndpointRunner {
  let n = 0;
  return {
    checkAgent: async (a) => (a === "leo" ? undefined : `no agent "${a}"`),
    connectorIds: async () => [],
    createSession: async () => `s${++n}`,
    deleteSession: async () => {},
    turn: async (t) => { turns.push({ content: t.content, memoryScope: t.memoryScope, sessionId: t.sessionId }); return { text: `hi ${turns.length}` }; },
    abortTurn: async () => {},
    sessionCost: async () => 0,
    eraseMemory: async () => {},
    startTask: async () => ({ taskId: "task-1" }),
    taskSnapshot: async () => ({ status: taskStatus, text: taskStatus === "done" ? "the report" : "", files: taskStatus === "done" ? [{ id: "f1", name: "report.pdf" }] : [] }),
    watchTask: (_id, on) => { watcher = on as never; return () => { watcher = undefined; }; },
    cancelTask: async () => {},
    directTask: async (_id, text) => { directed.push(text); },
    deleteTask: async () => {},
    taskFile: async () => new Response("pdf"),
  } as EndpointRunner;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "polpo-channel-endpoint-"));
  turns = [];
  taskStatus = "in_progress";
  directed.length = 0;
  const r = runner();
  svc = new EndpointService({ polpoDir: () => dir, vault: () => undefined, publicBase: () => undefined, runner: () => r, persistEveryMs: 1, publishEveryMs: 1, taskMode: true });
});
afterEach(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

describe("EndpointService — channels as callers", () => {
  it("a channel gets its own key at its first message, without a secret, never valid as a bearer", async () => {
    const e = await svc.create({ name: "Leo", agent: "leo" });
    const a = svc.channelCaller(e.id, "wa-customers");
    const b = svc.channelCaller(e.id, "wa-customers");
    expect(a.caller.keyId).toBe(b.caller.keyId);
    const key = svc.get(e.id)!.keys.find((k) => k.id === a.caller.keyId)!;
    expect(key).toMatchObject({ channel: "wa-customers", status: "active", name: "Channel wa-customers" });
    expect(() => svc.rotateKey(e.id, key.id)).toThrow(/no secret/);
    await expect(svc.authenticate(e.id, "pak_")).rejects.toThrow(/credentials/);
    // revoked: the channel stays out, no new key is made
    svc.revokeKey(e.id, key.id);
    expect(() => svc.channelCaller(e.id, "wa-customers")).toThrow(/revoked/);
    expect(svc.get(e.id)!.keys.filter((k) => k.channel)).toHaveLength(1);
  });

  it("each person is a user of their own: memory scope and conversation apart", async () => {
    const e = await svc.create({ name: "Leo", agent: "leo" });
    const one = await svc.channelMessage(e.id, "wa", { user: "whatsapp-business:391", session: "default", message: "ciao" });
    const two = await svc.channelMessage(e.id, "wa", { user: "whatsapp-business:392", session: "default", message: "ciao" });
    expect(one.run.status).toBe("completed");
    expect(one.run.text).toBe("hi 1");
    expect(turns[0]!.memoryScope).toBe(userMemoryScope(e.id, one.caller.keyId, "whatsapp-business:391"));
    expect(turns[1]!.memoryScope).toBe(userMemoryScope(e.id, two.caller.keyId, "whatsapp-business:392"));
    expect(turns[0]!.memoryScope).not.toBe(turns[1]!.memoryScope);
    expect(turns[0]!.sessionId).not.toBe(turns[1]!.sessionId);
    // the same person continues their conversation
    await svc.channelMessage(e.id, "wa", { user: "whatsapp-business:391", session: "default", message: "e poi?" });
    expect(turns[2]!.sessionId).toBe(turns[0]!.sessionId);
  });

  it("a photo reaches the turn as content, next to the message", async () => {
    const e = await svc.create({ name: "Leo", agent: "leo" });
    await svc.channelMessage(e.id, "tg", { user: "telegram:7", session: "default", message: "cos'è?", media: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] });
    expect(turns[0]!.content).toEqual([{ type: "text", text: "cos'è?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }]);
  });

  it("task mode: accepted at once, a second message joins the running task, the result comes with its files", async () => {
    const e = await svc.create({ name: "Leo", agent: "leo", mode: "task" });
    const onStarted = vi.fn();
    const first = svc.channelMessage(e.id, "wa", { user: "whatsapp-business:391", session: "default", message: "fammi un report" }, onStarted);
    await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith("task"));
    await vi.waitFor(() => expect(watcher).toBeDefined());
    const steer = await svc.channelMessage(e.id, "wa", { user: "whatsapp-business:391", session: "default", message: "anche i costi" });
    expect(steer.steered).toBe(true);
    expect(directed).toEqual(["anche i costi"]);
    taskStatus = "done";
    watcher!({ type: "status", status: "done" });
    const done = await first;
    expect(done.run.status).toBe("completed");
    expect(done.run.text).toBe("the report");
    expect(done.run.files.map((f) => f.name)).toEqual(["report.pdf"]);
  });

  it("erasing a channel's user drops their conversation", async () => {
    const e = await svc.create({ name: "Leo", agent: "leo" });
    const { caller } = await svc.channelMessage(e.id, "wa", { user: "whatsapp-business:391", session: "default", message: "ciao" });
    expect(svc.users(e.id)).toHaveLength(1);
    await svc.eraseUser(caller, "whatsapp-business:391");
    expect(svc.users(e.id)).toHaveLength(0);
  });
});

// ── The gateway side ──

function peerStore(): PeerStore {
  const sessions = new Map<string, string>();
  return {
    upsertPeer: vi.fn(async () => ({})),
    updatePresence: vi.fn(),
    isAllowed: vi.fn(async () => true),
    getSessionId: vi.fn(async (k: string) => sessions.get(k)),
    setSessionId: vi.fn(async (k: string, v: string) => { sessions.set(k, v); }),
    clearSession: vi.fn(async (k: string) => { sessions.delete(k); }),
    resolveCanonicalId: vi.fn(async (id: string) => id),
  } as unknown as PeerStore;
}

function gatewayWith(endpointRunner: ChannelEndpointRunner | undefined, gw: Partial<ChannelGatewayConfig> = {}, customerMode = false) {
  const chatRunner = vi.fn();
  const orchestrator = {
    getAgents: vi.fn().mockResolvedValue([{ name: "leo", role: "Assistant" }]),
    getConfig: vi.fn().mockReturnValue({ project: "t", settings: {} }),
    getChannelChatRunner: vi.fn().mockReturnValue(chatRunner),
    getChannelEndpointRunner: vi.fn().mockReturnValue(endpointRunner),
  } as unknown as Orchestrator;
  const gateway = new ChannelGateway({
    orchestrator, peerStore: peerStore(), sessionStore: {} as SessionStore, key: "tg", customerMode,
    channelConfig: { type: "telegram", botToken: "x", chatId: "", gateway: { enableInbound: true, dmPolicy: "open", endpoint: "leo-ab12", ...gw } },
  });
  return { gateway, chatRunner };
}

const fakeEndpoint = (over: Partial<ChannelEndpointRunner> = {}) => ({
  run: vi.fn<ChannelEndpointRunner["run"]>().mockImplementation(async (r) => { r.onStarted?.("turn"); return { text: `answer for ${r.user}` }; }),
  erase: vi.fn<ChannelEndpointRunner["erase"]>().mockResolvedValue(undefined),
  label: vi.fn().mockReturnValue("leo"),
  ...over,
});

describe("ChannelGateway — answered by an endpoint", () => {
  it("a DM is a run of the endpoint for that person, never an agent turn", async () => {
    const ep = fakeEndpoint();
    const { gateway, chatRunner } = gatewayWith(ep);
    const reply = await gateway.handleMessage({ channel: "telegram", externalId: "7", chatId: "7", text: "ciao" });
    expect(reply).toBe("answer for telegram:7");
    expect(ep.run).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "leo-ab12", channel: "tg", user: "telegram:7", session: "default", message: "ciao" }));
    expect(chatRunner).not.toHaveBeenCalled();
  });

  it("each person is a user of their own (channel:id)", async () => {
    const ep = fakeEndpoint();
    const { gateway } = gatewayWith(ep, { groupReplies: "mentions" });
    await gateway.handleMessage({ channel: "telegram", externalId: "8", chatId: "8", text: "hey" });
    expect(ep.run.mock.calls[0]![0].user).toBe("telegram:8");
  });

  it("\"cancella i miei dati\" erases the person, in Italian", async () => {
    const ep = fakeEndpoint();
    const { gateway } = gatewayWith(ep);
    const reply = await gateway.handleMessage({ channel: "telegram", externalId: "7", chatId: "7", text: "Cancella i miei dati" });
    expect(ep.erase).toHaveBeenCalledWith({ endpoint: "leo-ab12", channel: "tg", user: "telegram:7" });
    expect(ep.run).not.toHaveBeenCalled();
    expect(reply).toMatch(/^Fatto/);
  });

  it("/new starts a new conversation with the endpoint", async () => {
    const ep = fakeEndpoint();
    const { gateway } = gatewayWith(ep);
    expect(await gateway.handleMessage({ channel: "telegram", externalId: "7", chatId: "7", text: "/new" })).toMatch(/new conversation with leo/);
    await gateway.handleMessage({ channel: "telegram", externalId: "7", chatId: "7", text: "ciao" });
    expect(ep.run.mock.calls[0]![0].session).toMatch(/^c[a-z0-9]+$/);
  });

  it("a task is acknowledged now; its result and files follow in the chat", async () => {
    let finish!: () => void;
    const ep = fakeEndpoint({
      run: vi.fn<ChannelEndpointRunner["run"]>().mockImplementation(async (r) => {
        r.onStarted?.("task");
        await new Promise<void>((res) => { finish = res; });
        return { text: "ecco il report", files: [{ path: "/tmp/r.pdf", filename: "r.pdf" }] };
      }),
    });
    const { gateway } = gatewayWith(ep, { endpointAck: "Ci lavoro!" });
    const late = vi.fn().mockResolvedValue(undefined);
    gateway.setLateReplyHandler(late);
    const reply = await gateway.handleMessage({ channel: "telegram", externalId: "7", chatId: "7", text: "fammi un report" });
    expect(reply).toBe("Ci lavoro!");
    finish();
    await vi.waitFor(() => expect(late).toHaveBeenCalledWith("7", { text: "ecco il report", files: [{ path: "/tmp/r.pdf", filename: "r.pdf" }] }, undefined));
  });

  it("customers get no error text when the endpoint fails (it is logged)", async () => {
    const ep = fakeEndpoint({ run: vi.fn<ChannelEndpointRunner["run"]>().mockRejectedValue(new Error("rate limited")) });
    const { gateway } = gatewayWith(ep, {}, true);
    expect(await gateway.handleMessage({ channel: "telegram", externalId: "7", chatId: "7", text: "ciao" })).toBeFalsy();
  });

  it("commands that switch interlocutor are refused: the channel is dedicated", async () => {
    const { gateway } = gatewayWith(fakeEndpoint());
    expect(await gateway.handleMessage({ channel: "telegram", externalId: "7", chatId: "7", text: "/polpo" })).toMatch(/dedicated to leo/);
  });
});

describe("WhatsApp Business: a customers' channel answered by an endpoint", () => {
  it("counts the endpoint as the channel's answerer, like an agent", async () => {
    const { waBizHasAnswerer } = await import("../notifications/whatsapp-business-service.js");
    expect(waBizHasAnswerer({ endpoint: "leo-1" })).toBe(true);
    expect(waBizHasAnswerer({ agent: "support" })).toBe(true);
    expect(waBizHasAnswerer({})).toBe(false);
    expect(waBizHasAnswerer(undefined)).toBe(false);
  });
});

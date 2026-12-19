import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelGateway, continueChannelSession, type ChannelChatRunner } from "../notifications/channel-gateway.js";
import { chatToContinue } from "../autonomy/chat-resume.js";
import type { PeerStore } from "../core/peer-store.js";
import type { SessionStore } from "../core/session-store.js";
import type { Orchestrator } from "../core/orchestrator.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function setup(polpoDir: string, runner: ChannelChatRunner) {
  const peerSessions = new Map<string, string>();
  const peerStore = {
    getPeer: vi.fn().mockResolvedValue(undefined),
    upsertPeer: vi.fn().mockImplementation(async (p) => ({ id: `${p.channel}:${p.externalId}`, ...p, firstSeenAt: "", lastSeenAt: "" })),
    isAllowed: vi.fn().mockResolvedValue(true),
    getSessionId: vi.fn().mockImplementation(async (k: string) => peerSessions.get(k)),
    setSessionId: vi.fn().mockImplementation(async (k: string, id: string) => { peerSessions.set(k, id); }),
    clearSession: vi.fn(),
    resolveCanonicalId: vi.fn().mockImplementation(async (id: string) => id),
    updatePresence: vi.fn(),
    getPendingPairing: vi.fn().mockResolvedValue(undefined),
  } as unknown as PeerStore;
  const sessions = new Map<string, { id: string; agent?: string; updatedAt: string }>();
  const sessionStore = {
    create: vi.fn().mockImplementation(async (_t: string, agent?: string) => {
      const id = `s${sessions.size + 1}`;
      sessions.set(id, { id, agent, updatedAt: new Date().toISOString() });
      return id;
    }),
    addMessage: vi.fn(),
    getMessages: vi.fn().mockResolvedValue([]),
    getRecentMessages: vi.fn().mockResolvedValue([]),
    getSession: vi.fn().mockImplementation(async (id: string) => sessions.get(id)),
    getLatestSession: vi.fn().mockResolvedValue(undefined),
  } as unknown as SessionStore;
  const orchestrator = {
    getPolpoDir: () => polpoDir,
    getStore: vi.fn().mockReturnValue({ getAllTasks: vi.fn().mockResolvedValue([]), getState: vi.fn().mockResolvedValue({ processes: [] }) }),
    getAgents: vi.fn().mockResolvedValue([{ name: "atlas", role: "Assistant" }]),
    getAllMissions: vi.fn().mockResolvedValue([]),
    getConfig: vi.fn().mockReturnValue({ project: "test", settings: {} }),
    getChannelChatRunner: vi.fn().mockReturnValue(runner),
    on: vi.fn(), off: vi.fn(),
  } as unknown as Orchestrator;
  const make = () => new ChannelGateway({
    orchestrator, peerStore, sessionStore, key: "atlas-bot",
    channelConfig: { type: "telegram", botToken: "fake", chatId: "", gateway: { enableInbound: true, dmPolicy: "open", agent: "atlas" } },
  });
  return { make, sessions };
}

describe("approval answered in a channel conversation", () => {
  it("goes on in the chat it came from and sends the agent's reply there", async () => {
    const polpoDir = mkdtempSync(join(tmpdir(), "polpo-approval-channel-"));
    dirs.push(polpoDir);
    const runner = vi.fn<ChannelChatRunner>().mockResolvedValue({ text: "first reply" });
    const { make, sessions } = setup(polpoDir, runner);
    const gateway = make();
    const late = vi.fn().mockResolvedValue(undefined);
    gateway.setLateReplyHandler(late);

    await gateway.handleMessage({ channel: "telegram", externalId: "7", chatId: "chat-7", displayName: "Alessio", text: "pay the invoice" });
    const [sessionId] = [...sessions.keys()];
    expect(sessionId).toBeDefined();

    runner.mockResolvedValueOnce({ text: "Paid: invoice 42." });
    const continued = await continueChannelSession(polpoDir, sessionId!, "[approval:ap1] Approved.");
    expect(continued).toBe(true);
    const call = runner.mock.calls.at(-1)![0];
    expect(call.agent).toBe("atlas");
    expect(call.sessionId).toBe(sessionId);
    expect(call.messages.at(-1)).toEqual({ role: "user", content: "[approval:ap1] Approved." });
    expect(late).toHaveBeenCalledWith("chat-7", { text: "Paid: invoice 42." }, undefined);
  });

  it("still knows the chat after a restart (a new gateway on the same instance)", async () => {
    const polpoDir = mkdtempSync(join(tmpdir(), "polpo-approval-channel-"));
    dirs.push(polpoDir);
    const runner = vi.fn<ChannelChatRunner>().mockResolvedValue({ text: "ok" });
    const { make, sessions } = setup(polpoDir, runner);
    await make().handleMessage({ channel: "telegram", externalId: "7", chatId: "chat-7", text: "hello" });
    const [sessionId] = [...sessions.keys()];

    const restarted = make();
    const late = vi.fn().mockResolvedValue(undefined);
    restarted.setLateReplyHandler(late);
    expect(await continueChannelSession(polpoDir, sessionId!, "[approval:ap2] Not approved.")).toBe(true);
    expect(late).toHaveBeenCalledWith("chat-7", { text: "ok" }, undefined);
  });

  it("leaves web chats and other instances to the web resume", async () => {
    const polpoDir = mkdtempSync(join(tmpdir(), "polpo-approval-channel-"));
    dirs.push(polpoDir);
    setup(polpoDir, vi.fn<ChannelChatRunner>()).make();
    expect(await continueChannelSession(polpoDir, "web-session", "x")).toBe(false);
    expect(await continueChannelSession(join(polpoDir, "other"), "s1", "x")).toBe(false);
  });

  it("channel conversations' approvals are continued, tasks' are not", () => {
    expect(chatToContinue({ requestId: "a", status: "approved", kind: "action", origin: { sessionId: "s1", context: "channel_peer" } } as any)).toBe("s1");
    expect(chatToContinue({ requestId: "a", status: "approved", kind: "action", origin: { sessionId: "s1", context: "task" } } as any)).toBeUndefined();
  });
});

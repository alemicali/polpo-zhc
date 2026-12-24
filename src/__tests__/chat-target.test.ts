import { describe, expect, it, vi } from "vitest";
import { describeToolCall, resolveAutonomy, type AutonomyInput } from "@polpo-ai/core/autonomy";
import { nowLine } from "@polpo-ai/core";
import { messagingGuide } from "../../packages/server/src/routes/completions.js";
import { chatTargetClassifier, withChatTargets, type ChatTargetDeps } from "../autonomy/chat-target.js";
import { withTarget } from "../autonomy/browser-net.js";

const chats: Record<string, { channel: string; chatId: string; name: string }> = {
  Alessio: { channel: "main", chatId: "1", name: "Alessio" },
  Grazia: { channel: "main", chatId: "2", name: "Grazia" },
  Famiglia: { channel: "main", chatId: "-100", name: "Famiglia" },
};
const deps = (extra: Partial<ChatTargetDeps> = {}): ChatTargetDeps => ({
  ownerChatIds: () => ["1"],
  resolve: async (to) => { const c = chats[to]; if (!c) throw new Error(`No chat called "${to}"`); return c; },
  ...extra,
});
/** The decision a chat takes for this call. */
const decide = async (tool: string, args: Record<string, unknown>, d = deps(), input: Partial<AutonomyInput> = {}) => {
  const target = await chatTargetClassifier(tool, d)(args);
  return resolveAutonomy({ tool, args, ...(target ? { effect: target.effect } : {}) }, { context: "chat", ...input });
};

describe("a Telegram message to somebody else asks first", () => {
  it("to another person or group it asks, for every tool that writes there", async () => {
    for (const [tool, to] of [["send_message", "Grazia"], ["send_message", "Famiglia"], ["telegram_send_media", "Grazia"], ["schedule_check", "Grazia"]] as const) {
      expect(await decide(tool, { to, text: "ciao" }), `${tool} ${to}`).toMatchObject({ decision: "ask", source: { ruleId: "seed-chat-telegram-others" } });
    }
  });
  it("to the owner, or to the chat the turn came from, it goes", async () => {
    expect((await decide("send_message", { to: "Alessio" })).decision).toBe("auto");
    expect((await decide("send_message", { text: "ciao" })).decision).toBe("auto");
    expect((await decide("telegram_send_media", { to: "Famiglia" }, deps({ origin: chats.Famiglia }))).decision).toBe("auto");
    expect((await decide("send_message", { to: "Grazia" }, deps({ origin: chats.Famiglia }))).decision).toBe("ask");
  });
  it("a check that reports here is planned without asking", async () => {
    expect((await decide("schedule_check", { cron: "0 9 * * *", instructions: "x" })).decision).toBe("auto");
    expect((await decide("schedule_check", { to: "Alessio", message: "x" })).decision).toBe("auto");
  });
  it("an unknown name is left to the tool, which refuses it", async () => {
    expect((await decide("send_message", { to: "Nessuno" })).decision).toBe("auto");
  });
  it("tasks, and an agent with a level or an own rule, keep their policy", async () => {
    expect((await decide("send_message", { to: "Grazia" }, deps(), { context: "task" })).decision).toBe("auto");
    expect((await decide("send_message", { to: "Grazia" }, deps(), { agent: { level: "L4" } })).decision).toBe("auto");
    expect((await decide("send_message", { to: "Grazia" }, deps(), { agent: { rules: [{ id: "ok", match: { tools: ["send_message"] }, decision: "auto" }] } })).decision).toBe("auto");
  });
  it("without a classifier send_message is taken as a message to somebody else", () => {
    expect(resolveAutonomy({ tool: "send_message" }, { context: "chat" }).decision).toBe("ask");
    expect(resolveAutonomy({ tool: "schedule_check" }, { context: "chat" }).decision).toBe("auto");
  });
  it("the card names the chat, and only the messaging tools get the classifier", async () => {
    const args = { to: "telegram:2", text: "ciao" };
    const target = await chatTargetClassifier("send_message", deps({ resolve: async () => chats.Grazia! }))(args);
    expect(describeToolCall("send_message", withTarget(args, target))).toBe("send a Telegram message to Grazia");
    const tools = withChatTargets([{ name: "send_message" }, { name: "bash" }, { name: "telegram_send_poll" }], deps()) as any[];
    expect(tools.map((t) => typeof t.autonomyClassify)).toEqual(["function", "undefined", "function"]);
  });
  it("a reflection that proposes its messages is not asked twice", async () => {
    const resolve = vi.fn();
    expect((await decide("send_message", { to: "Grazia" }, deps({ resolve, proposes: () => true }))).decision).toBe("auto");
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("the time and the tools, told to the agent", () => {
  it("nowLine is the exact local time", () => {
    expect(nowLine("Europe/Rome", new Date("2026-12-24T15:37:13Z"))).toBe("Thursday 2026-12-24 16:37 (Europe/Rome)");
    expect(nowLine("Not/AZone", new Date("2026-12-24T15:37:13Z"))).toBe("2026-12-24 15:37 (UTC)");
  });
  it("the guide only speaks of the tools the agent has", () => {
    expect(messagingGuide(new Set(["bash"]))).toBe("");
    const checks = messagingGuide(new Set(["schedule_check"]));
    expect(checks).toContain("in this chat");
    expect(checks).not.toMatch(/send_message|list_chats/);
    expect(messagingGuide(new Set(["send_message", "list_chats"]))).toContain("list_chats is only for picking");
  });
});

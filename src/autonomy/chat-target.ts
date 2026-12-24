/**
 * Who receives a Telegram message (docs/autonomy.md §4): the classifier the messaging tools carry in a
 * chat (send_message, schedule_check, telegram_*). To the chat the turn came from, or to the owner's own
 * chat (the chat a Telegram channel is set up with), it is the agent talking to its person: it goes. To
 * any other group or person it is a message to somebody else: the built-in rule
 * seed-chat-telegram-others asks first, with the chat's name on the card.
 */
import type { ConversationCheckTarget } from "@polpo-ai/core";
import type { ClassifiedTarget, ToolClassifier } from "./browser-net.js";

export interface ChatTargetDeps {
  /** The Telegram chat this turn came from; absent for web chats. */
  origin?: ConversationCheckTarget;
  /** The owner's own Telegram chats. */
  ownerChatIds: () => readonly string[];
  resolve: (to: string) => Promise<ConversationCheckTarget>;
  /** The turn already proposes instead of sending (a reflection of an agent that proposes): not asked twice. */
  proposes?: () => boolean;
}

const HERE = new Set(["", "here", "this chat", "this group"]);
const TO_SELF: ClassifiedTarget = { effect: { effect: "communicate", audience: "self" } };

export function chatTargetClassifier(tool: string, deps: ChatTargetDeps): ToolClassifier {
  return async (args) => {
    const to = typeof args.to === "string" ? args.to.trim() : "";
    // a check that reports here is planning, not a message
    const own = tool === "schedule_check" ? undefined : TO_SELF;
    if (HERE.has(to.toLowerCase()) || deps.proposes?.()) return own;
    let target: ConversationCheckTarget;
    try {
      target = await deps.resolve(to);
    } catch {
      return own; // unknown or ambiguous: the tool says so itself, nothing is sent
    }
    if (target.chatId === deps.origin?.chatId || deps.ownerChatIds().includes(target.chatId)) return own;
    return { effect: { effect: "communicate", reversible: "no", audience: "known" }, chat: target.name ?? to };
  };
}

/** The messaging tools of a turn, each with its classifier. */
export function withChatTargets<T extends { name: string }>(tools: readonly T[], deps: ChatTargetDeps): T[] {
  return tools.map((t) => (isChatMessagingTool(t.name) ? Object.assign(t, { autonomyClassify: chatTargetClassifier(t.name, deps) }) : t));
}

export const isChatMessagingTool = (name: string): boolean => name === "send_message" || name === "schedule_check" || name.startsWith("telegram_");

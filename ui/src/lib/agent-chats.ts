/** The chats of one agent, for its page: its threads only, latest first, matched by title. */
import type { ChatSession } from "@polpo-ai/react";

export function agentChatSessions(sessions: ChatSession[], agent: string, query: string): ChatSession[] {
  const q = query.trim().toLowerCase();
  return sessions
    .filter((s) => s.agent === agent && (!q || (s.title ?? "").toLowerCase().includes(q)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

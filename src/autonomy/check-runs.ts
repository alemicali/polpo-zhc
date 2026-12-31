import { checkRunsParent } from "@polpo-ai/core";

type Sessions = { getSession(id: string): Promise<{ scope?: string } | undefined | null> };

/**
 * The conversation a turn's approvals and intents belong to. A chat's scheduled checks run in a
 * session of their own (scope "check-runs:<chat>"): what the person approved in the chat holds
 * there too, and what a run asks is shown, and goes on, in the chat.
 */
export async function autonomySession(sessions: Sessions | undefined, sessionId: string | undefined): Promise<string | undefined> {
  if (!sessionId || !sessions) return sessionId;
  const session = await sessions.getSession(sessionId).catch(() => undefined);
  const chatId = checkRunsParent(session?.scope);
  // the chat was deleted: the run stands alone
  return chatId && await sessions.getSession(chatId).catch(() => undefined) ? chatId : sessionId;
}

/**
 * After a chat's approval is answered (docs/autonomy.md §4, "Pausing and resuming"): the chat goes
 * on by itself — the person does not type. The agent is told the answer in a short message marked
 * `[approval:<id>]` (the chat shows it as a line, not a bubble) and, if approved, calls the tool
 * again: the gate finds the answer (chat-gate.ts) and runs it with the person's edits.
 */
import type { ApprovalOrigin } from "@polpo-ai/core";
import { personNote } from "@polpo-ai/core/approval-revisions";

export const APPROVAL_MESSAGE_PREFIX = "[approval:";

export interface ResolvedChatApproval {
  requestId: string;
  status: "approved" | "rejected";
  kind?: string;
  answer?: string;
  origin?: ApprovalOrigin;
  tool?: string;
  note?: string;
  /** An intent's goal (kind "intent"), and its id. */
  goal?: string;
  intentId?: string;
}

const MAX_NOTE = 2000;

/** The chat to continue, or undefined (not a chat's action, or a channel/endpoint conversation). */
export function chatToContinue(e: ResolvedChatApproval): string | undefined {
  if ((e.kind !== "action" && e.kind !== "intent") || !e.origin?.sessionId) return undefined;
  // web and app chats, and channel conversations (WhatsApp, Telegram, Slack): the chat goes on there
  if (e.origin.context && e.origin.context !== "chat" && e.origin.context !== "channel_peer") return undefined;
  return e.origin.sessionId;
}

/** What the agent is told. */
export function approvalMessage(e: ResolvedChatApproval): string {
  const tool = e.tool ?? "the action";
  const head = `${APPROVAL_MESSAGE_PREFIX}${e.requestId}]`;
  const note = personNote(e.note)?.slice(0, MAX_NOTE);
  const said = note ? ` The person said: "${note}".` : "";
  const revise = e.status !== "approved" && e.answer === "revise";
  const replaces = e.intentId ? ` with replaces: ["${e.intentId}"]` : "";
  if (e.kind === "intent") {
    const goal = e.goal ? `"${e.goal.slice(0, 200)}"` : "your intent";
    return e.status === "approved"
      ? `${head} Intent approved: ${goal}${e.answer === "edit" ? " (with the person's changes: check them with intent_list)" : ""}. Go on with it now; the calls inside it run without asking.`
      : revise
        ? `${head} Changes requested on: ${goal}.${said} Nothing was approved. Change the plan as they say and propose it again now${replaces}: they see the new version and decide. If it is not clear what they want, ask one short question first.`
        : `${head} Intent not approved: ${goal}.${said} Do not do it. ${note ? `If what they said is how they want it instead, propose the changed plan${replaces}; otherwise drop it.` : "Ask them what they prefer."}`;
  }
  if (revise) return `${head} Changes requested on: ${tool}.${said} Nothing ran. Call ${tool} again now, changed as they say: they see the new version and decide. If it is not clear what they want, ask one short question first.`;
  if (e.status !== "approved") {
    return `${head} Not approved: ${tool}.${said} Do not do it another way; ${note ? `if what they said is how they want it instead, call ${tool} again changed like that (they decide again), otherwise go on without it.` : "go on without it or ask them what they prefer."}`;
  }
  const how = e.answer === "always" ? "approved (and allowed from now on)" : e.answer === "edit" ? "approved with their changes" : "approved";
  return `${head} The person ${how} ${tool}. Call ${tool} again now with the same arguments: it runs${e.answer === "edit" ? " with their changes" : ""}. Then go on.`;
}

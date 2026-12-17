/**
 * The autonomy gate in the chat loop (docs/autonomy.md §6.1): agent web chats and Polpo's chat run
 * tools through an executor, not the run toolset, so the same decision is taken here before the
 * executor runs. Messages to people keep the chat's preview (the person sends them).
 */
import type { AutonomyContext, ConnectorToolMeta } from "@polpo-ai/core/autonomy";
import { autonomyFor } from "./service.js";

export type ChatGateVerdict = { run: true } | { run: false; text: string };

export async function gateChatCall(polpoDir: string, o: {
  agent?: string; sessionId?: string; context?: AutonomyContext; tool: string; args: Record<string, unknown>;
  meta?: ConnectorToolMeta & { ask?: boolean }; toolCallId?: string;
}): Promise<ChatGateVerdict> {
  const service = autonomyFor(polpoDir);
  if (!service) return { run: true };
  const context = o.context ?? "chat";
  try {
    const result = await service.decide({ tool: o.tool, args: o.args }, {
      ...(o.agent ? { agent: o.agent } : {}), context,
      ...(o.sessionId ? { thread: { kind: "session" as const, id: o.sessionId } } : {}),
      ...(o.meta ? { meta: o.meta } : {}),
      ...(o.meta?.ask ? { connectorRules: [{ id: `connector-ask:${o.tool}`, match: { tools: [o.tool] }, decision: "ask" as const, note: "The connector is set to ask before this tool" }] } : {}),
    });
    if (result.decision === "deny") return { run: false, text: `Not allowed: ${result.reason}. Do not try another way to do the same thing; tell the person if it matters.` };
    if (result.decision !== "ask" || result.source.ruleId === "seed-chat-message-preview" || o.meta?.requiresApproval || o.tool === "browser_autofill") return { run: true };
    const outcome = await service.ask({ tool: o.tool, args: o.args }, result, {
      ...(o.agent ? { agent: o.agent } : {}),
      origin: { ...(o.sessionId ? { sessionId: o.sessionId } : {}), context, ...(o.toolCallId ? { toolCallId: o.toolCallId } : {}) },
      waitMs: 0,
    });
    if (outcome.status === "approved") return { run: true };
    if (outcome.status === "rejected") return { run: false, text: `The person said no${outcome.note ? `: ${outcome.note}` : "."}` };
    if (outcome.status === "error") return { run: false, text: `This needs the person's approval, but it could not be asked: ${outcome.error}` };
    return { run: false, text: `This needs the person's approval (${result.reason}): request ${outcome.approvalId} is waiting in their Approvals. Tell them what you want to do and why; do not try another way.` };
  } catch {
    return { run: true };
  }
}

/**
 * The autonomy gate in the chat loop (docs/autonomy.md §6.1): agent web chats and Polpo's chat run
 * tools through an executor, not the run toolset, so the same decision is taken here before the
 * executor runs. Messages to people keep the chat's preview (the person sends them).
 *
 * A chat turn does not wait for the person: the request is shown as a card in the chat (origin
 * sessionId + toolCallId) and the turn goes on. When the person answers, the chat continues by
 * itself (chat-resume.ts) and the agent's next call with the same arguments picks the answer up:
 * approved runs (with the person's edits), refused is refused — once. A next call of the same tool
 * with reworded arguments runs the approved arguments, so a reworded call does not ask again.
 */
import type { AutonomyContext, ConnectorToolMeta } from "@polpo-ai/core/autonomy";
import { askedForChanges } from "@polpo-ai/core/approval-revisions";
import { autonomyFor, refusalText } from "./service.js";
import { classify, preSubmitCheck, withTarget, withoutTarget, type ToolClassifier } from "./browser-net.js";

export type ChatGateVerdict =
  | { run: true; args?: Record<string, unknown>; approvalId?: string }
  | { run: false; text: string; approvalId?: string };

const waitingText = (reason: string, approvalId: string) =>
  `This needs the person's approval (${reason}). It is shown to them as a card in this chat (request ${approvalId}). `
  + "Tell them in one short sentence what you want to do and why, then stop and wait: do not try another way. "
  + "When they answer, the chat continues by itself and you are told; call the tool again then with the same arguments.";

export async function gateChatCall(polpoDir: string, o: {
  agent?: string; sessionId?: string; context?: AutonomyContext; tool: string; args: Record<string, unknown>;
  meta?: ConnectorToolMeta & { ask?: boolean }; toolCallId?: string;
  /** The tool's classifier (browser clicks, §6.4). */
  classifier?: ToolClassifier;
}): Promise<ChatGateVerdict> {
  const service = autonomyFor(polpoDir);
  if (!service) return { run: true };
  const context = o.context ?? "chat";
  try {
    const target = await classify(o.classifier, o.args);
    const args = withTarget(o.args, target);
    const result = await service.decide({ tool: o.tool, args, ...(target ? { effect: target.effect } : {}), ...(target?.domain ? { domain: target.domain } : {}) }, {
      ...(o.agent ? { agent: o.agent } : {}), context,
      ...(o.sessionId ? { thread: { kind: "session" as const, id: o.sessionId } } : {}),
      ...(o.meta ? { meta: o.meta } : {}),
      ...(o.meta?.ask ? { connectorRules: [{ id: `connector-ask:${o.tool}`, match: { tools: [o.tool] }, decision: "ask" as const, note: "The connector is set to ask before this tool" }] } : {}),
    });
    if (result.decision === "deny") return { run: false, text: `Not allowed: ${result.reason}. Do not try another way to do the same thing; tell the person if it matters.` };
    if (result.decision !== "ask" || result.source.ruleId === "seed-chat-message-preview" || o.meta?.requiresApproval || o.tool === "browser_autofill") {
      const mismatch = await preSubmitCheck(result, target);
      return mismatch ? { run: false, text: mismatch } : { run: true, ...(result.approvalId ? { approvalId: result.approvalId } : {}) };
    }

    // the same call was already asked in this chat: its answer (once), or still waiting
    if (o.sessionId) {
      const earlier = await service.findChatRequest(o.sessionId, o.tool, args);
      if (earlier?.status === "pending") return { run: false, text: waitingText(result.reason, earlier.id), approvalId: earlier.id };
      if (earlier?.status === "approved") {
        service.consume(earlier.id);
        const edited = earlier.resolution?.answer === "edit" && earlier.resolution.editedArgs && typeof earlier.resolution.editedArgs === "object"
          ? withoutTarget(earlier.resolution.editedArgs as Record<string, unknown>) : undefined;
        return { run: true, ...(edited ? { args: edited } : {}), approvalId: earlier.id };
      }
      if (earlier?.status === "rejected") {
        service.consume(earlier.id);
        return { run: false, text: refusalText({ ...(earlier.note ? { note: earlier.note } : {}), ...(askedForChanges(earlier) ? { revise: true } : {}) }, o.tool), approvalId: earlier.id };
      }
      // approved, but the agent reworded the arguments when it called again: run what was approved
      if (!earlier) {
        const approved = await service.findApprovedChatRequest(o.sessionId, o.tool);
        const approvedArgs = approved && (approved.resolution?.answer === "edit" && approved.resolution.editedArgs && typeof approved.resolution.editedArgs === "object"
          ? approved.resolution.editedArgs : approved.preview?.args);
        if (approved && approvedArgs && typeof approvedArgs === "object") {
          service.consume(approved.id);
          return { run: true, args: withoutTarget(approvedArgs as Record<string, unknown>), approvalId: approved.id };
        }
      }
    }

    const outcome = await service.ask({ tool: o.tool, args }, result, {
      ...(o.agent ? { agent: o.agent } : {}),
      origin: { ...(o.sessionId ? { sessionId: o.sessionId } : {}), context, ...(o.toolCallId ? { toolCallId: o.toolCallId } : {}) },
      waitMs: 0,
    });
    if (outcome.status === "approved") {
      service.consume(outcome.approvalId);
      return { run: true, ...(outcome.answer === "edit" && outcome.editedArgs && typeof outcome.editedArgs === "object" ? { args: withoutTarget(outcome.editedArgs as Record<string, unknown>) } : {}), approvalId: outcome.approvalId };
    }
    if (outcome.status === "rejected") {
      service.consume(outcome.approvalId);
      return { run: false, text: refusalText({ ...(outcome.note ? { note: outcome.note } : {}), ...(outcome.revise ? { revise: true } : {}) }, o.tool), approvalId: outcome.approvalId };
    }
    if (outcome.status === "error") return { run: false, text: `This needs the person's approval, but it could not be asked: ${outcome.error}` };
    if (!o.sessionId) return { run: false, text: `This needs the person's approval (${result.reason}): request ${outcome.approvalId} is waiting in their Approvals. Tell them what you want to do and why; do not try another way.`, approvalId: outcome.approvalId };
    return { run: false, text: waitingText(result.reason, outcome.approvalId), approvalId: outcome.approvalId };
  } catch {
    return { run: true };
  }
}

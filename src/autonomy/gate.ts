/**
 * The autonomy gate around an agent's tools (docs/autonomy.md §6.1): every call is decided before
 * it runs. auto and notify run; deny refuses with the reason; ask creates an approval (kind
 * "action", with where it comes from and a preview) and waits for the person, then runs the call
 * (with the person's edits) or reports the refusal. A call still waiting when the wait ends tells
 * the agent so; calling it again with the same arguments picks up the same request.
 *
 * Tools with their own approval flow keep it: hosted MCP tools that need approval (they queue the
 * call), card payments (their approval rule). The gate does not ask twice for them.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AutonomyCall, AutonomyContext, AutonomyResult, AutonomyRule, ConnectorToolMeta } from "@polpo-ai/core/autonomy";
import type { ApprovalOrigin } from "@polpo-ai/core";
import type { AskOutcome, DecideOptions, DecideResult } from "./service.js";
import { classifierOf, classify, preSubmitCheck, withTarget, withoutTarget } from "./browser-net.js";

export interface GateAccess {
  decide(call: AutonomyCall, o: DecideOptions): Promise<DecideResult>;
  ask(call: AutonomyCall, result: AutonomyResult, o: { agent?: string; origin: ApprovalOrigin; waitMs?: number }): Promise<AskOutcome>;
  /** An earlier request of this run (asked again with the same arguments). */
  settle(approvalId: string, waitMs: number): Promise<AskOutcome>;
  /** The agent's intent tools (intent_propose, intent_update, intent_list). */
  intent?(name: string, args: Record<string, unknown>, toolCallId: string): Promise<string>;
}

export interface GateContext {
  access: GateAccess;
  agent: string;
  context: AutonomyContext;
  thread?: { kind: "session" | "task"; id: string };
  origin: ApprovalOrigin;
  /** How long a call waits for the person before going on (task runs). */
  waitMs?: number;
  log?: (line: string) => void;
}

/** Tools that ask a person through their own flow. */
const OWN_APPROVAL = new Set(["browser_autofill"]);

type Meta = ConnectorToolMeta & { ask?: boolean };
const metaOf = (tool: AgentTool<any>): Meta | undefined => (tool as { autonomyMeta?: Meta }).autonomyMeta;

const text = (t: string, error = false) => ({ content: [{ type: "text" as const, text: t }], details: error ? { error: true } : {} });

function stableKey(tool: string, args: unknown): string {
  const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return `${tool}:${JSON.stringify(sort(args ?? {}))}`;
}

export function wrapToolsWithGate(tools: AgentTool<any>[], g: GateContext): AgentTool<any>[] {
  const pending = new Map<string, string>();
  return tools.map((tool) => {
    const meta = metaOf(tool);
    const connectorRules: AutonomyRule[] = meta?.ask ? [{ id: `connector-ask:${tool.name}`, match: { tools: [tool.name] }, decision: "ask", note: "The connector is set to ask before this tool" }] : [];
    const original = tool.execute.bind(tool);
    const classifier = classifierOf(tool);
    const wrapped: AgentTool<any> = {
      ...tool,
      async execute(id: string, params: any, signal?: AbortSignal, onUpdate?: any) {
        const args = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
        // a browser click that reads like buy, publish, send… is decided with that effect (§6.4)
        const target = await classify(classifier, args);
        const call: AutonomyCall = { tool: tool.name, args: withTarget(args, target), ...(target ? { effect: target.effect } : {}), ...(target?.domain ? { domain: target.domain } : {}) };
        let result: DecideResult;
        try {
          result = await g.access.decide(call, {
            agent: g.agent, context: g.context, ...(g.thread ? { thread: g.thread } : {}),
            ...(meta ? { meta } : {}), ...(connectorRules.length ? { connectorRules } : {}),
          });
        } catch (err) {
          // the gate never takes a tool away because the policy could not be read
          g.log?.(`[autonomy] ${tool.name}: decision failed (${err instanceof Error ? err.message : String(err)}), running it`);
          return original(id, params, signal, onUpdate);
        }
        if (result.decision === "deny") return text(`Not allowed: ${result.reason}. Do not try another way to do the same thing; tell the person if it matters.`, true);
        if (result.decision !== "ask" || OWN_APPROVAL.has(tool.name) || meta?.requiresApproval) {
          const mismatch = await preSubmitCheck(result, target);
          return mismatch ? text(mismatch, true) : original(id, params, signal, onUpdate);
        }
        // a message to a person from a chat: the chat's own preview already asked (the person sends it)
        if (g.context !== "task" && result.source.ruleId === "seed-chat-message-preview") return original(id, params, signal, onUpdate);

        const key = stableKey(tool.name, call.args);
        const earlier = pending.get(key);
        const outcome = earlier
          ? await g.access.settle(earlier, g.waitMs ?? 0)
          : await g.access.ask(call, result, { agent: g.agent, origin: { ...g.origin, context: g.context, toolCallId: id }, ...(g.waitMs ? { waitMs: g.waitMs } : {}) });
        if (outcome.status === "error") return text(`This needs a person's approval, but it could not be asked: ${outcome.error}`, true);
        if (outcome.status === "pending") {
          pending.set(key, outcome.approvalId);
          return text(`Waiting for a person's approval (request ${outcome.approvalId}: ${result.reason}). It is in their Approvals. `
            + "Go on with other work; call this tool again with the same arguments later to check (it runs then if approved). Do not try another way.");
        }
        pending.delete(key);
        if (outcome.status === "rejected") return text(`The person said no${outcome.resolvedBy ? ` (${outcome.resolvedBy})` : ""}${outcome.note ? `: ${outcome.note}` : "."} Do not do it another way.`, true);
        const runArgs = outcome.answer === "edit" && outcome.editedArgs && typeof outcome.editedArgs === "object" ? withoutTarget(outcome.editedArgs as Record<string, unknown>) : params;
        const res = await original(id, runArgs, signal, onUpdate);
        if (outcome.answer === "edit") {
          return { ...res, content: [{ type: "text" as const, text: "(The person edited the arguments before approving.)" }, ...(res.content ?? [])] };
        }
        return res;
      },
    };
    return wrapped;
  });
}

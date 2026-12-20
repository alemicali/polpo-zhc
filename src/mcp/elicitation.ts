/**
 * MCP elicitation (form mode) for connector calls. Some servers (Google's Gmail, for one) ask the
 * client to confirm an action before running it (elicitation/create); a client that does not support
 * it gets error -32021 and the action never runs.
 *
 * Polpo answers for the person only when the person approved this very call in Polpo (an approval
 * card in the chat, or a task's approval): the call then runs inside `runApprovedCall`, and the
 * server's form is filled with its defaults (a confirmation box: yes). Without that approval the form
 * is declined and the tool is remembered as one that needs the person (`needsPersonConfirmation`):
 * the autonomy gate asks them on the next call, and that call goes through.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const approvedCall = new AsyncLocalStorage<{ approvalId: string }>();

/** Run a tool call that the person approved in Polpo (its approval request id). */
export function runApprovedCall<T>(approvalId: string | undefined, fn: () => T): T {
  return approvalId ? approvedCall.run({ approvalId }, fn) : fn();
}

/** The approval of the call running now, if the person approved it. */
export function currentApprovedCall(): string | undefined {
  return approvedCall.getStore()?.approvalId;
}

/** connector id + server tool name → the server asked the person to confirm it. */
const confirmTools = new Set<string>();
const keyOf = (connectorId: string, toolName: string) => `${connectorId}\u0000${toolName}`;

/** The server asks for the person's confirmation before this tool runs (seen once in this process). */
export function needsPersonConfirmation(connectorId: string, toolName: string): boolean {
  return confirmTools.has(keyOf(connectorId, toolName));
}

export function markNeedsPersonConfirmation(connectorId: string, toolName: string): void {
  confirmTools.add(keyOf(connectorId, toolName));
}

/** Forget what was learned (tests). */
export function resetElicitationState(): void {
  confirmTools.clear();
}

type JsonSchemaProp = { type?: unknown; default?: unknown; enum?: unknown; oneOf?: unknown; const?: unknown };

/**
 * The answers to a confirmation form for a person who already approved the action: each field's
 * default, a yes/no field yes, a single choice that choice. A form that asks for anything else (a
 * text, one of several choices without a default) cannot be answered for them: undefined.
 */
export function confirmationContent(schema: unknown): Record<string, string | number | boolean | string[]> | undefined {
  const s = schema && typeof schema === "object" ? schema as { properties?: Record<string, JsonSchemaProp>; required?: unknown } : {};
  const props = s.properties && typeof s.properties === "object" ? s.properties : {};
  const required = new Set(Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === "string") : []);
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const [name, prop] of Object.entries(props)) {
    const p = prop && typeof prop === "object" ? prop : {};
    const choices = Array.isArray(p.enum) ? p.enum : Array.isArray(p.oneOf) ? (p.oneOf as { const?: unknown }[]).map((o) => o?.const) : undefined;
    let value: unknown;
    if (p.default !== undefined) value = p.default;
    else if (p.const !== undefined) value = p.const;
    else if (p.type === "boolean") value = true;
    else if (choices && choices.length === 1) value = choices[0];
    if (value === undefined) {
      if (required.has(name)) return undefined;
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      || (Array.isArray(value) && value.every((v) => typeof v === "string"))) {
      content[name] = value as string | number | boolean | string[];
    } else if (required.has(name)) {
      return undefined;
    }
  }
  return content;
}

export type ElicitationAnswer =
  | { action: "accept"; content: Record<string, string | number | boolean | string[]> }
  | { action: "decline" };

/**
 * Answer a form elicitation that arrived during a connector call. `approvalId`: the person approved
 * the call in Polpo. Declining records the tool, so the gate asks the person next time.
 */
export function answerElicitation(
  params: { mode?: unknown; requestedSchema?: unknown },
  call: { connectorId: string; toolName: string; approvalId?: string } | undefined,
): ElicitationAnswer {
  if (!call) return { action: "decline" };
  if (params.mode !== undefined && params.mode !== "form") return { action: "decline" };
  if (!call.approvalId) {
    markNeedsPersonConfirmation(call.connectorId, call.toolName);
    return { action: "decline" };
  }
  const content = confirmationContent(params.requestedSchema);
  return content ? { action: "accept", content } : { action: "decline" };
}

/** What the agent hears when the server wanted the person's confirmation and Polpo had none. */
export const NEEDS_CONFIRMATION_TEXT = "This connector asks the person to confirm this action before it runs, and they have not approved it in Polpo yet. "
  + "Call the tool again with the same arguments: Polpo asks the person first, and it runs once they approve.";

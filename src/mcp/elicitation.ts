/**
 * MCP elicitation (form mode) for connector calls. Some servers (Google's Gmail, for one) ask the
 * client to confirm an action before running it (elicitation/create); a client that does not support
 * it gets error -32021 and the action never runs.
 *
 * Polpo answers for the person only when the person approved this very call in Polpo (an approval
 * card in the chat, a task's approval, or an approved intent the call is inside): the call then runs inside `runApprovedCall`, and the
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
    // a choice of how to allow (Google Workspace: ALLOW_ONCE, DENY_ONCE, ALLOW_TOOL_ALWAYS…): allow this once,
    // before any default (Google's default is DENY_ONCE)
    const allowOnce = choices && choices.length > 1 ? allowOnceChoice(choices) : undefined;
    if (allowOnce !== undefined) value = allowOnce;
    else if (p.default !== undefined) value = p.default;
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

/** The choice that allows this one action, never an "always": allow once, else a plain allow / yes / confirm. */
function allowOnceChoice(choices: unknown[]): unknown {
  const strings = choices.filter((c): c is string => typeof c === "string");
  return strings.find((c) => /^allow[_ -]?once$/i.test(c))
    ?? strings.find((c) => /^(allow|approve|approved|accept|confirm|confirmed|yes|send|ok)$/i.test(c));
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

/**
 * Stateless MCP (2026-07-28, Google Workspace servers): the client declares form elicitation on every
 * request, in `_meta`, because the server keeps no initialize session.
 */
export const CLIENT_CAPABILITIES_META = {
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
} as const;

/**
 * The stateless protocol version. Google Workspace servers take a confirmation's answers (inputResponses)
 * only from a request that speaks it (MCP-Protocol-Version header and `_meta`); on an older version they
 * keep asking again. Spoken only to servers known to support it: an older server would refuse the header.
 */
export const STATELESS_PROTOCOL_VERSION = "2026-07-28";

/** A server known to speak the stateless protocol (Google Workspace's MCP servers, *.googleapis.com). */
export function speaksStatelessProtocol(url: string | URL | undefined): boolean {
  try { return !!url && /(^|\.)googleapis\.com$/i.test(new URL(String(url)).hostname); } catch { return false; }
}

/** `_meta` for a tools/call: the capability always; version and client too for a stateless server. */
export function toolCallMeta(stateless: boolean, client: { name: string; version: string }): Record<string, unknown> {
  return stateless
    ? { ...CLIENT_CAPABILITIES_META, "io.modelcontextprotocol/protocolVersion": STATELESS_PROTOCOL_VERSION, "io.modelcontextprotocol/clientInfo": client }
    : { ...CLIENT_CAPABILITIES_META };
}

/**
 * Stateless MCP: a tools/call answered with `resultType: "input_required"` carries the questions in
 * `inputRequests`; the client calls the tool again with the same arguments, the `requestState` and
 * its `inputResponses`. Answers each question like a form elicitation (see answerElicitation);
 * undefined when one of them cannot be answered for the person (no approval, or a question only
 * they can answer), so the call is not retried.
 */
export function answerInputRequests(
  inputRequests: unknown,
  call: { connectorId: string; toolName: string; approvalId?: string },
): Record<string, ElicitationAnswer> | undefined {
  if (!inputRequests || typeof inputRequests !== "object") return undefined;
  const responses: Record<string, ElicitationAnswer> = {};
  for (const [key, request] of Object.entries(inputRequests as Record<string, unknown>)) {
    const r = request && typeof request === "object" ? request as { method?: unknown; params?: unknown } : {};
    if (r.method !== "elicitation/create") return undefined;
    const answer = answerElicitation((r.params ?? {}) as { mode?: unknown; requestedSchema?: unknown }, call);
    if (answer.action !== "accept") return undefined;
    responses[key] = answer;
  }
  return Object.keys(responses).length ? responses : undefined;
}

/** What the agent hears when the person approved but the connector asked something only they can answer. */
export const CANNOT_ANSWER_TEXT = "This connector asked the person a question that Polpo cannot answer for them, so the action did not run. "
  + "Tell the person: they can do it themselves in the service.";

/**
 * The confirmation a tools/call result asks for, in either shape: MCP's (`resultType: "input_required"`,
 * `inputRequests`, `requestState` on the result) or Google Workspace's proto JSON, which wraps it in
 * `inputRequiredResult` (in structuredContent and the text) with `resultType: "RESULT_TYPE_INPUT_REQUIRED"`
 * and `elicitRequest` / `enumSchema` questions. Normalized to MCP's elicitation/create form requests.
 */
export function inputRequiredOf(result: Record<string, unknown>): { inputRequests: Record<string, unknown>; requestState: unknown } | undefined {
  if (result.resultType === "input_required" && result.inputRequests && typeof result.inputRequests === "object") {
    return { inputRequests: result.inputRequests as Record<string, unknown>, requestState: result.requestState };
  }
  const wrapped = googleInputRequired(result);
  if (!wrapped) return undefined;
  const inputRequests: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(wrapped.inputRequests ?? {})) {
    const req = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const elicit = (req.elicitRequest ?? req.elicitationRequest) as Record<string, unknown> | undefined;
    if (req.method === "elicitation/create") { inputRequests[key] = req; continue; }
    if (!elicit || typeof elicit !== "object") { inputRequests[key] = { method: "unsupported" }; continue; }
    inputRequests[key] = { method: "elicitation/create", params: { mode: "form", message: elicit.message, requestedSchema: jsonSchemaOf(elicit) } };
  }
  return { inputRequests, requestState: wrapped.requestState };
}

type GoogleInputRequired = { resultType?: unknown; inputRequests?: Record<string, unknown>; requestState?: unknown };

function googleInputRequired(result: Record<string, unknown>): GoogleInputRequired | undefined {
  const isIt = (v: unknown): v is GoogleInputRequired => !!v && typeof v === "object"
    && /INPUT_REQUIRED/i.test(String((v as GoogleInputRequired).resultType ?? "")) && !!(v as GoogleInputRequired).inputRequests;
  const sc = result.structuredContent as { inputRequiredResult?: unknown } | undefined;
  if (isIt(sc?.inputRequiredResult)) return sc!.inputRequiredResult as GoogleInputRequired;
  if (isIt(result.inputRequiredResult)) return result.inputRequiredResult;
  for (const block of Array.isArray(result.content) ? result.content as { type?: unknown; text?: unknown }[] : []) {
    if (block?.type !== "text" || typeof block.text !== "string" || !block.text.includes("inputRequiredResult")) continue;
    try {
      const parsed = JSON.parse(block.text) as { inputRequiredResult?: unknown };
      if (isIt(parsed.inputRequiredResult)) return parsed.inputRequiredResult;
    } catch { /* not JSON */ }
  }
  return undefined;
}

/** Google's proto form schema ({ field: { enumSchema | stringSchema | booleanSchema | numberSchema } }) as JSON Schema. */
function jsonSchemaOf(elicit: Record<string, unknown>): Record<string, unknown> {
  const schema = elicit.requestedSchema as Record<string, unknown> | undefined;
  if (schema && schema.type === "object" && schema.properties) return schema;
  const properties: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(schema ?? {})) {
    const f = raw && typeof raw === "object" ? raw as Record<string, Record<string, unknown> | undefined> : {};
    if (f.enumSchema) properties[name] = { type: "string", enum: f.enumSchema.enumList ?? f.enumSchema.enum ?? [] };
    else if (f.booleanSchema) properties[name] = { type: "boolean", ...(f.booleanSchema.defaultValue !== undefined ? { default: f.booleanSchema.defaultValue } : {}) };
    else if (f.numberSchema) properties[name] = { type: "number", ...(f.numberSchema.defaultValue !== undefined ? { default: f.numberSchema.defaultValue } : {}) };
    else properties[name] = { type: "string", ...(f.stringSchema?.defaultValue !== undefined ? { default: f.stringSchema.defaultValue } : {}) };
  }
  const required = Array.isArray(elicit.requiredFields) ? elicit.requiredFields : Object.keys(properties);
  return { type: "object", properties, required };
}

/**
 * Stateless MCP over HTTP (2026-07-28) also carries the request in headers: `Mcp-Method` on every
 * request and `Mcp-Name` (the tool, prompt or resource) on tools/call, prompts/get and resources/read.
 * Google Workspace answers "Header missing" / "Header mismatch" without them, and refuses a request
 * whose `_meta` lacks the version ("Unsupported protocol version"): it is added to every request. Added only to requests
 * that speak that version, so initialize and older servers are untouched.
 */
export function withStatelessHeaders(fetchImpl: typeof fetch, client: { name: string; version: string } = { name: "polpo", version: "1.0.0" }): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!init || typeof init.body !== "string") return fetchImpl(input, init);
    const headers = new Headers(init.headers);
    if (headers.get("mcp-protocol-version") !== STATELESS_PROTOCOL_VERSION) return fetchImpl(input, init);
    let message: { method?: unknown; params?: { name?: unknown; uri?: unknown } } | undefined;
    try { message = JSON.parse(init.body); } catch { return fetchImpl(input, init); }
    if (!message || Array.isArray(message) || typeof message.method !== "string") return fetchImpl(input, init);
    headers.set("mcp-method", message.method);
    const name = message.method === "resources/read" ? message.params?.uri : message.params?.name;
    if (["tools/call", "prompts/get", "resources/read"].includes(message.method) && typeof name === "string") headers.set("mcp-name", name);
    // every request carries version, client and capabilities in _meta (the server keeps no session)
    let body = init.body;
    if (message.method !== "initialize" && !message.method.startsWith("notifications/")) {
      const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;
      const meta = (params._meta && typeof params._meta === "object" ? params._meta : {}) as Record<string, unknown>;
      body = JSON.stringify({ ...message, params: { ...params, _meta: { ...toolCallMeta(true, client), ...meta } } });
    }
    return fetchImpl(input, { ...init, headers, body });
  }) as typeof fetch;
}

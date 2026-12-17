/**
 * The autonomy gate from a task run (runner.ts, any engine): the runner is a separate process, so
 * it asks the server over the notification socket. The agent, the task and the run always come
 * from the run record on the server, never from the request.
 */
import type { AutonomyCall, AutonomyResult, ConnectorToolMeta, AutonomyRule } from "@polpo-ai/core/autonomy";
import type { RunRecord } from "../core/run-store.js";
import { requestOverSocket } from "../core/notification.js";
import { AUTONOMY_ASK_MAX_WAIT_MS, type AskOutcome, type AutonomyService } from "./service.js";
import type { GateAccess } from "./gate.js";

const DECIDE_TIMEOUT_MS = 20_000;

export interface AutonomyWireRequest {
  type: "autonomy";
  runId: string;
  op: "decide" | "ask" | "settle" | "intent";
  call?: AutonomyCall;
  meta?: ConnectorToolMeta;
  connectorRules?: AutonomyRule[];
  result?: AutonomyResult;
  toolCallId?: string;
  approvalId?: string;
  waitMs?: number;
  /** op "intent": the tool and its arguments. */
  intent?: { name: string; args?: Record<string, unknown> };
}

export type AutonomyWireReply =
  | { ok: true; result: AutonomyResult }
  | { ok: true; outcome: AskOutcome }
  | { ok: true; text: string }
  | { ok: false; error: string };

/** Runner side: the gate's access over the socket. */
export function socketAutonomy(socketPath: string, runId: string): GateAccess {
  const wait = (ms?: number) => Math.min(Math.max(ms ?? 0, 0), AUTONOMY_ASK_MAX_WAIT_MS);
  return {
    decide: async (call, o) => {
      const r = await requestOverSocket(socketPath, { type: "autonomy", runId, op: "decide", call, ...(o.meta ? { meta: o.meta } : {}), ...(o.connectorRules?.length ? { connectorRules: o.connectorRules } : {}) }, DECIDE_TIMEOUT_MS);
      if (!r.ok) throw new Error(r.error);
      if (!("result" in r)) throw new Error("unexpected reply");
      return r.result;
    },
    ask: async (call, result, o) => {
      const r = await requestOverSocket(socketPath, { type: "autonomy", runId, op: "ask", call, result, ...(o.origin.toolCallId ? { toolCallId: o.origin.toolCallId } : {}), waitMs: wait(o.waitMs) }, wait(o.waitMs) + DECIDE_TIMEOUT_MS);
      if (!r.ok) return { status: "error", error: r.error };
      return "outcome" in r ? r.outcome : { status: "error", error: "unexpected reply" };
    },
    intent: async (name, args, toolCallId) => {
      const r = await requestOverSocket(socketPath, { type: "autonomy", runId, op: "intent", intent: { name, args }, toolCallId }, DECIDE_TIMEOUT_MS);
      if (!r.ok) return `Error: ${r.error}`;
      return "text" in r ? r.text : "Error: unexpected reply";
    },
    settle: async (approvalId, waitMs) => {
      const r = await requestOverSocket(socketPath, { type: "autonomy", runId, op: "settle", approvalId, waitMs: wait(waitMs) }, wait(waitMs) + DECIDE_TIMEOUT_MS);
      if (!r.ok) return { status: "error", error: r.error };
      return "outcome" in r ? r.outcome : { status: "error", error: "unexpected reply" };
    },
  };
}

/** Server side: one gate request of a running task run, as its agent. */
/** The call as the server takes it: a classified browser click keeps its effect and page (§6.4). */
function wireCall(c: AutonomyCall): AutonomyCall {
  const tool = String(c.tool);
  const browser = tool === "browser_click" || tool === "browser_press";
  const effect = browser && c.effect && ["spend", "communicate", "publish", "delete"].includes(c.effect.effect) ? c.effect : undefined;
  return {
    tool, ...(c.args ? { args: c.args } : {}),
    ...(effect ? { effect } : {}), ...(browser && typeof c.domain === "string" ? { domain: c.domain.slice(0, 200) } : {}),
  };
}

export async function handleAutonomyWire(
  msg: AutonomyWireRequest,
  deps: {
    service: AutonomyService | undefined;
    run(runId: string): Promise<Pick<RunRecord, "agentName" | "taskId" | "status"> | undefined>;
    missionOf?(taskId: string): Promise<string | undefined>;
  },
): Promise<AutonomyWireReply> {
  if (!deps.service) return { ok: false, error: "the autonomy policy is not available on this server" };
  const run = typeof msg.runId === "string" ? await deps.run(msg.runId) : undefined;
  if (!run || run.status !== "running") return { ok: false, error: "this run is not running" };
  const thread = { kind: "task" as const, id: run.taskId };
  try {
    if (msg.op === "decide") {
      if (!msg.call?.tool) return { ok: false, error: "no call" };
      const result = await deps.service.decide(wireCall(msg.call), {
        agent: run.agentName, context: "task", thread, ...(msg.meta ? { meta: msg.meta } : {}), ...(msg.connectorRules?.length ? { connectorRules: msg.connectorRules } : {}),
      });
      return { ok: true, result };
    }
    if (msg.op === "ask") {
      if (!msg.call?.tool || !msg.result) return { ok: false, error: "no call" };
      // the decision is taken again here: the runner cannot make the server ask for something it would allow
      const result = await deps.service.decide(wireCall(msg.call), { agent: run.agentName, context: "task", thread, dryRun: true });
      if (result.decision === "deny") return { ok: true, outcome: { status: "rejected", approvalId: "", note: result.reason } };
      const missionId = await deps.missionOf?.(run.taskId).catch(() => undefined);
      const outcome = await deps.service.ask(wireCall(msg.call), msg.result.decision === "ask" ? msg.result : result, {
        agent: run.agentName,
        origin: { taskId: run.taskId, runId: msg.runId, context: "task", ...(missionId ? { missionId } : {}), ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}) },
        waitMs: msg.waitMs ?? 0,
      });
      return { ok: true, outcome };
    }
    if (msg.op === "intent") {
      if (!msg.intent?.name) return { ok: false, error: "no intent tool" };
      const missionId = await deps.missionOf?.(run.taskId).catch(() => undefined);
      const text = await deps.service.intentTool(String(msg.intent.name), msg.intent.args ?? {}, {
        agent: run.agentName, context: "task", thread,
        origin: { taskId: run.taskId, runId: msg.runId, context: "task", ...(missionId ? { missionId } : {}), ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}) },
      });
      return { ok: true, text };
    }
    if (msg.op === "settle") {
      if (!msg.approvalId) return { ok: false, error: "no approval id" };
      return { ok: true, outcome: await deps.service.settle(msg.approvalId, msg.waitMs ?? 0) };
    }
    return { ok: false, error: "unknown op" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** In the server process (chats on the CLI engine, harness chats): the service directly. */
export function directAutonomy(service: AutonomyService): GateAccess {
  return {
    decide: (call, o) => service.decide(call, o),
    ask: (call, result, o) => service.ask(call, result, o),
    settle: (id, ms) => service.settle(id, ms),
  };
}

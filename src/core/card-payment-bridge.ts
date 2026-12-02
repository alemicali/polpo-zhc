/**
 * Card payments from a task run (runner.ts, any engine): browser_autofill asks the orchestrator over
 * the notification socket before typing a card. The server takes the agent, the task and the run
 * from the run record (never from the request), decides with the card's approval rule, asks a person
 * when needed and keeps the spending log. Only the decision travels back: the card's number and CVV
 * stay in the run's own resolved vault and never cross the socket.
 */
import type { RunRecord } from "./run-store.js";
import { requestOverSocket } from "./notification.js";
import {
  CARD_APPROVAL_DEFAULT_WAIT_MS, CARD_APPROVAL_MAX_WAIT_MS,
  type CardPaymentAccess, type CardPaymentAuthorization, type CardPaymentRequest, type CardPaymentService,
} from "../vault/card-payments.js";

/** Socket round trip on top of the wait for a person's answer. */
const WIRE_SLACK_MS = 30_000;

export type CardPaymentWireRequest =
  | ({ type: "card_payment"; op: "authorize"; runId: string } & CardPaymentRequest)
  | { type: "card_payment"; op: "complete"; runId: string; spendId: string; outcome: "filled" | "fill_failed"; filled?: string[]; error?: string };

export type CardPaymentWireReply = CardPaymentAuthorization | { ok: true; status: "recorded" } | { ok: false; status: "error"; error: string };

/** Runner side: browser_autofill's card access, over the notification socket. */
export function socketCardPayments(socketPath: string, runId: string): CardPaymentAccess {
  return {
    authorize: async (req) => {
      const wait = Math.min(Math.max(req.waitMs ?? CARD_APPROVAL_DEFAULT_WAIT_MS, 0), CARD_APPROVAL_MAX_WAIT_MS);
      const reply = await requestOverSocket(socketPath, { ...req, type: "card_payment", op: "authorize", runId }, wait + WIRE_SLACK_MS) as CardPaymentWireReply | { ok: false; error: string };
      if (!reply.ok) return { ok: false, status: "status" in reply && reply.status === "rejected" ? "rejected" : "error", error: reply.error, ...("spendId" in reply && reply.spendId ? { spendId: reply.spendId } : {}), ...("approvalId" in reply && reply.approvalId ? { approvalId: reply.approvalId } : {}) };
      if (reply.status === "recorded") return { ok: false, status: "error", error: "unexpected reply" };
      return reply;
    },
    complete: async (spendId, result) => {
      await requestOverSocket(socketPath, { type: "card_payment", op: "complete", runId, spendId, ...result }, WIRE_SLACK_MS).catch(() => undefined);
    },
  };
}

/** Server side: one card payment step of a task run, as the run's agent. */
export async function handleCardPaymentWire(
  msg: CardPaymentWireRequest,
  deps: {
    service: CardPaymentService | undefined;
    run(runId: string): Promise<Pick<RunRecord, "agentName" | "taskId" | "status"> & { missionId?: string } | undefined>;
  },
): Promise<CardPaymentWireReply> {
  if (!deps.service) return { ok: false, status: "error", error: "card payments are not available on this server" };
  const run = typeof msg.runId === "string" ? await deps.run(msg.runId) : undefined;
  if (!run || run.status !== "running") return { ok: false, status: "error", error: "this run is not running" };
  const access = deps.service.accessFor(run.agentName, { taskId: run.taskId, runId: msg.runId, ...(run.missionId ? { missionId: run.missionId } : {}) });
  if (msg.op === "complete") {
    await access.complete(String(msg.spendId ?? ""), {
      outcome: msg.outcome === "filled" ? "filled" : "fill_failed",
      ...(Array.isArray(msg.filled) ? { filled: msg.filled.map(String) } : {}),
      ...(typeof msg.error === "string" ? { error: msg.error } : {}),
    });
    return { ok: true, status: "recorded" };
  }
  return access.authorize({
    service: typeof msg.service === "string" ? msg.service : "",
    ...(typeof msg.origin === "string" ? { origin: msg.origin } : {}),
    ...(typeof msg.title === "string" ? { title: msg.title } : {}),
    ...(typeof msg.amount === "number" ? { amount: msg.amount } : {}),
    ...(typeof msg.currency === "string" ? { currency: msg.currency } : {}),
    ...(typeof msg.reason === "string" ? { reason: msg.reason } : {}),
    ...(typeof msg.approvalId === "string" ? { approvalId: msg.approvalId } : {}),
    ...(typeof msg.waitMs === "number" ? { waitMs: msg.waitMs } : {}),
  });
}

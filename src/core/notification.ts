/**
 * Push notification via Unix Domain Socket (a named pipe on Windows).
 *
 * Server (orchestrator): listens on .polpo/orchestrator.sock (on Windows,
 * \\.\pipe\polpo-<hash of the .polpo path>) for runner completion
 * notifications and triggers immediate result collection.
 *
 * Client (runner): connects, sends a single JSON message, disconnects.
 * Fire-and-forget — if the socket is unreachable, the orchestrator's
 * polling fallback will pick up the result.
 */

import type { ComputerTakeoverWireReply, ComputerTakeoverWireRequest } from "./computer-takeover.js";
import type { VaultLoginWireReply, VaultLoginWireRequest } from "./vault-login-bridge.js";
import type { DecideWireReply, DecideWireRequest } from "./decision-bridge.js";
import type { MediaWireReply, MediaWireRequest } from "./media-bridge.js";
import type { ThreadWireReply, ThreadWireRequest } from "./thread-bridge.js";
import type { AutonomyWireReply, AutonomyWireRequest } from "../autonomy/bridge.js";
import type { CardPaymentWireReply, CardPaymentWireRequest } from "./card-payment-bridge.js";
import { createServer, createConnection, type Server } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const SOCKET_NAME = "orchestrator.sock";

export interface RunCompleteMessage {
  type: "run_complete";
  runId: string;
  taskId: string;
  status: string;
}

/** A destination the network rule refused inside a task run's sandbox. */
export interface NetworkDeniedMessage {
  type: "network_denied";
  runId: string;
  taskId: string;
  agentName?: string;
  provider: string;
  host: string;
  port?: number;
  reason: "not-allowed" | "private-address";
}

/** A remote sandbox lifecycle step inside a task run (ready, suspended, resumed, released). */
export interface SandboxEventMessage {
  type: "sandbox_event";
  runId: string;
  taskId: string;
  agentName?: string;
  provider: string;
  event: Record<string, unknown> & { kind: string };
}

/**
 * A task run's agent talks to another agent (ask_agent, message_agent, escalate): the server
 * knows the agent and the task from the run, never from the request.
 */
export interface AgentTalkWireRequest {
  type: "agent_talk";
  op: "ask" | "send" | "escalate";
  runId: string;
  to?: string;
  text: string;
}

export type AgentTalkWireReply = { ok: true; to: string; answer?: string } | { ok: false; error: string };

/**
 * A task run's agent posts to a notification channel (send_notification): the server knows the
 * agent and the task from the run, never from the request, and checks the agent's allowlist.
 */
export interface AgentNotifyWireRequest {
  type: "agent_notify";
  runId: string;
  channel: string;
  to?: string;
  threadTs?: string;
  title?: string;
  body: string;
  severity?: "info" | "warning" | "critical";
}

export type AgentNotifyWireReply = { ok: true; id: string; channel: string; to?: string } | { ok: false; error: string };

type WireRequest = AgentTalkWireRequest | AgentNotifyWireRequest | ComputerTakeoverWireRequest | VaultLoginWireRequest | DecideWireRequest | MediaWireRequest | CardPaymentWireRequest | ThreadWireRequest | AutonomyWireRequest;
type WireReply<R extends WireRequest> = R extends AutonomyWireRequest ? AutonomyWireReply
  : R extends ThreadWireRequest ? ThreadWireReply
  : R extends CardPaymentWireRequest ? CardPaymentWireReply
  : R extends MediaWireRequest ? MediaWireReply
  : R extends AgentNotifyWireRequest ? AgentNotifyWireReply
  : R extends ComputerTakeoverWireRequest ? ComputerTakeoverWireReply
  : R extends VaultLoginWireRequest ? VaultLoginWireReply
  : R extends DecideWireRequest ? DecideWireReply : AgentTalkWireReply;
type AnyWireReply = AgentTalkWireReply | AgentNotifyWireReply | ComputerTakeoverWireReply | VaultLoginWireReply | DecideWireReply | MediaWireReply | CardPaymentWireReply | ThreadWireReply | AutonomyWireReply;

/** Server-side: orchestrator listens for runner completion notifications. */
export function startNotificationServer(
  polpoDir: string,
  onRunComplete: (runId: string, taskId: string, status: string) => void,
  onNetworkDenied?: (msg: NetworkDeniedMessage) => void,
  onSandboxEvent?: (msg: SandboxEventMessage) => void,
  /** A task run's agent talking to another agent (a request: the reply is written back). */
  onAgentTalk?: (msg: AgentTalkWireRequest) => Promise<AgentTalkWireReply>,
  /** A task run's agent posting to a notification channel (a request: the reply is written back). */
  onAgentNotify?: (msg: AgentNotifyWireRequest) => Promise<AgentNotifyWireReply>,
  /** A task run's agent asking a person to take control of its computer (request_computer_takeover). */
  onComputerTakeover?: (msg: ComputerTakeoverWireRequest) => Promise<ComputerTakeoverWireReply>,
  /** A task run's agent creating a login with a generated password in its own vault (vault_create_login). */
  onVaultLogin?: (msg: VaultLoginWireRequest) => Promise<VaultLoginWireReply>,
  /** A task run's agent taking a decision with the instance's decision service (decide). */
  onDecide?: (msg: DecideWireRequest) => Promise<DecideWireReply>,
  /** A task run's agent using the instance's media service (image_generate, image_edit, image_analyze). */
  onMedia?: (msg: MediaWireRequest) => Promise<MediaWireReply>,
  /** A task run's agent paying with a card (browser_autofill): approval and spending log. */
  onCardPayment?: (msg: CardPaymentWireRequest) => Promise<CardPaymentWireReply>,
  /** A task run's thread state (thread_update, the per-turn header). */
  onThread?: (msg: ThreadWireRequest) => Promise<ThreadWireReply>,
  /** A task run's autonomy gate: decide, ask a person, check an earlier request. */
  onAutonomy?: (msg: AutonomyWireRequest) => Promise<AutonomyWireReply>,
): Server {
  const socketPath = getSocketPath(polpoDir);

  // Clean up stale socket from previous crash (named pipes vanish with their process)
  if (process.platform !== "win32" && existsSync(socketPath)) {
    try { unlinkSync(socketPath); } catch { /* race — another process removed it */ }
  }

  const server = createServer((conn) => {
    let buffer = "";
    let answered = false;
    conn.setEncoding("utf-8");
    conn.on("data", (chunk) => {
      buffer += chunk;
      // a request (agent_talk) is one line and waits for its reply on the same connection
      const newline = buffer.indexOf("\n");
      if (answered || newline < 0) return;
      let msg: { type?: string } | undefined;
      try { msg = JSON.parse(buffer.slice(0, newline)); } catch { return; }
      if (msg?.type !== "agent_talk" && msg?.type !== "agent_notify" && msg?.type !== "computer_takeover" && msg?.type !== "vault_login" && msg?.type !== "decide" && msg?.type !== "media" && msg?.type !== "card_payment" && msg?.type !== "thread" && msg?.type !== "autonomy") return;
      answered = true;
      const failed = (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) });
      const reply: Promise<AnyWireReply> = msg.type === "autonomy"
        ? (onAutonomy
          ? onAutonomy(msg as AutonomyWireRequest).catch(failed)
          : Promise.resolve({ ok: false as const, error: "the autonomy policy is not available from here" }))
        : msg.type === "thread"
        ? (onThread
          ? onThread(msg as ThreadWireRequest).catch(failed)
          : Promise.resolve({ ok: false as const, error: "thread state is not available from here" }))
        : msg.type === "card_payment"
        ? (onCardPayment
          ? onCardPayment(msg as CardPaymentWireRequest).catch((err) => ({ ...failed(err), status: "error" as const }))
          : Promise.resolve({ ok: false as const, status: "error" as const, error: "card payments are not available from here" }))
        : msg.type === "media"
        ? (onMedia
          ? onMedia(msg as MediaWireRequest).catch(failed)
          : Promise.resolve({ ok: false as const, error: "the media service is not available from here" }))
        : msg.type === "decide"
        ? (onDecide
          ? onDecide(msg as DecideWireRequest).catch(failed)
          : Promise.resolve({ ok: false as const, error: "decisions are not available from here" }))
        : msg.type === "vault_login"
        ? (onVaultLogin
          ? onVaultLogin(msg as VaultLoginWireRequest).catch((err) => ({ ...failed(err), code: "invalid" as const }))
          : Promise.resolve({ ok: false as const, code: "invalid" as const, error: "the vault cannot be written from here" }))
        : msg.type === "computer_takeover"
        ? (onComputerTakeover
          ? onComputerTakeover(msg as ComputerTakeoverWireRequest).catch(failed)
          : Promise.resolve({ ok: false as const, error: "take control is not available from here" }))
        : msg.type === "agent_notify"
        ? (onAgentNotify
          ? onAgentNotify(msg as AgentNotifyWireRequest).catch(failed)
          : Promise.resolve({ ok: false as const, error: "notifications cannot be sent from here" }))
        : onAgentTalk
        ? onAgentTalk(msg as AgentTalkWireRequest).catch(failed)
        : Promise.resolve<AgentTalkWireReply>({ ok: false, error: "agents cannot be reached from here" });
      void reply.then((r) => { if (!conn.destroyed) conn.end(JSON.stringify(r) + "\n"); });
    });
    conn.on("end", () => {
      if (answered) return;
      try {
        const msg = JSON.parse(buffer.trim()) as RunCompleteMessage | NetworkDeniedMessage | SandboxEventMessage;
        if (msg.type === "run_complete") {
          onRunComplete(msg.runId, msg.taskId, msg.status);
        } else if (msg.type === "network_denied") {
          onNetworkDenied?.(msg);
        } else if (msg.type === "sandbox_event") {
          onSandboxEvent?.(msg);
        }
      } catch { /* malformed message — ignore */ }
    });
    conn.on("error", () => { /* broken pipe — ignore */ });
  });

  server.on("error", (err) => {
    console.warn(`[notification] Server error: ${err.message}`);
  });

  server.listen(socketPath);
  return server;
}

/** Client-side: runner sends completion notification (fire-and-forget). */
export function notifyRunComplete(
  socketPath: string,
  runId: string,
  taskId: string,
  status: string,
): void {
  try {
    const conn = createConnection(socketPath);
    conn.on("error", () => { /* orchestrator not listening — it will poll */ });
    conn.end(JSON.stringify({ type: "run_complete", runId, taskId, status } satisfies RunCompleteMessage) + "\n");
  } catch { /* orchestrator not listening — it will poll */ }
}

/** Client-side: runner reports a refused destination (fire-and-forget). */
export function notifyNetworkDenied(socketPath: string, msg: Omit<NetworkDeniedMessage, "type">): void {
  try {
    const conn = createConnection(socketPath);
    conn.on("error", () => { /* orchestrator not listening — the refusal is still logged by the run */ });
    conn.end(JSON.stringify({ type: "network_denied", ...msg } satisfies NetworkDeniedMessage) + "\n");
  } catch { /* ignore */ }
}

/** Client-side: runner reports a remote sandbox lifecycle step (fire-and-forget). */
export function notifySandboxEvent(socketPath: string, msg: Omit<SandboxEventMessage, "type">): void {
  try {
    const conn = createConnection(socketPath);
    conn.on("error", () => { /* orchestrator not listening */ });
    conn.end(JSON.stringify({ type: "sandbox_event", ...msg } satisfies SandboxEventMessage) + "\n");
  } catch { /* ignore */ }
}

/** Client-side: a request (agent_talk, agent_notify) and its reply; an unreachable server or a timeout is an error reply. */
export function requestOverSocket<R extends WireRequest>(socketPath: string, msg: R, timeoutMs: number): Promise<WireReply<R>> {
  return new Promise((resolvePromise) => {
    let buffer = "";
    let settled = false;
    const done = (reply: AnyWireReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      resolvePromise(reply as WireReply<R>);
    };
    const conn = createConnection(socketPath);
    const timer = setTimeout(() => done({ ok: false, error: "no reply from Polpo in time" }), timeoutMs);
    conn.setEncoding("utf-8");
    conn.on("error", (err) => done({ ok: false, error: `Polpo cannot be reached from this run (${err.message})` }));
    conn.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try { done(JSON.parse(buffer.slice(0, newline)) as WireReply<R>); } catch { done({ ok: false, error: "malformed reply" }); }
    });
    conn.on("end", () => done({ ok: false, error: "Polpo closed the connection without a reply" }));
    conn.write(JSON.stringify(msg) + "\n");
  });
}

/**
 * Get the path for the notification socket. Windows cannot listen on a file path
 * (EACCES), only on a named pipe, so there the pipe name is derived from the .polpo path.
 */
export function getSocketPath(polpoDir: string): string {
  if (process.platform === "win32") {
    const id = createHash("sha256").update(resolve(polpoDir).toLowerCase()).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\polpo-${id}`;
  }
  return join(polpoDir, SOCKET_NAME);
}

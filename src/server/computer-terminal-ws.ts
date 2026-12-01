/**
 * An operator's terminal on a remote computer: WebSocket /api/v1/computers/:id/terminal/ws → a login
 * shell in its VM through the provider's PTY (Daytona v2, E2B; the same PTY the CLI accounts' sign-in
 * uses, terminal.ts).
 *
 * - Authorized like the host terminal (API key, or the instance session cookie): rejected with 401
 *   before the upgrade otherwise. Polpo's agents never open WebSockets: this is a person's shell.
 * - The shell gets no server environment and no secret: only TERM/COLORTERM. Commands run as the
 *   VM's user, like the agents' commands there.
 * - Sessions outlive the WebSocket: a reconnect (same `session`, same `revision`) gets the scrollback
 *   (the last 200 KB) and the same shell; a new revision starts a fresh shell. A session nobody is
 *   connected to for TERMINAL_IDLE_MS is closed.
 * - While an agent works on the computer (task runs, live harness sessions) the shell opens only
 *   with `force=1` (the dashboard asks first): it closes with code 4409 and the reason otherwise.
 * - Opening and closing a session go in the computer's activity (who, when, how long): never
 *   keystrokes or output.
 * - While a session lives the computer is in use (no idle hibernation under a person).
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { parse as parseUrl } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { isRemoteComputer, type ComputerConfig } from "@polpo-ai/core";
import type { RemotePty } from "../sandbox/remote-adapters.js";
import { remotePtyShell } from "./terminal.js";

type UpgradeServer = {
  on(event: "upgrade", listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  off(event: "upgrade", listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
};

export const COMPUTER_TERMINAL_PATH = /^\/api\/v1\/computers\/([a-z0-9][a-z0-9-]{0,39})\/terminal\/ws\/?$/;
export const TERMINAL_BUFFER_LIMIT = 200_000;
/** A session with nobody connected is closed after this long. */
export const TERMINAL_IDLE_MS = 30 * 60_000;
/** The close code when an agent works on the computer and the client did not confirm (force=1). */
export const TERMINAL_BUSY_CLOSE = 4409;
/** The shell started in the VM (the PTY wraps it in `bash -lc`). */
export const OPERATOR_SHELL_COMMAND = "exec bash -l";

export interface ComputerTerminalSession {
  computerId: string;
  sessionId: string;
  /** Who opened it (member email, else "someone"). */
  openedBy: string;
  startedAt: string;
  clients: number;
}

export interface ComputerTerminalWsDeps {
  authorize: (req: IncomingMessage, query: Record<string, string | string[] | undefined>) => boolean;
  ready: () => boolean;
  computer: (id: string) => ComputerConfig | undefined;
  /** The computer's machine (started or woken when needed) and a PTY on it running `command`. */
  openPty: (computer: ComputerConfig, command: string, size: { cols: number; rows: number }) => Promise<{ pty: RemotePty; release?: () => void }>;
  /** What an agent is doing on it now (task runs, harness sessions): a description, or undefined when idle. */
  busy?: (computer: ComputerConfig) => Promise<string | undefined>;
  person?: (req: IncomingMessage) => string | undefined;
  /** A line in the computer's activity. */
  note?: (computer: ComputerConfig, message: string) => void;
  now?: () => number;
}

type Runtime = {
  key: string;
  computer: ComputerConfig;
  sessionId: string;
  revision: number;
  shell: ReturnType<typeof remotePtyShell>;
  release?: () => void;
  clients: Set<WebSocket>;
  buffer: string;
  openedBy: string;
  startedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
};

const sessions = new Map<string, Runtime>();

/** The operator terminals open now (all computers, or one). */
export function computerTerminalSessions(computerId?: string): ComputerTerminalSession[] {
  return [...sessions.values()].filter((s) => !computerId || s.computer.id === computerId).map((s) => ({
    computerId: s.computer.id, sessionId: s.sessionId, openedBy: s.openedBy, startedAt: new Date(s.startedAt).toISOString(), clients: s.clients.size,
  }));
}

let closeHook: ((key: string, why: string) => boolean) | undefined;

/** Close one operator terminal (its shell is killed); false when there is none. */
export function closeComputerTerminal(computerId: string, sessionId: string, why = "closed from the API"): boolean {
  return closeHook?.(`${computerId}:${sessionId}`, why) ?? false;
}

const clamp = (v: unknown, min: number, max: number, def: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : def;
};
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const sessionIdOf = (v: string | undefined) => (v?.trim() || "main").replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 80);

function reject(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 1 ? "under a minute" : m === 1 ? "1 min" : `${m} min`;
}

export function attachComputerTerminalWebSocket(server: UpgradeServer, deps: ComputerTerminalWsDeps): { close: () => void } {
  const wss = new WebSocketServer({ noServer: true });
  const now = () => (deps.now ?? Date.now)();

  const end = (s: Runtime, why: string) => {
    if (s.closed) return;
    s.closed = true;
    if (s.idleTimer) clearTimeout(s.idleTimer);
    if (sessions.get(s.key) === s) sessions.delete(s.key);
    try { s.shell.kill(); } catch { /* gone */ }
    try { s.release?.(); } catch { /* released */ }
    for (const c of s.clients) { try { c.close(1000, why.slice(0, 120)); } catch { /* closed */ } }
    s.clients.clear();
    deps.note?.(s.computer, `Terminal session "${s.sessionId}" of ${s.openedBy} closed (${why}) after ${minutes(now() - s.startedAt)}`);
  };
  closeHook = (key, why) => {
    const s = sessions.get(key);
    if (!s) return false;
    end(s, why);
    return true;
  };

  const idle = (s: Runtime) => {
    if (s.idleTimer) clearTimeout(s.idleTimer);
    s.idleTimer = undefined;
    if (s.clients.size > 0) return;
    s.idleTimer = setTimeout(() => end(s, "nobody connected"), TERMINAL_IDLE_MS);
    s.idleTimer.unref?.();
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = parseUrl(req.url ?? "", true);
    const m = COMPUTER_TERMINAL_PATH.exec(url.pathname ?? "");
    if (!m) return;
    if (!deps.ready()) { reject(socket, 503, "Polpo is not initialized"); return; }
    if (!deps.authorize(req, url.query)) { reject(socket, 401, "Login required"); return; }
    const computer = deps.computer(m[1]!);
    if (!computer) { reject(socket, 404, "No such computer"); return; }
    if (!isRemoteComputer(computer)) { reject(socket, 400, "This computer is this server: use the Terminal page"); return; }
    wss.handleUpgrade(req, socket, head, (ws) => { void connect(ws, req, computer, url.query); });
  };
  server.on("upgrade", onUpgrade);

  const connect = async (ws: WebSocket, req: IncomingMessage, computer: ComputerConfig, query: Record<string, string | string[] | undefined>) => {
    const person = deps.person?.(req)?.toLowerCase() || "someone";
    const sessionId = sessionIdOf(first(query.session));
    const key = `${computer.id}:${sessionId}`;
    const cols = clamp(first(query.cols), 20, 400, 100);
    const rows = clamp(first(query.rows), 8, 200, 30);
    const revision = clamp(first(query.revision), 0, Number.MAX_SAFE_INTEGER, 0);
    try {
      let s = sessions.get(key);
      if (s && s.revision !== revision) { end(s, "a new shell was asked"); s = undefined; }
      if (!s) {
        if (first(query.force) !== "1") {
          const busy = await deps.busy?.(computer).catch(() => undefined);
          if (busy) {
            if (ws.readyState === ws.OPEN) {
              ws.send(`\r\nAn agent is working on this computer: ${busy}\r\nConfirm to open a shell anyway (what you type can interfere with its work).\r\n`);
              ws.close(TERMINAL_BUSY_CLOSE, "agent working: confirm with force=1");
            }
            return;
          }
        }
        if (ws.readyState === ws.OPEN) ws.send(`\x1b[2mOpening a shell on ${computer.id} (its machine starts if it is off)…\x1b[0m\r\n`);
        // the shell gets only the terminal type: no server environment, no secret
        const opened = await deps.openPty(computer, OPERATOR_SHELL_COMMAND, { cols, rows });
        const shell = remotePtyShell(opened.pty);
        const runtime: Runtime = {
          key, computer, sessionId, revision, shell, ...(opened.release ? { release: opened.release } : {}),
          clients: new Set(), buffer: "", openedBy: person, startedAt: now(), closed: false,
        };
        s = runtime;
        sessions.set(key, runtime);
        deps.note?.(computer, `Terminal session "${sessionId}" opened by ${person}`);
        shell.onData((data) => {
          if (runtime.closed) return;
          const next = runtime.buffer + data;
          runtime.buffer = next.length > TERMINAL_BUFFER_LIMIT ? next.slice(next.length - TERMINAL_BUFFER_LIMIT) : next;
          for (const c of runtime.clients) if (c.readyState === c.OPEN) c.send(data);
        });
        shell.onExit(({ exitCode }) => {
          if (runtime.closed) return;
          for (const c of runtime.clients) if (c.readyState === c.OPEN) c.send(`\r\n[shell exited: ${exitCode}]\r\n`);
          end(runtime, `the shell exited (${exitCode})`);
        });
      }
      const session = s;
      session.clients.add(ws);
      idle(session);
      if (session.buffer) ws.send(session.buffer);
      session.shell.resize(cols, rows);
      ws.on("message", (payload) => {
        if (session.closed) return;
        const text = typeof payload === "string" ? payload : Buffer.isBuffer(payload) ? payload.toString("utf8") : Buffer.concat(payload as Buffer[]).toString("utf8");
        let msg: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
        try { msg = JSON.parse(text); } catch { return; }
        if (msg.type === "input" && typeof msg.data === "string") session.shell.write(msg.data);
        else if (msg.type === "resize") session.shell.resize(clamp(msg.cols, 20, 400, 100), clamp(msg.rows, 8, 200, 30));
      });
      ws.on("close", () => {
        session.clients.delete(ws);
        idle(session);
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (ws.readyState === ws.OPEN) {
        ws.send(`\r\nTerminal unavailable: ${message}\r\n`);
        ws.close(1011, "terminal unavailable");
      }
    }
  };

  return {
    close: () => {
      server.off("upgrade", onUpgrade);
      for (const s of [...sessions.values()]) end(s, "the server stopped");
      closeHook = undefined;
      wss.close();
    },
  };
}

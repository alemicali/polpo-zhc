import { useEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { config, websocketUrl } from "@/lib/config";
import { cn } from "@/lib/utils";
import { followAppearance, terminalFontFamily, terminalFontSize, terminalTheme } from "./xterm-theme";
import type { ConnectionState } from "./types";

type Props = {
  sessionId: string;
  /** Bumped to force a fresh WebSocket + terminal instance. */
  revision: number;
  cwd: string;
  active: boolean;
  /** Agent CLI to run inside the terminal. Defaults to a raw shell. */
  agent?: "terminal" | "claude" | "codex" | "cli-login" | "codex-chatgpt-login";
  /** agent "cli-login": the CLI account to sign in (the server runs its official login command). */
  cliAccount?: string;
  /** agent "codex-chatgpt-login": the agent on the Codex harness to sign in with ChatGPT (on its computer). */
  harnessAgent?: string;
  /** Stable id used by the agent CLI for `--continue` / `--resume`. */
  agentSessionId?: string;
  /** Override the shell command executed for this agent session. When unset
   * the server falls back to its baked-in default for the agent kind. */
  agentCommand?: string;
  onConnectionChange: (state: ConnectionState) => void;
  /**
   * Another terminal WebSocket (default "/ws/terminal"), e.g. a computer's operator terminal
   * (/api/v1/computers/:id/terminal/ws). When set, only session, cols, rows, revision, extraParams
   * and api_key are sent (no cwd or agent params).
   */
  wsPath?: string;
  /** Extra query params for the WebSocket (with wsPath), e.g. { force: "1" }. */
  extraParams?: Record<string, string>;
  /** The WebSocket closed: its close code and reason (e.g. 4409 from the computer terminal). */
  onClose?: (code: number, reason: string) => void;
};

/**
 * Self-contained xterm.js terminal session.
 *
 * Owns its own xterm instance, FitAddon, ResizeObserver and WebSocket. The
 * websocket URL is keyed off `sessionId + revision` so the server can replay
 * the scrollback buffer when we reconnect (see `/ws/terminal` handler).
 */
export function TerminalSession({ sessionId, revision, cwd, active, agent, agentSessionId, agentCommand, cliAccount, harnessAgent, onConnectionChange, wsPath, extraParams, onClose }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  // xterm becomes "ready" one frame after mount, per (sessionId, revision).
  // Tracking which instance is ready means a new instance starts not-ready
  // without resetting state inside the mount effect.
  const instanceKey = `${sessionId}:${revision}`;
  const [readyKey, setReadyKey] = useState<string | null>(null);
  const ready = readyKey === instanceKey;
  const onConnRef = useRef(onConnectionChange);
  useEffect(() => { onConnRef.current = onConnectionChange; }, [onConnectionChange]);
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  const extraKey = extraParams ? JSON.stringify(extraParams) : "";

  // Mount the xterm instance once per (sessionId, revision). Bumping the
  // revision tears down the terminal and reconnects, which the server treats
  // as a fresh shell.
  useEffect(() => {
    const host = containerRef.current;
    if (!host) return;
    onConnRef.current("loading");

    const term = new Terminal({
      fontFamily: terminalFontFamily(),
      fontSize: terminalFontSize(),
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5_000,
      theme: terminalTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(host);
    const stopFollowing = followAppearance(term);

    termRef.current = term;
    fitRef.current = fit;

    // First fit once the host has its size from layout.
    requestAnimationFrame(() => {
      try { fit.fit(); } catch { /* host detached */ }
      setReadyKey(instanceKey);
    });

    // Re-fit on container resize (panel drag, window resize, etc.)
    const ro = new ResizeObserver(() => {
      try { fit.fit(); } catch { /* layout in flux */ }
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      stopFollowing();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [instanceKey]);

  const wsUrl = useMemo(() => {
    if (wsPath) {
      const url = new URL(websocketUrl(wsPath));
      url.searchParams.set("session", sessionId);
      url.searchParams.set("cols", "100");
      url.searchParams.set("rows", "30");
      url.searchParams.set("revision", String(revision));
      if (extraKey) for (const [k, v] of Object.entries(JSON.parse(extraKey) as Record<string, string>)) url.searchParams.set(k, v);
      if (config.apiKey) url.searchParams.set("api_key", config.apiKey);
      return url.toString();
    }
    const url = new URL(websocketUrl("/ws/terminal"));
    url.searchParams.set("session_id", sessionId);
    url.searchParams.set("cwd", cwd || ".");
    url.searchParams.set("cols", "100");
    url.searchParams.set("rows", "30");
    url.searchParams.set("revision", String(revision));
    if (agent && agent !== "terminal") url.searchParams.set("agent", agent);
    if (agentSessionId) url.searchParams.set("agent_session_id", agentSessionId);
    if (agentCommand && agentCommand.trim()) url.searchParams.set("agent_command", agentCommand.trim());
    if (cliAccount) url.searchParams.set("cli_account", cliAccount);
    if (harnessAgent) url.searchParams.set("harness_agent", harnessAgent);
    if (config.apiKey) url.searchParams.set("api_key", config.apiKey);
    return url.toString();
  }, [agent, agentSessionId, agentCommand, cliAccount, harnessAgent, cwd, sessionId, revision, wsPath, extraKey]);

  // WebSocket lifecycle — opens once xterm is ready, sends input + resize,
  // pipes pty output into the terminal.
  //
  // ⚠️ `active` is intentionally NOT in the deps list. The WS must persist
  // across tab switches (changing `active`); otherwise every nav between
  // right-panel tabs tears down the connection and the server replays the
  // full scrollback buffer on reattach — looking like a refresh. Focus and
  // re-fit on visibility live in a separate effect below.
  useEffect(() => {
    if (!ready) return;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;

    onConnRef.current("connecting");
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    socketRef.current = ws;

    const sendResize = () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };

    ws.addEventListener("open", () => {
      onConnRef.current("connected");
      sendResize();
    });
    ws.addEventListener("message", (event) => {
      const payload = typeof event.data === "string" ? event.data : new Uint8Array(event.data);
      term.write(payload);
    });
    ws.addEventListener("close", (event) => {
      onConnRef.current("closed");
      onCloseRef.current?.(event.code, event.reason);
    });
    ws.addEventListener("error", () => onConnRef.current("error"));

    const dataDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });
    const resizeDisposable = term.onResize(() => sendResize());

    return () => {
      dataDisposable.dispose();
      resizeDisposable.dispose();
      socketRef.current = null;
      ws.close();
    };
  }, [ready, wsUrl]);

  // When this pane becomes visible again, re-fit + focus + scroll-to-bottom.
  useEffect(() => {
    if (!active) return;
    const id = window.requestAnimationFrame(() => {
      try { fitRef.current?.fit(); } catch { /* hidden */ }
      termRef.current?.focus();
      termRef.current?.scrollToBottom();
    });
    return () => window.cancelAnimationFrame(id);
  }, [active]);

  return (
    <div
      className={cn(
        "absolute inset-0 transition-opacity duration-100 bg-card",
        active ? "z-10 opacity-100" : "z-0 opacity-0 pointer-events-none",
      )}
      aria-hidden={!active}
    >
      <div ref={containerRef} className="h-full min-h-0 w-full overflow-hidden" />
    </div>
  );
}

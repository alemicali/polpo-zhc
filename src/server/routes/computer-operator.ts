/**
 * Operator control of a remote computer (Daytona, E2B): files, computer use, SSH through the
 * tailnet and the operator terminals. Mounted next to computers.ts under /api/v1/computers.
 *
 *   GET    /computers/:id/files?path=&sizes=1     list a directory (default: the VM user's home): name, type, size, mtime, mode,
 *                                                 mount points and volumes (/volumes/*), the disk it is on (size, used, free);
 *                                                 sizes=1 also du of each entry (same disk, 25 s at most)
 *   GET    /computers/:id/files/content?path=     text preview (first 256 KB; binary: { binary: true }, download it)
 *   GET    /computers/:id/files/download?path=    the file itself (at most 50 MB)
 *   PUT    /computers/:id/files?path=&overwrite=1 upload (raw body, at most 25 MB); an existing file only with overwrite
 *   DELETE /computers/:id/files?path=             { confirm: true, recursive? }: delete (system directories never)
 *   POST   /computers/:id/files/mkdir             { path }
 *   POST   /computers/:id/files/move              { from, to, overwrite? }
 *   GET    /computers/:id/screenshot              PNG of its desktop (the live view's display; Daytona v2)
 *   POST   /computers/:id/input                   { action: click|double_click|right_click|move|type|key|scroll, x?, y?, text?, keys?, direction?, amount? }
 *   POST   /computers/:id/browser/open            { url }: a Chrome window on its desktop (the operator's own profile)
 *                                                 input and browser need the caller to hold the computer (POST /takeover first): 409 NOT_HELD otherwise
 *   GET    /computers/:id/ssh                     Tailscale SSH: the setting, the node, the ssh command, the policy rule (looks inside a running machine only)
 *   PUT    /computers/:id/ssh                     { enabled, allowed? }: save the setting and apply it now when the machine runs (else on its next start)
 *   GET    /computers/:id/terminal                the operator terminals open on it (WS /computers/:id/terminal/ws)
 *   DELETE /computers/:id/terminal/:session       close one (its shell is killed)
 *
 * Who: a person or an API client acting as the owner (an agent never: 403 FORBIDDEN; an MCP client
 * needs polpo:computers, checked by the MCP layer). Files are read from a running machine only (409
 * MACHINE_OFF: start it first). Every write, delete, input, browser open and SSH change goes in the
 * computer's activity (who, what path): never contents, keystrokes or text typed.
 */
import { Hono, type Context } from "hono";
import {
  COMPUTER_SSH_SOURCE_PATTERN, HOST_COMPUTER_ID, computerDesktopSize, isRemoteComputer, parseDesktopSize,
  type ComputerConfig, type PolpoEventMap, type PolpoSettings, type VaultStore,
} from "@polpo-ai/core";
import type { ComputerManager } from "../../sandbox/computers.js";
import { driverHost } from "../../sandbox/computers.js";
import type { RemoteDriver } from "../../sandbox/remote-adapters.js";
import { desktopUnsupported } from "../../sandbox/desktop.js";
import {
  OperatorError, UPLOAD_MAX_BYTES, deletePath, downloadFile, listDir, makeDir, movePath, openBrowser, parseInput, previewFile, screenshot, sendInput,
  uploadFile, type OperatorHost,
} from "../../sandbox/computer-operator.js";
import { applyComputerSsh, computerNodeName, computerSshPolicyRule, computerSshProblem, inspectComputerSsh, type ComputerSshStatus } from "../../sandbox/computer-ssh.js";
import type { ComputerTakeoverService } from "../../core/computer-takeover.js";
import { closeComputerTerminal, computerTerminalSessions } from "../computer-terminal-ws.js";

export interface ComputerOperatorRouteDeps {
  computers: () => ComputerConfig[];
  settings: () => PolpoSettings | undefined;
  manager: () => ComputerManager;
  /** Write settings.computers to polpo.json and reload the configuration. */
  save: (computers: ComputerConfig[]) => Promise<void>;
  emit: (payload: PolpoEventMap["computer:changed"]) => void;
  takeover?: () => ComputerTakeoverService | undefined;
  /** The signed-in person (member email), when members sign in. */
  member?: (c: Context) => string | undefined;
  /** Who the activity names: "person:ada@x", "polpo", "mcp:Claude"… */
  actor?: (c: Context) => string;
  /** False for a caller that may not operate computers (an agent). Default: allowed. */
  isOperator?: (c: Context) => boolean;
  instance?: () => string | undefined;
  vault?: () => VaultStore | undefined;
}

type Status = 400 | 403 | 404 | 409 | 413 | 500 | 502;

function fail(c: Context, status: Status, error: string, code?: string) {
  return c.json({ ok: false, error, ...(code ? { code } : {}) }, status);
}

const OPERATOR_STATUS: Record<string, Status> = {
  INVALID_PATH: 400, VALIDATION_ERROR: 400, NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, TOO_LARGE: 413,
  NOT_A_DIRECTORY: 400, IS_A_DIRECTORY: 400, NO_DISPLAY: 409, FAILED: 502,
};

const human = (n: number) => (n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/** A driver as the operator host (a timed-out command is exit 124). */
function hostOf(d: RemoteDriver): OperatorHost {
  return {
    exec: async (command, o) => {
      const r = await d.exec(command, o);
      return { exitCode: r.timedOut ? 124 : r.exitCode, stdout: r.stdout, stderr: r.stderr };
    },
    readFile: (p) => d.readFile(p),
    writeFile: (p, data) => d.writeFile(p, data),
  };
}

export function computerOperatorRoutes(deps: ComputerOperatorRouteDeps): Hono {
  const app = new Hono();

  const actorOf = (c: Context): string => {
    const a = deps.actor?.(c);
    if (a) return a.replace(/^person:/, "").replace(/^mcp:/, "MCP client ");
    return deps.member?.(c)?.toLowerCase() || "someone";
  };
  const personOf = (c: Context) => deps.member?.(c)?.toLowerCase() || "someone";

  /** The remote computer the caller may operate, or the refusal. */
  const target = (c: Context): ComputerConfig | Response => {
    if (deps.isOperator && !deps.isOperator(c)) return fail(c, 403, "Only a person (or the owner's API key / an MCP client with polpo:computers) can operate a computer: agents cannot", "FORBIDDEN");
    const id = c.req.param("id")!;
    if (id === HOST_COMPUTER_ID) return fail(c, 400, "\"host\" is this server: use Files and Terminal in the dashboard", "VALIDATION_ERROR");
    const computer = deps.computers().find((x) => x.id === id);
    if (!computer) return fail(c, 404, `There is no computer "${id}"`, "NOT_FOUND");
    if (!isRemoteComputer(computer)) return fail(c, 400, `"${id}" runs on this server: use Files and Terminal in the dashboard`, "VALIDATION_ERROR");
    return computer;
  };

  /** Run on the running machine (never starts it): 409 MACHINE_OFF otherwise. */
  const onMachine = async <T>(c: Context, computer: ComputerConfig, fn: (h: OperatorHost, d: RemoteDriver) => Promise<T>, o?: { passive?: boolean }): Promise<{ value: T } | Response> => {
    try {
      const out = await deps.manager().whenRunning(computer, async (d) => ({ value: await fn(hostOf(d), d) }), o);
      if (!out) return fail(c, 409, `Computer "${computer.id}" is not running: start it first`, "MACHINE_OFF");
      return out;
    } catch (err) {
      return errorOf(c, err);
    }
  };

  const errorOf = (c: Context, err: unknown) => {
    if (err instanceof OperatorError) return fail(c, OPERATOR_STATUS[err.code] ?? 500, err.message, err.code);
    return fail(c, 502, err instanceof Error ? err.message : String(err), "PROVIDER_ERROR");
  };

  const note = (computer: ComputerConfig, message: string, level: "info" | "warn" = "info") => {
    try { deps.manager().note(computer, level, message); } catch { /* never changes the operation */ }
    deps.emit({ id: computer.id, action: "updated" });
  };

  const confirmed = (c: Context, body: Record<string, unknown>) => body.confirm === true || c.req.query("confirm") === "true";
  const body = async (c: Context): Promise<Record<string, unknown>> => {
    const b = await c.req.json().catch(() => ({}));
    return b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {};
  };

  // ── Files ──

  app.get("/:id/files", async (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const sizes = c.req.query("sizes") === "1";
    const r = await onMachine(c, computer, async (h) => {
      let path = c.req.query("path");
      if (!path) {
        const home = await h.exec(`printf %s "$HOME"`, { timeoutMs: 10_000 });
        path = home.exitCode === 0 && home.stdout.startsWith("/") ? home.stdout.trim() : "/";
      }
      return listDir(h, path, { sizes });
    });
    return r instanceof Response ? r : c.json({ ok: true, data: r.value });
  });

  app.get("/:id/files/content", async (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const r = await onMachine(c, computer, (h) => previewFile(h, c.req.query("path")));
    return r instanceof Response ? r : c.json({ ok: true, data: r.value });
  });

  app.get("/:id/files/download", async (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const r = await onMachine(c, computer, (h) => downloadFile(h, c.req.query("path")));
    if (r instanceof Response) return r;
    const { bytes, mime, path } = r.value;
    const name = path.split("/").pop() || "file";
    return c.body(bytes as unknown as ArrayBuffer, 200, {
      "Content-Type": mime,
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": `attachment; filename="${name.replace(/["\\\r\n]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
  });

  app.put("/:id/files", async (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > UPLOAD_MAX_BYTES) return fail(c, 413, `Uploads through the API stop at ${human(UPLOAD_MAX_BYTES)}`, "TOO_LARGE");
    const buf = new Uint8Array(await c.req.arrayBuffer());
    if (buf.byteLength > UPLOAD_MAX_BYTES) return fail(c, 413, `Uploads through the API stop at ${human(UPLOAD_MAX_BYTES)}`, "TOO_LARGE");
    const overwrite = c.req.query("overwrite") === "1" || c.req.query("overwrite") === "true";
    const r = await onMachine(c, computer, (h) => uploadFile(h, c.req.query("path"), buf, { overwrite }));
    if (r instanceof Response) return r;
    note(computer, `${actorOf(c)} ${r.value.replaced ? "replaced" : "uploaded"} ${r.value.path} (${human(r.value.size)})`);
    return c.json({ ok: true, data: r.value }, r.value.replaced ? 200 : 201);
  });

  app.delete("/:id/files", async (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const b = await body(c);
    const path = c.req.query("path") ?? (typeof b.path === "string" ? b.path : undefined);
    if (!confirmed(c, b)) return fail(c, 400, `Deleting ${path ?? "a path"} on computer "${computer.id}" cannot be undone: send { "confirm": true }`, "CONFIRM_REQUIRED");
    const recursive = b.recursive === true || c.req.query("recursive") === "true";
    const r = await onMachine(c, computer, (h) => deletePath(h, path, { recursive }));
    if (r instanceof Response) return r;
    note(computer, `${actorOf(c)} deleted ${r.value.type === "dir" ? "the directory " : ""}${r.value.path}`, "warn");
    return c.json({ ok: true, data: { deleted: r.value.path, type: r.value.type } });
  });

  app.post("/:id/files/mkdir", async (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const b = await body(c);
    const r = await onMachine(c, computer, (h) => makeDir(h, b.path));
    if (r instanceof Response) return r;
    if (r.value.created) note(computer, `${actorOf(c)} created the directory ${r.value.path}`);
    return c.json({ ok: true, data: r.value }, r.value.created ? 201 : 200);
  });

  app.post("/:id/files/move", async (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const b = await body(c);
    const r = await onMachine(c, computer, (h) => movePath(h, b.from, b.to, { overwrite: b.overwrite === true }));
    if (r instanceof Response) return r;
    note(computer, `${actorOf(c)} moved ${r.value.from} to ${r.value.to}`);
    return c.json({ ok: true, data: r.value });
  });

  // ── Computer use ──

  const desktopTarget = (c: Context): ComputerConfig | Response => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const why = desktopUnsupported(computer);
    return why ? fail(c, 400, why, "VALIDATION_ERROR") : computer;
  };

  /** Input reaches the desktop only from the person holding it: never fight the agent. */
  const heldBy = (c: Context, computer: ComputerConfig): Response | undefined => {
    const control = deps.takeover?.()?.get(computer.id);
    if (!control) return fail(c, 409, "Take control is not available on this server", "NOT_AVAILABLE");
    if (control.holder !== "person") return fail(c, 409, `The agent holds computer "${computer.id}": take control first (POST /computers/${computer.id}/takeover)`, "NOT_HELD");
    if ((control.person ?? "someone") !== personOf(c)) return fail(c, 409, `${control.person ?? "Another person"} holds computer "${computer.id}": take control first (force takes it from them)`, "NOT_HELD");
    return undefined;
  };

  app.get("/:id/screenshot", async (c) => {
    const computer = desktopTarget(c);
    if (computer instanceof Response) return computer;
    // looking is not using: the live view polls this, and it must not keep the computer awake
    const r = await onMachine(c, computer, (h) => screenshot(h), { passive: true });
    if (r instanceof Response) return r;
    return c.body(r.value as unknown as ArrayBuffer, 200, { "Content-Type": "image/png", "Cache-Control": "no-store", "Content-Length": String(r.value.byteLength) });
  });

  app.post("/:id/input", async (c) => {
    const computer = desktopTarget(c);
    if (computer instanceof Response) return computer;
    const refused = heldBy(c, computer);
    if (refused) return refused;
    let input;
    try {
      input = parseInput(await body(c), parseDesktopSize(computerDesktopSize(computer))!);
    } catch (err) {
      return errorOf(c, err);
    }
    const r = await onMachine(c, computer, (h) => sendInput(h, input));
    if (r instanceof Response) return r;
    return c.json({ ok: true, data: { done: input.action, ...(input.x !== undefined ? { x: input.x, y: input.y } : {}) } });
  });

  app.post("/:id/browser/open", async (c) => {
    const computer = desktopTarget(c);
    if (computer instanceof Response) return computer;
    const refused = heldBy(c, computer);
    if (refused) return refused;
    const b = await body(c);
    const r = await onMachine(c, computer, (h) => openBrowser(h, b.url));
    if (r instanceof Response) return r;
    let host = "";
    try { host = new URL(r.value.url).host; } catch { /* parsed before */ }
    note(computer, `${actorOf(c)} opened ${host || "a page"} in a browser on its desktop`);
    return c.json({ ok: true, data: r.value });
  });

  // ── SSH through the tailnet ──

  const sshDeps = () => ({ settings: deps.settings(), instance: deps.instance?.(), vault: deps.vault?.() });
  const sshIdle = (computer: ComputerConfig, state: ComputerSshStatus["state"], error?: string): ComputerSshStatus => ({
    computerId: computer.id, enabled: computer.ssh?.enabled === true, allowed: computer.ssh?.allowed ?? [], state,
    node: computerNodeName(computer.id, deps.settings(), deps.instance?.()), policyRule: computerSshPolicyRule(computer, deps.settings()),
    checkedAt: new Date().toISOString(), ...(error ? { error } : {}),
    ...(state === "machine-off" && computer.ssh?.enabled ? { note: "It is applied when the computer starts or wakes" } : {}),
  });

  app.get("/:id/ssh", async (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const problem = computerSshProblem(computer, deps.settings());
    if (problem) return c.json({ ok: true, data: sshIdle(computer, "unavailable", problem) });
    try {
      const st = await deps.manager().whenRunning(computer, (d) => inspectComputerSsh(driverHost(d), computer, sshDeps()));
      return c.json({ ok: true, data: st ?? sshIdle(computer, "machine-off") });
    } catch (err) {
      return c.json({ ok: true, data: sshIdle(computer, "error", (err as Error).message) });
    }
  });

  app.put("/:id/ssh", async (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const b = await body(c);
    if (typeof b.enabled !== "boolean") return fail(c, 400, "enabled must be true or false", "VALIDATION_ERROR");
    let allowed = computer.ssh?.allowed;
    if (b.allowed !== undefined) {
      if (b.allowed !== null && (!Array.isArray(b.allowed) || b.allowed.some((a) => typeof a !== "string" || !COMPUTER_SSH_SOURCE_PATTERN.test(a.trim())))) {
        return fail(c, 400, "allowed must be a list of tailnet users (emails), group:<name>, tag:<name> or autogroup:<name>", "VALIDATION_ERROR");
      }
      allowed = b.allowed === null ? undefined : [...new Set((b.allowed as string[]).map((a) => a.trim().toLowerCase()))];
    }
    if (b.enabled) {
      const problem = computerSshProblem(computer, deps.settings());
      if (problem) return fail(c, 409, `SSH cannot be turned on for "${computer.id}": ${problem}`, "SSH_UNAVAILABLE");
    }
    const ssh = { enabled: b.enabled, ...(allowed?.length ? { allowed } : {}) };
    const next: ComputerConfig = { ...computer, ...(ssh.enabled || ssh.allowed ? { ssh } : {}) };
    if (!ssh.enabled && !ssh.allowed) delete next.ssh;
    await deps.save(deps.computers().map((x) => (x.id === computer.id ? next : x)));
    const changed = (computer.ssh?.enabled === true) !== b.enabled;
    let status: ComputerSshStatus;
    try {
      status = await deps.manager().whenRunning(next, (d) => applyComputerSsh(driverHost(d), next, sshDeps())) ?? sshIdle(next, "machine-off");
    } catch (err) {
      status = sshIdle(next, "error", (err as Error).message);
    }
    if (changed) {
      const what = b.enabled ? "turned SSH through the tailnet on" : "turned SSH through the tailnet off";
      const result = status.state === "on" ? `: ${status.command ?? status.node}` : status.state === "machine-off" ? " (applied when it starts)" : status.error ? `, but: ${status.error}` : "";
      note(next, `${actorOf(c)} ${what}${result}`, status.error ? "warn" : "info");
    } else deps.emit({ id: computer.id, action: "updated" });
    return c.json({ ok: true, data: status });
  });

  // ── Operator terminals ──

  app.get("/:id/terminal", (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    return c.json({ ok: true, data: { sessions: computerTerminalSessions(computer.id), path: `/api/v1/computers/${encodeURIComponent(computer.id)}/terminal/ws` } });
  });

  app.delete("/:id/terminal/:session", (c) => {
    const computer = target(c);
    if (computer instanceof Response) return computer;
    const session = c.req.param("session");
    if (!closeComputerTerminal(computer.id, session, `closed by ${actorOf(c)}`)) return fail(c, 404, `There is no terminal "${session}" on computer "${computer.id}"`, "NOT_FOUND");
    return c.json({ ok: true, data: { closed: session } });
  });

  return app;
}

import { describe, it, expect, afterEach } from "vitest";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { promisify } from "node:util";
import { FREE_PORT_FN, FREE_DAEMON_FN } from "../sandbox/port-strays.js";
import { desktopViewCommand, DESKTOP_WS_PORT, DESKTOP_VNC_PORT } from "../sandbox/desktop.js";
import {
  tailnetForwarderCommand, TAILNET_FORWARD_PORT, TAILNET_DAEMON_COMMAND, TAILNET_DIR, TAILNET_SOCKS_PORT, TAILNET_FREE_STRAYS,
} from "../sandbox/tailnet-egress.js";

const run = promisify(execFile);
const linux = process.platform === "linux";

/**
 * A process listening on a port (0: a free one) or on a Unix socket path (stands for a stray
 * websockify / forwarder / tailscaled). `port` is 0 for a socket.
 */
async function listener(at: number | string = 0): Promise<{ child: ChildProcess; port: number }> {
  const where = typeof at === "string" ? JSON.stringify(at) : `${at},'127.0.0.1'`;
  const child = spawn(process.execPath, ["-e", `const s=require('net').createServer().listen(${where},()=>console.log(typeof s.address()==='string'?0:s.address().port));setInterval(()=>{},1e6)`], { stdio: ["ignore", "pipe", "ignore"] });
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout!.once("data", (d) => resolve(Number(String(d).trim())));
    child.once("exit", () => reject(new Error("listener exited")));
  });
  return { child, port };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const exited = (c: ChildProcess) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once("exit", () => r())));

describe.runIf(linux)("freeport: strays on a helper's port are stopped before it starts", { timeout: 30_000 }, () => {
  const children: ChildProcess[] = [];
  let dir = "";
  afterEach(() => {
    for (const c of children.splice(0)) try { c.kill("SIGKILL"); } catch { /* gone */ }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("stops a listener the pid file does not name (a process that outlived a snapshot wake)", async () => {
    dir = mkdtempSync(join(tmpdir(), "freeport-"));
    const stray = await listener();
    children.push(stray.child);
    writeFileSync(join(dir, "ws.pid"), "999999\n"); // the pid file names a dead process
    await run("sh", ["-c", `D=${dir}; ${FREE_PORT_FN} freeport ${stray.port} "$D/ws.pid"; echo done`]);
    await exited(stray.child);
    expect(alive(stray.child.pid!)).toBe(false);
    expect(readFileSync(join(dir, "strays.log"), "utf8")).toMatch(new RegExp(`port ${stray.port}: stopped stray pid\\(s\\) ${stray.child.pid}`));
  });

  it("keeps the process the pid file names, and does nothing when the port is free", async () => {
    dir = mkdtempSync(join(tmpdir(), "freeport-"));
    const own = await listener();
    children.push(own.child);
    writeFileSync(join(dir, "ws.pid"), `${own.child.pid}\n`);
    const r = await run("sh", ["-c", `D=${dir}; ${FREE_PORT_FN} freeport ${own.port} "$D/ws.pid"; freeport 1 "$D/ws.pid"; echo ok`]);
    expect(r.stdout.trim()).toBe("ok"); // the shell itself is never matched
    expect(alive(own.child.pid!)).toBe(true);
    expect(existsSync(join(dir, "strays.log"))).toBe(false);
  });

  it("works under set -e (the tailnet commands)", async () => {
    dir = mkdtempSync(join(tmpdir(), "freeport-"));
    const stray = await listener();
    children.push(stray.child);
    const r = await run("sh", ["-c", `set -e; D=${dir}; ${FREE_PORT_FN} freeport ${stray.port} "$D/none.pid"; echo reached`]);
    expect(r.stdout.trim()).toBe("reached");
    await exited(stray.child);
  });
});

describe("the live view and the tailnet forwarder free their ports first", () => {
  it("websockify and x11vnc: strays stopped, and a started helper counts only when its own pid is alive", () => {
    const cmd = desktopViewCommand({ restart: false });
    expect(cmd).toContain(`freeport ${DESKTOP_WS_PORT} "$D/ws.pid"; `);
    expect(cmd).toContain(`freeport ${DESKTOP_VNC_PORT} "$D/vnc.pid"; `);
    expect(cmd.indexOf(`freeport ${DESKTOP_WS_PORT}`)).toBeLessThan(cmd.indexOf("nohup websockify"));
    // a stray still answering on the port is no longer read as "websockify started"
    expect(cmd).toMatch(/\{ alive "\$D\/ws\.pid" && node -e/);
    expect(cmd).toMatch(/\{ alive "\$D\/vnc\.pid" && node -e/);
  });

  it("the forwarder on 1081", () => {
    const cmd = tailnetForwarderCommand("100.81.50.5", 1080);
    expect(cmd).toContain(`freeport ${TAILNET_FORWARD_PORT} "$D/fwd.pid"; `);
    expect(cmd.indexOf(`freeport ${TAILNET_FORWARD_PORT}`)).toBeLessThan(cmd.indexOf("forwarder.mjs\" serve"));
  });
});

/** A free TCP port on 127.0.0.1 (stands for 1055 in a copy of the daemon command). */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = createServer().listen(0, "127.0.0.1", () => { const p = (srv.address() as { port: number }).port; srv.close(() => resolve(p)); });
  });
}

describe.runIf(linux)("freedaemon: strays on tailscaled's port and socket", { timeout: 30_000 }, () => {
  const children: ChildProcess[] = [];
  let dir = "";
  afterEach(() => {
    for (const c of children.splice(0)) try { c.kill("SIGKILL"); } catch { /* gone */ }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("stops a listener on the port and one on the socket path, never the pid file's process", async () => {
    dir = mkdtempSync(join(tmpdir(), "freedaemon-"));
    const onPort = await listener();
    const onSock = await listener(join(dir, "tailscaled.sock"));
    const own = await listener();
    children.push(onPort.child, onSock.child, own.child);
    writeFileSync(join(dir, "tailscaled.pid"), `${own.child.pid}\n`);
    const r = await run("sh", ["-c", `D=${dir}; ${FREE_DAEMON_FN} freedaemon ${onPort.port} "$D/tailscaled.sock" "$D/tailscaled.pid"; freedaemon ${own.port} "$D/none.sock" "$D/tailscaled.pid"; echo end`]);
    await exited(onPort.child);
    await exited(onSock.child);
    expect(alive(own.child.pid!)).toBe(true);
    const out = r.stdout.trim().split("\n");
    expect(out).toHaveLength(2);
    expect(out[1]).toBe("end");
    expect(out[0].trim().split(/\s+/).map(Number).sort()).toEqual([onPort.child.pid, onSock.child.pid].sort());
    expect(readFileSync(join(dir, "strays.log"), "utf8")).toMatch(new RegExp(`port ${onPort.port} / socket .*tailscaled\\.sock: stopped stray pid\\(s\\)`));
  });

  it("prints nothing and logs nothing when nothing holds them", async () => {
    dir = mkdtempSync(join(tmpdir(), "freedaemon-"));
    const r = await run("sh", ["-c", `D=${dir}; ${FREE_DAEMON_FN} freedaemon 1 "$D/none.sock" "$D/none.pid"`]);
    expect(r.stdout).toBe("");
    expect(existsSync(join(dir, "strays.log"))).toBe(false);
  });
});

describe.runIf(linux)("tailscaled starts although a stray holds its SOCKS5 port", { timeout: 30_000 }, () => {
  const children: ChildProcess[] = [];
  let dir = "";
  afterEach(() => {
    for (const c of children.splice(0)) try { c.kill("SIGKILL"); } catch { /* gone */ }
    const pidFile = join(dir, "d", "tailscaled.pid");
    if (dir && existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* gone */ }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * The real daemon command against a copy of its world: TAILNET_DIR in a temporary folder, a free
   * port for 1055, a fake tailscaled (node: listens on --socks5-server and --socket) first on PATH,
   * no sudo.
   */
  async function world() {
    dir = mkdtempSync(join(tmpdir(), "tsd-"));
    const d = join(dir, "d");
    const bin = join(dir, "bin");
    mkdirSync(d);
    mkdirSync(bin);
    const fake = join(bin, "tailscaled");
    writeFileSync(fake, `#!${process.execPath}
const net = require("net"); const a = process.argv.slice(2);
const socks = a.find((x) => x.startsWith("--socks5-server=")).split("=")[1].split(":");
const sock = a.find((x) => x.startsWith("--socket=")).slice(9);
net.createServer().listen(Number(socks[1]), socks[0], () => net.createServer().listen(sock));
setInterval(() => {}, 1e6);
`);
    chmodSync(fake, 0o755);
    const port = await freePort();
    const command = TAILNET_DAEMON_COMMAND.replaceAll(TAILNET_DIR, d).replaceAll(String(TAILNET_SOCKS_PORT), String(port)).replaceAll("sudo -n true", "false");
    const env = { ...process.env, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` };
    return { d, port, command, env };
  }

  it("a stray on the port is stopped, the daemon starts, and a second start keeps it", async () => {
    const { d, port, command, env } = await world();
    const stray = await listener(port);
    children.push(stray.child);
    writeFileSync(join(d, "tailscaled.pid"), "999999\n"); // the pid file names a dead process
    const r = await run("sh", ["-c", command], { env });
    expect(r.stdout).toContain(`tailscaled: stopped a stray holding port ${port} or its socket (pid(s) ${stray.child.pid})`);
    await exited(stray.child);
    const daemon = Number(readFileSync(join(d, "tailscaled.pid"), "utf8"));
    expect(daemon).not.toBe(stray.child.pid);
    expect(alive(daemon)).toBe(true);
    expect(existsSync(join(d, "tailscaled.sock"))).toBe(true);
    // the pid file's own daemon is never stopped: a second run leaves it alone
    const again = await run("sh", ["-c", command], { env });
    expect(again.stdout).toBe("");
    expect(alive(daemon)).toBe(true);
    expect(Number(readFileSync(join(d, "tailscaled.pid"), "utf8"))).toBe(daemon);
  });

  it("a stray holding only the socket is stopped too", async () => {
    const { d, command, env } = await world();
    const stray = await listener(join(d, "tailscaled.sock"));
    children.push(stray.child);
    const r = await run("sh", ["-c", command], { env });
    expect(r.stdout).toContain(`(pid(s) ${stray.child.pid})`);
    await exited(stray.child);
    expect(alive(Number(readFileSync(join(d, "tailscaled.pid"), "utf8")))).toBe(true);
  });
});

describe("the daemon start frees tailscaled's port and socket first", () => {
  it("only when the pid file's process is not alive, before the old socket is removed and before both start paths", () => {
    const cmd = TAILNET_DAEMON_COMMAND;
    expect(cmd).toContain(`if ! alive "$D/tailscaled.pid"; then ${TAILNET_FREE_STRAYS}rm -f "$SOCK" "$D/tailscaled.pid"; `);
    expect(TAILNET_FREE_STRAYS).toContain(`freedaemon ${TAILNET_SOCKS_PORT} "$SOCK" "$D/tailscaled.pid"`);
    expect(cmd.indexOf("freedaemon")).toBeLessThan(cmd.indexOf(`if [ -n "$NU" ]; then $S nohup`));
  });

  it("as root where it can (uid exemption: the stray may be the network user's or root's), and the state goes back to the network user", () => {
    expect(TAILNET_FREE_STRAYS).toContain(`R=""; [ "$(id -u)" = 0 ] || ! sudo -n true 2>/dev/null || R="sudo -n"; `);
    expect(TAILNET_FREE_STRAYS).toMatch(/ST=\$\(\$R env D="\$D" SOCK="\$SOCK" sh -c '/);
    expect(TAILNET_FREE_STRAYS).toContain(`$R rm -f "$SOCK" "$D/tailscaled.log"`);
    expect(TAILNET_FREE_STRAYS).toContain(`$R chown -R "$NU" "$D/net" 2>/dev/null; $R chmod 700 "$D/net"`);
    // by pid only: no pkill / killall / pgrep anywhere
    expect(TAILNET_DAEMON_COMMAND).not.toMatch(/pkill|killall|pgrep/);
  });
});

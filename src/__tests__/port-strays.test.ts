import { describe, it, expect, afterEach } from "vitest";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { FREE_PORT_FN } from "../sandbox/port-strays.js";
import { desktopViewCommand, DESKTOP_WS_PORT, DESKTOP_VNC_PORT } from "../sandbox/desktop.js";
import { tailnetForwarderCommand, TAILNET_FORWARD_PORT } from "../sandbox/tailnet-egress.js";

const run = promisify(execFile);
const linux = process.platform === "linux";

/** A process listening on a free port (stands for a stray websockify / forwarder). */
async function listener(): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port));setInterval(()=>{},1e6)"], { stdio: ["ignore", "pipe", "ignore"] });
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

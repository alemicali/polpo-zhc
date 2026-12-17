/**
 * SSH machines (computers of kind "ssh"): the connection settings, the adapter over a fake ssh
 * binary (a script that runs the remote command locally), the /computers routes and the MCP tools.
 * Nothing on the machine is ever deleted: remove only forgets it, stop / reset are refused.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerConfigError, computerPersistsLogins, isRemoteComputer, parseComputer, parseSshHostKey, sshAddress } from "@polpo-ai/core";
import { isRemoteSandboxProvider, resolveSandbox, type ComputerConfig } from "@polpo-ai/core/sandbox";
import { ComputerManager } from "../sandbox/computers.js";
import { SshAdapter, closeSshConnections, configureSshComputers, normalizePrivateKey, sshFingerprint, sshRemoteId } from "../sandbox/ssh-adapter.js";
import { computerRoutes, type ComputerRouteDeps } from "../server/routes/computers.js";
import { COMPUTER_LABEL } from "@polpo-ai/core/sandbox";

const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB-test-only\n-----END OPENSSH PRIVATE KEY-----";
const keyRef = { owner: "polpo-infra", service: "ovh-casa-ssh" };
const casa: ComputerConfig = parseComputer({ id: "casa", name: "Atlas", kind: "ssh", connection: { host: "203.0.113.10", user: "debian", keyRef } });

// ── the settings ─────────────────────────────────────────────────────────

describe("connection settings", () => {
  it("parses an SSH machine; defaults are not stored; it is a remote computer without a sign-in copy", () => {
    expect(parseComputer({ id: "casa", kind: "ssh", connection: { host: " vm.example.com ", port: 22, user: "root", keyRef } }))
      .toEqual({ id: "casa", name: "casa", kind: "ssh", connection: { host: "vm.example.com", keyRef } });
    expect(parseComputer({ id: "casa", kind: "ssh", connection: { host: "203.0.113.10", port: "2222", user: "debian", keyRef, hostKey: "SHA256:" + "a".repeat(43) } }).connection)
      .toEqual({ host: "203.0.113.10", port: 2222, user: "debian", keyRef, hostKey: "SHA256:" + "a".repeat(43) });
    expect(isRemoteComputer(casa)).toBe(true);
    expect(isRemoteSandboxProvider("ssh")).toBe(true);
    expect(computerPersistsLogins(casa)).toBe(false);
    expect(sshAddress(casa)).toBe("debian@203.0.113.10");
  });

  it("refuses a missing or malformed connection, a key instead of a vault reference, and machine fields an SSH machine has not", () => {
    const bad = (connection: unknown, extra: Record<string, unknown> = {}) => () => parseComputer({ id: "casa", kind: "ssh", connection, ...extra });
    expect(() => parseComputer({ id: "casa", kind: "ssh" })).toThrow(ComputerConfigError);
    expect(bad({ host: "debian@203.0.113.10", keyRef })).toThrow(/host name or an address only/);
    expect(bad({ host: "ssh://vm.example.com", keyRef })).toThrow(/host name or an address only/);
    expect(bad({ host: "bad host!", keyRef })).toThrow(/host name or an IP address/);
    expect(bad({ host: "vm.example.com", port: 70000, keyRef })).toThrow(/port/);
    expect(bad({ host: "vm.example.com", user: "Robert'); drop", keyRef })).toThrow(/user/);
    expect(bad({ host: "vm.example.com", keyRef: KEY })).toThrow(/never the key itself/);
    expect(bad({ host: "vm.example.com", keyRef, privateKey: KEY })).toThrow(/never the key itself/);
    expect(bad({ host: "vm.example.com" })).toThrow(/vault reference/);
    expect(bad({ host: "vm.example.com", keyRef, hostKey: "not a key" })).toThrow(/hostKey/);
    expect(bad({ host: "vm.example.com", keyRef }, { imageRef: { image: "x" } })).toThrow();
    expect(bad({ host: "vm.example.com", keyRef }, { lifecycle: { idleStopMinutes: 5 } })).toThrow();
    expect(bad({ host: "vm.example.com", keyRef }, { network: { mode: "deny" } })).toThrow();
    expect(() => parseComputer({ id: "nina", kind: "daytona", connection: { host: "vm.example.com", keyRef } })).toThrow(/connection/);
  });

  it("host keys: a known_hosts line, type + base64, or a fingerprint", () => {
    expect(parseSshHostKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl")).toMatchObject({ type: "ssh-ed25519" });
    expect(parseSshHostKey("203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl")).toMatchObject({ type: "ssh-ed25519" });
    expect(parseSshHostKey("SHA256:" + "b".repeat(43))).toEqual({ fingerprint: "SHA256:" + "b".repeat(43) });
    expect(parseSshHostKey("nope")).toBeUndefined();
    expect(normalizePrivateKey("a\\nb")).toBe("a\nb\n");
    expect(sshFingerprint("AAAA")).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
  });
});

// ── the adapter over a fake ssh ──────────────────────────────────────────

/** An ssh that logs its arguments, keeps a copy of the key it was given, and runs the remote command here. */
const FAKE_SSH = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_SSH_DIR/log"
for a in "$@"; do case "$a" in IdentityFile=*) f="\${a#IdentityFile=}"; cp "$f" "$FAKE_SSH_DIR/seen-key"; stat -c %a "$f" > "$FAKE_SSH_DIR/seen-mode";; esac; done
if [ -f "$FAKE_SSH_DIR/fail" ]; then echo "debian@203.0.113.10: Permission denied (publickey)." >&2; exit 255; fi
found=0; cmd=""
for a in "$@"; do if [ $found = 1 ]; then cmd="$a"; break; fi; [ "$a" = "--" ] && found=1; done
if [ $found = 0 ]; then case " $* " in *" -O "*) exit 0;; esac; sleep 20; exit 0; fi
export HOME="$FAKE_SSH_DIR/home"
exec bash -c "$cmd"
`;

let fake: string;
const vault = { get: async (owner: string, service: string) => owner === keyRef.owner && service === keyRef.service ? { credentials: { privateKey: KEY } } : undefined };
let computers: ComputerConfig[] = [casa];

beforeAll(() => {
  fake = mkdtempSync(join(tmpdir(), "polpo-fake-ssh-"));
  mkdirSync(join(fake, "home"), { recursive: true });
  writeFileSync(join(fake, "ssh"), FAKE_SSH, { mode: 0o755 });
  chmodSync(join(fake, "ssh"), 0o755);
  process.env.FAKE_SSH_DIR = fake;
});
afterAll(() => { closeSshConnections(); rmSync(fake, { recursive: true, force: true }); delete process.env.FAKE_SSH_DIR; });

const dirs: string[] = [];
afterEach(() => {
  closeSshConnections();
  rmSync(join(fake, "fail"), { force: true });
  rmSync(join(fake, "log"), { force: true });
  computers = [casa];
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function configure() {
  const stateDir = mkdtempSync(join(tmpdir(), "polpo-ssh-state-"));
  dirs.push(stateDir);
  configureSshComputers({ vaultStore: vault as never, computers: () => computers, stateDir, sshBinary: join(fake, "ssh") });
  return stateDir;
}
const log = () => existsSync(join(fake, "log")) ? readFileSync(join(fake, "log"), "utf8") : "";

describe("SshAdapter", () => {
  it("connects with the key from the vault (a 0600 file, BatchMode, its own known_hosts, multiplexed) and runs commands, files and timeouts", async () => {
    const stateDir = configure();
    const d = await new SshAdapter().connect(sshRemoteId("casa"));
    expect(d.remoteId).toBe("ssh:casa");
    expect(readFileSync(join(fake, "seen-key"), "utf8")).toBe(`${KEY}\n`);
    expect(readFileSync(join(fake, "seen-mode"), "utf8").trim()).toBe("600");
    const args = log();
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("IdentitiesOnly=yes");
    expect(args).toContain("StrictHostKeyChecking=accept-new");
    expect(args).toContain(`UserKnownHostsFile=${stateDir}/casa-`);
    expect(args).toContain("ControlMaster=auto");
    expect(args).toContain("-l debian");
    expect(args).not.toContain(KEY);

    const r = await d.exec("echo \"$GREETING from $(pwd)\"; echo oops >&2; exit 3", { cwd: fake, env: { GREETING: "ciao" } });
    expect(r).toMatchObject({ exitCode: 3, stdout: `ciao from ${fake}\n`, stderr: "oops\n" });
    // the command and its env go on stdin, never in the arguments
    expect(log()).not.toContain("ciao");

    const file = join(fake, "home", "sub", "f.txt");
    await d.writeFile(file, new TextEncoder().encode("hello"));
    expect(new TextDecoder().decode(await d.readFile(file))).toBe("hello");

    const slow = await d.exec("sleep 5", { timeoutMs: 1000 });
    expect(slow.exitCode).toBe(124);
    expect(slow.timedOut).toBe(true);
  }, 20_000);

  it("a pinned host key goes in its own known_hosts with strict checking", async () => {
    computers = [{ ...casa, connection: { ...casa.connection!, hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl" } }];
    configure();
    await new SshAdapter().connect(sshRemoteId("casa"));
    expect(log()).toContain("StrictHostKeyChecking=yes");
    expect(log()).toContain("HostKeyAlias=polpo-computer-casa");
  });

  it("a refused key: a clear error, never the key; list says unreachable, then running once it answers", async () => {
    configure();
    writeFileSync(join(fake, "fail"), "");
    const err = await new SshAdapter().connect(sshRemoteId("casa")).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/refused the key.*authorized_keys/);
    expect((err as Error).message).not.toContain("PRIVATE KEY");
    const label = { [COMPUTER_LABEL]: "lumea:casa" };
    expect((await new SshAdapter().list(label))[0]).toMatchObject({ remoteId: "ssh:casa", state: "unreachable" });
    closeSshConnections();
    rmSync(join(fake, "fail"));
    expect((await new SshAdapter().list(label))[0]).toMatchObject({ state: "running" });
    // the reconcile of every computer lists nothing (SSH machines are checked when used)
    expect(await new SshAdapter().list({ "polpo-scope": "computer" })).toEqual([]);
  });

  it("a vault entry without a private key is a clear error", async () => {
    computers = [{ ...casa, connection: { ...casa.connection!, keyRef: { owner: "polpo-infra", service: "missing" } } }];
    configure();
    await expect(new SshAdapter().connect(sshRemoteId("casa"))).rejects.toThrow(/holds no private key/);
  });

  it("a detached process: started, followed, its exit code read; remove deletes nothing on the machine", async () => {
    configure();
    const d = await new SshAdapter().connect(sshRemoteId("casa"));
    const p = await d.spawn!("echo out-line; echo err-line >&2; exit 7", { cwd: fake });
    const chunks: string[] = [];
    const reader = p.stdout.getReader();
    const read = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) break; chunks.push(new TextDecoder().decode(value)); } })();
    expect((await p.wait()).exitCode).toBe(7);
    await read;
    expect(chunks.join("")).toContain("out-line");
    const before = log();
    await new SshAdapter().remove(sshRemoteId("casa"));
    const after = log().slice(before.length);
    // only the shared connection is told to close: no command runs on the machine
    expect(after).not.toMatch(/ -- /);
    expect(existsSync(join(fake, "home", ".cache", "polpo", "procs"))).toBe(true);
  }, 30_000);

  it("is never created: create() needs an SSH computer", async () => {
    configure();
    await expect(new SshAdapter().create({ labels: {}, sandbox: {} } as never)).rejects.toThrow(/never created/);
  });
});

// ── routes ───────────────────────────────────────────────────────────────

function makeApp() {
  configure();
  const polpoDir = mkdtempSync(join(tmpdir(), "polpo-ssh-routes-"));
  dirs.push(polpoDir);
  const manager = new ComputerManager(polpoDir, { adapter: () => new SshAdapter() });
  const state = { computers: [...computers], events: [] as unknown[] };
  computers = state.computers;
  const deps: ComputerRouteDeps = {
    computers: () => state.computers,
    settings: () => ({}) as never,
    agents: async () => [],
    manager: () => manager,
    save: async (list) => { state.computers = list; computers = list; },
    sandboxFor: (computer) => resolveSandbox({}, { scope: "task", computers: { computers: [computer], defaultComputer: computer.id, allowed: [computer.id] } }),
    emit: (payload) => state.events.push(payload),
    tasks: async () => [],
    harnessSessions: () => [],
    loads: async () => new Map(),
  } as ComputerRouteDeps;
  return { app: computerRoutes(deps), state };
}
const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("/computers with an SSH machine", () => {
  it("creates it (validated), start checks the connection, stop/restart/reset/recover are refused, delete only forgets it", async () => {
    computers = [];
    const t = makeApp();
    const bad = await t.app.request("/", json({ id: "casa", kind: "ssh", connection: { host: "203.0.113.10", keyRef: KEY } }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/never the key itself/);

    const created = await t.app.request("/", json({ id: "casa", name: "Atlas", kind: "ssh", connection: { host: "203.0.113.10", user: "debian", keyRef } }));
    expect(created.status).toBe(201);
    expect((await created.json()).data).toMatchObject({ kind: "ssh", connection: { host: "203.0.113.10", user: "debian", keyRef } });

    const started = await t.app.request("/casa/start", { method: "POST" });
    expect(started.status).toBe(200);
    expect((await started.json()).data.status).toBe("running");

    for (const op of ["stop", "restart", "reset", "recover"]) {
      const r = await t.app.request(`/casa/${op}`, json({ confirm: true, force: true }));
      expect(r.status).toBe(400);
      const body = await r.json();
      expect(body.code).toBe("NOT_SUPPORTED");
    }

    writeFileSync(join(fake, "fail"), "");
    closeSshConnections();
    const down = await t.app.request("/casa/start", { method: "POST" });
    expect(down.status).toBe(409);
    expect((await down.json()).code).toBe("UNREACHABLE");
    rmSync(join(fake, "fail"));

    const noConfirm = await t.app.request("/casa", { method: "DELETE" });
    expect((await noConfirm.json()).error).toMatch(/nothing on it is deleted/);
    const before = log();
    const deleted = await t.app.request("/casa", json({ confirm: true }, "DELETE"));
    expect(deleted.status).toBe(200);
    expect(t.state.computers).toEqual([]);
    expect(log().slice(before.length)).not.toMatch(/ -- /);
  }, 30_000);
});

// ── MCP ──────────────────────────────────────────────────────────────────

describe("MCP polpo_computer_save / control with an SSH machine", () => {
  it("creates it with kind ssh and connection, shows the address, refuses stop", async () => {
    computers = [];
    const t = makeApp();
    const { handleMcpRequest } = await import("../server/mcp.js");
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await t.app.request(path.replace(/^\/api\/v1\/computers/, "") || "/", { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
    };
    const deps = { api, version: "x", toolsets: ["computers"], principal: { kind: "oauth" as const, actor: "test", scopes: ["polpo"] } };
    const call = async (name: string, args: Record<string, unknown>) => (await (await handleMcpRequest(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }), deps as never)).json()).result;
    const saved = await call("polpo_computer_save", { id: "casa", name: "Atlas", kind: "ssh", connection: { host: "203.0.113.10", user: "debian", keyRef } });
    expect(saved.isError).toBeFalsy();
    expect(saved.content[0].text).toContain("debian@203.0.113.10");
    expect(t.state.computers[0]).toMatchObject({ kind: "ssh", connection: { host: "203.0.113.10" } });
    const stop = await call("polpo_computer_control", { id: "casa", action: "stop" });
    expect(stop.isError).toBe(true);
    expect(stop.content[0].text).toMatch(/SSH machine/i);
  }, 30_000);
});

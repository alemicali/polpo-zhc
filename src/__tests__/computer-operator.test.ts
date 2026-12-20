/**
 * Operator control of remote computers: path safety, the file routes (list, preview, download,
 * upload, delete with confirm, mkdir, move) against a machine whose commands run in a local shell,
 * who may operate (agents never), input only while the caller holds control, activity logging,
 * SSH through the tailnet (validation, saving, applying on a mock VM) and the operator terminal's
 * WebSocket (busy confirm, activity, no server environment).
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { parseComputer, resolveSandbox, type ComputerConfig, type RemoteSandboxProvider } from "@polpo-ai/core/sandbox";
import { ComputerManager } from "../sandbox/computers.js";
import { computerOperatorRoutes, type ComputerOperatorRouteDeps } from "../server/routes/computer-operator.js";
import { INPUT_ACTIONS, OperatorError, inputCommand, parseInput, parseListing, safeRemotePath } from "../sandbox/computer-operator.js";
import { applyComputerSsh, computerSshProblem, SSH_INSPECT_COMMAND } from "../sandbox/computer-ssh.js";
import { attachComputerTerminalWebSocket, TERMINAL_BUSY_CLOSE, computerTerminalSessions } from "../server/computer-terminal-ws.js";
import type { CreateSpec, RemoteAdapter, RemoteDriver, RemotePty, RemoteVmSummary } from "../sandbox/remote-adapters.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };

/** A machine whose commands run in a local bash (the real find/stat/rm…), files on the local disk. */
function localDriver(id: string, log: string[]): RemoteDriver {
  return {
    remoteId: id,
    exec: (command, o) => new Promise((resolve) => {
      log.push(command);
      execFile("bash", ["-c", command], { timeout: o.timeoutMs ?? 30_000, maxBuffer: 32 * 1024 * 1024, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" } }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
        resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
      });
    }),
    readFile: async (p) => new Uint8Array(readFileSync(p)),
    writeFile: async (p, data) => { writeFileSync(p, data); },
    suspend: async () => {}, resume: async () => {}, destroy: async () => {},
  };
}

class LocalProvider implements RemoteAdapter {
  readonly fastSuspend = false;
  machines = new Map<string, { state: string; labels: Record<string, string> }>();
  log: string[] = [];
  private n = 0;
  constructor(readonly provider: RemoteSandboxProvider) {}
  async create(spec: CreateSpec) { const id = `m-${++this.n}`; this.machines.set(id, { state: "started", labels: spec.labels }); return localDriver(id, this.log); }
  connects: Array<{ timeoutMs?: number; passive?: boolean } | undefined> = [];
  async connect(id: string, o?: { timeoutMs?: number; passive?: boolean }) { this.connects.push(o); this.machines.get(id)!.state = "started"; return localDriver(id, this.log); }
  async list(labels: Record<string, string>): Promise<RemoteVmSummary[]> {
    return [...this.machines.entries()].filter(([, m]) => Object.entries(labels).every(([k, v]) => m.labels[k] === v)).map(([remoteId, m]) => ({ remoteId, state: m.state, labels: m.labels }));
  }
  async remove(id: string) { this.machines.delete(id); }
  async suspendById(id: string) { this.machines.get(id)!.state = "stopped"; }
}

type Control = { holder: "agent" | "person"; person?: string };

function makeApp(o: { computers?: ComputerConfig[]; operator?: boolean; member?: string; control?: Control; settings?: Record<string, unknown> } = {}) {
  const polpoDir = tmp("polpo-operator-");
  const provider = new LocalProvider("daytona");
  const manager = new ComputerManager(polpoDir, { adapter: () => provider });
  const state = { computers: [...(o.computers ?? [{ id: "nina", name: "Nina", kind: "daytona" } as ComputerConfig])], events: [] as unknown[], control: o.control ?? { holder: "agent" } as Control };
  const deps: ComputerOperatorRouteDeps = {
    computers: () => state.computers,
    settings: () => (o.settings ?? {}) as never,
    manager: () => manager,
    save: async (list) => { state.computers = list; },
    emit: (e) => state.events.push(e),
    takeover: () => ({ get: (id: string) => ({ computerId: id, ...state.control, requests: [], open: [] }) }) as never,
    member: () => o.member,
    actor: () => (o.member ? `person:${o.member}` : "person:dashboard"),
    isOperator: () => o.operator !== false,
    instance: () => "acme",
  };
  const start = async (id = "nina") => {
    const c = state.computers.find((x) => x.id === id)!;
    await manager.start(c, resolveSandbox({}, { scope: "task", computers: { computers: [c], defaultComputer: c.id, allowed: [c.id] } }) as never);
  };
  return { app: computerOperatorRoutes(deps), state, manager, provider, start };
}

const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const activity = (m: ComputerManager, id = "nina") => m.detail(id).activity.map((a) => a.message ?? "");
/** The activity is written asynchronously (a locked file update). */
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("safeRemotePath", () => {
  it("accepts absolute normalized paths and drops a trailing slash", () => {
    expect(safeRemotePath("/")).toBe("/");
    expect(safeRemotePath("/home/daytona/")).toBe("/home/daytona");
    expect(safeRemotePath("/volumes/data/a b.txt")).toBe("/volumes/data/a b.txt");
  });
  it.each([
    ["relative", "home/x"], ["dot-dot", "/home/../etc/passwd"], ["dot", "/home/./x"], ["double slash", "//etc"], ["inner double slash", "/home//x"],
    ["NUL", "/home/x\u0000y"], ["newline", "/home/x\ny"], ["empty", ""], ["not a string", 42], ["too long", `/${"a".repeat(5000)}`],
  ])("refuses %s", (_label, path) => {
    expect(() => safeRemotePath(path)).toThrow(OperatorError);
  });
});

describe("parseListing", () => {
  it("reads find records, the disk and the mounts (volumes highlighted)", () => {
    const out = "d\t4096\t1700000000.5\t755\t\tdata\0f\t12\t1700000001\t644\t\tnotes.txt\0l\t5\t1700000002\t777\t/etc/x\tlink\0"
      + "\n---df---\n/dev/sda1 100 40 60 40% /\n\n---mounts---\n/\n/volumes/data\n/proc\n";
    const l = parseListing("/volumes", out);
    expect(l.entries.map((e) => [e.name, e.type])).toEqual([["data", "dir"], ["notes.txt", "file"], ["link", "link"]]);
    expect(l.entries[0]).toMatchObject({ path: "/volumes/data", mount: true, volume: true, mode: "755" });
    expect(l.entries[2]!.target).toBe("/etc/x");
    expect(l.disk).toEqual({ mount: "/", sizeBytes: 100, usedBytes: 40, availBytes: 60, usedPercent: 40 });
    expect(l.mounts).toEqual(["/volumes/data"]);
    expect(l.parent).toBe("/");
  });
});

describe("input", () => {
  it("validates actions and coordinates against the screen", () => {
    expect(parseInput({ action: "click", x: 10, y: 20 }, [1280, 800])).toEqual({ action: "click", x: 10, y: 20 });
    expect(() => parseInput({ action: "click", x: 1280, y: 1 }, [1280, 800])).toThrow(/x must be/);
    expect(() => parseInput({ action: "click", x: 3 }, [1280, 800])).toThrow(/both x and y/);
    expect(() => parseInput({ action: "move" }, [1280, 800])).toThrow(/move needs/);
    expect(() => parseInput({ action: "type" }, [1280, 800])).toThrow(/text/);
    expect(() => parseInput({ action: "key", keys: "ctrl+l; rm -rf /" }, [1280, 800])).toThrow(/keys/);
    expect(() => parseInput({ action: "hack" }, [1280, 800])).toThrow(/action must be/);
    expect(INPUT_ACTIONS).toContain("scroll");
  });
  it("quotes typed text (no shell injection)", () => {
    const cmd = inputCommand({ action: "type", text: "it's $(whoami) `id`" });
    expect(cmd).toContain(`xdotool type --delay 12 -- 'it'\\''s $(whoami) \`id\`'`);
  });
});

describe("file routes", () => {
  it("refuses agents, \"host\", unknown and host-kind computers", async () => {
    const agent = makeApp({ operator: false });
    expect((await agent.app.request("/nina/files?path=/tmp")).status).toBe(403);
    const t = makeApp({ computers: [{ id: "desk", name: "Desk", kind: "host" } as ComputerConfig] });
    expect((await t.app.request("/host/files")).status).toBe(400);
    expect((await t.app.request("/ghost/files")).status).toBe(404);
    expect((await t.app.request("/desk/files")).status).toBe(400);
  });

  it("reads only a running machine (409 MACHINE_OFF, never starts it)", async () => {
    const t = makeApp();
    const res = await t.app.request("/nina/files?path=/tmp");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("MACHINE_OFF");
    expect(t.provider.machines.size).toBe(0);
  });

  it("lists a directory with sizes, the disk and refuses unsafe paths", async () => {
    const t = makeApp();
    await t.start();
    const root = tmp("polpo-tree-");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "big.bin"), Buffer.alloc(5000));
    writeFileSync(join(root, "a.txt"), "hello");
    const res = await t.app.request(`/nina/files?path=${encodeURIComponent(root)}&sizes=1`);
    expect(res.status).toBe(200);
    const l = (await res.json()).data;
    expect(l.path).toBe(root);
    expect(l.entries.map((e: { name: string }) => e.name).sort()).toEqual(["a.txt", "sub"]);
    expect(l.entries.find((e: { name: string }) => e.name === "a.txt")).toMatchObject({ type: "file", size: 5 });
    expect(l.entries.find((e: { name: string }) => e.name === "sub").totalSize).toBeGreaterThanOrEqual(5000);
    expect(l.disk.sizeBytes).toBeGreaterThan(0);
    const bad = await t.app.request(`/nina/files?path=${encodeURIComponent(`${root}/../etc`)}`);
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe("INVALID_PATH");
    expect((await t.app.request(`/nina/files?path=${encodeURIComponent(join(root, "missing"))}`)).status).toBe(404);
  });

  it("uploads (overwrite only when asked), previews, downloads, moves, makes directories and deletes with confirm, logging each change", async () => {
    const t = makeApp({ member: "ada@example.com" });
    await t.start();
    const root = tmp("polpo-files-");
    const file = join(root, "dir", "note.txt");
    const up = await t.app.request(`/nina/files?path=${encodeURIComponent(file)}`, { method: "PUT", body: "ciao", headers: { "content-type": "application/octet-stream" } });
    expect(up.status).toBe(201);
    expect(readFileSync(file, "utf8")).toBe("ciao");
    const again = await t.app.request(`/nina/files?path=${encodeURIComponent(file)}`, { method: "PUT", body: "x" });
    expect(again.status).toBe(409);
    expect((await t.app.request(`/nina/files?path=${encodeURIComponent(file)}&overwrite=1`, { method: "PUT", body: "ciao mondo" })).status).toBe(200);

    const preview = (await (await t.app.request(`/nina/files/content?path=${encodeURIComponent(file)}`)).json()).data;
    expect(preview).toMatchObject({ text: "ciao mondo", binary: false, truncated: false, size: 10 });
    writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    expect((await (await t.app.request(`/nina/files/content?path=${encodeURIComponent(join(root, "bin.dat"))}`)).json()).data).toMatchObject({ binary: true });
    const dl = await t.app.request(`/nina/files/download?path=${encodeURIComponent(file)}`);
    expect(dl.headers.get("content-disposition")).toContain("note.txt");
    expect(await dl.text()).toBe("ciao mondo");

    expect((await t.app.request("/nina/files/mkdir", json({ path: join(root, "made") }))).status).toBe(201);
    expect(existsSync(join(root, "made"))).toBe(true);
    const moved = await t.app.request("/nina/files/move", json({ from: file, to: join(root, "made", "note.txt") }));
    expect(moved.status).toBe(200);
    expect(existsSync(join(root, "made", "note.txt"))).toBe(true);

    const noConfirm = await t.app.request(`/nina/files?path=${encodeURIComponent(join(root, "made"))}`, json({}, "DELETE"));
    expect((await noConfirm.json()).code).toBe("CONFIRM_REQUIRED");
    const notEmpty = await t.app.request(`/nina/files?path=${encodeURIComponent(join(root, "made"))}`, json({ confirm: true }, "DELETE"));
    expect(notEmpty.status).toBe(409);
    expect((await t.app.request(`/nina/files?path=${encodeURIComponent(join(root, "made"))}`, json({ confirm: true, recursive: true }, "DELETE"))).status).toBe(200);
    expect(existsSync(join(root, "made"))).toBe(false);
    const system = await t.app.request("/nina/files?path=/etc", json({ confirm: true, recursive: true }, "DELETE"));
    expect(system.status).toBe(403);

    await settle();
    const lines = activity(t.manager);
    expect(lines.some((l) => l.startsWith(`ada@example.com uploaded ${file}`))).toBe(true);
    expect(lines.some((l) => l.startsWith(`ada@example.com replaced ${file}`))).toBe(true);
    expect(lines.some((l) => l.includes("moved") && l.includes("note.txt"))).toBe(true);
    expect(lines.some((l) => l.includes("deleted the directory"))).toBe(true);
    // never contents
    expect(lines.join("\n")).not.toContain("ciao");
    expect(t.state.events.some((e) => (e as { action?: string }).action === "updated")).toBe(true);
  });
});

describe("computer use", () => {
  it("input needs the caller to hold the computer, and a desktop (Daytona)", async () => {
    const t = makeApp({ member: "ada@example.com" });
    await t.start();
    const held = await t.app.request("/nina/input", json({ action: "click", x: 1, y: 1 }));
    expect(held.status).toBe(409);
    expect((await held.json()).code).toBe("NOT_HELD");
    t.state.control = { holder: "person", person: "bob@example.com" };
    expect((await (await t.app.request("/nina/input", json({ action: "click", x: 1, y: 1 }))).json()).code).toBe("NOT_HELD");
    expect((await (await t.app.request("/nina/browser/open", json({ url: "https://example.com" }))).json()).code).toBe("NOT_HELD");
    t.state.control = { holder: "person", person: "ada@example.com" };
    const bad = await t.app.request("/nina/input", json({ action: "click", x: 99999, y: 1 }));
    expect(bad.status).toBe(400);
    // held: the command reaches the machine (no display here: 409 NO_DISPLAY, after the xdotool command was sent)
    const r = await t.app.request("/nina/input", json({ action: "type", text: "hello" }));
    expect([200, 409]).toContain(r.status);
    expect(t.provider.log.some((c) => c.includes("xdotool type"))).toBe(true);
    const e2b = makeApp({ computers: [{ id: "eva", name: "Eva", kind: "e2b" } as ComputerConfig], control: { holder: "person", person: "someone" } });
    expect((await e2b.app.request("/eva/input", json({ action: "click", x: 1, y: 1 }))).status).toBe(400);
    expect((await e2b.app.request("/eva/screenshot")).status).toBe(400);
  });

  it("a screenshot only looks: it does not touch lastUsedAt or re-arm the machine's timeout", async () => {
    const t = makeApp();
    await t.start();
    await settle();
    const before = t.manager.live("nina").lastUsedAt;
    expect(before).toBeTruthy();
    t.provider.connects.length = 0;
    await new Promise((r) => setTimeout(r, 20));
    const r = await t.app.request("/nina/screenshot");
    expect([200, 409]).toContain(r.status); // no display here: NO_DISPLAY after the command reached the machine
    expect(t.provider.log.some((c) => c.includes("scrot"))).toBe(true);
    expect(t.provider.connects).toEqual([expect.objectContaining({ passive: true })]);
    await settle();
    expect(t.manager.live("nina").lastUsedAt).toBe(before);
  });

  it("browser/open accepts only http(s)", async () => {
    const t = makeApp({ control: { holder: "person", person: "someone" } });
    await t.start();
    expect((await t.app.request("/nina/browser/open", json({ url: "file:///etc/passwd" }))).status).toBe(400);
  });
});

describe("SSH through the tailnet", () => {
  const tailscale = { tailscale: { authKey: { owner: "ops", service: "tailscale" }, tags: ["tag:polpo-sandbox"] } };

  it("the setting parses, and is refused without settings.tailscale or on host", () => {
    expect(parseComputer({ id: "nina", kind: "daytona", ssh: { enabled: true, allowed: ["Ada@Example.com", "tag:laptop"] } }).ssh).toEqual({ enabled: true, allowed: ["ada@example.com", "tag:laptop"] });
    expect(() => parseComputer({ id: "nina", kind: "daytona", ssh: { enabled: "yes" } })).toThrow(/ssh.enabled/);
    expect(() => parseComputer({ id: "nina", kind: "daytona", ssh: { enabled: true, allowed: ["not valid"] } })).toThrow(/ssh.allowed/);
    expect(() => parseComputer({ id: "desk", kind: "host", ssh: { enabled: true } })).toThrow(/host/);
    expect(parseComputer({ id: "nina", kind: "daytona", ssh: { enabled: false } }).ssh).toBeUndefined();
    expect(computerSshProblem({ id: "nina", kind: "daytona" }, {})).toMatch(/settings.tailscale/);
    expect(computerSshProblem({ id: "nina", kind: "daytona", network: { mode: "deny" } }, tailscale as never)).toMatch(/no network/);
    expect(computerSshProblem({ id: "nina", kind: "daytona" }, tailscale as never)).toBeNull();
  });

  it("PUT /ssh validates, saves and applies later when the machine is off", async () => {
    const off = makeApp();
    const refused = await off.app.request("/nina/ssh", json({ enabled: true }, "PUT"));
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("SSH_UNAVAILABLE");
    const t = makeApp({ settings: tailscale });
    expect((await t.app.request("/nina/ssh", json({ enabled: "yes" }, "PUT"))).status).toBe(400);
    expect((await t.app.request("/nina/ssh", json({ enabled: true, allowed: ["bad entry"] }, "PUT"))).status).toBe(400);
    const res = await t.app.request("/nina/ssh", json({ enabled: true, allowed: ["ada@example.com"] }, "PUT"));
    const s = (await res.json()).data;
    expect(s).toMatchObject({ enabled: true, state: "machine-off", allowed: ["ada@example.com"], node: "polpo-sbx-acme-nina" });
    expect(s.policyRule).toEqual({ action: "accept", src: ["ada@example.com"], dst: ["tag:polpo-sandbox"], users: ["root", "autogroup:nonroot"] });
    expect(t.state.computers[0]!.ssh).toEqual({ enabled: true, allowed: ["ada@example.com"] });
    await settle();
    expect(activity(t.manager).some((l) => l.includes("turned SSH through the tailnet on") && l.includes("applied when it starts"))).toBe(true);
    // off again: the setting goes away
    await t.app.request("/nina/ssh", json({ enabled: false, allowed: null }, "PUT"));
    expect(t.state.computers[0]!.ssh).toBeUndefined();
  });

  /** A VM where Tailscale is scripted: not installed, then up, then SSH on. */
  function mockVm(o: { setFails?: boolean } = {}) {
    const vm = { bin: false, daemon: false, up: false, ssh: false, upArgs: "", files: new Map<string, string>(), commands: [] as string[] };
    const status = () => JSON.stringify({ BackendState: vm.up ? "Running" : "NeedsLogin", Self: { HostName: "polpo-sbx-acme-nina", DNSName: "polpo-sbx-acme-nina.tail1.ts.net.", TailscaleIPs: ["100.80.1.2"] } });
    const host = {
      exec: async (command: string) => {
        vm.commands.push(command);
        if (command === SSH_INSPECT_COMMAND) {
          return { exitCode: 0, stderr: "", stdout: `user=daytona\n${vm.daemon ? `daemon=1\nssh=${vm.ssh ? 1 : 0}\n---status---\n${status()}` : "daemon=0"}\n` };
        }
        if (command.includes("echo bin=1")) return { exitCode: 0, stderr: "", stdout: vm.bin ? "bin=1\n" : "" };
        if (command.includes("pkgs.tailscale.com")) { vm.bin = true; return { exitCode: 0, stdout: "1.104.7", stderr: "" }; }
        if (command.includes("--tun=userspace-networking")) { vm.daemon = true; return { exitCode: 0, stdout: "", stderr: "" }; }
        if (command.includes(" up --reset")) { vm.up = true; vm.upArgs = command; if (command.includes(" --ssh")) vm.ssh = true; return { exitCode: 0, stdout: "", stderr: "" }; }
        if (command.includes("set --ssh=true")) { if (o.setFails) return { exitCode: 4, stdout: "", stderr: "SSH is not supported in this mode" }; vm.ssh = true; return { exitCode: 0, stdout: "", stderr: "" }; }
        if (command.includes("set --ssh=false")) { vm.ssh = false; return { exitCode: 0, stdout: "", stderr: "" }; }
        if (command.includes(" logout")) { vm.up = false; vm.daemon = false; return { exitCode: 0, stdout: "", stderr: "" }; }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      writeFile: async (path: string, data: Uint8Array) => { vm.files.set(path, new TextDecoder().decode(data)); },
    };
    return { vm, host };
  }
  const vault = { get: async (owner: string, service: string) => (owner === "ops" && service === "tailscale" ? { credentials: { authKey: "tskey-secret" } } : undefined) } as never;
  const deps = { settings: tailscale as never, instance: "acme", vault };

  it("turning it on joins the tailnet with --ssh (key through a file, never a command line); off leaves", async () => {
    const { vm, host } = mockVm();
    const computer: ComputerConfig = { id: "nina", name: "Nina", kind: "daytona", ssh: { enabled: true, allowed: ["ada@example.com"] } };
    const on = await applyComputerSsh(host, computer, deps);
    expect(on).toMatchObject({ state: "on", node: "polpo-sbx-acme-nina", dnsName: "polpo-sbx-acme-nina.tail1.ts.net", tailnetIp: "100.80.1.2", user: "daytona", command: "ssh daytona@polpo-sbx-acme-nina" });
    expect(vm.upArgs).toContain("--hostname='polpo-sbx-acme-nina'");
    expect(vm.upArgs).toContain("--ssh");
    expect(vm.commands.join("\n")).not.toContain("tskey-secret");
    expect(on.note).toMatch(/not root/);
    const off = await applyComputerSsh(host, { ...computer, ssh: { enabled: false } }, deps);
    expect(off.state).toBe("off");
    expect(vm.commands.some((c) => c.includes("set --ssh=false"))).toBe(true);
    expect(vm.commands.some((c) => c.includes(" logout"))).toBe(true);
  });

  it("reports clearly when Tailscale SSH cannot be turned on in the VM", async () => {
    const { vm, host } = mockVm({ setFails: true });
    vm.bin = true; vm.daemon = true; vm.up = true;
    const s = await applyComputerSsh(host, { id: "nina", name: "Nina", kind: "daytona", ssh: { enabled: true } }, deps);
    expect(s.state).toBe("unavailable");
    expect(s.error).toMatch(/could not be turned on in this VM: SSH is not supported/);
  });
});

describe("operator terminal WebSocket", () => {
  const servers: Server[] = [];
  afterEach(() => { for (const s of servers.splice(0)) s.close(); });

  function fakePty() {
    const chunks: Uint8Array[] = [];
    let wake: (() => void) | undefined;
    let exit: ((r: { exitCode: number }) => void) | undefined;
    const written: string[] = [];
    const pty: RemotePty = {
      output: { async *[Symbol.asyncIterator]() { for (;;) { while (chunks.length) yield chunks.shift()!; await new Promise<void>((r) => { wake = r; }); } } },
      write: async (d) => { written.push(d); chunks.push(new TextEncoder().encode(`echo:${d}`)); wake?.(); },
      resize: async () => {}, kill: async () => { exit?.({ exitCode: 0 }); },
      wait: () => new Promise((r) => { exit = r; }),
    };
    return { pty, written };
  }

  async function serve(o: { busy?: string }) {
    const server = createServer();
    servers.push(server);
    const notes: string[] = [];
    const opened: Array<{ command: string; size: unknown }> = [];
    const { pty, written } = fakePty();
    const handle = attachComputerTerminalWebSocket(server, {
      authorize: (req) => req.headers["x-api-key"] === "k",
      ready: () => true,
      computer: (id) => (id === "nina" ? { id: "nina", name: "Nina", kind: "daytona" } : undefined),
      openPty: async (_c, command, size) => { opened.push({ command, size }); return { pty }; },
      busy: async () => o.busy,
      person: () => "ada@example.com",
      note: (_c, m) => notes.push(m),
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    return { port, notes, opened, written, handle };
  }

  const connect = (port: number, query: string, key = "k") => new WebSocket(`ws://127.0.0.1:${port}/api/v1/computers/nina/terminal/ws?${query}`, { headers: { "x-api-key": key } });

  it("refuses without auth, asks to confirm while an agent works, opens with force and logs who and when", async () => {
    const s = await serve({ busy: "task t-1 \"Scrape\" (growth)" });
    const denied = connect(s.port, "", "wrong");
    const status = await new Promise<number>((r) => denied.on("unexpected-response", (_req, res) => r(res.statusCode ?? 0)));
    expect(status).toBe(401);

    const busy = connect(s.port, "session=main");
    const closed = await new Promise<number>((r) => busy.on("close", (code) => r(code)));
    expect(closed).toBe(TERMINAL_BUSY_CLOSE);
    expect(s.opened).toHaveLength(0);

    const ws = connect(s.port, "session=main&force=1&cols=120&rows=40");
    const got: string[] = [];
    ws.on("message", (d) => got.push(String(d)));
    await new Promise<void>((r) => ws.on("open", () => r()));
    await new Promise((r) => setTimeout(r, 100));
    ws.send(JSON.stringify({ type: "input", data: "ls\n" }));
    await new Promise((r) => setTimeout(r, 100));
    expect(s.written).toEqual(["ls\n"]);
    expect(got.join("")).toContain("echo:ls");
    expect(s.opened[0]).toEqual({ command: "exec bash -l", size: { cols: 120, rows: 40 } });
    expect(computerTerminalSessions("nina")).toMatchObject([{ sessionId: "main", openedBy: "ada@example.com", clients: 1 }]);
    expect(s.notes).toEqual(['Terminal session "main" opened by ada@example.com']);
    // a reconnect gets the scrollback and the same shell
    const again = connect(s.port, "session=main&force=1");
    const replay = await new Promise<string>((r) => again.on("message", (d) => r(String(d))));
    expect(replay).toContain("echo:ls");
    expect(s.opened).toHaveLength(1);
    ws.close(); again.close();
    s.handle.close();
    expect(s.notes[1]).toMatch(/^Terminal session "main" of ada@example.com closed \(the server stopped\)/);
    // keystrokes never reach the activity
    expect(s.notes.join("\n")).not.toContain("ls");
  });
});

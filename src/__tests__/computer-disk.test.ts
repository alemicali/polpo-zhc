/**
 * A remote computer's disk without SSH: the clean never touches browser profile data or files in
 * use, the report parses what the machine answers, the routes (disk, clean, admin exec: capped
 * output, activity without output), and uploadTree's cleanup (failed unpack, stale tarballs, ENOSPC).
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveSandbox, type ComputerConfig, type RemoteSandboxProvider } from "@polpo-ai/core/sandbox";
import { ComputerManager } from "../sandbox/computers.js";
import { computerRoutes, type ComputerRouteDeps } from "../server/routes/computers.js";
import {
  BROWSER_PROFILE_KEEP, DISK_CLEAN_TARGETS, capOutput, diskCleanScript, diskFullMessage, diskReportScript, isNoSpaceError,
  parseCleanTargets, parseDiskClean, parseDiskReport,
} from "../sandbox/computer-disk.js";
import { RemoteWorkspace, type RemoteDriver } from "../sandbox/remote.js";
import type { CreateSpec, RemoteAdapter, RemoteVmSummary } from "../sandbox/remote-adapters.js";

const dirs: string[] = [];
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const put = (root: string, rel: string, content = "x".repeat(1024), ageHours = 0) => {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  if (ageHours) { const t = (Date.now() - ageHours * 3_600_000) / 1000; utimesSync(p, t, t); }
  return p;
};

/** Run a disk script on this machine with a test root (as bash, like the providers' exec). */
const runScript = (script: string, root: string) => execFileSync("bash", ["-c", script], { env: { ...process.env, POLPO_DISK_ROOT: root }, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

describe("disk clean targets", () => {
  it("removes caches, Polpo tarballs, apt caches and old /tmp files; never browser profile data, markers or files in use", async () => {
    const R = tmp("polpo-diskroot-");
    const chrome = "home/daytona/.config/google-chrome/Default";
    const agent = "home/daytona/.agent-browser/profiles/nina/Default";
    const cacheChrome = "home/daytona/.cache/google-chrome/Default";
    // caches: removed
    const caches = [
      put(R, `${chrome}/Cache/Cache_Data/data_0`), put(R, `${chrome}/Code Cache/js/abc`), put(R, `${chrome}/GPUCache/data_1`),
      put(R, `${chrome}/Service Worker/CacheStorage/123/entry`), put(R, `${agent}/Cache/Cache_Data/f_0001`), put(R, `${cacheChrome}/Cache/Cache_Data/f_0002`),
    ];
    // profile data: kept, whatever its name looks like
    const profile = [
      ...BROWSER_PROFILE_KEEP.map((n) => put(R, `home/daytona/.config/google-chrome/Profile 1/${n}`)),
      // profile data even inside a cache directory
      put(R, `${chrome}/Code Cache/Login Data`), put(R, `${chrome}/Cache/Cookies`),
      put(R, `${chrome}/Login Data-journal`), put(R, `${chrome}/Local Storage/leveldb/000003.log`), put(R, `${chrome}/IndexedDB/https_x/1.ldb`),
      put(R, `${chrome}/Session Storage/CURRENT`), put(R, `${chrome}/Service Worker/Database/MANIFEST`), put(R, `${chrome}/Network/Cookies`),
      put(R, `${agent}/Cookies`), put(R, `${agent}/Local Storage/leveldb/LOG`),
      // a cache dir that is not a browser's
      put(R, "home/daytona/project/Cache/keep.bin"),
    ];
    const polpoOld = put(R, "tmp/.polpo-up-aaaa1111.tgz", "t".repeat(4096), 2);
    const polpoBack = put(R, "tmp/.polpo-back-bbbb2222.tgz", "t", 1);
    const polpoFresh = put(R, "tmp/.polpo-up-cccc3333.tgz"); // a transfer in flight
    const marker = put(R, "tmp/.polpo-context-dddd4444", "", 48);
    const apt = [put(R, "var/cache/apt/archives/foo_1.0_amd64.deb"), put(R, "var/cache/apt/pkgcache.bin")];
    const aptKeep = put(R, "var/cache/apt/archives/lock", "");
    const tmpOld = put(R, "tmp/old-download.zip", "z", 30);
    const tmpNew = put(R, "tmp/new-download.zip", "z");
    const x11 = put(R, "tmp/.X11-unix/X99", "", 30);
    const xlock = put(R, "tmp/.X99-lock", "", 30);
    // an old /tmp file a process holds open: kept
    const held = put(R, "tmp/held-open.log", "h", 30);
    const holder = spawn("bash", ["-c", `exec 3<'${held}'; sleep 30`], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const report = parseDiskReport(runScript(diskReportScript(), R), { computerId: "nina", remoteId: "m-1", root: R });
      // the report lists before removing anything
      expect(report.reclaimable["browser-cache"].files).toBe(caches.length);
      expect(report.reclaimable["polpo-temp"]).toEqual({ files: 2, bytes: 4097 });
      expect(report.reclaimable["apt-cache"].files).toBe(2);
      expect(report.reclaimable["tmp-older-than-1d"].files).toBe(1);
      expect(report.polpoTemp.map((p) => p.path)).toEqual(expect.arrayContaining(["/tmp/.polpo-up-aaaa1111.tgz", "/tmp/.polpo-context-dddd4444"]));
      expect(report.filesystems.map((f) => f.path)).toEqual(["/", "/tmp"]);
      expect(report.top.length).toBeGreaterThan(0);
      expect(report.top.every((t) => !t.path.startsWith(R))).toBe(true);
      for (const p of caches) expect(existsSync(p)).toBe(true);

      const out = parseDiskClean(runScript(diskCleanScript([...DISK_CLEAN_TARGETS]), R), { computerId: "nina", remoteId: "m-1", targets: [...DISK_CLEAN_TARGETS], root: R });
      for (const p of [...caches, polpoOld, polpoBack, ...apt, tmpOld]) expect(existsSync(p), p).toBe(false);
      for (const p of [...profile, polpoFresh, marker, aptKeep, tmpNew, x11, xlock, held]) expect(existsSync(p), p).toBe(true);
      // the cache directories themselves stay (the browser expects them)
      expect(existsSync(join(R, chrome, "Cache"))).toBe(true);
      expect(out.removed["browser-cache"]?.files).toBe(caches.length);
      expect(out.removed["polpo-temp"]).toEqual({ files: 2, bytes: 4097 });
      expect(out.freedBytes).toBeGreaterThan(0);
      expect(out.before?.path).toBe("/");
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("only the targets asked for", () => {
    const R = tmp("polpo-diskroot-");
    const cache = put(R, "root/.cache/chromium/Default/GPUCache/data_0");
    const old = put(R, "tmp/.polpo-up-zz.tgz", "x", 3);
    runScript(diskCleanScript(["polpo-temp"]), R);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(cache)).toBe(true);
  });

  it("targets are validated; none means every target", () => {
    expect(parseCleanTargets(undefined)).toEqual([...DISK_CLEAN_TARGETS]);
    expect(parseCleanTargets(["apt-cache", "polpo-temp"])).toEqual(["polpo-temp", "apt-cache"]);
    expect(() => parseCleanTargets(["home"])).toThrow(/Unknown clean target home/);
    expect(() => parseCleanTargets([])).toThrow(/empty/);
    expect(() => diskCleanScript(["rm -rf /" as never])).toThrow(/Unknown/);
  });

  it("output caps keep whole characters; full-disk errors are recognized and name the computer", () => {
    const capped = capOutput("é".repeat(40_000));
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(capped.text)).toBeLessThanOrEqual(64 * 1024);
    expect(capped.text.endsWith("é")).toBe(true);
    expect(isNoSpaceError("/tmp/.polpo-up-Ab12.tgz: No space left on device")).toBe(true);
    expect(isNoSpaceError("write ENOSPC")).toBe(true);
    expect(isNoSpaceError("permission denied")).toBe(false);
    expect(diskFullMessage({ computerId: "ms-nina-01", name: "ms-nina-01" }, "No space left on device")).toMatch(/^disco pieno su ms-nina-01: .*\/api\/v1\/computers\/ms-nina-01\/disk/);
  });
});

// ── Routes ─────────────────────────────────────────────────────────────

const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** A provider whose machines answer exec from a script the test sets. */
class ExecProvider implements RemoteAdapter {
  readonly fastSuspend = false;
  machines = new Map<string, { state: string; labels: Record<string, string> }>();
  commands: Array<{ command: string; opts: Record<string, unknown> }> = [];
  answer: (command: string) => { exitCode: number; stdout: string; stderr: string; timedOut?: boolean } = () => ({ exitCode: 0, stdout: "", stderr: "" });
  private n = 0;
  constructor(readonly provider: RemoteSandboxProvider) {}
  private driver(id: string): RemoteDriver {
    return {
      remoteId: id,
      exec: async (command, opts) => { this.commands.push({ command, opts: opts as Record<string, unknown> }); return this.answer(command); },
      readFile: async () => new Uint8Array(), writeFile: async () => {}, suspend: async () => {}, resume: async () => {}, destroy: async () => {},
    };
  }
  async create(spec: CreateSpec) { const id = `m-${++this.n}`; this.machines.set(id, { state: "started", labels: spec.labels }); return this.driver(id); }
  async connect(id: string) { const m = this.machines.get(id)!; m.state = "started"; return this.driver(id); }
  async list(labels: Record<string, string>): Promise<RemoteVmSummary[]> {
    return [...this.machines.entries()].filter(([, m]) => Object.entries(labels).every(([k, v]) => m.labels[k] === v)).map(([id, m]) => ({ remoteId: id, state: m.state, labels: m.labels }));
  }
  async remove(id: string) { this.machines.delete(id); }
  async suspendById(id: string) { this.machines.get(id)!.state = "stopped"; }
}

function makeApp(opts: { admin?: boolean } = {}) {
  const polpoDir = tmp("polpo-computer-disk-");
  const provider = new ExecProvider("daytona");
  const manager = new ComputerManager(polpoDir, { adapter: () => provider });
  const computers: ComputerConfig[] = [{ id: "nina", name: "Nina", kind: "daytona" }];
  const deps: ComputerRouteDeps = {
    computers: () => computers,
    settings: () => undefined,
    agents: async () => [],
    manager: () => manager,
    save: async () => {},
    sandboxFor: (computer) => resolveSandbox({}, { scope: "task", computers: { computers: [computer], defaultComputer: computer.id, allowed: [computer.id] } }),
    emit: () => {},
    isAdmin: () => opts.admin !== false,
    actor: () => "person:ops@example.com",
  };
  return { app: computerRoutes(deps), provider, manager };
}

const activity = async (t: ReturnType<typeof makeApp>) => (await (await t.app.request("/nina?detail=1&live=0")).json()).data.activity as Array<{ kind: string; level?: string; message?: string }>;

describe("/computers/:id/exec", () => {
  it("is for admins, needs confirm and a command, refuses host and long timeouts", async () => {
    const t = makeApp({ admin: false });
    const res = await t.app.request("/nina/exec", json({ command: "df -h", confirm: true }));
    expect(res.status).toBe(403);
    const a = makeApp();
    expect((await a.app.request("/nina/exec", json({ command: "df -h" }))).status).toBe(400);
    expect((await (await a.app.request("/nina/exec", json({ command: "df -h" }))).json()).code).toBe("CONFIRM_REQUIRED");
    expect((await a.app.request("/nina/exec", json({ command: "  ", confirm: true }))).status).toBe(400);
    expect((await a.app.request("/nina/exec", json({ command: "df", confirm: true, timeoutMs: 600_000 }))).status).toBe(400);
    expect((await a.app.request("/host/exec", json({ command: "df", confirm: true }))).status).toBe(400);
    expect((await a.app.request("/zed/exec", json({ command: "df", confirm: true }))).status).toBe(404);
    expect(a.provider.commands).toHaveLength(0);
  });

  it("refuses a machine that is not running when start is false; runs on a running one with capped output and logs who/what/exit, never the output", async () => {
    const t = makeApp();
    // no machine yet
    expect((await (await t.app.request("/nina/exec", json({ command: "df", confirm: true }))).json()).code).toBe("NOT_RUNNING");
    await t.app.request("/nina/start", { method: "POST" });
    await t.manager.stop({ id: "nina", name: "Nina", kind: "daytona" });
    const refused = await t.app.request("/nina/exec", json({ command: "df", confirm: true, start: false }));
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("NOT_RUNNING");
    expect(t.provider.commands).toHaveLength(0);

    t.provider.answer = () => ({ exitCode: 3, stdout: "S".repeat(70 * 1024), stderr: "secret-output-line" });
    // start defaults to true: a stopped machine is started
    const res = await t.app.request("/nina/exec", json({ command: "du -sh /tmp/*", confirm: true, timeoutMs: 5000 }));
    expect(res.status).toBe(200);
    const body = (await res.json()).data;
    expect(body).toMatchObject({ computerId: "nina", exitCode: 3, timedOut: false, stderr: "secret-output-line", truncated: { stdout: true, stderr: false }, bytes: { stdout: 70 * 1024 } });
    expect(body.stdout.length).toBe(64 * 1024);
    const sent = t.provider.commands.at(-1)!;
    expect(sent.command).toBe("du -sh /tmp/*");
    // nothing of this server goes in
    expect(sent.opts.env).toBeUndefined();
    expect(sent.opts.timeoutMs).toBe(5000);
    const log = await activity(t);
    const line = log.find((x) => x.kind === "notice" && /ran a command/.test(x.message ?? ""));
    expect(line?.message).toBe("person:ops@example.com ran a command: du -sh /tmp/* → exit 3");
    expect(line?.level).toBe("warn");
    expect(JSON.stringify(log)).not.toContain("secret-output-line");
  });

  it("a timed-out command is exit 124", async () => {
    const t = makeApp();
    await t.app.request("/nina/start", { method: "POST" });
    t.provider.answer = () => ({ exitCode: -1, stdout: "", stderr: "", timedOut: true });
    const body = (await (await t.app.request("/nina/exec", json({ command: "sleep 999", confirm: true }))).json()).data;
    expect(body).toMatchObject({ exitCode: 124, timedOut: true });
  });
});

describe("/computers/:id/disk", () => {
  const REPORT = [
    "DF|/|/dev/vda1|10240000|10240000|0|/", "DF|/tmp|/dev/vda1|10240000|10240000|0|/",
    "DU|8000000|/home", "DU|6000000|/home/daytona/.cache", "DU|10240000|/",
    "DEL|412|2147483648|chrome|/tmp/.org.chromium.Chromium.x/blob|with|pipes",
    "POLPO|734003200|1764500000.5|/tmp/.polpo-up-Ab12.tgz",
    "T|polpo-temp|3|2202009600", "T|browser-cache|900|1500000000", "T|apt-cache|0|0", "T|tmp-older-than-1d|2|1024", "END",
  ].join("\n");

  it("never starts the machine unless asked; parses the machine's answer", async () => {
    const t = makeApp();
    await t.app.request("/nina/start", { method: "POST" });
    await t.manager.stop({ id: "nina", name: "Nina", kind: "daytona" });
    const refused = await t.app.request("/nina/disk");
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("NOT_RUNNING");
    expect(t.provider.commands).toHaveLength(0);
    t.provider.answer = () => ({ exitCode: 0, stdout: REPORT, stderr: "" });
    const res = await t.app.request("/nina/disk?start=1");
    expect(res.status).toBe(200);
    const d = (await res.json()).data;
    expect(d.filesystems[0]).toMatchObject({ path: "/", mount: "/", usedPercent: 100, availBytes: 0, sizeBytes: 10240000 * 1024 });
    expect(d.top).toEqual([{ path: "/home", bytes: 8000000 * 1024 }, { path: "/home/daytona/.cache", bytes: 6000000 * 1024 }]);
    expect(d.deletedOpen).toEqual([{ pid: 412, bytes: 2147483648, command: "chrome", path: "/tmp/.org.chromium.Chromium.x/blob|with|pipes" }]);
    expect(d.polpoTemp[0]).toMatchObject({ path: "/tmp/.polpo-up-Ab12.tgz", bytes: 734003200 });
    expect(d.reclaimable["polpo-temp"]).toEqual({ files: 3, bytes: 2202009600 });
    expect(t.provider.commands.at(-1)!.opts.env).toBeUndefined();
    expect((await t.app.request("/host/disk")).status).toBe(400);
  });

  it("clean needs confirm and known targets, reports freed bytes and logs it", async () => {
    const t = makeApp();
    await t.app.request("/nina/start", { method: "POST" });
    expect((await (await t.app.request("/nina/disk/clean", json({}))).json()).code).toBe("CONFIRM_REQUIRED");
    expect((await t.app.request("/nina/disk/clean", json({ confirm: true, targets: ["home-dir"] }))).status).toBe(400);
    t.provider.answer = () => ({ exitCode: 0, stdout: "DF|before|/dev/vda1|10240000|10240000|0|/\nT|polpo-temp|3|2202009600\nDF|after|/dev/vda1|10240000|8089600|2150400|/\nEND", stderr: "" });
    const res = await t.app.request("/nina/disk/clean", json({ confirm: true, targets: ["polpo-temp"] }));
    expect(res.status).toBe(200);
    const d = (await res.json()).data;
    expect(d).toMatchObject({ targets: ["polpo-temp"], freedBytes: 2150400 * 1024, removed: { "polpo-temp": { files: 3, bytes: 2202009600 } } });
    expect(t.provider.commands.at(-1)!.command).toContain(".polpo-up-*.tgz");
    expect(t.provider.commands.at(-1)!.command).not.toContain("L=$(cands browser-cache)");
    const log = await activity(t);
    expect(log.some((x) => x.message === "person:ops@example.com cleaned the disk (polpo-temp): 2100 MB freed")).toBe(true);
  });
});

// ── uploadTree ──────────────────────────────────────────────────────────

/** A "VM" that is a directory here (as in sandbox-remote.test.ts); writeFile can corrupt or fail. */
class DirDriver implements RemoteDriver {
  writeMode: "ok" | "corrupt" | "enospc" = "ok";
  constructor(readonly vmRoot: string, readonly remoteId = "fake-vm") {}
  private p(path: string) { return join(this.vmRoot, path); }
  async suspend() {}
  async resume() {}
  async destroy() {}
  async exec(command: string, opts: { cwd?: string; env?: Record<string, string> }) {
    const rewritten = command.replaceAll(tmpdir() + "/", this.p(tmpdir()) + "/");
    try {
      const stdout = execFileSync("bash", ["-c", rewritten], { cwd: opts.cwd ? this.p(opts.cwd) : this.vmRoot, env: { ...process.env, ...opts.env }, encoding: "utf8" });
      return { exitCode: 0, stdout, stderr: "" };
    } catch (err: any) {
      return { exitCode: err.status ?? 1, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") || String(err.message) };
    }
  }
  async readFile(path: string) { return new Uint8Array(readFileSync(this.p(path))); }
  async writeFile(path: string, data: Uint8Array) {
    mkdirSync(join(this.p(path), ".."), { recursive: true });
    if (this.writeMode === "enospc" && path.includes(".polpo-up-")) {
      writeFileSync(this.p(path), data.subarray(0, 10));
      throw new Error(`${path}: No space left on device`);
    }
    writeFileSync(this.p(path), this.writeMode === "corrupt" && path.includes(".polpo-up-") ? Buffer.from("not a tarball") : data);
  }
}

const adapterOf = (driver: DirDriver): RemoteAdapter => ({
  provider: "e2b", fastSuspend: false, suspendById: async () => {},
  create: async () => driver, connect: async () => driver, list: async () => [], remove: async () => {},
});
const sandbox = { provider: "e2b" as const, network: { mode: "open" as const }, resources: {}, providerOptions: {}, denied: [] };
const polpoUps = (vm: string) => { const d = join(vm, tmpdir()); return existsSync(d) ? readdirSync(d).filter((f) => f.startsWith(".polpo-up-")) : []; };

describe("uploadTree", () => {
  it("removes the tarball when the unpack fails, and sweeps tarballs older than an hour before writing", async () => {
    const root = tmp("polpo-up-root-");
    const skills = tmp("polpo-up-skills-");
    writeFileSync(join(skills, "a.txt"), "a");
    const vm = tmp("polpo-up-vm-");
    const stale = put(join(vm, tmpdir()), ".polpo-up-stale000.tgz", "old", 2);
    const recent = put(join(vm, tmpdir()), ".polpo-up-recent00.tgz", "new");
    const driver = new DirDriver(vm);
    driver.writeMode = "corrupt";
    const ws = new RemoteWorkspace("e2b", { root, readable: [skills], sandbox, adapter: adapterOf(driver) });
    await expect(ws.exec("true")).rejects.toThrow(/Could not unpack the context/);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(polpoUps(vm)).toEqual([".polpo-up-recent00.tgz"]);
    await ws.dispose();
  });

  it("a full disk is a clear error naming the machine, and the partial tarball is removed", async () => {
    const root = tmp("polpo-up-root-");
    const skills = tmp("polpo-up-skills-");
    writeFileSync(join(skills, "a.txt"), "a");
    const vm = tmp("polpo-up-vm-");
    const driver = new DirDriver(vm);
    driver.writeMode = "enospc";
    const ws = new RemoteWorkspace("e2b", { root, readable: [skills], sandbox, adapter: adapterOf(driver) });
    await expect(ws.exec("true")).rejects.toThrow(/^disco pieno su e2b sandbox fake-vm: the disk is full \(.*No space left on device\)/);
    expect(polpoUps(vm)).toEqual([]);
    await ws.dispose();
  });

  it("a good upload leaves no tarball", async () => {
    const root = tmp("polpo-up-root-");
    const skills = tmp("polpo-up-skills-");
    writeFileSync(join(skills, "a.txt"), "a");
    const vm = tmp("polpo-up-vm-");
    const ws = new RemoteWorkspace("e2b", { root, readable: [skills], sandbox, adapter: adapterOf(new DirDriver(vm)) });
    expect((await ws.exec(`cat ${skills}/a.txt`)).stdout).toBe("a");
    expect(polpoUps(vm)).toEqual([]);
    await ws.dispose();
  });
});

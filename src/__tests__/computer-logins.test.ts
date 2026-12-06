/**
 * Sign-ins kept across a recreation (computer-logins.ts): the capture in the VM (real sh and GNU
 * tar on a simulated home: CLI config directories without transcripts and caches, browser profiles'
 * sign-in files only, the extras dropped over the cap), the encrypted copy on the server and its
 * restore, the opt-out (persistLogins false) and when a copy is due.
 */
import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computerPersistsLogins, parseComputer, type ComputerConfig } from "@polpo-ai/core";
import {
  ComputerLoginBackups, LOGIN_BACKUP_REFRESH_MS, backupComputerLoginsIfDue, computerLoginBackups, configureComputerLogins, loginBackupCommand,
  markComputerLoginsDirty, restoreComputerLogins, type LoginHost,
} from "../sandbox/computer-logins.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
const put = (path: string, data: string | Buffer) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, data); };

/** A simulated VM: its $HOME, and a scratch folder standing in for /tmp/polpo-logins. */
function vm() {
  const home = tmp("polpo-login-home-");
  const scratch = join(tmp("polpo-login-vm-"), "polpo-logins");
  const local = (s: string) => s.replaceAll("/tmp/polpo-logins", scratch);
  const host: LoginHost & { commands: string[] } = {
    commands: [],
    exec: async (command) => {
      host.commands.push(command);
      const r = spawnSync("sh", ["-c", local(command)], { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 30_000 });
      return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
    readFile: async (path) => new Uint8Array(readFileSync(local(path))),
    writeFile: async (path, data) => { put(local(path), Buffer.from(data)); },
  };
  // a Claude Code account, a Codex account and a Chrome profile, with what must and must not be copied
  put(join(home, ".polpo-cli/claude/claude-max-01/.credentials.json"), '{"claudeAiOauth":{"accessToken":"secret-token-123"}}');
  put(join(home, ".polpo-cli/claude/claude-max-01/.claude.json"), "{}");
  put(join(home, ".polpo-cli/claude/claude-max-01/projects/-root/session.jsonl"), "transcript");
  put(join(home, ".polpo-cli/claude/claude-max-01/shell-snapshots/snap.sh"), "x");
  put(join(home, ".polpo-cli/codex/codex-01/auth.json"), '{"tokens":"codex-secret"}');
  put(join(home, ".polpo-cli/codex/codex-01/sessions/2026/a.jsonl"), "transcript");
  const prof = join(home, ".polpo/browser-profiles/nina");
  put(join(prof, "Local State"), '{"os_crypt":{}}');
  put(join(prof, "Default/Cookies"), "sqlite cookies");
  put(join(prof, "Default/Network/Cookies"), "sqlite network cookies");
  put(join(prof, "Default/Login Data"), "logins");
  put(join(prof, "Default/Preferences"), "{}");
  put(join(prof, "Default/Local Storage/leveldb/000003.log"), "ls");
  put(join(prof, "Default/IndexedDB/https_www.instagram.com_0.indexeddb.leveldb/000003.log"), "idb");
  put(join(prof, "Default/Cache/Cache_Data/data_0"), "cache");
  put(join(prof, "Default/Code Cache/js/index"), "cache");
  return { home, scratch, host, prof };
}

const sources = { cliDirs: ["~/.polpo-cli/claude/claude-max-01", "~/.polpo-cli/codex/codex-01"], browserProfiles: true };
const listOf = (archive: Buffer, d: string) => {
  const f = join(d, "a.tgz"); writeFileSync(f, archive);
  return spawnSync("tar", ["tzf", f], { encoding: "utf8" }).stdout;
};

describe("the capture in the VM", () => {
  test("CLI config directories without transcripts and caches; browser profiles' sign-in files only", async () => {
    const v = vm();
    const r = await v.host.exec(loginBackupCommand(sources));
    expect(r.stderr).toBe("");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/tier=full/);
    expect(r.stdout).toMatch(/profiles= nina/);
    const list = listOf(readFileSync(join(v.scratch, "b.tgz")), tmp("polpo-login-x-"));
    for (const keep of [".credentials.json", ".claude.json", "codex-01/auth.json", "nina/Local State", "Default/Cookies", "Default/Network/Cookies", "Default/Login Data", "Default/Preferences", "Default/Local Storage/", "Default/IndexedDB/"]) {
      expect(list).toContain(keep);
    }
    for (const drop of ["projects/", "shell-snapshots/", "sessions/", "Cache_Data", "Code Cache"]) expect(list).not.toContain(drop);
  });

  test("over the cap: IndexedDB and Session Storage are dropped first; still over it: refused", async () => {
    const v = vm();
    put(join(v.prof, "Default/IndexedDB/big.leveldb/000005.ldb"), randomBytes(200_000));
    const r = await v.host.exec(loginBackupCommand(sources, 50_000));
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/tier=essential/);
    const list = listOf(readFileSync(join(v.scratch, "b.tgz")), tmp("polpo-login-x-"));
    expect(list).toContain("Default/Cookies");
    expect(list).not.toContain("IndexedDB");
    put(join(v.prof, "Default/Login Data"), randomBytes(200_000));
    const over = await v.host.exec(loginBackupCommand(sources, 50_000));
    expect(over.exitCode).toBe(3);
    expect(over.stderr).toMatch(/over the cap/);
  });

  test("nothing to copy: entries=0, and no sources at all is a valid command", async () => {
    const v = vm();
    rmSync(join(v.home, ".polpo-cli"), { recursive: true });
    rmSync(join(v.home, ".polpo"), { recursive: true });
    expect((await v.host.exec(loginBackupCommand(sources))).stdout).toMatch(/entries=0/);
    expect((await v.host.exec(loginBackupCommand({ cliDirs: [], browserProfiles: false }))).stdout).toMatch(/entries=0/);
  });
});

describe("the copy on the server", () => {
  const key = randomBytes(32);

  test("encrypted at rest (no secret in the file), described without contents; put back on a new machine", async () => {
    const v = vm();
    const polpo = tmp("polpo-login-srv-");
    const store = new ComputerLoginBackups(polpo, { key });
    const r = await store.backup("fy-cmax-01", v.host, sources);
    expect(r.ok).toBe(true);
    const bin = readFileSync(join(polpo, "computer-logins", "fy-cmax-01.bin"));
    expect(bin.includes(Buffer.from("secret-token-123"))).toBe(false);
    const meta = readFileSync(join(polpo, "computer-logins", "fy-cmax-01.json"), "utf8");
    expect(meta).not.toContain("secret-token");
    expect(store.info("fy-cmax-01")).toMatchObject({ entries: expect.any(Number), tier: "full", profiles: ["nina"], sources: [...sources.cliDirs, "~/.polpo/browser-profiles"] });
    // the scratch folder is gone from the VM
    expect(existsSync(v.scratch)).toBe(false);
    // a recreation wipes the disk
    rmSync(join(v.home, ".polpo-cli"), { recursive: true });
    rmSync(join(v.home, ".polpo"), { recursive: true });
    const back = await store.restore("fy-cmax-01", v.host);
    expect(back).toMatchObject({ restored: true });
    expect(readFileSync(join(v.home, ".polpo-cli/claude/claude-max-01/.credentials.json"), "utf8")).toContain("secret-token-123");
    expect(readFileSync(join(v.home, ".polpo/browser-profiles/nina/Default/Network/Cookies"), "utf8")).toBe("sqlite network cookies");
    expect(existsSync(join(v.home, ".polpo-cli/claude/claude-max-01/projects"))).toBe(false);
    expect(existsSync(v.scratch)).toBe(false);
    expect(store.info("fy-cmax-01")?.restoredAt).toBeTruthy();
    // a wrong key cannot read it: the failure is recorded, never thrown
    const other = new ComputerLoginBackups(polpo, { key: randomBytes(32) });
    const bad = await other.restore("fy-cmax-01", v.host);
    expect(bad.restored).toBe(false);
    expect(other.info("fy-cmax-01")?.lastError).toMatch(/could not be put back/);
    store.remove("fy-cmax-01");
    expect(store.info("fy-cmax-01")).toBeUndefined();
  });

  test("a failed capture is recorded and keeps the copy from before", async () => {
    const v = vm();
    const polpo = tmp("polpo-login-srv-");
    const store = new ComputerLoginBackups(polpo, { key });
    expect((await store.backup("c1", v.host, sources)).ok).toBe(true);
    const at = store.info("c1")?.at;
    const broken: LoginHost = { ...v.host, exec: async () => ({ exitCode: 1, stdout: "", stderr: "tar: boom" }) };
    const r = await store.backup("c1", broken, sources);
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/tar: boom/) });
    expect(store.info("c1")).toMatchObject({ at, lastError: expect.stringMatching(/boom/) });
    expect(store.has("c1")).toBe(true);
  });
});

describe("settings and timing", () => {
  const remote = (o: Partial<ComputerConfig> = {}) => ({ id: "fy-cmax-01", name: "fy", kind: "daytona", ...o }) as ComputerConfig;

  test("persistLogins: on by default for remote computers, false opts out, refused for host", () => {
    expect(computerPersistsLogins(parseComputer({ id: "a", kind: "daytona" }))).toBe(true);
    expect(parseComputer({ id: "a", kind: "daytona", persistLogins: true }).persistLogins).toBeUndefined();
    const off = parseComputer({ id: "a", kind: "e2b", persistLogins: false });
    expect(off.persistLogins).toBe(false);
    expect(computerPersistsLogins(off)).toBe(false);
    expect(() => parseComputer({ id: "a", kind: "daytona", persistLogins: "no" })).toThrow(/persistLogins must be true or false/);
    expect(() => parseComputer({ id: "a", kind: "host", persistLogins: false })).toThrow(/remote computers/);
    expect(computerPersistsLogins({ kind: "host" })).toBe(false);
  });

  test("restore after a recreation: only with a copy, never with persistLogins false", async () => {
    const v = vm();
    const polpo = tmp("polpo-login-srv-");
    const logs: string[] = [];
    // nothing kept: nothing runs on the machine
    await restoreComputerLogins(polpo, remote(), v.host, (_l, m) => logs.push(m));
    expect(v.host.commands).toEqual([]);
    // a copy kept (the process store, as the computer manager uses it)
    process.env.POLPO_VAULT_KEY ??= randomBytes(32).toString("hex");
    expect((await computerLoginBackups(polpo).backup("fy-cmax-01", v.host, sources)).ok).toBe(true);
    rmSync(join(v.home, ".polpo-cli"), { recursive: true });
    v.host.commands.length = 0;
    await restoreComputerLogins(polpo, remote({ persistLogins: false }), v.host);
    expect(v.host.commands).toEqual([]);
    await restoreComputerLogins(polpo, remote(), v.host, (_l, m) => logs.push(m));
    expect(existsSync(join(v.home, ".polpo-cli/codex/codex-01/auth.json"))).toBe(true);
    expect(logs.join("\n")).toMatch(/Sign-ins put back on the new machine.*browser profiles nina/);
  });

  test("a copy is due: none yet, older than the refresh, or marked dirty a while ago; never in a process without sources", async () => {
    const v = vm();
    const polpo = tmp("polpo-login-srv-");
    process.env.POLPO_VAULT_KEY ??= randomBytes(32).toString("hex");
    const c = remote({ id: "due-1" });
    configureComputerLogins({ sourcesFor: () => sources });
    const t0 = Date.parse("2026-12-06T10:00:00Z");
    expect(await backupComputerLoginsIfDue(polpo, c, v.host, { now: t0 })).toMatchObject({ ok: true });
    expect(computerLoginBackups(polpo).has("due-1")).toBe(true);
    // fresh: skipped
    expect(await backupComputerLoginsIfDue(polpo, c, v.host, { now: Date.now() + 60_000 })).toMatchObject({ skipped: true });
    // a sign-in: due after the debounce
    markComputerLoginsDirty("due-1", Date.now());
    expect(await backupComputerLoginsIfDue(polpo, c, v.host, { now: Date.now() + 10_000 })).toMatchObject({ skipped: true });
    const r = await backupComputerLoginsIfDue(polpo, c, v.host, { now: Date.now() + 3 * 60_000 });
    expect(r.skipped).toBeUndefined();
    // old: due again
    const at = Date.parse(computerLoginBackups(polpo).info("due-1")!.at!);
    expect((await backupComputerLoginsIfDue(polpo, c, v.host, { now: at + LOGIN_BACKUP_REFRESH_MS + 1 })).skipped).toBeUndefined();
    // opted out: nothing
    expect(await backupComputerLoginsIfDue(polpo, remote({ id: "due-1", persistLogins: false }), v.host, { force: true })).toMatchObject({ skipped: true });
  });
});

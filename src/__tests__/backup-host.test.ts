/**
 * How a backup shares the host (settings.backup.resources): the throttled command line, the lean
 * environment, MemAvailable, the host-wide lock, and the service waiting for its turn (memory for
 * scheduled runs, another instance's backup for all runs) before it gives up.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKUP_DEFAULTS, backupSettingsProblems, normalizeBackupSettings } from "@polpo-ai/core";
import { BackupService } from "../backup/service.js";
import { availableMemoryMB, leanEnv, throttledCommand, tryHostLock } from "../backup/host.js";
import { R2_SETTINGS, makeFakes, makeService, type Fakes } from "./helpers/backup-fakes.js";

let f: Fakes;
beforeEach(() => { f = makeFakes(); });
afterEach(() => { rmSync(f.root, { recursive: true, force: true }); });

const R = BACKUP_DEFAULTS.resources;
const tools = { nice: "/usr/bin/nice", ionice: "/usr/bin/ionice", systemdRun: "/usr/bin/systemd-run" };

describe("settings", () => {
  test("defaults, overrides and validation", () => {
    expect(normalizeBackupSettings(R2_SETTINGS)!.resources).toEqual({ lowPriority: true, memoryMaxMB: 768, minFreeMemoryMB: 1200, waitMaxMinutes: 120 });
    expect(normalizeBackupSettings({ ...R2_SETTINGS, resources: { lowPriority: false, memoryMaxMB: 0, waitMaxMinutes: 30 } })!.resources)
      .toEqual({ lowPriority: false, memoryMaxMB: 0, minFreeMemoryMB: 1200, waitMaxMinutes: 30 });
    expect(backupSettingsProblems({ ...R2_SETTINGS, resources: { memoryMaxMB: 64, lowPriority: "yes" } })).toEqual(expect.arrayContaining([
      expect.stringMatching(/memoryMaxMB/), expect.stringMatching(/lowPriority/),
    ]));
  });

  test("the service fills in defaults for settings.backup as written in polpo.json", () => {
    const raw = { ...R2_SETTINGS, files: { schedule: "0 3 * * *" }, resources: { memoryMaxMB: 512 } };
    const svc = new BackupService({
      polpoDir: () => f.polpoDir, workDir: () => f.workDir, settings: () => ({ backup: raw }) as never, vault: () => undefined,
    });
    expect(svc.config()!.resources).toEqual({ ...R, memoryMaxMB: 512 });
    expect(svc.config()!.files.keep).toEqual({ daily: 14, weekly: 8, monthly: 6 });
  });
});

describe("throttled command", () => {
  test("scope with MemoryMax, then nice 19 and ionice idle", () => {
    expect(throttledCommand("restic", ["backup", "/x"], R, tools)).toEqual({
      bin: "/usr/bin/systemd-run",
      args: ["--user", "--scope", "--quiet", "--collect", "-p", "MemoryMax=768M", "-p", "MemorySwapMax=0", "/usr/bin/nice", "-n", "19", "/usr/bin/ionice", "-c", "3", "restic", "backup", "/x"],
    });
  });
  test("without a user manager: nice + ionice only; turned off: the bare command", () => {
    expect(throttledCommand("wal-g", ["backup-push"], R, { nice: "/n", ionice: "/i" })).toEqual({ bin: "/n", args: ["-n", "19", "/i", "-c", "3", "wal-g", "backup-push"] });
    expect(throttledCommand("wal-g", ["backup-push"], { ...R, lowPriority: false, memoryMaxMB: 0 }, tools)).toEqual({ bin: "wal-g", args: ["backup-push"] });
  });
  test("lean env: tighter GC and fewer parallel uploads; explicit values win", () => {
    expect(leanEnv({ PATH: "/bin", WALG_UPLOAD_CONCURRENCY: "8" })).toMatchObject({ PATH: "/bin", GOGC: "20", RESTIC_READ_CONCURRENCY: "2", WALG_UPLOAD_CONCURRENCY: "8", WALG_UPLOAD_DISK_CONCURRENCY: "1" });
  });
  test("MemAvailable from /proc/meminfo", () => {
    expect(availableMemoryMB("MemTotal:  8000000 kB\nMemFree:  100000 kB\nMemAvailable:  2097152 kB\n")).toBe(2048);
  });
});

describe("host lock", () => {
  test("one holder at a time; a dead owner's lock is taken over", () => {
    const p = join(f.root, "lock");
    const release = tryHostLock(p, "a files")!;
    expect(release).toBeTypeOf("function");
    expect(tryHostLock(p, "b files")).toBeUndefined();
    release();
    const again = tryHostLock(p, "b files")!;
    again();
    writeFileSync(p, "999999999 gone database\n");
    const taken = tryHostLock(p, "c files");
    expect(taken).toBeTypeOf("function");
    taken!();
  });
});

describe("the service waits for its turn", () => {
  test("a scheduled run waits while memory is low, then runs", async () => {
    let free = 300;
    const sleeps: number[] = [];
    const { service } = makeService(f, R2_SETTINGS, {
      availableMemoryMB: () => free,
      sleep: async (ms) => { sleeps.push(ms); free = 4000; },
    });
    const run = await service.runFiles("schedule");
    expect(run.ok).toBe(true);
    expect(sleeps).toEqual([60_000]);
  });

  test("still low after waitMaxMinutes: skipped and recorded, restic never called", async () => {
    let t = 1_000_000;
    const { service } = makeService(f, { ...R2_SETTINGS, resources: { waitMaxMinutes: 2 } }, {
      now: () => t, availableMemoryMB: () => 300, sleep: async (ms) => { t += ms; },
    });
    const run = await service.runFiles("schedule");
    expect(run).toMatchObject({ ok: false, trigger: "schedule" });
    expect(run.error).toMatch(/Skipped after waiting 2 min: available memory stayed under 1200 MB \(300 MB\)/);
    expect(f.calls()).toEqual([]);
    expect(service.history.list()[0]).toMatchObject({ ok: false });
  });

  test("a manual run ignores memory but waits for another backup on the host, showing why", async () => {
    const holder = tryHostLock(f.env.POLPO_BACKUP_LOCK!, "other-instance files")!;
    const seen: Array<string | undefined> = [];
    const { service } = makeService(f, R2_SETTINGS, {
      availableMemoryMB: () => 10,
      sleep: async () => { seen.push((await service.status()).running.find((r) => r.kind === "files")?.waiting); holder(); },
    });
    const run = await service.runFiles("manual");
    expect(run.ok).toBe(true);
    expect(seen).toEqual(["host"]);
  });

  test("heavy runs go through the throttle; the lock is released after", async () => {
    const { service } = makeService(f, R2_SETTINGS, { throttleTools: () => ({ nice: join(f.binDir, "nice") }) });
    writeFileSync(join(f.binDir, "nice"), `#!/bin/sh\nshift 2\nexec "$@"\n`, { mode: 0o755 });
    expect((await service.runFiles("manual")).ok).toBe(true);
    const backup = f.calls().find((c) => c.args.includes("backup"))!;
    expect(backup.env).toMatchObject({ GOGC: "20" });
    expect(tryHostLock(f.env.POLPO_BACKUP_LOCK!, "next")).toBeTypeOf("function");
  });
});

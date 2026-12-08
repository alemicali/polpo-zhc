/**
 * The backup service against fake restic / wal-g / pg_dump on PATH (helpers/backup-fakes.ts): files
 * runs (init when missing, backup, retention), PITR base backups, dumps piped into restic, wal-push /
 * wal-fetch exit codes, restore guards, status and stale / failed alerts. Keys reach the children only
 * through their environment and never show in errors, argv or history.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { R2_SETTINGS, SECRETS, makeFakes, makeService, type Fakes } from "./helpers/backup-fakes.js";
import { defaultPolpoCommand, pgTimestamp } from "../backup/service.js";

let f: Fakes;
beforeEach(() => { f = makeFakes(); });
afterEach(() => { rmSync(f.root, { recursive: true, force: true }); });

const argvHasNoSecret = (calls: ReturnType<Fakes["calls"]>) => {
  for (const c of calls) for (const s of Object.values(SECRETS)) expect(c.args.join(" ")).not.toContain(s);
};

describe("files backup", () => {
  test("creates the repository when missing, backs up with the excludes, applies retention", async () => {
    f.env.FAKE_RESTIC_CAT = "missing";
    const { service, emitted } = makeService(f, R2_SETTINGS);
    const run = await service.runFiles("manual");
    expect(run).toMatchObject({ kind: "files", ok: true, snapshotId: "aaaa1111bbbb2222", bytesAdded: 4096, trigger: "manual" });
    expect(run.detail).toMatch(/repository initialized/);
    expect(run.detail).toMatch(/retention 14d\/8w\/6m applied/);
    const calls = f.calls();
    expect(calls.map((c) => c.args.find((a) => ["cat", "init", "backup", "forget"].includes(a)))).toEqual(["cat", "init", "backup", "forget"]);
    const backup = calls.find((c) => c.args.includes("backup"))!;
    expect(backup.args).toContain("logs/**");
    expect(backup.args).toContain("node_modules/**");
    expect(backup.args).toContain(".polpo-cli");
    expect(backup.args.at(-1)).toBe(f.workDir);
    expect(backup.env).toMatchObject({
      AWS_ACCESS_KEY_ID: SECRETS.accessKeyId, AWS_SECRET_ACCESS_KEY: SECRETS.secretAccessKey, RESTIC_PASSWORD: SECRETS.resticPassword,
      AWS_DEFAULT_REGION: "auto", RESTIC_REPOSITORY: "s3:https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/polpo-backups/inst-a/files",
    });
    const forget = calls.find((c) => c.args.includes("forget"))!;
    expect(forget.args).toEqual(expect.arrayContaining(["--keep-daily", "14", "--keep-weekly", "8", "--keep-monthly", "6"]));
    argvHasNoSecret(calls);
    expect(emitted).toEqual([{ event: "backup:run", payload: expect.objectContaining({ kind: "files", ok: true, snapshotId: "aaaa1111bbbb2222" }) }]);
    expect(service.history.list()[0]).toMatchObject({ id: run.id, ok: true });
  });

  test("a failure is recorded and alerted, with the keys scrubbed", async () => {
    f.env.FAKE_RESTIC_BACKUP_EXIT = "1";
    const { service, emitted } = makeService(f, R2_SETTINGS);
    const run = await service.runFiles("schedule");
    expect(run.ok).toBe(false);
    expect(run.error).toMatch(/restic backup failed \(exit 1\)/);
    expect(run.error).toContain("[redacted]");
    expect(JSON.stringify(service.history.list())).not.toContain(SECRETS.resticPassword);
    expect(emitted.map((e) => e.event)).toEqual(["backup:run", "backup:alert"]);
    expect(emitted[1].payload).toMatchObject({ reason: "failed", kind: "files" });
    expect(JSON.stringify(emitted)).not.toContain(SECRETS.resticPassword);
  });

  test("missing keys: the run fails naming the vault entry, never calling restic", async () => {
    const { service } = makeService(f, { ...R2_SETTINGS, resticPasswordRef: { owner: "infra", service: "nope" } });
    const run = await service.runFiles();
    expect(run.ok).toBe(false);
    expect(run.error).toMatch(/restic password: the vault entry infra \/ nope is missing/);
    expect(f.calls()).toEqual([]);
  });

  test("env overrides win over the vault (restores without the vault)", async () => {
    f.env.POLPO_BACKUP_ACCESS_KEY_ID = "ENVACCESSKEY01";
    f.env.POLPO_BACKUP_SECRET_ACCESS_KEY = "env-secret-0123456";
    f.env.POLPO_BACKUP_RESTIC_PASSWORD = "env-restic-pass-01";
    const { service } = makeService(f, R2_SETTINGS, { vault: null });
    expect((await service.runFiles()).ok).toBe(true);
    expect(f.calls().find((c) => c.args.includes("backup"))!.env).toMatchObject({ AWS_ACCESS_KEY_ID: "ENVACCESSKEY01", RESTIC_PASSWORD: "env-restic-pass-01" });
  });

  test("restic not installed: a clear error", async () => {
    const g = makeFakes({ only: ["wal-g"] });
    try {
      const { service } = makeService(g, R2_SETTINGS);
      const run = await service.runFiles();
      expect(run.ok).toBe(false);
      expect(run.error).toMatch(/restic is not installed .*POLPO_RESTIC_BIN/);
      const st = await service.status();
      expect(st.binaries.restic.found).toBe(false);
      expect(st.alerts.some((a) => a.reason === "missing-binary")).toBe(true);
    } finally { rmSync(g.root, { recursive: true, force: true }); }
  });

  test("POLPO_RESTIC_BIN points at the binary", async () => {
    const g = makeFakes();
    try {
      const { service } = makeService(f, R2_SETTINGS);
      f.env.POLPO_RESTIC_BIN = join(g.binDir, "restic");
      expect(service.binaries().restic).toMatchObject({ found: true, path: join(g.binDir, "restic") });
    } finally { rmSync(g.root, { recursive: true, force: true }); }
  });
});

describe("database backup", () => {
  test("pitr: wal-g backup-push of PGDATA, then delete retain FULL n", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    const run = await service.runDatabase("schedule");
    expect(run).toMatchObject({ kind: "database", mode: "pitr", ok: true, backupName: "base_000000010000000000000007" });
    const calls = f.calls();
    expect(calls.map((c) => c.args)).toEqual([
      ["backup-push", "/var/lib/postgresql/16/main"],
      ["delete", "retain", "FULL", "14", "--confirm"],
    ]);
    expect(calls[0].env).toMatchObject({
      WALG_S3_PREFIX: "s3://polpo-backups/inst-a/pg", AWS_S3_FORCE_PATH_STYLE: "true", AWS_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
      PGHOST: "db.local", PGPORT: "5433", PGUSER: "polpo", PGPASSWORD: "pg-pass-123456", PGDATABASE: "polpo",
    });
    expect(calls[0].env.RESTIC_PASSWORD).toBeUndefined();
    argvHasNoSecret(calls);
    expect(service.history.list().filter((r) => r.id === run.id)).toHaveLength(1);
  });

  test("dump: pg_dump -Fc piped into restic backup --stdin", async () => {
    const { service } = makeService(f, { ...R2_SETTINGS, database: { mode: "dump" } });
    const run = await service.runDatabase();
    expect(run).toMatchObject({ mode: "dump", ok: true, snapshotId: "dddd0000dddd0000", bytesAdded: "PGDMP-fake-dump-bytes".length });
    const calls = f.calls();
    const dump = calls.find((c) => c.bin === "pg_dump")!;
    expect(dump.args).toEqual(["-Fc", "--no-password"]);
    expect(dump.env.PGPASSWORD).toBe("pg-pass-123456");
    expect(dump.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    const stdin = calls.find((c) => c.bin === "restic" && c.args.includes("--stdin"))!;
    expect(stdin.args).toEqual(expect.arrayContaining(["--stdin-filename", "database.dump", "--tag", "database"]));
    expect(calls.find((c) => c.args.includes("forget"))!.args).toEqual(expect.arrayContaining(["--tag", "database"]));
    argvHasNoSecret(calls);
  });

  test("a failed database run keeps its mode and is recorded once", async () => {
    const { service } = makeService(f, R2_SETTINGS, { settings: { databaseUrl: undefined } });
    const run = await service.runDatabase();
    expect(run).toMatchObject({ ok: false, mode: "pitr" });
    expect(run.error).toMatch(/DATABASE_URL/);
    expect(service.history.list().filter((r) => r.id === run.id)).toHaveLength(1);
  });

  test("all: database first, then files", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    const runs = await service.run("all", "cli");
    expect(runs.map((r) => [r.kind, r.ok, r.trigger])).toEqual([["database", true, "cli"], ["files", true, "cli"]]);
  });
});

describe("archive_command / restore_command", () => {
  test("wal-push: 0 on success, the tool's code on failure (Postgres retries), keys scrubbed", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    expect(await service.walPush("pg_wal/000000010000000000000008")).toEqual({ code: 0 });
    expect(f.calls()[0].args).toEqual(["wal-push", "pg_wal/000000010000000000000008"]);
    f.env.FAKE_WALG_PUSH_EXIT = "4";
    const r = await service.walPush("pg_wal/000000010000000000000009");
    expect(r.code).toBe(4);
    expect(r.error).toMatch(/wal-g wal-push failed \(exit 4\)/);
    expect(r.error).not.toContain(SECRETS.secretAccessKey);
  });

  test("wal-push without wal-g is non-zero (thrown: the CLI exits 1)", async () => {
    const g = makeFakes({ only: ["restic"] });
    try {
      const { service } = makeService(g, R2_SETTINGS);
      await expect(service.walPush("x")).rejects.toThrow(/wal-g is not installed/);
    } finally { rmSync(g.root, { recursive: true, force: true }); }
  });

  test("wal-fetch writes the segment; a missing one is non-zero", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    const dest = join(f.root, "seg");
    expect(await service.walFetch("000000010000000000000008", dest)).toEqual({ code: 0 });
    expect(readFileSync(dest, "utf-8")).toBe("wal");
    f.env.FAKE_WALG_FETCH_EXIT = "1";
    expect((await service.walFetch("00000001000000000000FFFF", dest)).code).toBe(1);
  });

  test("Postgres runs this CLI by absolute path (it has no `polpo` on its PATH)", () => {
    expect(defaultPolpoCommand("/usr/bin/node", "/opt/polpo/dist/cli/index.js")).toBe("/usr/bin/node /opt/polpo/dist/cli/index.js");
    expect(defaultPolpoCommand("/usr/bin/node", "/opt/my polpo/index.js")).toBe('/usr/bin/node "/opt/my polpo/index.js"');
    expect(defaultPolpoCommand("/usr/bin/node", "/usr/local/bin/polpo")).toBe("polpo");
    expect(pgTimestamp(Date.parse("2026-12-08T14:23:16Z"))).toBe("2026-12-08 14:23:16.000+00");
  });

  test("postgresql.conf lines", () => {
    const { service } = makeService(f, R2_SETTINGS);
    expect(service.postgresConf("/srv/polpo", "polpo")).toEqual([
      "wal_level = replica", "archive_mode = on", "archive_command = 'polpo backup wal-push %p -d /srv/polpo'", "archive_timeout = 60",
    ]);
  });
});

describe("restores", () => {
  test("files: never into the live instance, never into a non-empty folder", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    await expect(service.restoreFiles({ snapshot: "latest", target: f.workDir })).rejects.toThrow(/Refusing to restore into the live instance/);
    await expect(service.restoreFiles({ snapshot: "latest", target: join(f.workDir, "sub") })).rejects.toThrow(/live instance/);
    await expect(service.restoreFiles({ snapshot: "latest", target: f.root })).rejects.toThrow(/live instance/);
    const busy = join(f.root, "busy");
    mkdirSync(busy);
    writeFileSync(join(busy, "x"), "1");
    await expect(service.restoreFiles({ snapshot: "latest", target: busy })).rejects.toThrow(/not empty/);
    await expect(service.restoreFiles({ snapshot: "; rm -rf /", target: join(f.root, "r") })).rejects.toThrow(/snapshot id/);
    expect(f.calls()).toEqual([]);
    const r = await service.restoreFiles({ snapshot: "latest", target: join(f.root, "restored") });
    expect(existsSync(join(r.target, "restored.txt"))).toBe(true);
    expect(f.calls()[0].args).toEqual(expect.arrayContaining(["restore", "latest", "--target", join(f.root, "restored"), "--tag", "files"]));
  });

  test("db: refuses the live data directory and a non-empty one; fetches the newest base backup before the time and writes the recovery settings", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    await expect(service.restoreDb({ targetTime: "2026-12-08T10:00:00Z", pgdata: "/var/lib/postgresql/16/main" })).rejects.toThrow(/running cluster/);
    const busy = join(f.root, "pg-busy");
    mkdirSync(busy);
    writeFileSync(join(busy, "PG_VERSION"), "16");
    await expect(service.restoreDb({ targetTime: "2026-12-08T10:00:00Z", pgdata: busy })).rejects.toThrow(/not empty/);
    await expect(service.restoreDb({ targetTime: "yesterday", pgdata: join(f.root, "pg") })).rejects.toThrow(/ISO/);
    await expect(service.restoreDb({ targetTime: "2026-12-01T00:00:00Z", pgdata: join(f.root, "pg") })).rejects.toThrow(/No base backup before/);

    const pgdata = join(f.root, "pg-new");
    const r = await service.restoreDb({ targetTime: "2026-12-07T10:00:00Z", pgdata, instanceDir: "/srv/polpo", polpoCommand: "polpo" });
    expect(r.backup).toBe("base_000000010000000000000003");
    expect(f.calls().find((c) => c.args[0] === "backup-fetch")!.args).toEqual(["backup-fetch", pgdata, "base_000000010000000000000003"]);
    expect(existsSync(join(pgdata, "recovery.signal"))).toBe(true);
    const conf = readFileSync(join(pgdata, "postgresql.auto.conf"), "utf-8");
    expect(conf).toContain("restore_command = 'polpo backup wal-fetch %f %p -d /srv/polpo'");
    expect(conf).toContain("recovery_target_time = '2026-12-07 10:00:00.000+00'"); // Postgres' GUC parser refuses the ISO "T…Z" form
    expect(conf).toContain("recovery_target_action = 'promote'");
    expect(conf).toContain("archive_mode = 'off'");
  });
});

describe("status, verify, test, snapshots, alerts", () => {
  test("status: never a key; pg_stat_archiver with pitr", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    await service.runFiles();
    const st = await service.status();
    expect(st).toMatchObject({ configured: true, enabled: true, region: "auto", walgPrefix: "s3://polpo-backups/inst-a/pg", archiver: { archived_count: 12 } });
    expect(st.credentials.secretKey).toMatchObject({ ok: true, source: "vault", detail: "vault infra / r2" });
    expect(st.last.files?.snapshotId).toBe("aaaa1111bbbb2222");
    const text = JSON.stringify(st);
    for (const s of Object.values(SECRETS)) expect(text).not.toContain(s);
    expect(text).not.toContain("pg-pass-123456");
  });

  test("not set up", async () => {
    const { service } = makeService(f, undefined);
    const st = await service.status();
    expect(st).toMatchObject({ configured: false, enabled: false, problems: [] });
    await expect(service.runFiles()).rejects.toThrow(/not set up/);
  });

  test("verify: restic check of 1% and wal-g backup-list", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    const v = await service.verify();
    expect(v).toMatchObject({ kind: "verify", ok: true, walg: { ok: true, backups: 2 } });
    expect(f.calls().find((c) => c.args.includes("check"))!.args).toContain("--read-data-subset=1%");
    f.env.FAKE_RESTIC_CHECK_EXIT = "1";
    const bad = await service.verify();
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/pack damaged/);
  });

  test("test: the bucket answers (repository missing is fine), or refuses with the key scrubbed", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    expect(await service.test()).toMatchObject({ ok: true, repository: "exists", walg: { ok: true, backups: 2 } });
    f.env.FAKE_RESTIC_CAT = "missing";
    expect(await service.test()).toMatchObject({ ok: true, repository: "missing" });
    f.env.FAKE_RESTIC_CAT = "denied";
    const bad = await service.test();
    expect(bad.ok).toBe(false);
    expect(bad.detail).not.toContain(SECRETS.secretAccessKey);
    expect(service.history.list().filter((r) => r.kind === "test")).toHaveLength(3);
  });

  test("snapshots: files and dumps by tag, base backups newest first", async () => {
    const { service } = makeService(f, R2_SETTINGS);
    const s = await service.snapshots();
    expect(s.files.map((x) => x.shortId)).toEqual(["aaaa1111"]);
    expect(s.database.map((x) => x.shortId)).toEqual(["dddd0000"]);
    expect(s.baseBackups!.map((b) => b.name)).toEqual(["base_000000010000000000000007", "base_000000010000000000000003"]);
  });

  test("stale alert once per stale period; never-backed-up alert after maxAgeHours", async () => {
    let now = Date.parse("2026-12-08T12:00:00Z");
    const { service, emitted } = makeService(f, R2_SETTINGS, { now: () => now });
    service.history.add({ id: "old", kind: "files", trigger: "schedule", startedAt: "2026-12-06T03:00:00Z", durationMs: 1000, ok: true });
    service.reload();
    try {
      const first = service.checkAlerts();
      expect(first).toEqual([expect.objectContaining({ reason: "stale", kind: "files", maxAgeHours: 26 })]);
      expect(service.checkAlerts()).toEqual([]);
      now += 27 * 3_600_000;
      expect(service.checkAlerts()).toEqual([expect.objectContaining({ kind: "database", message: expect.stringMatching(/no successful database backup/) })]);
      expect(emitted.filter((e) => e.event === "backup:alert")).toHaveLength(2);
      const st = await service.status({ archiver: false });
      expect(st.alerts.some((a) => a.reason === "stale" && a.kind === "files")).toBe(true);
      expect(st.nextRuns.files).toBeTruthy();
    } finally { service.stop(); }
  });

  test("disabled: no schedule, no alerts", () => {
    const { service } = makeService(f, { ...R2_SETTINGS, enabled: false });
    service.reload();
    expect(service.nextRuns()).toEqual({});
    expect(service.checkAlerts()).toEqual([]);
  });
});

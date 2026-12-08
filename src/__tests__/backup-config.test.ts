/**
 * Backups: settings.backup validation and defaults, the bucket's endpoint per provider, the restic
 * repository and WAL-G prefix, the children's environment (keys only there, never in argv), the
 * retention arguments, staleness.
 */
import { describe, expect, test } from "vitest";
import {
  BACKUP_DEFAULT_EXCLUDES, backupAges, backupEndpoint, backupResticRepository, backupSettingsProblems, backupWalgPrefix, normalizeBackupSettings,
  type BackupRun,
} from "@polpo-ai/core";
import {
  pgEnvFromUrl, resticBackupArgs, resticEnv, resticForgetArgs, scrub, walgEnv, walgRetainArgs, parseResticSummary, parseWalgBackupName, parseWalgBackupList,
  resticRepoMissing, isInside,
} from "../backup/engine.js";
import { R2_SETTINGS, SECRETS } from "./helpers/backup-fakes.js";

const creds = { accessKeyId: SECRETS.accessKeyId, secretAccessKey: SECRETS.secretAccessKey, resticPassword: SECRETS.resticPassword };

describe("settings.backup validation", () => {
  test("a complete R2 setup is valid; defaults are filled in", () => {
    expect(backupSettingsProblems(R2_SETTINGS)).toEqual([]);
    const s = normalizeBackupSettings(R2_SETTINGS)!;
    expect(s.files).toEqual({ schedule: "0 3 * * *", excludes: [...BACKUP_DEFAULT_EXCLUDES], keep: { daily: 14, weekly: 8, monthly: 6 } });
    expect(s.database).toMatchObject({ mode: "pitr", baseBackupSchedule: "30 2 * * *", retainBaseBackups: 14, pgData: "/var/lib/postgresql/16/main" });
    expect(s.alerts.maxAgeHours).toBe(26);
    expect(BACKUP_DEFAULT_EXCLUDES).toEqual(["logs/**", "cache/**", "**/*.tmp", "tmp/**", "node_modules/**"]);
  });

  test("no bucket: not set up", () => {
    expect(normalizeBackupSettings({ provider: "r2" })).toBeUndefined();
    expect(normalizeBackupSettings(undefined)).toBeUndefined();
  });

  test("problems in words", () => {
    expect(backupSettingsProblems({ ...R2_SETTINGS, provider: "gcs" })).toContain("provider must be r2, ovh or s3");
    expect(backupSettingsProblems({ ...R2_SETTINGS, accountId: "nope" }).join()).toMatch(/32-character Cloudflare account id/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, accountId: undefined }).join()).toMatch(/r2 needs the Cloudflare accountId/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, bucket: "Bad_Bucket" }).join()).toMatch(/bucket:/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, provider: "s3", accountId: undefined }).join()).toMatch(/s3 needs the endpoint/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, provider: "ovh", accountId: undefined }).join()).toMatch(/ovh needs the region/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, database: { mode: "pitr" } }).join()).toMatch(/pgData .* is required for pitr/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, database: { mode: "pitr", pgData: "relative/dir" } }).join()).toMatch(/absolute path/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, files: { schedule: "every night" } }).join()).toMatch(/files.schedule must be a cron/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, files: { keep: { daily: -1 } } }).join()).toMatch(/files.keep.daily/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, alerts: { maxAgeHours: 0 } }).join()).toMatch(/maxAgeHours/);
  });

  test("keys are vault references, required when enabled; a key itself is refused", () => {
    expect(backupSettingsProblems({ ...R2_SETTINGS, accessKeyRef: undefined }).join()).toMatch(/accessKeyRef is required/);
    expect(backupSettingsProblems({ ...R2_SETTINGS, enabled: false, accessKeyRef: undefined, secretKeyRef: undefined, resticPasswordRef: undefined })).toEqual([]);
    expect(backupSettingsProblems({ ...R2_SETTINGS, secretKeyRef: SECRETS.secretAccessKey }).join()).toMatch(/secretKeyRef must be a vault entry/);
  });
});

describe("endpoints and locations", () => {
  test("r2: the account's endpoint, region auto", () => {
    expect(backupEndpoint({ provider: "r2", accountId: "0123456789abcdef0123456789abcdef" })).toEqual({ endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", region: "auto" });
  });
  test("ovh: s3.<region>.io.cloud.ovh.net", () => {
    expect(backupEndpoint({ provider: "ovh", region: "sbg" })).toEqual({ endpoint: "https://s3.sbg.io.cloud.ovh.net", region: "sbg" });
  });
  test("s3: the given endpoint and region", () => {
    expect(backupEndpoint({ provider: "s3", endpoint: "https://minio.local:9000/", region: "eu-1" })).toEqual({ endpoint: "https://minio.local:9000", region: "eu-1" });
  });
  test("restic repository and WAL-G prefix under the bucket's prefix", () => {
    const s = normalizeBackupSettings(R2_SETTINGS)!;
    expect(backupResticRepository(s)).toBe("s3:https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/polpo-backups/inst-a/files");
    expect(backupWalgPrefix(s)).toBe("s3://polpo-backups/inst-a/pg");
    expect(backupWalgPrefix({ bucket: "b" })).toBe("s3://b/pg");
  });
});

describe("children's environment: keys in env, never in argv", () => {
  const s = normalizeBackupSettings(R2_SETTINGS)!;

  test("restic gets the repository, its password and the S3 keys; the process env (PATH) is kept", () => {
    const env = resticEnv(s, creds, { PATH: "/usr/bin:/bin", AWS_SESSION_TOKEN: "leak", AWS_PROFILE: "other", RESTIC_PASSWORD_FILE: "/x" });
    expect(env).toMatchObject({
      PATH: "/usr/bin:/bin",
      AWS_ACCESS_KEY_ID: SECRETS.accessKeyId, AWS_SECRET_ACCESS_KEY: SECRETS.secretAccessKey, AWS_DEFAULT_REGION: "auto",
      RESTIC_PASSWORD: SECRETS.resticPassword, RESTIC_REPOSITORY: backupResticRepository(s),
    });
    expect(env.AWS_SESSION_TOKEN).toBeUndefined();
    expect(env.AWS_PROFILE).toBeUndefined();
    expect(env.RESTIC_PASSWORD_FILE).toBeUndefined();
  });

  test("restic without its password is refused", () => {
    expect(() => resticEnv(s, { accessKeyId: "a", secretAccessKey: "b" }, {})).toThrow(/repository password/);
  });

  test("WAL-G: prefix, endpoint, path style and the database from DATABASE_URL", () => {
    const env = walgEnv(s, creds, "postgres://polpo:p%40ss@db.local:5433/polpo?sslmode=require", { PATH: "/bin" });
    expect(env).toMatchObject({
      PATH: "/bin", WALG_S3_PREFIX: "s3://polpo-backups/inst-a/pg", AWS_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
      AWS_REGION: "auto", AWS_S3_FORCE_PATH_STYLE: "true", PGHOST: "db.local", PGPORT: "5433", PGUSER: "polpo", PGPASSWORD: "p@ss", PGDATABASE: "polpo",
      PGSSLMODE: "require", PGDATA: "/var/lib/postgresql/16/main",
    });
    expect(env.RESTIC_PASSWORD).toBeUndefined();
  });

  test("DATABASE_URL must be postgres", () => {
    expect(() => pgEnvFromUrl("mysql://x@y/z")).toThrow(/postgres/);
  });

  test("no argument ever holds a key", () => {
    const all = [
      ...resticBackupArgs(["/p"], [...BACKUP_DEFAULT_EXCLUDES], ["polpo", "files"]),
      ...resticForgetArgs(s.files.keep, "files"),
      ...walgRetainArgs(14),
    ];
    for (const secret of Object.values(SECRETS)) expect(all.join(" ")).not.toContain(secret);
  });

  test("scrub hides keys in error text", () => {
    expect(scrub(`denied for ${SECRETS.secretAccessKey}`, [SECRETS.secretAccessKey, "abc"])).toBe("denied for [redacted]");
  });
});

describe("arguments", () => {
  test("backup: json, tags, excludes, then the paths", () => {
    expect(resticBackupArgs(["/w"], ["logs/**"], ["polpo", "files"])).toEqual([
      "-o", "s3.bucket-lookup=path", "backup", "--json", "--one-file-system", "--tag", "polpo", "--tag", "files", "--exclude", "logs/**", "--", "/w",
    ]);
  });
  test("retention: forget --prune with the keep policy, per tag", () => {
    expect(resticForgetArgs({ daily: 14, weekly: 8, monthly: 6 }, "files")).toEqual([
      "-o", "s3.bucket-lookup=path", "forget", "--prune", "--json", "--tag", "files", "--group-by", "host,tags",
      "--keep-daily", "14", "--keep-weekly", "8", "--keep-monthly", "6",
    ]);
    expect(walgRetainArgs(14)).toEqual(["delete", "retain", "FULL", "14", "--confirm"]);
  });
});

describe("parsers", () => {
  test("restic summary, missing repository, WAL-G names and lists", () => {
    expect(parseResticSummary('{"message_type":"status"}\n{"message_type":"summary","snapshot_id":"abc","data_added":10,"files_new":1,"files_changed":2}\n'))
      .toEqual({ snapshotId: "abc", bytesAdded: 10, filesNew: 1, filesChanged: 2 });
    expect(resticRepoMissing({ code: 10, stdout: "", stderr: "" })).toBe(true);
    expect(resticRepoMissing({ code: 1, stdout: "", stderr: "Fatal: unable to open config file" })).toBe(true);
    expect(resticRepoMissing({ code: 1, stdout: "", stderr: "Access Denied" })).toBe(false);
    expect(parseWalgBackupName("INFO: Wrote backup with name base_000000010000000000000007")).toBe("base_000000010000000000000007");
    expect(parseWalgBackupList('[{"backup_name":"base_1","time":"2026-12-08T02:30:00Z"}]')).toEqual([{ name: "base_1", time: "2026-12-08T02:30:00Z" }]);
    expect(isInside("/a/b/c", "/a/b")).toBe(true);
    expect(isInside("/a/bc", "/a/b")).toBe(false);
  });
});

describe("staleness", () => {
  const s = normalizeBackupSettings(R2_SETTINGS)!;
  const run = (kind: "files" | "database", at: string, ok = true): BackupRun => ({ id: `r-${kind}-${at}`, kind, trigger: "schedule", startedAt: at, durationMs: 60_000, ok });

  test("age of the newest successful run; stale past maxAgeHours", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    const ages = backupAges(s, [run("files", "2026-12-08T03:00:00Z", false), run("files", "2026-12-07T03:00:00Z"), run("database", "2026-12-08T02:30:00Z")], now);
    expect(ages).toEqual([
      { kind: "files", lastOkAt: "2026-12-07T03:01:00.000Z", ageHours: 33, stale: true },
      { kind: "database", lastOkAt: "2026-12-08T02:31:00.000Z", ageHours: 9.5, stale: false },
    ]);
  });

  test("database off: only files are tracked", () => {
    const off = normalizeBackupSettings({ ...R2_SETTINGS, database: { mode: "off" } })!;
    expect(backupAges(off, []).map((a) => a.kind)).toEqual(["files"]);
  });
});

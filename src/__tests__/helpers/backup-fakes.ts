/**
 * Fake restic, wal-g and pg_dump for the backup tests: node scripts on a temp folder put first on
 * PATH. Each call appends { bin, args, env } (the env variables the tests look at) to $FAKE_LOG; the
 * behaviour comes from FAKE_* variables in the child's environment.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { normalizeBackupSettings, type PolpoSettings, type VaultEntry, type VaultStore } from "@polpo-ai/core";
import { BackupService, type BackupServiceDeps } from "../../backup/service.js";

export const SECRETS = {
  accessKeyId: "AKIAFAKEACCESS0001",
  secretAccessKey: "fake-secret-key-0123456789abcdef",
  resticPassword: "fake-restic-password-xyz",
};

const LOGGED_ENV = [
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION", "AWS_REGION", "AWS_ENDPOINT", "AWS_S3_FORCE_PATH_STYLE", "AWS_SESSION_TOKEN",
  "RESTIC_REPOSITORY", "RESTIC_PASSWORD", "WALG_S3_PREFIX", "PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGDATA", "GOGC",
];

const common = (name: string) => `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const args = process.argv.slice(2);
const env = {};
for (const k of ${JSON.stringify(LOGGED_ENV)}) if (process.env[k] !== undefined) env[k] = process.env[k];
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ bin: ${JSON.stringify(name)}, args, env }) + "\\n");
const has = (a) => args.includes(a);
`;

const RESTIC = `${common("restic")}
if (has("cat")) {
  if (process.env.FAKE_RESTIC_CAT === "missing") { process.stderr.write("Fatal: unable to open config file: Stat: The specified key does not exist.\\nIs there a repository at the following location?\\n"); process.exit(10); }
  if (process.env.FAKE_RESTIC_CAT === "denied") { process.stderr.write("Fatal: Access Denied for key " + process.env.AWS_SECRET_ACCESS_KEY + "\\n"); process.exit(1); }
  process.stdout.write("{}\\n"); process.exit(0);
}
if (has("init")) { process.stdout.write("created restic repository\\n"); process.exit(0); }
if (has("backup")) {
  if (has("--stdin")) { let n = 0; process.stdin.on("data", (d) => { n += d.length; }); process.stdin.on("end", () => {
    process.stdout.write(JSON.stringify({ message_type: "summary", snapshot_id: "dddd0000dddd0000", data_added: n }) + "\\n"); process.exit(0); }); return; }
  if (process.env.FAKE_RESTIC_BACKUP_EXIT) { process.stderr.write("backup failed for password " + process.env.RESTIC_PASSWORD + "\\n"); process.exit(Number(process.env.FAKE_RESTIC_BACKUP_EXIT)); }
  process.stdout.write(JSON.stringify({ message_type: "status", percent_done: 0.5 }) + "\\n");
  process.stdout.write(JSON.stringify({ message_type: "summary", snapshot_id: "aaaa1111bbbb2222", data_added: 4096, files_new: 3, files_changed: 1 }) + "\\n");
  process.exit(0);
}
if (has("forget")) { process.stdout.write("[]\\n"); process.exit(0); }
if (has("snapshots")) {
  process.stdout.write(JSON.stringify([
    { id: "aaaa1111bbbb2222cccc", short_id: "aaaa1111", time: "2026-12-07T03:00:00Z", tags: ["polpo", "files"], paths: ["/x"] },
    { id: "dddd0000dddd0000eeee", short_id: "dddd0000", time: "2026-12-07T02:30:00Z", tags: ["polpo", "database"], paths: ["/database.dump"] },
  ]) + "\\n"); process.exit(0);
}
if (has("check")) { if (process.env.FAKE_RESTIC_CHECK_EXIT) { process.stderr.write("error: pack damaged\\n"); process.exit(1); } process.stdout.write("no errors were found\\n"); process.exit(0); }
if (has("restore")) { const t = args[args.indexOf("--target") + 1]; fs.mkdirSync(t, { recursive: true }); fs.writeFileSync(path.join(t, "restored.txt"), "ok"); process.stdout.write("restoring done\\n"); process.exit(0); }
process.exit(0);
`;

const WALG = `${common("wal-g")}
const cmd = args[0];
if (cmd === "wal-push") {
  const code = Number(process.env.FAKE_WALG_PUSH_EXIT || 0);
  if (code) process.stderr.write("ERROR: upload failed (secret " + process.env.AWS_SECRET_ACCESS_KEY + ")\\n");
  process.exit(code);
}
if (cmd === "wal-fetch") { if (process.env.FAKE_WALG_FETCH_EXIT) process.exit(Number(process.env.FAKE_WALG_FETCH_EXIT)); fs.writeFileSync(args[2], "wal"); process.exit(0); }
if (cmd === "backup-push") { process.stderr.write("INFO: 2026/12/08 02:30:01.000 Wrote backup with name base_000000010000000000000007\\n"); process.exit(0); }
if (cmd === "delete") process.exit(0);
if (cmd === "backup-list") {
  process.stdout.write(JSON.stringify([
    { backup_name: "base_000000010000000000000003", time: "2026-12-06T02:30:00Z", wal_file_name: "000000010000000000000003" },
    { backup_name: "base_000000010000000000000007", time: "2026-12-08T02:30:00Z", wal_file_name: "000000010000000000000007" },
  ]) + "\\n"); process.exit(0);
}
if (cmd === "backup-fetch") { fs.mkdirSync(args[1], { recursive: true }); fs.writeFileSync(path.join(args[1], "PG_VERSION"), "16"); fs.writeFileSync(path.join(args[1], "postgresql.auto.conf"), "# auto\\n"); process.exit(0); }
process.exit(0);
`;

const PG_DUMP = `${common("pg_dump")}
process.stdout.write("PGDMP-fake-dump-bytes");
process.exit(0);
`;

export interface Fakes {
  root: string;
  binDir: string;
  log: string;
  workDir: string;
  polpoDir: string;
  /** The process env for the service: PATH is the fakes and node (for their shebang), so a real restic / wal-g / pg_dump on the host is never used. */
  env: Record<string, string | undefined>;
  calls: () => Array<{ bin: string; args: string[]; env: Record<string, string> }>;
}

export function makeFakes(opts: { only?: Array<"restic" | "wal-g" | "pg_dump"> } = {}): Fakes {
  const root = mkdtempSync(join(tmpdir(), "polpo-backup-test-"));
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  const write = (name: string, body: string) => {
    if (opts.only && !opts.only.includes(name as never)) return;
    writeFileSync(join(binDir, name), body);
    chmodSync(join(binDir, name), 0o755);
  };
  write("restic", RESTIC);
  write("wal-g", WALG);
  write("pg_dump", PG_DUMP);
  const workDir = join(root, "project");
  const polpoDir = join(workDir, ".polpo");
  mkdirSync(polpoDir, { recursive: true });
  writeFileSync(join(workDir, "notes.md"), "hello");
  const log = join(root, "calls.log");
  // only the fakes' folder and node's: a real restic / wal-g on the host is never found
  const nodeDir = process.execPath.replace(/\/[^/]+$/, "");
  const env: Record<string, string | undefined> = { PATH: [binDir, nodeDir].join(delimiter), HOME: root, FAKE_LOG: log, POLPO_BACKUP_LOCK: join(root, "backup-host.lock"), POLPO_BACKUP_NO_SCOPE: "1" };
  return {
    root, binDir, log, workDir, polpoDir, env,
    calls: () => (existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

export function fakeVault(entries: Record<string, Record<string, string>> = {
  "infra/r2": { accessKeyId: SECRETS.accessKeyId, secretAccessKey: SECRETS.secretAccessKey },
  "infra/restic": { password: SECRETS.resticPassword },
}): VaultStore {
  const get = async (owner: string, service: string) => {
    const c = entries[`${owner}/${service}`];
    return c ? ({ type: "custom", credentials: c } as unknown as VaultEntry) : undefined;
  };
  return { get } as unknown as VaultStore;
}

export const R2_SETTINGS = {
  enabled: true,
  provider: "r2",
  accountId: "0123456789abcdef0123456789abcdef",
  bucket: "polpo-backups",
  prefix: "inst-a",
  accessKeyRef: { owner: "infra", service: "r2" },
  secretKeyRef: { owner: "infra", service: "r2" },
  resticPasswordRef: { owner: "infra", service: "restic" },
  database: { mode: "pitr", pgData: "/var/lib/postgresql/16/main" },
};

export function makeService(f: Fakes, backup: unknown, extra: Partial<Omit<BackupServiceDeps, "settings" | "vault">> & { settings?: Record<string, unknown>; vault?: VaultStore | null } = {}) {
  const { settings: extraSettings, vault: extraVault, ...rest } = extra;
  const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
  const settings = { databaseUrl: "postgres://polpo:pg-pass-123456@db.local:5433/polpo", ...(extraSettings ?? {}), backup: normalizeBackupSettings(backup) } as unknown as PolpoSettings;
  const vault = extraVault === null ? undefined : extraVault ?? fakeVault();
  const service = new BackupService({
    polpoDir: () => f.polpoDir,
    workDir: () => f.workDir,
    settings: () => settings,
    vault: () => vault,
    env: () => f.env,
    emit: (event, payload) => emitted.push({ event, payload }),
    archiverStats: async () => ({ archived_count: 12, failed_count: 0, last_archived_wal: "000000010000000000000007" }),
    throttleTools: () => ({}),
    ...rest,
  });
  return { service, emitted, settings };
}


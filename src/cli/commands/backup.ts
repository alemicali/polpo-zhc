/**
 * polpo backup: the instance's off-host backups from the command line (see docs/backup.md).
 *
 *   polpo backup wal-push <walPath> -d <dir>           Postgres archive_command (exit ≠ 0 on failure: Postgres retries)
 *   polpo backup wal-fetch <walName> <destPath> -d <dir>  Postgres restore_command during a recovery
 *   polpo backup run [files|database|all] -d <dir>     back up now
 *   polpo backup status -d <dir>                       settings, tools, keys, newest backups, alerts
 *   polpo backup restore-files --snapshot <id|latest> --target <empty dir>
 *   polpo backup restore-db --target-time <ISO> --pgdata <new empty dir>
 *
 * The keys come from the vault entries named in settings.backup (opened without migrations), or from
 * POLPO_BACKUP_ACCESS_KEY_ID / POLPO_BACKUP_SECRET_ACCESS_KEY / POLPO_BACKUP_RESTIC_PASSWORD when the
 * vault is not reachable (restoring the database that holds it). They reach restic / wal-g only
 * through the child's environment and are never printed.
 */
import { Command } from "commander";
import chalk from "chalk";
import { resolve } from "node:path";
import { normalizeBackupSettings, type PolpoSettings, type VaultStore } from "@polpo-ai/core";
import { getPolpoDir } from "../../core/constants.js";
import { loadEnvFile, loadPolpoConfig } from "../../core/config.js";
import { BACKUP_ENV_OVERRIDES, BackupError, BackupService } from "../../backup/service.js";

interface Ctx { service: BackupService; close: () => Promise<void> }

/** The service for the instance in `dir`, with its vault (unless every key comes from the environment). */
async function open(dir: string, opts: { vault?: boolean } = {}): Promise<Ctx> {
  const workDir = resolve(dir);
  const polpoDir = getPolpoDir(workDir);
  loadEnvFile(polpoDir);
  const file = loadPolpoConfig(polpoDir);
  const raw = (file?.settings ?? {}) as PolpoSettings & { databaseUrl?: string; storage?: "file" | "sqlite" | "postgres" };
  const settings = { ...raw, backup: normalizeBackupSettings((raw as { backup?: unknown }).backup) } as PolpoSettings;
  const envHasKeys = Object.values(BACKUP_ENV_OVERRIDES).every((k) => !!process.env[k]);
  let vault: VaultStore | undefined;
  let close = async () => {};
  if (opts.vault !== false && !envHasKeys) {
    const storage = raw.storage;
    const databaseUrl = raw.databaseUrl || process.env.DATABASE_URL;
    if (storage === "sqlite" || storage === "postgres") {
      const { openStorage } = await import("../../core/storage.js");
      const s = await openStorage({ storage, polpoDir, databaseUrl, role: "runner" });
      if (s.kind !== "file") vault = s.stores.vaultStore as unknown as VaultStore;
      close = () => s.close();
    } else {
      const { EncryptedVaultStore } = await import("../../vault/encrypted-store.js");
      vault = new EncryptedVaultStore(polpoDir) as unknown as VaultStore;
    }
  }
  const service = new BackupService({
    polpoDir: () => polpoDir,
    workDir: () => workDir,
    settings: () => settings,
    vault: () => vault,
    log: (level, message) => { if (level === "warn") console.error(chalk.yellow(message)); },
  });
  return { service, close };
}

function failed(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  console.error(chalk.red(`Error: ${message}`));
  process.exit(err instanceof BackupError && err.status === 409 ? 3 : 1);
}

export function registerBackupCommands(program: Command): void {
  const backup = program
    .command("backup")
    .description("Off-host backups of this instance to an S3 bucket (restic for files, WAL-G or pg_dump for Postgres)");

  backup
    .command("wal-push <walPath>")
    .description("Postgres archive_command: upload one WAL segment with wal-g (exit code ≠ 0 on failure, so Postgres retries)")
    .option("-d, --dir <path>", "The instance's working directory", ".")
    .action(async (walPath: string, opts) => {
      let ctx: Ctx | undefined;
      try {
        ctx = await open(opts.dir);
        const r = await ctx.service.walPush(walPath);
        if (r.code !== 0) console.error(r.error ?? `wal-push failed (exit ${r.code})`);
        process.exitCode = r.code === 0 ? 0 : r.code || 1;
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      } finally {
        await ctx?.close().catch(() => undefined);
      }
    });

  backup
    .command("wal-fetch <walName> <destPath>")
    .description("Postgres restore_command: download one WAL segment with wal-g during a recovery")
    .option("-d, --dir <path>", "The instance's working directory", ".")
    .action(async (walName: string, destPath: string, opts) => {
      let ctx: Ctx | undefined;
      try {
        ctx = await open(opts.dir);
        const r = await ctx.service.walFetch(walName, destPath);
        if (r.code !== 0 && r.error) console.error(r.error);
        process.exitCode = r.code === 0 ? 0 : r.code || 1;
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      } finally {
        await ctx?.close().catch(() => undefined);
      }
    });

  backup
    .command("run [kind]")
    .description("Back up now: files (restic), database (WAL-G base backup or pg_dump) or all (default)")
    .option("-d, --dir <path>", "The instance's working directory", ".")
    .action(async (kind: string | undefined, opts) => {
      const k = (kind ?? "all") as "files" | "database" | "all";
      if (!["files", "database", "all"].includes(k)) failed(new Error(`kind: files, database or all (not "${kind}")`));
      let ctx: Ctx | undefined;
      try {
        ctx = await open(opts.dir);
        const runs = await ctx.service.run(k, "cli");
        for (const r of runs) {
          const what = `${r.kind}${r.mode ? ` (${r.mode})` : ""}`;
          if (r.ok) console.log(chalk.green(`✓ ${what}`) + chalk.dim(` ${Math.round(r.durationMs / 1000)}s${r.snapshotId ? ` · snapshot ${r.snapshotId.slice(0, 8)}` : ""}${r.backupName ? ` · ${r.backupName}` : ""}${r.detail ? ` · ${r.detail}` : ""}`));
          else console.log(chalk.red(`✗ ${what}: ${r.error ?? "failed"}`));
        }
        if (runs.some((r) => !r.ok)) process.exitCode = 1;
      } catch (err) {
        failed(err);
      } finally {
        await ctx?.close().catch(() => undefined);
      }
    });

  backup
    .command("status")
    .description("The backup settings, tools, keys (never shown), newest backups and their age, alerts")
    .option("-d, --dir <path>", "The instance's working directory", ".")
    .option("--json", "Print JSON")
    .action(async (opts) => {
      let ctx: Ctx | undefined;
      try {
        ctx = await open(opts.dir);
        const s = await ctx.service.status({ archiver: true });
        if (opts.json) { console.log(JSON.stringify(s, null, 2)); return; }
        if (!s.configured) { console.log(chalk.dim("Backups are not set up (settings.backup).")); return; }
        const c = s.config!;
        console.log(`${s.enabled ? chalk.green("enabled") : chalk.yellow("disabled")} · ${c.provider} · ${c.bucket}${c.prefix ? `/${c.prefix}` : ""} · ${s.endpoint} (${s.region})`);
        console.log(`files: ${s.repository}  schedule ${c.files.schedule}`);
        console.log(`database: ${c.database.mode}${c.database.mode === "pitr" ? `  ${s.walgPrefix}` : ""}`);
        for (const [k, b] of Object.entries(s.binaries)) console.log(`  ${b.found ? chalk.green("✓") : chalk.red("✗")} ${k} ${b.path ?? b.bin}${b.found ? "" : chalk.dim(` (install it or set ${b.envVar})`)}`);
        for (const [k, v] of Object.entries(s.credentials)) console.log(`  ${v.ok ? chalk.green("✓") : chalk.red("✗")} ${k}: ${v.detail}`);
        for (const a of s.ages) console.log(`${a.kind}: ${a.lastOkAt ? `newest ${a.lastOkAt} (${a.ageHours} h ago)` : "no backup yet"}${a.stale ? chalk.yellow(" STALE") : ""}`);
        if (s.archiver) console.log(`pg_stat_archiver: ${JSON.stringify(s.archiver)}`);
        for (const a of s.alerts) console.log(chalk.yellow(`! ${a.message}`));
        for (const p of s.problems) console.log(chalk.red(`! ${p}`));
        if (c.database.mode === "pitr") console.log(chalk.dim(`postgresql.conf:\n  ${ctx.service.postgresConf(resolve(opts.dir)).join("\n  ")}`));
      } catch (err) {
        failed(err);
      } finally {
        await ctx?.close().catch(() => undefined);
      }
    });

  backup
    .command("restore-files")
    .description("Restore a files snapshot into an empty folder (never into the live instance)")
    .requiredOption("--snapshot <id>", "A restic snapshot id, or latest")
    .requiredOption("--target <dir>", "An empty folder outside the instance")
    .option("-d, --dir <path>", "The instance's working directory", ".")
    .action(async (opts) => {
      let ctx: Ctx | undefined;
      try {
        ctx = await open(opts.dir);
        const r = await ctx.service.restoreFiles({ snapshot: opts.snapshot, target: opts.target });
        console.log(chalk.green(`Restored ${r.snapshot} into ${r.target}`));
        if (r.detail) console.log(chalk.dim(r.detail));
      } catch (err) {
        failed(err);
      } finally {
        await ctx?.close().catch(() => undefined);
      }
    });

  backup
    .command("restore-db")
    .description("Point-in-time recovery of Postgres into a new, empty data directory (WAL-G backup-fetch + recovery settings)")
    .requiredOption("--target-time <iso>", "Recover up to this time, e.g. 2026-12-08T10:30:00Z")
    .requiredOption("--pgdata <dir>", "A new, empty data directory (not the running cluster's)")
    .option("--polpo-command <cmd>", "The polpo command Postgres runs in restore_command", "polpo")
    .option("-d, --dir <path>", "The instance's working directory", ".")
    .action(async (opts) => {
      let ctx: Ctx | undefined;
      try {
        ctx = await open(opts.dir);
        const r = await ctx.service.restoreDb({ targetTime: opts.targetTime, pgdata: opts.pgdata, polpoCommand: opts.polpoCommand, instanceDir: resolve(opts.dir) });
        console.log(chalk.green(`Base backup ${r.backup} fetched into ${r.pgdata}; recovery up to ${r.targetTime} is set in postgresql.auto.conf.`));
        console.log("Next:");
        for (const step of r.next) console.log(`  ${step}`);
      } catch (err) {
        failed(err);
      } finally {
        await ctx?.close().catch(() => undefined);
      }
    });
}

# Instance backup

Each Polpo instance can back itself up to an S3-compatible bucket: **Cloudflare R2**, **OVHcloud
Object Storage**, or any S3 endpoint (AWS, MinIO, Wasabi, B2…). The settings live in
`settings.backup` of `.polpo/polpo.json`. Change them from **Settings → Backup**, `PUT /api/v1/backup/config`,
the MCP tool `polpo_backup_configure`, or Polpo's chat.

**Off by default.** Without `settings.backup.enabled: true` nothing is scheduled and nothing is uploaded.

## What is backed up

| What | Engine | Where in the bucket | When |
|---|---|---|---|
| Files: the project folder and `.polpo/` (config, vault file, task outputs, memory, skills…) | [restic](https://restic.net) | `<bucket>/<prefix>/files` (a restic repository) | `files.schedule` (default `0 3 * * *`) |
| Postgres, `database.mode: "pitr"`: point-in-time recovery | [WAL-G](https://github.com/wal-g/wal-g) | `<bucket>/<prefix>/pg` | base backups on `database.baseBackupSchedule` (default `30 2 * * *`); every WAL segment as soon as Postgres closes it |
| Postgres, `database.mode: "dump"`: one logical dump per run | `pg_dump -Fc` piped into `restic backup --stdin` | same restic repository, tag `database` | `database.dumpSchedule` (default `30 2 * * *`) |

Notes:
- **SQLite storage.** The live `state.db` is not copied file by file. Each run takes a consistent copy
  first, using SQLite's online backup, and that copy goes into the snapshot.
- **Always left out:**
  - personal CLI sign-ins (`.polpo-cli`, `.polpo/cli-sessions.json`)
  - restic's own cache
  - SQLite's `-wal` / `-shm` files
  - a Postgres data directory inside the project
- **`files.excludes`.** Default: `logs/**`, `cache/**`, `**/*.tmp`, `tmp/**`, `node_modules/**`.
- **File retention.** After each files run, `restic forget --prune` keeps `files.keep`:
  `daily` 14, `weekly` 8, `monthly` 6 by default.
- **WAL-G retention.** After each base backup, `wal-g delete retain FULL <n> --confirm` keeps
  `database.retainBaseBackups` base backups (default 14) and the WAL needed to replay them.
- **Encryption.** The restic repository is encrypted with the restic password. Back up that password
  somewhere other than the instance: without it the snapshots cannot be read.

## Credentials: vault references only

`polpo.json` never holds a key. Each credential is a reference to a vault entry,
`{ owner, service, field? }`:

| Setting | What the entry holds | Field names tried when `field` is absent |
|---|---|---|
| `accessKeyRef` | the bucket's access key id | `accessKeyId`, `access_key_id`, `aws_access_key_id`, `accessKey`, `keyId`, `username`, … |
| `secretKeyRef` | the bucket's secret access key | `secretAccessKey`, `secret_access_key`, `aws_secret_access_key`, `secretKey`, `secret`, `password`, … |
| `resticPasswordRef` | restic's repository password | `resticPassword`, `restic_password`, `repositoryPassword`, `password`, `passphrase`, … |

The keys are read when a run starts. They reach restic, WAL-G and pg_dump **only through the child
process environment**, never as arguments:
- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `AWS_DEFAULT_REGION`
- `RESTIC_PASSWORD`

Every message shown back (errors, run details, alerts) is scrubbed of these values.

**Restoring on a new machine.** The instance's vault may not be there yet. In that case the three
values can be given as environment variables, and they win over the vault:
- `POLPO_BACKUP_ACCESS_KEY_ID`
- `POLPO_BACKUP_SECRET_ACCESS_KEY`
- `POLPO_BACKUP_RESTIC_PASSWORD`

When all three are set, `polpo backup` does not open the vault at all.

## Setting up a bucket

### Cloudflare R2

1. In the Cloudflare dashboard go to **R2 → Create bucket**, for example `polpo-backups`. Choose a
   location hint near the server.
2. Go to **R2 → Manage R2 API Tokens → Create API token**. Choose *Object Read & Write*, scoped to that
   bucket. Copy the **Access Key ID** and the **Secret Access Key**.
3. Note your **Account ID** (32 hex characters, shown on the R2 overview page).
4. Store the keys and a long random restic password in the vault, for example as entry `infra/r2`
   with `accessKeyId` + `secretAccessKey`, and entry `infra/restic` with `password`.
5. In Settings → Backup fill in:
   - provider **Cloudflare R2**
   - the account id
   - the bucket
   - a prefix per instance (for example the instance name)
   - the three vault references

   The endpoint is `https://<accountId>.r2.cloudflarestorage.com` and the region is `auto`.

```json
"backup": {
  "enabled": true,
  "provider": "r2",
  "accountId": "0123456789abcdef0123456789abcdef",
  "bucket": "polpo-backups",
  "prefix": "inst-a",
  "accessKeyRef": { "owner": "infra", "service": "r2" },
  "secretKeyRef": { "owner": "infra", "service": "r2" },
  "resticPasswordRef": { "owner": "infra", "service": "restic" },
  "files": { "schedule": "0 3 * * *", "keep": { "daily": 14, "weekly": 8, "monthly": 6 } },
  "database": { "mode": "pitr", "pgData": "/var/lib/postgresql/16/main", "baseBackupSchedule": "30 2 * * *", "retainBaseBackups": 14 },
  "alerts": { "maxAgeHours": 26 },
  "resources": { "lowPriority": true, "memoryMaxMB": 768, "minFreeMemoryMB": 1200, "waitMaxMinutes": 120 }
}
```

### OVHcloud Object Storage

1. In the OVHcloud Control Panel go to **Public Cloud → Object Storage → Create an object container**.
   Choose the *S3 API* type, the *Standard* class and a region, for example `GRA`.
2. Go to **Public Cloud → Users & Roles**. Create a user with the *ObjectStore operator* role, then
   **Generate S3 credentials**. Copy the access key and the secret key.
3. Store them, and a restic password, in the vault.
4. In Settings → Backup choose provider **OVHcloud**, the region (`gra`, `sbg`, `rbx`, `de`, `uk`,
   `waw`, `bhs`, …), the bucket and the prefix. The endpoint is `https://s3.<region>.io.cloud.ovh.net`.

### Any other S3

Choose provider `s3` and give `endpoint` and `region`. The defaults are `https://s3.amazonaws.com` and
`us-east-1`. Path-style addressing is always used, so it works for MinIO too.

**One bucket, many instances.** Give each instance its own `prefix`. Each prefix then holds its own
restic repository (`<prefix>/files`) and WAL-G store (`<prefix>/pg`).

**Test connection.** The button, `POST /backup/test`, or `polpo_backup_run kind: "test"` checks
three things:
- the binaries are installed;
- the keys resolve;
- the restic repository answers (`restic cat config`).

If the repository does not exist yet, it is created on the first files run.

## Installing the binaries

The server and `polpo backup` look for the binaries on `PATH`. Each one can be overridden with an
environment variable:

| Binary | Needed for | Override |
|---|---|---|
| `restic` (≥ 0.16) | files; `database.mode: "dump"` | `POLPO_RESTIC_BIN` |
| `wal-g` (Postgres build, ≥ 3.0) | `database.mode: "pitr"` | `POLPO_WALG_BIN` |
| `pg_dump` (same major as the server) | `database.mode: "dump"` | `POLPO_PG_DUMP_BIN` |

```bash
# restic (Debian/Ubuntu ship an older one; the release binary is better)
curl -fsSL -o /tmp/restic.bz2 https://github.com/restic/restic/releases/download/v0.17.3/restic_0.17.3_linux_amd64.bz2
bunzip2 /tmp/restic.bz2 && sudo install -m 0755 /tmp/restic /usr/local/bin/restic

# WAL-G for Postgres
curl -fsSL -o /tmp/wal-g.tar.gz https://github.com/wal-g/wal-g/releases/download/v3.0.5/wal-g-pg-ubuntu-22.04-amd64.tar.gz
tar -xzf /tmp/wal-g.tar.gz -C /tmp && sudo install -m 0755 /tmp/wal-g-pg-ubuntu-22.04-amd64 /usr/local/bin/wal-g
```

If a binary is missing, the run fails with a clear message, the status shows it, and an alert is
sent with reason `missing-binary`.

## Postgres point-in-time recovery: postgresql.conf

With `database.mode: "pitr"`, Postgres pushes every WAL segment itself through `archive_command`.
Set `database.pgData` to the cluster's data directory, then add these lines to `postgresql.conf`.
Replace `<instanceDir>` with the instance's working directory, the folder that holds `.polpo/`.
Settings → Backup and `polpo backup status` print them filled in.

```
wal_level = replica
archive_mode = on
archive_command = 'polpo backup wal-push %p -d <instanceDir>'
archive_timeout = 60
```

Then restart Postgres. Changing `archive_mode` and `wal_level` needs a restart.

- `archive_timeout = 60` forces a segment switch at least once a minute. You lose at most about a
  minute of data, even on a quiet database.
- Postgres runs `archive_command` as the `postgres` OS user. That user needs three things:
  - `polpo` on its `PATH` (or use the absolute path to the `polpo` binary in the command);
  - read access to `<instanceDir>/.polpo` (polpo.json and the vault);
  - the `POLPO_VAULT_KEY` environment, or the `POLPO_BACKUP_*` overrides.
- `polpo backup wal-push` exits non-zero on any failure. Postgres then keeps the segment and retries,
  so nothing is lost while the bucket is unreachable. Watch `pg_stat_archiver`:
  `GET /backup/status` reports `failed_count` and `last_failed_wal`.
- Run a first base backup straight away: **Run now** with kind "database", or
  `polpo backup run database`. WAL can only be replayed on top of a base backup.

## Sharing the server with the agents

Backups read data while the agents keep working: no task is paused and nothing is locked (WAL-G
takes a non-exclusive base backup; restic only reads files). What they do take is CPU, disk, network
and memory, so `settings.backup.resources` keeps them out of the way:

| Field | Default | What it does |
|---|---|---|
| `lowPriority` | `true` | restic, WAL-G base backups / retention and pg_dump run under `nice -n 19` and `ionice -c 3` (idle class): they use only the CPU and disk the agents leave free. |
| `memoryMaxMB` | `768` | Each heavy run goes in a transient systemd scope (`systemd-run --user --scope -p MemoryMax=…M -p MemorySwapMax=0`). Over the cap the kernel stops the backup only (the run is recorded as failed and alerted), never the server or Postgres. `0`: no cap. Without a reachable user manager, only nice / ionice apply. |
| `minFreeMemoryMB` | `1200` | A **scheduled** run waits while the host's available memory (`MemAvailable`) is under this. Manual runs never wait for memory. `0`: never waits. |
| `waitMaxMinutes` | `120` | How long a run waits (memory, or another backup on the host) before it is recorded as skipped (`Skipped after waiting …`); the stale alert follows if it keeps happening. |

Always on:

- **One heavy run at a time per host**, across every instance of the same user: a lock file
  (`~/.cache/polpo/backup-host.lock`, `POLPO_BACKUP_LOCK` overrides it). A run that finds it taken
  waits (status `running[].waiting: "host"`, or `"memory"`), checking every minute.
- **Lean memory**: `GOGC=20`, `RESTIC_READ_CONCURRENCY=2`, `WALG_UPLOAD_CONCURRENCY=2`,
  `WALG_UPLOAD_DISK_CONCURRENCY=1` unless set in the server's environment.
- `wal-push` (archive_command) is never throttled or queued: a WAL segment is small and Postgres
  waits for it.

Stagger the schedules of instances on the same host (e.g. 15 minutes apart) so they rarely queue.

## Status, history, alerts and verify

**Status.** Settings → Backup, `GET /backup/status`, `polpo_backup_status`, the MCP card
`polpo_backup_show` and `polpo backup status` all show:
- whether backup is enabled and the bucket target;
- whether each key resolves (never the value);
- which binaries were found;
- the newest successful files and database backup, with their age;
- the open alerts;
- the archiver's counters (pitr);
- the postgresql.conf lines.

**History.** The last 200 runs are kept in `.polpo/backup/history.json`:
- `GET /backup/history`
- `polpo_backup_snapshots`

**Snapshots.** These list the restic snapshots (files and dumps) and the WAL-G base backups:
- `GET /backup/snapshots`
- `polpo_backup_snapshots`
- the UI's "Latest backups" list

**Alerts.** The `backup:alert` event fires in two cases:
- a run fails (`run-failed`);
- the newest successful backup of a kind is older than `alerts.maxAgeHours` (`stale`, default 26 h,
  checked every 15 minutes), or there is still none that long after backups were enabled.

Notification rules on `backup:*` route it. Without such rules the alert goes to the instance's
channels. Each stale backup is announced once, not again on every check. Every finished run also
emits `backup:run`.

**Verify.** `POST /backup/verify`, `polpo_backup_run kind: "verify"`, the **Verify** button, or
`polpo backup run verify` runs:
- `restic check --read-data-subset=1%`;
- with pitr, `wal-g backup-list`, to confirm the base backups are readable.

The result is recorded as a run.

`POST /backup/run` answers straight away by default (202 with the kinds started). Pass `wait: true`
to block until the run ends and get the run. Only one run of each kind can go at a time; a second one gets 409.

## Restoring

Restores are CLI-only and never write into the live instance.

### Files

```bash
polpo backup status                                  # or GET /backup/snapshots: pick a snapshot id
polpo backup restore-files --snapshot latest --target /srv/restore/inst-a -d /srv/polpo/inst-a
```

The target must be an empty folder outside the project and outside `.polpo`. Copy back what you
need, or move the restored folder into place while the server is stopped.

**On a new machine:**
1. Copy `.polpo/polpo.json` to the machine, or write a minimal one with `settings.backup`.
2. Export the three `POLPO_BACKUP_*` variables.
3. Run `restore-files`.
4. The restored `.polpo/vault.enc` still needs the original `POLPO_VAULT_KEY`.

### Database from a dump (`mode: "dump"`)

```bash
restic -o s3.bucket-lookup=path -r s3:<endpoint>/<bucket>/<prefix>/files snapshots --tag database
restic -o s3.bucket-lookup=path -r s3:<endpoint>/<bucket>/<prefix>/files dump <snapshotId> database.dump > database.dump
pg_restore --clean --if-exists -d "$DATABASE_URL" database.dump
```

Give restic its keys through the environment: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and
`RESTIC_PASSWORD`.

### Database to a point in time (`mode: "pitr"`)

```bash
polpo backup restore-db --target-time 2026-12-08T10:30:00Z --pgdata /var/lib/postgresql/16/restore -d /srv/polpo/inst-a
```

What it does:
1. Picks the newest base backup taken before the target time.
2. Fetches it with `wal-g backup-fetch` into the new, empty data directory. It refuses the running
   cluster's `pgData` and any non-empty folder.
3. Writes `recovery.signal`.
4. Writes these lines to `postgresql.auto.conf`. The command is this CLI by absolute path, because
   Postgres has no `polpo` on its PATH; `--polpo-command` overrides it. On a quiet database, a target
   time after the last archived commit makes Postgres stop with "recovery ended before configured
   recovery target was reached": pick an earlier time, or wait for the next WAL segment to be archived
   (`archive_timeout = 60`).

```
restore_command = '<node> <polpo cli> backup wal-fetch %f %p -d <instanceDir>'
recovery_target_time = '<target time, as YYYY-MM-DD HH:MM:SS.mmm+00>'
recovery_target_action = 'promote'
archive_mode = 'off'
```

`archive_mode = 'off'` stops the restored copy from pushing its own WAL over the original's history.

Next steps:
1. Run `chown -R postgres:postgres <pgdata>` and `chmod 700 <pgdata>`.
2. Start it on another port: `pg_ctl -D <pgdata> -o "-p 5433" start`. Postgres replays the archived
   WAL up to the target time, then promotes.
3. Check the data, then switch the instance's `DATABASE_URL` (or the data directory) over.
4. Turn `archive_mode` back on if this becomes the primary.

`--polpo-command` changes the command written in `restore_command`, for example an absolute path.

## CLI reference

| Command | What it does |
|---|---|
| `polpo backup wal-push <walPath> [-d dir]` | Postgres `archive_command`: pushes one WAL segment (`wal-g wal-push`); non-zero exit on failure |
| `polpo backup wal-fetch <walName> <destPath> [-d dir]` | Postgres `restore_command`: fetches one segment (`wal-g wal-fetch`) |
| `polpo backup run [files\|database\|all\|verify] [-d dir]` | Runs a backup now, in the foreground |
| `polpo backup status [--json] [-d dir]` | Status, the newest backups, alerts and the postgresql.conf lines |
| `polpo backup restore-files --snapshot <id\|latest> --target <emptyDir> [-d dir]` | Restores a files snapshot |
| `polpo backup restore-db --target-time <iso> --pgdata <emptyDir> [--polpo-command polpo] [-d dir]` | Prepares a PITR restore |

## Surfaces

| Surface | What |
|---|---|
| REST | `GET /backup/status`, `PUT /backup/config`, `POST /backup/run`, `POST /backup/verify`, `POST /backup/test`, `GET /backup/snapshots`, `GET /backup/history` |
| MCP | `polpo_backup_status`, `polpo_backup_configure`, `polpo_backup_run` (files, database, all, verify, test), `polpo_backup_snapshots`; the card `polpo_backup_show` |
| Polpo's chat | `backup_status`, `backup_configure`, `backup_run`, `backup_snapshots` |
| SDK | `getBackupStatus`, `updateBackupConfig`, `runBackup`, `verifyBackup`, `testBackup`, `getBackupSnapshots`, `getBackupHistory`; React `useBackup()` |
| Dashboard | Settings → Backup |
| Events | `backup:run`, `backup:alert` |

The settings are changed only through `PUT /backup/config` and its equivalents:
- They are validated: cron expressions, an R2 account id, an OVH region, a bucket name.
- Vault references can be set or cleared (`null`). There is no field for a raw key.
- The schedule is reloaded right away.

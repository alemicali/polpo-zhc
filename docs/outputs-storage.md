# Task outputs on a bucket

The files agents register as results (`register_outcome` with a file, the files an external worker
sends, the copies of a remote computer's deliverables) are written to the task's output folder on
the Polpo server: `<polpoDir>/output/<taskId>/…`. On a busy instance that folder grows by gigabytes
a day. `settings.outputs` can keep them on an object-storage bucket instead.

**Off by default.** Without the setting (or with `storage: "local"`) nothing changes: outputs stay
on the disk, nothing is queued, the files API reads only the disk.

## The setting

```json
{
  "settings": {
    "outputs": {
      "storage": "bucket",
      "bucket": "outputs-r2",
      "prefix": "polpo-outputs",
      "instance": "sitoinchat",
      "keepLocalMinutes": 30
    }
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `storage` | `"local"` | `"local"`: this server's disk. `"bucket"`: finished tasks' outputs move to `bucket`. |
| `bucket` | — | A storage entry (id or slug) of the [Storage page](storage.md): an S3/R2 bucket whose main keys are set (vault-referenced). Required for `"bucket"`. A local folder is refused. |
| `prefix` | `polpo-outputs` | First part of the object keys. |
| `instance` | the project name | Second part of the keys, so several instances can share a bucket. |
| `keepLocalMinutes` | `30` | How long a finished task's outputs stay on disk before they move (at most a week). |

Object keys: `<entry prefix><prefix>/<instance>/<taskId>/<path inside the task's output folder>`,
e.g. `polpo-outputs/sitoinchat/t_8x2k/report.pdf`. The output folder is per task (re-runs write in
the same folder), so the key mirrors the local layout: a re-run that writes `report.pdf` again
replaces the object when it moves.

Where to set it: **Settings → Outputs** in the dashboard, `PATCH /api/v1/config/settings`
(`{ "outputs": { … } }`, `null` resets it), `polpo_config_update` (`outputs`) over MCP, Polpo's chat
(`config_update`), the SDK (`client.updateSettings({ outputs })`). The server checks the shape and
that the bucket exists, is a bucket and has its keys set.

## When files move

Only in bucket mode, and only for tasks that finish (done, failed, cancelled) while it is on:

1. the task is queued (`<polpoDir>/outputs-queue.json`, so restarts keep it);
2. after `keepLocalMinutes`, and once the tasks that depend on it are finished too (they may read
   its files from disk), every file of its output folder is moved, one upload at a time;
3. a task that runs again meanwhile (retry, continue) leaves the queue and is queued again when it
   finishes.

Moving a file:

1. it is **streamed** to the bucket (single PUT with the length; never read whole into memory; up
   to 5 GB — a larger file stays on disk);
2. the object is **verified**: `HEAD` returns the same size, and when the store's ETag is an MD5
   (single PUTs on S3 and R2) it must equal the MD5 computed while streaming;
3. the location is written to the **index**, `<polpoDir>/output-index/<taskId>.json`
   (`{ "files": { "report.pdf": { "bucket", "key", "size", "md5", "movedAt" } } }`);
4. only then is the local file deleted — unless it changed during the upload (an agent still
   writing it): then it stays and is moved on a later pass.

The task's outcomes get a `storage` field (`{ kind: "bucket", bucket, key, movedAt }`); their `path`
does not change.

**Failures** (bucket unreachable, wrong keys, a verification mismatch): the files stay on disk, the
task stays in the queue and is retried with a backoff (2, 4, 8… minutes, at most 6 hours); each
failure is logged (`log` event, warn) and shown in Settings → Outputs and `GET /outputs/storage`
(`queue[].attempts`, `lastError`). **Retry now** retries at once. An output is never deleted before
its copy is verified.

## Reading moved files

Readers keep using the original path. `GET /api/v1/files/read?path=<output path>` (what outcome
screens, task and approval attachments, the Files browser, downloads, `polpo_file_read`, Polpo's
chat and the SDKs' file URLs use) looks at the disk first; when the file is gone and the index
knows it, the server **streams the object through itself** (with `Range` support, the same
`Content-Type` and `Content-Disposition`). `/files/preview` reads the first 512 KB of a moved text
file from the bucket, and `/files/list` still lists moved files in their folder (`inBucket: true`).

Why stream rather than redirect: the dashboard and the SDKs read files with the instance's
authentication and `fetch` (previews, search, image tiles); a redirect to the bucket would need CORS
on every bucket and would turn a private read into a bearer link. With `?redirect=1` the endpoint
answers `302` to a **5-minute signed URL** instead — useful for large downloads by a browser or a
script that does not need the server in the middle.

Files that were never moved, or with the mode off, are served from disk exactly as before.

## Remote computers and external workers

Agents on a remote computer write in their VM; `register_outcome` copies each registered file into
the task's output folder on the Polpo server (so the deliverable outlives the VM). External workers
send their files to `POST /external/…/complete`, also written to the output folder. In bucket mode
both are then moved like any other output: the server uploads them after receipt. Nothing changes
on the computer.

## Moving the outputs already on disk (migration)

Existing outputs never move by themselves. The migration is explicit:

1. **Dry run** — `POST /api/v1/outputs/migrate` (`{ "dryRun": true }`, the default): files and
   bytes on disk that would move, those in folders of running tasks (skipped), and those already in
   a bucket. Nothing changes.
2. **Move** — `POST /api/v1/outputs/migrate` with `{ "dryRun": false }` starts it in the
   background (`202`). Every folder of a finished or unknown task (chat outputs included) is moved
   file by file, with the same stream → verify → index → delete steps.
3. **Progress** — `GET /api/v1/outputs/migrate`: files and bytes moved, failures (kept on disk),
   the folder being moved. `POST /api/v1/outputs/migrate/cancel` stops after the current file.

It is idempotent and resumable: moved files are no longer on disk, so running it again moves only
what is left (after a failure, a cancel or a restart).

Same operations: Settings → Outputs (**Count**, **Move to the bucket**, progress bar, **Stop**),
`polpo_outputs_status` over MCP (`action`: `status`, `dry_run`, `progress`) and
`polpo_outputs_migrate` (`action`: `migrate` with `confirm: true`, `cancel`, `retry`), Polpo's chat
(`outputs_status`, `outputs_migrate`), the SDK
(`client.scanOutputs()`, `migrateOutputs()`, `getOutputsMigration()`, `cancelOutputsMigration()`,
`retryOutputs()`, `getOutputsStorage()`) and the React hook `useOutputsStorage()`.

## Cloud Sync

[Cloud Sync](../src/server/routes/sync.ts) is a different thing: an rclone copy of the whole project
directory to its own R2 target (`sync-config.json`), for backups and moving an instance. It is not
used to store outputs. In bucket mode, `<polpoDir>/output/**` is added to its excludes (push, pull
and the schedule; shown in `internalExcludes`):

- outputs already live in an object store: syncing them would store and transfer them twice (what
  is still on disk moves within `keepLocalMinutes`);
- a pull would bring moved outputs back onto the disk this mode keeps free.

The index (`<polpoDir>/output-index/`) is still synced, so a project restored from a sync still finds
its outputs in the bucket. With the mode off, Cloud Sync is unchanged.

## Limits

- Files larger than 5 GB stay on disk (single-PUT limit).
- Renaming or deleting a moved file from the Files browser is not supported yet (the object stays;
  the task's folder lists it).
- Turning the mode off later does not bring files back: moved files stay readable from the bucket
  through the index; new outputs stay on disk.

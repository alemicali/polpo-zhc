# Task outputs on a bucket

The files agents register as results (`register_outcome` with a file, the files an external worker
sends, the copies of a remote computer's deliverables) are written to the task's output folder on
the Polpo server: `<polpoDir>/output/<taskId>/…`. On a busy instance that folder grows by gigabytes
a day. Task outputs can be kept on an object-storage bucket instead — for the whole instance, or
only for some agents, missions or tasks.

**Principle:** the server always knows where a task's files are (on disk, or in the bucket through
an index) and makes them available wherever they are needed: readers keep the same paths, and every
run gets its inputs back on disk first.

**Off by default.** Without a setting nothing changes: outputs stay on the disk, nothing is queued,
the files API reads only the disk.

## Where the files go: the outputs cascade

Like the engine and the sandbox, it is a cascade — **instance → agent → mission → task**, the most
specific level that says something wins:

| Level | Where | Values |
|---|---|---|
| Instance | `settings.outputs.storage` (Settings → Outputs) | `"local"` (default) or `"bucket"` |
| Agent | `outputStorage` on the agent (its Sandbox tab) | `"bucket"`, `"local"`, absent = inherit |
| Mission | `outputStorage` on the mission (inherited by its tasks) | `"bucket"`, `"local"`, absent = inherit |
| Task | `outputStorage` on the task (create or PATCH) | `"bucket"`, `"local"`, absent = inherit |

"bucket" always means the instance's bucket, `settings.outputs.bucket`. To use it for a few tasks
only: choose the bucket, leave `storage: "local"`, and set `outputStorage: "bucket"` on those
agents, missions or tasks. A level that asks for a bucket when none is configured stays local (the
task view says why).

The decision is taken **per task, when its files are moved**, with the cascade as it is then.
**Changing a level never brings files back:** what was moved stays in the bucket and is read (and
restored for runs) through the index. Restoring before a run does not depend on the current
setting either: whatever is in the index is restored.

The task view shows the effective value and the level that decided it:
`GET /api/v1/tasks/:id` → `outputStorageEffective: { storage, source, bucket?, problem? }` (also in
`polpo_task_get`, Polpo's `get_task` and the task page).

## The instance setting

```json
{
  "settings": {
    "outputs": {
      "storage": "local",
      "bucket": "outputs-r2",
      "prefix": "polpo-outputs",
      "instance": "sitoinchat",
      "keepLocalMinutes": 0
    }
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `storage` | `"local"` | The instance level of the cascade. |
| `bucket` | — | A storage entry (id or slug) of the [Storage page](storage.md): an S3/R2 bucket whose main keys are set (vault-referenced). Required for `"bucket"`, and for any agent, mission or task that says `"bucket"`. A local folder is refused. |
| `prefix` | `polpo-outputs` | First part of the object keys. |
| `instance` | the project name | Second part of the keys, so several instances can share a bucket. |
| `keepLocalMinutes` | `0` | Optional delay before a finished task's files move. Polpo itself does not need it (runs get their inputs restored); it is only for tools outside Polpo that read the output folder directly. |

Object keys: `<entry prefix><prefix>/<instance>/<taskId>/<path inside the task's output folder>`,
e.g. `polpo-outputs/sitoinchat/t_8x2k/report.pdf`. The output folder is per task (re-runs write in
the same folder), so the key mirrors the local layout.

Where to set it: Settings → Outputs; `PATCH /api/v1/config/settings` (`{ "outputs": … }`, `null`
resets it); `polpo_config_update` (`outputs`); Polpo's chat (`config_update`); the SDK. The levels:
`outputStorage` on `POST/PATCH /tasks`, `/missions`, `/agents` (`null` = inherit again); MCP
`output_storage` (`bucket` | `local` | `inherit`) on `polpo_task_create` / `polpo_task_update`,
`polpo_mission_create` / `polpo_mission_update`, `polpo_agent_update`; Polpo's chat `outputStorage`
on `create_task`, `update_task`, `create_mission`, `update_mission`, `update_agent`; the selector
"Outputs: inherit / bucket / this server" on the task page, the mission page and the agent's Sandbox
tab.

## When files move

A task that finishes (done, failed, cancelled) is queued when its effective storage is "bucket"
(`<polpoDir>/outputs-queue.json`, so restarts keep it). It moves at the mover's next pass (about a
minute), **without waiting** for anything else — a paused, retried or dependent task is not a
reason to keep files on disk, because every run gets its inputs restored. A task that runs again
before the move leaves the queue and is queued again when it finishes.

Moving a file:

1. it is **streamed** to the bucket (single PUT with the length; never read whole into memory; up
   to 5 GB — a larger file stays on disk). A file the index already has with the same MD5 (restored
   for a run and left unchanged) is **not uploaded again**: its object is only re-verified;
2. the object is **verified**: `HEAD` returns the same size, and when the store's ETag is an MD5
   (single PUTs on S3 and R2) it must equal the file's MD5;
3. the location is written to the **index**, `<polpoDir>/output-index/<taskId>.json`
   (`{ "files": { "report.pdf": { "bucket", "key", "size", "md5", "movedAt" } } }`);
4. only then is the local file deleted — unless it changed during the upload: then it stays and is
   moved on a later pass.

The task's outcomes get a `storage` field (`{ kind: "bucket", bucket, key, movedAt }`); their `path`
does not change.

**Failures** (bucket unreachable, wrong keys, a verification mismatch): the files stay on disk, the
task stays in the queue and is retried with a backoff (2, 4, 8… minutes, at most 6 hours); each
failure is logged (`log` event, warn) and shown in Settings → Outputs and `GET /outputs/storage`
(`queue[].attempts`, `lastError`). **Retry now** retries at once. A file is never deleted before
its copy is verified.

## Restoring inputs before every run

Every run of a task goes through one place (the orchestrator's spawn: first run, retry,
continuation, fix run, resume). Before it, Polpo downloads from the bucket, to their original
paths, the moved files of:

- the task's own output folder (its previous outputs: a retry or continuation finds its files);
- the output folders of the tasks it depends on (`dependsOn`: the dependency results in its prompt
  list their files by path);
- the registered outcome files of the other tasks of its mission (what `task_result` shows it).

Each download is verified (size and MD5) through a temporary file. The folders restored for a run
are **held** while it lasts (not moved; `GET /outputs/storage` → `held`); when the run ends they go
back to the queue, and unchanged files are not uploaded again.

**Remote computers:** a run on a remote computer gets its task's output folder copied into the VM
at start (the run's writable paths) and copied back at the end. Restoring happens on the server
before the run starts, so restored files reach the computer exactly that way. Files of upstream
tasks reach a remote computer the same way they did before this feature: not copied into the VM
(the agent works from the dependency results and `task_result`); they are restored on the server,
where local runs and the readers find them.

## Reading moved files

Readers keep using the original path. `GET /api/v1/files/read?path=<output path>` (outcome screens,
task and approval attachments, the Files browser, downloads, `polpo_file_read`, Polpo's chat and
the SDKs' file URLs) looks at the disk first; when the file is gone and the index knows it, the
server **streams the object through itself** (with `Range`, the same `Content-Type` and
`Content-Disposition`). `/files/preview` reads the first 512 KB of a moved text file from the
bucket, and `/files/list` still lists moved files in their folder (`inBucket: true`).

Why stream rather than redirect: the dashboard and the SDKs read files with the instance's
authentication and `fetch`; a redirect to the bucket would need CORS on every bucket and would turn
a private read into a bearer link. With `?redirect=1` the endpoint answers `302` to a **5-minute
signed URL** instead — useful for large downloads.

## Renaming and deleting in the Files browser

The index never points at the wrong file:

- **Delete** a moved file (or a folder holding moved files): its objects are deleted and its index
  entries dropped. If the bucket refuses, nothing changes (502 with the reason).
- **Rename / move** a file that is only in the bucket: refused (409, "it is in the bucket, not on
  this server: download it, or delete it").
- Rename, move or delete a file that is on disk **and** in the index (restored for a run): its
  bucket copy at the old path is deleted first, so the old path no longer answers from the bucket.

## Remote computers and external workers

`register_outcome` on a remote computer copies each registered file into the task's output folder
on the Polpo server; external workers send theirs to `POST /external/…/complete`. Both are then
moved like any other output (the server uploads them after receipt).

## Moving the outputs already on disk (migration)

Existing outputs never move by themselves. The migration is explicit:

1. **Dry run** — `POST /api/v1/outputs/migrate` (`{ "dryRun": true }`, the default): files and
   bytes that would move, those in folders of running tasks (skipped), those kept local by the
   cascade, and those already in a bucket. Nothing changes.
2. **Move** — `{ "dryRun": false }` starts it in the background (`202`): the finished folders whose
   effective storage is "bucket" (folders that are no task, such as chat outputs, follow the
   instance level); with `"all": true` every finished folder, whatever the cascade says (to free the
   disk of old outputs).
3. **Progress** — `GET /api/v1/outputs/migrate`; `POST /api/v1/outputs/migrate/cancel` stops after
   the current file.

Idempotent and resumable: moved files are no longer on disk, so running it again moves only what is
left.

Same operations: Settings → Outputs; `polpo_outputs_status` (`status`, `dry_run`, `progress`,
`all`) and `polpo_outputs_migrate` (`migrate` with `confirm: true`, `cancel`, `retry`, `all`) over
MCP; Polpo's chat (`outputs_status`, `outputs_migrate`); the SDK (`client.scanOutputs({ all })`,
`migrateOutputs({ all })`, `getOutputsMigration()`, `cancelOutputsMigration()`, `retryOutputs()`,
`getOutputsStorage()`) and the React hook `useOutputsStorage()`.

## Cloud Sync

[Cloud Sync](../src/server/routes/sync.ts) is a different thing: an rclone copy of the whole project
directory to its own R2 target, for backups. It is not used to store outputs. When the instance
level is "bucket", `<polpoDir>/output/**` is added to its excludes (push, pull and the schedule;
shown in `internalExcludes`): the outputs already live in an object store, and a pull would bring
moved files back onto the disk. The index (`<polpoDir>/output-index/`) is still synced, so a
restored project still finds its outputs. With the instance level "local" (even with some tasks on
the bucket), Cloud Sync is unchanged: moved folders are simply no longer on disk to copy.

## Limits

- Files larger than 5 GB stay on disk (single-PUT limit).
- "bucket" means the instance's bucket; agents, missions and tasks cannot name another one.

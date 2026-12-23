# Storage volumes in Files

A volume is a folder of this server inside the project, or a bucket (AWS S3, Cloudflare R2,
MinIO, B2, Wasabi…) whose keys stay in an agent's vault entry. Volumes are added and edited from
the **Files** page (sidebar → *Add volume*, or the gear next to a volume), with `POST/PUT
/api/v1/storage`, or through the MCP connector.

This page covers how this server shows a bucket in Files and to the file tools. How agents get a
volume in their sandboxes and remote computers (`/volumes/<name>`, live or copied, write-back) is
unchanged by it and described with the sandbox settings.

## Mounted or browsed directly

With **Browse in Files** on (`enabled: true`), a bucket appears in Files at
`.polpo/mounts/<slug>`. This server reaches it in one of two ways:

| | Mounted | Browsed directly |
|---|---|---|
| How | an `rclone mount` (FUSE) at `.polpo/mounts/<slug>` | rclone remote commands (`lsjson`, `cat`, `rcat`, `moveto`, `deletefile`, `purge`, `mkdir`, `rmdir`), no mount |
| Files, files API, MCP file tools, Polpo's file tools | through the folder | through rclone, same paths and answers |
| Agents running on this machine | see the folder | use the `storage_*` tools (the folder is empty) |
| Agents' remote computers | mount it | mount it |

The **Browse** setting of a bucket (`browse` in the API) picks:

- **Automatic** (`"auto"`, the default): mounted when this server can; otherwise browsed directly.
- **Direct** (`"direct"`): never mounted on this server, always browsed directly.

### When this server cannot mount

Mounting needs FUSE: `/dev/fuse` and, for a server that does not run as root, the setuid
`fusermount3` helper. A server started by a systemd unit with `NoNewPrivileges=yes` cannot use the
helper (`fusermount3: mount failed: Operation not permitted`). Polpo checks this once at start
(no `/dev/fuse`, no `fusermount`, `NoNewPrivs: 1` in `/proc/self/status`) and also recognises the
"not permitted" error of a mount that fails. Then, instead of retrying the mount every few minutes,
the bucket's status becomes:

```json
"mount": { "state": "direct", "reason": "This server cannot mount buckets: it runs with NoNewPrivileges …" },
"browsing": "direct"
```

and an event `storage:changed` with `action: "direct"` is emitted once. Nothing has to be weakened
on the server: Files keeps working through direct browsing. **Mount** in a bucket's settings
(`POST /api/v1/storage/{id}/mount`) tries once more, e.g. after the unit was changed; where
mounting works, buckets are mounted as before.

In Files, a bucket browsed directly has a small **direct** mark next to its name (its tooltip
says why). The "could not be browsed" notice appears only when direct browsing fails too, with
the error (bad keys, unknown bucket, unreachable endpoint) and a Retry button.

## What direct browsing does

- **Same answers as a mounted folder.** `GET /files/list`, `/files/read`, `/files/preview`,
  `/files/search`, `/files/delete-info` and `POST /files/upload`, `/files/mkdir`, `/files/rename`,
  `/files/move`, `/files/delete` take the same paths (`.polpo/mounts/<slug>/…`, or absolute) and
  answer with the same shapes: names, sizes, modification times, folders, MIME types, previews.
  `/files/read` supports `Range` requests (`206 Partial Content`), so audio and video seek.
- **Same keys as the mount.** The rclone remote is defined by `RCLONE_CONFIG_POLPO_*` variables
  built from the bucket's vault entry and passed to the rclone process only: never on its command
  line, in a config file or in a log or error message.
- **Same rules.** The bucket's prefix scopes every path; a read-only bucket refuses every write
  (`403`); agents' grants (access and prefix) apply when an agent is the caller. A person in the
  dashboard has full access, read-only buckets excepted.
- **Folders.** A folder made in Files is a marker object (`<folder>/`), so an empty folder shows
  until something is put in it. Moving or deleting a folder moves or deletes every object under it.
- **Caches.** A folder listing is reused for 45 seconds and dropped at once by changes made
  through Polpo (Files, the file tools, the `storage_*` tools); changes made elsewhere show within
  that time. Image tiles ask for `GET /files/read?path=…&thumb=1`: a 320 px webp made once and kept
  on disk in `.polpo/cache/storage-direct/thumbs/` (256 MB at most, least recently used first out);
  images over 30 MB, and files that are not images sharp can read, are served as they are. iPhone
  photos (HEIC/HEIF, on disk too): `view=1` gives a WebP every browser shows (`thumb=1` a tile),
  kept in `.polpo/cache/heic/`; `download=1` is always the original.
- **Limits.** At most 6 rclone processes at once (others wait up to 20 seconds, then `503`, "the
  bucket is busy"); a listing or small read that takes over 30 seconds stops with `504`; uploads,
  moves and folder deletes may take 15 minutes; a download stops after 60 seconds without data.
  A slow bucket never blocks the rest of the server.
- **Errors** are plain: `404` not found, `403` read-only or outside a grant, `400` keys not set,
  `502` the bucket refused access (check its keys), does not exist or cannot be reached, `503`
  rclone not installed or busy, `504` timeout.

Searching from a project folder never descends into buckets; searching from inside one lists it
recursively (up to 10 levels).

## Moving files

`POST /api/v1/files/move { path, to }` moves a file or folder into another folder (it keeps its
name) within the same volume, mounted, local or browsed directly; the MCP tool
`polpo_file_manage` has the same as `action: "move"` with `to`. Moving between a bucket and
another volume is refused: copy instead.

## Surfaces

- **REST**: `browse` in `POST/PUT /api/v1/storage` and in entries; entries also carry
  `browsing` (`"mounted" | "direct" | "off"`) and `mount.state: "direct"` with `mount.reason`.
  `GET /files/roots` gives buckets `browsing` and `browsingReason`; `browsable` is false only when
  Browse in Files is off.
- **MCP**: `polpo_files_list`, `polpo_files_search`, `polpo_file_read`, `polpo_file_write`,
  `polpo_file_manage` work on buckets browsed directly unchanged.
- **Polpo's chat**: `list_directory`, `read_file`, `write_file` and `edit_file` on a path under
  `.polpo/mounts/<slug>` of a bucket browsed directly go through rclone (files up to 5 MB for
  `read_file` and `edit_file`). `run_command` and `grep_files` see only the local, empty folder:
  use the file tools or the `storage_*` tools there.

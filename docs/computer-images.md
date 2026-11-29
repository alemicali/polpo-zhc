# Computer images

A computer image is a ready-made, versioned machine image for [computers](computers.md): the tools
your agents need are already installed on every new machine, instead of being reinstalled (for
minutes) each time. Images are documented (what each one is for, why each package is in it),
versioned like [skills](skills.md) (draft, publish, diff, rollback, restore) and built on every
remote provider — Daytona v2, Daytona v0 and E2B.

In the dashboard: **Computers → Images** (`/computers/images`).

## What an image is

An image is always **the Polpo runner recipe** plus its own layers. The runner recipe is what every
Polpo machine has (`src/sandbox/runner-image.ts`, the same steps `scripts/build-sandbox-images.mjs`
builds): Google Chrome, the XFCE desktop for the live view, rclone and mountpoint-s3, Tailscale,
node 22, pnpm, python3, git, agent-browser. It is always included, so storage mounts, the live view,
egress through Tailscale and the agent harnesses keep working on a machine made from an image.

On top of it, an image adds, in this order:

| Layer | What runs |
|---|---|
| `apt` | `apt-get install -y --no-install-recommends <packages>` (as root) |
| `pip` | `pip install --no-cache-dir --break-system-packages <packages>` (as root; the VM is the environment) |
| `npm` | `npm install -g <packages>` (as root) |
| `rootSteps` | extra shell commands as root |
| `userSteps` | extra shell commands as the user commands run as (E2B: `user`; Daytona: root), after the runner's |

Every item carries **why** it is in the image (one line). Packages may be pinned (`ffmpeg=7:5.1.6-0+deb12u1`,
`pandas==2.2.3`, `typescript@5.7.2`); package names are validated so they cannot carry shell syntax.

```json
{
  "id": "python-data",
  "name": "Python data",
  "description": "Data analysis: pandas and DuckDB preinstalled",
  "apt": [{ "name": "ffmpeg", "why": "Agents convert the videos customers send" }],
  "pip": [{ "name": "pandas==2.2.3", "why": "Dataframes for the weekly reports" }, { "name": "duckdb", "why": "SQL on CSV and Parquet files" }],
  "npm": [{ "name": "typescript", "why": "Type-checks the scripts agents write" }],
  "rootSteps": [{ "run": "curl -fsSL https://example.com/install.sh | sh", "why": "A CLI that is not packaged" }],
  "userSteps": []
}
```

## Versions

Like skills: the image's **draft** is what people, Polpo and MCP clients edit; **publish** turns it
into a new **version** and points **production** at it.

- A version is immutable: it keeps its spec and the full list of steps it was composed with (the
  runner recipe of that moment plus the layers), so building it later on another provider gives the
  same machine, even after the runner recipe moved on (`base` records the runner revision).
- Numbers are semver. Publish suggests the bump: **major** when packages or steps are removed,
  **minor** when they are added or re-pinned, **patch** for notes, name and description; or give an
  explicit version above the latest. A release note goes with it.
- **Rollback** points production back at an earlier version (default: the one before). A draft
  without changes follows; a pending draft is kept (it is marked stale).
- **Restore** puts a version's spec back into the draft (publish it to make it a new version).
- **Discard** throws the draft away.
- **Diff** between any two sides (a version, `draft`, `production`, `latest`): packages added,
  removed and re-pinned, notes changed (per layer), steps added, removed or with a new note, name and
  description — as structure and in plain words (`text`).

## Builds

A published version is built per provider, asynchronously:

| Target | What is built | Builder |
|---|---|---|
| `daytona-v2` | a Daytona v2 image (Linux VM) in the project of the key | the 2.x SDK's ImageBuilder |
| `daytona-v0` | a Daytona v0 snapshot | the SDK's declarative Image |
| `e2b` | an E2B template | the SDK's Template builder |

These are the same builders `scripts/build-sandbox-images.mjs` uses for the runner image, given the
version's steps. A build goes **queued → building → ready / failed**, with timestamps, who asked, the
provider-side name, the last lines of its log and the error. Builds run one at a time in the server
process; a build interrupted by a restart shows as failed — build again (the builders are idempotent:
an image the provider already finished is kept; `force` rebuilds it).

**Names.** A version's provider-side name is the same on every provider and never changes:
`polpo-img-<id>-<1-2-0>-<hash>` (the hash is the first characters of the composed steps' sha256). The
`polpo-img-` prefix never collides with the runner's `polpo-runner-*`; the hash keeps two instances
sharing a provider account from overwriting each other's `1.0.0`.

**Credentials** are the instance's sandbox providers' (Settings → Sandbox: the vault entries
`settings.sandbox.providers.daytona` / `.e2b` reference), read when a build starts and never shown
or logged. An instance has one Daytona service: with `providers.daytona.api: "v2"` it builds for
`daytona-v2`, otherwise for `daytona-v0`. `GET /computer-images` lists the targets with whether this
instance can build there and why not.

Images already built stay at the provider when an image is deleted: delete them in the provider's
dashboard.

## Computers

A computer uses an image with `imageRef`:

```json
{ "id": "nina", "kind": "daytona", "imageRef": { "image": "python-data", "version": "1.2.0" } }
```

No `version` (or `"latest"`): the image's production version, so a publish or a rollback changes
what the computer's **next new machine** is made from. `imageRef` resolves to the version's name
for the computer's kind — Daytona v2 → `image`, Daytona v0 → `snapshot`, E2B → `template` — and
replaces `image` / `snapshot` / `template` (not both).

- Saving a computer answers a `warning` when that version is not built (ready) on its provider:
  build it first, or creating its machine fails.
- As any image change, it applies to a new machine (**Reset**); running machines keep theirs.
- The computer's page, `GET /computers/:id` (`registryImage`), `polpo_computer_get` and
  `computer_get` show the image, the resolved version, the build on its provider and whether a newer
  version is published.
- An image a computer uses cannot be deleted (`409 IN_USE`).

## Everywhere

| Surface | What |
|---|---|
| Dashboard | Computers → Images: the list (production, draft changes, builds); an image's page with Recipe (the draft editor), Versions (draft diff, publish, rollback, compare two, restore, history) and Builds (per provider, Build / Rebuild, log). The computer dialog picks an image and a version; the computer's page shows it. |
| REST | `/api/v1/computer-images` (below), in the OpenAPI spec under **Computer images**. |
| MCP | `polpo_computer_images_list`, `polpo_computer_image_get`, `polpo_computer_image_save` (create, change the draft, `publish`, `discard`), `polpo_computer_image_publish`, `polpo_computer_image_versions`, `polpo_computer_image_diff`, `polpo_computer_image_rollback` (rollback / restore), `polpo_computer_image_build`, `polpo_computer_image_builds`, `polpo_computer_image_delete`; the card `polpo_computer_image_show` (an MCP App: layers, versions, builds with a Build button); `polpo_computer_save` takes `imageRef`. Reads need `polpo:read`; changes and builds `polpo:computers`. |
| Polpo chat | the same tools without the `polpo_` prefix (`computer_images_list`, `computer_image_save`, …) in the Computers tool group. |
| React SDK | `useComputerImages()` (list, targets, create, delete) and `useComputerImage(id)` (draft, publish, rollback, restore, discard, diff, version, build), live on `computer-image:changed`. |
| Events | `computer-image:changed` `{ id, action, version?, target?, status? }` — action: created, draft, published, rolled-back, restored, discarded, deleted or build. |

REST:

```
GET    /computer-images                         images + the targets this instance can build on
POST   /computer-images                         { id, name, description, apt?, pip?, npm?, rootSteps?, userSteps?, publish?, note? }
GET    /computer-images/{id}                    draft, state, versions, events, builds
PATCH  /computer-images/{id}                    change the draft (fields left out stay); publish?, bump?, version?, note?
DELETE /computer-images/{id}                    { confirm: true } (or ?confirm=true); 409 IN_USE
GET    /computer-images/{id}/versions           versions, production, state, events
GET    /computer-images/{id}/versions/{version} spec, steps, Dockerfile, provider name, builds
GET    /computer-images/{id}/diff?from&to       default production → draft
POST   /computer-images/{id}/publish            { bump?, version?, note? }
POST   /computer-images/{id}/rollback           { to?, note? }
POST   /computer-images/{id}/restore            { version, publish?, note? }
POST   /computer-images/{id}/discard
GET    /computer-images/{id}/builds?version
POST   /computer-images/{id}/builds             { target, version?, force? } → 202 (queued)
```

## Storage

```
.polpo/computer-images/<id>/
  index.json          versions (metadata), production pointer, draft metadata, events
  draft.json          the draft's spec
  versions/<n>.json   a version: metadata, spec, composed steps
  builds.json         the latest build per version and provider
```

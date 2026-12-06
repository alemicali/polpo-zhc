# Paging, tails and ETags in the REST API

List endpoints can return one page at a time, append-only logs can be read incrementally, and
the main reads answer `304 Not Modified` when nothing changed. Everything here is opt-in: without
the new query parameters every endpoint answers exactly as before.

## Cursor pages

Send `limit` (1–200, default 50; `GET /tasks` up to 500) and/or `cursor` and the endpoint returns a page instead of the
whole list:

```json
{ "ok": true, "data": { "<items>": [ … ], "nextCursor": "WyIyMDI2LTExLTI5VDA4…", "hasMore": true } }
```

- `nextCursor` is **opaque** (base64url of the last row's sort key and id). Pass it back unchanged
  as `cursor` for the next page; it is `null` on the last page. `cursor=` (empty) asks for the first page.
- The order always ends with the row's id, so rows sharing a timestamp never get skipped or repeated
  across a page boundary.
- A cursor the list did not return answers `400 { code: "INVALID_CURSOR" }`: drop it and start over.

| Endpoint | Items key | Order | Notes |
|---|---|---|---|
| `GET /tasks` | `tasks` | `updatedAt` desc, id desc | Also `status`, `group`, `assignTo` (several comma-separated: any of them), `notReached`, `q` (full-text, ranked: its cursor is the position in the results), `updatedSince`, `createdSince`, `updatedBefore` / `createdBefore` (exclusive end of a closed window, e.g. yesterday), `slim`/`summary`, `counts` (see below). A bare ISO timestamp (the old cursor form) is still accepted. |
| `GET /missions` | `missions` | `updatedAt` desc, id desc | `slim`/`summary`; `status` filters in paged mode. |
| `GET /chat/sessions` | `sessions` | `updatedAt` desc, id desc | Without paging: `{ sessions }` as before. |
| `GET /approvals` | `approvals` | `requestedAt` desc, id desc | `status`, `taskId`. |
| `GET /skills` | `skills` | name asc | |
| `GET /playbooks` (and `/templates`) | `playbooks` | name asc | |
| `GET /files/list?path=` | `entries` | folders first, then name | `{ path, entries, nextCursor, hasMore }`; `limit` up to 500, default 100. |
| `GET /notifications` | `notifications` | `timestamp` desc, id desc | Paged mode is switched on by **`cursor`** (empty for the first page), because `limit` alone already meant "the newest N" and still returns an array. `status`, `channel`, `rule`. |
| `GET /decisions` | `decisions` | newest first | Already paged (`limit`, `offset` / `cursor`, `total`); unchanged. |

## Chat messages

`GET /chat/sessions/{id}/messages`

- No parameters: every message, as before.
- `limit=N`: the newest N messages, oldest first, plus `hasMore` (older messages exist) and
  `nextCursor` (the oldest returned message's id).
- `limit=N&before=<messageId>`: the N messages before that one — scroll back with
  `before=<previous nextCursor>` while `hasMore`. An id not in the session answers 400 INVALID_CURSOR.
- `after=<messageId>` (incremental sync, unchanged) combined with `limit=N`: at most N newer messages;
  `hasMore` says more follow and `nextCursor` is the next `after`.

```json
{ "ok": true, "data": { "session": { … }, "messages": [ … ], "incremental": false, "hasMore": true, "nextCursor": "msg_123" } }
```

## Log tails: task activity and log sessions

`GET /agents/processes/{taskId}/activity` and `GET /logs/{sessionId}`

- No parameters: the full array, as before.
- `tail=N` (1–5000): the last N entries — the initial load.
- `after=<cursor>`: only the entries logged since that cursor — poll with the `cursor` of the previous response.
- `limit=N` (default 500 when polling): caps the page; `hasMore` means call again with `after=cursor`.

```json
{ "ok": true, "data": { "entries": [ … ], "cursor": "WyJydW4tYWJjIiw0Ml0", "hasMore": false, "total": 1290 } }
```

`total` (every entry) comes with a load that does not resume from a cursor. The cursor is opaque:
for task activity it is the run and line reached (runs that started later are included as they
appear); for a log session it is the last entry's timestamp and position among entries sharing it,
so pruning older entries does not move it. When an activity cursor no longer applies (its run is
gone) the response starts over with `reset: true` — replace instead of appending.

## Memory overview

`GET /memory/agents?previewChars=200` — the shared memory and every agent's in one call:

```json
{ "ok": true, "data": {
  "shared": { "exists": true, "length": 812, "preview": "…first 200 chars…" },
  "agents": [ { "agent": "writer", "exists": true, "length": 4310, "preview": "…" } ]
} }
```

Read one memory in full with `GET /memory` or `GET /memory/agent/{agentName}` (unchanged).

## Slim teams

`GET /agents/teams?summary=true` returns each team with its `agents` in the slim shape of
`GET /agents?summary=true`: `name`, `role`, `model`, `team`, `reportsTo`, `talksTo`, `volatile`,
`createdAt`, `identity` (displayName, title, avatar, company, email) and
`capabilities { tools, skills, mcpServers }` — no prompts, tool lists or skills.

## Aggregates of a task list

A page holds a few tasks: counts shown for a list (tabs, "N tasks", group badges) must come from the
server. `GET /tasks?limit=50&counts=true` adds to the page `total` (every task matching the filters)
and `counts`: `{ total, byStatus, notReached, byGroup, byAssignTo, buckets }`, computed with one SQL
`GROUP BY (status, group, assign_to, not reached)` (in memory for the file store). `buckets` holds one
`{ status, group, assignTo, notReached, count }` per combination: any grouping (by mission, agent,
team, or two crossed) is a sum over them. The facets leave the status filters (`status`,
`notReached`) out, so a tab bar shows how many tasks each tab would list; `total` applies every
filter. `byStatus.done` includes the not-reached tasks (`done - notReached` ran). Ask with the first
page only. SDK: `getTasksPage({ counts: true })`; React: `useTasksInfinite()` returns `total` and
`counts`; MCP: `polpo_tasks_list` returns them on its first page.

## Task counts per status

`GET /counts?byStatus=true` adds `tasksByStatus` (`{ "pending": 3, "in_progress": 1, "done": 40 }`,
only statuses that have tasks). SQLite and PostgreSQL count with one `GROUP BY` instead of loading
every task (which also makes the plain `tasks` count cheaper); the file store counts its list.

## ETags and 304

`GET` reads of tasks, missions, agents (incl. teams, processes, activity), skills, playbooks,
templates, approvals, decisions, chat sessions and messages, notifications, memory, config
(incl. `/config/appearance`), counts, `files/list` and logs carry an `ETag`. Send it back as
`If-None-Match` and an unchanged response is `304 Not Modified` with no body.

- The tag is a hash of the JSON body, so it changes whenever the payload does — an edit without a
  new `updatedAt`, a different page, a different filter or projection all get a different tag.
  `/tasks`, `/missions`, `/agents` and `/chat/sessions` compute it in the route (`"…"`, also in paged
  mode); the others get a weak tag from the shared middleware (`W/"…"`, `conditionalGet` in
  `@polpo-ai/server`).
- Comparison is weak (`W/"x"` matches `"x"`), `If-None-Match` may list several tags, `*` matches.
- Responses carry `Cache-Control: private, must-revalidate`. CORS exposes `ETag`, so a page on
  another configured origin can read it.
- Streams, file downloads, errors and bodies over 8 MB are never tagged.
- `GET /tasks` (paged and full) on the SQL stores builds its tag (`W/"…"`) from the rows' store
  stamps (`version` + `updatedAt`, moved by every write) and the query, before projecting and
  serializing the tasks: a 304 costs the query only. Stores without stamps hash the content.

## Compression

Finished `application/json` responses of 1 KB or more under `/api/v1` are compressed (brotli,
else gzip, per `Accept-Encoding`); a list is typically 8–20× smaller on the wire. Event streams,
file downloads and the model relay are never compressed. A compressed response's ETag is weak.

## SDK

`@polpo-ai/sdk` (re-exported by `@polpo-ai/react`): `getTasksPage` (cursor now opaque),
`getMissionsPage`, `getSessionsPage`, `getSessionMessagesPage`, `getApprovalsPage`, `getSkillsPage`,
`getPlaybooksPage`, `getNotificationsPage`, `getTaskActivityPage`, `getLogEntriesPage`,
`getMemoryOverview`, `getTeamsSlim`, `getCounts({ byStatus })`; types `CursorPage`,
`CursorPageRequest`, `LogTailPage`, `LogTailRequest`, `MemoryOverview`, `AgentSlim`, `Counts`.

# Tasks

## Reasoning effort and model for one task (`engineOverride`)

A task runs with its agent's engine settings: the agent deployed to production, or the published
version it is pinned to (`agentVersion`). It can override two of them for its own runs only:

```json
{ "title": "Audit the contract", "assignTo": "writer", "description": "…",
  "engineOverride": { "effort": "high", "model": "anthropic:claude-opus-4-6" } }
```

- **Inherit by default.** Without `engineOverride` (or with neither field) the task runs exactly as
  before, with its agent's effort and model. Each field is optional: `{ "effort": "high" }` keeps the
  agent's model, `{ "model": "…" }` keeps its effort.
- **`effort`**: `low`, `medium`, `high`, `xhigh` or `max` (the agent engine enum).
- **`model`**: the model id the agent's engine takes: a `provider:model` spec on Polpo's own engine
  (its provider needs credentials: Settings → Providers), the runtime's model id on Claude Code,
  Codex, OpenCode or the CLI engine.
- **Every engine.** Polpo's engine: `model` replaces the agent's model and `effort` its reasoning
  (thinking) level. Harness engines (Claude Code, Codex, OpenCode) and the CLI engine: the engine's
  `model` and `effort`, passed to the runtime exactly as the agent-level settings are. Everything
  else (permission mode, budget, the agent's own credential, tools, instructions) stays the agent's.
- **With `agentVersion`.** The override is applied on top of the pinned version's config: the
  overridden fields win, the others are the pinned version's.
- **Validation.** Checked against the engine of the agent config the task resolves (the pinned
  version's when pinned) with the same rules as an agent engine update; a value the engine does not
  accept is refused with `400 INVALID_ENGINE_OVERRIDE` and the reason (an unknown provider, a model
  whose provider has no credentials, an effort outside the enum). If the task is later reassigned
  to an agent whose engine does not accept a field, that field is dropped at run time with a
  warning in the log, and the run goes on with the agent's own value.
- **Retries, fixes and continuations keep it**: it is a field of the task, not of a run. A running
  task keeps its current run when the override changes; the next run uses it.
- **Runs record it.** Each entry of `Task.runs` has the effective `model` and `effort` the run used
  and the `engineOverride` it had, so the run history and the Costs breakdown by model show what
  really ran.

### Everywhere

- **REST**: `engineOverride` on `POST /api/v1/tasks`; `PATCH /api/v1/tasks/:id` with
  `engineOverride` (replaces it), `engineOverride: null` or `inheritEngine: true` (clears it).
- **Missions and playbooks**: each task entry of a mission document may carry `engineOverride`
  (see [missions.md](missions.md#engine-of-a-mission-task)), with `{{param}}` placeholders in a
  playbook.
- **MCP**: `effort` and `model` on `polpo_task_create`; on `polpo_task_update` they change only the
  field given (the other stays) and `inherit_engine: true` drops the override; `polpo_task_get`
  shows "engine: effort high (override) · model as the agent", the task card an Engine row.
- **Polpo's chat**: `effort` / `model` on `create_task`, plus `inheritEngine` on `update_task`;
  `engineOverride` on `add_mission_task` / `update_mission_task` (`null` clears it).
- **Dashboard**: the task page's **Engine** control, next to the computer: "Reasoning: as the agent
  (High)" or "Reasoning: Medium (override)", the model (Polpo's engine: the agent's provider's
  models; a harness or CLI engine: the runtime's model id) and **Inherit**. The task cards of a
  mission not yet run and of a playbook have the same control.
- **SDK**: `CreateTaskRequest.engineOverride`, `UpdateTaskRequest.engineOverride` /
  `inheritEngine`, `client.setTaskEngineOverride(id, override | null)`, React
  `useTask(id).setEngineOverride(…)`; types `TaskEngineOverride`, `TaskEngineEffort`.

## Pausing a task

A single task can be held until someone resumes it, without failing it. A mission has its own
pause (checkpoints, budget); the two are independent.

| | |
|---|---|
| Can be paused | `pending`, `assigned`, `in_progress` |
| Status while paused | `paused` |
| Resumed to | `pending` (killed: `failed`) |

### What a pause does

- **A pending task** is simply not scheduled.
- **A running task**: its run gets SIGTERM, as with a kill, but the run ends as **`paused`**
  (`Task.runs[].status`), not failed: no review, no retry, no retry counted. Its session id, its
  conversation checkpoint and the outcomes it produced so far are kept.
- **Its mission** stays `active` and does not complete while the task is paused; tasks that depend on
  it wait (a paused dependency is never taken for a deadlock). Pausing or resuming the mission does
  not pause or resume the task.
- **Kill** still works on a paused task (it is cancelled, not failed: see below).

The task records the pause in `Task.pause`:

```json
{
  "at": "2026-11-28T09:12:03.120Z",
  "by": "anna@acme.com",
  "reason": "waiting for the client's logo",
  "from": "in_progress",
  "runId": "x1Yv…",
  "resumedAt": "2026-11-28T10:02:41.004Z",
  "resumedBy": "bob@acme.com"
}
```

`by` is the signed-in member who asked (the API with a member's session, Polpo's chat on their
behalf, the MCP connector's user), `Polpo` for Polpo's own tools, or the agent for a blocking computer
takeover nobody took in time (reason `waiting for takeover`, `takeover: { requestId, computerId }`:
completing the takeover resumes the task, resuming it by hand cancels the request; see
[computer-live-view.md](computer-live-view.md#soft-and-hard-requests)).
The record stays after resume, with who resumed it; `status === "paused"` is what says the task is
paused now.

### What a resume does

The task goes back to `pending`. When the pause stopped a run, the next run **continues** it: a
`continue` direction (the same continuation as `POST /tasks/:id/directions { mode: "continue" }`:
same checkpoint, same harness session) tells the agent it was paused, by whom and why, that it was
resumed and by whom, plus the optional message, and asks it to check the current state first (the
step it was on may be half done). A task paused while pending starts fresh.

Resume waits up to 10 s for the stopped run to end; if it is still stopping, it answers 409 (try again).

### Everywhere

| Surface | Pause | Resume |
|---|---|---|
| REST | `POST /tasks/:id/pause` `{ reason? }` | `POST /tasks/:id/resume` `{ message? }` |
| REST (status) | `PATCH /tasks/:id { "status": "paused" }` | `PATCH /tasks/:id { "status": "pending" }` |
| MCP | `polpo_task_pause` `{ id, reason? }` | `polpo_task_resume` `{ id, message? }` |
| Polpo's chat | `pause_task` | `resume_task` |
| SDK | `client.pauseTask(id, { reason })` | `client.resumeTask(id, { message })` → `{ continued, task, direction? }` |
| React | `useTask(id).pauseTask(reason)` | `useTask(id).resumeTask(message)` |
| Dashboard | task page → Pause | task page → Resume |

Errors: 404 `NOT_FOUND`; 409 `INVALID_STATE` (already paused, not pausable, not paused, still stopping).
`GET /tasks?status=paused` lists paused tasks; slim rows carry `pause`. The MCP task card shows the
pause with Pause / Resume buttons; the dashboard shows a paused banner on the task page, a **Paused**
badge, tab and board column in the task lists.

### Events

- `task:paused` `{ taskId, title, from, reason?, pausedBy?, runId?, takeover? }`
- `task:resumed` `{ taskId, title, continued, resumedBy?, message?, reason?, pausedMs?, takeover? }`

Both carry `source` / `by` like other change events and can be routed by notification rules.

## Cancelled is not failed

A task stopped on purpose is **`cancelled`**, not `failed`. `failed` stays for real execution
errors (the run failed, the review did not pass, the retries ran out, a deadlock, a force-fail).

| What | Status |
|---|---|
| A person (or Polpo, or the MCP) kills a task: `POST /tasks/:id/kill` | `cancelled` (cause `kill`) |
| A mission is aborted: `POST /missions/:id/abort` | its unfinished tasks `cancelled` (cause `mission_abort`), the mission `cancelled` |
| A task it depends on was cancelled | `cancelled` (cause `dependency`, `dependencyId`), down the whole chain |
| The run errors, the review fails, retries run out, deadlock, force-fail | `failed` (unchanged) |

- **Who, when, why**: `Task.cancellation` `{ at, by?, reason?, cause, from, dependencyId? }`. `by` is
  the member acting (their email), `Polpo` for its chat tools; `reason` is the one given
  (`{ "reason": "…" }` on kill and abort) or Polpo's (`Mission "Launch" aborted`, `Dependency "Copy"
  was cancelled`). The record stays after a retry; `status === "cancelled"` says it is cancelled now.
- **A stopped run is no failure**: the task is cancelled first, then its run gets SIGTERM; when the
  run ends there is no review, no automatic retry, and `retries` does not change.
- **Dependents** of a killed task (its waiting tasks, pending or awaiting approval, down the whole
  chain) are cancelled with it, at once, and the kill's answer lists them:
  `{ killed, cascade, cascaded: [{ id, title }], waiting: [] }`. Those of a task cancelled any other
  way are cancelled at the next tick. Never failed, never handed to the deadlock resolver. A failed
  task's dependents are handled as before.
- **`cascade: false`** (`POST /tasks/:id/kill { "cascade": false }`) cancels only that task, to
  replace one step of a chain: its dependents stay `pending` (`waiting` in the answer;
  `cancellation.keepDependents` on the task) and run once it is retried and done, or once their
  `dependsOn` points at another task. They are not a deadlock; their waiting reason says so. The
  dashboard's Kill asks first, lists the dependents and has "Also cancel the tasks that depend on
  it" (on by default); the MCP's `polpo_task_kill` lists them in its refusal before `confirm`.
- **A paused task is not retried**: `POST /tasks/:id/retry` on it answers 409 `INVALID_STATE`
  ("resume it instead"), as for any status that is not failed or cancelled (it used to be a 500).
- **Missions**: aborting cancels the mission first, then its tasks. A mission whose tasks finish
  with some cancelled and none failed closes as `cancelled` (with one failed: `failed`).
- **Retry** runs a cancelled task again: back to `pending`, not counted as a retry (it did not
  fail). A cancelled task of an aborted mission reopens the mission (`active`).
- **State machine**: `cancelled` is terminal like `done` and `failed`; every unfinished status
  (`draft`, `pending`, `awaiting_approval`, `assigned`, `in_progress`, `review`, `paused`) can go to
  it, and it goes only back to `pending`.
- **Storage**: `tasks.cancellation` (SQLite migration 0027, PostgreSQL 0028). The status column is
  free text: old rows are unchanged (tasks killed before this release stay `failed`).

### Counts

Failure counts and rates leave cancelled tasks out: the dashboard's **Failed** number, the success
rate (done / (done + failed)), the agents' success rate and Failed count, the first-pass rate, and
the missions' "N failed" badges. Cancelled tasks have their own number where they appear: the
dashboard ticker and Task Progress legend show **Cancelled** (linking to `/tasks?status=cancelled`)
when there are some, the Task Progress completion is done / (all − cancelled), the Tasks page has a
**Cancelled** tab and board column (the **Failed** tab lists failed only), and missions and runs
show "N cancelled". Costs are unchanged: what a cancelled task spent is still spent. The colour is
its own token, `statusCancelled` (`--status-cancelled`, muted by default: see
[appearance.md](appearance.md)), never the failed one.

### Everywhere

| Surface | |
|---|---|
| REST | `POST /tasks/:id/kill` `{ reason?, cascade? }` (→ `cascaded` / `waiting`), `POST /missions/:id/abort` `{ reason? }`, `POST /tasks/:id/retry` (failed or cancelled); `GET /tasks?status=cancelled` (slim rows carry `cancellation`) |
| MCP | `polpo_task_kill` `{ id, reason?, cascade?, confirm }` (→ `status: "cancelled"`, `cascaded`, `waiting`), `polpo_mission_abort` `{ id, reason?, confirm }`, `polpo_task_retry` (failed or cancelled), `polpo_tasks_list { status: "cancelled" }`, `polpo_task_wait` (cancelled is settled); the task card shows who cancelled it and why |
| Polpo's chat | `kill_task` (with `reason`, `cascade`; it says which tasks went with it) / `abort_mission` with `reason`; `retry_task` on a cancelled task; `list_tasks status="cancelled"`; `get_task` says it was cancelled, never failed |
| SDK | `client.killTask(id, { reason, cascade })` (→ `TaskKillResult`), `client.abortMission(id, { reason })`; types `TaskStatus` (`"cancelled"`), `TaskCancellation`, `Task.cancellation`, `TaskSlim.cancellation`, `PolpoStats.cancelled` |
| React | `useTask(id).killTask(reason?, { cascade? })`, `useMission(id).abortMission(reason?)`, `useMissions().abortMission(id, reason?)` |
| Dashboard | task page: cancelled banner and Retry; Tasks page: Cancelled tab, column and badge; dashboard numbers as above |
| CLI | `polpo task kill` cancels; `⊘ CANCELLED` in the task lists |

### Events

- `task:cancelled` `{ taskId, title, from, cause, cancelledBy?, reason?, dependencyId? }` (plus
  `task:transition` to `cancelled`). A kill still emits `task:killed` too.
- `orchestrator:tick` carries `cancelled` next to `failed`.

Notification rules on `task:transition` with `to == "failed"` (or on `task:fail`) no longer fire
for cancellations; route `task:cancelled` if you want to hear about them.

## Rate limits (HTTP 429)

When a model provider rate limits a run ("Too Many Requests", HTTP 429, a per-minute quota,
Bedrock `ThrottlingException`, Vertex `RESOURCE_EXHAUSTED`, Workers AI code 3021), the run did
nothing wrong: the provider asked to slow down. Polpo does **not** spend one of the task's retries
on it, and does not retry at once:

- the run's result is marked `rateLimited` (Claude Code, Codex and OpenCode harnesses, the Claude
  Code / Codex CLIs and Polpo's own engine all label it; an unlabelled error that reads like a rate
  limit counts too). No review and no fix round are run;
- the task goes back to `pending` with `rateLimit { retries, retryAt, provider, key, message, at }`
  and is not started before `retryAt`. The wait doubles each time: 60 s, 120 s, 240 s … capped at
  10 minutes, plus up to 20% jitter, never shorter than a `retry after` the provider gave;
- while a task waits, new runs on the same engine and model (`key`, e.g. `opencode|workers-ai/@cf/kimi`)
  wait too, so the other queued tasks do not all hammer the provider; tasks on other models run;
- `retryAt` is stored on the task (`tasks.rate_limit`), so a restart keeps the wait;
- after 8 rate limits in a row the task fails with "Rate limited by <provider> 9 times in a row:
  gave up …" (failure kind `rate_limit`, not retried automatically). A run that is not rate limited
  clears `rateLimit`; a manual retry starts the count afresh.

The event `task:rate-limited` `{ taskId, provider, attempt, maxAttempts, delayMs, retryAt, message? }`
is emitted and logged ("Rate limited by <provider>, retrying in 2m"). `GET /tasks/:id` and slim
rows carry `rateLimit`; `polpo_task_get` / `polpo_tasks_list`, the MCP task card, Polpo's own task
tools and the dashboard task page show "rate limited by …, retry at …".

## Waiting for a free slot (`queue`)

A ready (pending) task starts only when the instance (`settings.maxConcurrency`), its agent
(`maxConcurrency`) and the computer its run lands on (`settings.computers[].maxConcurrentRuns`, all
agents' runs and live harness sessions on it) each have a free slot. While one of them is full the
task waits and says why: `queue { reason: "instance" | "agent" | "computer", agent, computer?,
computers?, running, max, since, message }` on `GET /tasks` (full and slim rows) and
`GET /tasks/:id`, and the event `task:queued` (`queue: null` when it no longer waits). Nothing is
counted against the task: it starts by itself when a slot frees. The dashboard shows «in coda:
ms-nina-01 al massimo (2/2)» or «in coda: agente nina al massimo (8/8)»; MCP (`polpo_task_get`,
`polpo_tasks_list`, the task card) and Polpo's `get_task` / `list_tasks` say it too. How the
computer is chosen: [computers.md](computers.md#parallel-runs-agent-and-computer-caps).

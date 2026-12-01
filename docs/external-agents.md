# External agents

An **external agent** is an agent of the team whose tasks Polpo does not execute. An outside
worker — a Claude Code subagent driven by an operator, a script, a person with a terminal — claims
the agent's ready tasks through the API, does the work wherever it runs, and completes them with
the result, the outcomes and the usage. Polpo records each completion as a run of the task, so the
work counts in the task, the agent page, the Costs page and the dashboard exactly like an internal
agent's.

Everything else works as usual: dependencies, missions (checkpoints, quality gates, delays,
decision and image nodes), expectations and approval gates, retries, notifications. Tasks can be
reassigned between external and internal agents at any time.

## Make an agent external

Set its engine to `"external"`:

- Dashboard: the agent's **Computer** tab → **Engine** → *External worker (outside Polpo)* → Save engine.
- REST: `PATCH /api/v1/agents/{name}` `{ "engine": "external" }` (`"polpo"` turns it back).
- MCP `polpo_agent_update { engine: "external" }`, Polpo's chat `update_agent`.
- `polpo.json`: `{ "name": "researcher", "engine": "external", "model": "claude-opus-4-5" }` (the model is only a label for its runs).

The scheduler never starts a run for it. When one of its tasks is ready (pending, dependencies done,
nothing in its mission holding it) it waits, shown as **Waiting for an external worker** on the task
page and in the agent's *External worker* card.

## The worker's key

The worker needs a key with the `polpo:external` scope: a named key in **Settings → MCP access**
(`settings.mcp.keys`, the value in the vault) or `POLPO_MCP_KEY` with
`POLPO_MCP_KEY_SCOPES="polpo:external"`. It opens `/api/v1/external/*` (and the `polpo_external_*`
MCP tools) and nothing else of the REST API. The server's API key, a dashboard session and keys with
`polpo:work` or `polpo:admin` work too. Without the scope: `403`; without a key: `401`.

When the worker gives no `worker` label, the claim is labelled with the key's name.

## The API

All bodies are JSON; answers are `{ ok: true, data }` or `{ ok: false, error, code }`.

| Call | What it does |
|---|---|
| `GET /api/v1/external/agents` | The external agents with how many tasks are claimable, waiting, claimed |
| `GET /api/v1/external/tasks?agent=&state=` | Tasks by state: `claimable` (default), `waiting` (with `waitingFor`), `claimed` (with the claim), `paused`, `all` |
| `GET /api/v1/external/tasks/{id}` | One task: description, expected outcomes, expectations, the claim, `dependencyResults` (what its dependencies produced, as internal runs get it) |
| `POST /api/v1/external/tasks/{id}/claim` | `{ worker?, note? }` → `{ claimId, task }`: the task goes in progress |
| `POST /api/v1/external/tasks/{id}/heartbeat` | `{ claimId, note? }`: optional, "still on it" |
| `POST /api/v1/external/tasks/{id}/complete` | `{ claimId, status, result?, outcomes?, usage? }` → `{ run }` |
| `POST /api/v1/external/tasks/{id}/release` | `{ claimId, reason? }`: give it back unfinished |

Instead of `claimId`, heartbeat / complete / release accept the `worker` label that claimed it.

Refusals: `409` `NOT_READY` (it waits for something: the message says what), `ALREADY_CLAIMED`,
`NOT_CLAIMED`, `CLAIM_MISMATCH`, `NOT_EXTERNAL` (an agent Polpo runs), `AGENT_DISABLED`; `400` for a
bad body or outcome; `404` for an unknown task or agent.

### A worker's loop

```bash
# 1. what can I take?
curl -s $POLPO/api/v1/external/tasks?agent=researcher -H "Authorization: Bearer $POLPO_WORKER_KEY"
# 2. take one
curl -s -X POST $POLPO/api/v1/external/tasks/$TASK/claim -H "Authorization: Bearer $POLPO_WORKER_KEY" -H "Content-Type: application/json" \
  -d '{"worker":"claude-code@alessio-laptop","note":"starting"}'
# → { "ok": true, "data": { "claimId": "ext-3q0…", "task": { … } } }
# 3. (optional, long work)
curl -s -X POST $POLPO/api/v1/external/tasks/$TASK/heartbeat -H "Authorization: Bearer $POLPO_WORKER_KEY" -H "Content-Type: application/json" -d '{"claimId":"ext-3q0…","note":"half way"}'
# 4. report
curl -s -X POST $POLPO/api/v1/external/tasks/$TASK/complete -H "Authorization: Bearer $POLPO_WORKER_KEY" -H "Content-Type: application/json" -d @complete.json
```

`complete.json`:

```json
{
  "claimId": "ext-3q0…",
  "status": "done",
  "result": "Found 12 competitors; the summary is in the report.",
  "outcomes": [
    { "type": "text", "label": "Summary", "text": "…" },
    { "type": "json", "label": "Competitors", "data": [{ "name": "Acme", "url": "https://acme.example" }] },
    { "type": "url", "label": "Sheet", "url": "https://docs.example/sheet" },
    { "type": "file", "label": "Report", "filename": "report.pdf", "mimeType": "application/pdf", "contentBase64": "JVBERi0x…" }
  ],
  "usage": {
    "tokens": { "input": 182000, "output": 9400, "cacheRead": 1200000, "cacheWrite": 64000 },
    "model": "claude-opus-4-5",
    "durationMs": 1260000,
    "costUsd": 0,
    "equivalentCostUsd": 4.87,
    "note": "Claude Max plan"
  }
}
```

- **Outcomes** take the shapes of `register_outcome`: `text`, `json`, `url`, `file` / `media`. A file
  goes inline as base64 (at most 25 MB; stored in the task's output directory) or, when the worker
  runs on the Polpo server, as a `path` inside the workspace or the task outputs. At most 50.
- **Usage**: `costUsd` is what the work actually cost (0 on a subscription plan);
  `equivalentCostUsd` what it would cost pay-as-you-go. Without it Polpo estimates it from the
  tokens at the model's list price, when the model is known. `durationMs` defaults to claim → completion.
- `status: "failed"` with the reason in `result` goes through retries like an internal failure: the
  task is pending (claimable) again until `maxRetries`.

## What Polpo records

- **Claim**: pending → in progress, with a run on the task (`Task.runs`): `engine: "external"`,
  `worker`, `startedAt`, `computer.kind: "external"`. The claim *is* that open run; the task's
  `externalClaim` (REST, slim lists) shows worker, claim time, last heartbeat and age. Restarts do
  not reset a claimed task (it is not an orphaned run).
- **Complete**: the run closes (`completed` / `failed`) with model, duration, `cost.harnessUsd` (the
  actual cost), `cost.tokens` / `cachedTokens` / `tokenDetail`, `cost.equivalentUsd`, `cost.costSource:
  "external"`; outcomes are added; the result goes to the assessment (expectations, approval gates,
  retries — no question detection: a worker with a question releases the claim), then the mission
  moves on and the dependents start (or become claimable).
- **Release**: the run closes as `released` (no cost) and the task is pending again, without
  counting a retry. Pausing, killing or reassigning a claimed task also closes the claim (the
  worker's next call answers `409`).
- **Cancel** (kill, mission abort, a cancelled dependency): the task becomes `cancelled` and the open
  claim closes (run `killed`, note `cancelled: <reason>`); the worker's heartbeat or complete answers
  `409 NOT_CLAIMED`. Release is not cancel: a release hands the task back (pending, claimable), a
  cancel stops it for good. **Retry** on a cancelled task makes it pending, hence claimable again.

## Scheduling and concurrency caps

Polpo never launches an external agent's task, so no cap counts it: neither `settings.maxConcurrency`,
the agent's `maxConcurrency`, nor a computer's `maxConcurrentRuns` (`settings.computers[]`). A ready
task carries the queue reason `external` (`Task.queue.reason`, "Waiting for an external worker to
claim it"; the dashboard says «in attesa di un lavoratore esterno») until a worker claims it.

## Costs

External runs are priced under the provider **`external`** ("External workers") and their agent:

- a run with an actual cost counts in the metered spend;
- a run that cost nothing (a plan pays for it) counts like a subscription run: tokens, with its
  pay-as-you-go equivalent shown apart, never in the spend;
- `GET /costs/summary` → `totals.externalWorkers { actualUsd, equivalentUsd, tokens, entries }`;
  the Costs page shows *External workers · actual cost* and *· pay-as-you-go equivalent*; the task's
  cost has `equivalentUsd`, the Run card shows both per run, the agent's *External worker* card the
  totals of its runs.

## MCP, Polpo's chat, SDKs

- MCP (tasks toolset, scope `polpo:external`): `polpo_external_tasks`, `polpo_external_task_get`,
  `polpo_external_claim`, `polpo_external_heartbeat`, `polpo_external_complete`,
  `polpo_external_release`. A Claude Code subagent connected to Polpo's MCP connector with a
  worker key can do the whole loop with them.
- Polpo's chat: the same tools as `external_*` (deferred group *external-work*).
- `@polpo-ai/sdk`: `listExternalAgents`, `listExternalTasks`, `getExternalTask`,
  `claimExternalTask`, `heartbeatExternalTask`, `completeExternalTask`, `releaseExternalTask`.
- `@polpo-ai/react`: `useExternalTasks({ agent?, state? })` (with `claim`, `heartbeat`, `complete`,
  `release`) and `useExternalAgents()`, live on `task:claimed`, `task:released` and task transitions.
- Events: `task:claimed`, `task:released` (notification rules and hooks can use them).

# Costs

The **Costs** page (sidebar: Work → Costs) answers "where is the money going". It reads what Polpo
already records — task runs, chat usage, the media log, harness sessions, computers' uptime — plus
the external costs agents, scripts and people report, and shows them in one place: totals per
period with a daily trend, breakdowns, subscriptions and compute estimates kept apart, budgets with
alerts. The same numbers are on the REST API, the MCP server (with a card), Polpo's chat and the SDKs.

## What is counted

| Source | Where it comes from | Counted as |
|---|---|---|
| **Task runs** | every recorded run of every task (`Task.runs`): the harness runtime's estimate (`harnessUsd`: Claude Code, Codex, OpenCode) or the model cost the provider reports (`modelUsd`: Polpo's engine) — the same numbers a task's and a mission's cost add up. A task keeps its last 20 runs; the dropped runs' harness cost comes back from the token-usage records. | metered (`runtime-estimate` runs are flagged as estimates) |
| **Chats and other model calls** | token-usage records: Polpo's chat, agent chats, background waits, search answers, decisions | metered |
| **Harness chat sessions** | a Claude Code / Codex / OpenCode chat's cost, when no token-usage record already priced that chat: one entry per logged turn (an agent answering `ask_agent` / `message_agent` / `escalate`, with `caller` = the asker), else the session's total at its last turn | metered |
| **Media** | the media log: every image request with its cost and who asked (an agent's task, a mission's image node…). The log keeps its latest requests only (`settings.media` retention). | metered |
| **External services** | reported costs (below) | metered (flagged when reported as estimates) |
| **Subscriptions** | runs and chats on a person's plan: Codex signed in with ChatGPT (costSource `subscription`), Claude Code / Codex CLI accounts | tokens + an **estimated list-price equivalent**, never in the metered spend |
| **Computers** | running hours of each remote computer × a rate | an **estimate**, shown apart, not in the metered spend |

Nothing is counted twice: harness turns' token-usage records repeat what the runs hold, and image
token-usage records repeat the media log — both are skipped.

**Metered spend** = task runs + chats + media + external costs. The monthly budget is checked
against it.

### Subscriptions (estimate)

A subscription run bills nothing to Polpo. Its tokens are priced at the model's list price from the
model catalog Polpo ships (pi-ai's, plus custom providers). When only the total is known (runs),
`settings.costs.subscriptionInputShare` (default 0.8) of the tokens are priced as input and the rest
as output; CLI chats record the split and use it. Cache reads are cheaper than input, so the estimate
leans high. A model the catalog does not know has no estimate (tokens only).

### Computers (estimate)

For each remote computer (Daytona, E2B; `host` is this server and is not estimated):

- **Hours**: its running periods, from its activity (status changes) and its current run, split by
  local day and clipped to the period. The activity keeps its last 40 entries: when older running
  periods fell out of it, the computer is marked **partial** (its hours may be higher). Its
  lifetime hours (`uptimeMs`) are always shown too.
- **Rate**, first match: the computer's own `settings.costs.computerHourlyUsd[<id>]`; the provider's
  `settings.costs.computeRates.<provider>.hourlyUsd`; else size × per-resource rates:
  `cpus × cpuHourUsd + memoryGb × memoryGbHourUsd` with the computer's `resources` (or the default size).

**Ephemeral machines** (a Daytona/E2B VM made for one task run and deleted at its end) have one
row per provider, `ephemeral-daytona` / `ephemeral-e2b` ("Ephemeral · Daytona"): the compute time
each run recorded (`Task.runs[].computer.runningMs`) at the rate of that run's size
(`computer.cpus`, `computer.memoryMb`), counted on the day the run ended.
`settings.costs.computerHourlyUsd["ephemeral-daytona"]` sets a flat rate for them.

Defaults (estimates from the providers' public pay-as-you-go prices, late 2026; disk, snapshots,
egress and plan fees are not counted — set your real prices):

| Provider | vCPU-hour | GiB-hour | Default size |
|---|---|---|---|
| Daytona | $0.0504 | $0.0162 | 1 vCPU, 1 GiB |
| E2B | $0.0504 | $0.0162 | 2 vCPU, 0.5 GiB |

## Breakdowns

| Group by | Key |
|---|---|
| `agent` | the agent that ran it (a run records its agent; reassignments are respected) |
| `mission` | the task's mission (older tasks: their group name), with its budget |
| `group` | the mission name's prefix before ` · ` — missions named `<lead> · …` give the **cost per lead / site**, with how many missions and the spend per mission |
| `playbook` | the playbook a mission was started from: playbook runs set its prompt to `playbook:<name> (params)` |
| `phase` | the task title's numeric prefix: `04 logo — …` → `04 logo`, `05. Sito: home` → `05 sito` |
| `engine` | the run's engine (polpo, claude-code, codex, opencode, claude-cli, codex-cli; a chat runs on Polpo's engine unless its provider is a harness or a CLI); image generation and external costs by kind (`media`, `external`) |
| `provider` | who bills it (see [By engine, provider and model](#by-engine-provider-and-model)) |
| `model` | the model |
| `computer` | where a run ran (`host`, a computer id, `ephemeral`), with each remote computer's compute estimate |
| `kind`, `source` | run / chat / media / external; runs, each chat source, media, each external service |
| `task`, `day` | one row per task, per local day |

Rows are sorted by spend, with each row's share of the period's metered spend and its subscription
tokens and estimate alongside. Each row says how it is billed (`billing`): `metered`, `subscription`
(only a personal plan), `unpriced` (only tokens without a known price) or `mixed`.

### By engine, provider and model

`GET /api/v1/costs/by-provider` (the dashboard's **Engines, providers and models** card, MCP
`polpo_costs_by_provider`) splits the period at once by engine, by provider and by model, with totals:
metered USD and tokens, subscription tokens with their list-price estimate, unpriced tokens. Provider
rows list the engines they ran on; engine rows the providers that billed them; model rows both.

The provider is who bills the entry:

| Entry | Provider |
|---|---|
| Claude Code / Codex / OpenCode harness | by its authentication: `api-key` → `anthropic` / `openai` (OpenCode: its own provider, e.g. `openrouter`), `bedrock` → `amazon-bedrock`, `vertex` → `google-vertex`, `ai-gateway` → `vercel-ai-gateway`, `gateway` → `gateway` (a custom gateway), `subscription` (ChatGPT sign-in) → `openai-codex` |
| Workers AI models (`@cf/…`) or runs priced in neurons | `cloudflare-workers-ai` |
| Claude Code CLI / Codex CLI | `claude-subscription` / `openai-codex` (the person's plan) |
| Polpo's engine, chats | the model id's provider: `anthropic:…`, `amazon-bedrock/…`, `openai-codex:…` (a ChatGPT plan: subscription) |
| Images | the image gateway (`vercel-ai-gateway` by default) |
| External costs | their service (`google-places`, …) |

**Subscription** entries (a plan: Codex signed in with ChatGPT, Polpo's engine on `openai-codex`, the
CLIs) show their tokens and a list-price estimate and read "subscription", never "$0". **Unpriced**
entries are metered runs or chats with tokens but no known price (costSource `tokens-only`, or no USD
recorded): they read "unpriced" with their tokens, never "$0" (`totals.unpriced` in the summary).

## External costs

Spend Polpo cannot see by itself — a Google Places lookup, a scraping API, an SMS, a video render —
is reported with its **service** (a slug: `google-places`), the **amount in USD** (or `units` ×
`unitCostUsd`), whether it is an **estimate**, an optional category and description, and the task,
mission or agent it belongs to. Records live in `.polpo/costs/external.jsonl` (one per line, per
instance whatever the store, shared with the task runner) and count in the metered spend and budgets.

- **Agents**: the `report_cost` tool (add `report_cost` to the agent's `allowedTools`). In a task run
  the record carries the agent, the task and its mission. Agents should report once per batch.
- **Scripts**: `POST /api/v1/costs/external`.
- **People / MCP / Polpo's chat**: the Costs page (Report), `polpo_cost_report`, `cost_report`.

```bash
curl -X POST "$POLPO/api/v1/costs/external" -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"source":"google-places","units":40,"unitCostUsd":0.017,"unit":"call","estimated":true,"missionId":"m-123","description":"Place details for 40 bakeries"}'
```

Each report emits `costs:reported`. A mistaken one is removed with `DELETE /api/v1/costs/external/{id}`.

## External workers

The runs of [external agents](external-agents.md) (engine `external`: an outside worker claims and
completes their tasks) are priced from what the worker reports, under the provider **`external`**
and the agent: `costUsd` is the actual cost (in the metered spend when above 0; a run that cost
nothing, paid by a plan, counts like a subscription run), `equivalentCostUsd` — or the tokens at the
model's list price — the pay-as-you-go equivalent. `GET /costs/summary` adds
`totals.externalWorkers { actualUsd, equivalentUsd, tokens, entries }`; the Costs page shows both as
tiles, the task's cost carries `equivalentUsd`.

## Budgets and alerts

- **Monthly budget**: `settings.costs.monthlyBudgetUsd`, against this month's metered spend (local month).
- **Mission budgets**: `Mission.budgetUsd`, against what its tasks' runs spent — the same number the
  orchestrator pauses the mission on when it reaches 100% (`mission:budget-exceeded`).
- **Thresholds**: `settings.costs.thresholds` (fractions, default `[0.8, 1]`). Each threshold emits
  **`costs:budget-threshold`** `{ scope: "instance" | "mission", threshold, spentUsd, budgetUsd, used, period?, missionId?, name? }`
  once per budget and period: per month for the instance, per budget value for a mission (raising a
  mission's budget starts its thresholds over). When several are crossed at once, one event carries
  the highest. Alerts already sent are remembered in `.polpo/costs/alerts.json`.
- Budgets are checked every 5 minutes, after each run ends, after a report and when a budget changes.
- Route the event like any other with a notification rule (Notifications, `polpo_notification_rule_save`),
  e.g. events `["costs:budget-threshold"]` to Telegram.

## Settings

`settings.costs` in `.polpo/polpo.json` (Costs page, `PUT /api/v1/costs/settings`, `polpo_costs_settings_update`, `polpo_costs_budget_set`):

```json
{
  "settings": {
    "costs": {
      "monthlyBudgetUsd": 500,
      "thresholds": [0.5, 0.8, 1],
      "computeRates": { "daytona": { "cpuHourUsd": 0.0504, "memoryGbHourUsd": 0.0162 }, "e2b": { "hourlyUsd": 0.12 } },
      "computerHourlyUsd": { "nina": 0.2 },
      "subscriptionInputShare": 0.8
    }
  }
}
```

| Field | Meaning |
|---|---|
| `monthlyBudgetUsd` | the instance's monthly budget, USD (metered spend) |
| `thresholds` | alert thresholds as fractions of a budget (0 < t ≤ 2), default `[0.8, 1]` |
| `computeRates.<daytona\|e2b>` | `hourlyUsd` (flat), or `cpuHourUsd`, `memoryGbHourUsd`, `defaultCpus`, `defaultMemoryGb` |
| `computerHourlyUsd.<id>` | a computer's own hourly rate (wins) |
| `subscriptionInputShare` | share of input tokens for subscription estimates without a split, 0..1 (default 0.8) |

Invalid parts are left out with a warning at load; the API answers 400 with the problems.

## API

| Method | Path | |
|---|---|---|
| GET | `/api/v1/costs/summary?range=&from=&to=` | totals, daily trend, top agents / missions / sources, computers' estimates, monthly budget, notes |
| GET | `/api/v1/costs/breakdown?by=&range=&from=&to=&limit=` | rows for a dimension |
| GET | `/api/v1/costs/by-provider?range=&from=&to=&limit=` | totals and the split by engine, provider and model |
| GET | `/api/v1/costs/computers?range=…` | compute estimates |
| GET / POST | `/api/v1/costs/external` | list (filters: `source`, `missionId`, `taskId`, `agent`, `limit`) / report |
| DELETE | `/api/v1/costs/external/{id}` | remove a report |
| GET / PUT | `/api/v1/costs/budget` | budgets / set `monthlyBudgetUsd`, `thresholds` (`null` clears) |
| PUT | `/api/v1/costs/budget/missions/{id}` | `{ budgetUsd }` (`null` clears) |
| GET / PUT | `/api/v1/costs/settings` | `settings.costs` with the defaults / change it (`null` clears a field) |

`range` is `today`, `7d`, `30d` (default), `month` or `custom` with `from` / `to` (local days
`YYYY-MM-DD`, `to` included, at most 400 days). The days are the server's time zone.

## MCP, Polpo's chat, SDKs

- **MCP**: `polpo_costs_summary`, `polpo_costs_breakdown`, `polpo_costs_by_provider`, `polpo_costs_external` (read), `polpo_cost_report` (work),
  `polpo_costs_budget_get` (read), `polpo_costs_budget_set` and `polpo_costs_settings_update` (admin), and the card
  **`polpo_costs_show`** (MCP App: tiles, budget bar, daily bars, top rows with the top engines and providers, period chips). See [mcp.md](mcp.md).
- **Polpo's chat**: the same tools without the prefix (`costs_summary`, `cost_report`…) in the **Costs** group.
- **Client SDK**: `getCostSummary`, `getCostBreakdown`, `getCostsByProvider`, `getComputerCosts`, `getExternalCosts`, `reportCost`,
  `deleteExternalCost`, `getCostBudget`, `setCostBudget`, `setMissionBudget`, `getCostSettings`, `updateCostSettings`.
- **React SDK**: `useCostSummary(range)`, `useCostBreakdown(by, range, limit?)`, `useCostsByProvider(range, limit?)`, `useExternalCosts(query)`,
  `useCostBudget()` — live on `agent:finished`, `token-usage:recorded`, `media:generated`, `costs:*`.

## Exact and estimated

| Number | Exact or estimate |
|---|---|
| Polpo's engine runs, chats, decisions, search answers | the provider's reported cost |
| Harness runs (Claude Code, Codex, OpenCode) | the runtime's own estimate at list prices (`runtime`), a gateway's reported cost (`gateway`), an approximation behind a gateway (`runtime-estimate`, flagged), Workers AI's neurons at the gateway's neuron price (`neurons`), or the tokens at the model's price from the gateway's pricing or the model catalog (`price-list`); `tokens-only` runs have no USD (unpriced, not $0) |
| Media | the gateway's reported cost per request |
| External costs | what was reported (flagged when `estimated`) |
| Subscriptions | **estimate**: tokens × list price |
| Compute | **estimate**: running hours × rate |

## By engine profile and gateway

`GET /costs/breakdown?by=profile` and `?by=gateway` group runs by the engine profile they resolved and the model gateway they went through (`Task.runs[].profile` / `.gateway`). Gateways can have a monthly budget with alert / hold-new levels (`GET /costs/budget` lists them): see [engine-profiles.md](engine-profiles.md#budgets-per-gateway).

# Gateways and engine profiles

One agent, several engines. An **engine profile** names an engine — Polpo's own, a harness (Claude
Code, Codex, OpenCode) or the official CLI with a person's plan — together with a **model gateway**
(where its model requests go and how they authenticate), a model and engine parameters. A task, a
mission or a single run picks a profile; the agent keeps its identity, skills, vault, data and volume
grants, computers and browser profile. Only the engine changes.

Before profiles, trying another engine meant cloning the agent (`nina-ds`, `nina-ink`, `kimi-k3`,
`kimi-k3pro`, `kimi-sol`, `claudio-max`). With profiles, Nina runs GPT-6.2 Sol on the ChatGPT plan,
DeepSeek Flash or Inkling on Cloudflare Workers AI, GLM-5.3 or Claude via the API — still as Nina.

## Gateways

A gateway is a named upstream with its configuration, pricing, budget, rate limits and model catalog.
Secrets are never stored in a gateway: its key is a **vault reference** (`credentialRef: { owner, service }`);
inline keys (`apiKey`, `token`, `secret`…) are refused.

| kind | what | credential |
|---|---|---|
| `provider-api` | a provider's own API (`provider`: anthropic, openai, google, xai…) | the API key's vault entry |
| `bedrock` | Amazon Bedrock (`bedrock.region`) | a Bedrock API key or AWS keys |
| `vertex` | Google Vertex AI (`vertex.region`, `vertex.projectId`) | a service account key |
| `vercel-ai-gateway` | the Vercel AI Gateway | its key |
| `custom` | any compatible endpoint (`format`: anthropic, openai-responses, openai-chat; `baseUrl`, `authScheme`, `headers`) — Cloudflare Workers AI, OpenRouter, LiteLLM… | its key (or `authScheme: "none"`) |
| `chatgpt-subscription` | a ChatGPT plan: Codex signed in with ChatGPT (settings, login cache in the vault) or Polpo's own `openai-codex` OAuth sign-in (derived) | the vault entry with Codex's sign-in |
| `cli-plan` | a person's plan through the official CLI (`cli: { cli, owner, accounts }`) | none: the person signs in in the CLI |

Optional on every gateway: `pricing` (`billing: metered | subscription`, per-model prices, neuron price),
`budget` (below), `rateLimits` (`maxConcurrentRuns`, `rpm`), `models` (`main`, Claude Code's
`haiku` / `sonnet` / `opus` aliases, `available`), `providerOptions` (OpenCode).

### Where gateways come from

- **settings** (`settings.gateways` in polpo.json): created and edited by people; mutable, versioned,
  with a change log.
- **derived**, read-only, from today's configuration (nothing is rewritten): the harness settings
  (`settings.harnesses.<harness>`), agents' own upstreams (`engine.upstream` / `engine.openCode`),
  the CLI accounts (one plan gateway per CLI and owner), the custom providers (`providers`, keys in
  the vault section `$providers`), and the providers this server finds in its environment (`env-…`)
  or OAuth sign-ins (`oauth-…`).

A settings gateway with the id of a derived one **adopts** it (profiles naming that id use the
settings definition). The env and OAuth gateways cannot be adopted.

The env and OAuth gateways are for Polpo's own engine only: a harness never uses this server's
environment or OAuth logins. A Codex ChatGPT sign-in and Polpo's `openai-codex` OAuth sign-in stay
separate gateways (both keep working as before).

## Profiles

```json
{
  "id": "nina-sol",
  "label": "GPT-6.2 Sol (ChatGPT plan)",
  "harness": "codex",
  "gateway": "chatgpt-nina",
  "model": "gpt-6.2-sol",
  "params": { "effort": "high" },
  "computers": ["mac-mini"]
}
```

- `harness`: `polpo`, `claude-code`, `codex`, `opencode` or `cli`.
- `gateway`: a gateway id. Polpo's engine may omit it (it routes by the model's provider); harnesses need one.
- `params`: `effort`, `maxBudgetUsd`, `loopGuardSteps`, `permissionMode`, `providerOptions` (OpenCode),
  `args` / `cliAccount` / `cli` (CLI), `maxTurns` (Polpo). Params the engine does not take are
  dropped with a warning.
- `computers`: **preferred computers**, in order. A run uses the first one the agent may use when the
  task, the mission and the agent (`defaultComputer`) name none.
- `enabled`: the safety switch (default `true`). `false` pauses every new run that names the profile;
  see "Enabling and disabling a profile".

A profile is checked when it is saved: its gateway must exist and the engine must be able to run on
it (e.g. Claude Code needs an Anthropic-format gateway; Codex the OpenAI Responses format or its
ChatGPT sign-in; a CLI plan runs only the official CLI).

Derived profiles: `polpo`, one per configured harness (`claude-code`, `codex`, `opencode`: the
instance default of that harness) and one per CLI (`cli-claude`, `cli-codex`).

## The cascade

A run's engine is resolved level by level, later levels winning:

```
instance → agent → endpoint → mission → mission per-agent → task → run
```

| level | where |
|---|---|
| instance | `settings.defaultEngineProfile` — only for agents with no engine and no model of their own |
| agent | `agent.engineProfile` (a profile id or `{ profile?, model?, params?, … }`); without it, the agent's own engine configuration (`engine` / `model` / `reasoning`), projected |
| endpoint | an [agent endpoint](agent-endpoints.md#engine)'s `engine` — only for the runs of that endpoint (turn mode: Polpo's engine) |
| mission | the mission document's `engineProfile` |
| mission per-agent | the mission document's `agentEngineProfiles[<agent>]` |
| task | `Task.engineOverride { profile?, effort?, model? }` |
| run | `Task.engineOverride.run { profile?, effort?, model? }` — the next run only, cleared when it starts |

Each level is a **selection**: a profile and/or partial overrides. **A level that names a profile
resets everything chosen above it** to that profile, then applies its own overrides. Otherwise its
fields merge over what is there — the common case being the same profile with another effort
(`params` merge shallowly; `providerOptions` and `args` are replaced, never merged).

The **resolved profile** (`resolved.profile`, the run's `profile` and `engineSnapshot.profile`) is
the last profile named, as long as no later level that names no profile changes the harness, the
gateway or the model to a different value. Such a level makes a custom engine: the resolved profile
is absent (no badge, `(no profile)` in costs by profile) and the trace still shows the profile it
started from. Overrides that keep the harness, gateway and model (effort, other params, computers)
keep the profile. Example: the instance names `polpo` and an agent's `engineProfile` is
`{ harness: "opencode", gateway: "ai-gateway-vercel-sh", model: "zai/glm-5.3" }` — that agent
resolves to no profile, not `polpo`.

Behaviour is preserved: a run whose cascade names no profile (no `agent.engineProfile`, no mission
selection, no task / run profile, no default for a bare agent) runs its agent configuration exactly
as before, including a task's `effort` / `model` override. A golden test checks that a live-shaped
configuration resolves to identical engines, harness settings and credentials.

### At run time

When the task starts (`TaskRunner.spawnForTask`):

1. the catalog is built (settings + derived gateways and profiles) and the cascade resolved
   (`resolveRunEngine`);
2. a profile-driven run gets the resolved engine materialized into today's shapes: `agent.engine`
   (with `engine.upstream` / `engine.openCode` when the gateway differs from the instance's setting)
   or, for Polpo's engine, `model` (`provider:model`, prefixed with the gateway's provider), `reasoning`
   and `maxTurns`. Identity, skills, vault, grants, computers and browser stay the agent's;
3. a cascade that names a **disabled** profile pauses the task before any run (see "Enabling and
   disabling a profile" below); an engine that cannot run otherwise (unknown profile or gateway,
   incompatible gateway) fails the task before any run, with the reason as its result;
4. the run records `profile`, `gateway { id, label, kind }`, `selectionTrace` (what each level chose)
   and `engineSnapshot` (the full resolved engine with the profile and gateway versions it ran with)
   in `Task.runs[]`. Legacy runs record them too (their derived profile and gateway), so costs group by
   gateway from day one;
5. a task continued on a different harness starts a new session (the harness engine never resumes
   another harness's conversation).

## Enabling and disabling a profile

Every settings profile has a safety switch, `enabled` (absent: enabled, so existing configurations
are unchanged). Turn it off to stop all use of a model or a gateway at once.

- **Which profiles.** Only settings profiles can be disabled. Derived profiles (from the harness
  settings, CLI accounts, custom providers, env / OAuth) are always enabled: adopt one to get a
  settings copy you can disable (`409 READ_ONLY` otherwise).
- **In the cascade.** When a run's cascade names a disabled profile at *any* level (instance default,
  agent, mission, mission per-agent, task, run), `resolveEngine` reports a `problem`
  («`agent: profile "x" is disabled`») and lists it in `disabledProfiles`. It never falls back to
  another engine, not even when a later level names another (enabled) profile: a safety switch
  stops, it does not reroute. Health problems of the same engine are reported too.
- **The run.** The task does not start: it is **paused** (not failed, no retry spent) with the reason
  «Engine profile "x" is disabled…» and `pause.engineProfile: { id }`, and `task:paused` is emitted.
  Chats and suite cases on an agent whose profile is disabled are refused the same way.
- **Running runs are not stopped.** The switch only affects new runs; runs already going finish on
  the engine they started with.
- **Enabling it again** resumes every task paused for it (a fresh run each: none of theirs started).
- **Choosing a disabled profile** as an agent default, the instance default, a mission's or a task's
  profile is allowed (to prepare it); the dashboard warns that its runs will be paused. Its health
  (`problem`, "Healthy" / "Unhealthy") is computed as if enabled.
- **History and events.** Disabling and enabling are logged in the profile's change history as
  `disable` / `enable` (who and when; a new version), and announced as `engine:changed` with
  `action: "disabled"` (`inUse`: how many agents and open tasks name it) or `"enabled"` (`resumed`:
  how many paused tasks resumed). Without rules of its own on `engine:changed`, the instance's
  channels get a notification for both.
- **Replacing a profile** (`PUT /engines/profiles/{id}`, the composer, `polpo_engine_profile_save`)
  without `enabled` keeps its current state: editing a disabled profile never re-enables it.

Views: `GET /engines` and `GET /engines/profiles/{id}` show `enabled` and `pausedTasks` (how many
tasks are paused because of it).

## Budgets per gateway

```json
"budget": { "monthlyUsd": 200, "levels": [{ "atPercent": 80, "action": "alert" }, { "atPercent": 100, "action": "hold-new" }] }
```

The default levels are 80% alert and 100% hold-new. Spend is this month's metered spend of the runs
through the gateway (the cost service).

- **alert**: the event `costs:gateway-budget` fires once per level and month; route it with a
  notification rule.
- **hold-new**: new runs through the gateway wait — their tasks stay pending, with one
  `costs:gateway-hold` event per task — until the budget is raised, the month turns or the task gets
  another profile. **Running runs are never stopped** (a `stop` action is refused).

## Subscription usage

A profile on a plan (a ChatGPT subscription gateway, a CLI plan) runs on an account whose limits are
the account's: how much of each window is used, and the rules that pause new tasks, switch them to
another profile or pause the running ones (nothing by default: a notification at 85% and 100%), are
in [subscription-usage.md](subscription-usage.md). The profile row shows the account's highest window.

## Costs by profile and gateway

`GET /costs/breakdown?by=profile` and `?by=gateway` group the period's spend by the profile each run
resolved and the gateway it went through. `GET /costs/budget` lists the gateway budgets with the
instance's and the missions'.

## Versions and history

Gateways and profiles are **mutable**. Every save stamps a new `version` with `updatedAt` /
`updatedBy`, and appends a change to the log (`.polpo/engine-changes.json`, newest last, 500 entries):
`{ kind, id, version, at, by, action, fields, before, after }` — never a secret, since credentials
are vault references. Every run keeps the full resolved snapshot, so a later change of a profile
never rewrites what a past run used.

Deleting a gateway that profiles, agents or missions use, or a profile in use by agents, open
missions, open tasks or as the default, is refused (409 `IN_USE`) unless forced.

## Secrets: env and OAuth providers in the vault

Provider keys this server read from its environment and its OAuth sign-ins move into the vault's
application sections, which only Polpo reads (agents' vault references never resolve `$` owners):

- `$gateways` / `env-<provider>` `{ apiKey, envVar }` — e.g. `env-anthropic` with `ANTHROPIC_API_KEY`;
- `$oauth` / `<provider>` `{ profiles }` — the provider's sign-ins as JSON.

`POST /engines/migrations/secrets { dryRun? }` copies them (idempotent: an entry with the same value
is left alone; non-destructive: the env file and the sign-ins stay as a fallback). After it:

- at start, a `$gateways` key fills its environment variable when the environment does not set it, so
  the model layer reads the vault's key;
- OAuth sign-ins keep refreshing in their file; every change is mirrored into `$oauth`, and a sign-in
  missing from the file is restored from the vault at start.

Gateway and harness credentials may point to these sections (`credentialRef: { owner: "$gateways", service: "env-anthropic" }`);
Polpo resolves them with its own resolver.

## Migrating clone agents

`POST /engines/migrations/clones { dryRun?, clones? }` (dry run by default) turns each clone into a
profile of its base agent. The default map: `nina-ds`, `nina-ink` → `nina`; `kimi-k3`, `kimi-k3pro`,
`kimi-sol` → `kimi`; `claudio-max` → `claudio` (only the agents that exist).

For each clone:

1. a profile named after the clone with the clone's engine as the cascade resolves it today; the
   derived gateways it names are adopted into `settings.gateways`;
2. its open tasks go to the base agent with `engineOverride.profile` set to it (their effort / model
   overrides kept); open missions' task entries assigned to the clone likewise. Finished tasks keep
   their history;
3. the clone stays, **disabled** (`agent.disabled: true`: it takes no new work). Nothing is deleted.

Running it again reports the clones already migrated as done.

## REST

| method | path | |
|---|---|---|
| GET | `/api/v1/engines` | gateways, profiles (who uses each), default profile, warnings |
| GET / POST | `/api/v1/engines/gateways` | list / create |
| GET / PUT / DELETE | `/api/v1/engines/gateways/{id}` | one / replace / delete (`?force=true`) |
| GET / POST | `/api/v1/engines/profiles` | list / create |
| GET / PUT / DELETE | `/api/v1/engines/profiles/{id}` | one (`enabled`, `problem`, `usage`, `pausedTasks`) / replace (`enabled` optional: absent keeps it) / delete (`?force=true`) |
| POST | `/api/v1/engines/profiles/{id}/enable` | the safety switch on: `{ profile, enabled, change?, resumed: [taskIds], usage, warnings }` |
| POST | `/api/v1/engines/profiles/{id}/disable` | the safety switch off: new runs naming it are paused; `usage` lists who names it |
| PUT | `/api/v1/engines/default` | `{ profile: id \| null }` |
| GET | `/api/v1/engines/history` | the change log (`?kind`, `id`, `limit`) |
| GET | `/api/v1/engines/budgets` | gateway budgets this month |
| POST | `/api/v1/engines/resolve` | `{ agent, missionId?, taskId?, run? }`: which engine a run would use |
| PUT | `/api/v1/engines/missions/{id}` | `{ engineProfile?, agentEngineProfiles? }` |
| POST | `/api/v1/engines/migrations/secrets` | `{ dryRun? }` |
| POST | `/api/v1/engines/migrations/clones` | `{ dryRun?, clones? }` |

Selections elsewhere: `PATCH /agents/{name} { engineProfile, disabled }`, `POST/PATCH /tasks`
`engineOverride { profile, effort, model, run }`, the mission document's `engineProfile` /
`agentEngineProfiles`. Events: `engine:changed`, `costs:gateway-budget`, `costs:gateway-hold`.

SDK: `client.getEngines()`, `createGateway`, `updateGateway`, `deleteGateway`, `createEngineProfile`,
`updateEngineProfile`, `setEngineProfileEnabled(id, enabled)`, `deleteEngineProfile`, `setDefaultEngineProfile`, `getEngineHistory`,
`getGatewayBudgets`, `resolveEngine`, `setMissionEngineProfiles`, `migrateProviderSecrets`,
`migrateCloneAgents`. React: `useEngines` (with `setProfileEnabled`), `useEngineHistory`, `useEngineResolution`.

## MCP and Polpo's chat

| MCP tool | Polpo's chat | |
|---|---|---|
| `polpo_engines_list` | `engines_list` | gateways, profiles (who uses each), default, budgets; `history_of` for one object's change log |
| `polpo_engine_gateway_save` | `engine_gateway_save` | create / replace a gateway; a missing key returns `setup_url` + `setup_id` (`polpo_setup_wait`) — keys never pass through chat |
| `polpo_engine_profile_save` | `engine_profile_save` | create / replace a profile |
| `polpo_engine_profile_enable` | `engine_profile_enable` | the safety switch: `{ id, enabled, confirm? }`; disabling needs `confirm: true` (new runs naming it are paused; running runs go on), enabling resumes its paused tasks |
| `polpo_engine_delete` | `engine_delete` | a gateway or profile (`confirm`, `force`) |
| `polpo_engine_assign` | `engine_assign` | the profile of an agent, a mission, a mission's agent or the instance default |
| `polpo_engine_resolve` | `engine_resolve` | which engine a run would use, level by level |
| `polpo_engine_migrate` | `engine_migrate` | `secrets` or `clones`, dry run by default |
| `polpo_engines_show` (card) | `engines_list` | the engines card: profiles and gateways with key status and budget bars |

A task's profile: `polpo_task_create` / `polpo_task_update` (and Polpo's `create_task` / `update_task`,
mission plan tasks) take `profile` and `next_run_profile` (the next run only, e.g. before a retry).
Polpo's chat keeps the engine tools in the on-demand group `engines`.

## Playground, benchmarks and suites

A variant's overrides take `engineProfile` (a profile id or `{ profile?, model?, params? }`), next to
`model`, `reasoning` and `engine`: the playground, a benchmark or a suite run compares the same agent
on several profiles. The agent's chats resolve its own `engineProfile` (or the variant's) the same
way tasks do.

## Dashboard

- **Settings → Engines** is profile-centric: three tabs with their counts, **Profiles** (the
  default), **Gateways** and **Harnesses**, where every item is a compact row in the look of the
  agent page's connectors: small official marks, the name, one status line and a status pill, with
  small actions. A profile row shows the marks of its harness, its gateway and its model's maker
  (from the model id: `deepseek/…`, `zai/…`, `moonshotai/…`, `gpt-…`, `claude-…`, `anthropic.…`,
  `@cf/<maker>/…`), the sentence that reads them ("Codex on the ChatGPT plan with GPT-6.2 Sol") and
  who uses it (or why it is unhealthy), a status pill (Disabled, Unhealthy, Unhealthy · key missing,
  Budget reached, Default, Healthy), its safety switch (the connectors' switch; locked on for derived
  profiles) and Make default / Edit (Adopt for derived ones). Turning off a profile that agents,
  missions, open tasks or the instance default use asks first, lists them and says that new runs
  will be paused (running runs are not stopped). A disabled profile is greyed out with a "disabled"
  chip, "New runs paused" and how many tasks are paused. Clicking the name opens its detail
  in a side sheet, like a connector's: the composition harness → gateway → model → params (effort,
  budget per run, loop guard, provider options), its safety switch with what it does, who uses it (agents, missions, open tasks, with
  links), its preferred computers, its gateway's budget this month (levels, "new runs held"), the
  tasks waiting out a rate limit (429) on it, and Delete. The default comes first. **New profile** /
  **Edit** open a stepped composer: 1 harness, 2 gateway (an existing one, or a new one created
  inline with only the key's vault reference), 3 model (the gateway's catalog, or typed), 4 params
  and preferred computers; each step is checked with the server's rules
  (`engineCompatibilityProblem`: the harness × gateway matrix and the gateway's models), and editing
  shows the profile's version and change history. The **Gateways** tab (a summary of missing keys
  and held gateways): a row per gateway with its mark, kind, billing (metered / subscription), how
  many profiles use it, budget used and status; its sheet has the endpoint, the key's vault entry
  and its status with a link to add it (keys are never typed here), models, budget levels and
  spend, and "Used by N profiles", which opens the Profiles tab filtered to it. Derived gateways
  are labelled (env, OAuth, legacy custom provider). The **Harnesses** tab: Polpo, Claude Code,
  Codex, OpenCode and the CLI, how many profiles run on each, a new profile on it and a link to
  Settings → Harnesses. Below the tabs, the change history and the migrations (a dry run shows the
  plan, then Apply after a confirmation). Derived entries are read-only; Adopt creates a settings copy.
- **Agent → Engine profiles**: the same compact rows. "Runs on now": the marks and the name of its
  profile only when the resolution has one, else "Custom engine"; its sheet has harness, gateway,
  model, effort and the trace. Then "Used by this agent" and "Also available" as sub-tabs with their
  counts: a row per profile with a Healthy / Unhealthy / Disabled pill and "Set as default" (off,
  with the reason as its tooltip, for an unhealthy one; allowed with a warning for a disabled one),
  its sheet with the engine, the preferred computers against the agent's and this agent's open
  tasks on it. When the engine it runs on now names a disabled profile, "Runs on now" shows
  "Disabled" and warns that its new runs are paused.
- **Agent → Computer → Engine**: a profile picker ("own engine" or a profile); with a profile the
  agent's own engine fields are shown as not in use. Disabled agents carry a badge.
- **Task engine control** (task page, mission task cards, playbooks): a profile next to effort and
  model, and a profile for the next run only. Disabled profiles are greyed out with a "disabled"
  chip; picking one shows a warning that the task's runs are paused until it is enabled.
- **Mission → Engine**: the mission's default profile and a profile per agent (disabled ones listed
  as "(disabled)", with the same warning).
- **Profile badge** (with the marks of its harness, gateway and model maker) wherever an agent appears with its engine: task rows and cards, the task page,
  mission task nodes, agent lists and the org chart, the agent page; the run card shows the profile
  (with its version), the gateway and the selection trace level by level.
- **Costs**: tabs by profile and by gateway; gateway budgets under Budgets.
- **Notification rules**: `costs:gateway-budget`, `costs:gateway-hold`, `engine:changed` (also
  `disabled` / `enabled`).

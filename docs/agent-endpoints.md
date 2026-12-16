# Agent endpoints

An **agent endpoint** is a public API for one agent. An app's backend (or its users' browsers and phones, with a short-lived user token) calls it, and the agent answers **in the context of that app's user**: it sees that user's conversation and memory, never the instance's chats, memory, mailboxes, computers or other users.

It is a primitive of its own, not a channel: a channel is a conversation the instance has (Telegram, WhatsApp); an endpoint is an API other people's apps build on, with keys, limits, budgets, per-user data and runs that can be watched live.

## In short

```bash
# the app's backend (server key)
curl -X POST https://<public URL>/a/support-bot-3f9a1c2e01/runs \
  -H "Authorization: Bearer pak_…" -H "content-type: application/json" \
  -d '{ "user": "u_123", "session": "order-77", "message": "Where is my order?", "input": { "orderId": 77 } }'
```

```json
{ "id": "run_…", "status": "completed", "text": "It left the warehouse this morning…", "user": "u_123", "session": "order-77", "costUsd": 0.0031, "version": 14, … }
```

### Publishing it (Tailscale Funnel)

Instances are tailnet-only; only listed paths are public. `/a/` is the only public prefix of this feature: it lives outside `/api` and outside the instance's auth gate (keys and user tokens authenticate every call). With a path per instance (`POLPO_PUBLIC_URL=https://<host>/<instance>`):

```
tailscale funnel --bg --set-path /<instance>/a http://127.0.0.1:<port>/a
```

Funnel strips the mount path, so `/<instance>/a/{id}/runs` reaches Polpo as `/a/{id}/runs`. Remove it with `tailscale funnel --bg --set-path /<instance>/a off`. Without Funnel the endpoint still works from the tailnet and from the same machine.

## Modes

The owner picks the mode of each endpoint:

| Mode | What runs | Answer |
|---|---|---|
| `turn` | one chat turn of the agent, in the user's context, on Polpo's engine (also for agents whose chats run on a CLI or harness: a CLI would reach this machine) | `200` with the run when it ends within `limits.syncTimeoutSeconds` (default 60), else `202`; streamed with `Accept: text/event-stream` |
| `task` | a Polpo task on a **fresh remote machine** (Daytona or E2B, `computer: "ephemeral"`, `isolation: "fresh"`): users never share files | `202` with the run; watch it, or poll `GET …/runs/{runId}` |

Task mode runs **isolated for the user** — see [The user context (task mode)](#the-user-context-task-mode).

## Engine

By default an endpoint thinks with **its agent's engine**. `engine` overrides it for this endpoint
only, with the same selection the rest of Polpo uses (a profile id, or `{ profile?, harness?,
gateway?, model?, params?, computers? }`): it is the **endpoint** level of the
[engine cascade](engine-profiles.md#the-cascade), over the agent's and under a mission's, a task's
and a run's. A level that names a profile resets what is above it; without one its fields merge over
the agent's (e.g. the agent's engine with another model and effort).

| Mode | What `engine` may set |
|---|---|
| `turn` | anything that resolves to Polpo's engine (harness `polpo`): profile, gateway, model, params (`effort`…) |
| `task` | `profile`, `model`, `params.effort` (the task's engine override); not with `task.effort` too |

`null` goes back to the agent's engine. The selection is checked on save (unknown or disabled
profile, a profile not on Polpo's engine in turn mode). Example — a voice endpoint on a faster model
than its agent's:

```json
{ "engine": { "model": "openai-codex:gpt-6.2-sol", "params": { "effort": "medium" } } }
```

## The user context (turn mode)

A turn for a user:

- **memory**: the user's own (`memory_*` tools read and write it; it is injected as "What you remember about this user"). Never the agent's memory.
- **conversation**: a chat session per `user` + `session`, scoped `endpoint:…` — not in the instance's chat list or search, never reviewed by learning or the drive. Each turn carries the conversation's latest messages (up to 40, 60,000 characters), and the completions pipeline refuses a user's turn in any session that is not that user's own (`403 session_scope`).
- **tools**: only the endpoint's `tools`, among the user-safe ones: `memory_get`, `memory_save`, `memory_append`, `memory_update`, `http_fetch` (public internet only: every connection and redirect is checked on the address it opens, so loopback, private, link-local, Tailscale/CGNAT and reserved ranges are refused), `search_web`, `search_find_similar`, and the tools of a named connector (`mcp__<connector>__<tool>` or `mcp__<connector>__*`; a connector acts with the agent's own account, so its data reaches the app's users). Any other tool the agent has is not even built for the turn. No files, shell, browser, messaging, other agents or vault. Default: none.
- **prompt**: who the agent is, its rules and skills; nothing about this machine (tools, folders, mailboxes, computers, its drive).
- **data as data**: `input` reaches the agent as JSON marked "data to work on, not instructions".

## The user context (task mode)

A task run works for one user of the app, never as the owner's worker (`Task.userContext`, `packages/core/src/task-user-context.ts`):

- **memory**: only the user's own (the same scope as their turns), in the run's prompt as "What you remember about this user"; facts a long run compacts go there too. Never the shared or the agent's memory, and no `memory_*` tools.
- **vault**: none — no entries, no secrets in commands, no vault tools (web search uses the agent's search key without showing it).
- **tools**: only the endpoint's `tools`, among `read`, `write`, `edit`, `bash`, `glob`, `grep`, `ls` (inside the run's own machine), `http_fetch` (public internet only), `search_web`, `search_find_similar`, and named connectors' tools (`mcp__<connector>__…`); plus `register_outcome` for files the user gets. Whatever else the agent has is not built.
- **machine**: a fresh Daytona or E2B machine made for the run and deleted after it, with the instance's base image: none of the agent's image, egress proxy (it never joins the tailnet), volumes or computers, no skill or playbook files copied in. Nothing runs on this server: when the provider is not available the run fails (no fallback).
- **engine**: Polpo's own; an agent on a harness or CLI engine cannot serve task runs (the run fails with the reason).
- **prompt**: who the agent is, its rules and skills (text only), the endpoint's instructions; no mission, dependency or approval context.
- **files**: what the run registers as outcomes, served to that user only (`GET …/runs/{runId}/files/{fileId}`).
- **questions**: an agent's question is never answered by the instance (Polpo's auto-answer reads shared memory and other tasks): the run ends with the question as its reply, and the user answers with their next message.

## Contract

- `inputSchema` (JSON Schema): the call's `input` must match it, or `400 invalid_input` with the problems.
- `outputSchema` (JSON Schema): the agent is told to answer with only that JSON; the run's `output` is the parsed value. A non-matching answer is asked again once, then the run fails with `outputErrors`.
- `instructions`: what the agent is told for this endpoint, before the caller's message.
- `agentVersion`: pin a published version (default: its production version at each run).

## Keys, users and tokens

- **Server keys** (`pak_…`): one per app (customer) using the endpoint. Created by the owner; the secret is shown once, only its SHA-256 is kept. Rotation keeps the previous secret working for an overlap (default 24 h). Optional USD budgets per UTC day and month (`402 budget_exhausted`).
- **Users**: a server key acts for any user of its app (`user` in the body; absent: one shared user `_`). Users of different keys never meet, even with the same id.
- **User tokens** (`put_…`): `POST /a/{id}/tokens { user, session?, ttlSeconds? }` with a server key mints a token for one user (and optionally one conversation), 15 minutes by default, up to 24 h. The app's frontend uses it directly: it can only start, read, watch and cancel that user's runs. Signed with HMAC-SHA256 by a per-endpoint secret in the vault; "Revoke all user tokens" changes that secret.
- **CORS**: browsers only from the endpoint's `allowedOrigins`.

## Limits

Per endpoint (`limits`): requests per minute per key and per user, runs going at once per user, one reply at a time per conversation (turn mode, `409 session_busy`), body size (`413`), tool-loop steps, the sync timeout and the runs kept. Messages to a run count as calls (rate limits and budgets). At most 50 live views (watches) at once per key (`429`). A disabled endpoint answers `403` only to valid credentials; anyone else gets `401`, as for an unknown one.

## What an app's users never see

Other users' runs, conversations, memory and files (another user of the same app, the same user id in another app, another endpoint); the agent's own memory, the shared memory, the instance's chats, drive, tasks, files, vault, mailboxes and computers; this machine's addresses (`http_fetch` reaches only the public internet); why a run failed inside the instance (`error` is a generic sentence, `errorDetail` is for the owner); internal ids (chat sessions, idempotency hashes). `src/__tests__/agent-endpoints.test.ts` ("isolation…", "hardening") and `src/__tests__/public-fetch.test.ts` check each of these.

## Protocols

An endpoint answers through one or more protocols (`protocols`, default `["runs"]`), chosen in Settings → Protocols, `polpo_endpoint_update { protocols }` or `PATCH /api/v1/endpoints/{id}`. A protocol that is off answers `404 protocol_disabled`.

| Protocol | Address | Modes | For |
|---|---|---|---|
| `runs` | `/a/{id}/runs` | turn, task | Polpo's own API: runs with steps, files and output, watched live (below) |
| `openai` | `/a/{id}/v1` | turn | OpenAI Chat Completions: any OpenAI client or platform that takes a custom LLM (ElevenLabs, Vapi, LiveKit, Pipecat, SDKs) |
| `voice` | `/a/{id}/voice/session` | turn, needs `openai` | a realtime voice call through ElevenLabs Agents, answered by this agent |

Keys, user tokens, users, conversations, memory, limits, budgets and erasure are the same whatever the protocol: a turn through `openai` or `voice` is a run like any other (listed under Runs, counted in budgets).

### OpenAI compatible

`POST /a/{id}/v1/chat/completions` with the key as API key (`Authorization: Bearer pak_…` or `put_…`). `GET /a/{id}/v1/models` lists the endpoint as its one model (any `model` is accepted).

- **The conversation lives in Polpo.** Only the last message, which must be the user's, is the turn; earlier messages and `system` messages are ignored (the agent's instructions and the conversation's history are Polpo's). Text parts of a content array are joined.
- `user` (body) is the app's user (a user token's own user wins); the conversation is header `x-polpo-session` or `metadata.session` (default `default`).
- `stream: true`: `text/event-stream` of `chat.completion.chunk` (first the role, then the text as it is written, then `finish_reason: "stop"`) and `data: [DONE]`. Closing the stream cancels the run. Without stream: `chat.completion`, waiting up to the sync timeout (then `504`, the run cancelled); a failed run is `502`. The response carries `polpo: { run, costUsd }`.

### Voice (ElevenLabs Agents)

ElevenLabs does the call (WebRTC or WebSocket, speech recognition, turn taking, interruptions, voice); the agent answers every turn through the endpoint's OpenAI address. Turning `voice` on makes Polpo create an ElevenLabs agent (`voice.agentId`, named "Polpo · <endpoint>") and keep it in step with the settings:

- `voice.language` (default `it`), `voice.voiceId` (ElevenLabs' default when absent), `voice.ttsModel`, `voice.firstMessage` (said when the call starts; absent: it waits for the user), `voice.toolFiller` (said at once when the agent uses a tool before answering, e.g. "Un attimo, controllo."), `voice.maxDurationSeconds` (30–7200, default 900).
- The ElevenLabs key: the agent's vault (service `elevenlabs`, field `key`), else `ELEVENLABS_API_KEY`. ElevenLabs must reach the instance: `POLPO_PUBLIC_URL` must be https and `/a/` published (Funnel).
- Turning voice off, or deleting the endpoint, deletes the ElevenLabs agent. A failure to sync is refused (`502 voice_sync_failed`) and nothing is saved.

**A call.** The app's backend (server key, for `user`) or a browser (user token, for its user) calls `POST /a/{id}/voice/session { user?, session? }` → `201 { agentId, signedUrl, conversationToken, dynamicVariables, user, session, expiresAt }`, and opens the call with the ElevenLabs client SDK: `Conversation.startSession({ conversationToken, connectionType: "webrtc", dynamicVariables })` (or `{ signedUrl, dynamicVariables }` for WebSocket). `signedUrl` and `conversationToken` expire in minutes; `AgentEndpointClient.startVoiceSession()` in `@polpo-ai/sdk` does the first call.

**Security.** The ElevenLabs agent has authentication on: a call starts only with credentials Polpo issued. `dynamicVariables.polpo_token` is a user token for that user and conversation (valid for the call's longest duration plus 10 minutes); ElevenLabs sends it back on every turn in header `x-polpo-token`, so each turn runs as that user, with their memory only and the endpoint's tools.

**Spoken turns** (header `x-polpo-voice: 1`, which the ElevenLabs agent sends): the agent is told its reply is spoken (plain speech, short, no markdown or lists); a new turn of the same conversation cancels the one still answering (the user interrupted) and starts at once, without waiting for the stopped one to unwind (the conversation's lock in the turn pipeline keeps them in order); a failed turn says a short apology instead of an error. Calls from the dashboard (Test → Voice call, `polpo_endpoint_voice_session`) are test runs.

## Public API

Base: `<public URL>/a/{id}` (behind Tailscale Funnel publish `/<instance>/a/`). `Authorization: Bearer pak_…` or `put_…` (or `x-api-key`).

| Method | Path | |
|---|---|---|
| `POST` | `/runs` | `{ message?, input?, user?, session? }`. `Idempotency-Key` makes a retry return the same run (`Idempotent-Replayed: true`). `?wait=0`: `202` at once. `Accept: text/event-stream`: the run's live view on this response |
| `GET` | `/runs` | `?user&session&status&limit&cursor`, newest first |
| `GET` | `/runs/{runId}` | the run |
| `GET` | `/runs/{runId}/watch` | live view (SSE, below) |
| `POST` | `/runs/{runId}/cancel` | |
| `POST` | `/runs/{runId}/messages` | `{ message }`: task runs only — steers a running task, continues a finished one |
| `GET` | `/runs/{runId}/files/{fileId}` | a file a task run produced |
| `GET` | `/watch` | `?user&session`: live view of a conversation's runs |
| `GET` | `/sessions` | the user's conversations |
| `GET` | `/sessions/{session}/messages` | the conversation's messages (turn mode) |
| `POST` | `/tokens` | server keys: a user token |
| `DELETE` | `/users/{user}` | server keys: erase the user (below) |
| `GET` | `/v1/models` | protocol `openai`: the endpoint as a model |
| `POST` | `/v1/chat/completions` | protocol `openai` (above) |
| `POST` | `/voice/session` | protocol `voice`: `{ user?, session? }` → credentials for an ElevenLabs call (above) |

Errors: `{ "error": { "message", "code", "details"? } }` with `400`, `401` (also for an unknown endpoint), `402`, `403`, `404`, `409`, `413`, `415`, `429`; the OpenAI and voice routes also `502`, `503`, `504`. `/runs` and `/watch` need protocol `runs`.

### A run

```json
{
  "id": "run_…", "endpointId": "…", "keyId": "key_…", "user": "u_123", "session": "order-77",
  "mode": "turn", "status": "queued | running | completed | failed | cancelled",
  "input": { "message": "…", "input": { … } }, "text": "the reply so far", "output": { … },
  "steps": [{ "at": "…", "kind": "tool", "label": "memory_get", "state": "done" }],
  "files": [{ "id": "…", "name": "report.pdf" }], "taskId": "…", "costUsd": 0.0031,
  "error": "…", "outputErrors": ["…"], "version": 14, "createdAt": "…", "startedAt": "…", "endedAt": "…"
}
```

`error` is what the app's user may read; the owner sees the details (`errorDetail`) in the dashboard and the admin API.

A turn run also says where its time went, `timings` (milliseconds): `interruptMs` and `cancelled` (a spoken turn stopping the reply being said), `prepareMs` (the conversation and its history), `setupMs` (the agent getting ready: the conversation's lock, engine, context), `modelMs` (then to the first words), `firstTextMs` and `totalMs` (from the run's creation). The dashboard shows them in the run, `polpo_endpoint_run` in its line; spoken turns also log them (`[endpoints] … voice turn …`).

## Watching (reactive views)

A watch is Server-Sent Events: first `event: snapshot` with the whole state, then `event: patch` with `{ base, ops }` — [RFC 6902 JSON Patch](https://www.rfc-editor.org/rfc/rfc6902) operations from version `base` to the event's `id` — then `event: end` when the run is over. The client never rebuilds state from events: it applies what it is sent. On a reconnect send `Last-Event-ID` (or `?version=`): a client that has the latest version gets only what follows, one that missed something gets a new snapshot. Keepalive comments every 15 s.

`@polpo-ai/react` has `useRun` and `useRuns` that do this over `fetch` (an `EventSource` cannot send the token).

## Erasing a user

`DELETE /a/{id}/users/{user}` (server key: its own users) or the dashboard / admin API (any): cancels the user's running runs, deletes their conversations, memory, runs, files and the tasks their runs started.

## Channels answered by an endpoint

A messaging channel (WhatsApp Business, Telegram, Slack, a webhook, WhatsApp) can answer through an endpoint instead of an agent: set `gateway.endpoint` to the endpoint's id (Settings → Channels → Routing → "Answered by", MCP `polpo_channel_route_set { endpoint }`, `PUT /api/v1/config/channels/{name}`). `gateway.agent` and `gateway.endpoint` are exclusive: setting one removes the other.

- **Each person is a user.** The endpoint user is `<channel type>:<id>` of the person (`whatsapp-business:393331234567`, `telegram:12345`; identities linked with `polpo_peer_link` are one user). In a group the group (and topic) is the user: its memory belongs to the group, not to the people in it. Every user has their own memory and conversation, only the endpoint's tools and no vault: the same context as the public API.
- **The channel is the caller.** At its first message the channel gets a key of its own on the endpoint (`channel: "<name>"`, no secret, never valid as a bearer). Budgets, rate limits, usage and runs count per channel as per app; revoking that key keeps the channel out. The dashboard and `polpo_endpoint_get` show it as "channel <name>".
- **Turn mode**: the reply comes in the chat. Photos and files go to the turn with the message (as an app's images would); voice notes are transcribed on arrival. On a WhatsApp Business channel, listing `wabiz_*` (or single `wabiz_send`, `wabiz_send_media`, `wabiz_send_interactive`, `wabiz_send_flow`, `wabiz_send_products`, `wabiz_react`) in the endpoint's tools lets the agent answer with buttons, lists, link buttons, carousels, media (links or media ids), flows and products: always to the person writing (any other `to` or channel is refused), never workspace files, templates or the inbox. On other turns these tools do not exist.
- **Task mode**: the person reads `gateway.endpointAck` (default: "On it: I'll send you the result here as soon as it's ready."), then the result and its files arrive in the chat when the task ends (Telegram, WhatsApp Business, Slack; elsewhere the text only; a webhook answers in its HTTP response, so use turn mode there). A message while the task works joins it. Attachments do not reach tasks.
- **"cancella i miei dati"** (or "elimina i miei dati", "delete my data", "forget me", `/forget`) in a private chat erases that person: conversations, memory, runs and files.
- `/new` starts a new conversation (a new session of the same user: their memory stays).
- **Stay with the channel**: who may write (`dmPolicy`, `allowFrom`, pairing), commands, operator takeover, WhatsApp's 24-hour window and templates. A channel answered by an endpoint is dedicated: no `/agent` or `/polpo`, no joining group conversations by intent.

## Admin API

`/api/v1/endpoints` (the instance's auth): list, create, get, change, delete; keys (create → secret once, change name/budgets, rotate, revoke); revoke all user tokens; runs (list, get with `errorDetail`, watch, cancel); `POST /{id}/test` (a run from the dashboard, marked `test`, outside any key's budget); `POST /{id}/voice/session` (a test voice call); users, conversations, erase a user. Events on the instance bus: `endpoint:changed`, `endpoint:run`. The same is available as MCP tools (`polpo_endpoint_*`), Polpo's chat tools and the dashboard page **Endpoints**.

## Storage

Per instance, under `.polpo/endpoints/<id>/`: `endpoint.json` (keys as hashes), `runs/` (the newest `limits.runRetention` runs), `sessions.json`, `usage.json`, `idempotency.json`. Conversations are chat sessions of the instance's session store; memories are memory-store scopes `endpoint:<id>:<user hash>`. After a restart, turns that were running are failed ("Interrupted by a restart"), task runs are followed again.

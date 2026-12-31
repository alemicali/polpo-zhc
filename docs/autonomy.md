# Autonomy, approvals, intents and thread state

Status: **phases 1–2 shipped** (thread state; gate, policy and unified approvals), phases 3–5 in
progress (2026-12-17). Phases and what each one shipped are tracked at the end of this file.

Polpo decides in one place what an agent may do on its own, what it must ask a person first, and
what it may never do. Five pieces fit together:

1. **Thread state** — every conversation (chat session or task run) keeps a small ledger of its
   goal, the topics touched, the intents being pursued, what waits for a person and the facts
   settled so far.
2. **Approvals** — one approval request, for a task gate, a single action or an intent. It knows
   where it comes from, shows a preview, appears in the chat that asked for it and resumes that
   chat (or task) when it is resolved from anywhere.
3. **Intents** — an agent can propose a bounded plan of action (goal, expected outcome, tools,
   where, how many irreversible actions, until when). Once approved it is a scoped, time-limited
   grant: actions inside it run without asking again.
4. **Autonomy levels** — L0–L4 presets that map the *effect* of an action to a decision
   (`auto`, `notify`, `ask`, `deny`), in a cascade from instance to single action.
5. **Harness alignment** — Claude Code, Codex and OpenCode run their own built-in tools under the
   permission mode matching the level; Polpo's tools on a harness always go through Polpo's gate.

The rules that exist today (chat previews for `whatsapp_send`/`email_send`, coding-chat policy,
`requiresApproval` on hosted MCP servers, card payment approval rules, approval gates on tasks)
become configuration of this system. **The defaults reproduce today's behaviour.**

---

## 1. Effects: what an action does

Every tool an agent can call has an **effect descriptor**:

```ts
interface ToolEffect {
  effect: "read" | "write_local" | "communicate" | "publish" | "spend" | "delete" | "credential" | "execute";
  reversible?: "yes" | "no" | "window";      // default by effect
  audience?: "self" | "known" | "new" | "public";  // who sees the result (communicate/publish)
  amount?: boolean;                           // the call can move money (spend)
}
```

- Native tools declare it next to their definition (`src/autonomy/effects.ts`, one table).
- Connector tools are classified from MCP annotations (`readOnlyHint` → read,
  `destructiveHint` → delete) and their name (`send|post|reply|message` → communicate,
  `publish|create_listing` → publish, `pay|charge|transfer|buy` → spend, `delete|remove` → delete);
  unknown write tools count as `execute` (asks under L1–L2).
- Hosted MCP server tools with `requiresApproval` count as `delete`/irreversible.
- `bash`/`run_with_vault` are `execute` (commands stay governed by the sandbox and coding policy).
- Browser actions are `read`/`write_local`, except the **irreversible clicks** recognised by the
  browser check (§6.4), which take the effect of what they do (publish, spend, communicate, delete).

Audience for `communicate` is resolved per call: `known` when the recipient is in the agent's
contacts/allowlists or has written first in the thread, `new` otherwise.

## 2. Autonomy levels

| Effect | L0 Observer | L1 Assistant | L2 Operator | L3 Delegate | L4 Autonomous |
|---|---|---|---|---|---|
| read | auto | auto | auto | auto | auto |
| write_local | deny | auto | auto | auto | auto |
| execute | deny | ask | auto | auto | auto |
| communicate → known | deny | ask | ask | auto | auto |
| communicate → new | deny | ask | ask | ask | notify |
| publish | deny | ask | ask | ask | notify |
| delete / irreversible | deny | ask | ask | ask | ask |
| spend | deny | deny | ask | ask | ask over threshold |
| credential | deny | deny | ask | ask | ask |
| **intents** | cannot propose | proposes, person approves | proposes, person approves | reversible ones start alone | start alone except irreversible / spend |

Decisions: `auto` runs; `notify` runs and posts a line in the thread (and a notification);
`ask` creates an approval request and waits; `deny` refuses with the reason.

### Hard limits (every level, cannot be configured away)

- Entering passwords, OTPs, CAPTCHAs, accepting terms: the person does it (take control).
- Spending above a card's automatic limit: `ask`.
- An irreversible action outside any approved intent at L0–L3: `ask`.
- A tool call that deviates from the intent it runs under: the intent stops and asks again.

## 3. The cascade

```
instance → team → agent → skill → context → thread → topic → intent → action
```

| Layer | Set by | Holds |
|---|---|---|
| instance | `settings.autonomy` | `ceiling` (max level), `rules[]`, hard-limit tweaks that only tighten |
| team | `settings.autonomy.teams[<team>]` | `ceiling`, `rules[]` |
| agent | `agent.autonomy` | `level` (default per context: `{ chat, task }`), `rules[]` |
| skill | `SKILL.md` `metadata.polpo-autonomy` | `rules[]` that only tighten, `intents[]` it needs (standing) |
| context | system | chat with the owner, task run, endpoint user, unknown channel peer → tighter caps |
| thread / topic | the person, from the chat | `rules[]` that only tighten ("non scrivere a nessuno qui") |
| intent | approved by the person | a scoped grant (§5) |
| action | the person, on the card | once / always for this / no |

**Resolution** (`resolveAutonomy(call, ctx) → { decision, reason, source }`):

1. Hard limits first.
2. Ceiling = lowest of instance, team, agent ceilings; context may lower it (endpoint users and
   unknown channel peers: at most L1 for anything but read).
3. A `deny` from any layer wins.
4. Otherwise the most specific matching rule wins: action → intent → topic → thread → context →
   skill → agent → team → instance; with no rule, the agent's level table.
5. An approved intent or an "always" answer raises the decision up to the ceiling, never above.
6. The result carries `reason` and `source` (layer + rule id): shown on cards, in the log and in
   the simulator (`POST /autonomy/simulate`).

A **rule**:

```ts
interface AutonomyRule {
  id: string;
  match: { tools?: string[]; effect?: Effect[]; connector?: string; domain?: string[];
           audience?: Audience[]; amountOver?: number; hours?: string; channel?: string; topic?: string };
  decision: "auto" | "notify" | "ask" | "deny";
  note?: string;
}
```

`tools` take globs (`mcp__gmail-personale__send*`).

### Defaults (no behaviour change)

- Agents: `level: { chat: "L2", task: "L3" }` with these instance rules seeded:
  - `whatsapp_send`, `whatsapp_send_file`, `email_send` in chat → `ask` (today's preview);
  - `send_message`, `telegram_*` and `schedule_check` with `to`, in chat → `ask` when they write to
    somebody else (`seed-chat-telegram-others`, since 2026-12-24). To the chat the turn came from, or
    to the owner's own chat (a Telegram channel's `chatId`), they go. Who receives is read per call
    (`src/autonomy/chat-target.ts`) and the card names the chat. Reports of checks already planned keep
    going out; an agent with a level or an own rule follows that instead;
  - tasks: everything `auto` except approval gates (today's behaviour);
  - hosted MCP tools with `requiresApproval` → `ask`;
  - card payments → the card's approval rule.
- Connector tools are `auto` today; the default keeps that, and the Autonomy page flags
  connectors with write tools so the person can set them to `ask` (Atlas's Gmail send is set to
  `ask` explicitly when this ships).

## 4. Approvals

`ApprovalRequest` gains:

```ts
kind: "gate" | "action" | "intent";            // gate = today's task gates
origin?: { agent?: string; sessionId?: string; messageId?: string; toolCallId?: string;
           taskId?: string; missionId?: string; runId?: string; topicId?: string };
preview?: { title: string; summary?: string; tool?: string; args?: unknown;
            fields?: { label: string; value: string }[]; media?: string[] };
scope?: IntentScope;                            // kind = intent
decision?: { reason: string; source: string };  // why it asks
answers?: ("once" | "always" | "edit" | "revise" | "no")[];
resolution?: { answer?: "once" | "always" | "edit" | "revise" | "no"; editedArgs?: unknown; replacedBy?: string };
// preview.revision: { number, previousId, asked?, changes?: { label, before?, after? }[] }
```

One creator: `approvals.request({ kind, origin, preview, scope, decision, timeoutMs })`
(generalises `requestHumanApproval`; card payments and hosted MCP calls move onto it).

### Asking for changes, and replacing a request

- **Ask for changes** (`revise`): not a yes and not a plain no. The person says in words what to
  change; nothing runs, the request is closed (`rejected` with `resolution.answer: "revise"`), and the
  chat goes on by itself: the agent changes the plan or the call and asks again. The new request is a
  **new version** (`preview.revision`: its number, what the person asked, what changed field by field)
  — as many times as needed, until they approve. `POST /approvals/:id/reject { feedback, answer: "revise" }`,
  MCP `polpo_approval_resolve` `decision: "request_changes"`, Polpo's chat `reject_request` `changes: true`,
  SDK `requestApprovalChanges` / `useApprovals().requestChanges`. A plain no with a note that says how
  they want it (the phone app, Telegram) also invites a new version. A task's gate already works like
  this: a rejection sends the task back with the feedback.
- **One request at a time for one thing.** A new version withdraws the old one: status `withdrawn`,
  `resolution.replacedBy`, event `approval:withdrawn`; it can no longer be answered.
  - Plans: `intent_propose` has `replaces` (ids). While another plan of the same agent waits in the
    same conversation, a proposal without `replaces` is not accepted: the agent is shown what waits and
    must say whether it takes its place or is a separate job (`[]`), so two different jobs both stay.
    A plan already approved that is replaced stops being a grant at once.
  - Single actions in a chat: the next request of the same tool about the same thing (same recipient,
    listing, file, agent…: `sameActionTarget`) takes the place of one still waiting; calls made
    together, or about something else, do not.
  - Hosted servers: the very same call queued again while it waits is the same request.
- **Nothing stale**: a request is withdrawn also when the agent gives it up (`intent_update` with
  `status: "revoked"`, for a single action too, by its request id), when its plan expires, when its
  chat is deleted and when its task is over (checked every minute, `AutonomyService.sweep`).

### Where it appears

- **In the chat that asked**: the tool call card turns into an approval card (preview, Approve /
  Edit / Reject, "always for this"). It replaces the `whatsapp_preview` / `email_preview` chunks.
- **Everywhere else**: Approvals page, push (APNs/Expo, action buttons), Telegram inline buttons,
  WhatsApp `/approve`, MCP widget (`approval-card`), Polpo chat (`list_approvals`). Resolving it in
  one place updates all of them (`approval:resolved` carries `origin`).

### Pausing and resuming

- **Chat turn** (Polpo's engine): the gate persists the call `state: "interrupted"` with the
  `approvalId`, emits an `approval` chunk and ends the turn (`turnOutcome = "interactive"`), the
  same pattern as today's previews. On `approval:resolved` the server runs the call (with edited
  args if any) through the same executor, patches the tool call result on the message and
  continues the chat with `TurnScheduler` (`reason: "approval"`) — the agent picks up without the
  person typing. Rejected: the result says so, with the person's note, and the chat continues.
  A channel conversation (WhatsApp, WhatsApp Business, Telegram, Slack) goes on in its chat: the
  gateway that ran it remembers the chat (`.polpo/channel-sessions/<type>-<key>.json`), runs the
  next turn and sends the reply there (`continueChannelSession`); other sessions continue as web chats.
- **Task run** (any engine, runner process): the gate blocks inside the wrapped `execute` over the
  notification socket (the card-payment pattern) up to `waitMs` (default 10 min); on timeout the
  tool returns `pending` with the `approvalId`, the task moves to `awaiting_approval` and resumes
  from its checkpoint when the request is resolved.
- **Harness host tools**: same wrapper; in chats the harness `onApproval` awaits the gate.
- **"Always for this"**: adds an action-layer rule scoped to agent + tool (+ connector/recipient
  when the preview has one), visible and removable in the agent's Autonomy tab.

Task approval gates (`kind: "gate"`) keep working as today.

## 5. Intents

```ts
interface Intent {
  id: string; agent: string; threadRef: ThreadRef; topicId?: string;
  goal: string; outcome: string;               // expected result, in words
  scope: IntentScope;
  proof?: string;                              // what will prove it is done (link, screenshot…)
  parentId?: string;                           // composite intents
  standing?: boolean;                          // no expiry, reviewed periodically
  status: "proposed" | "approved" | "rejected" | "active" | "completed" | "expired" | "revoked" | "deviated";
  progress?: { step: number; of?: number; note?: string };
  usage: { actions: number; irreversible: number; spent?: number };
  evidence?: { text?: string; links?: string[]; media?: string[] };
}
interface IntentScope {
  tools?: string[]; effects?: Effect[]; domains?: string[]; recipients?: string[];
  maxActions?: number; maxIrreversible?: number; maxSpend?: number; expiresAt?: string;
  preview?: Record<string, string>;            // values the final submit must match (§6.4)
}
```

- Tools for agents: `intent_propose`, `intent_update` (progress, evidence, complete),
  `intent_list`. At L3+ a proposal inside the auto rules starts at once (`active`); otherwise it
  becomes an approval request of kind `intent`.
- **Composite intents**: children with `parentId`; the parent shows totals (irreversible actions
  listed one by one) and the person can untick children before approving. A deviating child stops
  alone.
- **Standing intents** replace long-lived rules ("rispondere ai compratori su disponibilità,
  misure, condizioni, spedizione") and can come from a skill.
- Missions/playbooks may carry a composite intent approved at start.
- The gate checks each call against the active intents of its thread: inside → `auto` (counted);
  outside but in the same domain/tool family → `deviated` → ask.
- A chat's scheduled checks run in a session of their own but belong to the chat: they work under the
  intents approved there, and what they ask is a request of the chat (`src/autonomy/check-runs.ts`).

## 6. Enforcement

### 6.1 One gate, two insertion points

- `wrapToolsWithGate(tools, ctx)` wraps `execute` at the end of `buildAgentToolset` (covers task
  runs on every engine, harness host tools, CLI-engine runs and chats, connectors) and of
  `buildUserTaskToolset`.
- The chat loop in `packages/server/src/routes/completions.ts` generalises the side-effect
  intercept into `gate.decide()` before `effectiveToolExecutor`, for agent chats, Polpo's chat,
  app-user turns, triggers and checks.

### 6.2 Log

Every non-`read` decision is appended to `.polpo/autonomy/decisions` (Drizzle table
`autonomy_decisions`): time, agent, thread, tool, effect, decision, reason, source, approvalId,
intentId, outcome.

### 6.3 Not covered (stated, not hidden)

The harness's own built-ins inside the VM (governed by §7), commands inside `bash` (sandbox +
coding policy), coding chats (their policy, unchanged), and the person's own actions.

### 6.4 Browser

- **Pre-submit check**: when an intent with `scope.preview` is active and the agent clicks a
  submit-like control, Polpo snapshots the form (fields, labels, values) and compares it with
  the preview's title, price and message text; a mismatch blocks the click and reports the
  difference. The other preview fields (recipient, attachments, when…) are for the person.
- **Irreversible-click net**: a click/press whose target label or page matches
  publish/buy/pay/send/delete/confirm patterns (Italian and English) on a page with no active
  intent covering that domain is classified with the matching effect and goes through the gate.

## 7. Harness alignment

| Level | Claude Code | Codex | OpenCode |
|---|---|---|---|
| L0 | `plan` | `read-only` / `untrusted` | read only |
| L1 | `default` | `workspace-write` / `untrusted` | `edit: ask` |
| L2 | `acceptEdits` | `workspace-write` / `on-request` | `edit: allow`, `bash: ask` |
| L3–L4 | `acceptEdits` + command rules | `workspace-write` / `on-failure` | `allow` + rules |

Polpo's host tools on a harness always pass the gate (with `onApproval` in chats). No harness runs
in a bypass-everything mode: what a level would allow beyond its mode is granted by Polpo's rules.

## 8. Thread state

A per-thread append-only event log; the current state is a fold of it.

```ts
type ThreadRef = { kind: "session" | "task"; id: string };
interface ThreadEvent { id: string; thread: ThreadRef; seq: number; ts: string;
  source: "model" | "system" | "review" | "person"; type: ThreadEventType; payload: unknown }
type ThreadEventType =
  | "goal.set" | "goal.status" | "topic.open" | "topic.switch" | "topic.update" | "topic.close"
  | "topic.merge" | "fact.set" | "fact.unset" | "intent.link" | "intent.progress"
  | "approval.pending" | "approval.resolved" | "note";

interface ThreadState {
  goal?: { text: string; criteria?: string; status: "open" | "done" | "dropped"; planItemId?: string };
  topics: Topic[]; currentTopicId?: string;
  intents: { intentId: string; topicId?: string; status: string; step?: number; of?: number }[];
  pending: { approvalId: string; topicId?: string; title: string }[];
  facts: { key: string; value: string; topicId?: string }[];
  updatedAt: string; seq: number;
}
interface Topic { id: string; title: string; status: "active" | "paused" | "closed";
  goal?: string; summary?: string; entities?: string[];
  spans: { fromMessageId: string; toMessageId?: string }[] }
```

- **Storage**: Drizzle table `thread_events` (+ file store `.polpo/thread-state/<kind>-<id>.jsonl`);
  copied on fork; removed with the session (cascade) or the task.
- **Writers**: the system (intent/approval events, task lifecycle), the model (`thread_update`
  tool — set goal, open/switch/close topics, facts, notes — intercepted like `set_session_title`),
  a cheap post-turn review (summary model) that fills in missed topic switches and topic
  summaries, and the person (rename/close/merge topics, edit goal, from the Contesto panel).
- **Reader**: a compact header appended at the end of the system prompt each turn (chat, task,
  harness instructions), so the cached prefix stays stable:
  `Thread: goal … · topic now: Vinted (2/4 of intent "giacca") · paused: WhatsApp · waiting: 1 approval · facts: …`
- **Compaction per topic**: the checkpoint summary keeps one section per topic; switching back to
  a topic reloads its summary.
- **Drive**: `goal.planItemId` links a thread goal to an agent plan item.
- **Harnesses**: get the same header in their instructions and `thread_update` as a host tool;
  their native plan/todo events are mirrored as `note`/`topic.update` events.

## 9. Surfaces

| Surface | What |
|---|---|
| REST | `/autonomy` (instance/team policy, simulate, decisions log), `/agents/:name/autonomy`, `/intents` (list, get, propose, approve via approvals, revoke, update), `/chat/sessions/:id/thread` (state, events, edit), approvals extended (`kind`, `origin`, `sessionId` filter, `answer`) |
| MCP | `polpo_autonomy_get/update/simulate`, `polpo_autonomy_decisions`, `polpo_intents_list/get/revoke`, `polpo_thread_get/update`; widgets `approval-card`, `intent-card`, `connector-connect-card`, `thread-card` |
| Polpo chat | the same through the MCP bridge (`autonomy_*`, `intent_*`, `thread_*`) |
| Agent tools | `thread_update`, `intent_propose`, `intent_update`, `intent_list`; `connector_connect` renders a card |
| UI | Settings → Autonomia (instance/team), agent tab Autonomia (level table, rules, "always" grants, simulator), chat approval card + connector card + Contesto panel, Approvals page with kind/origin and deep link to the chat |
| SDK | client methods + React hooks (`useAutonomy`, `useIntents`, `useThreadState`), `thread:updated`, `intent:*`, `autonomy:decided` events |
| Mobile (polpo-mobile) | approval cards in chat, push actions with origin deep link, Contesto sheet |

## 10. Phases

1. **Thread state** — model, stores, events, `thread_update`, header in prompts, REST/MCP/SDK.
2. **Gate + policy + unified approvals** — effects table, `resolveAutonomy`, gate wrappers in the
   toolset and chat loop, extended `ApprovalRequest`, decisions log, migration of today's rules
   (no behaviour change), agent/instance configuration on every surface.
3. **Chat approval cards and resume** — card in the originating chat, resume after resolution,
   push/Telegram origin links; connector-connect card in chat and as MCP widget.
4. **Intents** — model, tools, composite/standing intents, gate integration; browser pre-submit
   check and irreversible-click net.
5. **Harness alignment, per-topic compaction, post-turn review, Contesto panel, mobile**.

### Phase 2 — what shipped

- **Policy** (`@polpo-ai/core/autonomy`): effects, the L0–L4 table, `resolveAutonomy`, validation.
  Configuration: `settings.autonomy` (`ceiling`, `untrustedCeiling`, `rules`, `teams.<team>`)
  and `agent.autonomy` (`level` — one or per context —, `ceiling`, `rules`, versioned with the
  agent). The built-in rules (`seedRules()`) keep today's behaviour; `CHAT_PREVIEW_TOOLS` is the
  single list of messages a chat previews (it replaces the two `SIDE_EFFECT_GATED_TOOLS` copies).
- **Gate** (`src/autonomy/gate.ts`): wraps every tool of `buildAgentToolset` /
  `buildUserTaskToolset` (task runs on every engine, CLI and harness chats through host tools) and
  runs before the executor in agent web chats and Polpo's chat (`src/autonomy/chat-gate.ts`).
  Task runs reach the server over the notification socket (`autonomy` wire, agent and task from the
  run record). `ask` creates an approval of kind `action` with origin and preview; a task run waits
  up to 10 minutes, then is told it is still waiting (calling again with the same arguments picks up
  the same request); a chat turn does not block. Answers: once, always (adds an `always-<id>` rule to
  the agent, `.polpo/autonomy/always.json`), edit (runs the person's arguments), no.
- **Own approval flows are not asked twice**: hosted MCP tools with `requiresApproval` (listed with
  `_meta["polpo/requiresApproval"]`), card payments (`browser_autofill`), chat message previews.
  A connector tool set to "ask" (`toolPolicy`) is now gated (it used to run).
- **Log**: `.polpo/autonomy/decisions.jsonl` (rotated at 8 MB), every decision that is not a plain
  `auto` read; `autonomy:decided` on the bus for notify, ask and deny.
- **Surfaces**: REST `/autonomy` (GET/PUT, `/simulate`, `/decisions`, `/agents/{name}` GET/PUT,
  `/agents/{name}/always/{id}` DELETE), approvals `kind` / `sessionId` filters and
  `answer` / `editedArgs` on approve; MCP `polpo_autonomy_get/update/simulate/decisions` and
  `polpo_approval_resolve` answers (Polpo's chat through the bridge, group `autonomy`); SDK
  `getAutonomy`, `setAutonomy`, `getAgentAutonomy`, `setAgentAutonomy`, `forgetAutonomyAlways`,
  `simulateAutonomy`, `getAutonomyDecisions`, React `useAutonomy`; UI Settings → Autonomy and the
  agent's Autonomy tab. The approval card in the chat, its MCP widget and mobile come with phase 3.
- Removed: the unused `needsApproval()`.

### Phase 3 — what shipped

- **Chat approval card**: an action asked in an agent or Polpo chat is an approval of kind `action`
  with `origin.sessionId`, `origin.toolCallId` and `context`. The web chat shows it as a card under
  the reply that asked (what, why, the fields) with Once / Always / Edit (JSON of the arguments) /
  No (with a note for the agent); the Approvals page shows where it was asked, with a link to the
  chat (`/chat?session=`) or the task.
- **The chat goes on by itself**: when a chat's action is answered, `approval:resolved` (now with
  `kind`, `answer`, `origin`) continues that chat with a short `[approval:<id>] …` message
  (`TurnScheduler.continueWith`, reason `approval`; carried over if a turn is running). The web chat
  shows it as a line ("Approved · gmail_send"), not as a user message. The agent calls the tool
  again with the same arguments: the gate finds the answer (same session, tool and arguments,
  answered in the last 30 minutes), runs it — with the person's edits — or refuses it, and marks it
  used (`.polpo/autonomy/consumed.json`). While waiting, calling again does not ask twice. Channel
  chats (Telegram, WhatsApp) and task runs pick the answer up on their next call.
- **Push and Telegram**: the push for an action asked in a chat carries `sessionId` and
  `chat/<sessionId>`; Telegram shows ✅ Once / ♾️ Always / ❌ No for an agent's action.
- **MCP Apps**: `polpo_approval_show` (the approval card: one request or what waits, answered from
  the card through `polpo_approval_resolve`) and `polpo_connector_connect_show` (one connector: a
  sign-in button with a fresh link, the dashboard page for tokens and apps, or that it works; it
  checks again after the sign-in). In the web chat a `connector_connect` result with a sign-in link
  is shown as a card with a Sign in button.
- **SDK**: `useApprovals(status, { sessionId, taskId, kind })`; `approve` takes `answer` and
  `editedArgs`.

### Phase 4 — what shipped

- **Model** (`@polpo-ai/core/intents`): `Intent`, `IntentScope`, `intentCovers()` (inside /
  deviated / outside), `classifyClick()`, `comparePreview()`. An irreversible call (publish, send,
  pay, delete) is covered only when the scope names it (its effect or the exact tool), and up to
  `maxIrreversible` when that is set. Stored in `.polpo/autonomy/intents.json` (`IntentService`,
  `src/autonomy/intents.ts`); expired ones close on load.
- **Agent tools** `intent_propose`, `intent_update`, `intent_list` in every toolset (task runs over
  the autonomy wire, op `intent`; agent web chats; CLI chats). A proposal starts `active` at once
  when the agent may already do every part of it alone and it is neither standing nor irreversible;
  otherwise it is an approval of kind `intent` (gate `autonomy-intent`) with the scope as preview
  fields and the steps in the payload. Approved → `active`; `edit` with `{ skip: [childId] }` leaves
  steps out (revoked). The chat that proposed it goes on with `[approval:<id>] Intent approved: …`.
- **Gate**: active intents of the thread (plus the agent's standing ones) become grants in
  `resolveAutonomy` (layer `intent`; irreversible calls get `hard` grants, which pass the hard
  rules); each covered call is counted. A call outside a live intent but in its family (same tools
  or effect) is a deviation: it asks (`intent-deviated:<id>`), and a deviating step stops alone.
- **Browser net**: `browser_click` / `browser_press` (Enter) carry a classifier: the target's label
  and the page URL are matched against buy/pay/offer/publish/send/delete patterns (Italian and
  English); a match gives the call its effect (spend, communicate, publish, delete) and domain, so
  it goes through the gate even at high levels. The approval shows the element and the page. When
  the call runs inside an intent with `scope.preview`, the page text and input values must show
  its title, price (compared as a number) and message text (compared by words: emoji and line
  breaks do not count; of several messages one is enough) or the click is refused with the
  difference. The classifier reads the page in the click's own browser context (same egress proxy):
  with another one the agent's Chrome would be relaunched and lose its pages.
- **Surfaces**: REST `/intents` (GET list with agent / status / sessionId / taskId, GET `/{id}`
  with steps, POST — written by a person, active at once —, PATCH progress / evidence / close,
  POST `/{id}/revoke`), event `intent:updated`; MCP `polpo_intents_list`, `polpo_intent_create`,
  `polpo_intent_update` (Polpo's chat through the bridge); SDK `getIntents`, `getIntent`,
  `createIntent`, `updateIntent`, `revokeIntent`, React `useIntents`; UI: the approval card shows an
  intent with "Choose steps", chat cards include intents, the agent's Autonomy tab lists its
  intents (revoke, write a standing one).

### Phase 5 — what shipped

- **Harness alignment** (§7): when an agent's harness engine sets no `permissionMode`, the
  built-ins' mode comes from its autonomy level for the run's context (after the ceilings):
  L0 `allow-reads`; L1–L2 `allow-edits`; L3–L4 `allow-edits` on Claude Code and OpenCode, which ask
  before other built-ins, and `allow-all` on Codex, which cannot ask (those levels run commands
  alone). What the runtime asks about is decided by Polpo's gate (`decideHarnessBuiltin`): the
  built-in's effect (`harnessBuiltinEffect`: Bash → execute, Edit/Write → write_local,
  Read/WebFetch → read) and the tool name in lowercase, so the agent's `bash` rules apply to Claude
  Code's `Bash`; auto/notify run, deny refuses with the reason, ask waits for the person in a task
  (the same command asked again reuses the request). A mode the agent sets is kept, and its
  requests are decided the same way. The run's context records `permissionMode: "autonomy"`; the
  dashboard's engine picker defaults to "From its autonomy". CLI engines are unchanged.
- **Harness plan mirrored**: a runtime's own todo list (Claude Code `TodoWrite`, OpenCode
  `todowrite`) becomes a note in the task's thread state ("Plan: ✓ a · → b · ○ c").
- **Per-topic compaction** (§8): a chat with a thread state asks the summary model for a `## Topics`
  section (one `### title [id]` per open topic); each part is saved as that topic's summary
  (`topic.update`, source `review`), and the header shows the current topic's "Where it stands", so
  coming back to a topic brings its summary back. Web chat and messaging channels
  (`threadTopicCompaction`).
- **Post-turn review** (§8): a chat turn (2nd user message on) that ends without `thread_update` gets
  a cheap model's look at the exchange (`reviewThreadTurn`: the compaction summary model, 600 tokens,
  30 s): a missed topic switch, the topic's summary, settled facts, and a goal only when none is set.
  Applied as `review` events, fire and forget. Off with `settings.threadReview: false` (REST
  settings, `polpo_config_update` `general`, shown under Configuration → Features).


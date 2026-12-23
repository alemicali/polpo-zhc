# Mobile push: deep links, badge, actions, APNs and Live Activities

The `expo-push` notification channel delivers notifications to the Polpo mobile app (one Expo push
token per device, registered with `POST /api/v1/expo-push/register-token`). Besides the title and
body, every push carries what the app needs to route and act on it. The payload is built by
`src/notifications/push-payload.ts`.

## What a push carries

| Field | What |
|---|---|
| `data.link` | The app path the push opens (the app prefixes `polpo://`), see below. Absent when the event has no target of its own. |
| `data.event`, `data.severity`, `data.ruleId`, `data.notificationId`, `data.timestamp` | As before. |
| `data.kind` | `approval` or `decision` when the push asks the person something. |
| `data.approvalId` | The approval request (`approval:requested`). |
| `data.group`, `data.node`, `data.suggested` | The mission run, the decision node and the model's suggestion (`decision:node`, waiting). |
| `data.choices` | `[{ key, label, recommended? }]`, in order: the options of an approval that asks to pick one, or a waiting node's branches. |
| `data.sourceData` | The event payload, for older app builds; dropped (null) above 2 KB so the push stays under the APNs 4 KB limit. |
| `categoryId` | The action buttons, see below. |
| `badge` | Items waiting for a person: pending approvals plus decision nodes waiting for a branch. Sent with every push. |
| `channelId` (Android) | `attention` for approvals and decisions, `default` for the rest. |

## Links

| Event | `data.link` |
|---|---|
| `approval:requested`, `approval:resolved`, `approval:rejected`, `approval:timeout`, `approval:withdrawn` | `approvals/<requestId>` |
| `approval:auto-blocked` | `task/<taskId>` (or `approvals/history`) |
| `decision:node` waiting | `approvals/<node>` (the approvals deck) |
| `decision:node` deciding / decided | `mission/<missionId or group>` |
| `decision:made` | `decisions` |
| `task:*`, `assessment:*`, `escalation:*`, `agent:*` with a task | `task/<taskId>` |
| `agent:*` without a task | `agent/<name>` |
| `mission:*`, `checkpoint:*`, `quality:*`, `playbook:run` | `mission/<missionId or group>` |
| `playbook:changed` | `playbook/<name>` |
| `sla:*` | `task/<id>` or `mission/<id>` |
| `schedule:triggered`, `schedule:completed`, `schedule:skipped` | `mission/<missionId>` |
| other `schedule:*` | `schedules` |
| `trigger:delivery`, `trigger:actions` | `triggers/<id>/delivery/<deliveryId>` |
| `trigger:changed` | `triggers/<id>` |
| `notification:*` (not the test), `action:*` | `notifications` |
| `benchmark:*` | `benchmarks` |
| `connector:*` | `connectors` |
| `data-source:changed` | `data/<sourceId>` |
| `data-view:changed` | `data` |
| `artifact:changed` | `artifacts/<artifactId>` |
| `room:*` | `rooms/<roomId>` |
| an agent's `send_notification` | its task, mission, or `chat` |

## Categories

The app registers these categories with the same ids. Choice buttons are positional: the body
lists the options as `A · label`, and button `choice-<i>` picks `data.choices[i]`.

| `categoryId` | When | Buttons |
|---|---|---|
| `approval` | a pending approval | Approve (Face ID / passcode on a locked phone), Reject (opens the app to write the feedback) |
| `approval-choice-2`, `approval-choice-3` | an approval whose agent asked to pick one of 2 or 3 options | A, B (, C) — approves with the note `Scelta: A «label»` — and Reject |
| `decision` | a decision node waiting, with a suggestion but more than 3 branches | Take the suggestion |
| `decision-2`, `decision-3` | a decision node waiting with 2 or 3 branches | A, B (, C) — the branch |

An approval with more than three options falls back to `approval` (its options still in
`data.choices`); a node with more than three branches and no suggestion has no buttons. Tapping the
notification always opens `data.link`.

The badge and the options come from the instance (`Orchestrator.pushHints`): the pending count,
and for `approval:requested` the options found in the approval's context
(`GET /api/v1/approvals/{id}/context`, `decision.kind = "choice"`). A waiting `decision:node`
event carries its `branches`.

## Trying it

With the app registered (it asks for permission on first launch) send a test to every registered
device:

```bash
curl -X POST "$POLPO_URL/api/v1/expo-push/test" -H "Authorization: Bearer $POLPO_API_KEY" \
  -H 'content-type: application/json' -d '{"title":"Polpo","body":"Hello"}'
```

`event` sends the test as that event, with the instance's badge and options, to try links and
buttons without waiting for one (a pending approval's id makes the buttons act on it):

```bash
curl -X POST "$POLPO_URL/api/v1/expo-push/test" -H "Authorization: Bearer $POLPO_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"title":"Approval needed","body":"Logo","event":"approval:requested","data":{"requestId":"<id>"}}'
```

For real ones, add a notification rule on `approval:requested` (and `decision:node`) that sends to
the `expo-push` channel, or list it in a gate's `notifyChannels`. Long-press the notification for
the buttons.

## Native iOS app: APNs

The native iOS app (bundle `zhc.polpo.ios`) receives its pushes straight from Apple, without Expo's
push service. The `expo-push` channel ("Mobile app") sends to both: the Expo app's devices through
Expo, the native app's devices through APNs. Rules and gates keep naming the same channel; without
APNs configured (or with no native device registered) the channel behaves exactly as before. With
both, it succeeds when either side delivered.

### Configuring APNs

APNs uses token-based auth: the team's `.p8` signing key (Apple Developer → Keys, with "Apple Push
Notifications service" enabled), its key id and the team id. One key works for every app of the
team. Set them in the server's environment:

| Variable | What | Default |
|---|---|---|
| `APNS_KEY_PATH` | Path of the `.p8` file (absolute, or relative to `.polpo/`). | — |
| `APNS_KEY` | The PEM itself, instead of a path (`\n` escapes accepted). | — |
| `APNS_KEY_ID` | The key's id (10 characters). | — |
| `APNS_TEAM_ID` | The Apple team id. | — |
| `APNS_BUNDLE_ID` | The native app's bundle id, the topic of its alerts. | `zhc.polpo.ios` |
| `APNS_EXPO_BUNDLE_ID` | The Expo app's bundle id, for its Live Activity tokens. | `zhc.polpo.sh` |

The same values can go in the configuration under `settings.apns` (`keyPath`, `keyId`, `teamId`,
`bundleId`, `expoBundleId`); the environment wins when both are set. The key file never goes in the
configuration or the repository: keep it next to the instance (e.g. a systemd `EnvironmentFile=`
pointing at a protected `apns.env`). `GET /api/v1/apns/status` says whether APNs is configured and
what is missing (`missing: ["APNS_KEY_ID", …]`), without ever returning the key.

The server signs an ES256 provider token (JWT, header `{ alg, kid }`, claims `{ iss: team, iat }`)
and reuses it for 50 minutes; it talks HTTP/2 to `api.push.apple.com`, or
`api.sandbox.push.apple.com` for tokens registered as `sandbox` (development builds).

### Devices

| Route | Body | What |
|---|---|---|
| `POST /api/v1/apns/register-token` | `{ token, environment: "sandbox" \| "production", deviceId, bundleId?, platform: "ios" }` | Stores the device token (hex). One token per install (`deviceId` + `bundleId`): a new token replaces the old one. |
| `POST /api/v1/apns/unregister-token` | `{ token }` | Removes it. |
| `GET /api/v1/apns/status` | — | `configured`, `missing`, bundle ids, key id / team id, device counts (per environment), Live Activity token counts. |
| `POST /api/v1/apns/test` | `{ token?, title?, body?, event?, data? }` | A test alert to every active device (or one token), with a per-device report (`sent`, `failed`, `removed`, `results`). `event` works as for the Expo test. |

Tokens live in the project's database (`apns_tokens`), or in `.polpo/apns-tokens.json` on file
storage. A token APNs calls dead (`410`, `BadDeviceToken`, `DeviceTokenNotForTopic`) is removed at
once; three other failures in a row disable it until the device registers again.

### What an APNs push carries

The same contract as the Expo push, mapped to APNs:

| APNs | From |
|---|---|
| `aps.alert { title, body }` | The notification's title and body (Markdown stripped; the lettered options of a choice appended; shortened to stay under 4 KB). |
| `aps.badge` | The pending count (`badge`). |
| `aps.sound` | `default`. |
| `aps.category` | `categoryId` (`approval`, `approval-choice-2/3`, `decision`, `decision-2/3`). |
| `aps.thread-id` | `approvals`, `decisions`, or the target (`task/<id>`, `mission/<id>`, …). |
| `aps.interruption-level` | `time-sensitive` for approvals and decisions, `active` otherwise. |
| `aps.mutable-content` | `1` (the app's notification service extension may enrich it). |
| top level | `link`, `event`, `kind`, `approvalId`, `group`, `node`, `suggested`, `choices`, `notificationId`, `severity`, `ruleId`, `timestamp`. No `sourceData`. |

Headers: `apns-push-type: alert`, `apns-topic: <bundle id>`, `apns-priority: 10`, `apns-expiration`
one day later.

### Live Activities

The app hands over Live Activity push tokens (the task it follows, see the mobile repository's
`docs/mobile-live-activities.md`):

```json
POST /api/v1/apns/live-activity
{ "deviceId": "…", "kind": "update", "activityId": "…", "taskId": "t_123", "token": "<hex>", "environment": "production" }
{ "deviceId": "…", "kind": "start", "token": "<hex>" }
```

`POST /api/v1/expo-push/live-activity` takes the same body for the Expo app (its tokens default to
`APNS_EXPO_BUNDLE_ID` and `production`); both use one store (`live_activity_tokens`, or
`.polpo/live-activity-tokens.json`). `kind: "update"` is required to carry `taskId`; a newer token
for the same `activityId` replaces the old one. `kind: "start"` keeps one push-to-start token per
device and app (stored for later: the server does not start activities by itself yet).

When a followed task changes, every token of that task gets a push on
`<bundle id>.push-type.liveactivity` with `apns-push-type: liveactivity`:

- `agent:activity` → `event: "update"`, priority 5, at most one per task every 15 seconds (the
  latest state wins), `stale-date` five minutes later;
- `task:transition` to another live status (review, paused…) → an update at once;
- the task ends (`done`, `failed`, `cancelled`) → `event: "end"` at priority 10 with the final state
  and `dismissal-date` 15 minutes later; the task's tokens are then dropped.

`content-state` is exactly the app's `ContentState`: `{ status, line, toolCalls, updatedAt, endedAt? }`
(`status`: `running | review | paused | done | failed`; `line`: the agent's last message, else its
last tool and file; times in seconds since 1970).

### Trying it

```bash
curl "$POLPO_URL/api/v1/apns/status" -H "Authorization: Bearer $POLPO_API_KEY"
curl -X POST "$POLPO_URL/api/v1/apns/test" -H "Authorization: Bearer $POLPO_API_KEY" \
  -H 'content-type: application/json' -d '{"title":"Polpo","body":"Hello from APNs"}'
```

The same on the other surfaces:

- **Dashboard**: Configuration → Channels → the Mobile app channel's sheet, section *Native iOS
  (APNs)*: configured or missing settings, bundle ids, key id and team id, devices by environment,
  Live Activity tokens, the Expo app's devices, and **Send test** with the per-device answer.
- **MCP**: `polpo_apns_status` (read) and `polpo_apns_test` (`polpo:messages`), text and structured;
  the card `polpo_apns_show` (an MCP App in Claude, ChatGPT…) with the status, **Send a test push**
  and Apple's answer per device (a test sent with `polpo_apns_test` renders in it too).
- **Polpo in chat**: `channel_apns_status` and `channel_apns_test` (group `channels`).
- **SDK**: `client.getApnsStatus()`, `testApns()`, `registerApnsToken()`, `unregisterApnsToken()`,
  `registerLiveActivityToken(req, "native" | "expo")`, `getExpoPushStatus()`; React `useApnsStatus()`.

## What's new for the apps

`GET /api/v1/changelog?limit=&since=YYYY-MM-DD` returns the entries of the web UI's Novità page,
newest first (`{ entries: [{ id, date, kind, title, summary, body, highlight?, cta? }], total }`).
The entries live in `src/changelog/entries.ts`, shared by the server and the UI
(`ui/src/lib/changelog.ts` re-exports them): add new entries there.

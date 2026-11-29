# Mobile push: deep links, badge and actions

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
| `approval:requested`, `approval:resolved`, `approval:rejected`, `approval:timeout` | `approvals/<requestId>` |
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

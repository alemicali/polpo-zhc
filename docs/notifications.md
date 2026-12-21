# Notification texts and their language

A notification rule (`settings.notifications.rules`) sends events to channels — mobile push, Telegram,
Slack, email, WhatsApp, webhooks. A rule without its own `template` uses the default texts: a title
and a short body written for someone glancing at a phone lock screen.

- **Who did what, on which thing, and how it went**: task titles, mission names and agent names —
  never ids, exit codes or status names. When the event carries only ids, the router looks the names
  up (the task's title and agent, the mission's name; an approval's task through its request).
- **An emoji for the outcome**: ✅ done, ❌ failed, ⏳ waiting, ❓ question, 🔔 approval needed,
  💸 budget, ⏰ deadline, 🔁 retry… Events without their own text keep the severity emoji (ℹ️ ⚠️ 🚨)
  with the event's label.
- **Short**: long task or mission names are cut with "…" (titles stay around 60 characters); bodies
  are one to three lines saying what happened and, when something is needed, what to do.

## Language

```json
{
  "settings": {
    "notifications": {
      "language": "it",
      "channels": { },
      "rules": [ ]
    }
  }
}
```

`settings.notifications.language` is `"it"` or `"en"` (default `"en"`; `"it-IT"` counts as `"it"`,
anything else falls back to English). Both languages are written as such, not translated word for
word. Where to change it:

- Dashboard: Settings → Rules → **Notification language**.
- REST: `PATCH /api/v1/config/settings` with `{ "notifications": { "language": "it" } }`
  (`null` restores English; channels and rules are not touched).
- MCP and Polpo's chat: `polpo_config_update` / `config_update` with `notification_language`;
  `polpo_config_get` returns it as `notificationLanguage`.

It applies at once to every rule without a template. A rule's own `template` (`{{field}}`
placeholders from the event) is sent as written, whatever the language.

## Examples

| Event | Italian | English |
| --- | --- | --- |
| `agent:finished` (ok) | ✅ pa ha finito «Controlla la stampante» — Ci ha messo 2 min. | ✅ pa finished “Controlla la stampante” — Took 2 min. |
| `agent:finished` (error) | ❌ w3d non è riuscito a finire «Rifai il logo» — Si è fermato con un errore dopo 30 s. Apri l'attività per i dettagli. | ❌ w3d could not finish “Rifai il logo” — It stopped with an error after 30 s. Open the task for details. |
| `task:transition` → done | ✅ «Controlla la stampante» completata — Fatta da pa. | ✅ “Controlla la stampante” done — Done by pa. |
| `task:transition` → assigned | 📋 «Controlla la stampante» assegnata a pa | 📋 “Controlla la stampante” assigned to pa |
| `mission:completed` | ❌ Missione «Lead Trapani» non riuscita — 2 attività completate, 1 non riuscita. | ❌ Mission “Lead Trapani” failed — 2 tasks done, 1 failed. |
| `approval:requested` | 🔔 Da approvare: «Scrivi la home» — Il controllo «Revisione testi» aspetta un tuo sì o no. | 🔔 Needs your approval: “Scrivi la home” — The “Revisione testi” check is waiting for your yes or no. |
| `task:question` | ❓ w3d ha una domanda su «Rifai il logo» — (the question) | ❓ w3d has a question about “Rifai il logo” — (the question) |
| `mission:budget-exceeded` | 💸 «Lead Trapani» ha finito il budget — Spesi $12,30 su $10,00. … | 💸 “Lead Trapani” is over budget — Spent $12.30 of $10.00. … |

The texts live in `src/notifications/templates.ts` (`defaultTitle`, `defaultBody`).

## Browser notifications (built in)

What waits for a person reaches every browser that turned notifications on, with no channel or rule
to set up: an approval (`approval:requested`), a mission's decision node waiting for a branch
(`decision:node`, status `awaiting`), an agent's question (`task:question`), an escalation to a
person (`escalation:human`), a request to take over a computer (`computer:takeover`, `requested` or
`parked`) and a coding chat waiting for an approval (`coding:chat`). The dashboard offers to turn
them on (a bar at the top, and Notifications → Browser notifications, with **Send a test**); they use
Web Push (the same subscriptions as a Push channel: HTTPS and a browser with Web Push).

A click opens the page where the person acts: the chat an approval was asked in
(`/chat?session=<id>`), else the approval (`/approvals?request=<id>`); the task, the mission, the
computer. An open dashboard moves there without reloading (the service worker posts
`polpo:navigate`); otherwise a new tab opens. Each thing is its own notification (two approvals are
two notifications). An action approval is told by its preview ("Atlas chiede: …"), in the
notifications' language.

`settings.browserNotifications`: `{ "enabled": false }` turns them off; `"events": [...]` replaces
the list. When a rule already sends an event to a configured Push channel, the built-in send is
skipped. Sent ones are in the notification history as channel `browser`. API: `GET /push/status`
(`builtin`), `POST /push/test`; MCP `polpo_channels_list` (`browser`) and `polpo_channel_test` with
name `browser`; SDK `getWebPushStatus` / `sendWebPushTest`.

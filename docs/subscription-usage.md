# Subscription usage

How much of each **subscription plan** is used, and what Polpo does about it. The limits of a plan
belong to the **account** (a Claude Code sign-in, a ChatGPT sign-in), so the usage lives there:
engine profiles and agents show the usage of the account they run on.

## Accounts

| Account | Key | Where it lives |
|---|---|---|
| A Claude Code or Codex **CLI account** (`settings.harnesses.cli.accounts`) | `cli:<account id>` (e.g. `cli:claude-max-01`) | its computer and config directory |
| A **ChatGPT plan** Codex runs on (a `chatgpt-subscription` gateway) | `gateway:<gateway id>` (e.g. `gateway:chatgpt-nina`) | the Codex sign-in in the agents' computers |

## Reading

Polpo reads only what the official programs print; it never reads a credential file.

- **Claude Code**: `claude -p /usage --output-format json`, with the account's `CLAUDE_CONFIG_DIR` on
  its computer. It is a local command (no model call, no tokens). It gives the session window (5
  hours), the week (all models), the week per model (e.g. Fable), each with its reset time, and when
  the sign-in expires.
- **Codex**: its app server, `account/rateLimits/read` (no model call): the windows (5 hours / week),
  the plan (`pro`…), and the free full resets still available. For a ChatGPT plan it runs with an
  agent's Codex sign-in, on a computer where that sign-in already lives (the latest runs through the
  gateway); if Codex refreshes the sign-in meanwhile, the fresher one is written back to the vault.
- **Runs report it for free**: Claude Code's stream-json `rate_limit_event` and Codex's
  `account/rateLimits/updated` notification, during the CLI engine's runs. The Codex harness (AI SDK)
  does not surface these notifications yet: its accounts are read with `account/rateLimits/read`.

A computer that is not running is **not woken up** to read: the last usage known is kept, with the
error ("computer … is not running").

### When

- on demand (dashboard "Read again", REST, MCP, the chat);
- before a task's run on the account, when what is known is older than 10 minutes and the account
  has rules that act (pause, switch profile);
- every 15 minutes, **only** for accounts with running or queued tasks (idle accounts are never read
  on a schedule);
- at a paused task's automatic resume (its check);
- whenever a run reports it.

Stored in `.polpo/subscription-usage.json` (percents, reset times, plan names; no secret).

## Rules

`settings.subscriptionUsage.accounts["<key>"].rules`, a list of:

```json
{ "threshold": 95, "window": "week", "action": "pause-new", "autoResume": true }
```

- `threshold`: used percent, 1–100.
- `window`: `any` (default), `five_hour`, `week`, `week:<model>` (e.g. `week:fable`), `window:<minutes>`.
- `action`:
  - `notify`: a notification only;
  - `continue`: nothing (says explicitly "past this point it is fine");
  - `pause-new`: new tasks on the account are paused before their run (running ones finish);
  - `switch-profile` (+ `profileId`): new tasks run on that engine profile instead;
  - `pause-running`: the account's running tasks are paused too (their run is stopped and continued
    on resume, as a person's pause does);
  - `use-reset-credit` (Codex / ChatGPT plans only, opt-in): spend one of the plan's free reset
    credits (see below), once per window cycle and at most once an hour; before a run it is done
    first and the other rules then decide on what Codex reports after it. Without a credit left
    (`noCredit`) nothing is spent and the other rules decide (e.g. a `pause-new` at a lower threshold,
    or just the notification).
- `autoResume` (pause actions): the paused tasks resume by themselves at the window's reset, once the
  usage is read again and is under the threshold.

**Nothing is automatic by default.** Without rules of its own an account only notifies, at 85% and
100%. Before each run the matching rule with the **highest threshold** decides (at the same threshold,
the most severe action). Each rule fires (event and notification) **once per window cycle**.

Events: `usage:updated` (read or reported), `usage:threshold` (a rule reached),
`usage:reset-credit` (a reset credit spent, or the attempt's outcome) and
`usage:reset-credit-expiring`. Without notification rules of their own on each event, the instance's
channels get a notification.

## Reset credits (Codex / ChatGPT plans)

ChatGPT plans grant free **reset credits**: each one resets the plan's limit windows at once. Claude
Code plans have none.

- **Check**: every read (`account/rateLimits/read`) lists them — id, status, when each was granted and
  when it **expires** unused — and the account shows how many are available (Usage tab, MCP card,
  `GET /subscription-usage`). "Read again" refreshes them.
- **Use**: Codex's `account/rateLimitResetCredit/consume { creditId?, idempotencyKey }`, run where the
  sign-in lives (as the read: the agent's computer for a ChatGPT gateway, never woken up; a CLI
  account's computer), then the limits are read again. Only when a person asks — it cannot be undone,
  so REST / MCP / chat need `confirm: true` and the dashboard asks first — or when an opt-in
  `use-reset-credit` rule is reached. Default credit: the soonest to expire. Outcomes: `reset`,
  `nothingToReset` (no window needed it: nothing spent), `noCredit`, `alreadyRedeemed`.
- **Never two credits for one attempt**: the idempotency key is kept until Codex answers; an attempt
  with no answer (network, computer gone) is retried with the same key (`retried: true`).
- **Expiry notice**: an unused credit is announced `creditExpiryNoticeDays` before it expires
  (`settings.subscriptionUsage.accounts["<key>"].creditExpiryNoticeDays`, default 3, 0 never), once
  per credit, checked with the 15-minute busy refresh on what is known (no extra read).

## Automatic resume (core)

Any paused task can resume by itself at a time: `pause.autoResume = { at, check?, setBy }`. Polpo
keeps **one timer**, set to the earliest due task, recomputed when a task is paused or resumed — never
a polling loop. At the time:

- the task is skipped if it is no longer paused (resumed by hand, deleted);
- with a check (a usage pause): the account's usage is read again; still at or over the threshold →
  moved to the next reset (never sooner than a minute); under it → resumed by Polpo with a message;
- without a check: resumed.

A resumed task continues the paused run (or its next phase), as a person's resume does.

## Surfaces

- **REST**: `GET /subscription-usage`, `GET /subscription-usage/{account}`,
  `POST /subscription-usage/{account}/refresh`, `PUT /subscription-usage/{account}/rules`
  `{ rules?: [...] | null, creditExpiryNoticeDays?: number | null }`,
  `POST /subscription-usage/{account}/reset-credit { confirm: true, creditId? }`,
  `POST /subscription-usage/refresh-busy`; `PUT /tasks/{id}/auto-resume { at | null }`.
- **MCP**: `polpo_usage_list`, `polpo_usage_refresh`, `polpo_usage_rules_set`, `polpo_usage_reset_credit_use`
  (confirm: true), `polpo_task_auto_resume`, and the card `polpo_usage_show` (bars per window, resets,
  reset credits and their expiry, rules; Read again).
- **Polpo's chat**: `usage_list`, `usage_refresh`, `usage_rules_set`, `usage_reset_credit_use`,
  `task_auto_resume` (group "engines").
- **SDK**: `getSubscriptionUsage`, `getSubscriptionUsageAccount`, `refreshSubscriptionUsage`,
  `setSubscriptionUsageRules`, `spendSubscriptionResetCredit`, `setTaskAutoResume`; React
  `useSubscriptionUsage()` (with `spendResetCredit`), `useTaskAutoResume()`.
- **Dashboard**: Settings → Engines → **Usage** (bars, "read X ago", Read again, rules editor; Codex
  plans: reset credits with their expiry, "Use a reset credit" behind a confirmation, the notice days); a
  profile on a plan shows its account's highest window as a chip (coloured only from 85%); the
  agent's Engine card has the account's line; a paused task shows the account, the window and its
  automatic resume (set or clear).

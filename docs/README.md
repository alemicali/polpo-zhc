# Polpo Documentation

Documentation has moved to [docs.polpo.sh](https://docs.polpo.sh).

Self-host and Docker deployment notes live in [deployment.md](deployment.md).

The deterministic loops agent contract is documented in [loops.md](loops.md).

Connectors (Polpo as an MCP client: Linear, Notion, Gmail, custom servers) are documented in [connectors.md](connectors.md).

Hosted MCP servers — MCP servers Polpo builds (from an API, a description or a template such as Printful) and serves itself, each becoming a connector; HTTP and sandboxed code tools, vault-referenced credentials, tests, versions and deploys, private or public exposure — are documented in [custom-mcp-servers.md](custom-mcp-servers.md).

Storage volumes in Files — buckets mounted on this server or browsed directly with rclone remote commands when it cannot mount (NoNewPrivileges, no `/dev/fuse`), the Browse setting, caches, limits and errors — are documented in [storage.md](storage.md).

Task outputs on a bucket — off by default, enabled for the instance or only for some agents, missions or tasks (the cascade instance → agent → mission → task): finished tasks' output files moved to a bucket of the storage registry (streamed, verified, indexed, then deleted locally; failures kept on disk and retried), every run's inputs restored first, read through the same paths (`/files/read` streams them or redirects to a signed URL), the explicit migration of existing outputs (dry run, progress, resumable) and how Cloud Sync relates — is documented in [outputs-storage.md](outputs-storage.md).

Instance backup — the project folder and `.polpo` with restic, Postgres with WAL-G point-in-time recovery (or pg_dump) on an R2, OVH or S3 bucket, `settings.backup` with vault references only, the postgresql.conf lines (`archive_command = 'polpo backup wal-push %p -d <dir>'`), alerts, verify and the restore procedures (`polpo backup restore-files`, `restore-db`) — is documented in [backup.md](backup.md).

Computers (a persistent machine per agent) are documented in [computers.md](computers.md); computer images (ready-made, versioned machine images built on Daytona v2, Daytona v0 and E2B, so agents do not reinstall the same tools) in [computer-images.md](computer-images.md); running sandboxes and computers on Daytona's new service (Linux VMs) in [daytona-v2.md](daytona-v2.md); watching a computer's desktop live, the headed browser (`browserHeaded`), taking control for a login / 2FA / CAPTCHA (`request_computer_takeover`) and `CDP_URL` in [computer-live-view.md](computer-live-view.md).

The dashboard's look (instance default, per-browser customization, design tokens, the no-flash boot) is documented in [appearance.md](appearance.md); the MCP connector and its tools, every Configuration section included, in [mcp.md](mcp.md).

Paging, tails and ETags in the REST API — opaque cursor pages on the list endpoints (`limit` / `cursor`), chat messages by window (`limit` / `before`), incremental task activity and log reads (`tail` / `after`), the memory overview, slim teams, task counts per status, and `ETag` / `If-None-Match` → 304 on the main reads — are documented in [api-pagination.md](api-pagination.md).

The global search (⌘K in the dashboard, `GET /api/v1/search`, `polpo_search`) — what it finds, how it ranks, the full-text index on chat messages — is documented in [search.md](search.md).

Decisions — `decide()`: typed judgments with probabilities (yes/no, choice, score, rank) from a decision model through Vercel AI Gateway and the shared gateway resolver, the decision log, mission and playbook decision nodes, the agents' `decide` tool and the suites' decision scorer — are documented in [decisions.md](decisions.md).

Media — image generation and editing as a primitive (`generateImage` / `editImage`) through Vercel AI Gateway and the shared gateway resolver, every image an asset with its provenance in the media log, the agents' `image_generate` / `image_edit` / `image_analyze`, mission and playbook image nodes — is documented in [media.md](media.md).

Costs — where the money goes: totals per period with a daily trend, breakdowns by agent, mission, mission group (cost per lead / site), playbook, phase, engine, model and computer, subscriptions (estimated list price, not billed) and compute estimates apart, external costs agents report (`report_cost`), monthly and mission budgets with threshold alerts — are documented in [costs.md](costs.md).

Subscription usage — how much of each Claude Code / ChatGPT plan account is used (5 hours, week, week per model, read with the official programs and reported by runs), the rules per account (notify, pause new tasks, switch profile, pause running tasks; nothing by default but alerts at 85% and 100%) and the automatic resume of paused tasks at their natural deadline — is documented in [subscription-usage.md](subscription-usage.md).

Triggers — public endpoints (`POST /hooks/{id}`) that receive form submissions and webhooks: secret / HMAC / IP authentication, a versioned contract, filter, dedupe, rate limit, mapping, the delivery log and test tools, and the Tailscale Funnel path — are documented in [triggers.md](triggers.md). Actions on deliveries arrive later with the action engine.

Voice calls from the chat — talk with an agent live from the dashboard (ElevenLabs speech recognition and voice in the browser with single-use tokens, the turns run here in the same conversation; per-agent `voiceCall`) — are documented in [chat-voice.md](chat-voice.md).

Agent endpoints — a public API for one agent (`POST /a/{id}/runs`) that answers in its users' context (their memory and conversations, user-safe tools only), as a chat turn or as a task on a fresh remote machine: server keys and user tokens, budgets and limits, input/output JSON Schemas, runs watched live as snapshot + JSON Patch, user erasure — are documented in [agent-endpoints.md](agent-endpoints.md).

The official WhatsApp Business channel (Meta Cloud API: setup, the 24-hour window, templates, approvals, the Funnel command, retention) is documented in [whatsapp-business.md](whatsapp-business.md).

Slack (an app over Socket Mode: DMs, mentions and threads as conversations with Polpo or an agent, files, buttons, `/polpo`; no public URL needed) is documented in [slack.md](slack.md).

Native push to the Polpo mobile app (`expo-push`): the deep link every push carries, the app-icon badge, Android channels and the actionable categories (approve / reject an approval or pick a decision's branch from the lock screen) are documented in [mobile-push.md](mobile-push.md); the same file covers the native iOS app over APNs (`APNS_KEY_PATH`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `/api/v1/apns/*`), its task Live Activity pushes and `GET /api/v1/changelog`.

The default notification texts (who did what, on which thing, and how it went; an emoji for the outcome) and their language (`settings.notifications.language`: `it` or `en`) are documented in [notifications.md](notifications.md).

Agents posting to notification channels (`send_notification`: Slack as the Polpo bot, Telegram, email, webhook, push), restricted per agent to the channels and targets its owner allows (`notifyChannels`, `notifyRateLimit`), on every engine, are documented in [agent-notifications.md](agent-notifications.md).

Agents creating their own logins with a password Polpo generates and the model never sees (`vault_create_login`, `browser_fill` from the vault), and the provenance of vault entries (who created each, when, rotations), are documented in [agent-vault-logins.md](agent-vault-logins.md).

Payment cards and addresses in the vault (types `card` and `address`), `browser_autofill` (checkout and invoicing forms, Italian fields included), approvals for card payments with a per-card automatic limit, the spending log and card masking are documented in [agent-vault-cards.md](agent-vault-cards.md).

Communication lines between agents — who may talk to whom (`talksTo`: org chart, a list, anyone, nobody), how `ask_agent`, `message_agent`, `escalate` and rooms enforce them, and agents working a task talking to other agents — are documented in [agent-lines.md](agent-lines.md).

Agent versions — drafts, semver versions, deploying to production, rollback, the deploy history with diffs, pinning a task or chat to a version (`writer@1.2.0`) and the API compatibility setting — are documented in [agent-versions.md](agent-versions.md).

Agent suites — tests and evals of an agent with tool mocks and scripted models, datasets, assertions, runs against a version with a trace per case, and the per-engine mock support —, benchmarks (suites × variants × repetitions: leaderboard, Pareto front, case × variant matrix, side by side) and the Playground (chat with several variants at once) are documented in [agent-suites.md](agent-suites.md).

Pausing a single task (status `paused`: a running one's run stops and continues on resume; who, why and when are recorded; REST, MCP, chat, SDK, dashboard) is documented in [tasks.md](tasks.md#pausing-a-task).

Agent harnesses (Claude Code and Codex as an agent's engine, inside its computer) are documented in [harnesses.md](harnesses.md).

External agents — agents whose tasks Polpo does not run: an outside worker (a Claude Code subagent, a script, a person) claims, heartbeats, completes or releases them through `/api/v1/external` with a `polpo:external` key, and each completion is recorded as the task's run (tokens, actual cost, pay-as-you-go equivalent) — are documented in [external-agents.md](external-agents.md).

Autonomy — effects, L0–L4 levels and their cascade (instance → team → agent → skill → thread → intent → action), unified approvals that resume the chat that asked, intents and the per-thread state (goal, topics, facts) — is specified in [autonomy.md](autonomy.md).

Skills — the Agent Skills format, uploading `.skill` / `.zip` bundles (validation, limits, conflicts), browsing a skill's files, and how agents read bundled references and run scripts — are documented in [skills.md](skills.md).

What a mission costs (every run of its tasks, by agent and engine) and its optional budget, which pauses it when spent, are documented in [missions.md](missions.md).

How a task receives the results of the tasks it depends on (in its prompt, and with `task_result`), and how checkpoints pause a mission, are in [missions.md](missions.md#results-between-tasks).

Mission names (unique, renaming a mission and its tasks following) and the playbook `missionName` template are in [missions.md](missions.md#mission-names).

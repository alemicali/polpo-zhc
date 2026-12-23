/**
 * Canonical catalog of lifecycle hook events.
 *
 * SSOT (single source of truth) for the set of events the orchestrator emits
 * through PolpoEventMap AND that the notification router subscribes to.
 *
 * This module is **pure data** — no imports, no runtime dependencies.
 * It is safe to import from the browser (UI bundler will tree-shake nothing,
 * but there is no Node-only code to drag along).
 *
 * Exhaustive over PolpoEventMap (packages/core/src/events.ts): adding an event there without
 * an entry here fails to compile. The only import is a type, erased at build time.
 */

import type { PolpoEvent } from "./events.js";

export type HookEventCategory =
  | "task"
  | "agent"
  | "mission"
  | "assessment"
  | "schedule"
  | "approval"
  | "sla"
  | "checkpoint"
  | "delay"
  | "quality"
  | "escalation"
  | "deadlock"
  | "watcher"
  | "notification"
  | "orchestrator"
  | "peer"
  | "session"
  | "config"
  | "file"
  | "action"
  | "room"
  | "background"
  | "registry";

export interface HookEventDef {
  /** Concrete event name (e.g. "task:transition"). */
  name: string;
  /** Short human label (e.g. "Task transition"). */
  label: string;
  /** One-line description of when it fires. */
  description: string;
  /** Category for grouping in the UI. */
  category: HookEventCategory;
  /** Top-level keys available on the event payload (for {{placeholder}} hints). */
  placeholders: string[];
}

/**
 * Canonical catalog: one entry per event of PolpoEventMap (packages/core/src/events.ts). The
 * mapped type makes the compiler reject a missing or unknown event, so the SSE stream, the
 * notification router and the UI all read the same, complete list.
 */
const EVENT_CATALOG: { [K in PolpoEvent]: Omit<HookEventDef, "name"> } = {
  // ── Task lifecycle ──────────────────────────────────────────────
  "task:created": { label: "Task created", description: "A new task was created.", category: "task", placeholders: ["task"] },
  "task:transition": { label: "Task transition", description: "A task moved between statuses (pending → in_progress → done, etc).", category: "task", placeholders: ["taskId", "from", "to", "task"] },
  "task:updated": { label: "Task updated", description: "A task field was modified (description, assignTo, expectations, result, outcomes...).", category: "task", placeholders: ["taskId", "task", "fields", "source", "by"] },
  "task:removed": { label: "Task removed", description: "A task was deleted from the registry.", category: "task", placeholders: ["taskId"] },
  "task:retry": { label: "Task retry", description: "A task is being retried after assessment failure.", category: "task", placeholders: ["taskId", "attempt", "maxRetries"] },
  "task:fix": { label: "Task fix attempt", description: "A task entered the targeted fix phase (does not burn a retry).", category: "task", placeholders: ["taskId", "attempt", "maxFix"] },
  "task:maxRetries": { label: "Task exhausted retries", description: "A task hit maxRetries and entered terminal failure.", category: "task", placeholders: ["taskId"] },
  "task:question": { label: "Task asked a question", description: "An agent emitted a clarifying question instead of producing work.", category: "task", placeholders: ["taskId", "question"] },
  "task:answered": { label: "Task question answered", description: "An LLM (or human) answered an agent's clarifying question.", category: "task", placeholders: ["taskId", "question", "answer"] },
  "task:timeout": { label: "Task timed out", description: "Agent runtime exceeded the task timeout and was killed.", category: "task", placeholders: ["taskId", "elapsed", "timeout"] },
  "task:recovered": { label: "Task recovered", description: "A task was recovered after a server restart.", category: "task", placeholders: ["taskId", "title", "previousStatus"] },

  // ── Agent lifecycle ────────────────────────────────────────────
  "agent:spawned": { label: "Agent spawned", description: "An agent process was launched for a task.", category: "agent", placeholders: ["taskId", "agentName", "taskTitle"] },
  "agent:finished": { label: "Agent finished", description: "An agent process exited (regardless of success).", category: "agent", placeholders: ["taskId", "agentName", "exitCode", "duration", "sessionId"] },
  "agent:activity": { label: "Agent activity", description: "An agent reported a tool call or file change in flight.", category: "agent", placeholders: ["taskId", "agentName", "tool", "file", "summary"] },
  "agent:stale": { label: "Agent stale", description: "An agent has been idle past the stale threshold (warning or kill).", category: "agent", placeholders: ["taskId", "agentName", "idleMs", "action"] },

  // ── Assessment ─────────────────────────────────────────────────
  "assessment:started": { label: "Assessment started", description: "The review pipeline started for a finished task.", category: "assessment", placeholders: ["taskId"] },
  "assessment:progress": { label: "Assessment progress", description: "Streaming progress update from the review pipeline.", category: "assessment", placeholders: ["taskId", "message"] },
  "assessment:complete": { label: "Assessment complete", description: "Review pipeline finished — pass/fail and per-dimension scores.", category: "assessment", placeholders: ["taskId", "passed", "scores", "globalScore", "message"] },
  "assessment:corrected": { label: "Assessment corrected", description: "Auto-correction adjusted estimated expectations after first pass.", category: "assessment", placeholders: ["taskId", "corrections"] },

  // ── Orchestrator ───────────────────────────────────────────────
  "orchestrator:started": { label: "Orchestrator started", description: "The supervisor loop booted with this project.", category: "orchestrator", placeholders: ["project", "agents"] },
  "orchestrator:tick": { label: "Orchestrator tick", description: "A scheduler tick — counts of pending/running/done/failed/cancelled/queued.", category: "orchestrator", placeholders: ["pending", "running", "done", "failed", "cancelled", "queued"] },
  "orchestrator:deadlock": { label: "Orchestrator deadlock", description: "Nothing is ready but work remains — deadlock resolver engaged.", category: "orchestrator", placeholders: ["taskIds"] },
  "orchestrator:shutdown": { label: "Orchestrator shutdown", description: "Supervisor is shutting down cleanly.", category: "orchestrator", placeholders: [] },

  // ── Deadlock resolution ────────────────────────────────────────
  "deadlock:detected": { label: "Deadlock detected", description: "A set of tasks is deadlocked (transitive failed deps).", category: "deadlock", placeholders: ["taskIds", "resolvableCount"] },
  "deadlock:resolving": { label: "Deadlock resolving", description: "Resolver is attempting to unblock a specific task.", category: "deadlock", placeholders: ["taskId", "failedDepId"] },
  "deadlock:resolved": { label: "Deadlock resolved", description: "Resolver succeeded — task was absorbed or retried.", category: "deadlock", placeholders: ["taskId", "failedDepId", "action", "reason"] },
  "deadlock:unresolvable": { label: "Deadlock unresolvable", description: "Resolver gave up — task remains blocked.", category: "deadlock", placeholders: ["taskId", "reason"] },

  // ── Missions ──────────────────────────────────────────────────
  "mission:saved": { label: "Mission saved", description: "A mission definition was created or modified.", category: "mission", placeholders: ["missionId", "name", "status"] },
  "mission:executed": { label: "Mission executed", description: "A mission was kicked off — tasks queued.", category: "mission", placeholders: ["missionId", "group", "taskCount"] },
  "mission:completed": { label: "Mission completed", description: "All tasks in a mission reached a terminal state.", category: "mission", placeholders: ["missionId", "group", "allPassed", "report"] },
  "mission:resumed": { label: "Mission resumed", description: "A paused or failed mission was resumed.", category: "mission", placeholders: ["missionId", "name", "retried", "pending"] },
  "mission:deleted": { label: "Mission deleted", description: "A mission and its tasks were removed.", category: "mission", placeholders: ["missionId", "deletedTasks"] },
  "mission:budget-exceeded": { label: "Mission over budget", description: "A mission spent its budget: no new task starts and it is paused until the budget is raised or cleared.", category: "mission", placeholders: ["missionId", "name", "spentUsd", "budgetUsd", "reason"] },
  "mission:budget-resumed": { label: "Mission budget raised", description: "The budget of a mission paused by it was raised or cleared: the mission goes on.", category: "mission", placeholders: ["missionId", "name", "spentUsd", "budgetUsd"] },

  // ── Chat sessions ─────────────────────────────────────────────
  "session:created": { label: "Chat session created", description: "A new chat session was opened.", category: "session", placeholders: ["sessionId", "title"] },
  "session:updated": { label: "Chat session updated", description: "A chat session title or star status changed.", category: "session", placeholders: ["sessionId", "title", "starred"] },
  "session:deleted": { label: "Chat session deleted", description: "A chat session was removed.", category: "session", placeholders: ["sessionId"] },
  "message:added": { label: "Chat message added", description: "A new message was appended to a chat session.", category: "session", placeholders: ["sessionId", "messageId", "role"] },

  // ── Approval gates ────────────────────────────────────────────
  "approval:requested": { label: "Approval requested", description: "A gate matched and is waiting for human approval.", category: "approval", placeholders: ["requestId", "gateId", "gateName", "taskId", "missionId"] },
  "approval:resolved": { label: "Approval resolved", description: "An approval was granted or rejected.", category: "approval", placeholders: ["requestId", "status", "resolvedBy"] },
  "approval:withdrawn": { label: "Approval withdrawn", description: "A request nobody has to answer any more: a newer version took its place, or what it was for is over.", category: "approval", placeholders: ["requestId", "reason", "replacedBy"] },
  "approval:timeout": { label: "Approval timed out", description: "An approval request hit its timeout and applied the timeout action.", category: "approval", placeholders: ["requestId", "action"] },

  // ── Escalation ────────────────────────────────────────────────
  "escalation:triggered": { label: "Escalation triggered", description: "An escalation level handler engaged for a task.", category: "escalation", placeholders: ["taskId", "level", "handler", "target"] },
  "escalation:resolved": { label: "Escalation resolved", description: "An escalation was resolved at a particular level.", category: "escalation", placeholders: ["taskId", "level", "action"] },
  "escalation:human": { label: "Escalation → human", description: "Escalation pipeline reached the human-in-the-loop level.", category: "escalation", placeholders: ["taskId", "message", "channels"] },

  // ── SLA ───────────────────────────────────────────────────────
  "sla:warning": { label: "SLA warning", description: "A task or mission crossed its SLA warning threshold.", category: "sla", placeholders: ["entityId", "entityType", "deadline", "elapsed", "remaining", "percentUsed"] },
  "sla:violated": { label: "SLA violated", description: "A task or mission missed its SLA deadline.", category: "sla", placeholders: ["entityId", "entityType", "deadline", "overdueMs"] },
  "sla:met": { label: "SLA met", description: "A task or mission finished within the SLA deadline.", category: "sla", placeholders: ["entityId", "entityType", "deadline", "marginMs"] },

  // ── Quality gates ─────────────────────────────────────────────
  "quality:gate:passed": { label: "Quality gate passed", description: "A mission quality gate evaluated and passed.", category: "quality", placeholders: ["missionId", "gateName", "avgScore"] },
  "quality:gate:failed": { label: "Quality gate failed", description: "A mission quality gate evaluated and failed.", category: "quality", placeholders: ["missionId", "gateName", "avgScore", "reason"] },
  "quality:threshold:failed": { label: "Quality threshold failed", description: "A mission's average score fell under the configured threshold.", category: "quality", placeholders: ["missionId", "avgScore", "threshold"] },

  // ── Checkpoints ───────────────────────────────────────────────
  "checkpoint:reached": { label: "Checkpoint reached", description: "A mission checkpoint triggered — waiting for resume.", category: "checkpoint", placeholders: ["missionId", "group", "checkpointName", "message", "afterTasks", "blocksTasks", "reachedAt"] },
  "checkpoint:resumed": { label: "Checkpoint resumed", description: "A checkpoint was resumed and blocked tasks were released.", category: "checkpoint", placeholders: ["missionId", "group", "checkpointName"] },

  // ── Scheduling ────────────────────────────────────────────────
  "schedule:triggered": { label: "Schedule triggered", description: "A cron or ISO schedule fired and is invoking its mission.", category: "schedule", placeholders: ["scheduleId", "missionId", "expression"] },
  "schedule:created": { label: "Schedule created", description: "A new schedule entry was registered.", category: "schedule", placeholders: ["scheduleId", "missionId", "nextRunAt"] },
  "schedule:completed": { label: "Schedule completed", description: "A one-shot schedule finished and was disabled.", category: "schedule", placeholders: ["scheduleId", "missionId"] },
  "schedule:expired": { label: "Schedule expired", description: "A recurring schedule passed its endDate and was disabled.", category: "schedule", placeholders: ["scheduleId", "missionId", "endDate"] },

  // ── Notifications ─────────────────────────────────────────────
  "notification:sent": { label: "Notification sent", description: "The router successfully delivered a notification.", category: "notification", placeholders: ["ruleId", "channel", "event"] },
  "notification:failed": { label: "Notification failed", description: "A notification delivery attempt failed.", category: "notification", placeholders: ["ruleId", "channel", "error"] },

  // ── Task watchers ─────────────────────────────────────────────
  "watcher:created": { label: "Watcher created", description: "A task watcher was registered.", category: "watcher", placeholders: ["watcherId", "taskId", "targetStatus"] },
  "watcher:fired": { label: "Watcher fired", description: "A task reached the watched status and the watcher action ran.", category: "watcher", placeholders: ["watcherId", "taskId", "targetStatus", "actionType"] },
  "watcher:removed": { label: "Watcher removed", description: "A task watcher was removed.", category: "watcher", placeholders: ["watcherId"] },

  // ── Notification rule actions ─────────────────────────────────
  "action:triggered": { label: "Action triggered", description: "A notification rule action (create_task/run_script/...) executed.", category: "action", placeholders: ["ruleId", "actionType", "result", "error"] },

  // ── Added: every other event the bus carries ─────────────────
  "task:direction": { label: "Task direction", description: "A direction (steering message) was queued or changed for a running task.", category: "task", placeholders: ["taskId", "action", "direction"] },
  "task:retry:blocked": { label: "Retry blocked", description: "Automatic retry/fix was blocked because the task has side effects.", category: "task", placeholders: ["taskId", "reason"] },
  "task:rate-limited": { label: "Rate limited", description: "The model provider rate limited a run: the task runs again after a delay, without counting a retry.", category: "task", placeholders: ["taskId", "provider", "attempt", "maxAttempts", "delayMs", "retryAt"] },
  "task:queued": { label: "Task queued", description: "A ready task waits for a free slot: its agent is at its maxConcurrency, its computer at its maxConcurrentRuns, or the instance at its limit (queue null: it no longer waits).", category: "task", placeholders: ["taskId", "queue"] },
  "agent:created": { label: "Agent created", description: "An agent was added.", category: "agent", placeholders: ["agentName", "teamName"] },
  "agent:updated": { label: "Agent updated", description: "An agent's configuration changed.", category: "agent", placeholders: ["agentName"] },
  "agent:removed": { label: "Agent removed", description: "An agent was removed.", category: "agent", placeholders: ["agentName"] },
  "agent:reflected": { label: "Agent reflected", description: "An agent with a drive reflected on what happened and decided whether to act (write, plan, or nothing).", category: "agent", placeholders: ["agentName", "trigger", "summary"] },
  "agent:gate": { label: "Agent deploy gate", description: "The suites required before a version reaches production started, progressed, passed (deployed), blocked the deploy, or were overridden or cancelled.", category: "agent", placeholders: ["agentName", "version", "status", "summary"] },
  "benchmark:progress": { label: "Benchmark progress", description: "A benchmark (suites × variants × repetitions) started, progressed, finished, was cancelled or stopped by its budget cap.", category: "agent", placeholders: ["benchmarkRunId", "name", "status", "spentUsd"] },
  "agent:learned": { label: "Agent learned", description: "An agent reviewed its conversations and updated its memory or its own skills.", category: "agent", placeholders: ["agentName", "messages", "summary"] },
  "team:created": { label: "Team created", description: "A team was added.", category: "agent", placeholders: ["teamName"] },
  "team:updated": { label: "Team updated", description: "A team changed (or was renamed).", category: "agent", placeholders: ["teamName", "oldName"] },
  "team:removed": { label: "Team removed", description: "A team was removed.", category: "agent", placeholders: ["teamName"] },
  "assessment:check:started": { label: "Check started", description: "One assessment check started.", category: "assessment", placeholders: ["taskId", "index", "total", "type", "label"] },
  "assessment:check:complete": { label: "Check complete", description: "One assessment check finished.", category: "assessment", placeholders: ["taskId", "index", "total", "type", "label", "passed", "message"] },
  "approval:rejected": { label: "Approval rejected", description: "A person rejected an approval with feedback; the task goes back for revision.", category: "approval", placeholders: ["requestId", "taskId", "feedback", "rejectionCount", "resolvedBy"] },
  "delay:started": { label: "Delay started", description: "A mission delay started its timer.", category: "delay", placeholders: ["missionId", "group", "delayName", "duration", "expiresAt"] },
  "delay:expired": { label: "Delay expired", description: "A mission delay expired; blocked tasks can start.", category: "delay", placeholders: ["missionId", "group", "delayName"] },
  "chat:tool": { label: "Chat tool started", description: "A chat turn started a tool (progress shown on messaging channels).", category: "session", placeholders: ["sessionId", "name", "detail"] },
  "chat:turn-started": { label: "Chat turn started", description: "The server started a chat turn on its own (queue, steer, fork, send now).", category: "session", placeholders: ["sessionId", "turnId", "reason"] },
  "chat:queue-updated": { label: "Chat queue updated", description: "A chat session's prompt queue changed.", category: "session", placeholders: ["sessionId"] },
  "agent:message": { label: "Agents talked", description: "An agent asked another or handed it work during a chat: started, answered or failed.", category: "agent", placeholders: ["from", "to", "kind", "status", "message", "answer"] },
  "room:created": { label: "Group created", description: "A group conversation was created.", category: "room", placeholders: ["room"] },
  "room:updated": { label: "Group updated", description: "A group conversation's settings or members changed.", category: "room", placeholders: ["room"] },
  "room:deleted": { label: "Group deleted", description: "A group conversation was deleted.", category: "room", placeholders: ["roomId"] },
  "room:message": { label: "Group message", description: "A person or an agent wrote in a group conversation.", category: "room", placeholders: ["roomId", "message"] },
  "room:typing": { label: "Group typing", description: "An agent started or finished its turn in a group.", category: "room", placeholders: ["roomId", "agent", "name", "typing"] },
  "background-wait:created": { label: "Background wait created", description: "A chat is now waiting in the background for a task.", category: "background", placeholders: ["wait"] },
  "background-wait:ready": { label: "Background wait ready", description: "The awaited task reached its status; the chat can continue.", category: "background", placeholders: ["wait"] },
  "background-wait:running": { label: "Background wait running", description: "The chat continuation is running.", category: "background", placeholders: ["wait"] },
  "background-wait:completed": { label: "Background wait completed", description: "The chat continuation finished.", category: "background", placeholders: ["wait"] },
  "background-wait:failed": { label: "Background wait failed", description: "The background wait failed.", category: "background", placeholders: ["wait"] },
  "background-wait:cancelled": { label: "Background wait cancelled", description: "The background wait was cancelled.", category: "background", placeholders: ["wait"] },
  "app:changed": { label: "App changed", description: "An app was created, updated, deleted or its runtime changed.", category: "registry", placeholders: ["appId", "action", "resourceId"] },
  "data-source:changed": { label: "Data source changed", description: "A data source was created, updated, deleted or got new data.", category: "registry", placeholders: ["sourceId", "action"] },
  "artifact:changed": { label: "Artifact changed", description: "An artifact (document, dashboard, design, diagram) was created, updated or deleted.", category: "registry", placeholders: ["artifactId", "action", "title"] },
  "data-view:changed": { label: "Data view changed", description: "A data view was created, updated or deleted.", category: "registry", placeholders: ["viewId", "action"] },
  "skill:changed": { label: "Skill changed", description: "A skill was created, updated, deleted, installed or (un)assigned.", category: "registry", placeholders: ["scope", "action", "skillName", "agentName"] },
  "skill:published": { label: "Skill published", description: "A skill version was published to production (agents run it from their next run).", category: "registry", placeholders: ["scope", "skillName", "version", "previous", "author", "note"] },
  "skill:rolled-back": { label: "Skill rolled back", description: "A skill's production was rolled back to an earlier version.", category: "registry", placeholders: ["scope", "skillName", "from", "to", "author", "note"] },
  "brain:changed": { label: "Company brain changed", description: "An item of the company brain was created, updated or deleted.", category: "registry", placeholders: ["action", "subjectType", "subjectId"] },
  "token-usage:recorded": { label: "Token usage recorded", description: "Token usage of a model call was recorded.", category: "registry", placeholders: ["timestamp"] },
  "config:reloaded": { label: "Config reloaded", description: "The instance configuration was reloaded.", category: "config", placeholders: ["timestamp"] },
  "gateway:started": { label: "Gateway started", description: "A messaging channel gateway started.", category: "peer", placeholders: ["channels"] },
  "gateway:stopped": { label: "Gateway stopped", description: "A messaging channel gateway stopped.", category: "peer", placeholders: [] },
  "peer:paired": { label: "Contact paired", description: "A contact was allowed to talk to the bot.", category: "peer", placeholders: ["peer", "channel"] },
  "peer:message": { label: "Inbound message", description: "A message arrived from a messaging channel.", category: "peer", placeholders: ["peerId", "channel", "text", "sessionId"] },
  "peer:blocked": { label: "Contact blocked", description: "A message was refused by the channel policy.", category: "peer", placeholders: ["peerId", "channel", "reason"] },
  "peer:presence": { label: "Contact presence", description: "A contact's presence changed.", category: "peer", placeholders: ["peerId", "channel", "status"] },
  "file:changed": { label: "File changed", description: "A file was created, modified, deleted or renamed.", category: "file", placeholders: ["path", "dir", "action", "source"] },
  "task:retried": { label: "Task retried", description: "Someone asked to run a failed or cancelled task again.", category: "task", placeholders: ["taskId", "title", "source", "by"] },
  "task:killed": { label: "Task killed", description: "A running or waiting task was stopped on request (it is cancelled, not failed).", category: "task", placeholders: ["taskId", "title", "runId", "source", "by"] },
  "task:cancelled": { label: "Task cancelled", description: "A task was cancelled on purpose (killed, its mission aborted, or a task it depends on cancelled): finished, not failed.", category: "task", placeholders: ["taskId", "title", "from", "cause", "cancelledBy", "reason", "dependencyId"] },
  "task:paused": { label: "Task paused", description: "A task was paused: it is not scheduled until someone resumes it (a running one was stopped and will continue).", category: "task", placeholders: ["taskId", "title", "from", "reason", "pausedBy", "runId", "source", "by"] },
  "task:resumed": { label: "Task resumed", description: "A paused task was resumed: pending again, its stopped run continues.", category: "task", placeholders: ["taskId", "title", "continued", "resumedBy", "message", "reason", "source", "by"] },
  "task:claimed": { label: "Task claimed", description: "An outside worker claimed an external agent's task: it is in progress outside Polpo.", category: "task", placeholders: ["taskId", "title", "agentName", "worker", "claimId", "note", "source", "by"] },
  "task:released": { label: "Claim released", description: "An outside worker gave back an external agent's task unfinished: it can be claimed again.", category: "task", placeholders: ["taskId", "title", "agentName", "worker", "claimId", "reason", "source", "by"] },
  "task:force-failed": { label: "Task force-failed", description: "A task was failed on purpose (deadlock, manual force-fail).", category: "task", placeholders: ["taskId", "title", "reason", "source"] },
  "task:outcome": { label: "Task outcome", description: "The agent produced new outcomes (files, text, media) for a task.", category: "task", placeholders: ["taskId", "outcomes"] },
  "task:complete-blocked": { label: "Completion blocked", description: "A lifecycle hook refused to mark the task done.", category: "task", placeholders: ["taskId", "reason"] },
  "mission:created": { label: "Mission created", description: "A new mission was created.", category: "mission", placeholders: ["missionId", "name", "status", "source", "by"] },
  "mission:updated": { label: "Mission updated", description: "A mission or something inside it (a task, checkpoint, delay, gate, team) changed.", category: "mission", placeholders: ["missionId", "name", "status", "prevStatus", "fields", "section", "action", "item", "source", "by"] },
  "mission:aborted": { label: "Mission aborted", description: "A mission was stopped and its running tasks killed.", category: "mission", placeholders: ["missionId", "name", "group", "killedTasks", "source", "by"] },
  "schedule:updated": { label: "Schedule updated", description: "A schedule changed (expression, enabled, next run).", category: "schedule", placeholders: ["scheduleId", "missionId", "expression", "enabled", "nextRunAt", "source"] },
  "schedule:removed": { label: "Schedule removed", description: "A schedule was removed.", category: "schedule", placeholders: ["scheduleId", "missionId", "source"] },
  "schedule:skipped": { label: "Schedule skipped", description: "A due schedule did not run (refused by a hook, or its mission is gone).", category: "schedule", placeholders: ["scheduleId", "missionId", "reason"] },
  "watcher:action-completed": { label: "Watcher action done", description: "The action of a fired watcher completed.", category: "watcher", placeholders: ["watcherId", "taskId", "actionType", "result"] },
  "watcher:action-failed": { label: "Watcher action failed", description: "The action of a fired watcher failed.", category: "watcher", placeholders: ["watcherId", "taskId", "actionType", "error"] },
  "background-wait:requeued": { label: "Background wait requeued", description: "A background wait was put back in the queue.", category: "background", placeholders: ["wait"] },
  "approval:auto-blocked": { label: "Auto gate blocked", description: "An automatic approval gate blocked an operation.", category: "approval", placeholders: ["gateId", "gateName", "hook", "taskId", "missionId"] },
  "orchestrator:stopping": { label: "Orchestrator stopping", description: "Graceful shutdown started.", category: "orchestrator", placeholders: ["activeRuns"] },
  "orchestrator:stopped": { label: "Orchestrator stopped", description: "The supervisor loop stopped (work done, stop requested, or error).", category: "orchestrator", placeholders: ["reason", "message"] },
  "playbook:changed": { label: "Playbook changed", description: "A playbook was created, updated, deleted or installed.", category: "mission", placeholders: ["name", "action", "source", "by"] },
  "playbook:run": { label: "Playbook run", description: "A playbook was run and became a mission.", category: "mission", placeholders: ["name", "missionId", "params", "source", "by"] },
  "intent:updated": { label: "Intent updated", description: "An agent's intent was proposed, approved, started, progressed, deviated or closed.", category: "approval", placeholders: ["intentId", "agent", "status", "goal", "sessionId", "taskId", "approvalId"] },
  "autonomy:decided": { label: "Autonomy decision", description: "The autonomy gate decided a tool call that is not a plain read: run, run and notify, ask a person or refuse, with why.", category: "approval", placeholders: ["agent", "tool", "decision", "reason", "source", "context", "sessionId", "taskId", "approvalId"] },
  "thread:updated": { label: "Thread state updated", description: "A conversation's thread state changed: its goal, the topic in progress, intents, what waits for a person or the facts settled.", category: "session", placeholders: ["kind", "id", "seq", "types", "source", "agentName"] },
  "context:compacted": { label: "Context compacted", description: "A chat or a task run was compacted to fit the model's context window (old tool results cleared and/or earlier messages summarized).", category: "session", placeholders: ["scope", "sessionId", "taskId", "agentName", "reason", "mode", "beforeTokens", "afterTokens", "compactionCount", "model"] },
  "context:checkpoint-carried": { label: "Context checkpoint carried to a branch", description: "A branch of a chat started with its parent's context checkpoint, so its first long turn does not summarize the copied history again.", category: "session", placeholders: ["sessionId", "parentSessionId", "agentName", "coveredMessages", "compactionCount"] },
  "sandbox:created": { label: "Sandbox created", description: "A workspace for an agent's tools was created (local, bubblewrap, container or remote).", category: "registry", placeholders: ["workspaceId", "provider", "scope", "taskId", "sessionId", "agentName", "network"] },
  "sandbox:ready": { label: "Sandbox ready", description: "A workspace finished preparing (mounts, context transfer, setup); remote ones say whether the VM was new, reused from the pool, taken warm or an agent's computer.", category: "registry", placeholders: ["workspaceId", "provider", "durationMs", "remoteId", "source", "agentName"] },
  "sandbox:suspended": { label: "Sandbox suspended", description: "A remote VM was suspended while no tool was running (the model was thinking or the chat was idle).", category: "registry", placeholders: ["workspaceId", "provider", "remoteId", "agentName", "idleMs"] },
  "sandbox:resumed": { label: "Sandbox resumed", description: "A suspended remote VM was resumed for the next tool call.", category: "registry", placeholders: ["workspaceId", "provider", "remoteId", "agentName", "durationMs"] },
  "sandbox:override-denied": { label: "Sandbox override denied", description: "A mission or task asked for a looser sandbox than allowed; the stricter option was applied.", category: "registry", placeholders: ["scope", "taskId", "agentName", "level", "field", "requested", "applied"] },
  "sandbox:network-denied": { label: "Sandbox network refused", description: "A sandboxed command (or the browser) tried to reach a destination the network rule refuses: not in the allowlist, or a local/private address.", category: "registry", placeholders: ["workspaceId", "provider", "scope", "taskId", "agentName", "host", "port", "reason"] },
  "sandbox:failed": { label: "Sandbox failed", description: "A workspace could not be created or prepared.", category: "registry", placeholders: ["provider", "scope", "taskId", "sessionId", "error"] },
  "sandbox:destroyed": { label: "Sandbox destroyed", description: "A workspace was closed: a remote VM either went back to the pool (suspended for reuse) or was deleted; runningMs is the time it was actually running.", category: "registry", placeholders: ["workspaceId", "provider", "durationMs", "reason", "remoteId", "outcome", "runningMs", "agentName"] },
  "sandbox:volume": { label: "Sandbox volume", description: "A volume was attached to a sandbox, written back (checkpoint or end of run), or hit a revision conflict (the run's version is saved under .conflicts/).", category: "registry", placeholders: ["workspaceId", "provider", "step", "name", "revision", "message", "agentName", "taskId"] },
  "mcp-server:changed": { label: "Hosted MCP server changed", description: "A custom MCP server Polpo hosts was created, edited, published, deployed, rolled back or deleted, or a call waiting for approval changed.", category: "registry", placeholders: ["id", "what", "source", "by"] },
  "connector:changed": { label: "Connector changed", description: "A connector (MCP server: Linear, Notion, Gmail…) was added, changed or removed, or its connection status changed (connected, needs re-authorization, error).", category: "registry", placeholders: ["id", "status", "action", "toolCount", "error", "source", "by"] },
  "computer:changed": { label: "Computer changed", description: "A computer (an agent's persistent machine) was created, changed or deleted, or its machine changed status: creating, running, stopped (or paused, archived), error; action \"egress\": its egress tunnel changed state (active, blocked, direct-fallback, paused, off); action \"broken\": its machine cannot start any more (error says why, runs on it pause their tasks until it is recovered); action \"recovered\": its machine was recreated from its image.", category: "registry", placeholders: ["id", "action", "status", "remoteId", "error", "egressState", "previousEgressState", "exitIp", "source", "by"] },
  "card-payment:changed": { label: "Card payment changed", description: "An agent's card payment (browser_autofill with a vault card) was asked, approved (automatically below the card's limit or by a person), rejected, filled into the page or failed. Never the card number or CVV.", category: "registry", placeholders: ["id", "agent", "owner", "service", "outcome"] },
  "computer:takeover": { label: "Computer take control", description: "A person took control of a computer's desktop or gave it back (with a note to the agent), an agent asked a person to take over (a login, 2FA, CAPTCHA), the request timed out or was cancelled, or the desktop's live view started or stopped.", category: "registry", placeholders: ["id", "action", "holder", "person", "requestId", "agent", "reason", "url", "note", "taskId", "source", "by"] },
  "computer:webhook": { label: "Computer webhook received", description: "A computer provider (Daytona, E2B) sent a webhook delivery: accepted (a computer was checked), ignored (not about a computer, or a duplicate), rejected (signature, replay, size, not configured) or an error; also when Polpo finished applying it.", category: "registry", placeholders: ["provider", "id", "action", "outcome", "eventType", "computerId"] },
  "computer-image:changed": { label: "Computer image changed", description: "A computer image (a versioned, ready-made machine image in the registry) was created, its draft saved, a version published, production rolled back, a version restored, the draft discarded or the image deleted, or a build for a provider (Daytona v2, Daytona v0, E2B) changed status: queued, building, ready, failed.", category: "registry", placeholders: ["id", "action", "version", "target", "status", "source", "by"] },
  "trigger:changed": { label: "Trigger changed", description: "A trigger (a public endpoint POST /hooks/{id}) was created, changed or deleted, its generated secret rotated or its HMAC secret set.", category: "registry", placeholders: ["id", "action"] },
  "trigger:delivery": { label: "Trigger delivery received", description: "A trigger recorded a delivery: accepted, rejected (auth, size, content type, contract), filtered, a duplicate or rate limited; test deliveries too. Carries the mapping's values.", category: "registry", placeholders: ["triggerId", "deliveryId", "status", "httpStatus"] },
  "trigger:actions": { label: "Trigger actions changed", description: "A delivery's actions changed: one started, ended (done, failed, skipped) or the delivery was re-run. Carries each action's run with what it created.", category: "registry", placeholders: ["triggerId", "deliveryId", "status"] },
  "endpoint:changed": { label: "Agent endpoint changed", description: "An agent endpoint (a public API POST /a/{id}/runs) was created, changed or deleted, a key created, rotated or revoked, or its user tokens revoked.", category: "registry", placeholders: ["id", "action", "keyId"] },
  "endpoint:run": { label: "Agent endpoint run", description: "A run of an agent endpoint changed status (queued, running, completed, failed, cancelled).", category: "registry", placeholders: ["id", "runId", "status", "keyId", "user"] },
  "decision:made": { label: "Decision taken", description: "A typed decision (decide) was taken and recorded in the decision log — from the API, MCP, Polpo's chat, an agent's decide tool, a mission's decision node or a suite scorer — or it failed. Carries the model, the cost, whether it is calibrated and whether an answer is uncertain.", category: "mission", placeholders: ["id", "caller", "callerId", "model", "calibrated", "uncertain", "costUsd", "status", "error"] },
  "decision:node": { label: "Mission decision node", description: "A mission's decision node is deciding, took a branch (the other branches' tasks are skipped), or waits for a person to choose one (the mission pauses at a checkpoint).", category: "mission", placeholders: ["group", "missionId", "node", "status", "branch", "suggested", "branches", "decidedBy", "decisionId", "reason"] },
  "media:generated": { label: "Image generated", description: "An image request (generate or edit) was answered and recorded in the media log — from the API, MCP, Polpo's chat, an agent's image tools or a mission's image node — or it failed. Carries the model, the number of images and the cost.", category: "mission", placeholders: ["id", "kind", "caller", "callerId", "model", "images", "costUsd", "status", "error"] },
  "backup:run": { label: "Backup run ended", description: "A backup run of the instance ended (settings.backup): files (restic), the database (a WAL-G base backup or a pg_dump), a verification or a connection test — with its snapshot or base backup, the bytes added, or the error. Never a key.", category: "orchestrator", placeholders: ["id", "kind", "mode", "trigger", "ok", "durationMs", "snapshotId", "backupName", "bytesAdded", "error"] },
  "backup:alert": { label: "Backup needs attention", description: "A backup run failed, or the newest successful files or database backup is older than settings.backup.alerts.maxAgeHours (default 26 hours). Once per failure and once per stale period; without notification rules on backup:* it goes to the instance's channels.", category: "orchestrator", placeholders: ["reason", "kind", "message", "lastOkAt", "ageHours", "maxAgeHours", "error"] },
  "costs:budget-threshold": { label: "Budget threshold reached", description: "A budget reached an alert threshold (default 80% and 100%): the instance's monthly budget against this month's metered spend, or a mission's budget against what its tasks spent. Each threshold fires once per budget and period.", category: "mission", placeholders: ["scope", "threshold", "spentUsd", "budgetUsd", "used", "period", "missionId", "name"] },
  "costs:gateway-budget": { label: "Gateway budget level reached", description: "A model gateway's monthly budget reached one of its levels (Settings → Engines): an alert level notifies, a hold-new level also makes new runs through the gateway wait (running runs are never stopped). Each level fires once per gateway and month.", category: "mission", placeholders: ["gateway", "label", "atPercent", "action", "spentUsd", "monthlyUsd", "percent", "period"] },
  "usage:updated": { label: "Subscription usage updated", description: "A subscription account's usage (Claude Code or Codex plan) was read or reported by a run: its windows and how much of each is used.", category: "mission", placeholders: ["account", "label", "status", "usedPercent", "window", "resetsAt", "source"] },
  "usage:threshold": { label: "Subscription usage rule reached", description: "A subscription account reached one of its usage rules (Settings → Engines → account): notify, continue, pause new tasks, switch profile or pause running tasks. Each rule fires once per window cycle; without rules of its own an account notifies at 85% and 100%.", category: "mission", placeholders: ["account", "label", "window", "windowLabel", "usedPercent", "threshold", "action", "profileId", "resetsAt"] },
  "usage:reset-credit": { label: "Reset credit used", description: "A free reset credit of a Codex / ChatGPT plan was spent (by a person, confirmed, or by an opt-in use-reset-credit rule), or the attempt ended without one: reset, nothingToReset, noCredit, alreadyRedeemed or failed.", category: "mission", placeholders: ["account", "label", "outcome", "creditId", "by", "remaining", "usedPercent", "error"] },
  "usage:reset-credit-expiring": { label: "Reset credit expiring", description: "An unused free reset credit of a Codex / ChatGPT plan expires soon (creditExpiryNoticeDays before, default 3). Once per credit.", category: "mission", placeholders: ["account", "label", "creditId", "expiresAt", "title", "days", "available"] },
  "costs:gateway-hold": { label: "Task held by a gateway budget", description: "A task did not start because its run would go through a gateway whose budget holds new runs; it stays pending until the budget is raised, the month turns or it gets another profile.", category: "mission", placeholders: ["taskId", "title", "agentName", "gateway", "label", "spentUsd", "monthlyUsd", "percent"] },
  "costs:reported": { label: "External cost reported", description: "An agent, a script or a person reported an external cost (an API call, a lookup, a generated asset) with its service, amount in USD and the task or mission it belongs to.", category: "mission", placeholders: ["id", "source", "amountUsd", "estimated", "taskId", "missionId", "agent", "reportedBy"] },
  "media:node": { label: "Mission image node", description: "A mission's image node is generating its image, made it (the tasks waiting for it go on with its files) or failed.", category: "mission", placeholders: ["group", "missionId", "node", "status", "mediaId", "error"] },
  "coding:chat": { label: "Coding chat changed", description: "A coding chat (a Claude Code or Codex session of the Coding app, run with a person's own CLI account) was created, started or ended a turn, is waiting for an approval of a risky action, failed, or was deleted.", category: "registry", placeholders: ["id", "action", "kind", "status", "cwd", "title", "branch", "owner"] },
  "channel:message-status": { label: "Channel message status", description: "A WhatsApp Business message changed status: received, sent, delivered, read or failed (Meta's status webhooks), or a template queued for approval, approved or rejected.", category: "registry", placeholders: ["channel", "messageId", "status", "direction", "contact", "error", "pricingCategory"] },
  "channel:wabiz-event": { label: "WhatsApp Business event", description: "Structured WhatsApp Business content: a flow completed (its answers), an order from the catalog, a payment status, a button or list reply, an address, a call permission answer, a reaction, a marketing preference, or an account update (quality rating, display name review, template status / quality / category, capabilities, alerts).", category: "registry", placeholders: ["channel", "kind", "contact", "messageId", "data"] },
  "channel:telegram-event": { label: "Telegram event", description: "Telegram content beyond text: a place or a live location (and its moves), a contact card, a poll, a dice, a sticker; an edited message, a reaction, a vote in a poll the bot sent.", category: "registry", placeholders: ["channel", "kind", "chatId", "threadId", "messageId", "from", "text", "data"] },
  "channel:webhook": { label: "Channel webhook received", description: "Meta sent a WhatsApp Business webhook delivery: accepted (queued and processed), ignored (another phone number, a duplicate), rejected (signature, size, rate, not configured) or an error.", category: "registry", placeholders: ["channel", "id", "action", "outcome", "eventType"] },
  "engine:changed": { label: "Engines changed", description: "A model gateway, an engine profile or the default profile was created, changed or deleted, a profile was disabled (new runs on it are paused) or enabled again (its paused tasks resume), or a migration ran (env/OAuth secrets into the vault, clone agents into profiles).", category: "registry", placeholders: ["kind", "id", "action", "version", "label", "resumed", "source", "by"] },
  "storage:changed": { label: "Storage changed", description: "A storage bucket was added, changed, removed, mounted or unmounted.", category: "registry", placeholders: ["name", "action", "error", "source", "by"] },
  "log": { label: "System log", description: "A text message from the server (info, warning, error).", category: "orchestrator", placeholders: ["level", "message"] },
};

/** Every event the bus carries, in catalog order. */
export const HOOK_EVENT_CATALOG: HookEventDef[] = (Object.keys(EVENT_CATALOG) as PolpoEvent[])
  .map((name) => ({ name, ...EVENT_CATALOG[name] }));

/** All canonical event names — derived from the catalog. */
export const CANONICAL_HOOK_EVENT_NAMES: string[] = HOOK_EVENT_CATALOG.map(e => e.name);

/** Every event name, typed: what the SSE bridge streams and the notification router can match. */
export const POLPO_EVENT_NAMES: PolpoEvent[] = HOOK_EVENT_CATALOG.map(e => e.name as PolpoEvent);

/**
 * Events too frequent for glob patterns ("*", "room:*"): a rule still gets them when it names
 * them exactly.
 */
export const HIGH_FREQUENCY_EVENTS: ReadonlySet<string> = new Set(["orchestrator:tick", "agent:activity", "room:typing"]);

/** Lookup table for fast access. */
const HOOK_EVENT_INDEX: Record<string, HookEventDef> = Object.fromEntries(
  HOOK_EVENT_CATALOG.map(e => [e.name, e]),
);

/** Glob shortcuts the UI surfaces as first-class suggestions. */
export const HOOK_EVENT_GLOBS: { pattern: string; label: string; description: string }[] = [
  { pattern: "task:*", label: "All task events", description: "Matches every task lifecycle event (created, transition, retry, timeout, ...)." },
  { pattern: "mission:*", label: "All mission events", description: "Matches every mission event (saved, executed, completed, resumed, deleted, over budget)." },
  { pattern: "assessment:*", label: "All assessment events", description: "Matches every assessment event (started, progress, complete, corrected)." },
  { pattern: "schedule:*", label: "All schedule events", description: "Matches every schedule event (triggered, created, completed, expired)." },
  { pattern: "approval:*", label: "All approval events", description: "Matches every approval gate event (requested, resolved, timeout)." },
  { pattern: "sla:*", label: "All SLA events", description: "Matches every SLA event (warning, violated, met)." },
  { pattern: "quality:*", label: "All quality events", description: "Matches every quality gate event (passed, failed, threshold:failed)." },
  { pattern: "escalation:*", label: "All escalation events", description: "Matches every escalation event (triggered, resolved, human)." },
];

/** Known top-level event categories (used to validate freeform patterns). */
const KNOWN_CATEGORY_PREFIXES = new Set<string>(
  POLPO_EVENT_NAMES.filter((n) => n.includes(":")).map((n) => n.slice(0, n.indexOf(":"))),
);

/** Look up a catalog entry by exact event name. */
export function getHookEventDef(name: string): HookEventDef | undefined {
  return HOOK_EVENT_INDEX[name];
}

/**
 * Return true if `name` looks like a real Polpo event.
 *
 * Accepts:
 *  - An exact match in the canonical catalog
 *  - An exact match in HOOK_EVENT_GLOBS
 *  - Any pattern shaped like "<knownCategory>:..." (allowing freeform globs
 *    like "task:fail*" or "mission:*:done") — useful so user-typed globs are
 *    not flagged as unknown if the prefix is a real category.
 *
 * Used by the UI to render an amber warning when a user types an event that
 * does not look canonical.
 */
export function isCanonicalHookEvent(name: string): boolean {
  if (!name) return false;
  if (HOOK_EVENT_INDEX[name]) return true;
  for (const g of HOOK_EVENT_GLOBS) {
    if (g.pattern === name) return true;
  }
  const idx = name.indexOf(":");
  if (idx > 0) {
    const prefix = name.slice(0, idx);
    if (KNOWN_CATEGORY_PREFIXES.has(prefix)) return true;
  }
  return false;
}

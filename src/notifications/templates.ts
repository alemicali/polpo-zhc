import type { NotificationSeverity } from "../core/types.js";

/**
 * Default notification templates — generates human-readable title + body
 * for each event type. Can be overridden per-rule via template field.
 */

const SEVERITY_EMOJI: Record<NotificationSeverity, string> = {
  info: "ℹ️",
  warning: "⚠️",
  critical: "🚨",
};

interface TemplateContext {
  event: string;
  data: unknown;
  severity: NotificationSeverity;
}

/** Get a typed field from the data payload. */
function field(data: unknown, key: string): unknown {
  if (typeof data !== "object" || data === null) return undefined;
  return (data as Record<string, unknown>)[key];
}

function str(data: unknown, key: string): string {
  const v = field(data, key);
  return typeof v === "string" ? v : String(v ?? "");
}

function num(data: unknown, key: string): number {
  const v = field(data, key);
  return typeof v === "number" ? v : 0;
}

function numFixed(data: unknown, key: string, decimals = 1): string {
  const v = field(data, key);
  return typeof v === "number" ? v.toFixed(decimals) : "N/A";
}

function bool(data: unknown, key: string): boolean {
  return field(data, key) === true;
}

/**
 * Generate a default title for a notification.
 */
export function defaultTitle(ctx: TemplateContext): string {
  const emoji = SEVERITY_EMOJI[ctx.severity];
  const { event, data } = ctx;

  switch (event) {
    case "task:created":
      return `${emoji} Task Created: ${str(field(data, "task"), "title")}`;
    case "task:transition":
      // a decision node closed it without running: not "done"
      if (bool(data, "skipped")) return `${emoji} Task not reached: ${str(field(data, "task"), "title")}`;
      return `${emoji} Task ${str(data, "from")} → ${str(data, "to")}`;
    case "task:retry":
      return `${emoji} Task Retry (${num(data, "attempt")}/${num(data, "maxRetries")})`;
    case "task:fix":
      return `${emoji} Task Fix Attempt (${num(data, "attempt")}/${num(data, "maxFix")})`;
    case "task:maxRetries":
      return `${emoji} Task Exhausted All Retries`;
    case "task:timeout":
      return `${emoji} Task Timed Out`;
    case "task:question":
      return `${emoji} Agent Asked a Question`;
    case "task:answered":
      return `${emoji} Question Auto-Answered`;
    case "task:recovered":
      return `${emoji} Task Recovered from Crash`;

    case "agent:spawned":
      return `${emoji} Agent Spawned: ${str(data, "agentName")}`;
    case "agent:finished":
      return `${emoji} Agent Finished: ${str(data, "agentName")} (exit: ${num(data, "exitCode")})`;
    case "agent:stale":
      return `${emoji} Agent Stale: ${str(data, "agentName")} (${str(data, "action")})`;

    case "assessment:complete":
      return `${emoji} Assessment ${bool(data, "passed") ? "PASSED" : "FAILED"}`;

    case "mission:saved":
      return `${emoji} Mission Saved: ${str(data, "name")}`;
    case "mission:executed":
      return `${emoji} Mission Executing: ${num(data, "taskCount")} tasks`;
    case "mission:completed":
      return `${emoji} Mission ${bool(data, "allPassed") ? "Completed" : "Failed"}`;
    case "mission:resumed":
      return `${emoji} Mission Resumed`;
    case "mission:deleted":
      return `${emoji} Mission Deleted`;
    case "mission:budget-exceeded":
      return `${emoji} Mission Over Budget: ${str(data, "name")} ($${numFixed(data, "spentUsd", 2)} of $${numFixed(data, "budgetUsd", 2)})`;
    case "mission:budget-resumed":
      return `${emoji} Mission Budget Raised: ${str(data, "name")} goes on`;
    case "costs:gateway-budget":
      return `${emoji} Gateway ${str(data, "label") || str(data, "gateway")} at ${numFixed(data, "percent", 0)}% of its budget${str(data, "action") === "hold-new" ? ": new runs wait" : ""}`;
    case "costs:gateway-hold":
      return `${emoji} Task held: gateway ${str(data, "label") || str(data, "gateway")} over budget`;
    case "usage:threshold":
      return `${emoji} ${str(data, "label") || str(data, "account")}: ${str(data, "windowLabel")} at ${numFixed(data, "usedPercent", 0)}%`;
    case "usage:updated":
      return `${emoji} ${str(data, "label") || str(data, "account")}: usage ${numFixed(data, "usedPercent", 0)}%`;
    case "usage:reset-credit":
      return `${emoji} ${str(data, "label") || str(data, "account")}: reset credit ${str(data, "outcome") === "reset" ? "used" : str(data, "outcome")}`;
    case "backup:alert":
      return `${emoji} Backup: ${str(data, "kind")} ${str(data, "reason") === "stale" ? "backup is stale" : "backup failed"}`;
    case "backup:run":
      return `${emoji} Backup ${str(data, "kind")} ${bool(data, "ok") ? "done" : "failed"}`;
    case "usage:reset-credit-expiring":
      return `${emoji} ${str(data, "label") || str(data, "account")}: a reset credit expires in ${numFixed(data, "days", 0)} days`;

    case "approval:requested":
      return `${emoji} Approval Required: ${str(data, "gateName")}`;
    case "approval:resolved":
      return `${emoji} Approval ${str(data, "status")}`;
    case "approval:rejected":
      return `${emoji} Rejected (#${num(data, "rejectionCount")}) — task will retry`;
    case "approval:timeout":
      return `${emoji} Approval Timed Out (action: ${str(data, "action")})`;

    case "escalation:triggered":
      return `${emoji} Escalation Level ${num(data, "level")}: ${str(data, "handler")}`;
    case "escalation:human":
      return `${emoji} Human Intervention Required`;

    case "deadlock:detected":
      return `${emoji} Deadlock Detected`;
    case "deadlock:resolved":
      return `${emoji} Deadlock Resolved`;

    // SLA & Deadlines
    case "sla:warning":
      return `${emoji} SLA Warning: ${str(data, "entityType")} ${str(data, "entityId")} at ${Math.round(num(data, "percentUsed") * 100)}% of deadline`;
    case "sla:violated":
      return `${emoji} SLA Violated: ${str(data, "entityType")} ${str(data, "entityId")} is overdue`;
    case "sla:met":
      return `${emoji} SLA Met: ${str(data, "entityType")} ${str(data, "entityId")} completed on time`;

    // Quality gates
    case "quality:gate:passed":
      return `${emoji} Quality Gate Passed: ${str(data, "gateName")}`;
    case "quality:gate:failed":
      return `${emoji} Quality Gate Failed: ${str(data, "gateName")}`;
    case "quality:threshold:failed":
      return `${emoji} Mission Quality Below Threshold: ${numFixed(data, "avgScore")}/${numFixed(data, "threshold")}`;

    // Scheduling
    case "schedule:triggered":
      return `${emoji} Schedule Triggered: mission ${str(data, "missionId")}`;
    case "schedule:created":
      return `${emoji} Schedule Created: mission ${str(data, "missionId")}`;
    case "schedule:completed":
      return `${emoji} Schedule Completed: mission ${str(data, "missionId")}`;

    default:
      return `${emoji} ${event}`;
  }
}

/**
 * Generate a default body for a notification.
 */
export function defaultBody(ctx: TemplateContext): string {
  const { event, data } = ctx;
  const lines: string[] = [];

  switch (event) {
    case "task:maxRetries":
      lines.push(`Task **${str(data, "taskId")}** has exhausted all retries and is now failed.`);
      break;
    case "task:timeout":
      lines.push(`Task **${str(data, "taskId")}** timed out after ${Math.round(num(data, "elapsed") / 1000)}s (limit: ${Math.round(num(data, "timeout") / 1000)}s).`);
      break;
    case "agent:stale":
      lines.push(`Agent **${str(data, "agentName")}** on task **${str(data, "taskId")}** has been idle for ${Math.round(num(data, "idleMs") / 1000)}s.`);
      lines.push(`Action: **${str(data, "action")}**`);
      break;
    case "mission:completed": {
      const report = field(data, "report") as Record<string, unknown> | undefined;
      lines.push(`Mission **${str(data, "group")}** has ${bool(data, "allPassed") ? "completed successfully" : "failed"}.`);
      if (report) {
        lines.push(`Tasks: ${(report.tasks as unknown[])?.length ?? 0}`);
        if (typeof report.avgScore === "number") {
          lines.push(`Average score: ${report.avgScore.toFixed(1)}/5`);
        }
      }
      break;
    }
    case "mission:budget-exceeded":
      lines.push(`Mission **${str(data, "name")}** ${str(data, "reason")}.`);
      lines.push("Running tasks finish; raise or clear its budget to let it go on.");
      break;
    case "costs:gateway-budget":
      lines.push(`Gateway **${str(data, "label") || str(data, "gateway")}** spent $${numFixed(data, "spentUsd", 2)} of its $${numFixed(data, "monthlyUsd", 2)} monthly budget (${numFixed(data, "percent", 0)}%, level ${numFixed(data, "atPercent", 0)}%).`);
      lines.push(str(data, "action") === "hold-new"
        ? "New runs through it wait; running runs finish. Raise its budget or pick another profile (Settings → Engines)."
        : "Alert only: runs go on.");
      break;
    case "usage:threshold": {
      const act = str(data, "action");
      lines.push(`Subscription account **${str(data, "label") || str(data, "account")}**: ${str(data, "windowLabel")} at ${numFixed(data, "usedPercent", 0)}% (rule ${numFixed(data, "threshold", 0)}%).`);
      if (str(data, "resetsAt")) lines.push(`Resets ${str(data, "resetsAt")}.`);
      lines.push(act === "pause-new" ? "New tasks on this account are paused." : act === "pause-running" ? "Its tasks are paused, running ones too." : act === "switch-profile" ? `New tasks run on profile ${str(data, "profileId")}.` : "Alert only: tasks go on.");
      break;
    }
    case "usage:updated":
      lines.push(`Subscription account **${str(data, "label") || str(data, "account")}** is at ${numFixed(data, "usedPercent", 0)}%.`);
      break;
    case "usage:reset-credit": {
      const outcome = str(data, "outcome");
      lines.push(`Subscription account **${str(data, "label") || str(data, "account")}**: ${outcome === "reset" ? "a reset credit was used, the limits are reset" : outcome === "noCredit" ? "no reset credit left" : outcome === "nothingToReset" ? "nothing to reset, no credit spent" : outcome === "alreadyRedeemed" ? "this reset was already done" : "Codex could not be reached, nothing known to be spent"}.`);
      if (str(data, "error")) lines.push(`Error: ${str(data, "error")}`);
      if (str(data, "remaining") !== "") lines.push(`Reset credits left: ${numFixed(data, "remaining", 0)}.`);
      break;
    }
    case "backup:alert":
      lines.push(str(data, "message"));
      if (str(data, "lastOkAt")) lines.push(`Newest successful backup: ${str(data, "lastOkAt")}.`);
      lines.push("Status and runs: Settings → Backup.");
      break;
    case "backup:run":
      lines.push(`Backup **${str(data, "kind")}**${str(data, "mode") ? ` (${str(data, "mode")})` : ""} ${bool(data, "ok") ? "finished" : "failed"} in ${numFixed(data, "durationMs", 0)} ms.`);
      if (str(data, "snapshotId")) lines.push(`Snapshot: ${str(data, "snapshotId")}`);
      if (str(data, "backupName")) lines.push(`Base backup: ${str(data, "backupName")}`);
      if (str(data, "error")) lines.push(`Error: ${str(data, "error")}`);
      break;
    case "usage:reset-credit-expiring":
      lines.push(`An unused reset credit of **${str(data, "label") || str(data, "account")}** expires ${str(data, "expiresAt")} (${numFixed(data, "days", 0)} days). Available: ${numFixed(data, "available", 0)}.`);
      break;
    case "costs:gateway-hold":
      lines.push(`Task **${str(data, "title")}** (${str(data, "agentName")}) waits: gateway **${str(data, "label") || str(data, "gateway")}** is at ${numFixed(data, "percent", 0)}% of its monthly budget.`);
      lines.push("It starts when the budget is raised, the month turns, or the task gets another engine profile.");
      break;
    case "approval:requested":
      lines.push(`Gate **${str(data, "gateName")}** requires approval.`);
      if (str(data, "taskId")) lines.push(`Task: ${str(data, "taskId")}`);
      if (str(data, "missionId")) lines.push(`Mission: ${str(data, "missionId")}`);
      break;
    case "approval:rejected":
      lines.push(`Task rejected (#${num(data, "rejectionCount")}) — will retry with feedback.`);
      if (str(data, "taskId")) lines.push(`Task: ${str(data, "taskId")}`);
      if (str(data, "feedback")) lines.push(`Feedback: ${str(data, "feedback")}`);
      break;
    case "escalation:human":
      lines.push(str(data, "message"));
      break;

    // SLA & Deadlines
    case "sla:warning": {
      const pct = Math.round(num(data, "percentUsed") * 100);
      const remainSec = Math.round(num(data, "remaining") / 1000);
      lines.push(`${str(data, "entityType")} **${str(data, "entityId")}** has used ${pct}% of its deadline budget.`);
      lines.push(`Remaining: ${remainSec}s`);
      lines.push(`Deadline: ${str(data, "deadline")}`);
      break;
    }
    case "sla:violated":
      lines.push(`${str(data, "entityType")} **${str(data, "entityId")}** has exceeded its deadline.`);
      lines.push(`Overdue by: ${Math.round(num(data, "overdueMs") / 1000)}s`);
      lines.push(`Deadline was: ${str(data, "deadline")}`);
      break;
    case "sla:met": {
      const marginSec = Math.round(num(data, "marginMs") / 1000);
      lines.push(`${str(data, "entityType")} **${str(data, "entityId")}** completed before its deadline.`);
      lines.push(`Margin: ${marginSec}s remaining`);
      break;
    }

    // Quality gates
    case "quality:gate:passed":
      lines.push(`Quality gate **${str(data, "gateName")}** passed for mission **${str(data, "missionId")}**.`);
      if (num(data, "avgScore") > 0) lines.push(`Average score: ${numFixed(data, "avgScore")}/5`);
      break;
    case "quality:gate:failed":
      lines.push(`Quality gate **${str(data, "gateName")}** failed for mission **${str(data, "missionId")}**.`);
      lines.push(`Reason: ${str(data, "reason")}`);
      if (num(data, "avgScore") > 0) lines.push(`Average score: ${numFixed(data, "avgScore")}/5`);
      break;
    case "quality:threshold:failed":
      lines.push(`Mission **${str(data, "missionId")}** did not meet its quality threshold.`);
      lines.push(`Score: ${numFixed(data, "avgScore")}/5 (required: ${numFixed(data, "threshold")})`);
      break;

    // Scheduling
    case "schedule:triggered":
      lines.push(`Scheduled execution of mission **${str(data, "missionId")}** has been triggered.`);
      lines.push(`Expression: \`${str(data, "expression")}\``);
      break;
    case "schedule:created":
      lines.push(`Schedule created for mission **${str(data, "missionId")}**.`);
      if (str(data, "nextRunAt")) lines.push(`Next run: ${str(data, "nextRunAt")}`);
      break;
    case "schedule:completed":
      lines.push(`Scheduled execution of mission **${str(data, "missionId")}** has completed.`);
      break;

    default:
      // Generic: dump key fields
      if (typeof data === "object" && data !== null) {
        for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
          if (v !== undefined && v !== null && typeof v !== "object") {
            lines.push(`**${k}**: ${String(v)}`);
          }
        }
      }
  }

  return lines.join("\n");
}

/**
 * Apply a user-defined template string.
 * Simple {{variable}} replacement from the data payload.
 */
export function applyTemplate(template: string, data: unknown): string {
  if (typeof data !== "object" || data === null) return template;
  const record = data as Record<string, unknown>;

  return template.replace(/\{\{(\w+(?:\.\w+)*)\}\}/g, (_match, path: string) => {
    const parts = path.split(".");
    let current: unknown = record;
    for (const part of parts) {
      if (typeof current !== "object" || current === null) return "";
      current = (current as Record<string, unknown>)[part];
    }
    return current !== undefined && current !== null ? String(current) : "";
  });
}

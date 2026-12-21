/**
 * Where a browser notification takes the person (a path of the web dashboard) and its tag (one
 * notification per thing). Pure functions: the Push channel and the built-in browser notifications
 * use them, the tests check them.
 */

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : typeof v === "number" ? String(v) : undefined;
}

/**
 * The dashboard page a notification about `event` opens (a path of the web app, from its root),
 * where the person can act: the chat an approval was asked in, the approval itself, the task, the
 * mission, the computer…
 */
export function webNotificationLink(event: string, data: unknown): string {
  const d = rec(data);
  const task = rec(d.task);
  const taskId = str(d.taskId) ?? str(task.id);
  const missionId = str(d.missionId) ?? str(task.missionId);
  const sessionId = str(d.sessionId);
  const q = encodeURIComponent;
  const [domain] = event.split(":");
  switch (domain) {
    case "approval": {
      const id = str(d.requestId);
      // asked in a chat: the card is there, with the conversation around it
      if (sessionId) return `/chat?session=${q(sessionId)}`;
      if (event === "approval:auto-blocked") return taskId ? `/tasks/${q(taskId)}` : "/approvals";
      return id ? `/approvals?request=${q(id)}` : "/approvals";
    }
    case "decision": {
      if (event === "decision:node" && d.status === "awaiting") return "/approvals";
      if (event === "decision:made") return "/decisions";
      const m = missionId ?? str(d.group);
      return m ? `/missions/${q(m)}` : "/decisions";
    }
    case "computer": {
      if (sessionId) return `/chat?session=${q(sessionId)}`;
      if (taskId) return `/tasks/${q(taskId)}`;
      const id = str(d.computerId) ?? str(d.id);
      return id ? `/computers/${q(id)}` : "/computers";
    }
    case "coding":
      return "/coding";
    case "chat":
      return sessionId ? `/chat?session=${q(sessionId)}` : "/chat";
    case "task":
    case "assessment":
    case "escalation":
    case "agent":
      if (taskId) return `/tasks/${q(taskId)}`;
      if (sessionId) return `/chat?session=${q(sessionId)}`;
      return str(d.agentName) ? `/agents/${q(str(d.agentName)!)}` : "/tasks";
    case "mission":
    case "checkpoint":
    case "quality":
    case "playbook": {
      const m = missionId ?? str(d.group);
      return m ? `/missions/${q(m)}` : "/missions";
    }
    case "schedule":
      return missionId ? `/missions/${q(missionId)}` : "/schedules";
    case "trigger":
      return "/triggers";
    case "room": {
      const id = str(d.roomId) ?? str(rec(d.room).id);
      return id ? `/groups/${q(id)}` : "/groups";
    }
    case "artifact": {
      const id = str(d.artifactId);
      return id ? `/artifacts/${q(id)}` : "/artifacts";
    }
    case "connector":
      return "/connectors";
    case "notification":
    case "action":
      return "/notifications";
    default:
      if (taskId) return `/tasks/${q(taskId)}`;
      if (missionId) return `/missions/${q(missionId)}`;
      return "/";
  }
}

/** One browser notification per thing: a second approval does not replace the first one. */
export function browserNotificationTag(event: string, data: unknown): string {
  const d = rec(data);
  const id = str(d.requestId) ?? str(d.node) ?? str(d.taskId) ?? str(d.id) ?? str(d.sessionId) ?? "";
  return `${event}:${id}`;
}

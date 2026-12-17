/**
 * What a native push carries besides its title and body, so the Polpo mobile app can route and act
 * on it: a deep-link path (`link`), an actionable category (`categoryId`), the app-icon badge and
 * the Android channel. Pure functions: the Expo push channel calls them, the tests check them.
 *
 * Categories (registered by the mobile app with these exact ids):
 *   approval            Approve (needs Face ID / passcode on a locked phone) · Reject (opens the app)
 *   approval-choice-2   A · B · Reject   (the agent asked to pick an option: approving picks it)
 *   approval-choice-3   A · B · C · Reject
 *   decision            Take the suggestion · (tap opens the app)   — a mission decision node waits
 *   decision-2          A · B            (a branch per action)
 *   decision-3          A · B · C
 *
 * Choice actions are positional: the body lists the options as "A · label", `data.choices` lists
 * them in the same order, and the app maps action `choice-<i>` to `data.choices[i]`.
 */

/** Hints the instance resolves for a push (the pending count, the options of what is asked). */
export interface PushHints {
  /** Items waiting for a person (pending approvals + decision nodes waiting for a branch): the app-icon badge. */
  badge?: number;
  /** The options of what is asked, in order: an approval's choices (key + label) or a decision node's branches. */
  choices?: Array<{ key: string; label: string; recommended?: boolean }>;
}

/** Category ids the app registers. */
export const PUSH_CATEGORIES = {
  approval: "approval",
  approvalChoice: (n: 2 | 3) => `approval-choice-${n}` as const,
  decision: "decision",
  decisionChoice: (n: 2 | 3) => `decision-${n}` as const,
} as const;

/** Android notification channels the app creates: approvals and decisions ring louder than the rest. */
export const PUSH_CHANNELS = { default: "default", attention: "attention" } as const;

/** Most choices a push offers as buttons (Android shows at most three actions). */
export const MAX_PUSH_CHOICES = 3;

/** The positional letter shown on a choice button and in the body ("A", "B", "C"). */
export const choiceLetter = (i: number): string => String.fromCharCode(65 + (i % 26));

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : typeof v === "number" ? String(v) : undefined;
}
const seg = (s: string) => encodeURIComponent(s);

/**
 * The app path a notification about `event` opens (no scheme: the app prefixes `polpo://`), or
 * undefined when it has no target of its own. Paths match the mobile router:
 *   approvals/<id> · approvals/history · task/<id> · mission/<id> · agent/<name> · playbook/<name>
 *   decisions · schedules · triggers/<id>[/delivery/<did>] · notifications · benchmarks · connectors
 *   data[/<sourceId>] · artifacts/<id> · rooms/<id> · chat
 */
export function notificationLink(event: string, sourceData: unknown): string | undefined {
  const d = rec(sourceData);
  const task = rec(d.task);
  const taskId = str(d.taskId) ?? str(task.id);
  const missionId = str(d.missionId) ?? str(task.missionId);
  const [domain] = event.split(":");

  switch (domain) {
    case "approval": {
      const id = str(d.requestId);
      if (event === "approval:requested" && id) return `approvals/${seg(id)}`;
      if (event === "approval:auto-blocked") return taskId ? `task/${seg(taskId)}` : "approvals/history";
      return id ? `approvals/${seg(id)}` : "approvals";
    }
    case "decision": {
      if (event === "decision:made") return "decisions";
      if (str(d.status) === "awaiting" && str(d.node)) return `approvals/${seg(str(d.node)!)}`;
      const m = missionId ?? str(d.group);
      return m ? `mission/${seg(m)}` : "decisions";
    }
    case "task":
    case "assessment":
    case "escalation":
      return taskId ? `task/${seg(taskId)}` : undefined;
    case "agent": {
      if (taskId) return `task/${seg(taskId)}`;
      const name = str(d.agentName);
      return name ? `agent/${seg(name)}` : undefined;
    }
    case "mission":
    case "checkpoint":
    case "quality":
    case "playbook": {
      if (domain === "playbook" && event === "playbook:changed") {
        const name = str(d.name);
        return name ? `playbook/${seg(name)}` : undefined;
      }
      const m = missionId ?? str(d.group);
      return m ? `mission/${seg(m)}` : undefined;
    }
    case "sla": {
      const id = str(d.entityId);
      if (!id) return undefined;
      return str(d.entityType) === "mission" ? `mission/${seg(id)}` : `task/${seg(id)}`;
    }
    case "schedule": {
      // a run (triggered, completed, skipped) opens its mission; a change opens the schedules
      if ((event === "schedule:triggered" || event === "schedule:completed" || event === "schedule:skipped") && missionId) {
        return `mission/${seg(missionId)}`;
      }
      return "schedules";
    }
    case "trigger": {
      const id = str(d.triggerId) ?? str(d.id);
      if (!id) return "triggers";
      const delivery = str(d.deliveryId);
      return delivery ? `triggers/${seg(id)}/delivery/${seg(delivery)}` : `triggers/${seg(id)}`;
    }
    case "notification":
    case "action":
      return event === "notification:test" ? undefined : "notifications";
    case "benchmark":
      return "benchmarks";
    case "costs":
      // a mission's budget alert or a report linked to a mission / task opens it
      return missionId ? `mission/${seg(missionId)}` : taskId ? `task/${seg(taskId)}` : undefined;
    case "connector":
      return "connectors";
    case "data-source": {
      const id = str(d.sourceId);
      return id ? `data/${seg(id)}` : "data";
    }
    case "data-view":
      return "data";
    case "artifact": {
      const id = str(d.artifactId);
      return id ? `artifacts/${seg(id)}` : "artifacts";
    }
    case "room": {
      const id = str(d.roomId) ?? str(rec(d.room).id);
      return id ? `rooms/${seg(id)}` : undefined;
    }
    case "direct": {
      // an agent's send_notification: its task, mission or chat
      const o = rec(d.origin);
      const t = str(o.taskId);
      if (t) return `task/${seg(t)}`;
      const m = str(o.missionId);
      if (m) return `mission/${seg(m)}`;
      return str(o.sessionId) ? "chat" : undefined;
    }
    default:
      return undefined;
  }
}

export interface PushExtras {
  /** Category with action buttons, when the push asks the person something. */
  categoryId?: string;
  /** Android channel. */
  channelId: string;
  /** App-icon badge. */
  badge?: number;
  /** Lines appended to the body (the lettered options of a choice). */
  bodySuffix?: string;
  /** Extra `data` fields: link, kind, ids, choices. */
  data: Record<string, unknown>;
}

function trimChoices(choices: PushHints["choices"]): Array<{ key: string; label: string; recommended?: boolean }> {
  return (choices ?? [])
    .filter((c) => c && typeof c.key === "string" && c.key)
    .map((c) => ({ key: c.key, label: (c.label || c.key).slice(0, 60), ...(c.recommended ? { recommended: true } : {}) }));
}

function choiceLines(choices: Array<{ key: string; label: string; recommended?: boolean }>, recommendedMark: string): string {
  return choices.map((c, i) => `${choiceLetter(i)} · ${c.label}${c.recommended ? ` (${recommendedMark})` : ""}`).join("\n");
}

/**
 * Category, badge, channel and data for one notification. `hints` come from the instance
 * (pending count, options): without them the push still routes, only without buttons for choices.
 */
export function pushExtras(event: string, sourceData: unknown, hints: PushHints = {}): PushExtras {
  const d = rec(sourceData);
  const link = notificationLink(event, sourceData);
  const out: PushExtras = { channelId: PUSH_CHANNELS.default, data: {} };
  if (link) out.data.link = link;
  if (typeof hints.badge === "number" && Number.isFinite(hints.badge) && hints.badge >= 0) out.badge = Math.floor(hints.badge);

  if (event === "approval:requested" && str(d.requestId)) {
    out.channelId = PUSH_CHANNELS.attention;
    out.data.kind = "approval";
    out.data.approvalId = str(d.requestId);
    // an agent's action asked in a chat: the app can open that chat (its card is there)
    if (str(d.sessionId)) { out.data.sessionId = str(d.sessionId); out.data.chat = `chat/${seg(str(d.sessionId)!)}`; }
    const choices = trimChoices(hints.choices);
    if (choices.length >= 2 && choices.length <= MAX_PUSH_CHOICES) {
      out.categoryId = PUSH_CATEGORIES.approvalChoice(choices.length as 2 | 3);
      out.data.choices = choices;
      out.bodySuffix = choiceLines(choices, "recommended");
    } else {
      out.categoryId = PUSH_CATEGORIES.approval;
      if (choices.length > MAX_PUSH_CHOICES) out.data.choices = choices;
    }
    return out;
  }

  if (event === "decision:node" && str(d.status) === "awaiting" && str(d.group) && str(d.node)) {
    out.channelId = PUSH_CHANNELS.attention;
    out.data.kind = "decision";
    out.data.group = str(d.group);
    out.data.node = str(d.node);
    const suggested = str(d.suggested);
    if (suggested) out.data.suggested = suggested;
    const fromEvent = Array.isArray(d.branches)
      ? (d.branches as unknown[]).filter((b): b is string => typeof b === "string").map((b) => ({ key: b, label: b, ...(b === suggested ? { recommended: true } : {}) }))
      : [];
    const choices = trimChoices(hints.choices?.length ? hints.choices : fromEvent);
    if (choices.length >= 2 && choices.length <= MAX_PUSH_CHOICES) {
      out.categoryId = PUSH_CATEGORIES.decisionChoice(choices.length as 2 | 3);
      out.data.choices = choices;
      out.bodySuffix = choiceLines(choices, "suggested");
    } else if (suggested) {
      out.categoryId = PUSH_CATEGORIES.decision;
      if (choices.length) out.data.choices = choices;
    }
    return out;
  }

  return out;
}

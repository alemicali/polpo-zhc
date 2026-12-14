/**
 * APNs payloads for the native iOS app: the notification pipeline's pushes (same contract as the
 * Expo push, see push-payload.ts and docs/mobile-push.md) and the task Live Activity
 * (docs/mobile-push.md, "Live Activities"). Pure functions.
 */
import type { Notification } from "../types.js";
import { pushExtras, type PushHints } from "../push-payload.js";
import { stripMarkdown } from "../channels/expo-push.js";

/** APNs refuses larger payloads (Live Activities and alerts alike). */
export const MAX_APNS_PAYLOAD_BYTES = 4096;

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

function threadIdFor(event: string, kind: unknown, link: unknown): string {
  if (kind === "approval") return "approvals";
  if (kind === "decision") return "decisions";
  if (typeof link === "string" && link) return link.split("/").slice(0, 2).join("/");
  return event.split(":")[0] || "polpo";
}

/**
 * An alert push for one notification: `aps.alert`, badge, sound, category (the same ids as the
 * Expo push), thread, interruption level (time-sensitive when the push asks the person something)
 * and mutable-content; the routing data (link, event, approvalId, group, node, suggested,
 * choices, notificationId, …) at the top level. The body is shortened to keep under 4 KB.
 */
export function apnsAlertPayload(notification: Notification, hints?: PushHints): Record<string, unknown> {
  const extras = pushExtras(notification.sourceEvent, notification.sourceData, hints);
  const title = stripMarkdown(notification.title) ?? "";
  const plainBody = stripMarkdown(notification.body) ?? "";
  const asks = extras.data.kind === "approval" || extras.data.kind === "decision";

  const aps: Record<string, unknown> = {
    alert: { title, body: "" },
    sound: "default",
    "thread-id": threadIdFor(notification.sourceEvent, extras.data.kind, extras.data.link),
    "interruption-level": asks ? "time-sensitive" : "active",
    "mutable-content": 1,
  };
  if (extras.badge !== undefined) aps.badge = extras.badge;
  if (extras.categoryId) aps.category = extras.categoryId;

  const payload: Record<string, unknown> = {
    aps,
    notificationId: notification.id,
    event: notification.sourceEvent,
    severity: notification.severity,
    ruleId: notification.ruleId,
    timestamp: notification.timestamp,
    ...extras.data,
  };

  // the lettered options go after the text, and survive when the text must be shortened
  const suffix = extras.bodySuffix ? `\n${extras.bodySuffix}` : "";
  const setBody = (text: string) => { (aps.alert as { body: string }).body = suffix ? (text ? `${text}${suffix}` : extras.bodySuffix!) : text; };
  setBody(plainBody);
  let text = plainBody;
  while (bytes(payload) > MAX_APNS_PAYLOAD_BYTES && text.length > 0) {
    const over = bytes(payload) - MAX_APNS_PAYLOAD_BYTES;
    text = text.slice(0, Math.max(0, text.length - Math.max(over, 16) - 1)).trimEnd();
    setBody(text ? `${text}…` : "");
  }
  // still too big (huge choices): drop them, the app opens the link instead
  if (bytes(payload) > MAX_APNS_PAYLOAD_BYTES) {
    delete payload.choices;
    delete aps.category;
  }
  return payload;
}

// ── Live Activities ─────────────────────────────────────────────────────

/** `PolpoTaskAttributes.ContentState` — the keys must match the Swift struct exactly. */
export interface LiveActivityContentState {
  status: "running" | "review" | "paused" | "done" | "failed";
  line: string;
  toolCalls: number;
  /** Seconds since 1970. */
  updatedAt: number;
  /** Seconds since 1970, set when the run is over (stops the timer). */
  endedAt?: number;
}

/** `PolpoTaskAttributes` (push-to-start only). */
export interface LiveActivityAttributes {
  taskId: string;
  taskTitle: string;
  agentName: string;
  agentInitial: string;
  startedAt: number;
  link: string;
}

const TERMINAL = new Set(["done", "failed", "cancelled", "canceled", "killed"]);

/** The activity's status for a task status. */
export function liveActivityStatus(taskStatus: string): LiveActivityContentState["status"] {
  switch (taskStatus) {
    case "done": return "done";
    case "failed": case "cancelled": case "canceled": case "killed": return "failed";
    case "review": case "awaiting_approval": return "review";
    case "paused": return "paused";
    default: return "running";
  }
}

export const isTerminalForLiveActivity = (taskStatus: string) => TERMINAL.has(taskStatus);

/** One line of text: first non-empty line, Markdown marks out, at most `max` characters (as the app does). */
export function oneLine(text: unknown, max = 160): string {
  const line = String(text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const clean = line.replace(/[#*_`>]+/g, "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** What the agent is doing, one line: its last message, else its last tool and file. */
export function activityLine(activity: { summary?: string; lastTool?: string; lastFile?: string } | undefined): string {
  if (!activity) return "";
  if (activity.summary) return oneLine(activity.summary);
  if (activity.lastTool) return oneLine(`${activity.lastTool}${activity.lastFile ? ` ${String(activity.lastFile).split("/").pop()}` : ""}`);
  return "";
}

/** An update or end push for a running activity. */
export function liveActivityPayload(opts: {
  event: "update" | "end";
  state: LiveActivityContentState;
  /** Seconds since 1970. */
  now: number;
  /** Update: the system dims the activity after this many seconds without news. */
  staleAfter?: number;
  /** End: how long the final state stays on the Lock Screen. */
  dismissAfter?: number;
}): Record<string, unknown> {
  const aps: Record<string, unknown> = {
    timestamp: opts.now,
    event: opts.event,
    "content-state": contentState(opts.state),
  };
  if (opts.event === "update") aps["stale-date"] = opts.now + (opts.staleAfter ?? 300);
  else aps["dismissal-date"] = opts.now + (opts.dismissAfter ?? 15 * 60);
  return { aps };
}

/** A push-to-start push: starts the activity on a device without the app. */
export function liveActivityStartPayload(opts: {
  attributes: LiveActivityAttributes;
  state: LiveActivityContentState;
  alert: { title: string; body: string };
  now: number;
  staleAfter?: number;
}): Record<string, unknown> {
  return {
    aps: {
      timestamp: opts.now,
      event: "start",
      "attributes-type": "PolpoTaskAttributes",
      attributes: opts.attributes,
      "content-state": contentState(opts.state),
      "stale-date": opts.now + (opts.staleAfter ?? 300),
      alert: opts.alert,
    },
  };
}

/** Exactly the ContentState keys, nothing else (iOS drops updates with unknown keys). */
function contentState(s: LiveActivityContentState): Record<string, unknown> {
  return {
    status: s.status,
    line: s.line,
    toolCalls: Math.max(0, Math.floor(Number(s.toolCalls) || 0)),
    updatedAt: Math.floor(s.updatedAt),
    ...(s.endedAt !== undefined ? { endedAt: Math.floor(s.endedAt) } : {}),
  };
}

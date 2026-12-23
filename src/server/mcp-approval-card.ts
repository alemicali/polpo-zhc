/**
 * The approval card (MCP App, widgets/approval-card): requests waiting for a person — an agent's
 * action asked by the autonomy gate (what it wants to do, why it asks, where: the chat or the task)
 * or a configured approval gate — with their answers (docs/autonomy.md §4). Built from
 * GET /api/v1/approvals; the widget answers through polpo_approval_resolve. The text form is what
 * hosts without apps (and the model) read.
 */
import type { ApprovalAnswer, ApprovalRequest, ApprovalRevision } from "@polpo-ai/core";
import { REVISION_FIELD } from "@polpo-ai/core/approval-revisions";
import type { CardAppearance } from "./mcp-server/card-appearance.js";

export interface ApprovalCardItem {
  id: string;
  kind: "gate" | "action" | "intent";
  status: string;
  title: string;
  agent?: string;
  tool?: string;
  summary?: string;
  reason?: string;
  fields: Array<{ label: string; value: string }>;
  /** The arguments an "edit" starts from (actions only). */
  args?: Record<string, unknown>;
  answers: ApprovalAnswer[];
  /** A new version of an earlier request: what the person asked and what is different. */
  revision?: ApprovalRevision;
  /** Withdrawn: the request that took its place. */
  replacedBy?: string;
  requestedAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  answer?: string;
  note?: string;
  /** Where it was asked: chat or task (dashboard link). */
  where?: { kind: "chat" | "task"; link?: string };
  taskId?: string;
}

export interface ApprovalCard {
  kind: "approvals";
  key: { createdAt: number; seq: number };
  generatedAt: string;
  /** One request (by id) or the list. */
  single: boolean;
  items: ApprovalCardItem[];
  total: number;
  link?: string;
  appearance?: CardAppearance;
}

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function approvalCardItem(r: ApprovalRequest, link?: (path: string) => string | undefined): ApprovalCardItem {
  const kind = r.kind ?? "gate";
  const sessionId = r.origin?.sessionId;
  const taskId = r.origin?.taskId ?? r.taskId;
  const args = kind === "action" && r.preview?.args && typeof r.preview.args === "object" && !Array.isArray(r.preview.args) ? r.preview.args as Record<string, unknown> : undefined;
  return {
    id: r.id, kind, status: r.status,
    title: short(r.preview?.title ?? r.gateName, 200),
    ...(r.origin?.agent ? { agent: r.origin.agent } : {}),
    ...(r.preview?.tool ? { tool: r.preview.tool } : {}),
    ...(r.preview?.summary ? { summary: short(r.preview.summary, 600) } : {}),
    ...(r.decision?.reason ? { reason: short(r.decision.reason, 300) } : {}),
    fields: (r.preview?.fields ?? []).filter((f) => !(r.preview?.revision?.asked && f.label === REVISION_FIELD)).slice(0, 12).map((f) => ({ label: f.label, value: short(f.value, 400) })),
    ...(args ? { args } : {}),
    answers: kind === "gate" ? ["once", "no"] : [...new Set<ApprovalAnswer>([...(r.answers ?? ["once", "always", "edit"]).filter((a) => a !== "no"), "revise", "no"])],
    ...(r.preview?.revision ? { revision: r.preview.revision } : {}),
    ...(r.resolution?.replacedBy ? { replacedBy: r.resolution.replacedBy } : {}),
    requestedAt: r.requestedAt,
    ...(r.resolvedAt ? { resolvedAt: r.resolvedAt } : {}),
    ...(r.resolvedBy ? { resolvedBy: r.resolvedBy } : {}),
    ...(r.resolution?.answer ? { answer: r.resolution.answer } : {}),
    ...(r.note ? { note: short(r.note, 300) } : {}),
    ...(sessionId ? { where: { kind: "chat" as const, ...(link?.(`/chat?session=${encodeURIComponent(sessionId)}`) ? { link: link(`/chat?session=${encodeURIComponent(sessionId)}`) } : {}) } }
      : taskId ? { where: { kind: "task" as const, ...(link?.(`/tasks/${encodeURIComponent(taskId)}`) ? { link: link(`/tasks/${encodeURIComponent(taskId)}`) } : {}) } } : {}),
    ...(taskId ? { taskId } : {}),
  };
}

export function buildApprovalCard(o: { requests: ApprovalRequest[]; single: boolean; key: ApprovalCard["key"]; link?: string; linkFor?: (path: string) => string | undefined; limit?: number }): ApprovalCard {
  const limit = o.limit ?? 10;
  return {
    kind: "approvals", key: o.key, generatedAt: new Date().toISOString(), single: o.single,
    items: o.requests.slice(0, limit).map((r) => approvalCardItem(r, o.linkFor)),
    total: o.requests.length,
    ...(o.link ? { link: o.link } : {}),
  };
}

export function approvalCardText(c: ApprovalCard): string {
  if (c.items.length === 0) return `Nothing is waiting for a decision.${c.link ? ` ${c.link}` : ""}`;
  const lines = c.items.map((i) => {
    const head = `- [${i.id}] ${i.status.toUpperCase()} ${i.kind === "action" ? "action" : i.kind}: ${i.title}${i.agent ? ` (${i.agent})` : ""}`;
    const more: string[] = [];
    if (i.revision) more.push(`  version ${i.revision.number}${i.revision.asked ? `, the person asked: ${short(i.revision.asked.replace(/\s+/g, " "), 300)}` : ""}`);
    for (const c of i.revision?.changes ?? []) more.push(`  changed ${c.label}: ${c.before ? short(c.before.replace(/\s+/g, " "), 120) : "(new)"} → ${c.after ? short(c.after.replace(/\s+/g, " "), 120) : "(gone)"}`);
    if (i.replacedBy) more.push(`  replaced by: ${i.replacedBy}`);
    if (i.reason) more.push(`  why: ${i.reason}`);
    for (const f of i.fields.slice(0, 6)) more.push(`  ${f.label}: ${short(f.value.replace(/\s+/g, " "), 160)}`);
    if (i.where) more.push(`  asked in: ${i.where.kind}${i.where.link ? ` ${i.where.link}` : ""}`);
    if (i.status === "pending") more.push(`  answers: ${i.answers.join(", ")} (polpo_approval_resolve)`);
    else if (i.answer || i.note) more.push(`  answered: ${i.answer ?? i.status}${i.resolvedBy ? ` by ${i.resolvedBy}` : ""}${i.note ? ` — ${i.note}` : ""}`);
    return [head, ...more].join("\n");
  });
  const rest = c.total > c.items.length ? `\n(${c.total - c.items.length} more)` : "";
  return `${lines.join("\n")}${rest}${c.link ? `\n${c.link}` : ""}`;
}

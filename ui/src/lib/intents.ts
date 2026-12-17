/** Intents in the UI (docs/autonomy.md §5): labels and one-line summaries. */
import type { Intent, IntentScope, IntentStatus } from "@polpo-ai/react";

export const INTENT_STATUS_LABEL: Record<IntentStatus, string> = {
  proposed: "Waiting for you", approved: "Approved", rejected: "Not approved", active: "Active",
  completed: "Done", expired: "Expired", revoked: "Revoked", deviated: "Stopped (left its scope)",
};

const CLOSED: IntentStatus[] = ["rejected", "completed", "expired", "revoked"];
export const intentIsOpen = (i: Intent) => !CLOSED.includes(i.status);

export function intentScopeLine(s: IntentScope): string {
  return [
    s.tools?.length ? s.tools.join(", ") : "", s.effects?.length ? s.effects.join(", ") : "", s.domains?.length ? s.domains.join(", ") : "",
    s.recipients?.length ? `to ${s.recipients.length === 1 ? s.recipients[0] : `${s.recipients.length} people`}` : "",
    s.expiresAt ? `until ${new Date(s.expiresAt).toLocaleString()}` : "",
  ].filter(Boolean).join(" · ");
}

export function intentUsageLine(i: Intent): string {
  const s = i.scope;
  return [
    s.maxActions !== undefined ? `${i.usage.actions}/${s.maxActions} actions` : `${i.usage.actions} actions`,
    s.maxIrreversible ? `${i.usage.irreversible}/${s.maxIrreversible} irreversible` : "",
    s.maxSpend !== undefined ? `spent ${i.usage.spent ?? 0}/${s.maxSpend}` : "",
    i.progress ? `step ${i.progress.step}${i.progress.of ? `/${i.progress.of}` : ""}` : "",
  ].filter(Boolean).join(" · ");
}

export const listFromText = (t: string): string[] => t.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);

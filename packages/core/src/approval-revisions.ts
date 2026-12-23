/**
 * New versions of an approval request (docs/autonomy.md §4, "Asking for changes"): the person says
 * what to change instead of a plain no, the agent asks again, and the new request takes the place of
 * the old one — it says which version it is, what the person asked and what is different.
 *
 * Pure: no I/O.
 */
import type { ApprovalPreview, ApprovalRequest, ApprovalRevision } from "./types.js";
import { recipientsOf } from "./intents.js";

/** The preview field with what the person asked, for clients that only show the fields. */
export const REVISION_FIELD = "You asked for";
const MAX_VALUE = 600;
const MAX_CHANGES = 8;
/** What a client sends when the person wrote nothing. */
const EMPTY_NOTE = /^(no|rejected( from mobile)?|refused|not approved)?[.!]?$/i;

/** The person's own words in a request's note (undefined: they wrote nothing). */
export function personNote(note: string | undefined): string | undefined {
  const n = note?.trim();
  return n && !EMPTY_NOTE.test(n) ? n : undefined;
}

/** The person asked for a new version of this request (nothing ran). */
export const askedForChanges = (r: Pick<ApprovalRequest, "status" | "resolution">): boolean => r.status === "rejected" && r.resolution?.answer === "revise";

const cut = (s: string) => (s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE - 1)}…` : s);
const same = (a: string | undefined, b: string | undefined) => (a ?? "").replace(/\s+/g, " ").trim() === (b ?? "").replace(/\s+/g, " ").trim();

/** What is different between two previews, in reading order. */
export function previewChanges(before: ApprovalPreview | undefined, after: ApprovalPreview | undefined): NonNullable<ApprovalRevision["changes"]> {
  const rows = (p: ApprovalPreview | undefined) => {
    const out = new Map<string, string>();
    if (!p) return out;
    // an intent's title is "Name proposes: goal"
    out.set("What it does", p.title.replace(/^.*? proposes: /, ""));
    if (p.summary) out.set("Result", p.summary);
    for (const f of p.fields ?? []) {
      // the expiry moves with every version: it is in the limits, not a change to read
      if (f.label === REVISION_FIELD || /^until$/i.test(f.label)) continue;
      out.set(f.label.replace(/^must show:\s*/i, ""), f.value);
    }
    return out;
  };
  const a = rows(before), b = rows(after);
  const out: NonNullable<ApprovalRevision["changes"]> = [];
  for (const [label, value] of b) {
    const old = a.get(label);
    if (!same(old, value)) out.push({ label, ...(old !== undefined ? { before: cut(old) } : {}), after: cut(value) });
  }
  for (const [label, value] of a) if (!b.has(label)) out.push({ label, before: cut(value) });
  return out.slice(0, MAX_CHANGES);
}

/** The preview of a request that follows `previous`: its version, what was asked, what changed. */
export function revisedPreview(previous: ApprovalRequest, preview: ApprovalPreview): ApprovalPreview {
  // still waiting when it was asked again: what the person asked for earlier in the chain stands
  const asked = previous.status === "rejected" ? personNote(previous.note) : previous.status === "approved" ? undefined : previous.preview?.revision?.asked;
  const changes = previewChanges(previous.preview, preview);
  return {
    ...preview,
    fields: [...(asked ? [{ label: REVISION_FIELD, value: cut(asked) }] : []), ...(preview.fields ?? [])],
    revision: {
      number: (previous.preview?.revision?.number ?? 1) + 1,
      previousId: previous.id,
      ...(asked ? { asked: cut(asked) } : {}),
      ...(changes.length ? { changes } : {}),
    },
  };
}

/** Arguments that say what a call is about (which message, listing, file, agent), not what it says. */
const TARGET_KEY = /(^|_)(ids?|uid|slug|url|link|path|files?|image|photo|video|agent|channel|account|chat|thread|sku)$/i;
const CAMEL_TARGET_KEY = /(Id|Ids|Url|Path|Name)$/;
const targetOf = (args: Record<string, unknown>): Map<string, string> => {
  const out = new Map<string, string>();
  const people = recipientsOf(args);
  if (people.length) out.set("recipients", [...new Set(people.map((p) => p.toLowerCase()))].sort().join(","));
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null || v === "" || k.startsWith("__")) continue;
    if (TARGET_KEY.test(k) || CAMEL_TARGET_KEY.test(k)) out.set(k, JSON.stringify(v));
  }
  return out;
};

/**
 * Two calls of the same tool about the same thing (same recipient, same listing, same file), so
 * that the later one is a new version of the earlier. Calls that do not say what they are about
 * are never the same.
 */
export function sameActionTarget(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const x = targetOf(a as Record<string, unknown>), y = targetOf(b as Record<string, unknown>);
  return x.size > 0 && x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
}

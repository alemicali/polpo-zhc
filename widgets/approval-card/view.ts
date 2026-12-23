/**
 * The approval card's view: DOM from a card (src/server/mcp-approval-card.ts) with no host wiring,
 * so it can be tested in a DOM. main.ts connects it to the MCP host.
 */
import type { ApprovalCard, ApprovalCardItem } from "../../src/server/mcp-approval-card.js";

export const STRINGS = {
  en: {
    title: "Waiting for you", one: "Approval", none: "Nothing is waiting for a decision.", refresh: "Read again", openDashboard: "Open in the dashboard",
    once: "Approve", always: "Always", edit: "Edit", revise: "Ask for changes", no: "No", run: "Run with these", back: "Back", dont: "Don't do it", send: "Send",
    revisePlaceholder: "What to change, e.g. offer 89 instead of 109", version: (n: number) => `Version ${n}`, asked: "You asked", changed: "What changed", added: "new", removed: "removed",
    notePlaceholder: "Why not, or what to do instead (optional)", why: "Why it asks", inChat: "Asked in a chat", inTask: "Asked in a task",
    action: "Action", gate: "Gate", intent: "Plan", pending: "Waiting", approved: "Approved", rejected: "Refused", timeout: "Expired", revised: "Changes asked", replaced: "Replaced", withdrawn: "Withdrawn",
    answered: (a: string, by?: string) => `${a}${by ? ` by ${by}` : ""}`, more: (n: number) => `${n} more in the dashboard`,
    invalid: "The arguments must be a JSON object", error: "Could not load the card", superseded: "There is a newer card for this below",
  },
  it: {
    title: "In attesa di te", one: "Approvazione", none: "Non c'è niente da decidere.", refresh: "Rileggi", openDashboard: "Apri nella dashboard",
    once: "Approva", always: "Sempre", edit: "Modifica", revise: "Chiedi modifiche", no: "No", run: "Esegui così", back: "Indietro", dont: "Non farlo", send: "Invia",
    revisePlaceholder: "Cosa cambiare, es. proponi 89 invece di 109", version: (n: number) => `Versione ${n}`, asked: "Hai chiesto", changed: "Cosa è cambiato", added: "nuovo", removed: "tolto",
    notePlaceholder: "Perché no, o cosa fare invece (facoltativo)", why: "Perché chiede", inChat: "Chiesto in una chat", inTask: "Chiesto in un task",
    action: "Azione", gate: "Gate", intent: "Piano", pending: "In attesa", approved: "Approvata", rejected: "Rifiutata", timeout: "Scaduta", revised: "Modifiche chieste", replaced: "Sostituita", withdrawn: "Ritirata",
    answered: (a: string, by?: string) => `${a}${by ? ` da ${by}` : ""}`, more: (n: number) => `altre ${n} nella dashboard`,
    invalid: "Gli argomenti devono essere un oggetto JSON", error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export type Answer = { id: string; decision: "approve" | "reject"; answer?: "once" | "always" | "edit" | "revise"; editedArgs?: Record<string, unknown>; note?: string };

export interface ViewEnv {
  card?: ApprovalCard;
  error?: string;
  locale?: string;
  busy: boolean;
  superseded: boolean;
  /** The request being edited or refused, and what is typed. */
  editing?: { id: string; mode: "edit" | "revise" | "no"; text: string };
  onAnswer?: (a: Answer) => void;
  onMode?: (editing: ViewEnv["editing"]) => void;
  /** What is typed in the edit / note field (kept across renders). */
  onType?: (text: string) => void;
  onRefresh?: () => void;
  onLink?: (url: string) => void;
}

let env: ViewEnv = { busy: false, superseded: false };

type Child = Node | string | false | null | undefined;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k === "class") el.className = String(v);
    else if (k === "value") (el as HTMLInputElement).value = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== false && c !== null && c !== undefined) el.append(c);
  return el;
}

const statusChip = (i: ApprovalCardItem, str: Strings) => {
  const revised = i.status === "rejected" && i.answer === "revise";
  const cls = i.status === "pending" || revised ? "chip-warning" : i.status === "approved" ? "chip-success" : i.status === "withdrawn" ? "" : "chip-danger";
  const label = i.status === "pending" ? str.pending : i.status === "approved" ? str.approved : revised ? str.revised : i.status === "rejected" ? str.rejected
    : i.status === "withdrawn" ? (i.replacedBy ? str.replaced : str.withdrawn) : str.timeout;
  return h("span", { class: `chip chip-sm ${cls}`, "data-status": i.status }, label);
};

function answers(i: ApprovalCardItem, str: Strings): HTMLElement {
  const disabled = env.busy || env.superseded;
  const ed = env.editing?.id === i.id ? env.editing : undefined;
  if (ed?.mode === "edit") {
    const area = h("textarea", { class: "edit", "aria-label": str.edit, oninput: (e: Event) => env.onType?.((e.target as HTMLTextAreaElement).value) });
    area.value = ed.text;
    return h("div", { class: "stack" }, area, h("div", { class: "actions" },
      h("button", { class: "btn btn-primary btn-sm", disabled, onclick: () => {
        let args: unknown;
        try { args = JSON.parse(area.value); } catch { args = undefined; }
        if (!args || typeof args !== "object" || Array.isArray(args)) { alertInvalid(area, str); return; }
        env.onAnswer?.({ id: i.id, decision: "approve", answer: "edit", editedArgs: args as Record<string, unknown> });
      } }, str.run),
      h("button", { class: "btn btn-sm", disabled, onclick: () => env.onMode?.(undefined) }, str.back)));
  }
  if (ed?.mode === "revise") {
    const area = h("textarea", { class: "note area", placeholder: str.revisePlaceholder, "aria-label": str.revise, oninput: (e: Event) => env.onType?.((e.target as HTMLTextAreaElement).value) });
    area.value = ed.text;
    return h("div", { class: "stack" }, area, h("div", { class: "actions" },
      h("button", { class: "btn btn-primary btn-sm", disabled, "data-answer": "send-changes", onclick: () => {
        const note = area.value.trim();
        if (!note) { area.setAttribute("aria-invalid", "true"); area.focus(); return; }
        env.onAnswer?.({ id: i.id, decision: "reject", answer: "revise", note });
      } }, str.send),
      h("button", { class: "btn btn-sm", disabled, onclick: () => env.onMode?.(undefined) }, str.back)));
  }
  if (ed?.mode === "no") {
    const input = h("input", { class: "note", placeholder: str.notePlaceholder, "aria-label": str.notePlaceholder, value: ed.text,
      oninput: (e: Event) => env.onType?.((e.target as HTMLInputElement).value) });
    return h("div", { class: "stack" }, input, h("div", { class: "actions" },
      h("button", { class: "btn btn-primary btn-sm", disabled, onclick: () => env.onAnswer?.({ id: i.id, decision: "reject", note: input.value.trim() || "No" }) }, str.dont),
      h("button", { class: "btn btn-sm", disabled, onclick: () => env.onMode?.(undefined) }, str.back)));
  }
  return h("div", { class: "actions" },
    i.answers.includes("once") ? h("button", { class: "btn btn-primary btn-sm", disabled, "data-answer": "once", onclick: () => env.onAnswer?.({ id: i.id, decision: "approve", ...(i.kind === "gate" ? {} : { answer: "once" as const }) }) }, str.once) : null,
    i.answers.includes("always") && i.kind !== "gate" ? h("button", { class: "btn btn-sm", disabled, "data-answer": "always", onclick: () => env.onAnswer?.({ id: i.id, decision: "approve", answer: "always" }) }, str.always) : null,
    i.answers.includes("edit") && i.args ? h("button", { class: "btn btn-sm", disabled, "data-answer": "edit", onclick: () => env.onMode?.({ id: i.id, mode: "edit", text: JSON.stringify(i.args, null, 2) }) }, str.edit) : null,
    i.answers.includes("revise") ? h("button", { class: "btn btn-sm", disabled, "data-answer": "revise", onclick: () => env.onMode?.({ id: i.id, mode: "revise", text: "" }) }, str.revise) : null,
    i.answers.includes("no") ? h("button", { class: "btn btn-sm", disabled, "data-answer": "no", onclick: () => env.onMode?.({ id: i.id, mode: "no", text: "" }) }, str.no) : null);
}

function alertInvalid(el: HTMLElement, str: Strings): void {
  el.setAttribute("aria-invalid", "true");
  el.title = str.invalid;
}

/** A new version: its number, what the person asked, what is different from the one before. */
function revisionView(i: ApprovalCardItem, str: Strings): HTMLElement | null {
  const r = i.revision;
  if (!r) return null;
  return h("div", { class: "revision", "data-version": r.number },
    h("div", { class: "revision-head" }, str.version(r.number)),
    r.asked ? h("p", { class: "small" }, `${str.asked}: «${r.asked}»`) : null,
    r.changes?.length ? h("dl", { class: "facts" }, ...r.changes.flatMap((c) => [
      h("dt", {}, c.label),
      h("dd", {}, c.before !== undefined ? h("del", {}, c.before) : h("span", { class: "muted" }, `(${str.added}) `), c.before !== undefined ? " " : "",
        c.after !== undefined ? h("ins", {}, c.after) : h("span", { class: "muted" }, `(${str.removed})`)),
    ])) : null);
}

function itemView(i: ApprovalCardItem, str: Strings): HTMLElement {
  const kindLabel = i.kind === "action" ? str.action : i.kind === "intent" ? str.intent : str.gate;
  return h("div", { class: "item", "data-request": i.id },
    h("div", { class: "head" },
      h("div", { class: "who" },
        h("div", { class: "name" }, i.title),
        h("div", { class: "role" }, [kindLabel, i.agent, i.tool].filter(Boolean).join(" · "))),
      statusChip(i, str)),
    revisionView(i, str),
    i.summary ? h("p", { class: "prose small" }, i.summary) : null,
    i.fields.length ? h("dl", { class: "facts" }, ...i.fields.flatMap((f) => [h("dt", {}, f.label), h("dd", { class: "mono" }, f.value)])) : null,
    i.reason ? h("div", { class: "why" }, `${str.why}: ${i.reason}`) : null,
    i.where ? (i.where.link
      ? h("button", { class: "link", onclick: () => env.onLink?.(i.where!.link!) }, i.where.kind === "chat" ? str.inChat : str.inTask)
      : h("div", { class: "muted small" }, i.where.kind === "chat" ? str.inChat : str.inTask)) : null,
    i.status === "pending" ? answers(i, str)
      : h("div", { class: "muted small" }, str.answered(i.answer === "revise" ? str.revised : i.status === "withdrawn" ? (i.replacedBy ? str.replaced : str.withdrawn) : i.answer ?? i.status, i.resolvedBy), i.note ? ` — ${i.note}` : ""));
}

export function approvalView(c: ApprovalCard, str: Strings): HTMLElement {
  const more = c.total - c.items.length;
  return h("div", { class: "card", "data-view": "approvals" },
    h("div", { class: "head" },
      h("div", { class: "who" }, h("div", { class: "name" }, c.single ? str.one : str.title)),
      !c.single && c.total ? h("span", { class: "chip chip-warning" }, String(c.total)) : null),
    c.items.length ? h("div", {}, ...c.items.map((i) => itemView(i, str))) : h("p", { class: "muted small empty" }, str.none),
    h("div", { class: "actions" },
      c.link ? h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onLink?.(c.link!) }, more > 0 ? str.more(more) : str.openDashboard) : null,
      h("button", { class: "btn", disabled: env.superseded || env.busy, onclick: () => env.onRefresh?.() }, str.refresh)));
}

export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(next.locale);
  const body = next.error && !next.card
    ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${next.error}`))
    : next.card
      ? approvalView(next.card, str)
      : h("div", { class: "card" }, h("div", { class: "sk sk-line" }), h("div", { class: "sk sk-line" }));
  root.replaceChildren(
    ...(next.superseded ? [h("div", { class: "banner" }, str.superseded)] : []),
    ...(next.error && next.card ? [h("p", { class: "danger small" }, next.error)] : []),
    body,
  );
}

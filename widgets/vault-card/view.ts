/**
 * The vault card's view: DOM from a card (src/server/mcp-vault-card.ts) with no host wiring, so it
 * can be tested in a DOM. main.ts connects it to the MCP host.
 *
 *   addresses   one line each, then P.IVA / CF / PEC / SDI
 *   cards       brand •••• last4, expiry (expired badge), cardholder, approval rule, billing address
 *   others      type and field names only
 *   payments    the latest card payments: date, agent, site, amount, outcome, auto / person
 */
import type { VaultCard, VaultCardAddress, VaultCardOther, VaultCardPayment, VaultCardPaymentCard } from "../../src/server/mcp-vault-card.js";

export const STRINGS = {
  en: {
    title: (agent: string) => `${agent}'s vault`, addresses: "Addresses", cards: "Payment cards", others: "Other credentials", payments: "Latest card payments",
    refresh: "Refresh", ask: "Ask about it", open: "Open", openDashboard: "Open in the dashboard", back: "Whole vault",
    expires: (e: string) => `exp ${e}`, expired: "Expired", shared: (from: string) => `shared from ${from}`, noFields: "no fields", empty: "No vault entries yet.",
    approvalAlways: "Always ask", approvalBelow: (amount: string) => `Automatic below ${amount}`, billing: (s: string) => `Billing address: ${s}`,
    noPayments: "No card payments yet.", noAmount: "no amount", unknownSite: "unknown site", auto: "auto", person: "person",
    outcome: { pending: "Pending", approved: "Approved", filled: "Paid", fill_failed: "Fill failed", rejected: "Rejected", expired: "Expired" } as Record<string, string>,
    note: "Give agents a dedicated virtual card with a spending limit. 3-D Secure confirmations still go to the owner's phone.",
    error: "Could not load the card", superseded: "There is a newer card for this below",
    askText: (agent: string, service?: string) => (service ? `Tell me about ${agent}'s vault entry ${service}: what is it for, and how has it been used?` : `What is in ${agent}'s vault, and which card payments did it make lately?`),
  },
  it: {
    title: (agent: string) => `Vault di ${agent}`, addresses: "Indirizzi", cards: "Carte di pagamento", others: "Altre credenziali", payments: "Ultimi pagamenti con carta",
    refresh: "Aggiorna", ask: "Chiedi", open: "Apri", openDashboard: "Apri nella dashboard", back: "Tutto il vault",
    expires: (e: string) => `scad. ${e}`, expired: "Scaduta", shared: (from: string) => `condivisa da ${from}`, noFields: "nessun campo", empty: "Ancora nessuna voce nel vault.",
    approvalAlways: "Chiedi sempre", approvalBelow: (amount: string) => `Automatica sotto ${amount}`, billing: (s: string) => `Indirizzo di fatturazione: ${s}`,
    noPayments: "Ancora nessun pagamento con carta.", noAmount: "nessun importo", unknownSite: "sito sconosciuto", auto: "auto", person: "persona",
    outcome: { pending: "In attesa", approved: "Approvato", filled: "Pagato", fill_failed: "Compilazione fallita", rejected: "Rifiutato", expired: "Scaduto" } as Record<string, string>,
    note: "Agli agenti dai una carta virtuale dedicata con un limite di spesa. Le conferme 3-D Secure arrivano comunque sul telefono del titolare.",
    error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
    askText: (agent: string, service?: string) => (service ? `Parlami della voce ${service} nel vault di ${agent}: a cosa serve e come è stata usata?` : `Cosa c'è nel vault di ${agent}, e quali pagamenti con carta ha fatto di recente?`),
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: VaultCard;
  error?: string;
  locale?: string;
  full: boolean;
  canFullscreen: boolean;
  busy: boolean;
  superseded: boolean;
  onOpen?: () => void;
  onAsk?: () => void;
  onRefresh?: () => void;
  onLink?: (url: string) => void;
  /** Switch the card: one entry, or the whole vault (no service). */
  onShow?: (service?: string) => void;
}

let env: ViewEnv = { full: false, canFullscreen: false, busy: false, superseded: false };

type Child = Node | string | false | null | undefined;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k === "class") el.className = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== false && c !== null && c !== undefined) el.append(c);
  return el;
}

const money = (amount: number, currency: string | undefined, locale?: string) => {
  try { return currency ? new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount) : amount.toFixed(2); } catch { return `${amount.toFixed(2)} ${currency ?? ""}`.trim(); }
};
const when = (iso: string, locale?: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }); };
const OUTCOME_CHIP: Record<string, string> = { pending: "chip-warning", approved: "chip-info", filled: "chip-success", fill_failed: "chip-danger", rejected: "chip-danger", expired: "" };

function entryName(str: Strings, service: string, label: string | undefined, sharedFrom: string | undefined, c: VaultCard): HTMLElement {
  const name = label ?? service;
  return h("div", { class: "name" },
    c.service ? name : h("button", { class: "link-btn", disabled: env.superseded || env.busy, onclick: () => env.onShow?.(service) }, name),
    label ? h("span", { class: "muted mono small" }, ` ${service}`) : null,
    sharedFrom ? h("span", { class: "chip chip-sm" }, str.shared(sharedFrom)) : null);
}

export function addressView(str: Strings, a: VaultCardAddress, c: VaultCard): HTMLElement {
  return h("div", { class: "row", "data-address": a.service },
    h("div", { class: "row-main" },
      entryName(str, a.service, a.label, a.sharedFrom, c),
      a.line ? h("div", { class: "small address-line" }, a.line) : null,
      a.fiscal.length ? h("div", { class: "fiscal" }, ...a.fiscal.map((f) => h("span", { class: "fiscal-item small", "data-fiscal": f.label }, h("span", { class: "muted" }, `${f.label} `), h("span", { class: "mono" }, f.value)))) : null,
      env.full && (a.phone || a.email) ? h("div", { class: "muted small" }, [a.phone, a.email].filter(Boolean).join(" · ")) : null));
}

export function paymentCardView(str: Strings, k: VaultCardPaymentCard, c: VaultCard): HTMLElement {
  const rule = k.approval === "threshold" && k.autoApproveBelow ? str.approvalBelow(money(k.autoApproveBelow.amount, k.autoApproveBelow.currency, env.locale)) : str.approvalAlways;
  return h("div", { class: "row", "data-card": k.service },
    h("div", { class: "row-main" },
      entryName(str, k.service, k.label, k.sharedFrom, c),
      h("div", { class: "pan" }, h("span", { class: "brand" }, k.brandName), h("span", { class: "mono" }, ` •••• ${k.last4 || "????"}`)),
      h("div", { class: "muted small" }, [k.expiry ? str.expires(k.expiry) : "", k.cardholder ?? ""].filter(Boolean).join(" · ")),
      k.billingAddress ? h("div", { class: "muted small" }, str.billing(k.billingAddress)) : null),
    h("span", { class: "chips" },
      k.expired ? h("span", { class: "chip chip-sm chip-danger", "data-expired": "yes" }, str.expired) : null,
      h("span", { class: `chip chip-sm ${k.approval === "threshold" ? "chip-info" : ""}`, "data-approval": k.approval }, rule)));
}

export function otherView(str: Strings, o: VaultCardOther, c: VaultCard): HTMLElement {
  return h("div", { class: "row", "data-entry": o.service },
    h("div", { class: "row-main" },
      entryName(str, o.service, o.label, o.sharedFrom, c),
      h("div", { class: "muted small" }, h("span", { class: "chip chip-sm type-chip" }, o.type), ` ${o.fields.join(", ") || str.noFields}`)));
}

export function paymentView(str: Strings, p: VaultCardPayment): HTMLElement {
  return h("div", { class: "row", "data-payment": p.at },
    h("div", { class: "row-main" },
      h("div", { class: "small" }, h("strong", {}, p.amount !== undefined ? money(p.amount, p.currency, env.locale) : str.noAmount), ` · ${p.host ?? str.unknownSite}`),
      h("div", { class: "muted small" }, `${when(p.at, env.locale)} · ${p.agent} · ${p.brandName} •••• ${p.last4 || "????"}`)),
    h("span", { class: "chips" },
      h("span", { class: `chip chip-sm ${OUTCOME_CHIP[p.outcome] ?? ""}`, "data-outcome": p.outcome }, str.outcome[p.outcome] ?? p.outcome),
      p.approvedBy ? h("span", { class: "chip chip-sm", "data-approved-by": p.approvedBy }, p.approvedBy === "auto" ? str.auto : str.person) : null));
}

const section = (title: string, ...rows: Child[]) => h("section", { class: "vault-section" }, h("div", { class: "section-title" }, title), h("div", { class: "requests" }, ...rows));

export function vaultView(c: VaultCard, str: Strings): HTMLElement {
  const nothing = !c.addresses.length && !c.cards.length && !c.others.length;
  const showPayments = !c.service || c.cards.length > 0;
  return h("div", { class: env.full ? "full" : "card", "data-view": c.service ? "entry" : "vault" },
    h("div", { class: "head" }, h("div", { class: "who" }, h("div", { class: "name" }, str.title(c.agent)), c.service ? h("div", { class: "role" }, c.service) : null)),
    nothing ? h("p", { class: "muted small empty" }, str.empty) : null,
    c.addresses.length ? section(str.addresses, ...c.addresses.map((a) => addressView(str, a, c))) : null,
    c.cards.length ? section(str.cards, ...c.cards.map((k) => paymentCardView(str, k, c))) : null,
    c.cards.length ? h("p", { class: "muted small note", "data-note": "cards" }, str.note) : null,
    c.others.length ? section(str.others, ...c.others.map((o) => otherView(str, o, c))) : null,
    showPayments ? section(str.payments, ...(c.payments.length ? c.payments.map((p) => paymentView(str, p)) : [h("p", { class: "muted small empty" }, str.noPayments)])) : null,
    h("div", { class: "actions" },
      c.link ? h("button", { class: "btn btn-primary", disabled: env.superseded, onclick: () => env.onLink?.(c.link!) }, str.openDashboard) : null,
      env.canFullscreen && !env.full ? h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onOpen?.() }, str.open) : null,
      c.service ? h("button", { class: "btn", disabled: env.superseded || env.busy, onclick: () => env.onShow?.() }, str.back) : null,
      h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onAsk?.() }, str.ask),
      h("button", { class: "btn", disabled: env.superseded || env.busy, onclick: () => env.onRefresh?.() }, str.refresh)));
}

/** Draw the card into root. */
export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(next.locale);
  root.className = next.superseded ? "is-superseded" : "";
  const body = next.error && !next.card
    ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${next.error}`))
    : next.card
      ? vaultView(next.card, str)
      : h("div", { class: "card", "aria-busy": "true" }, h("div", { class: "sk sk-line" }), h("div", { class: "sk sk-line" }));
  root.replaceChildren(
    ...(next.superseded ? [h("div", { class: "banner" }, str.superseded)] : []),
    ...(next.error && next.card ? [h("p", { class: "danger small" }, next.error)] : []),
    body,
  );
}

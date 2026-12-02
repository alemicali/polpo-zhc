/**
 * Payment cards and addresses in the vault (entry types "card" and "address").
 *
 * Both are stored like every vault entry (credentials encrypted at rest, per-agent ownership,
 * sharing through allowedAgents). What differs is who may see what:
 *
 * - address: low sensitivity. Its fields (name, company, street, postal code, city, province,
 *   country, phone, email and the Italian invoicing fields P.IVA, codice fiscale, PEC, codice SDI)
 *   may be shown to the model in full when an agent asks, and to people everywhere.
 * - card: the number (PAN) and the CVV never leave the server after save: not to the model, logs,
 *   task results, events, SSE, MCP outputs or the dashboard. Everywhere a card is shown it is the
 *   masked view { label, brand, last4, expiry, cardholder }. Only browser_autofill types the secrets
 *   into a page, after the card's approval rule allowed the payment.
 *
 * Card settings that are not secret travel in the same credentials record (no store change):
 * `approval` ("always" | "threshold"), `autoApproveBelow` (an amount) and `autoApproveCurrency`
 * (ISO 4217), `billingAddress` (the service of an address entry of the same owner).
 *
 * Runtime-agnostic: no Node APIs (the dashboard and the server share it).
 */
import type { VaultEntry } from "./types.js";

// ─── Field names ─────────────────────────────────────

/** The fields of an address entry, in display order. */
export const VAULT_ADDRESS_FIELDS = [
  "fullName", "company", "line1", "line2", "postalCode", "city", "province", "country", "phone", "email",
  "vatNumber", "taxCode", "pec", "sdiCode",
] as const;
export type VaultAddressField = (typeof VAULT_ADDRESS_FIELDS)[number];

/** People-facing names of the address fields (English UI; the Italian invoicing names in brackets). */
export const VAULT_ADDRESS_FIELD_LABELS: Record<VaultAddressField, string> = {
  fullName: "Full name",
  company: "Company (ragione sociale)",
  line1: "Address line 1",
  line2: "Address line 2",
  postalCode: "Postal code (CAP)",
  city: "City",
  province: "Province / region",
  country: "Country (ISO code)",
  phone: "Phone",
  email: "Email",
  vatNumber: "VAT number (P.IVA)",
  taxCode: "Tax code (codice fiscale)",
  pec: "PEC",
  sdiCode: "SDI code (codice destinatario)",
};

/** The fields of a card entry a person enters. */
export const VAULT_CARD_FIELDS = ["cardholder", "number", "expiry", "cvv"] as const;
/** Card fields that never leave the server after save (the model, logs, the dashboard). */
export const VAULT_CARD_SECRET_FIELDS = ["number", "cvv"] as const;
/** Card settings kept in the credentials record (not secret). */
export const VAULT_CARD_SETTING_FIELDS = ["brand", "approval", "autoApproveBelow", "autoApproveCurrency", "billingAddress"] as const;

/** True for a key whose value nobody but browser_autofill may read (a card's number and CVV). */
export function isProtectedVaultKey(type: string | undefined, key: string): boolean {
  return type === "card" && (VAULT_CARD_SECRET_FIELDS as readonly string[]).includes(key);
}

// ─── Card number ─────────────────────────────────────

export type CardBrand = "visa" | "mastercard" | "amex" | "discover" | "diners" | "jcb" | "unionpay" | "maestro" | "unknown";

/** People-facing brand names. */
export const CARD_BRAND_LABELS: Record<CardBrand, string> = {
  visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", diners: "Diners Club",
  jcb: "JCB", unionpay: "UnionPay", maestro: "Maestro", unknown: "Card",
};

/** The digits of a card number as people write it ("4111 1111-1111 1111" → "4111111111111111"). */
export function normalizeCardNumber(value: string): string {
  return String(value ?? "").replace(/[\s.\-]/g, "");
}

/** Luhn (mod 10) check of a card number (digits only, 12–19 of them). */
export function luhnValid(value: string): boolean {
  const digits = normalizeCardNumber(value);
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** The brand of a card number, from its leading digits (IIN ranges). */
export function cardBrand(value: string): CardBrand {
  const n = normalizeCardNumber(value);
  if (!/^\d{6,19}$/.test(n)) return "unknown";
  const p2 = Number(n.slice(0, 2));
  const p3 = Number(n.slice(0, 3));
  const p4 = Number(n.slice(0, 4));
  const p6 = Number(n.slice(0, 6));
  if (p2 === 34 || p2 === 37) return "amex";
  if ((p3 >= 300 && p3 <= 305) || p2 === 36 || p2 === 38 || p2 === 39) return "diners";
  if (p4 >= 3528 && p4 <= 3589) return "jcb";
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return "mastercard";
  if (p4 === 6011 || p2 === 65 || (p3 >= 644 && p3 <= 649) || (p6 >= 622126 && p6 <= 622925)) return "discover";
  if (p2 === 62 || p2 === 81) return "unionpay";
  if (n[0] === "4") return "visa";
  if (p2 === 50 || (p2 >= 56 && p2 <= 69)) return "maestro";
  return "unknown";
}

/** How many CVV digits a brand uses (American Express: 4 on the front; the others 3). */
export function cvvLength(brand: CardBrand): number {
  return brand === "amex" ? 4 : 3;
}

/** The last four digits of a card number. */
export function cardLast4(value: string): string {
  const n = normalizeCardNumber(value);
  return n.length >= 4 ? n.slice(-4) : "";
}

// ─── Expiry ──────────────────────────────────────────

/** A card's expiry: month 1–12, four-digit year. */
export interface CardExpiry { month: number; year: number }

/** Read "MM/YY", "MM/YYYY", "MM-YY", "MMYY" or "MM / YY". Undefined when it is not an expiry. */
export function parseCardExpiry(value: string): CardExpiry | undefined {
  const t = String(value ?? "").trim();
  const m = /^(\d{1,2})\s*[/\-.]?\s*(\d{2}|\d{4})$/.exec(t);
  if (!m) return undefined;
  // "1228" is MMYY, never M + YYY
  if (!/[/\-.\s]/.test(t) && t.length !== 4 && t.length !== 6) return undefined;
  const month = Number(m[1]);
  let year = Number(m[2]);
  if (month < 1 || month > 12) return undefined;
  if (m[2]!.length === 2) year += 2000;
  return { month, year };
}

/** "MM/YY" of an expiry. */
export function formatCardExpiry(e: CardExpiry, style: "MM/YY" | "MM/YYYY" | "MMYY" | "MM / YY" = "MM/YY"): string {
  const mm = String(e.month).padStart(2, "0");
  const yy = String(e.year % 100).padStart(2, "0");
  switch (style) {
    case "MM/YYYY": return `${mm}/${e.year}`;
    case "MMYY": return `${mm}${yy}`;
    case "MM / YY": return `${mm} / ${yy}`;
    default: return `${mm}/${yy}`;
  }
}

/** True once the card's expiry month is over (a card is valid through the end of its month). */
export function cardExpired(e: CardExpiry, now: Date = new Date()): boolean {
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  return e.year < y || (e.year === y && e.month < m);
}

// ─── Spending settings ───────────────────────────────

/** When filling a card needs a person's approval. */
export type CardApprovalMode = "always" | "threshold";

export interface CardSpendingSettings {
  /** "always" (default): every payment asks. "threshold": below autoApproveBelow it goes ahead alone. */
  approval: CardApprovalMode;
  /** With "threshold": amounts strictly below this, in this currency, are approved automatically. */
  autoApproveBelow?: { amount: number; currency: string };
}

/** An amount as people write it ("12,50", "1.234,56", "12.5") → number, or undefined. */
export function parseAmount(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  let t = value.trim().replace(/[^\d.,]/g, "");
  if (!t) return undefined;
  const lastComma = t.lastIndexOf(",");
  const lastDot = t.lastIndexOf(".");
  if (lastComma > lastDot) t = t.replace(/\./g, "").replace(",", ".");
  else t = t.replace(/,/g, "");
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** A currency code (ISO 4217, upper case), or undefined. */
export function normalizeCurrency(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim().toUpperCase();
  if (t === "€") return "EUR";
  if (t === "$") return "USD";
  if (t === "£") return "GBP";
  return /^[A-Z]{3}$/.test(t) ? t : undefined;
}

/** The spending settings of a card's credentials (default: always ask). */
export function cardSpendingSettings(creds: Record<string, string> | undefined): CardSpendingSettings {
  const c = creds ?? {};
  const amount = parseAmount(c.autoApproveBelow);
  const currency = normalizeCurrency(c.autoApproveCurrency);
  if (c.approval === "threshold" && amount !== undefined && amount > 0 && currency) {
    return { approval: "threshold", autoApproveBelow: { amount, currency } };
  }
  return { approval: "always" };
}

export type CardApprovalDecision =
  | { decision: "auto"; reason: string }
  | { decision: "ask"; reason: string };

/**
 * Whether a payment with this card goes ahead alone or asks a person. "threshold" approves
 * automatically only with an amount given, in the threshold's currency, strictly below it; anything
 * else (no amount, another currency, at or above the threshold, "always") asks.
 */
export function cardApprovalDecision(settings: CardSpendingSettings, payment: { amount?: number; currency?: string }): CardApprovalDecision {
  if (settings.approval !== "threshold" || !settings.autoApproveBelow) return { decision: "ask", reason: "this card asks for approval on every payment" };
  const limit = settings.autoApproveBelow;
  const amount = payment.amount;
  if (amount === undefined || !Number.isFinite(amount)) return { decision: "ask", reason: "no amount was given" };
  const currency = normalizeCurrency(payment.currency);
  if (!currency) return { decision: "ask", reason: "no currency was given" };
  if (currency !== limit.currency) return { decision: "ask", reason: `the amount is in ${currency}, the automatic limit in ${limit.currency}` };
  if (amount >= limit.amount) return { decision: "ask", reason: `${formatMoney(amount, currency)} is not below the automatic limit of ${formatMoney(limit.amount, currency)}` };
  return { decision: "auto", reason: `${formatMoney(amount, currency)} is below the automatic limit of ${formatMoney(limit.amount, currency)}` };
}

/** "12.50 EUR". */
export function formatMoney(amount: number, currency?: string): string {
  return `${amount.toFixed(2)}${currency ? ` ${currency}` : ""}`;
}

// ─── Validation ──────────────────────────────────────

export interface VaultEntryValidation {
  /** The credentials to store (normalized: card digits, MM/YY expiry, derived brand, upper-case country). */
  credentials: Record<string, string>;
  /** What is wrong, without any secret value. Empty when it can be saved. */
  problems: string[];
}

/**
 * Validate and normalize a card's credentials. `existing` is the stored card when patching (its
 * number and CVV count as given). Problems never contain the number or the CVV.
 */
export function validateCardCredentials(
  creds: Record<string, string>,
  opts: { existing?: Record<string, string>; now?: Date } = {},
): VaultEntryValidation {
  const merged: Record<string, string> = { ...(opts.existing ?? {}), ...creds };
  const out: Record<string, string> = {};
  const problems: string[] = [];
  for (const [k, v] of Object.entries(merged)) if (typeof v === "string") out[k] = v.trim();

  const number = normalizeCardNumber(out.number ?? "");
  if (!number) problems.push("the card number is required");
  else if (!/^\d{12,19}$/.test(number)) problems.push("the card number must have 12 to 19 digits");
  else if (!luhnValid(number)) problems.push("the card number is not valid (check digit)");
  else out.number = number;
  const brand = number ? cardBrand(number) : "unknown";
  out.brand = brand;

  const expiry = parseCardExpiry(out.expiry ?? "");
  if (!out.expiry) problems.push("the expiry (MM/YY) is required");
  else if (!expiry) problems.push("the expiry must be MM/YY");
  else {
    out.expiry = formatCardExpiry(expiry);
    if (cardExpired(expiry, opts.now)) problems.push(`the card expired (${out.expiry})`);
  }

  const cvv = (out.cvv ?? "").replace(/\s/g, "");
  if (!cvv) problems.push("the CVV is required");
  else if (!/^\d{3,4}$/.test(cvv)) problems.push("the CVV must have 3 or 4 digits");
  else if (brand !== "unknown" && cvv.length !== cvvLength(brand)) problems.push(`a ${CARD_BRAND_LABELS[brand]} CVV has ${cvvLength(brand)} digits`);
  else out.cvv = cvv;

  if (!out.cardholder) problems.push("the cardholder name is required");

  if (out.approval !== undefined && out.approval !== "" && out.approval !== "always" && out.approval !== "threshold") {
    problems.push('approval must be "always" or "threshold"');
  }
  if (out.approval === "threshold") {
    const amount = parseAmount(out.autoApproveBelow);
    const currency = normalizeCurrency(out.autoApproveCurrency);
    if (amount === undefined || amount <= 0) problems.push("with approval \"threshold\", autoApproveBelow must be an amount above 0");
    else out.autoApproveBelow = String(amount);
    if (!currency) problems.push("with approval \"threshold\", autoApproveCurrency must be a currency code (e.g. EUR)");
    else out.autoApproveCurrency = currency;
  } else {
    if (!out.approval) out.approval = "always";
    delete out.autoApproveBelow;
    delete out.autoApproveCurrency;
  }
  for (const k of Object.keys(out)) if (out[k] === "" && k !== "number" && k !== "cvv") delete out[k];
  return { credentials: out, problems };
}

/** Validate and normalize an address's credentials (country upper case, emails and PEC checked). */
export function validateAddressCredentials(creds: Record<string, string>, opts: { existing?: Record<string, string> } = {}): VaultEntryValidation {
  const merged: Record<string, string> = { ...(opts.existing ?? {}), ...creds };
  const out: Record<string, string> = {};
  const problems: string[] = [];
  for (const [k, v] of Object.entries(merged)) {
    if (typeof v !== "string") continue;
    const t = v.trim();
    if (t) out[k] = t;
  }
  if (!out.fullName && !out.company) problems.push("an address needs a full name or a company");
  if (!out.line1) problems.push("address line 1 is required");
  if (!out.city) problems.push("the city is required");
  if (out.country !== undefined) {
    const c = out.country.toUpperCase();
    if (!/^[A-Z]{2}$/.test(c)) problems.push("the country must be a two-letter ISO code (e.g. IT)");
    else out.country = c;
  }
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (out.email && !email.test(out.email)) problems.push("the email is not valid");
  if (out.pec && !email.test(out.pec)) problems.push("the PEC is not a valid address");
  if (out.province && out.country === "IT" && /^[A-Za-z]{2}$/.test(out.province)) out.province = out.province.toUpperCase();
  if (out.vatNumber) out.vatNumber = out.vatNumber.replace(/\s/g, "").toUpperCase();
  if (out.taxCode) out.taxCode = out.taxCode.replace(/\s/g, "").toUpperCase();
  if (out.sdiCode) out.sdiCode = out.sdiCode.replace(/\s/g, "").toUpperCase();
  return { credentials: out, problems };
}

/**
 * Validate an entry of a type with rules ("card", "address") before it is stored; other types pass
 * as they are. `existing` is the stored entry's credentials when patching.
 */
export function validateVaultEntryCredentials(
  type: string,
  creds: Record<string, string>,
  opts: { existing?: Record<string, string>; now?: Date } = {},
): VaultEntryValidation {
  if (type === "card") return validateCardCredentials(creds, opts);
  if (type === "address") return validateAddressCredentials(creds, opts);
  return { credentials: { ...(opts.existing ?? {}), ...creds }, problems: [] };
}

// ─── Views ───────────────────────────────────────────

/** A card as everyone but browser_autofill sees it: never the number, never the CVV. */
export interface MaskedCardView {
  label?: string;
  brand: CardBrand;
  last4: string;
  /** "MM/YY". */
  expiry?: string;
  cardholder?: string;
  expired?: boolean;
  /** The address entry (service) used as billing address. */
  billingAddress?: string;
  approval: CardApprovalMode;
  autoApproveBelow?: { amount: number; currency: string };
}

/** The masked view of a card entry's credentials. */
export function maskedCardView(creds: Record<string, string> | undefined, label?: string, now: Date = new Date()): MaskedCardView {
  const c = creds ?? {};
  const number = normalizeCardNumber(c.number ?? "");
  const brand = (c.brand && c.brand in CARD_BRAND_LABELS ? c.brand : cardBrand(number)) as CardBrand;
  const exp = parseCardExpiry(c.expiry ?? "");
  const settings = cardSpendingSettings(c);
  return {
    ...(label ? { label } : {}),
    brand,
    last4: cardLast4(number),
    ...(exp ? { expiry: formatCardExpiry(exp), ...(cardExpired(exp, now) ? { expired: true } : {}) } : {}),
    ...(c.cardholder ? { cardholder: c.cardholder } : {}),
    ...(c.billingAddress ? { billingAddress: c.billingAddress } : {}),
    approval: settings.approval,
    ...(settings.autoApproveBelow ? { autoApproveBelow: settings.autoApproveBelow } : {}),
  };
}

/** "Visa •••• 4242" (with the label first when there is one). */
export function describeMaskedCard(view: Pick<MaskedCardView, "brand" | "last4" | "label" | "expiry">): string {
  const base = `${CARD_BRAND_LABELS[view.brand] ?? "Card"} •••• ${view.last4 || "????"}${view.expiry ? ` (exp ${view.expiry})` : ""}`;
  return view.label ? `${view.label}: ${base}` : base;
}

/** An address as shown to people and, when an agent asks, to the model (all its fields). */
export type AddressView = Partial<Record<VaultAddressField, string>> & { label?: string };

/** The view of an address entry's credentials (only the known fields). */
export function addressView(creds: Record<string, string> | undefined, label?: string): AddressView {
  const c = creds ?? {};
  const out: AddressView = label ? { label } : {};
  for (const f of VAULT_ADDRESS_FIELDS) if (typeof c[f] === "string" && c[f]) out[f] = c[f];
  return out;
}

/** One line of an address ("Mario Rossi, Via Roma 1, 20100 Milano (MI), IT"). */
export function formatAddressLine(a: AddressView): string {
  const who = [a.fullName, a.company].filter(Boolean).join(" · ");
  const city = [a.postalCode, a.city].filter(Boolean).join(" ") + (a.province ? ` (${a.province})` : "");
  return [who, [a.line1, a.line2].filter(Boolean).join(", "), city.trim(), a.country].filter((s) => s && s.trim()).join(", ");
}

/**
 * The non-secret extra a listing adds to an entry: a card's masked view, an address's fields.
 * Undefined for the other types (their listings show key names only).
 */
export function vaultEntryPublicExtras(entry: Pick<VaultEntry, "type" | "label" | "credentials">, now: Date = new Date()): { card?: MaskedCardView; address?: AddressView } | undefined {
  if (entry.type === "card") return { card: maskedCardView(entry.credentials, entry.label, now) };
  if (entry.type === "address") return { address: addressView(entry.credentials, entry.label) };
  return undefined;
}

/** The secret values of a card (number, CVV) for maskers: never show or log them. */
export function cardSecretValues(creds: Record<string, string> | undefined): { number?: string; cvv?: string } {
  const c = creds ?? {};
  const number = normalizeCardNumber(c.number ?? "");
  const cvv = (c.cvv ?? "").replace(/\s/g, "");
  return { ...(/^\d{12,19}$/.test(number) ? { number } : {}), ...(/^\d{3,4}$/.test(cvv) ? { cvv } : {}) };
}

// ─── Masking ─────────────────────────────────────────

/** What a masked card number becomes in any output: the last four digits only. */
export function maskedPan(last4: string): string {
  return `**** **** **** ${last4}`;
}

/** Words that announce a CVV next to its value (English, Italian, field names). */
const CVV_LABEL = String.raw`(?:cvv2?|cvc2?|csc|cid|cvn|security[\s_-]*code|card[\s_-]*code|codice[\s_-]*(?:di[\s_-]*)?sicurezza|codice[\s_-]*cvv|cc[\s_-]*csc)`;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A function that masks known cards in any text: each card number written with or without
 * separators (spaces, dashes, dots) becomes "**** **** **** 1234", and each CVV announced by its
 * label ("cvv: 123", "\"cvc\":\"123\"", "codice di sicurezza 123") becomes "***". A bare 3-digit
 * number elsewhere is left alone: masking every "123" would garble normal output.
 */
export function createCardMasker(cards: Array<{ number?: string; cvv?: string }>): (text: string) => string {
  const pans: Array<{ re: RegExp; last4: string }> = [];
  const cvvs = new Set<string>();
  for (const card of cards) {
    const n = normalizeCardNumber(card.number ?? "");
    if (/^\d{12,19}$/.test(n)) {
      // digits in order, any of space, dash or dot (at most three, "4242 - 4242") between them, not inside a longer number
      pans.push({ re: new RegExp(String.raw`(?<!\d)` + n.split("").map(escapeRe).join(String.raw`[\s\-.]{0,3}`) + String.raw`(?!\d)`, "g"), last4: n.slice(-4) });
    }
    const cvv = (card.cvv ?? "").replace(/\s/g, "");
    if (/^\d{3,4}$/.test(cvv)) cvvs.add(cvv);
  }
  const cvvRe = cvvs.size
    ? new RegExp(String.raw`(${CVV_LABEL}["'\s]*[:=]?["'\s]*)(` + [...cvvs].map(escapeRe).join("|") + String.raw`)(?!\d)`, "gi")
    : undefined;
  if (pans.length === 0 && !cvvRe) return (text) => text;
  return (text) => {
    if (typeof text !== "string" || text.length === 0) return text;
    let out = text;
    for (const p of pans) out = out.replace(p.re, maskedPan(p.last4));
    if (cvvRe) out = out.replace(cvvRe, (_m, label: string) => `${label}***`);
    return out;
  };
}

// ─── Spending log ────────────────────────────────────

/** How a card payment attempt ended (so far). */
export type CardSpendOutcome =
  /** waiting for a person's approval */
  | "pending"
  /** approved (by a person or automatically), card not filled yet */
  | "approved"
  /** the card fields were typed into the page */
  | "filled"
  /** approved, but typing the card failed */
  | "fill_failed"
  /** a person said no */
  | "rejected"
  /** nobody decided in time / the request was dropped */
  | "expired";

/** One payment attempt with a card: who, where, how much, and what happened. Never the number or CVV. */
export interface CardSpendRecord {
  id: string;
  /** ISO time of the attempt. */
  at: string;
  /** ISO time of the last change. */
  updatedAt?: string;
  /** The agent that paid. */
  agent: string;
  /** The card's owner (the vault entry's agent) and service. */
  owner: string;
  service: string;
  card: Pick<MaskedCardView, "brand" | "last4" | "label" | "expiry">;
  taskId?: string;
  missionId?: string;
  runId?: string;
  sessionId?: string;
  /** The page's origin (https://shop.example) and title. */
  origin?: string;
  title?: string;
  amount?: number;
  currency?: string;
  reason?: string;
  /** The approval request (Approvals), when a person was asked. */
  approvalId?: string;
  /** auto: below the card's automatic limit; person: someone approved it. */
  approvedBy?: "auto" | "person";
  /** Who resolved the approval (when known). */
  resolvedBy?: string;
  /** Why it went ahead alone or asked (the approval rule's reason). */
  decisionReason?: string;
  outcome: CardSpendOutcome;
  /** The fields typed (names, never values). */
  filled?: string[];
  /** What went wrong (no secrets). */
  error?: string;
}

/** Filters of the spending log (newest first). */
export interface CardSpendQuery {
  agent?: string;
  owner?: string;
  service?: string;
  taskId?: string;
  outcome?: CardSpendOutcome;
  limit?: number;
}

/** Reads the spending log (the REST routes, MCP, the dashboard). */
export interface CardSpendingReader {
  list(query?: CardSpendQuery): Promise<CardSpendRecord[]>;
}

/**
 * A vault listing (VaultStore.list) with each card's masked view and each address's fields added
 * (read from the owner's entry: an inherited one from the agent that shared it).
 */
export async function withVaultEntryExtras<T extends { service: string; type: string; sharedFrom?: string }>(
  store: { get(agent: string, service: string): Promise<VaultEntry | undefined> },
  agent: string,
  list: T[],
  now: Date = new Date(),
): Promise<Array<T & { card?: MaskedCardView; address?: AddressView }>> {
  return Promise.all(list.map(async (e) => {
    if (e.type !== "card" && e.type !== "address") return e;
    const entry = await store.get(e.sharedFrom ?? agent, e.service).catch(() => undefined);
    const extras = entry ? vaultEntryPublicExtras(entry, now) : undefined;
    return extras ? { ...e, ...extras } : e;
  }));
}

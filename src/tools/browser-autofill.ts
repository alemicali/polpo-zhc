/**
 * browser_autofill: fill a checkout, shipping or invoicing form from the vault, like a browser's
 * autofill. The agent names a vault entry (its own or one shared with it) and its kind:
 *
 *   browser_autofill { entry: "billing", kind: "address" }
 *   browser_autofill { entry: "agent-card", kind: "card", amount: 49.9, currency: "EUR", reason: "Annual plan" }
 *
 * Fields are found on the page by their autocomplete attribute (cc-name, cc-number, cc-exp,
 * cc-exp-month, cc-exp-year, cc-csc, name, given-name, family-name, organization, street-address,
 * address-line1/2, postal-code, address-level1/2, country, country-name, tel, email) and, without one,
 * by their name / id / label / placeholder, in English and Italian ("partita iva", "codice fiscale",
 * "PEC", "codice destinatario / SDI", "CAP", "provincia"…). An explicit `fields` map (key → CSS
 * selector or snapshot ref) overrides the detection.
 *
 * Values are resolved here, from the run's resolved vault, and typed into the page through the
 * browser plumbing (agent-browser fill / select with the value as the call's secret: never in a
 * logged command line, also on a remote computer). The tool result lists the fields filled and
 * masked values only: never a card number or CVV.
 *
 * A card is a payment: before its fields are typed, the server applies the card's approval rule
 * (card-payments.ts): "always" asks a person in Approvals, "threshold" lets small amounts go ahead.
 * Every attempt lands in the card's spending log.
 *
 * Iframes: fields inside iframes (card forms of payment providers) are reached through the page's
 * accessibility snapshot (agent-browser inlines iframes one level deep): they are matched by their
 * accessible name only. Cross-origin frames that hide their accessibility tree (some providers'
 * hosted fields) cannot be filled: the tool says so and the agent can ask a person (take control).
 */
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  addressView, createCardMasker, describeMaskedCard, formatCardExpiry, maskedPan, parseAmount, parseCardExpiry,
  type AddressView, type MaskedCardView,
} from "@polpo-ai/core/vault-cards";
import type { ResolvedVault } from "../vault/index.js";
import { createSecretMasker } from "../vault/env-from-vault.js";
import type { CardPaymentAccess } from "../vault/card-payments.js";

// ─── Field model ─────────────────────────────────────

/** The semantic field keys autofill knows. */
export const CARD_AUTOFILL_KEYS = ["cc-name", "cc-number", "cc-exp", "cc-exp-month", "cc-exp-year", "cc-csc"] as const;
export const ADDRESS_AUTOFILL_KEYS = [
  "name", "given-name", "family-name", "organization", "street-address", "address-line1", "address-line2",
  "postal-code", "address-level1", "address-level2", "country", "country-name", "tel", "email",
  "vat-number", "tax-code", "pec", "sdi-code",
] as const;
export type CardAutofillKey = (typeof CARD_AUTOFILL_KEYS)[number];
export type AddressAutofillKey = (typeof ADDRESS_AUTOFILL_KEYS)[number];
export type AutofillKey = CardAutofillKey | AddressAutofillKey;

const ALL_KEYS = new Set<string>([...CARD_AUTOFILL_KEYS, ...ADDRESS_AUTOFILL_KEYS]);
const CARD_KEYS = new Set<string>(CARD_AUTOFILL_KEYS);

/** A form field as the page scan sees it (no values). */
export interface AutofillField {
  /** How to reach it: a CSS selector (main document) or a snapshot ref ("@e12", inside an iframe). */
  target: string;
  tag: "input" | "select" | "textarea";
  type?: string;
  autocomplete?: string;
  name?: string;
  id?: string;
  /** Its label text (label[for], wrapping label, aria-label, aria-labelledby). */
  label?: string;
  placeholder?: string;
  maxLength?: number;
  /** A select's options (value and text). */
  options?: Array<{ value: string; text: string }>;
  /** Inside an iframe (reached through the accessibility snapshot). */
  inFrame?: boolean;
}

/** One page scan: its origin and title (the merchant), language and fields. */
export interface AutofillScan {
  origin?: string;
  title?: string;
  lang?: string;
  fields: AutofillField[];
  /** How many iframes the page has (their fields come from the snapshot). */
  frames?: number;
}

/** The autocomplete tokens of a field, minus section/shipping/billing/mode prefixes. */
function autocompleteKey(value: string | undefined): AutofillKey | undefined {
  if (!value) return undefined;
  const tokens = value.toLowerCase().trim().split(/\s+/);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i]!;
    if (ALL_KEYS.has(t)) return t as AutofillKey;
    if (t === "cc-given-name" || t === "cc-family-name") return "cc-name";
    if (t === "tel-national") return "tel";
  }
  return undefined;
}

/** The section of a field's autocomplete ("shipping", "billing"), when it says. */
export function autocompleteSection(value: string | undefined): "shipping" | "billing" | undefined {
  const tokens = (value ?? "").toLowerCase().split(/\s+/);
  return tokens.includes("shipping") ? "shipping" : tokens.includes("billing") ? "billing" : undefined;
}

/** name / id / label / placeholder heuristics, in priority order (English and Italian forms). */
const HEURISTICS: Array<[AutofillKey, RegExp]> = [
  ["cc-csc", /\b(cvv2?|cvc2?|csc|cid|cvn)\b|security.?code|codice.?(di.?)?sicurezza|card.?code|card.?verification/],
  ["cc-number", /card.?num|cardnumber|\bcc.?num|numero.?(della.?)?carta|num.?carta|card.?no\b|n\.?\s?carta|\bpan\b|credit.?card|carta.?di.?credito/],
  ["cc-exp-month", /(exp|scad)\w*.?(month|mese|\bmm\b(?!\s*\/))|cc.?month|card.?month|\bexp.?m\b|mese.?scadenza/],
  ["cc-exp-year", /(exp|scad)\w*.?(year|anno|\byy\b|\baa\b)|cc.?year|card.?year|\bexp.?y\b|anno.?scadenza/],
  ["cc-exp", /expir|expiry|exp.?date|\bexp\b|scadenza|valid.?thru|valid.?until|mm.?\/.?(yy|aa)|mm\s?\/\s?(yy|aa)/],
  ["cc-name", /card.?holder|cardholder|name.?on.?card|\bcc.?name|titolare|intestatario|nome.?(sulla|della).?carta/],
  ["tax-code", /codice.?fiscale|cod.?fisc|\bc\.?f\.?\b|fiscal.?code|tax.?code|codicefiscale/],
  ["vat-number", /partita.?iva|p\.?\s?iva\b|\bpiva\b|\bvat\b|vat.?(number|id|no)|tax.?id|vatnumber/],
  ["pec", /\bpec\b|posta.?elettronica.?certificata/],
  ["sdi-code", /\bsdi\b|codice.?destinatario|codice.?univoco|recipient.?code|cod.?dest/],
  ["email", /e-?mail/],
  ["tel", /phone|\btel\b|telefono|cellulare|mobile|\bcell\b/],
  ["organization", /company|azienda|ragione.?sociale|organi[sz]ation|business.?name|societ[aà]|\bditta\b/],
  ["postal-code", /\bzip|postal|post.?code|postcode|\bcap\b/],
  ["address-line2", /address.?(line)?.?2|\bline.?2|addr.?2|apartment|\bapt\b|suite|\binterno\b|\bscala\b|presso/],
  ["country", /country|\bpaese\b|nazione|\bstato\b|nation/],
  ["address-level2", /\bcity\b|citt[aà]|\bcomune\b|\btown\b|locality|localit[aà]/],
  ["address-level1", /province|provincia|\bstate\b|region|regione|county|\bprov\b/],
  ["address-line1", /address|street|indirizzo|\bvia\b|\baddr|line.?1|civico/],
  ["name", /full.?name|fullname|nome.?e.?cognome|nominativo/],
  ["given-name", /first.?name|given.?name|\bnome\b(?!.?(e|and).?cognome)|\bfname\b|firstname/],
  ["family-name", /last.?name|surname|family.?name|cognome|\blname\b|lastname/],
  ["name", /\bname\b/],
];

/** Text that means "not a form field to autofill" (search boxes, logins, coupons, newsletters). */
const SKIP_RE = /search|cerca|coupon|promo|discount|sconto|user.?name|login|password|captcha|newsletter|quantity|qty/;

/** The words of a field the heuristics read (name, id, label, placeholder), lower case. */
function fieldText(f: AutofillField): string {
  return [f.name, f.id, f.label, f.placeholder].filter(Boolean).join(" ").toLowerCase().replace(/[_\-[\]]+/g, " ");
}

/** What a field is for: its autocomplete attribute first, then the heuristics. */
export function classifyField(f: AutofillField): AutofillKey | undefined {
  const type = (f.type ?? "").toLowerCase();
  if (["hidden", "submit", "button", "checkbox", "radio", "file", "password", "image", "reset", "range", "color", "search"].includes(type)) return undefined;
  const ac = autocompleteKey(f.autocomplete);
  if (ac) return ac;
  if ((f.autocomplete ?? "").trim().toLowerCase() === "off" && !fieldText(f)) return undefined;
  if (type === "email") return /\bpec\b/.test(fieldText(f)) ? "pec" : "email";
  if (type === "tel") return "tel";
  const text = fieldText(f);
  if (!text) return undefined;
  if (SKIP_RE.test(text) && !/card|carta/.test(text)) return undefined;
  for (const [key, re] of HEURISTICS) if (re.test(text)) return key;
  return undefined;
}

// ─── Values ──────────────────────────────────────────

/** The data a plan fills from: an address's fields and/or a card (secrets only after approval). */
export interface AutofillSource {
  address?: AddressView;
  card?: { view: MaskedCardView; number?: string; cvv?: string };
}

/** One field to fill: where, with what, and how it shows in the result (masked for a card). */
export interface AutofillStep {
  target: string;
  key: AutofillKey;
  select: boolean;
  value: string;
  display: string;
  label?: string;
}

function norm(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim().replace(/\s+/g, " ");
}

/** The option of a select matching one of the candidates (value or text, exact first, then prefix). */
export function pickOption(options: Array<{ value: string; text: string }> | undefined, candidates: string[]): string | undefined {
  if (!options?.length) return undefined;
  const cands = candidates.filter(Boolean).map(norm);
  for (const c of cands) {
    const hit = options.find((o) => norm(o.value) === c || norm(o.text) === c);
    if (hit) return hit.value;
  }
  for (const c of cands) {
    if (c.length < 3) continue;
    const hit = options.find((o) => norm(o.text).startsWith(c) || norm(o.value).startsWith(c));
    if (hit) return hit.value;
  }
  return undefined;
}

const MONTHS_EN = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTHS_IT = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"];

function countryNames(code: string, lang?: string): string[] {
  const out: string[] = [];
  for (const l of [lang, "en", "it"]) {
    if (!l) continue;
    try { const n = new Intl.DisplayNames([l], { type: "region" }).of(code); if (n && n !== code) out.push(n); } catch { /* unknown locale */ }
  }
  return out;
}

/** The expiry as the field wants it (its placeholder, label and maxlength say how). */
function expiryFor(f: AutofillField, expiry: string): string {
  const e = parseCardExpiry(expiry);
  if (!e) return expiry;
  const hint = `${f.placeholder ?? ""} ${f.label ?? ""}`.toLowerCase();
  if (/yyyy|aaaa/.test(hint) || f.maxLength === 7) return formatCardExpiry(e, "MM/YYYY");
  if (/mm\s\/\s(yy|aa)/.test(hint)) return formatCardExpiry(e, "MM / YY");
  if (f.maxLength === 4) return formatCardExpiry(e, "MMYY");
  return formatCardExpiry(e);
}

function splitName(full: string): { given: string; family: string } {
  const parts = full.trim().split(/\s+/);
  if (parts.length < 2) return { given: full.trim(), family: "" };
  return { given: parts.slice(0, -1).join(" "), family: parts[parts.length - 1]! };
}

/** The value for one field (undefined: nothing to put there, or no matching option). */
function valueFor(key: AutofillKey, f: AutofillField, src: AutofillSource, lang?: string): { value: string; display: string } | undefined {
  const a = src.address;
  const c = src.card;
  const isSelect = f.tag === "select";
  const plain = (v: string | undefined) => (v ? { value: v, display: v } : undefined);
  const choose = (cands: string[], display: string) => {
    if (!isSelect) return cands[0] ? { value: cands[0], display } : undefined;
    const v = pickOption(f.options, cands);
    return v !== undefined ? { value: v, display } : undefined;
  };
  switch (key) {
    case "cc-number": return c?.number ? { value: c.number, display: maskedPan(c.view.last4) } : undefined;
    case "cc-csc": return c?.cvv ? { value: c.cvv, display: "***" } : undefined;
    case "cc-name": return c?.view.cardholder ? plain(c.view.cardholder) : undefined;
    case "cc-exp": return c?.view.expiry ? { value: expiryFor(f, c.view.expiry), display: c.view.expiry } : undefined;
    case "cc-exp-month": {
      const e = c?.view.expiry ? parseCardExpiry(c.view.expiry) : undefined;
      if (!e) return undefined;
      const mm = String(e.month).padStart(2, "0");
      return choose([mm, String(e.month), MONTHS_EN[e.month - 1]!, MONTHS_IT[e.month - 1]!, `${mm} - ${MONTHS_EN[e.month - 1]}`], mm);
    }
    case "cc-exp-year": {
      const e = c?.view.expiry ? parseCardExpiry(c.view.expiry) : undefined;
      if (!e) return undefined;
      const yy = String(e.year % 100).padStart(2, "0");
      if (isSelect) return choose([String(e.year), yy], String(e.year));
      return { value: f.maxLength === 2 ? yy : String(e.year), display: String(e.year) };
    }
    case "name": return plain(a?.fullName);
    case "given-name": return a?.fullName ? plain(splitName(a.fullName).given) : undefined;
    case "family-name": return a?.fullName ? plain(splitName(a.fullName).family || undefined) : undefined;
    case "organization": return plain(a?.company);
    case "street-address": {
      const v = [a?.line1, a?.line2].filter(Boolean).join(f.tag === "textarea" ? "\n" : ", ");
      return v ? { value: v, display: v.replace(/\n/g, ", ") } : undefined;
    }
    case "address-line1": return plain(a?.line1);
    case "address-line2": return plain(a?.line2);
    case "postal-code": return plain(a?.postalCode);
    case "address-level2": return a?.city ? choose([a.city], a.city) : undefined;
    case "address-level1": return a?.province ? choose([a.province], a.province) : undefined;
    case "country":
    case "country-name": {
      if (!a?.country) return undefined;
      const names = countryNames(a.country, lang);
      if (isSelect) return choose([a.country, ...names], a.country);
      return key === "country-name" || (f.maxLength ?? 99) > 3 && /name|nome/.test(fieldText(f))
        ? { value: names[0] ?? a.country, display: names[0] ?? a.country }
        : { value: a.country, display: a.country };
    }
    case "tel": return plain(a?.phone);
    case "email": return plain(a?.email);
    case "vat-number": return plain(a?.vatNumber);
    case "tax-code": return plain(a?.taxCode);
    case "pec": return plain(a?.pec);
    case "sdi-code": return plain(a?.sdiCode);
  }
}

/**
 * The fields to fill and their values. `kind` limits what is filled: "card" fills the card fields
 * (and, with `src.address`, the card's billing address fields); "address" never touches card fields.
 * `mapping` (key → target) overrides the detection for those keys. `section` (shipping / billing)
 * skips fields whose autocomplete names the other section.
 */
export function planAutofill(
  scan: Pick<AutofillScan, "fields" | "lang">,
  kind: "card" | "address",
  src: AutofillSource,
  opts: { mapping?: Partial<Record<AutofillKey, string>>; section?: "shipping" | "billing" } = {},
): { steps: AutofillStep[]; unmatched: AutofillKey[] } {
  const steps: AutofillStep[] = [];
  const used = new Set<string>();
  const allowed = (key: AutofillKey) => (kind === "address" ? !CARD_KEYS.has(key) : CARD_KEYS.has(key) || !!src.address);
  const add = (f: AutofillField, key: AutofillKey) => {
    if (used.has(f.target) || !allowed(key)) return;
    const v = valueFor(key, f, src, scan.lang);
    if (!v) return;
    used.add(f.target);
    steps.push({ target: f.target, key, select: f.tag === "select", value: v.value, display: v.display, ...(f.label || f.placeholder || f.name ? { label: f.label || f.placeholder || f.name } : {}) });
  };
  // explicit targets first
  const unmatched: AutofillKey[] = [];
  for (const [key, target] of Object.entries(opts.mapping ?? {}) as Array<[AutofillKey, string]>) {
    if (!target || !ALL_KEYS.has(key)) continue;
    const f = scan.fields.find((x) => x.target === target) ?? { target, tag: "input" as const };
    const before = steps.length;
    add(f, key);
    if (steps.length === before) unmatched.push(key);
  }
  const classified = scan.fields
    .filter((f) => !used.has(f.target))
    .map((f) => ({ f, key: classifyField(f) }))
    .filter((x): x is { f: AutofillField; key: AutofillKey } => !!x.key)
    .filter((x) => !opts.section || !autocompleteSection(x.f.autocomplete) || autocompleteSection(x.f.autocomplete) === opts.section);
  // a page with separate month and year fields does not also get the combined expiry in a lookalike field
  const hasSplitExpiry = classified.some((x) => x.key === "cc-exp-month") && classified.some((x) => x.key === "cc-exp-year");
  // a page with first + last name does not get the full name in a generic "name" field
  const hasSplitName = classified.some((x) => x.key === "given-name") && classified.some((x) => x.key === "family-name");
  for (const { f, key } of classified) {
    if (key === "cc-exp" && hasSplitExpiry && !autocompleteKey(f.autocomplete)) continue;
    if (key === "name" && hasSplitName && !autocompleteKey(f.autocomplete)) continue;
    add(f, key);
  }
  return { steps, unmatched };
}

// ─── The page ────────────────────────────────────────

/**
 * The page in the browser, as autofill needs it. The tool's implementation goes through
 * agent-browser (createAgentBrowserAutofillPage); tests use a fake.
 */
export interface AutofillPage {
  /** The main document's fields, origin, title and language (and how many iframes it has). */
  scan(): Promise<AutofillScan>;
  /** Fields inside iframes (snapshot refs), matched by accessible name. */
  frameFields(): Promise<AutofillField[]>;
  /** Type a value into one field (select: pick the option with this value). */
  fill(target: string, value: string, select: boolean): Promise<{ ok: boolean; error?: string }>;
  /** Show these fields' values as dots (a typed card number / CVV in screenshots); refs inside iframes cannot be styled. */
  conceal?(targets: string[]): Promise<void>;
}

/** The page script that renders the given fields' values as dots (-webkit-text-security), so screenshots do not show a typed card. */
export function autofillConcealScript(selectors: string[]): string {
  return `(() => { for (const s of ${JSON.stringify(selectors)}) { const el = document.querySelector(s); if (el) { el.style.setProperty("-webkit-text-security", "disc"); } } return true; })()`;
}

/** The page script that lists the form fields of the main document and marks each with data-polpo-af. */
export const AUTOFILL_SCAN_SCRIPT = String.raw`(() => {
  const out = { origin: location.origin, title: document.title, lang: (document.documentElement.lang || navigator.language || "").slice(0, 5), fields: [], frames: document.querySelectorAll("iframe").length };
  const textOf = (el) => (el ? (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120) : "");
  const labelOf = (el) => {
    const parts = [];
    if (el.id) { try { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) parts.push(textOf(l)); } catch (e) {} }
    const wrap = el.closest("label"); if (wrap) parts.push(textOf(wrap));
    if (el.getAttribute("aria-label")) parts.push(el.getAttribute("aria-label"));
    const by = el.getAttribute("aria-labelledby");
    if (by) for (const id of by.split(/\s+/)) { const n = document.getElementById(id); if (n) parts.push(textOf(n)); }
    return parts.filter(Boolean).join(" ").slice(0, 200);
  };
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
  let n = 0;
  for (const el of document.querySelectorAll("input, select, textarea")) {
    if (el.disabled || el.readOnly || !visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : tag;
    if (["hidden", "submit", "button", "checkbox", "radio", "file", "password", "image", "reset"].includes(type)) continue;
    const id = String(n++);
    el.setAttribute("data-polpo-af", id);
    const f = { target: '[data-polpo-af="' + id + '"]', tag, type, autocomplete: el.getAttribute("autocomplete") || "", name: el.getAttribute("name") || "", id: el.id || "", label: labelOf(el), placeholder: el.getAttribute("placeholder") || "" };
    if (el.maxLength > 0 && el.maxLength < 1000) f.maxLength = el.maxLength;
    if (tag === "select") f.options = Array.from(el.options).slice(0, 300).map((o) => ({ value: o.value, text: (o.text || "").trim().slice(0, 80) }));
    out.fields.push(f);
  }
  return out;
})()`;

/**
 * The fields inside iframes of an accessibility snapshot ("snapshot -i"): refs indented under an
 * Iframe line, with their accessible name as label.
 */
export function snapshotFrameFields(snapshot: string, refs: Record<string, { name?: string; role?: string }> = {}): AutofillField[] {
  const out: AutofillField[] = [];
  let frameIndent: number | undefined;
  for (const line of String(snapshot ?? "").split("\n")) {
    const indent = line.length - line.trimStart().length;
    const m = /^-\s+(\w+)(?:\s+"([^"]*)")?.*\[ref=(e\d+)\]/.exec(line.trim());
    if (!m) continue;
    const [, role, name, ref] = m;
    if (role === "Iframe") { frameIndent = indent; continue; }
    if (frameIndent !== undefined && indent <= frameIndent) frameIndent = undefined;
    if (frameIndent === undefined) continue;
    const r = refs[ref!] ?? {};
    const roleName = (r.role ?? role ?? "").toLowerCase();
    if (roleName !== "textbox" && roleName !== "combobox" && roleName !== "spinbutton") continue;
    out.push({ target: `@${ref}`, tag: roleName === "combobox" ? "select" : "input", label: (r.name ?? name ?? "").trim(), inFrame: true });
  }
  return out;
}

// ─── The tool ────────────────────────────────────────

const AutofillSchema = Type.Object({
  entry: Type.String({ description: "The vault entry to fill from (its service name in vault_list): an address or a payment card, yours or shared with you" }),
  kind: Type.Union([Type.Literal("address"), Type.Literal("card")], { description: "address: fill name, company, street, CAP, city, province, country, phone, email, P.IVA, codice fiscale, PEC, SDI. card: fill the card (number, expiry, CVV, cardholder) and its billing address; it needs approval" }),
  fields: Type.Optional(Type.Record(Type.String(), Type.String(), {
    description: "Optional explicit targets, field key → CSS selector or snapshot ref, e.g. {\"cc-number\": \"#card\", \"vat-number\": \"@e14\"}. "
      + "Keys: cc-name, cc-number, cc-exp, cc-exp-month, cc-exp-year, cc-csc, name, given-name, family-name, organization, street-address, "
      + "address-line1, address-line2, postal-code, address-level1 (province), address-level2 (city), country, country-name, tel, email, vat-number, tax-code, pec, sdi-code. "
      + "Without it the fields are detected (autocomplete attributes, names and labels in English and Italian).",
  })),
  section: Type.Optional(Type.Union([Type.Literal("shipping"), Type.Literal("billing")], { description: "With both a shipping and a billing form on the page: which one to fill" })),
  amount: Type.Optional(Type.Number({ description: "card: the amount you are about to pay (shown to the person who approves; small amounts may be approved automatically)" })),
  currency: Type.Optional(Type.String({ description: "card: the amount's currency (ISO code, e.g. EUR)" })),
  reason: Type.Optional(Type.String({ description: "card: what you are paying for and why (shown in the approval)" })),
  approval_id: Type.Optional(Type.String({ description: "card: the approval id a previous browser_autofill returned while waiting: continue with it instead of asking again" })),
  wait_minutes: Type.Optional(Type.Number({ minimum: 0, maximum: 30, description: "card: how long to wait for the approval in this call (default 5, max 30); then call again with approval_id" })),
});

/** The masker of everything this tool returns: the vault's card secrets and the values just typed. */
function outputMasker(vault: ResolvedVault | undefined, extra: string[] = []): (t: string) => string {
  const cards = createCardMasker(vault?.allCardSecrets?.() ?? []);
  const secrets = createSecretMasker(extra);
  return (t) => cards(secrets(t));
}

/** Fill the steps one by one; the result says which landed (values masked by the caller). */
async function runSteps(page: AutofillPage, steps: AutofillStep[]): Promise<{ filled: AutofillStep[]; failed: Array<{ step: AutofillStep; error: string }> }> {
  const filled: AutofillStep[] = [];
  const failed: Array<{ step: AutofillStep; error: string }> = [];
  for (const step of steps) {
    const r = await page.fill(step.target, step.value, step.select).catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    if (r.ok) filled.push(step);
    else failed.push({ step, error: r.error ?? "could not fill" });
  }
  return { filled, failed };
}

function describeSteps(filled: AutofillStep[]): string[] {
  return filled.map((s) => `  - ${s.key}${s.label ? ` ("${s.label.slice(0, 40)}")` : ""}: ${s.display}`);
}

/** The page's fields: the main document, plus iframe fields when the main one lacks what `kind` needs. */
async function scanAll(page: AutofillPage, kind: "card" | "address"): Promise<AutofillScan> {
  const scan = await page.scan();
  const needFrames = (scan.frames ?? 0) > 0 && (kind === "card"
    ? !scan.fields.some((f) => classifyField(f) === "cc-number")
    : !scan.fields.some((f) => { const k = classifyField(f); return !!k && !CARD_KEYS.has(k); }));
  if (needFrames) {
    const inFrames = await page.frameFields().catch(() => []);
    return { ...scan, fields: [...scan.fields, ...inFrames] };
  }
  return scan;
}

export interface BrowserAutofillDeps {
  /** The page, through the agent's browser. */
  page: AutofillPage;
  vault?: ResolvedVault;
  /** The approval step and spending log for cards (unset: cards cannot be filled here). */
  cardPayments?: CardPaymentAccess;
}

export function createBrowserAutofillTool(deps: () => BrowserAutofillDeps): AgentTool<typeof AutofillSchema> {
  return {
    name: "browser_autofill",
    label: "Browser Autofill",
    description: "Fill the form on the current page from your vault, like a browser's autofill: kind \"address\" (shipping or invoicing data, "
      + "incl. P.IVA, codice fiscale, PEC, SDI) or kind \"card\" (a payment card: number, expiry, CVV, cardholder, plus its billing address). "
      + "Values go straight into the page: you never see a card number or CVV, the result shows masked values. A card is a payment: pass amount, "
      + "currency and reason; a person approves it in Polpo (small amounts may be approved automatically by the card's rule). "
      + "If the approval is still pending the result gives an approval_id: call again with it. 3-D Secure, when the bank asks, is confirmed by the "
      + "cardholder on their phone. Never type card data with browser_fill or browser_type.",
    parameters: AutofillSchema,
    async execute(_id, params) {
      const { page, vault, cardPayments } = deps();
      const fail = (text: string, details: Record<string, unknown> = {}) => ({ content: [{ type: "text" as const, text: `Error: ${text}` }], details: { error: true, ...details } });
      const entry = String(params.entry ?? "").trim();
      const kind = params.kind === "card" ? "card" : "address";
      if (!vault || !vault.has(entry)) {
        const names = vault?.list().filter((s) => s.type === kind).map((s) => s.service) ?? [];
        return fail(`no vault entry "${entry}". Your ${kind === "card" ? "cards" : "addresses"}: ${names.join(", ") || "none"}.`);
      }
      const type = vault.typeOf?.(entry);
      if (type !== kind) return fail(`vault entry "${entry}" is ${type ? `a ${type} entry` : "not"} ${kind === "card" ? "a payment card" : "an address"}.`);
      const mapping = params.fields && typeof params.fields === "object" ? params.fields as Partial<Record<AutofillKey, string>> : undefined;
      const section = params.section === "shipping" || params.section === "billing" ? params.section : undefined;
      const mask = outputMasker(vault);

      // ── address ──
      if (kind === "address") {
        const address = addressView(vault.get(entry));
        let scan: AutofillScan;
        try { scan = await scanAll(page, "address"); } catch (err) { return fail(`could not read the page: ${mask(err instanceof Error ? err.message : String(err))}`); }
        const { steps, unmatched } = planAutofill(scan, "address", { address }, { ...(mapping ? { mapping } : {}), ...(section ? { section } : {}) });
        if (steps.length === 0) {
          return fail(`no address fields found on ${scan.origin ?? "this page"}${unmatched.length ? ` (no value or no matching option for: ${unmatched.join(", ")})` : ""}. `
            + "Check the page with browser_snapshot and pass `fields` with explicit selectors or refs.", { origin: scan.origin });
        }
        const { filled, failed } = await runSteps(page, steps);
        const lines = [`Filled ${filled.length} field${filled.length === 1 ? "" : "s"} on ${scan.origin ?? "the page"} from address "${entry}":`, ...describeSteps(filled)];
        if (failed.length) lines.push(`Could not fill: ${failed.map((f) => `${f.step.key} (${mask(f.error).slice(0, 120)})`).join("; ")}`);
        lines.push("Check the form (browser_snapshot) before submitting.");
        return {
          content: [{ type: "text" as const, text: mask(lines.join("\n")) }],
          details: { entry, kind, origin: scan.origin, filled: filled.map((s) => ({ field: s.key, value: s.display })), failed: failed.map((f) => f.step.key) },
        };
      }

      // ── card ──
      const view = vault.cardView?.(entry);
      const secrets = vault.cardSecrets?.(entry);
      if (!view || !secrets?.number) return fail(`the card "${entry}" has no number stored: complete it in the vault.`);
      if (view.expired) return fail(`the card ${describeMaskedCard(view)} expired: ask a person to update it.`);
      if (!cardPayments) return fail("card payments need Polpo's approval step, which is not available here, so the card cannot be filled.");
      const billing = view.billingAddress && vault.typeOf?.(view.billingAddress) === "address" ? addressView(vault.get(view.billingAddress)) : undefined;

      let scan: AutofillScan;
      try { scan = await scanAll(page, "card"); } catch (err) { return fail(`could not read the page: ${mask(err instanceof Error ? err.message : String(err))}`); }
      // what would be filled (no secrets in the plan yet): nothing to ask about when the page has no card fields
      const preview = planAutofill(scan, "card", { card: { view, number: "0", cvv: "0" }, ...(billing ? { address: billing } : {}) }, { ...(mapping ? { mapping } : {}), ...(section ? { section } : {}) });
      if (!preview.steps.some((s) => CARD_KEYS.has(s.key))) {
        return fail(`no card fields found on ${scan.origin ?? "this page"}${(scan.frames ?? 0) > 0 ? " (the card form may be in a payment provider's frame that cannot be read: ask a person to take control, or pass `fields` with snapshot refs)" : ""}. `
          + "Open the payment step first, or pass `fields` with explicit selectors or refs.", { origin: scan.origin });
      }
      const amount = parseAmount(params.amount as unknown);
      const auth = await cardPayments.authorize({
        service: entry,
        ...(scan.origin ? { origin: scan.origin } : {}), ...(scan.title ? { title: scan.title } : {}),
        ...(amount !== undefined ? { amount } : {}), ...(typeof params.currency === "string" ? { currency: params.currency } : {}),
        ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
        ...(typeof params.approval_id === "string" && params.approval_id ? { approvalId: params.approval_id } : {}),
        ...(typeof params.wait_minutes === "number" ? { waitMs: Math.round(params.wait_minutes * 60_000) } : {}),
      });
      if (!auth.ok) {
        return fail(`${mask(auth.error)}. The card was not filled.`, { card: describeMaskedCard(view), ...(auth.approvalId ? { approval_id: auth.approvalId } : {}), status: auth.status });
      }
      if (auth.status === "pending") {
        return {
          content: [{
            type: "text" as const,
            text: `Waiting for a person to approve paying with ${describeMaskedCard(view)} on ${scan.origin ?? "this page"} (approval ${auth.approvalId}; ${auth.reason}). `
              + `Nothing was filled. Call browser_autofill again with approval_id: "${auth.approvalId}" to continue once it is approved (keep this page open).`,
          }],
          details: { entry, kind, status: "pending", approval_id: auth.approvalId, origin: scan.origin },
        };
      }

      // approved: scan again (the page may have changed while waiting), then type the card
      let fresh: AutofillScan;
      try { fresh = await scanAll(page, "card"); } catch (err) {
        await cardPayments.complete(auth.spendId, { outcome: "fill_failed", error: "could not read the page" });
        return fail(`could not read the page: ${mask(err instanceof Error ? err.message : String(err))}`);
      }
      if (scan.origin && fresh.origin && fresh.origin !== scan.origin) {
        await cardPayments.complete(auth.spendId, { outcome: "fill_failed", error: `the page moved to ${fresh.origin}` });
        return fail(`the page is now ${fresh.origin}, the approval was for ${scan.origin}: the card was not filled.`);
      }
      const plan = planAutofill(fresh, "card", { card: { view, ...secrets }, ...(billing ? { address: billing } : {}) }, { ...(mapping ? { mapping } : {}), ...(section ? { section } : {}) });
      const typedMask = outputMasker(vault, [secrets.number, ...(secrets.cvv && secrets.cvv.length >= 6 ? [secrets.cvv] : [])].filter((x): x is string => !!x));
      const { filled, failed } = await runSteps(page, plan.steps);
      const cardFilled = filled.filter((s) => CARD_KEYS.has(s.key));
      // a typed number and CVV show as dots in screenshots (fields of the main page; a provider's frame keeps its own look)
      await page.conceal?.(filled.filter((s) => s.key === "cc-number" || s.key === "cc-csc").map((s) => s.target)).catch(() => undefined);
      await cardPayments.complete(auth.spendId, {
        outcome: cardFilled.length > 0 ? "filled" : "fill_failed", filled: filled.map((s) => s.key),
        ...(failed.length ? { error: typedMask(failed.map((f) => `${f.step.key}: ${f.error}`).join("; ")).slice(0, 300) } : {}),
      });
      const lines = [
        `${auth.approvedBy === "auto" ? "Approved automatically" : "Approved"} (${auth.reason}). Filled ${filled.length} field${filled.length === 1 ? "" : "s"} on ${fresh.origin ?? "the page"} with ${describeMaskedCard(view)}:`,
        ...describeSteps(filled),
      ];
      if (failed.length) lines.push(`Could not fill: ${failed.map((f) => `${f.step.key} (${typedMask(f.error).slice(0, 120)})`).join("; ")}`);
      const missing = (["cc-number", "cc-csc"] as const).filter((k) => !filled.some((s) => s.key === k) && !(k === "cc-csc" && !secrets.cvv));
      if (missing.length) lines.push(`Not filled: ${missing.join(", ")}. If they are in a payment provider's frame Polpo cannot reach, ask a person to take control for that step.`);
      lines.push("Check the order total, then submit. If the bank asks for 3-D Secure, the cardholder confirms it on their phone: wait for it. "
        + "Do not screenshot or read back the card fields.");
      return {
        content: [{ type: "text" as const, text: typedMask(lines.join("\n")) }],
        details: {
          entry, kind, origin: fresh.origin, card: describeMaskedCard(view), approved_by: auth.approvedBy, ...(auth.approvalId ? { approval_id: auth.approvalId } : {}),
          spend_id: auth.spendId, filled: filled.map((s) => ({ field: s.key, value: s.display })), failed: failed.map((f) => f.step.key),
        },
      };
    },
  };
}

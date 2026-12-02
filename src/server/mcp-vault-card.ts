/**
 * The vault card (an MCP App shown by polpo_vault_show): an agent's addresses (with the Italian
 * invoicing fields), payment cards (masked: brand, last 4 digits, expiry, approval rule) and other
 * credentials (field names only), with the latest card payments; or one entry. Built from the REST
 * shapes; the widget (widgets/vault-card) draws it, the text is for clients without MCP Apps.
 *
 * Defense in depth: only whitelisted fields are copied. A card's number or CVV can never reach the
 * card or its text, whatever the API returns.
 */
export interface VaultCardKey { createdAt: number; seq: number }
type Appearance = { light?: Record<string, string>; dark?: Record<string, string> };

export const ADDRESS_FIELDS = ["fullName", "company", "line1", "line2", "postalCode", "city", "province", "country", "phone", "email", "vatNumber", "taxCode", "pec", "sdiCode"] as const;
export type AddressField = typeof ADDRESS_FIELDS[number];

export const BRAND_NAMES: Record<string, string> = {
  visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", diners: "Diners Club", jcb: "JCB", unionpay: "UnionPay", maestro: "Maestro",
};

export interface VaultCardAddress {
  service: string; label?: string; sharedFrom?: string;
  /** "Mario Rossi · Acme Srl, Via Roma 1, 20100 Milano (MI), IT" */
  line: string;
  /** P.IVA, CF, PEC, SDI (only those present). */
  fiscal: Array<{ label: "P.IVA" | "CF" | "PEC" | "SDI"; value: string }>;
  phone?: string; email?: string;
}

export interface VaultCardPaymentCard {
  service: string; sharedFrom?: string;
  label?: string; brand: string; brandName: string; last4: string; expiry?: string; expired?: boolean; cardholder?: string; billingAddress?: string;
  approval: "always" | "threshold"; autoApproveBelow?: { amount: number; currency: string };
}

export interface VaultCardOther { service: string; type: string; label?: string; sharedFrom?: string; fields: string[] }

export type VaultPaymentOutcome = "pending" | "approved" | "filled" | "fill_failed" | "rejected" | "expired";
export interface VaultCardPayment {
  at: string; agent: string; owner?: string; service?: string; brand: string; brandName: string; last4: string;
  host?: string; amount?: number; currency?: string; outcome: VaultPaymentOutcome | string; approvedBy?: "auto" | "person"; taskId?: string; title?: string;
}

export interface VaultCard {
  kind: "vault"; key: VaultCardKey; generatedAt: string; agent: string;
  /** One entry's view. */
  service?: string;
  addresses: VaultCardAddress[]; cards: VaultCardPaymentCard[]; others: VaultCardOther[];
  /** The latest card payments (by the agent; with a card's service, that card's). */
  payments: VaultCardPayment[];
  link?: string; appearance?: Appearance;
}

/** The REST shapes the card reads (GET /vault/entries/:agent, GET /vault/cards/spending). */
export interface VaultEntryShape {
  service: string; type: string; label?: string; sharedFrom?: string; readOnly?: boolean; keys?: string[];
  card?: Record<string, unknown>; address?: Record<string, unknown>;
}
export interface CardSpendShape {
  at: string; agent: string; owner?: string; service?: string; card?: Record<string, unknown>; taskId?: string; origin?: string; title?: string;
  amount?: number; currency?: string; reason?: string; approvalId?: string; approvedBy?: string; outcome: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const last4Of = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-4);
const brandOf = (v: unknown) => (str(v) ?? "unknown").toLowerCase();

/** Only a card's masked fields: never anything else from the API. */
export function maskedCard(service: string, c: Record<string, unknown>, sharedFrom?: string): VaultCardPaymentCard {
  const brand = brandOf(c.brand);
  const auto = c.autoApproveBelow as { amount?: unknown; currency?: unknown } | undefined;
  const amount = auto && typeof auto === "object" ? Number(auto.amount) : NaN;
  return {
    service, ...(sharedFrom ? { sharedFrom } : {}),
    ...(str(c.label) ? { label: str(c.label) } : {}), brand, brandName: BRAND_NAMES[brand] ?? "Card", last4: last4Of(c.last4),
    ...(str(c.expiry) ? { expiry: str(c.expiry) } : {}), ...(c.expired === true ? { expired: true } : {}),
    ...(str(c.cardholder) ? { cardholder: str(c.cardholder) } : {}), ...(str(c.billingAddress) ? { billingAddress: str(c.billingAddress) } : {}),
    approval: c.approval === "threshold" ? "threshold" : "always",
    ...(Number.isFinite(amount) && str(auto?.currency) ? { autoApproveBelow: { amount, currency: String(auto!.currency).toUpperCase().slice(0, 3) } } : {}),
  };
}

/** An address's line and fiscal fields, from the whitelisted fields only. */
export function addressOf(service: string, raw: Record<string, unknown>, label?: string, sharedFrom?: string): VaultCardAddress {
  const a = Object.fromEntries(ADDRESS_FIELDS.map((f) => [f, str(raw[f])]).filter(([, v]) => v)) as Partial<Record<AddressField, string>>;
  const who = [a.fullName, a.company].filter(Boolean).join(" · ");
  const city = `${[a.postalCode, a.city].filter(Boolean).join(" ")}${a.province ? ` (${a.province})` : ""}`.trim();
  const line = [who, [a.line1, a.line2].filter(Boolean).join(", "), city, a.country].filter(Boolean).join(", ");
  const fiscal = ([["P.IVA", a.vatNumber], ["CF", a.taxCode], ["PEC", a.pec], ["SDI", a.sdiCode]] as const)
    .filter(([, v]) => v).map(([l, v]) => ({ label: l, value: v! }));
  return { service, ...(label ? { label } : {}), ...(sharedFrom ? { sharedFrom } : {}), line, fiscal, ...(a.phone ? { phone: a.phone } : {}), ...(a.email ? { email: a.email } : {}) };
}

const hostOf = (origin: string | undefined) => {
  if (!origin) return undefined;
  try { return new URL(origin).host || origin; } catch { return origin.slice(0, 120); }
};
const OUTCOMES = new Set(["pending", "approved", "filled", "fill_failed", "rejected", "expired"]);

/** A payment row: the card masked, the site as its host. */
export function paymentOf(p: CardSpendShape): VaultCardPayment {
  const c = (p.card && typeof p.card === "object" ? p.card : {}) as Record<string, unknown>;
  const brand = brandOf(c.brand);
  return {
    at: String(p.at ?? ""), agent: String(p.agent ?? ""), ...(str(p.owner) ? { owner: p.owner } : {}), ...(str(p.service) ? { service: p.service } : {}),
    brand, brandName: BRAND_NAMES[brand] ?? "Card", last4: last4Of(c.last4),
    ...(hostOf(str(p.origin)) ? { host: hostOf(str(p.origin)) } : {}),
    ...(typeof p.amount === "number" && Number.isFinite(p.amount) ? { amount: p.amount } : {}), ...(str(p.currency) ? { currency: String(p.currency).slice(0, 3) } : {}),
    outcome: OUTCOMES.has(p.outcome) ? p.outcome : "pending",
    ...(p.approvedBy === "auto" || p.approvedBy === "person" ? { approvedBy: p.approvedBy } : {}),
    ...(str(p.taskId) ? { taskId: p.taskId } : {}), ...(str(p.title) ? { title: String(p.title).slice(0, 200) } : {}),
  };
}

export function buildVaultCard(o: { agent: string; service?: string; entries: VaultEntryShape[]; payments: CardSpendShape[]; key: VaultCardKey; link?: string }): VaultCard {
  const entries = o.service ? o.entries.filter((e) => e.service === o.service) : o.entries;
  const addresses: VaultCardAddress[] = [];
  const cards: VaultCardPaymentCard[] = [];
  const others: VaultCardOther[] = [];
  for (const e of entries) {
    const service = String(e.service);
    const shared = str(e.sharedFrom);
    if (e.type === "card" && e.card && typeof e.card === "object") cards.push(maskedCard(service, e.card, shared));
    else if (e.type === "address" && e.address && typeof e.address === "object") addresses.push(addressOf(service, e.address, str(e.label), shared));
    else {
      others.push({
        service, type: String(e.type), ...(str(e.label) ? { label: str(e.label) } : {}), ...(shared ? { sharedFrom: shared } : {}),
        fields: Array.isArray(e.keys) ? e.keys.filter((k): k is string => typeof k === "string") : [],
      });
    }
  }
  return {
    kind: "vault", key: o.key, generatedAt: new Date().toISOString(), agent: o.agent, ...(o.service ? { service: o.service } : {}),
    addresses, cards, others, payments: o.payments.slice(0, 10).map(paymentOf), ...(o.link ? { link: o.link } : {}),
  };
}

export const approvalText = (c: Pick<VaultCardPaymentCard, "approval" | "autoApproveBelow">) =>
  (c.approval === "threshold" && c.autoApproveBelow ? `automatic below ${c.autoApproveBelow.amount.toFixed(2)} ${c.autoApproveBelow.currency}` : "always ask");

export const CARD_NOTE = "For agents, use a dedicated virtual card with a spending limit. 3-D Secure confirmations still go to the owner's phone.";

/** The card as text (clients without MCP Apps). */
export function vaultCardText(card: VaultCard): string {
  const lines: string[] = [`${card.agent}'s vault${card.service ? ` · ${card.service}` : ""}`];
  if (!card.addresses.length && !card.cards.length && !card.others.length) lines.push(card.service ? `No vault entry "${card.service}".` : "No vault entries.");
  if (card.addresses.length) {
    lines.push("Addresses:");
    for (const a of card.addresses) {
      lines.push(`- ${a.service}${a.label ? ` (${a.label})` : ""}: ${a.line || "empty"}${a.fiscal.length ? ` · ${a.fiscal.map((f) => `${f.label} ${f.value}`).join(" · ")}` : ""}${a.sharedFrom ? ` (shared from ${a.sharedFrom})` : ""}`);
    }
  }
  if (card.cards.length) {
    lines.push("Payment cards:");
    for (const c of card.cards) {
      lines.push(`- ${c.service}${c.label ? ` (${c.label})` : ""}: ${c.brandName} •••• ${c.last4 || "????"}${c.expiry ? ` exp ${c.expiry}${c.expired ? " (EXPIRED)" : ""}` : ""}`
        + `${c.cardholder ? `, ${c.cardholder}` : ""}, approval ${approvalText(c)}${c.billingAddress ? `, billing address ${c.billingAddress}` : ""}${c.sharedFrom ? ` (shared from ${c.sharedFrom})` : ""}`);
    }
    lines.push(CARD_NOTE);
  }
  if (card.others.length) {
    lines.push("Other credentials:");
    for (const x of card.others) lines.push(`- ${x.service} (${x.type}${x.label ? `, ${x.label}` : ""}): ${x.fields.join(", ") || "no fields"}${x.sharedFrom ? ` (shared from ${x.sharedFrom})` : ""}`);
  }
  if (card.payments.length) {
    lines.push("Latest card payments:");
    for (const p of card.payments) {
      lines.push(`- ${p.at.slice(0, 16).replace("T", " ")} · ${p.agent} · ${p.brandName} •••• ${p.last4 || "????"} · ${p.host ?? "unknown site"} · `
        + `${p.amount !== undefined ? `${p.amount.toFixed(2)} ${p.currency ?? ""}`.trim() : "no amount"} · ${p.outcome}${p.approvedBy ? ` (${p.approvedBy})` : ""}`);
    }
  }
  if (card.link) lines.push(`Add or change secrets in the dashboard: ${card.link}`);
  return lines.join("\n");
}

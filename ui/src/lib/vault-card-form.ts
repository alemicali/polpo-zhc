/**
 * The logic behind the vault's card and address editors (components/agents/vault-card-forms.tsx):
 * form state, client-side validation (the server validates again), the credentials to send and
 * the labels of a masked card. Never keeps a stored card number or CVV: the server does not return them.
 */
import {
  CARD_BRAND_LABELS,
  VAULT_ADDRESS_FIELDS,
  cardBrand,
  cardExpired,
  cvvLength,
  formatMoney,
  luhnValid,
  normalizeCardNumber,
  normalizeCurrency,
  parseAmount,
  parseCardExpiry,
  type CardBrand,
  type VaultAddressField,
} from "@polpo-ai/core/vault-cards";
import type { MaskedCardView, VaultAddress } from "@polpo-ai/react";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type AddressFormState = Record<VaultAddressField, string>;

export function defaultAddressForm(initial?: VaultAddress): AddressFormState {
  const out = {} as AddressFormState;
  for (const f of VAULT_ADDRESS_FIELDS) out[f] = initial?.[f] ?? "";
  return out;
}

export type AddressErrors = Partial<Record<VaultAddressField | "who", string>>;

export function validateAddressForm(a: AddressFormState): AddressErrors {
  const errors: AddressErrors = {};
  if (!a.fullName.trim() && !a.company.trim()) errors.who = "Add a full name or a company";
  if (!a.line1.trim()) errors.line1 = "Address line 1 is required";
  if (!a.city.trim()) errors.city = "City is required";
  if (a.country.trim() && !/^[A-Za-z]{2}$/.test(a.country.trim())) errors.country = "Two-letter ISO code (e.g. IT, DE, US)";
  if (a.email.trim() && !EMAIL_RE.test(a.email.trim())) errors.email = "Not a valid email";
  if (a.pec.trim() && !EMAIL_RE.test(a.pec.trim())) errors.pec = "Not a valid PEC address";
  return errors;
}

/** All fields: an emptied field is sent as "" so the server clears it. */
export function buildAddressCredentials(a: AddressFormState): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of VAULT_ADDRESS_FIELDS) out[f] = f === "country" ? a[f].trim().toUpperCase() : a[f].trim();
  return out;
}

export interface CardFormState {
  cardholder: string;
  number: string;
  expiry: string;
  cvv: string;
  billingAddress: string;
  approval: "always" | "threshold";
  autoApproveBelow: string;
  autoApproveCurrency: string;
  /** Edit only: type a new number and CVV (the stored ones are never shown). */
  replaceSecrets: boolean;
}

export function defaultCardForm(initial?: MaskedCardView): CardFormState {
  return {
    cardholder: initial?.cardholder ?? "",
    number: "",
    expiry: initial?.expiry ?? "",
    cvv: "",
    billingAddress: initial?.billingAddress ?? "",
    approval: initial?.approval ?? "always",
    autoApproveBelow: initial?.autoApproveBelow ? String(initial.autoApproveBelow.amount) : "",
    autoApproveCurrency: initial?.autoApproveBelow?.currency ?? "EUR",
    replaceSecrets: false,
  };
}

export type CardErrors = Partial<Record<"cardholder" | "number" | "expiry" | "cvv" | "autoApproveBelow" | "autoApproveCurrency", string>>;

/** The brand a card form refers to: the typed number's, or the stored card's when it is kept. */
export function formBrand(c: CardFormState, stored?: MaskedCardView): CardBrand {
  const n = normalizeCardNumber(c.number);
  if (n) return cardBrand(n);
  return stored?.brand ?? "unknown";
}

export function validateCardForm(c: CardFormState, opts: { isEdit: boolean; stored?: MaskedCardView }): CardErrors {
  const errors: CardErrors = {};
  if (!c.cardholder.trim()) errors.cardholder = "Cardholder name is required";
  const secrets = !opts.isEdit || c.replaceSecrets;
  if (secrets) {
    const n = normalizeCardNumber(c.number);
    if (!n) errors.number = "Card number is required";
    else if (!/^\d{12,19}$/.test(n)) errors.number = "12 to 19 digits";
    else if (!luhnValid(n)) errors.number = "This number is not valid: check the digits";
  }
  const exp = parseCardExpiry(c.expiry);
  if (!c.expiry.trim()) errors.expiry = "Expiry is required";
  else if (!exp) errors.expiry = "Use MM/YY";
  else if (cardExpired(exp)) errors.expiry = "This card has expired";
  if (secrets) {
    const cvv = c.cvv.replace(/\s/g, "");
    const brand = formBrand(c, opts.stored);
    if (!cvv) errors.cvv = "CVV is required";
    else if (!/^\d{3,4}$/.test(cvv)) errors.cvv = "3 or 4 digits";
    else if (brand !== "unknown" && cvv.length !== cvvLength(brand)) errors.cvv = `${CARD_BRAND_LABELS[brand]} uses ${cvvLength(brand)} digits`;
  }
  if (c.approval === "threshold") {
    const amount = parseAmount(c.autoApproveBelow);
    if (amount === undefined || amount <= 0) errors.autoApproveBelow = "An amount above 0";
    if (!normalizeCurrency(c.autoApproveCurrency)) errors.autoApproveCurrency = "ISO code, e.g. EUR";
  }
  return errors;
}

/**
 * The credentials to send. New card: everything. Edit: only what changed against `initial`
 * (number and CVV only when replaced; "" clears the billing address).
 */
export function buildCardCredentials(c: CardFormState, initial?: CardFormState): Record<string, string> {
  const amount = parseAmount(c.autoApproveBelow);
  const currency = normalizeCurrency(c.autoApproveCurrency) ?? "";
  const full: Record<string, string> = {
    cardholder: c.cardholder.trim(),
    expiry: c.expiry.trim(),
    billingAddress: c.billingAddress,
    approval: c.approval,
    ...(c.approval === "threshold" ? { autoApproveBelow: amount !== undefined ? String(amount) : "", autoApproveCurrency: currency } : {}),
  };
  if (!initial) {
    if (!full.billingAddress) delete full.billingAddress;
    return { ...full, number: normalizeCardNumber(c.number), cvv: c.cvv.replace(/\s/g, "") };
  }
  const out: Record<string, string> = {};
  if (full.cardholder !== initial.cardholder.trim()) out.cardholder = full.cardholder;
  if (full.expiry !== initial.expiry.trim()) out.expiry = full.expiry;
  if (c.billingAddress !== initial.billingAddress) out.billingAddress = c.billingAddress;
  if (c.approval !== initial.approval) out.approval = c.approval;
  if (c.approval === "threshold") {
    const initialAmount = parseAmount(initial.autoApproveBelow);
    if (c.approval !== initial.approval || amount !== initialAmount || currency !== normalizeCurrency(initial.autoApproveCurrency)) {
      out.approval = "threshold";
      out.autoApproveBelow = full.autoApproveBelow!;
      out.autoApproveCurrency = full.autoApproveCurrency!;
    }
  }
  if (c.replaceSecrets) {
    out.number = normalizeCardNumber(c.number);
    out.cvv = c.cvv.replace(/\s/g, "");
  }
  return out;
}

/** "Visa •••• 4242". */
export function maskedCardLabel(card: Pick<MaskedCardView, "brand" | "last4">): string {
  return `${CARD_BRAND_LABELS[card.brand as CardBrand] ?? "Card"} •••• ${card.last4 || "????"}`;
}

/** "Always ask" / "Automatic below 50.00 EUR". */
export function approvalRuleLabel(card: Pick<MaskedCardView, "approval" | "autoApproveBelow">): string {
  return card.approval === "threshold" && card.autoApproveBelow
    ? `Automatic below ${formatMoney(card.autoApproveBelow.amount, card.autoApproveBelow.currency)}`
    : "Always asks for approval";
}

/** "12,50 €" in the person's locale (falls back to "12.50 EUR"). */
export function formatPaymentAmount(amount?: number, currency?: string): string {
  if (amount === undefined || !Number.isFinite(amount)) return "—";
  if (currency) {
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);
    } catch {
      return formatMoney(amount, currency);
    }
  }
  return formatMoney(amount);
}

export function hostOf(origin?: string): string | undefined {
  if (!origin) return undefined;
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

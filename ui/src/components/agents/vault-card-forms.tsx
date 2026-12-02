/**
 * Payment cards and addresses in an agent's vault: the editors, the masked rows, the virtual-card
 * recommendation and the spending log.
 *
 * A card's number and CVV are typed here once and never come back: the server returns only the
 * masked view (brand, last four digits, expiry, cardholder, approval rule). Editing a card sends
 * only what changed; the stored number and CVV stay unless the person replaces them.
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Check, CreditCard, ExternalLink, Loader2, MapPin, ShieldCheck, Smartphone, Wallet } from "lucide-react";
import {
  CARD_BRAND_LABELS,
  VAULT_ADDRESS_FIELD_LABELS,
  cardBrand,
  cardExpired,
  formatAddressLine,
  luhnValid,
  normalizeCardNumber,
  parseCardExpiry,
  type VaultAddressField,
} from "@polpo-ai/core/vault-cards";
import {
  approvalRuleLabel,
  formBrand,
  formatPaymentAmount,
  hostOf,
  maskedCardLabel,
  type AddressErrors,
  type AddressFormState,
  type CardErrors,
  type CardFormState,
} from "@/lib/vault-card-form";
import { useCardSpending } from "@polpo-ai/react";
import type { CardSpendOutcome, CardSpendQuery, CardSpendRecord, MaskedCardView, VaultAddress, VaultEntryMeta } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { Field, Toggle } from "./vault-form-primitives";

// ── Address ──────────────────────────────────────────

const ADDRESS_PLACEHOLDERS: Partial<Record<VaultAddressField, string>> = {
  fullName: "Mario Rossi",
  company: "Rossi S.r.l.",
  line1: "Via Roma 1",
  line2: "Floor 2, int. 4",
  postalCode: "20121",
  city: "Milano",
  province: "MI",
  country: "IT",
  phone: "+39 02 1234567",
  email: "billing@example.com",
  vatNumber: "IT01234567890",
  taxCode: "RSSMRA80A01F205X",
  pec: "rossi@pec.it",
  sdiCode: "0000000",
};

const ADDRESS_GROUPS: Array<{ title: string; fields: Array<VaultAddressField | [VaultAddressField, VaultAddressField]> }> = [
  { title: "Who", fields: [["fullName", "company"]] },
  { title: "Where", fields: ["line1", "line2", ["postalCode", "city"], ["province", "country"]] },
  { title: "Contacts", fields: [["phone", "email"]] },
  { title: "Invoicing (Italy)", fields: [["vatNumber", "taxCode"], ["pec", "sdiCode"]] },
];

export function AddressForm({
  value,
  errors,
  onChange,
}: {
  value: AddressFormState;
  errors: AddressErrors;
  onChange: (patch: Partial<AddressFormState>) => void;
}) {
  const input = (f: VaultAddressField) => (
    <Field
      key={f}
      label={VAULT_ADDRESS_FIELD_LABELS[f]}
      required={f === "line1" || f === "city"}
      error={errors[f]}
      hint={f === "country" ? "Two letters, e.g. IT" : f === "sdiCode" ? "7 characters; 0000000 if you use PEC" : undefined}
    >
      <Input
        className={cn("h-8 text-xs", (f === "country" || f === "vatNumber" || f === "taxCode" || f === "sdiCode") && "font-mono uppercase")}
        placeholder={ADDRESS_PLACEHOLDERS[f]}
        value={value[f]}
        maxLength={f === "country" ? 2 : undefined}
        type={f === "email" || f === "pec" ? "email" : f === "phone" ? "tel" : "text"}
        aria-label={VAULT_ADDRESS_FIELD_LABELS[f]}
        onChange={(e) => onChange({ [f]: e.target.value } as Partial<AddressFormState>)}
      />
    </Field>
  );
  return (
    <div className="space-y-4">
      {ADDRESS_GROUPS.map((g) => (
        <div key={g.title} className="space-y-2">
          <p className="text-label text-muted-foreground">{g.title}</p>
          {g.fields.map((row) =>
            Array.isArray(row) ? (
              <div key={row.join("-")} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {row.map(input)}
              </div>
            ) : (
              input(row)
            ),
          )}
          {g.title === "Who" && errors.who && <p className="text-micro text-destructive leading-tight">{errors.who}</p>}
        </div>
      ))}
    </div>
  );
}

/** One line of an address plus its fiscal fields (the rows of the vault list). */
export function AddressSummary({ address }: { address: VaultAddress }) {
  const line = formatAddressLine(address);
  const fiscal: Array<[string, string | undefined]> = [
    ["P.IVA", address.vatNumber],
    ["CF", address.taxCode],
    ["PEC", address.pec],
    ["SDI", address.sdiCode],
  ];
  const contacts = [address.phone, address.email].filter(Boolean).join(" · ");
  return (
    <div className="space-y-1 min-w-0">
      <p className="text-xs text-foreground/90 break-words">{line || <span className="italic text-muted-foreground">Empty address</span>}</p>
      {contacts && <p className="text-caption text-muted-foreground break-words">{contacts}</p>}
      {fiscal.some(([, v]) => v) && (
        <div className="flex flex-wrap gap-1.5">
          {fiscal.filter(([, v]) => v).map(([k, v]) => (
            <span key={k} className="inline-flex items-center gap-1 rounded-xs bg-muted/50 border border-border/30 px-2 py-0.5 text-caption text-muted-foreground">
              {k} <span className="font-mono text-foreground/80">{v}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Card ─────────────────────────────────────────────

const selectClass = "h-8 w-full rounded-control border border-border bg-background px-2 text-xs";

function NumberFeedback({ number }: { number: string }) {
  const n = normalizeCardNumber(number);
  if (!n) return <>Digits only; spaces are fine. It is never shown again after saving.</>;
  const brand = cardBrand(n);
  const complete = /^\d{12,19}$/.test(n);
  const valid = complete && luhnValid(n);
  return (
    <span className="flex flex-wrap items-center gap-1.5" data-testid="card-number-feedback">
      <span className="inline-flex items-center gap-1 text-foreground/80">
        <CreditCard className="h-3 w-3" aria-hidden /> {brand === "unknown" ? "Unknown brand" : CARD_BRAND_LABELS[brand]}
      </span>
      <span aria-hidden>·</span>
      {!complete ? (
        <span>{n.length} digits</span>
      ) : valid ? (
        <span className="inline-flex items-center gap-1 text-success"><Check className="h-3 w-3" aria-hidden /> Number looks valid</span>
      ) : (
        <span className="inline-flex items-center gap-1 text-destructive"><AlertTriangle className="h-3 w-3" aria-hidden /> Check digit doesn't match</span>
      )}
    </span>
  );
}

export function CardForm({
  value,
  errors,
  onChange,
  isEdit,
  stored,
  addresses,
}: {
  value: CardFormState;
  errors: CardErrors;
  onChange: (patch: Partial<CardFormState>) => void;
  isEdit: boolean;
  /** Edit: the stored card's masked view. */
  stored?: MaskedCardView;
  /** The agent's own address entries (billing address choices). */
  addresses: VaultEntryMeta[];
}) {
  const showSecrets = !isEdit || value.replaceSecrets;
  const brand = formBrand(value, stored);
  const exp = parseCardExpiry(value.expiry);
  return (
    <div className="space-y-4">
      <VirtualCardAdvice />

      <div className="space-y-3">
        <Field label="Cardholder" required error={errors.cardholder} hint="As printed on the card">
          <Input
            className="h-8 text-xs"
            placeholder="MARIO ROSSI"
            autoComplete="off"
            value={value.cardholder}
            onChange={(e) => onChange({ cardholder: e.target.value })}
            aria-label="Cardholder"
          />
        </Field>

        {isEdit && stored && (
          <div className="flex items-center gap-2 rounded-control border border-border/50 bg-muted/30 px-3 py-2">
            <CreditCard className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
            <span className="text-xs font-mono">{maskedCardLabel(stored)}</span>
            <span className="text-micro text-muted-foreground ml-auto">Number and CVV are stored and never shown</span>
          </div>
        )}
        {isEdit && (
          <Toggle
            checked={value.replaceSecrets}
            onChange={(v) => onChange({ replaceSecrets: v, ...(v ? {} : { number: "", cvv: "" }) })}
            label="Replace card number / CVV"
            hint="Only for a new or reissued card. Otherwise the stored ones stay."
          />
        )}

        {showSecrets && (
          <Field label="Card number" required error={errors.number} hint={<NumberFeedback number={value.number} />}>
            <Input
              className="h-8 text-xs font-mono"
              placeholder="4242 4242 4242 4242"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              maxLength={23}
              value={value.number}
              onChange={(e) => onChange({ number: e.target.value.replace(/[^\d\s-]/g, "") })}
              aria-label="Card number"
            />
          </Field>
        )}

        <div className="grid grid-cols-2 gap-2">
          <Field
            label="Expiry"
            required
            error={errors.expiry}
            hint={exp && cardExpired(exp) ? undefined : "MM/YY"}
          >
            <Input
              className="h-8 text-xs font-mono"
              placeholder="MM/YY"
              inputMode="numeric"
              autoComplete="off"
              maxLength={7}
              value={value.expiry}
              onChange={(e) => onChange({ expiry: e.target.value })}
              aria-label="Expiry"
            />
          </Field>
          {showSecrets && (
            <Field
              label="CVV"
              required
              error={errors.cvv}
              hint={brand === "amex" ? "4 digits on the front" : "3 digits on the back"}
            >
              <Input
                className="h-8 text-xs font-mono"
                type="password"
                placeholder={brand === "amex" ? "••••" : "•••"}
                inputMode="numeric"
                autoComplete="off"
                maxLength={4}
                value={value.cvv}
                onChange={(e) => onChange({ cvv: e.target.value.replace(/\D/g, "") })}
                aria-label="CVV"
              />
            </Field>
          )}
        </div>

        <Field
          label="Billing address"
          hint={addresses.length === 0 ? "Add an Address entry to this agent's vault to pick it here." : "Filled in with the card at checkout"}
        >
          <select
            className={selectClass}
            value={value.billingAddress}
            onChange={(e) => onChange({ billingAddress: e.target.value })}
            aria-label="Billing address"
          >
            <option value="">None</option>
            {addresses.map((a) => (
              <option key={a.service} value={a.service}>
                {a.label ? `${a.label} (${a.service})` : a.service}
                {a.address ? ` · ${formatAddressLine(a.address)}` : ""}
              </option>
            ))}
            {value.billingAddress && !addresses.some((a) => a.service === value.billingAddress) && (
              <option value={value.billingAddress}>{value.billingAddress} (missing)</option>
            )}
          </select>
        </Field>
      </div>

      <div className="space-y-2 border-t border-border/40 pt-4">
        <p className="text-xs font-medium text-foreground">Approval</p>
        <div role="radiogroup" aria-label="Approval rule" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {([
            ["always", "Always ask", "Every payment waits for your OK in Approvals."],
            ["threshold", "Approve automatically below…", "Small payments go ahead alone; the rest still ask."],
          ] as const).map(([mode, title, desc]) => {
            const active = value.approval === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => onChange({ approval: mode })}
                className={cn(
                  "flex flex-col items-start gap-0.5 rounded-control border px-3 py-2 text-left transition-colors cursor-pointer",
                  active ? "border-primary bg-primary/10" : "border-border/50 hover:bg-muted/30",
                )}
              >
                <span className="text-xs font-medium">{title}{mode === "always" && <span className="text-muted-foreground font-normal"> (default)</span>}</span>
                <span className="text-micro text-muted-foreground">{desc}</span>
              </button>
            );
          })}
        </div>
        {value.approval === "threshold" && (
          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-2">
              <Field label="Amount" required error={errors.autoApproveBelow} hint="Payments strictly below this amount">
                <Input
                  className="h-8 text-xs"
                  inputMode="decimal"
                  placeholder="50"
                  value={value.autoApproveBelow}
                  onChange={(e) => onChange({ autoApproveBelow: e.target.value })}
                  aria-label="Automatic approval amount"
                />
              </Field>
            </div>
            <Field label="Currency" required error={errors.autoApproveCurrency}>
              <Input
                className="h-8 text-xs font-mono uppercase"
                placeholder="EUR"
                maxLength={3}
                value={value.autoApproveCurrency}
                onChange={(e) => onChange({ autoApproveCurrency: e.target.value.toUpperCase() })}
                aria-label="Automatic approval currency"
              />
            </Field>
          </div>
        )}
        {value.approval === "threshold" && (
          <p className="text-micro text-muted-foreground">
            A payment in another currency, or with no amount, always asks.
          </p>
        )}
      </div>
    </div>
  );
}

/** Masked card row content: brand •••• last4, expiry, cardholder, approval rule, billing address. */
export function CardSummary({ card, addresses }: { card: MaskedCardView; addresses?: VaultEntryMeta[] }) {
  const billing = card.billingAddress ? addresses?.find((a) => a.service === card.billingAddress) : undefined;
  return (
    <div className="space-y-1.5 min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1.5 text-xs font-mono text-foreground" data-testid="vault-card-masked">
          <CreditCard className="h-3.5 w-3.5 text-muted-foreground" aria-hidden /> {maskedCardLabel(card)}
        </span>
        {card.expiry && (
          <span className="inline-flex items-center gap-1 text-caption text-muted-foreground">
            exp <span className="font-mono">{card.expiry}</span>
            {card.expired && (
              <Badge variant="outline" className="text-micro py-0 px-1.5 h-4 border-destructive/40 text-destructive">expired</Badge>
            )}
          </span>
        )}
        {card.cardholder && <span className="text-caption text-muted-foreground truncate">{card.cardholder}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge
          variant="outline"
          className={cn(
            "text-micro py-0 px-1.5 h-4 gap-1",
            card.approval === "threshold" ? "border-info/40 text-info" : "border-border/50 text-muted-foreground",
          )}
        >
          <ShieldCheck className="h-2.5 w-2.5" aria-hidden /> {approvalRuleLabel(card)}
        </Badge>
        {card.billingAddress && (
          <Badge
            variant="outline"
            className="text-micro py-0 px-1.5 h-4 gap-1 border-border/50 text-muted-foreground max-w-full"
            title={billing?.address ? formatAddressLine(billing.address) : `Address entry "${card.billingAddress}"`}
          >
            <MapPin className="h-2.5 w-2.5 shrink-0" aria-hidden />
            <span className="truncate">Billing: {billing?.label ?? card.billingAddress}{addresses && !billing ? " (missing)" : ""}</span>
          </Badge>
        )}
      </div>
    </div>
  );
}

// ── The recommendation ───────────────────────────────

/** Recommend a dedicated virtual card for agents (card editor and card details). */
export function VirtualCardAdvice({ className }: { className?: string }) {
  return (
    <aside
      className={cn("rounded-card border border-info/30 bg-info/5 px-3 py-2.5 space-y-1.5", className)}
      aria-label="Use a dedicated virtual card"
      data-testid="virtual-card-advice"
    >
      <p className="flex items-center gap-1.5 text-xs font-semibold text-info">
        <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden /> Give agents a dedicated virtual card
      </p>
      <p className="text-caption text-foreground/85 leading-relaxed">
        Never your main card. Create a virtual card just for agents (Revolut, Stripe Issuing or your bank's virtual
        cards all work), give it a <span className="font-medium">spending limit</span> and, where you can, lock it to
        the <span className="font-medium">merchants</span> the agent needs. If something goes wrong, you freeze one card,
        not your wallet.
      </p>
      <ul className="space-y-1 text-caption text-muted-foreground">
        <li className="flex items-start gap-1.5">
          <Smartphone className="h-3 w-3 mt-0.5 shrink-0" aria-hidden />
          <span>3-D Secure confirmations still arrive on your phone: the bank asks you, not the agent.</span>
        </li>
        <li className="flex items-start gap-1.5">
          <Check className="h-3 w-3 mt-0.5 shrink-0" aria-hidden />
          <span>Every payment asks for your approval, unless this card's automatic limit allows it.</span>
        </li>
      </ul>
    </aside>
  );
}

// ── Spending log ─────────────────────────────────────

const OUTCOME: Record<CardSpendOutcome, { label: string; className: string }> = {
  pending: { label: "Waiting approval", className: "border-warning/40 text-warning" },
  approved: { label: "Approved", className: "border-info/40 text-info" },
  filled: { label: "Filled", className: "border-success/40 text-success" },
  fill_failed: { label: "Fill failed", className: "border-destructive/40 text-destructive" },
  rejected: { label: "Rejected", className: "border-destructive/40 text-destructive" },
  expired: { label: "Expired", className: "border-border/50 text-muted-foreground" },
};

export function OutcomeBadge({ outcome }: { outcome: CardSpendOutcome }) {
  const cfg = OUTCOME[outcome] ?? OUTCOME.expired;
  return (
    <Badge variant="outline" className={cn("text-micro py-0 px-1.5 h-4 whitespace-nowrap", cfg.className)} data-outcome={outcome}>
      {cfg.label}
    </Badge>
  );
}

function SpendRow({ p, showAgent, showCard }: { p: CardSpendRecord; showAgent: boolean; showCard: boolean }) {
  const host = hostOf(p.origin);
  return (
    <tr className="border-t border-border/30 align-top" data-testid="card-spend-row">
      <td className="py-1.5 pl-2 pr-3 whitespace-nowrap text-muted-foreground" title={new Date(p.at).toLocaleString()}>
        {new Date(p.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
      </td>
      {showAgent && <td className="py-1.5 pr-3 whitespace-nowrap">{p.agent}</td>}
      {showCard && <td className="py-1.5 pr-3 whitespace-nowrap font-mono">{maskedCardLabel(p.card)}</td>}
      <td className="py-1.5 pr-3 min-w-0">
        <div className="max-w-56 space-y-0.5">
          <p className="truncate font-medium" title={p.origin}>{host ?? "—"}</p>
          {p.title && <p className="truncate text-muted-foreground" title={p.title}>{p.title}</p>}
          {p.error && <p className="text-destructive break-words">{p.error}</p>}
        </div>
      </td>
      <td className="py-1.5 pr-3 whitespace-nowrap text-right font-mono">{formatPaymentAmount(p.amount, p.currency)}</td>
      <td className="py-1.5 pr-3"><OutcomeBadge outcome={p.outcome} /></td>
      <td className="py-1.5 pr-3 whitespace-nowrap text-muted-foreground" title={p.decisionReason}>
        {p.approvedBy === "auto" ? "Auto (limit)" : p.approvedBy === "person" ? (p.resolvedBy ? `Person · ${p.resolvedBy}` : "Person") : "—"}
      </td>
      <td className="py-1.5 whitespace-nowrap">
        <span className="flex items-center gap-2">
          {p.approvalId && (
            <Link to={`/approvals?request=${encodeURIComponent(p.approvalId)}`} className="inline-flex items-center gap-0.5 text-primary hover:underline">
              Approval <ExternalLink className="h-2.5 w-2.5" aria-hidden />
            </Link>
          )}
          {p.taskId && (
            <Link to={`/tasks/${encodeURIComponent(p.taskId)}`} className="inline-flex items-center gap-0.5 text-primary hover:underline">
              Task <ExternalLink className="h-2.5 w-2.5" aria-hidden />
            </Link>
          )}
        </span>
      </td>
    </tr>
  );
}

/**
 * The spending log of a card (owner + service) or of an agent (the payments it made with any card).
 */
export function CardSpendingLog({
  query,
  showAgent = true,
  showCard = true,
  title = "Card payments",
  emptyText = "No payments yet. When an agent pays with a card, every attempt shows up here.",
}: {
  query: CardSpendQuery;
  showAgent?: boolean;
  showCard?: boolean;
  title?: string;
  emptyText?: string;
}) {
  const { payments, isLoading, error } = useCardSpending({ limit: 50, ...query });
  const [all, setAll] = useState(false);
  const shown = all ? payments : payments.slice(0, 10);
  return (
    <section className="space-y-2" aria-label={title} data-testid="card-spending-log">
      <h4 className="flex items-center gap-1.5 text-label text-muted-foreground">
        <Wallet className="h-3 w-3" aria-hidden /> {title}
        {payments.length > 0 && <span className="font-normal normal-case">· {payments.length}</span>}
      </h4>
      {isLoading && payments.length === 0 ? (
        <p className="flex items-center gap-1.5 text-caption text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /> Loading…</p>
      ) : error ? (
        <p className="text-caption text-destructive">Could not load the payments ({error.message}).</p>
      ) : payments.length === 0 ? (
        <p className="text-caption text-muted-foreground">{emptyText}</p>
      ) : (
        <div className="overflow-x-auto rounded-control border border-border/30">
          <table className="w-full text-caption">
            <thead>
              <tr className="text-left text-micro text-muted-foreground">
                <th className="py-1.5 pl-2 pr-3 font-medium">When</th>
                {showAgent && <th className="py-1.5 pr-3 font-medium">Agent</th>}
                {showCard && <th className="py-1.5 pr-3 font-medium">Card</th>}
                <th className="py-1.5 pr-3 font-medium">Site</th>
                <th className="py-1.5 pr-3 font-medium text-right">Amount</th>
                <th className="py-1.5 pr-3 font-medium">Outcome</th>
                <th className="py-1.5 pr-3 font-medium">Approved by</th>
                <th className="py-1.5 font-medium"><span className="sr-only">Links</span></th>
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => <SpendRow key={p.id} p={p} showAgent={showAgent} showCard={showCard} />)}
            </tbody>
          </table>
        </div>
      )}
      {payments.length > 10 && (
        <button type="button" className="text-caption text-muted-foreground hover:text-foreground hover:underline" onClick={() => setAll((v) => !v)}>
          {all ? "Show fewer" : `Show all ${payments.length}`}
        </button>
      )}
    </section>
  );
}

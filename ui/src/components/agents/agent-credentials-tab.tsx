/**
 * AgentCredentialsTab — vault entries assigned to this specific agent.
 * Shows service credentials (SMTP, API keys, logins, etc.) stored in the
 * encrypted vault. Provider-level OAuth profiles live in Configuration.
 *
 * Allows adding / editing / deleting credential entries directly from the UI
 * (no chat interaction needed). All payloads are sent straight to the encrypted
 * vault via PolpoClient — values are never echoed back from the server.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  KeyRound,
  Lock,
  Mail,
  Inbox,
  Fingerprint,
  Key,
  LogIn,
  Settings2,
  Plus,
  Pencil,
  Trash2,
  ChevronLeft,
  Loader2,
  X,
  Check,
  Wand2,
  Bot,
  User,
  CreditCard,
  MapPin,
  ChevronDown,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { SectionHeader } from "@/components/shared/section-header";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { useAgentDetail } from "./agent-detail-context";
import { usePolpo, useAgents } from "@polpo-ai/react";
import type { VaultEntryMeta } from "@polpo-ai/react";
import { toast } from "sonner";
import { Field, Toggle } from "./vault-form-primitives";
import { AddressForm, AddressSummary, CardForm, CardSpendingLog, CardSummary, VirtualCardAdvice } from "./vault-card-forms";
import {
  buildAddressCredentials,
  buildCardCredentials,
  defaultAddressForm,
  defaultCardForm,
  formBrand,
  maskedCardLabel,
  validateAddressForm,
  validateCardForm,
  type AddressErrors,
  type AddressFormState,
  type CardErrors,
  type CardFormState,
} from "@/lib/vault-card-form";

// ── Type metadata ──

type VaultType = VaultEntryMeta["type"];

const TYPE_META: Record<VaultType, {
  label: string;
  description: string;
  example: string;
  icon: typeof Mail;
  color: string;
}> = {
  smtp: {
    label: "SMTP",
    description: "Outgoing email server",
    example: "e.g. smtp.gmail.com — send notifications, reports",
    icon: Mail,
    color: "text-chart-1 bg-chart-1/10 border-chart-1/20",
  },
  imap: {
    label: "IMAP",
    description: "Incoming email server",
    example: "e.g. imap.gmail.com — read inbox, watch for replies",
    icon: Inbox,
    color: "text-chart-2 bg-chart-2/10 border-chart-2/20",
  },
  oauth: {
    label: "OAuth",
    description: "OAuth tokens",
    example: "Access + refresh tokens for third-party APIs",
    icon: Fingerprint,
    color: "text-chart-5 bg-chart-5/10 border-chart-5/20",
  },
  api_key: {
    label: "API Key",
    description: "Single API key / token",
    example: "e.g. OpenAI key, Stripe secret, GitHub PAT",
    icon: Key,
    color: "text-chart-4 bg-chart-4/10 border-chart-4/20",
  },
  login: {
    label: "Login",
    description: "Username & password",
    example: "Web service login (with optional URL)",
    icon: LogIn,
    color: "text-chart-3 bg-chart-3/10 border-chart-3/20",
  },
  address: {
    label: "Address",
    description: "Billing or shipping address",
    example: "Name, street, city, VAT number (P.IVA), PEC, SDI — filled into checkout and invoice forms",
    icon: MapPin,
    color: "text-info bg-info/10 border-info/20",
  },
  card: {
    label: "Payment card",
    description: "Card the agent can pay with",
    example: "Use a dedicated virtual card — number and CVV are never shown again",
    icon: CreditCard,
    color: "text-primary bg-primary/10 border-primary/20",
  },
  custom: {
    label: "Custom",
    description: "Arbitrary key/value fields",
    example: "Anything that doesn't fit the other types",
    icon: Settings2,
    color: "text-muted-foreground bg-muted-foreground/10 border-muted-foreground/20",
  },
};

const ALL_VAULT_TYPES: VaultType[] = ["smtp", "imap", "api_key", "oauth", "login", "card", "address", "custom"];

// ── Form state ──

interface CustomField {
  id: number;
  key: string;
  value: string;
}

interface FormState {
  service: string;
  label: string;
  type: VaultType;
  /** Logical mailbox account — groups SMTP+IMAP of the same mailbox.
   *  Empty string = "no account override" (resolver falls back to `service`). */
  account: string;
  /** Other agent names allowed to use this credential (shared). Owner
   *  always implicit. Empty array = owner-private. */
  allowedAgents: string[];
  // smtp / imap
  host: string;
  port: string;
  user: string;
  pass: string;
  secure: boolean;
  // oauth
  provider: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  // api_key
  keyName: string;
  keyValue: string;
  // login
  username: string;
  password: string;
  url: string;
  // custom
  customFields: CustomField[];
  // address
  address: AddressFormState;
  // card
  card: CardFormState;
}

const SERVICE_RE = /^[a-zA-Z0-9_.-]+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function defaultForm(type: VaultType): FormState {
  return {
    service: "",
    label: "",
    type,
    account: "",
    allowedAgents: [],
    host: "",
    port: type === "smtp" ? "587" : type === "imap" ? "993" : "",
    user: "",
    pass: "",
    secure: type === "imap",
    provider: "",
    accessToken: "",
    refreshToken: "",
    expiresAt: "",
    keyName: "key",
    keyValue: "",
    username: "",
    password: "",
    url: "",
    customFields: [{ id: 1, key: "", value: "" }],
    address: defaultAddressForm(),
    card: defaultCardForm(),
  };
}

// ── Validation ──

interface FormErrors {
  service?: string;
  port?: string;
  user?: string;
  username?: string;
  pass?: string;
  password?: string;
  accessToken?: string;
  keyName?: string;
  keyValue?: string;
  host?: string;
  provider?: string;
  customFields?: string;
  address?: AddressErrors;
  card?: CardErrors;
}

function validateForm(form: FormState, isEdit: boolean, storedCard?: VaultEntryMeta["card"]): FormErrors {
  const errors: FormErrors = {};

  if (!isEdit) {
    if (!form.service.trim()) errors.service = "Service is required";
    else if (!SERVICE_RE.test(form.service.trim())) {
      errors.service = "Only letters, numbers, dots, dashes, underscores";
    }
  }

  switch (form.type) {
    case "smtp":
    case "imap": {
      if (!form.host.trim()) errors.host = "Host is required";
      const portN = Number(form.port);
      if (!form.port.trim() || !Number.isInteger(portN) || portN < 1 || portN > 65535) {
        errors.port = "Port must be an integer between 1 and 65535";
      }
      if (!form.user.trim()) errors.user = "User is required";
      else if (form.user.includes("@") && !EMAIL_RE.test(form.user.trim())) {
        errors.user = "Looks like an email but is not valid";
      }
      if (!form.pass) errors.pass = "Password is required";
      break;
    }
    case "oauth": {
      if (!form.provider.trim()) errors.provider = "Provider is required";
      if (!form.accessToken) errors.accessToken = "Access token is required";
      break;
    }
    case "api_key": {
      if (!form.keyName.trim()) errors.keyName = "Key name is required";
      if (!form.keyValue) errors.keyValue = "Key value is required";
      break;
    }
    case "login": {
      if (!form.username.trim()) errors.username = "Username is required";
      if (!form.password) errors.password = "Password is required";
      break;
    }
    case "custom": {
      const filled = form.customFields.filter((f) => f.key.trim());
      if (filled.length === 0) errors.customFields = "Add at least one field";
      else {
        const keys = new Set<string>();
        for (const f of filled) {
          if (!SERVICE_RE.test(f.key.trim())) {
            errors.customFields = `Invalid key "${f.key}" (use letters, numbers, dots, dashes, underscores)`;
            break;
          }
          if (keys.has(f.key.trim())) {
            errors.customFields = `Duplicate key "${f.key}"`;
            break;
          }
          keys.add(f.key.trim());
        }
      }
      break;
    }
    case "address": {
      const e = validateAddressForm(form.address);
      if (Object.keys(e).length > 0) errors.address = e;
      break;
    }
    case "card": {
      const e = validateCardForm(form.card, { isEdit, stored: storedCard });
      if (Object.keys(e).length > 0) errors.card = e;
      break;
    }
  }
  return errors;
}

/** `initialCard`: editing a card, its form as opened (only the changed fields are sent). */
function buildCredentials(form: FormState, initialCard?: CardFormState): Record<string, string> {
  switch (form.type) {
    case "smtp":
    case "imap":
      return {
        host: form.host.trim(),
        port: String(Number(form.port)),
        user: form.user.trim(),
        pass: form.pass,
        secure: String(form.secure),
      };
    case "oauth": {
      const out: Record<string, string> = {
        provider: form.provider.trim(),
        accessToken: form.accessToken,
      };
      if (form.refreshToken) out.refreshToken = form.refreshToken;
      if (form.expiresAt) {
        const ts = new Date(form.expiresAt).getTime();
        if (!Number.isNaN(ts)) out.expiresAt = String(ts);
      }
      return out;
    }
    case "api_key":
      return { [form.keyName.trim()]: form.keyValue };
    case "login": {
      const out: Record<string, string> = {
        username: form.username.trim(),
        password: form.password,
      };
      if (form.url.trim()) out.url = form.url.trim();
      return out;
    }
    case "custom": {
      const out: Record<string, string> = {};
      for (const f of form.customFields) {
        const k = f.key.trim();
        if (k) out[k] = f.value;
      }
      return out;
    }
    case "address":
      return buildAddressCredentials(form.address);
    case "card":
      return buildCardCredentials(form.card, initialCard);
  }
}

// ── Provenance ──

/** "27 Nov 2026" — the date only. */
function shortDate(iso?: string): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** Who created the entry and when: an agent (vault_create_login) or a person. */
export function VaultProvenanceBadge({ entry }: { entry: Pick<VaultEntryMeta, "createdBy" | "createdAt" | "rotatedAt"> }) {
  const byAgent = entry.createdBy?.kind === "agent";
  const date = shortDate(entry.createdAt);
  const rotated = shortDate(entry.rotatedAt);
  const text = byAgent ? `Created by ${entry.createdBy?.agent ?? "an agent"}` : "Added by a person";
  const title = [
    byAgent
      ? `Created by agent "${entry.createdBy?.agent ?? "?"}"${entry.createdBy?.taskId ? ` in task ${entry.createdBy.taskId}` : entry.createdBy?.sessionId ? " in a chat" : ""}`
      : entry.createdBy?.by ? `Added by ${entry.createdBy.by}` : "Added by a person",
    date ? `on ${date}` : undefined,
    rotated ? `· password rotated on ${rotated}` : undefined,
  ].filter(Boolean).join(" ");
  const Icon = byAgent ? Bot : User;
  return (
    <Badge
      variant="outline"
      data-testid="vault-provenance"
      className={cn("text-micro py-0 px-1.5 h-4 gap-1", byAgent ? "border-primary/40 text-primary" : "border-border/50 text-muted-foreground")}
      title={title}
    >
      <Icon className="h-2.5 w-2.5" />
      {text}{date ? ` · ${date}` : ""}
    </Badge>
  );
}

// ── Vault Entry Card ──

function VaultEntryCard({
  entry,
  agent,
  addresses,
  onEdit,
  onDelete,
}: {
  entry: VaultEntryMeta;
  /** The agent whose vault this is (the card's owner unless it is shared from another agent). */
  agent: string;
  /** The agent's own address entries (to name a card's billing address). */
  addresses: VaultEntryMeta[];
  onEdit: () => void;
  onDelete: () => void;
}) {
  const meta = TYPE_META[entry.type] ?? TYPE_META.custom;
  const TypeIcon = meta.icon;
  const [expanded, setExpanded] = useState(false);
  const isCard = entry.type === "card";

  return (
    <div className="rounded-lg border border-border/30 bg-card/60 px-4 py-3 space-y-2.5 group">
      <div className="flex items-center gap-2.5">
        <div className={cn("flex items-center justify-center h-7 w-7 rounded-md border shrink-0", meta.color)}>
          <TypeIcon className="h-3.5 w-3.5" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-sm font-medium">{entry.service}</span>
            {entry.account && (entry.type === "smtp" || entry.type === "imap") && (
              <Badge
                variant="outline"
                className="text-micro py-0 px-1.5 h-4 border-border/50 text-muted-foreground"
                title={`Mailbox account: ${entry.account}`}
              >
                @{entry.account}
              </Badge>
            )}
            {entry.sharedFrom && (
              <Badge
                variant="outline"
                className="text-micro py-0 px-1.5 h-4 border-warning/40 text-warning"
                title={`Inherited from agent "${entry.sharedFrom}". Edit there if you need to change it.`}
              >
                shared from {entry.sharedFrom}
              </Badge>
            )}
            <VaultProvenanceBadge entry={entry} />
            {!entry.sharedFrom && entry.allowedAgents && entry.allowedAgents.length > 0 && (
              <Badge
                variant="outline"
                className="text-micro py-0 px-1.5 h-4 border-info/40 text-info"
                title={`Shared with: ${entry.allowedAgents.join(", ")}`}
              >
                shared ({entry.allowedAgents.length})
              </Badge>
            )}
          </div>
          {entry.label && (
            <p className="text-caption text-muted-foreground truncate">{entry.label}</p>
          )}
        </div>
        <Badge variant="outline" className={cn("text-micro shrink-0 gap-1 border", meta.color)}>
          {meta.label}
        </Badge>
        {isCard && (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs gap-1 text-muted-foreground"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            title="Payments made with this card and how to keep it safe"
          >
            {expanded ? "Hide" : "Payments"}
            <ChevronDown className={cn("h-3 w-3 transition-transform", expanded && "rotate-180")} />
          </Button>
        )}
        <div className="flex items-center gap-1 ml-1 opacity-0 group-hover:opacity-100 transition-opacity">
          {entry.readOnly ? (
            <span
              className="text-micro text-muted-foreground italic px-1.5"
              title="Inherited entry — edit from the owner agent's vault."
            >
              read-only
            </span>
          ) : (
            <>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={onEdit}
                title="Edit credential"
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-destructive hover:text-destructive"
                onClick={onDelete}
                title="Delete credential"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </>
          )}
        </div>
      </div>
      {isCard ? (
        <div className="ml-9.5">
          {entry.card ? (
            <CardSummary card={entry.card} addresses={entry.sharedFrom ? undefined : addresses} />
          ) : (
            <p className="text-caption text-muted-foreground italic">Card details unavailable</p>
          )}
        </div>
      ) : entry.type === "address" ? (
        <div className="ml-9.5">
          {entry.address ? (
            <AddressSummary address={entry.address} />
          ) : (
            <p className="text-caption text-muted-foreground italic">Address details unavailable</p>
          )}
        </div>
      ) : (
      <div className="flex flex-wrap gap-1.5 ml-9.5">
        {entry.keys.map((k: string) => (
          <span
            key={k}
            className="inline-flex items-center gap-1 rounded-xs bg-muted/50 border border-border/30 px-2 py-0.5 text-caption font-mono text-muted-foreground"
          >
            {k}: <span className="text-micro opacity-60">***</span>
            {entry.generated?.includes(k) && (
              <span className="text-micro text-primary" title="Generated by Polpo: never shown to the agent's model">generated</span>
            )}
          </span>
        ))}
      </div>
      )}
      {isCard && expanded && (
        <div className="ml-9.5 space-y-3 border-t border-border/30 pt-3">
          <VirtualCardAdvice />
          <CardSpendingLog
            query={{ owner: entry.sharedFrom ?? agent, service: entry.service }}
            showCard={false}
            title="Payments with this card"
          />
        </div>
      )}
    </div>
  );
}

// ── Type Card (step 1) ──

function TypeCard({ type, onClick }: { type: VaultType; onClick: () => void }) {
  const meta = TYPE_META[type];
  const Icon = meta.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full flex items-start gap-3 p-3 rounded-lg border border-border hover:border-primary/30 hover:bg-accent/40 text-left transition-all cursor-pointer"
    >
      <div className={cn("h-9 w-9 rounded-md flex items-center justify-center shrink-0 border", meta.color)}>
        <Icon className="h-4 w-4" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{meta.label}</p>
        <p className="text-caption text-muted-foreground mt-0.5">{meta.description}</p>
        <p className="text-micro text-muted-foreground/60 mt-1 italic">{meta.example}</p>
      </div>
    </button>
  );
}

// ── Empty state type pill ──

function TypePill({ type, onClick }: { type: VaultType; onClick: () => void }) {
  const meta = TYPE_META[type];
  const Icon = meta.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex items-center gap-1.5 rounded-lg border px-3 py-2 hover:opacity-80 transition-opacity cursor-pointer text-left",
        meta.color,
      )}
    >
      <Icon className="h-3.5 w-3.5" />
      <div>
        <p className="text-caption font-medium leading-none">{meta.label}</p>
        <p className="text-micro opacity-60 mt-0.5">{meta.description}</p>
      </div>
    </button>
  );
}

// ── Type-specific form bodies ──

function SmtpImapForm({
  form,
  errors,
  onChange,
  defaultPort,
  defaultSecure,
}: {
  form: FormState;
  errors: FormErrors;
  onChange: (patch: Partial<FormState>) => void;
  defaultPort: string;
  defaultSecure: boolean;
}) {
  return (
    <div className="space-y-3">
      <Field
        label="Mailbox account"
        hint="Group SMTP+IMAP of the same mailbox by giving them the same account name (e.g. 'work', 'personal'). Optional — when empty the entry stands alone."
      >
        <Input
          className="h-8 text-xs"
          placeholder="work"
          value={form.account}
          onChange={(e) => onChange({ account: e.target.value })}
        />
      </Field>
      <Field label="Host" required error={errors.host}>
        <Input
          className="h-8 text-xs"
          placeholder="smtp.example.com"
          value={form.host}
          onChange={(e) => onChange({ host: e.target.value })}
        />
      </Field>
      <Field label="Port" required hint={`Default: ${defaultPort}`} error={errors.port}>
        <Input
          className="h-8 text-xs"
          type="number"
          inputMode="numeric"
          placeholder={defaultPort}
          value={form.port}
          onChange={(e) => onChange({ port: e.target.value })}
        />
      </Field>
      <Field label="User" required error={errors.user}>
        <Input
          className="h-8 text-xs"
          placeholder="user@example.com"
          value={form.user}
          onChange={(e) => onChange({ user: e.target.value })}
        />
      </Field>
      <Field label="Password" required error={errors.pass}>
        <Input
          className="h-8 text-xs"
          type="password"
          placeholder="••••••••"
          value={form.pass}
          onChange={(e) => onChange({ pass: e.target.value })}
        />
      </Field>
      <Toggle
        checked={form.secure}
        onChange={(v) => onChange({ secure: v })}
        label="Use TLS / SSL"
        hint={defaultSecure ? "Enabled by default for IMAP" : "Usually false for SMTP on port 587"}
      />
    </div>
  );
}

function OauthForm({
  form,
  errors,
  onChange,
}: {
  form: FormState;
  errors: FormErrors;
  onChange: (patch: Partial<FormState>) => void;
}) {
  return (
    <div className="space-y-3">
      <Field label="Provider" required error={errors.provider}>
        <Input
          className="h-8 text-xs"
          placeholder="google, github, slack…"
          value={form.provider}
          onChange={(e) => onChange({ provider: e.target.value })}
        />
      </Field>
      <Field label="Access Token" required error={errors.accessToken}>
        <Input
          className="h-8 text-xs"
          type="password"
          placeholder="ya29.a0Af…"
          value={form.accessToken}
          onChange={(e) => onChange({ accessToken: e.target.value })}
        />
      </Field>
      <Field label="Refresh Token" hint="Optional">
        <Input
          className="h-8 text-xs"
          type="password"
          placeholder="1//0g…"
          value={form.refreshToken}
          onChange={(e) => onChange({ refreshToken: e.target.value })}
        />
      </Field>
      <Field label="Expires At" hint="Optional — when the access token expires">
        <Input
          className="h-8 text-xs"
          type="datetime-local"
          value={form.expiresAt}
          onChange={(e) => onChange({ expiresAt: e.target.value })}
        />
      </Field>
    </div>
  );
}

function ApiKeyForm({
  form,
  errors,
  onChange,
}: {
  form: FormState;
  errors: FormErrors;
  onChange: (patch: Partial<FormState>) => void;
}) {
  return (
    <div className="space-y-3">
      <Field label="Key Name" required hint='Field name to store the value under (default: "key")' error={errors.keyName}>
        <Input
          className="h-8 text-xs font-mono"
          placeholder="key"
          value={form.keyName}
          onChange={(e) => onChange({ keyName: e.target.value })}
        />
      </Field>
      <Field label="Key Value" required error={errors.keyValue}>
        <Input
          className="h-8 text-xs"
          type="password"
          placeholder="sk-…"
          value={form.keyValue}
          onChange={(e) => onChange({ keyValue: e.target.value })}
        />
      </Field>
    </div>
  );
}

function LoginForm({
  form,
  errors,
  onChange,
}: {
  form: FormState;
  errors: FormErrors;
  onChange: (patch: Partial<FormState>) => void;
}) {
  return (
    <div className="space-y-3">
      <Field label="Username" required error={errors.username}>
        <Input
          className="h-8 text-xs"
          placeholder="username"
          value={form.username}
          onChange={(e) => onChange({ username: e.target.value })}
        />
      </Field>
      <Field label="Password" required error={errors.password}>
        <Input
          className="h-8 text-xs"
          type="password"
          placeholder="••••••••"
          value={form.password}
          onChange={(e) => onChange({ password: e.target.value })}
        />
      </Field>
      <Field label="URL" hint="Optional — login page URL">
        <Input
          className="h-8 text-xs"
          type="url"
          placeholder="https://example.com/login"
          value={form.url}
          onChange={(e) => onChange({ url: e.target.value })}
        />
      </Field>
    </div>
  );
}

function CustomForm({
  form,
  errors,
  onChange,
}: {
  form: FormState;
  errors: FormErrors;
  onChange: (patch: Partial<FormState>) => void;
}) {
  const updateField = (id: number, patch: Partial<CustomField>) => {
    onChange({
      customFields: form.customFields.map((f) => (f.id === id ? { ...f, ...patch } : f)),
    });
  };
  const addField = () => {
    const nextId = form.customFields.reduce((m, f) => Math.max(m, f.id), 0) + 1;
    onChange({ customFields: [...form.customFields, { id: nextId, key: "", value: "" }] });
  };
  const removeField = (id: number) => {
    onChange({ customFields: form.customFields.filter((f) => f.id !== id) });
  };

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <label className="text-xs font-medium text-foreground">
          Fields <span className="text-destructive">*</span>
        </label>
        {form.customFields.map((f) => (
          <div key={f.id} className="flex items-center gap-2">
            <Input
              className="h-8 text-xs font-mono flex-1"
              placeholder="key"
              value={f.key}
              onChange={(e) => updateField(f.id, { key: e.target.value })}
            />
            <Input
              className="h-8 text-xs flex-1"
              type="password"
              placeholder="value"
              value={f.value}
              onChange={(e) => updateField(f.id, { value: e.target.value })}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
              onClick={() => removeField(f.id)}
              disabled={form.customFields.length <= 1}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
        {errors.customFields && (
          <p className="text-micro text-destructive leading-tight">{errors.customFields}</p>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 text-xs gap-1.5"
          onClick={addField}
        >
          <Plus className="h-3 w-3" /> Add field
        </Button>
      </div>
    </div>
  );
}

// ── Share-with selector (multi-agent chip toggle) ──

function ShareWithSelector({
  ownerAgent,
  selected,
  onChange,
}: {
  ownerAgent: string;
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const { agents } = useAgents();
  const others = (agents ?? []).filter((a) => a.name !== ownerAgent);

  const toggle = (name: string) => {
    if (selected.includes(name)) {
      onChange(selected.filter(n => n !== name));
    } else {
      onChange([...selected, name]);
    }
  };

  return (
    <Field
      label="Shared with"
      hint="Other agents that can read and use this credential. Owner agent is always implicit. Owner-private if no one is selected."
    >
      {others.length === 0 ? (
        <p className="text-caption text-muted-foreground italic">No other agents available to share with.</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {others.map((a) => {
            const active = selected.includes(a.name);
            return (
              <button
                key={a.name}
                type="button"
                onClick={() => toggle(a.name)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-pill px-2.5 py-1 text-caption font-medium border transition-colors",
                  active
                    ? "bg-primary/15 border-primary/40 text-primary"
                    : "bg-card border-border/40 text-muted-foreground hover:bg-muted hover:text-foreground"
                )}
                title={a.identity?.displayName ?? a.name}
              >
                {active && <Check className="h-3 w-3" />}
                {a.name}
              </button>
            );
          })}
        </div>
      )}
    </Field>
  );
}

// ── Main wizard dialog ──

/** The entry being edited, as the listing gives it (a card's masked view, an address's fields). */
export type DialogInitial = Pick<VaultEntryMeta, "type" | "service" | "label" | "account" | "allowedAgents" | "card" | "address">;

function formFromInitial(init: DialogInitial): FormState {
  const f = defaultForm(init.type);
  f.service = init.service;
  f.label = init.label ?? "";
  f.account = init.account ?? "";
  f.allowedAgents = init.allowedAgents ?? [];
  if (init.type === "address") f.address = defaultAddressForm(init.address);
  if (init.type === "card") f.card = defaultCardForm(init.card);
  return f;
}

const LABEL_PLACEHOLDER: Partial<Record<VaultType, string>> = { address: "Billing", card: "Agents' virtual card" };
const LABEL_HINT: Partial<Record<VaultType, string>> = {
  address: "Name this address (e.g. Billing, Shipping) — an agent can have several",
  card: "Shown in approvals and in the spending log",
};
const SERVICE_PLACEHOLDER: Partial<Record<VaultType, string>> = { address: "billing-address", card: "virtual-card" };

/** A new entry the dialog saved: its name and a masked summary, never a value. */
export interface SavedVaultEntry {
  service: string;
  type: VaultType;
  label?: string;
  /** A card: "Visa •••• 4242"; anything else: the names of its fields. */
  summary: string;
}

export function CredentialDialog({
  open,
  onOpenChange,
  agent,
  initial,
  isEdit,
  addresses,
  onSaved,
  customFieldNames,
  onSavedEntry,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  agent: string;
  initial: DialogInitial | null;
  isEdit: boolean;
  /** The agent's own address entries (a card's billing address). */
  addresses: VaultEntryMeta[];
  onSaved: () => void;
  /** A custom entry: the field names to ask for (the secure form an agent requested). */
  customFieldNames?: string[];
  /** After a new entry is saved: its name and a masked summary (the chat's secure form tells the agent only this). */
  onSavedEntry?: (entry: SavedVaultEntry) => void;
}) {
  const { client } = usePolpo();

  const [step, setStep] = useState<1 | 2>(initial ? 2 : 1);
  const [form, setForm] = useState<FormState>(() => {
    const f = initial ? formFromInitial(initial) : defaultForm("api_key");
    if (f.type === "custom" && customFieldNames?.length) {
      f.customFields = customFieldNames.map((key, i) => ({ id: i + 1, key, value: "" }));
    }
    return f;
  });
  // Editing a card: the form as opened, so only the changed fields are sent.
  const [initialCard] = useState<CardFormState | undefined>(() =>
    isEdit && initial?.type === "card" ? defaultCardForm(initial.card) : undefined,
  );
  const [errors, setErrors] = useState<FormErrors>({});
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Reset state when (re)opened
  const resetTo = (init: DialogInitial | null) => {
    if (init) {
      setForm(formFromInitial(init));
      setStep(2);
    } else {
      setForm(defaultForm("api_key"));
      setStep(1);
    }
    setErrors({});
    setSubmitError(null);
  };

  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(resetTimer.current), []);

  // When dialog opens, reset internal state from props.
  // Using a key on the parent ensures fresh mount, but keep this safe regardless.
  const handleOpenChange = (v: boolean) => {
    if (!v) {
      onOpenChange(false);
      // delay reset so the close animation runs cleanly
      clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => resetTo(null), 150);
    } else {
      onOpenChange(true);
    }
  };

  const pickType = (t: VaultType) => {
    const fresh = defaultForm(t);
    setForm(fresh);
    setErrors({});
    setSubmitError(null);
    setStep(2);
  };

  const updateForm = (patch: Partial<FormState>) => {
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const handleSave = async () => {
    const errs = validateForm(form, isEdit, initial?.card);
    setErrors(errs);
    if (Object.keys(errs).length > 0) return;

    setSaving(true);
    setSubmitError(null);
    try {
      const credentials = buildCredentials(form, initialCard);
      // Mailbox account is only meaningful for smtp/imap entries — clear
      // for any other type so users don't accidentally tag api_keys etc.
      const accountValue = (form.type === "smtp" || form.type === "imap")
        ? (form.account.trim() || undefined)
        : undefined;
      // Owner cannot share with itself; UI selector should already prevent
      // it but filter defensively.
      const allowedAgents = form.allowedAgents.filter(n => n && n !== agent);
      if (isEdit) {
        await client.patchVaultEntry(agent, form.service.trim(), {
          type: form.type,
          label: form.label.trim() || undefined,
          account: accountValue,
          // Always send the list on patch so the user can clear sharing
          // by deselecting everything (REPLACE semantics).
          allowedAgents,
          ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
        });
        toast.success(`Updated credential "${form.service.trim()}"`);
      } else {
        await client.saveVaultEntry({
          agent,
          service: form.service.trim(),
          type: form.type,
          label: form.label.trim() || undefined,
          account: accountValue,
          ...(allowedAgents.length > 0 ? { allowedAgents } : {}),
          credentials,
        });
        toast.success(`Added credential "${form.service.trim()}"`);
        onSavedEntry?.({
          service: form.service.trim(),
          type: form.type,
          ...(form.label.trim() ? { label: form.label.trim() } : {}),
          summary: form.type === "card"
            ? maskedCardLabel({ brand: formBrand(form.card), last4: form.card.number.replace(/\D/g, "").slice(-4) })
            : `fields: ${Object.keys(credentials).join(", ")}`,
        });
      }
      onSaved();
      handleOpenChange(false);
    } catch (e) {
      const msg = (e as Error).message ?? "Failed to save credential";
      setSubmitError(msg);
      toast.error(`Save failed: ${msg}`);
    } finally {
      setSaving(false);
    }
  };

  const meta = TYPE_META[form.type];

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg p-0 gap-0 overflow-hidden">
        <DialogHeader className="px-6 pt-6 pb-0">
          <DialogTitle className="text-base flex items-center gap-2">
            {step === 2 && !isEdit && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 -ml-1"
                onClick={() => setStep(1)}
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
            )}
            {isEdit
              ? `Edit ${meta.label} credential`
              : step === 1
                ? "Add credential"
                : `New ${meta.label} credential`}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {isEdit
              ? form.type === "card"
                ? `Updating "${form.service}" — only the fields you change are sent. The stored number and CVV stay unless you replace them.`
                : `Updating "${form.service}" — leave fields blank only if you want to clear them.`
              : step === 1
                ? "Pick the kind of credential you want to store."
                : meta.example}
          </DialogDescription>
        </DialogHeader>

        <div className="px-6 py-5 max-h-[65vh] overflow-y-auto">
          {step === 1 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {ALL_VAULT_TYPES.map((t) => (
                <TypeCard key={t} type={t} onClick={() => pickType(t)} />
              ))}
            </div>
          ) : (
            <div className="space-y-4">
              <Field
                label="Service"
                required
                hint={isEdit ? "Service name cannot be changed" : "Unique identifier (e.g. openai, smtp.gmail.com)"}
                error={errors.service}
              >
                <Input
                  className="h-8 text-xs font-mono"
                  placeholder={SERVICE_PLACEHOLDER[form.type] ?? "openai"}
                  value={form.service}
                  onChange={(e) => updateForm({ service: e.target.value })}
                  disabled={isEdit}
                  autoFocus={!isEdit}
                />
              </Field>
              <Field label="Label" hint={LABEL_HINT[form.type] ?? "Optional — human-readable description"}>
                <Input
                  className="h-8 text-xs"
                  placeholder={LABEL_PLACEHOLDER[form.type] ?? "Production API key"}
                  value={form.label}
                  onChange={(e) => updateForm({ label: e.target.value })}
                />
              </Field>

              <div className="border-t border-border/40 pt-4">
                {form.type === "smtp" && (
                  <SmtpImapForm
                    form={form}
                    errors={errors}
                    onChange={updateForm}
                    defaultPort="587"
                    defaultSecure={false}
                  />
                )}
                {form.type === "imap" && (
                  <SmtpImapForm
                    form={form}
                    errors={errors}
                    onChange={updateForm}
                    defaultPort="993"
                    defaultSecure={true}
                  />
                )}
                {form.type === "oauth" && (
                  <OauthForm form={form} errors={errors} onChange={updateForm} />
                )}
                {form.type === "api_key" && (
                  <ApiKeyForm form={form} errors={errors} onChange={updateForm} />
                )}
                {form.type === "login" && (
                  <LoginForm form={form} errors={errors} onChange={updateForm} />
                )}
                {form.type === "custom" && (
                  <CustomForm form={form} errors={errors} onChange={updateForm} />
                )}
                {form.type === "address" && (
                  <AddressForm
                    value={form.address}
                    errors={errors.address ?? {}}
                    onChange={(patch) => setForm((prev) => ({ ...prev, address: { ...prev.address, ...patch } }))}
                  />
                )}
                {form.type === "card" && (
                  <CardForm
                    value={form.card}
                    errors={errors.card ?? {}}
                    onChange={(patch) => setForm((prev) => ({ ...prev, card: { ...prev.card, ...patch } }))}
                    isEdit={isEdit}
                    stored={initial?.card}
                    addresses={addresses}
                  />
                )}
              </div>

              <div className="border-t border-border/40 pt-4">
                <ShareWithSelector
                  ownerAgent={agent}
                  selected={form.allowedAgents}
                  onChange={(next) => updateForm({ allowedAgents: next })}
                />
              </div>

              {submitError && (
                <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2">
                  <p className="text-xs text-destructive">{submitError}</p>
                </div>
              )}
            </div>
          )}
        </div>

        {step === 2 && (
          <div className="flex justify-end gap-2 px-6 pb-5 pt-2 border-t border-border/40">
            <Button
              variant="outline"
              size="sm"
              onClick={() => handleOpenChange(false)}
              className="text-xs"
              disabled={saving}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={handleSave}
              disabled={saving}
              className="text-xs gap-1.5"
            >
              {saving ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Check className="h-3 w-3" />
              )}
              {isEdit ? "Save changes" : "Add credential"}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ── Generate password dialog ──

const SERVICE_SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

/**
 * A login whose password Polpo generates (person-initiated). The value never comes back to the
 * browser: the agent fills it with browser_fill { from_vault: "<service>.password" }.
 */
export function GenerateLoginDialog({
  open,
  onOpenChange,
  agent,
  onGenerated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agent: string;
  onGenerated: () => void | Promise<void>;
}) {
  const { client } = usePolpo();
  const [service, setService] = useState("");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [length, setLength] = useState("24");
  const [symbols, setSymbols] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const len = Number(length);
  const serviceError = service && !SERVICE_SLUG.test(service.trim()) ? "Letters, digits, _ or - (e.g. sitoinchat)" : undefined;
  const lengthError = !Number.isInteger(len) || len < 16 || len > 64 ? "Between 16 and 64" : undefined;
  const canSave = !!service.trim() && !serviceError && !lengthError && !saving;

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(undefined);
    try {
      const r = await client.generateVaultLogin(agent, service.trim(), {
        ...(username.trim() ? { username: username.trim() } : {}),
        ...(email.trim() ? { email: email.trim() } : {}),
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(label.trim() ? { label: label.trim() } : {}),
        length: len,
        symbols,
      });
      toast.success(`Generated a password for "${r.service}"`, { description: `The agent fills it with ${r.fill}` });
      await onGenerated();
      onOpenChange(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <Wand2 className="h-4 w-4 text-primary" /> Generate password
          </DialogTitle>
          <DialogDescription className="text-xs">
            A new login for {agent} with a strong password Polpo generates. It is stored encrypted and never shown to the agent's model:
            the agent fills it with <code className="font-mono">browser_fill</code> from the vault.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Field label="Service" required hint="A short name for the site: the agent uses <service>.password" error={serviceError}>
            <Input className="h-8 text-xs" placeholder="sitoinchat" value={service} onChange={(e) => setService(e.target.value)} aria-label="Service" />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Username">
              <Input className="h-8 text-xs" value={username} onChange={(e) => setUsername(e.target.value)} aria-label="Username" />
            </Field>
            <Field label="Email">
              <Input className="h-8 text-xs" type="email" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email" />
            </Field>
          </div>
          <Field label="Site URL">
            <Input className="h-8 text-xs" placeholder="https://example.com" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Site URL" />
          </Field>
          <Field label="Label" hint="Default: <Service> – <agent name>">
            <Input className="h-8 text-xs" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Label" />
          </Field>
          <Field label="Length" error={lengthError}>
            <Input className="h-8 text-xs" type="number" inputMode="numeric" min={16} max={64} value={length} onChange={(e) => setLength(e.target.value)} aria-label="Length" />
          </Field>
          <Toggle checked={symbols} onChange={setSymbols} label="Symbols" hint="Turn off for sites that reject them" />
          {error && <p className="text-micro text-destructive leading-tight">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" size="sm" className="text-xs" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button size="sm" className="text-xs gap-1.5" onClick={submit} disabled={!canSave}>
            {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wand2 className="h-3 w-3" />}
            Generate
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ── Main Tab ──

export function AgentCredentialsTab() {
  const { state: { vaultEntries }, actions: { refetchVault }, meta: { agentName } } = useAgentDetail();
  const { client } = usePolpo();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogKey, setDialogKey] = useState(0);
  const [editing, setEditing] = useState<DialogInitial | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<VaultEntryMeta | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [generateOpen, setGenerateOpen] = useState(false);
  const [generateKey, setGenerateKey] = useState(0);

  const openAdd = () => {
    setEditing(null);
    setDialogKey((k) => k + 1);
    setDialogOpen(true);
  };

  const openEdit = (entry: VaultEntryMeta) => {
    setEditing({
      type: entry.type,
      service: entry.service,
      label: entry.label,
      account: entry.account,
      allowedAgents: entry.allowedAgents,
      card: entry.card,
      address: entry.address,
    });
    setDialogKey((k) => k + 1);
    setDialogOpen(true);
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await client.removeVaultEntry(agentName, deleteTarget.service);
      toast.success(`Deleted credential "${deleteTarget.service}"`);
      await refetchVault();
      setDeleteTarget(null);
    } catch (e) {
      toast.error(`Delete failed: ${(e as Error).message}`);
    } finally {
      setDeleting(false);
    }
  };

  const handleSaved = async () => {
    await refetchVault();
  };

  // A card's billing address is an address entry of the same agent (not one shared from another).
  const ownAddresses = useMemo(
    () => vaultEntries.filter((e: VaultEntryMeta) => e.type === "address" && !e.sharedFrom),
    [vaultEntries],
  );
  const hasCards = vaultEntries.some((e: VaultEntryMeta) => e.type === "card");

  const headerAction = useMemo(
    () => (
      <div className="flex items-center gap-1.5">
        <Button
          variant="outline"
          size="sm"
          className="h-7 text-xs gap-1"
          onClick={() => { setGenerateKey((k) => k + 1); setGenerateOpen(true); }}
          title="A new login with a password Polpo generates (never shown to the agent)"
        >
          <Wand2 className="h-3 w-3" /> Generate password
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-7 text-xs gap-1"
          onClick={openAdd}
        >
          <Plus className="h-3 w-3" /> Add credential
        </Button>
      </div>
    ),
    [],
  );

  return (
    <div>
      <div className="space-y-6 pr-4 pb-bottom-nav lg:pb-4">
        <div>
          <div className="flex items-center justify-between gap-2 mb-3">
            <SectionHeader
              title="Credential Vault"
              icon={KeyRound}
              count={vaultEntries.length || undefined}
            />
            {headerAction}
          </div>

          {vaultEntries.length > 0 ? (
            <div className="space-y-2">
              {vaultEntries.map((entry: VaultEntryMeta) => (
                <VaultEntryCard
                  key={entry.service}
                  entry={entry}
                  agent={agentName}
                  addresses={ownAddresses}
                  onEdit={() => openEdit(entry)}
                  onDelete={() => setDeleteTarget(entry)}
                />
              ))}
              <p className="text-micro text-muted-foreground/60 mt-1">
                Encrypted with AES-256-GCM in <code className="font-mono">.polpo/vault.enc</code>.
              </p>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-muted-foreground max-w-sm mx-auto text-center">
              <Lock className="h-10 w-10 mb-3 opacity-40" />
              <p className="text-sm font-medium">No vault entries</p>
              <p className="text-xs text-muted-foreground/60 mt-2 leading-relaxed">
                Add service credentials for this agent. Tap a type below or use the
                Add button above.
              </p>
              <div className="grid grid-cols-2 gap-2 mt-4 w-full">
                {ALL_VAULT_TYPES.map((t) => (
                  <TypePill key={t} type={t} onClick={openAdd} />
                ))}
              </div>
              <Button
                variant="default"
                size="sm"
                className="h-8 text-xs gap-1.5 mt-5"
                onClick={openAdd}
              >
                <Plus className="h-3.5 w-3.5" /> Add credential
              </Button>
              <p className="text-micro text-muted-foreground/40 mt-4">
                Entries are encrypted with AES-256-GCM in{" "}
                <code className="font-mono">.polpo/vault.enc</code>.
                Provider-level auth is managed in Configuration.
              </p>
            </div>
          )}
        </div>

        {hasCards && (
          <div className="rounded-lg border border-border/30 bg-card/60 px-4 py-3">
            <CardSpendingLog
              query={{ agent: agentName }}
              showAgent={false}
              title={`Card payments by ${agentName}`}
              emptyText="No card payments yet. Each attempt — approved, automatic, rejected or failed — will be listed here."
            />
          </div>
        )}
      </div>

      <CredentialDialog
        key={dialogKey}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        agent={agentName}
        initial={editing}
        isEdit={!!editing}
        addresses={ownAddresses}
        onSaved={handleSaved}
      />

      <GenerateLoginDialog
        key={`generate-${generateKey}`}
        open={generateOpen}
        onOpenChange={setGenerateOpen}
        agent={agentName}
        onGenerated={handleSaved}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={deleteTarget ? `Delete "${deleteTarget.service}"?` : "Delete credential?"}
        description="This will permanently remove the credential from the encrypted vault. Any tools relying on it will stop working."
        confirmLabel="Delete"
        destructive
        loading={deleting}
        onConfirm={handleDelete}
      />
    </div>
  );
}

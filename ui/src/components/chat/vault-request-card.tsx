/**
 * The secure credential form an agent asked for in a chat (tool request_vault_entry).
 *
 * The person fills the same form as Agent → Credentials; it saves the entry itself
 * (POST /vault/entries, encrypted at rest). The agent is told only the entry's name and a
 * masked summary: nothing typed here reaches the model or the chat history.
 */
import { lazy, Suspense, useState } from "react";
import { KeyRound, ShieldCheck } from "lucide-react";
import { usePolpo } from "@polpo-ai/react";
import type { VaultEntryMeta } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { VaultRequestData, VaultRequestOutcome } from "@/hooks/use-polpo";

const CredentialDialog = lazy(() =>
  import("@/components/agents/agent-credentials-tab").then((m) => ({ default: m.CredentialDialog })),
);

const KIND: Record<VaultRequestData["type"], string> = {
  card: "a payment card",
  login: "a login",
  api_key: "an API key",
  address: "an address",
  smtp: "an SMTP mailbox",
  imap: "an IMAP mailbox",
  oauth: "an OAuth token",
  custom: "a credential",
};

export function VaultRequestCard({
  request,
  onRespond,
  disabled,
}: {
  request: VaultRequestData;
  onRespond: (outcome: VaultRequestOutcome) => Promise<void>;
  /** Answered already, or the agent is still writing. */
  disabled?: boolean;
}) {
  const { client } = usePolpo();
  const [open, setOpen] = useState(false);
  const [addresses, setAddresses] = useState<VaultEntryMeta[]>([]);
  const [busy, setBusy] = useState(false);

  const openForm = () => {
    setOpen(true);
    // a card's billing address: the agent's own addresses
    if (request.type === "card") {
      client.listVaultEntries(request.agent)
        .then((entries) => setAddresses(entries.filter((e) => e.type === "address" && !e.sharedFrom)))
        .catch(() => setAddresses([]));
    }
  };

  const respond = async (outcome: VaultRequestOutcome) => {
    setBusy(true);
    try { await onRespond(outcome); } finally { setBusy(false); }
  };

  return (
    <div className="mt-3 rounded-xl border border-warning/20 bg-warning/[0.03] overflow-hidden" data-testid="vault-request-card">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-warning/10 bg-warning/[0.02]">
        <KeyRound className="h-4 w-4 text-warning shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold truncate">{request.label ?? request.service}</p>
          <p className="text-caption text-muted-foreground">
            <span className="font-medium">{request.agent}</span> asks for {KIND[request.type] ?? KIND.custom}
          </p>
        </div>
        <Badge variant="outline" className="text-micro shrink-0 border-warning/30 text-warning">
          <ShieldCheck className="h-3 w-3 mr-1" />
          Secure
        </Badge>
      </div>
      <div className="px-4 py-3 space-y-2">
        {request.reason && <p className="text-sm text-foreground/90">{request.reason}</p>}
        <p className="text-caption text-muted-foreground">
          What you type goes straight into {request.agent}'s encrypted vault. The agent never sees it: it only learns the entry was saved.
          {request.type === "card" && " Prefer a virtual card with a spending limit."}
        </p>
        {!disabled && (
          <div className="flex gap-2 pt-1">
            <Button size="sm" onClick={openForm} disabled={busy} data-testid="vault-request-fill">Fill in</Button>
            <Button size="sm" variant="ghost" onClick={() => void respond({ action: "cancel" })} disabled={busy}>Not now</Button>
          </div>
        )}
      </div>
      {open && (
        <Suspense fallback={null}>
          <CredentialDialog
            open={open}
            onOpenChange={setOpen}
            agent={request.agent}
            initial={{ type: request.type, service: request.service, ...(request.label ? { label: request.label } : {}) }}
            isEdit={false}
            addresses={addresses}
            customFieldNames={request.fields}
            onSaved={() => {}}
            onSavedEntry={(entry) => void respond({ action: "saved", ...entry })}
          />
        </Suspense>
      )}
    </div>
  );
}

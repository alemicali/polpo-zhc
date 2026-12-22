/**
 * A hosted server's connected account (auth oauth2_authorization_code: Etsy, eBay): whether it is
 * connected, the callback URL to register in the provider's app, and Connect / Reconnect / Disconnect.
 * The provider's sign-in opens in a popup (inside the click, so it is not blocked); the callback page
 * tells this window with a `polpo:mcp-server-oauth` message and the server is read again.
 */
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { CheckCircle2, Copy, Link2, Loader2, Unlink } from "lucide-react";
import { useMcpServer, type McpServerAccountStatus } from "@polpo-ai/react";
import { openAuthWindow } from "@/lib/connectors-api";
import { Button } from "@/components/ui/button";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The callback URL to paste in the provider's app, with a copy button. */
export function CallbackUrl({ url, provider }: { url: string; provider: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-1" data-testid="hosted-callback-url">
      <p className="text-xs text-muted-foreground">Register this callback URL in the {provider} app{provider === "eBay" ? " (the RuName's auth accepted URL)" : ""}:</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-sm bg-muted px-2 py-1 text-micro">{url}</code>
        <Button type="button" size="sm" variant="outline" aria-label="Copy the callback URL"
          onClick={() => void navigator.clipboard?.writeText(url).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
          {copied ? <CheckCircle2 className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </Button>
      </div>
    </div>
  );
}

/** Connect (or reconnect, disconnect) the account of a hosted server. */
export function HostedAccount({ serverId, provider, account, onConnected }: {
  serverId: string; provider: string; account?: McpServerAccountStatus; onConnected?: () => void;
}) {
  const s = useMcpServer(serverId);
  const status = account ?? s.server?.account;
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; ok?: boolean; id?: string | null } | null;
      if (!d || d.type !== "polpo:mcp-server-oauth" || (d.id && d.id !== serverId)) return;
      setBusy(false);
      if (d.ok) {
        toast.success(`${provider} account connected`);
        void s.refetch();
        onConnected?.();
      } else {
        toast.error(`${provider} was not connected`);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [serverId, provider, s, onConnected]);

  const connect = () => {
    const popup = openAuthWindow(); // inside the click
    setBusy(true);
    void s.startOAuth().then((r) => {
      if (popup && !popup.closed) popup.location.href = r.authorizationUrl;
      else window.open(r.authorizationUrl, "_blank", "noopener");
    }).catch((reason) => {
      try { popup?.close(); } catch { /* cross-origin */ }
      setBusy(false);
      toast.error(message(reason));
    });
  };
  const disconnect = () => {
    setBusy(true);
    void s.disconnectAccount().then(() => toast.success(`${provider} account disconnected`), (reason) => toast.error(message(reason))).finally(() => setBusy(false));
  };

  if (!status) return null;
  return (
    <div className="space-y-2 rounded-lg border bg-muted/20 p-3" data-testid="hosted-account">
      <div className="flex flex-wrap items-center gap-2">
        <p className="flex-1 text-sm">
          {status.connected
            ? <span className="flex items-center gap-1.5"><CheckCircle2 className="h-4 w-4 text-success" /> {provider} account connected{status.connectedAt ? ` on ${status.connectedAt.slice(0, 10)}` : ""}{status.connectedBy ? ` by ${status.connectedBy}` : ""}</span>
            : <span className="text-muted-foreground">No {provider} account connected yet.</span>}
        </p>
        {status.connected && (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={disconnect}><Unlink className="h-3.5 w-3.5" /> Disconnect</Button>
        )}
        <Button type="button" size="sm" variant={status.connected ? "outline" : "default"} disabled={busy || !status.clientReady} onClick={connect}>
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />} {status.connected ? "Reconnect" : `Connect ${provider} account`}
        </Button>
      </div>
      {!status.clientReady && <p className="text-xs text-warning">Save the app's keys first: then you can connect the account.</p>}
      {status.missingScopes?.length ? (
        <p className="text-xs text-warning" data-testid="hosted-account-missing-scopes">
          This version needs new permissions from {provider} ({status.missingScopes.join(", ")}): reconnect the account to allow them. Until then the tools that need them are refused.
        </p>
      ) : null}
      {status.callbackUrl && <CallbackUrl url={status.callbackUrl} provider={provider} />}
      {status.appTokenTools?.length ? <p className="text-micro text-muted-foreground">Without an account only {status.appTokenTools.join(", ")} work.</p> : null}
    </div>
  );
}

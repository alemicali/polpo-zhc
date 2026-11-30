/**
 * Sign-in of one account of a per-identity connector. The window is opened by the caller inside the
 * click (popup blockers); this follows the account's state the same way the connector flow does
 * (callback postMessage + polling).
 */
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { connectorAccountsApi, connectorsApi, waitForOAuth, type Connector, type ConnectorAccount } from "@/lib/connectors-api";

const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

export interface AccountSignIn {
  /** The account waiting for its sign-in, and the link to open when the window was blocked. */
  pending: { account: string; fallbackUrl?: string } | null;
  /** From a click: `popup` was opened synchronously by the caller (openAuthWindow). */
  start: (connectorId: string, account: ConnectorAccount, popup: Window | null) => Promise<void>;
  cancel: () => void;
}

export function useAccountSignIn(onChanged: (connector: Connector) => void): AccountSignIn {
  const [pending, setPending] = useState<AccountSignIn["pending"]>(null);
  const abort = useRef<AbortController | null>(null);
  const changed = useRef(onChanged);
  useEffect(() => { changed.current = onChanged; });
  useEffect(() => () => abort.current?.abort(), []);

  const start = async (connectorId: string, account: ConnectorAccount, popup: Window | null) => {
    abort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    const close = () => { try { popup?.close(); } catch { /* cross-origin */ } };
    setPending({ account: account.id });
    try {
      const startRes = await connectorAccountsApi.startOAuth(connectorId, account.id);
      if (ctrl.signal.aborted) return;
      if (startRes.authorized || !startRes.authorizationUrl) {
        close();
        changed.current(await connectorsApi.get(connectorId));
        setPending(null);
        toast.success(`${account.label}: already signed in`);
        return;
      }
      let opened = false;
      if (popup && !popup.closed) {
        try { popup.location.href = startRes.authorizationUrl; opened = true; } catch { opened = false; }
      }
      if (!opened) { close(); popup = null; setPending({ account: account.id, fallbackUrl: startRes.authorizationUrl }); }
      const outcome = await waitForOAuth(connectorId, popup, { signal: ctrl.signal, account: account.id });
      if (ctrl.signal.aborted) return;
      setPending(null);
      if (outcome.kind === "cancelled") { toast.message("Sign-in was cancelled before it finished."); return; }
      if (outcome.kind === "failed") { toast.error(outcome.error); return; }
      changed.current(outcome.connector);
      if (outcome.kind === "authorized_with_error") toast.error(`Signed in, but the first connection failed: ${outcome.error}`);
      else toast.success(`${account.label} is connected`);
    } catch (reason) {
      close();
      if (!ctrl.signal.aborted) { setPending(null); toast.error(message(reason)); }
    }
  };
  const cancel = () => { abort.current?.abort(); abort.current = null; setPending(null); };
  return { pending, start, cancel };
}

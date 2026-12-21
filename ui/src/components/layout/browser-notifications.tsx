/**
 * Browser notifications: what waits for you (approvals, a mission's decision, an agent's question,
 * a takeover request) reaches this browser even when Polpo is in the background, and a click opens
 * the page where you act. The server sends them with no channel or rule to set up
 * (src/notifications/browser.ts); here the browser subscribes, and the service worker's
 * "polpo:navigate" message moves the open dashboard to the page (push-handlers.js).
 */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Bell, BellOff, Loader2, Send, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useBrowserNotifications } from "@/hooks/use-browser-notifications";

const DISMISS_KEY = "polpo-browser-notifications-dismissed";

/** Moves the dashboard to the page a clicked notification points at. Mount once, inside the router. */
export function BrowserNotificationsBridge() {
  const navigate = useNavigate();
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; path?: unknown } | null;
      if (data?.type !== "polpo:navigate" || typeof data.path !== "string" || !data.path.startsWith("/")) return;
      navigate(data.path);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [navigate]);
  return null;
}

/**
 * A slim bar offering to turn browser notifications on, until they are on or dismissed. Shown only
 * where the browser can receive them and the person has not decided yet.
 */
export function BrowserNotificationsPrompt() {
  const { state, busy, enable } = useBrowserNotifications();
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(DISMISS_KEY) === "1"; } catch { return false; }
  });
  if (dismissed || !state.supported || state.subscribed || state.permission === "denied") return null;
  const dismiss = () => {
    setDismissed(true);
    try { localStorage.setItem(DISMISS_KEY, "1"); } catch { /* private mode */ }
  };
  return (
    <div role="region" aria-label="Browser notifications" data-testid="browser-notifications-prompt"
      className="flex items-center gap-3 border-b bg-muted/40 px-4 py-2 text-sm">
      <Bell className="h-4 w-4 shrink-0 text-primary" />
      <p className="min-w-0 flex-1 truncate">
        Get a browser notification when something waits for you (approvals, questions, decisions).
      </p>
      <Button size="sm" className="h-7" disabled={busy} onClick={() => void enable()}>
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Turn on
      </Button>
      <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Not now" onClick={dismiss}>
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

/** The switch and the test, for the Notifications page. */
export function BrowserNotificationsCard() {
  const { state, busy, enable, disable, test } = useBrowserNotifications();
  return (
    <div className="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between" data-testid="browser-notifications-card">
      <div className="min-w-0 space-y-1">
        <p className="flex items-center gap-2 text-sm font-medium">
          {state.subscribed ? <Bell className="h-4 w-4 text-primary" /> : <BellOff className="h-4 w-4 text-muted-foreground" />}
          Browser notifications {state.subscribed ? "on" : "off"} in this browser
        </p>
        <p className="text-caption text-muted-foreground">
          {!state.supported
            ? "This browser cannot receive them here (needs HTTPS and a browser with Web Push)."
            : state.permission === "denied"
              ? "Notifications are blocked for this site in the browser's settings: allow them there, then turn them on."
              : "Approvals, decisions, agents' questions and takeover requests, even with Polpo in the background. A click opens the page where you act."}
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        {state.subscribed && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void test()}><Send className="h-3.5 w-3.5" /> Send a test</Button>
        )}
        {state.subscribed
          ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void disable()}>Turn off</Button>
          : <Button size="sm" disabled={busy || !state.supported || state.permission === "denied"} onClick={() => void enable()}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Bell className="h-3.5 w-3.5" />} Turn on
            </Button>}
      </div>
    </div>
  );
}

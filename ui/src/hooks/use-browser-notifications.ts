import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  disablePushNotifications, enablePushNotifications, getCurrentPushState, getPushSupportState, sendTestPush,
  type PushSubscriptionState,
} from "@/lib/push-notifications";

/** This browser's notification state, live. */
export function useBrowserNotifications() {
  const [state, setState] = useState<PushSubscriptionState>(() => getPushSupportState());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    if (!state.supported) return;
    getCurrentPushState().then((next) => { if (alive) setState(next); }).catch(() => undefined);
    return () => { alive = false; };
  }, [state.supported]);
  const run = async (fn: () => Promise<PushSubscriptionState | void>, ok?: string) => {
    setBusy(true);
    try {
      const next = await fn();
      if (next) setState(next);
      if (ok) toast.success(ok);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return {
    state, busy,
    enable: () => run(enablePushNotifications, "Browser notifications on"),
    disable: () => run(disablePushNotifications, "Browser notifications off for this browser"),
    test: () => run(sendTestPush, "Test notification sent"),
  };
}


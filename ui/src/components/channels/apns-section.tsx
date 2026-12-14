/**
 * The Mobile app channel's native iOS side (APNs), in its sheet: whether the server has the key
 * (only whether each setting is there, never the key), the bundle ids, key and team id, the iOS
 * devices by environment, Live Activity tokens, the Expo app's devices, and a test push with what
 * APNs answered per device.
 */
import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, CircleDashed, Loader2, RefreshCw, Send } from "lucide-react";
import { useApnsStatus, type ApnsTestReport } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Fact } from "./channel-forms";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function ApnsSection() {
  const { status, expo, isLoading, error, refetch, test } = useApnsStatus();
  const [sending, setSending] = useState(false);
  const [report, setReport] = useState<ApnsTestReport | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const sendTest = async () => {
    setSending(true);
    setTestError(null);
    setReport(null);
    try {
      const r = await test({ title: "Polpo test", body: "Hello from Polpo (APNs)" });
      setReport(r);
      if (r.failed === 0) toast.success(`Test sent to ${plural(r.sent, "device", "devices")}`);
      else toast.error(`${r.failed} of ${r.sent + r.failed} failed`);
    } catch (e) {
      const msg = (e as Error).message;
      setTestError(msg);
      toast.error(msg);
    } finally {
      setSending(false);
    }
  };

  if (isLoading && !status) {
    return <p className="flex items-center gap-1.5 text-caption text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /> Loading…</p>;
  }
  if (!status) {
    return <p className="text-caption text-destructive" role="alert">Could not read the APNs status{error ? `: ${error.message}` : ""}.</p>;
  }

  const canTest = status.configured && status.active > 0;
  const la = status.liveActivities;
  return (
    <div className="space-y-3" data-testid="apns-section">
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant="outline"
          className={cn("gap-1 text-caption font-medium", status.configured ? "border-success/40 bg-success/10 text-success" : "border-warning/40 bg-warning/10 text-warning")}
          data-testid="apns-state"
        >
          {status.configured ? <CheckCircle2 className="h-3 w-3" /> : <CircleDashed className="h-3 w-3" />}
          {status.configured ? "Configured" : "Not configured"}
        </Badge>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={() => void refetch()} aria-label="Refresh APNs status">
            <RefreshCw className="h-3 w-3" />
          </Button>
          <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => void sendTest()} disabled={sending || !canTest}>
            {sending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
            {sending ? "Sending…" : "Send test"}
          </Button>
        </div>
      </div>

      {!status.configured && (
        <div className="flex items-start gap-2 rounded-card border border-warning/30 bg-warning/5 p-3 text-caption leading-relaxed" data-testid="apns-missing">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
          <span className="min-w-0">
            Missing on the server: <span className="font-mono">{status.missing.join(", ") || "the key"}</span>. Set them in the server's environment
            (or <span className="font-mono">settings.apns</span>) and restart; the .p8 key itself never goes in the configuration. Guide: docs/mobile-push.md.
          </span>
        </div>
      )}

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs" data-testid="apns-facts">
        <Fact label="Native app" value={status.bundleId} mono />
        <Fact label="Expo app" value={status.expoBundleId} mono />
        <Fact label="Key ID" value={status.keyId ?? "—"} mono />
        <Fact label="Team ID" value={status.teamId ?? "—"} mono />
        <Fact
          label="iOS devices"
          value={`${status.active} active of ${status.tokens} · sandbox ${status.environments.sandbox} · production ${status.environments.production}`}
        />
        <Fact
          label="Live Activities"
          value={`${la.update} running · ${plural(la.followedTasks, "task", "tasks")} followed · ${plural(la.start, "push-to-start token", "push-to-start tokens")}`}
        />
        {expo && (
          <Fact
            label="Expo app devices"
            value={`${expo.active} active of ${expo.tokens}${expo.expoSdkAvailable ? "" : " · Expo SDK not installed on the server"}`}
          />
        )}
      </dl>

      {status.configured && status.active === 0 && (
        <p className="text-caption text-muted-foreground">No iOS device yet: sign in to this instance from the iOS app and allow notifications.</p>
      )}

      {testError && (
        <div className="rounded-md border border-destructive/25 bg-destructive/10 px-2.5 py-2 text-caption leading-relaxed text-destructive" role="alert">{testError}</div>
      )}

      {report && (
        <div className="space-y-1.5" data-testid="apns-report">
          <p className="text-caption text-muted-foreground">
            {report.sent} sent · {report.failed} failed{report.removed ? ` · ${plural(report.removed, "dead token", "dead tokens")} removed` : ""}
          </p>
          <ul className="space-y-1">
            {report.results.map((r) => (
              <li key={`${r.deviceId}-${r.token}`} className="flex items-center gap-2 text-caption">
                {r.ok ? <CheckCircle2 className="h-3 w-3 shrink-0 text-success" /> : <AlertTriangle className="h-3 w-3 shrink-0 text-destructive" />}
                <span className="min-w-0 truncate font-mono">{r.deviceId}</span>
                <span className="text-muted-foreground">{r.environment} · {r.token}</span>
                <span className={cn("ml-auto shrink-0", r.ok ? "text-success" : "text-destructive")}>{r.ok ? "delivered" : `${r.status}${r.reason ? ` ${r.reason}` : ""}`}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

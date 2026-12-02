/**
 * A computer's egress state as a badge: "Uscita attiva · 93.1.2.3", "Bloccata", "Diretta (ripiego)",
 * "In pausa", "Spenta" (theme tokens only), with what goes out (browser only / the whole computer).
 */
import { cn } from "@/lib/utils";
import { EGRESS_STATE_LABELS, egressStateTone, type ComputerEgressSummary } from "@/lib/computers-api";

const TONE: Record<ReturnType<typeof egressStateTone>, string> = {
  success: "border-success/30 bg-success/10 text-success",
  warning: "border-warning/30 bg-warning/10 text-warning",
  destructive: "border-destructive/30 bg-destructive/10 text-destructive",
  muted: "border-border bg-muted text-muted-foreground",
};

export function EgressBadge({ status, className }: { status: Pick<ComputerEgressSummary, "mode" | "state" | "exitIp" | "error" | "checkedAt">; className?: string }) {
  const tone = egressStateTone(status.state);
  const label = status.state ? EGRESS_STATE_LABELS[status.state] : "Non ancora controllata";
  const title = [
    status.mode === "full" ? "Tutto il computer esce dal proxy" : "Solo il browser esce dal proxy",
    status.exitIp ? `Esce da ${status.exitIp}` : "",
    status.checkedAt ? `Controllata ${status.checkedAt}` : "",
    status.error ?? "",
  ].filter(Boolean).join(" · ");
  return (
    <span className={cn("inline-flex max-w-full items-center gap-1 truncate rounded-md border px-1.5 py-0.5 text-xs", TONE[tone], className)}
      title={title} data-testid="computer-egress-state" data-state={status.state ?? "unknown"}>
      {label}{status.exitIp && status.state === "active" ? <span className="tabular-nums">· {status.exitIp}</span> : null}
    </span>
  );
}

/**
 * An engine profile, compactly (Settings → Engines): its id or label, with its harness, gateway
 * and model in the tooltip when known. Shown wherever an agent appears with the engine it runs on:
 * task rows and cards, the task page, mission task cards, the run card, agent lists.
 */
import { Route } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { HARNESS_LABELS, type ProfileBadgeInfo } from "@/lib/engines";
import { cn } from "@/lib/utils";

export function ProfileBadge({
  id, info, prefix, className, testId = "profile-badge",
}: {
  id: string | undefined | null;
  info?: ProfileBadgeInfo;
  /** e.g. "next run" for a profile the next run only takes. */
  prefix?: string;
  className?: string;
  testId?: string;
}) {
  if (!id) return null;
  const details = [
    info?.harness ? HARNESS_LABELS[info.harness as keyof typeof HARNESS_LABELS] ?? info.harness : "",
    info?.gatewayLabel ?? info?.gateway ?? "",
    info?.model ?? "",
  ].filter(Boolean).join(" · ");
  const title = `Engine profile ${info?.label && info.label !== id ? `${info.label} (${id})` : id}${prefix ? `, ${prefix}` : ""}${details ? `: ${details}` : ""}`;
  return (
    <Badge variant="outline" className={cn("max-w-40 gap-0.5 px-1 py-0 text-micro font-normal text-muted-foreground", className)}
      title={title} aria-label={title} data-testid={testId} data-profile={id}>
      <Route className="h-2.5 w-2.5 shrink-0" />
      {prefix && <span className="shrink-0">{prefix}</span>}
      <span className="truncate font-mono">{id}</span>
    </Badge>
  );
}

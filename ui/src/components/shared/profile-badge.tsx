/**
 * An engine profile, compactly (Settings → Engines): its marks — harness, gateway, model maker, as on
 * the Engines page — and its id, with "Codex on the ChatGPT plan with GPT-6.2 Sol" and the harness,
 * gateway and model in the tooltip. Shown wherever an agent appears with the engine it runs on: task
 * rows and cards, the task page, mission task cards, the run card, agent lists. Without `info` the
 * badge looks its profile up in the page's shared engines view (engine-index.tsx).
 */
import { Route } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ProfileLogos } from "@/components/shared/engine-logo";
import { useEngineIndex } from "@/components/shared/engine-index-context";
import { HARNESS_LABELS, profileBadgeInfo, type ProfileBadgeInfo } from "@/lib/engines";
import { profileLogos } from "@/lib/engine-logos";
import { cn } from "@/lib/utils";

export function ProfileBadge({
  id, info: given, prefix, className, testId = "profile-badge",
}: {
  id: string | undefined | null;
  info?: ProfileBadgeInfo;
  /** e.g. "next run" for a profile the next run only takes. */
  prefix?: string;
  className?: string;
  testId?: string;
}) {
  const index = useEngineIndex(!!id && !given);
  if (!id) return null;
  const info = given ?? profileBadgeInfo(id, index);
  const logos = info?.logos ?? (info?.harness ? profileLogos({ harness: info.harness, ...(info.model ? { model: info.model } : {}) }) : undefined);
  const details = [
    info?.harness ? HARNESS_LABELS[info.harness as keyof typeof HARNESS_LABELS] ?? info.harness : "",
    info?.gatewayLabel ?? info?.gateway ?? "",
    info?.model ?? "",
  ].filter(Boolean).join(" · ");
  const title = `Engine profile ${info?.label && info.label !== id ? `${info.label} (${id})` : id}${prefix ? `, ${prefix}` : ""}${details ? `: ${details}` : ""}`;
  return (
    <Badge variant="outline" className={cn("max-w-48 gap-1 px-1 py-0 text-micro font-normal text-muted-foreground", className)}
      title={title} aria-label={title} data-testid={testId} data-profile={id}>
      {logos ? <ProfileLogos logos={logos} inline size="sm" className="text-foreground" /> : <Route className="h-2.5 w-2.5 shrink-0" />}
      {prefix && <span className="shrink-0">{prefix}</span>}
      <span className="truncate font-mono">{id}</span>
    </Badge>
  );
}

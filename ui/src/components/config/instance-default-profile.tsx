/**
 * Settings → Engines: the instance default profile, in plain sight — «Default for new agents and
 * agents without a profile» — with its marks and what it runs, and a picker (PUT /engines/default;
 * empty: none, such agents run on Polpo's engine with the instance's model).
 */
import { Star } from "lucide-react";
import type { EnginesView } from "@polpo-ai/react";
import { ProfileLogos } from "@/components/shared/engine-logo";
import { profileLogos } from "@/lib/engine-logos";
import { cn } from "@/lib/utils";

export function InstanceDefaultProfile({ engines, onChange, selectClassName, className }: {
  engines: Pick<EnginesView, "profiles" | "gateways" | "defaultProfile">;
  onChange: (id: string | null) => void;
  selectClassName?: string;
  className?: string;
}) {
  const def = engines.defaultProfile;
  const p = def ? engines.profiles.find((x) => x.id === def) : undefined;
  const gw = p?.gateway ? engines.gateways.find((g) => g.id === p.gateway) : undefined;
  const logos = p ? profileLogos(p, gw) : undefined;
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2", className)} data-testid="engine-instance-default">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="flex items-center gap-1.5 text-xs font-medium">
          <Star className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden /> Instance default profile
        </p>
        <p className="text-caption text-muted-foreground">Default for new agents and agents without a profile (no engine and no model of their own).</p>
        {logos ? (
          <p className="flex min-w-0 items-center gap-1.5 text-caption" data-testid="engine-instance-default-current">
            <ProfileLogos logos={logos} inline />
            <span className="font-mono">{def}</span>
            <span className="min-w-0 truncate text-muted-foreground" title={logos.sentence}>· {logos.sentence}</span>
          </p>
        ) : def ? (
          <p className="text-caption text-warning">Unknown profile «{def}»: pick another one.</p>
        ) : (
          <p className="text-caption text-muted-foreground">None: such agents run on Polpo&apos;s engine with the instance&apos;s model.</p>
        )}
      </div>
      <select className={selectClassName} aria-label="Default profile" value={def ?? ""} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">None</option>
        {def && !p && <option value={def}>{def}</option>}
        {engines.profiles.map((x) => <option key={x.id} value={x.id}>{x.label ?? x.id}{x.enabled === false ? " (disabled)" : ""}</option>)}
      </select>
    </div>
  );
}

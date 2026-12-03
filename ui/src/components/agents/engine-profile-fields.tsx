/**
 * The profile-first engine fields (the agent's Engine card, the Add agent dialog): a profile
 * selector — empty is «use the instance default (<name>)» — with a preview of what the profile runs
 * (its marks and sentence), and the small overrides an agent may set on top of it: effort, and a
 * budget per run where the harness takes one. The caller turns the form into agent.engineProfile
 * with engineSelectionFromForm (lib/agent-engine-summary.ts).
 */
import type { EnginesView } from "@polpo-ai/react";
import { Input } from "@/components/ui/input";
import { ProfileLogos } from "@/components/shared/engine-logo";
import { profileSummary } from "@/lib/engines";
import { profileLogos } from "@/lib/engine-logos";
import { effortsFor, formatUsd, takesBudget, type EngineEditorForm } from "@/lib/agent-engine-summary";
import { cn } from "@/lib/utils";

export const EXTERNAL_ENGINE = "__external__";
const selectClass = "h-8 min-w-0 max-w-full rounded-md border bg-transparent px-2 text-xs";

export function EngineProfileFields({ engines, form, onChange, allowExternal = false, className }: {
  engines: Pick<EnginesView, "profiles" | "gateways" | "defaultProfile">;
  form: EngineEditorForm;
  onChange: (form: EngineEditorForm) => void;
  /** Offer «External worker» (an existing agent's editor). */
  allowExternal?: boolean;
  className?: string;
}) {
  const { profiles, defaultProfile: def } = engines;
  const chosen = form.profile && form.profile !== EXTERNAL_ENGINE ? profiles.find((p) => p.id === form.profile) : undefined;
  const preview = form.profile === EXTERNAL_ENGINE ? undefined : chosen ?? (form.profile ? undefined : profiles.find((p) => p.id === def));
  const gw = preview?.gateway ? engines.gateways.find((g) => g.id === preview.gateway) : undefined;
  const logos = preview ? profileLogos(preview, gw) : undefined;
  const efforts = effortsFor(chosen?.harness);
  const profileBudget = chosen?.params?.maxBudgetUsd;
  return (
    <div className={cn("min-w-0 space-y-2 text-xs", className)} data-testid="engine-profile-fields">
      <label className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="w-16 shrink-0 text-muted-foreground">Profile</span>
        <select className={cn(selectClass, "flex-1")} value={form.profile} aria-label="Engine profile"
          onChange={(e) => onChange({ profile: e.target.value, effort: "", maxBudgetUsd: "" })}>
          <option value="">{def ? `Use the instance default (${def})` : "Use the instance default (none set)"}</option>
          {form.profile && form.profile !== EXTERNAL_ENGINE && !chosen && <option value={form.profile}>{form.profile} (unknown)</option>}
          {profiles.map((p) => <option key={p.id} value={p.id}>{p.label ?? p.id} · {profileSummary(p, engines.gateways)}{p.enabled === false ? " (disabled)" : ""}</option>)}
          {allowExternal && <option value={EXTERNAL_ENGINE}>External worker (Polpo never runs its tasks)</option>}
        </select>
      </label>
      {logos && (
        <p className="flex min-w-0 items-center gap-1.5 text-muted-foreground" data-testid="engine-profile-preview">
          <ProfileLogos logos={logos} inline />
          <span className="min-w-0 truncate" title={logos.sentence}>{form.profile ? "" : "Instance default: "}{logos.sentence}</span>
        </p>
      )}
      {chosen?.enabled === false && <p className="text-warning" data-testid="engine-profile-disabled">Disabled in Settings → Engines: new runs on it are paused until it is enabled again.</p>}
      {chosen ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid="engine-profile-overrides">
          <label className="flex min-w-0 items-center gap-2">
            <span className="w-16 shrink-0 text-muted-foreground">Effort</span>
            <select className={selectClass} value={form.effort} aria-label="Effort override" onChange={(e) => onChange({ ...form, effort: e.target.value })}>
              <option value="">As profile ({chosen.params?.effort ?? "default"})</option>
              {efforts.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </label>
          {takesBudget(chosen.harness) && (
            <label className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-muted-foreground">Budget / run $</span>
              <Input className="h-8 w-24 text-xs" inputMode="decimal" value={form.maxBudgetUsd} aria-label="Budget per run override (USD)"
                placeholder={profileBudget !== undefined ? `as profile (${profileBudget})` : "none"} title={formatUsd(profileBudget)}
                onChange={(e) => onChange({ ...form, maxBudgetUsd: e.target.value })} />
            </label>
          )}
        </div>
      ) : !form.profile ? (
        <p className="text-muted-foreground">Pick a profile to override its effort or budget.</p>
      ) : null}
    </div>
  );
}

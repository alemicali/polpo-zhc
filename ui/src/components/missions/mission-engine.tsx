/**
 * A mission's engine (docs/engine-profiles.md): the profile its tasks run with by default (the
 * mission level of the cascade) and one per agent of its tasks (mission per-agent: it wins over the
 * mission's). A task's own profile, and a run's, still win over both. Read from the mission
 * document (engineProfile, agentEngineProfiles), saved with PUT /engines/missions/:id. A disabled
 * profile (its safety switch) is listed greyed out as "(disabled)"; picking it warns that the runs
 * it covers are paused until it is enabled.
 */
import { useState } from "react";
import { AlertTriangle, Loader2, Route, Save } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HARNESS_LABELS, missionEngineSelections } from "@/lib/engines";
import { disabledPicks, type TaskEngineProfileOption } from "@/lib/task-engine";
import { cn } from "@/lib/utils";
import { profileLogos } from "@/lib/engine-logos";
import { ProfileLogos } from "@/components/shared/engine-logo";

const selectClass = "h-8 w-full min-w-0 rounded-md border bg-transparent px-2 text-xs";

export interface MissionEngineInput {
  engineProfile: string | null;
  agentEngineProfiles: Record<string, string | null>;
}

const optionText = (p: TaskEngineProfileOption) =>
  `${p.label ?? p.id} · ${[HARNESS_LABELS[p.harness as keyof typeof HARNESS_LABELS] ?? p.harness, p.gateway, p.model].filter(Boolean).join(" · ")}`;

export function MissionEngineButton({
  data, agents, profiles, onSave, className,
}: {
  /** The mission document (JSON): engineProfile, agentEngineProfiles. */
  data: string | undefined;
  /** The agents of the mission's tasks. */
  agents: string[];
  profiles: TaskEngineProfileOption[];
  onSave: (input: MissionEngineInput) => Promise<unknown>;
  className?: string;
}) {
  const saved = missionEngineSelections(data);
  const [open, setOpen] = useState(false);
  const [mission, setMission] = useState(saved.engineProfile ?? "");
  const [perAgent, setPerAgent] = useState<Record<string, string>>(saved.agentEngineProfiles);
  const [saving, setSaving] = useState(false);
  const allAgents = [...new Set([...agents, ...Object.keys(saved.agentEngineProfiles)])].sort();
  const missionProfile = saved.engineProfile ? profiles.find((p) => p.id === saved.engineProfile) : undefined;
  const set = Object.keys(saved.agentEngineProfiles).length + (saved.engineProfile ? 1 : 0);
  const offPicks = disabledPicks(profiles, mission, ...Object.values(perAgent));

  const reset = () => { setMission(saved.engineProfile ?? ""); setPerAgent(saved.agentEngineProfiles); };
  const options = (current: string) => (
    <>
      {current && !profiles.some((p) => p.id === current) && <option value={current}>{current}</option>}
      {profiles.map((p) => (
        <option key={p.id} value={p.id} className={cn(p.enabled === false && "text-muted-foreground")} data-disabled={p.enabled === false ? "true" : undefined}>
          {optionText(p)}{p.enabled === false ? " (disabled)" : ""}
        </option>
      ))}
    </>
  );

  const save = async () => {
    setSaving(true);
    try {
      const agentEngineProfiles: Record<string, string | null> = {};
      for (const a of allAgents) agentEngineProfiles[a] = perAgent[a] || null;
      await onSave({ engineProfile: mission || null, agentEngineProfiles });
      toast.success("Mission engine saved");
      setOpen(false);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (o) reset(); }}>
      <PopoverTrigger asChild>
        <button type="button" aria-label="Mission engine"
          className={cn("flex items-center gap-1.5 rounded-control border border-border bg-card px-2.5 py-1 text-left text-small hover:bg-accent/30", className)}
          data-testid="mission-engine">
          {missionProfile ? <ProfileLogos logos={profileLogos(missionProfile)} inline /> : <Route className="h-3.5 w-3.5 text-muted-foreground" />}
          <span className={cn("max-w-40 truncate", !saved.engineProfile && "text-muted-foreground")}>{saved.engineProfile ?? "Engine"}</span>
          {Object.keys(saved.agentEngineProfiles).length > 0 && <span className="text-caption text-muted-foreground">+{Object.keys(saved.agentEngineProfiles).length}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 space-y-3 text-xs" data-testid="mission-engine-panel">
        <div className="space-y-0.5">
          <p className="text-label text-muted-foreground">Engine</p>
          <p className="text-caption text-muted-foreground">
            The profile this mission&apos;s tasks run with, and one per agent (it wins over the mission&apos;s). A task&apos;s own profile wins over both. {set ? "" : "None set: each agent's own engine."}
          </p>
        </div>
        <label className="block space-y-1"><span className="font-medium">Mission default</span>
          <select className={selectClass} value={mission} onChange={(e) => setMission(e.target.value)} aria-label="Mission profile">
            <option value="">Inherit (each agent&apos;s)</option>
            {options(mission)}
          </select>
        </label>
        {allAgents.length > 0 && (
          <div className="space-y-1.5">
            <p className="font-medium">Per agent</p>
            {allAgents.map((a) => (
              <label key={a} className="grid grid-cols-3 items-center gap-2" data-agent={a}>
                <span className="truncate font-mono">{a}</span>
                <select className={cn(selectClass, "col-span-2")} value={perAgent[a] ?? ""} onChange={(e) => setPerAgent({ ...perAgent, [a]: e.target.value })} aria-label={`Profile for ${a}`}>
                  <option value="">As the mission</option>
                  {options(perAgent[a] ?? "")}
                </select>
              </label>
            ))}
          </div>
        )}
        {offPicks.length > 0 && (
          <p className="flex items-start gap-1 text-warning" data-testid="mission-engine-disabled-warning">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            Profile {offPicks.join(", ")} {offPicks.length === 1 ? "is" : "are"} disabled: the runs {offPicks.length === 1 ? "it covers" : "they cover"} are paused until {offPicks.length === 1 ? "it is" : "they are"} enabled (Settings → Engines).
          </p>
        )}
        <div className="flex justify-end">
          <Button size="sm" onClick={() => void save()} disabled={saving} data-testid="mission-engine-save">
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Save
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

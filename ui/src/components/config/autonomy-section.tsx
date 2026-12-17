/**
 * Settings → Autonomy (docs/autonomy.md): what agents do alone, announce, ask a person first or
 * never do. The instance's ceiling (every agent) and its ceiling for people who are not the owner,
 * its rules, each team's ceiling and rules, the level table, the built-in rules that keep today's
 * behaviour, a simulator and the decision log. Each agent's level is on its Autonomy tab.
 */
import { useEffect, useState } from "react";
import { Loader2, Save } from "lucide-react";
import { toast } from "sonner";
import { useAgents, useAutonomy } from "@polpo-ai/react";
import type { AutonomyLevel, AutonomyPolicy, AutonomyRule } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { DecisionLog, LevelTable, RuleRow, RulesEditor, Simulator } from "@/components/autonomy/autonomy-parts";
import { CONTEXT_LABEL, LEVELS, selectClass } from "@/lib/autonomy";

const levelSelect = (value: AutonomyLevel | undefined, onChange: (v: AutonomyLevel | undefined) => void, label: string, names: Record<string, string>) => (
  <select className={selectClass} value={value ?? ""} onChange={(e) => onChange((e.target.value || undefined) as AutonomyLevel | undefined)} aria-label={label}>
    <option value="">None</option>
    {LEVELS.map((l) => <option key={l} value={l}>{l} · {names[l]}</option>)}
  </select>
);

export function AutonomySection() {
  const { overview, decisions, isLoading, error, save, simulate } = useAutonomy(undefined, { decisionsLimit: 30 });
  const { agents, teams } = useAgents();
  const [draft, setDraft] = useState<AutonomyPolicy>({});
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (overview) setDraft(overview.policy ?? {}); }, [overview]);

  if (error && !overview) return <p className="text-sm text-destructive" role="alert">{error.message}</p>;
  if (!overview) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> {isLoading ? "Loading…" : ""}</p>;
  const names = Object.fromEntries(overview.levels.map((l) => [l.id, l.name]));
  const dirty = JSON.stringify(draft) !== JSON.stringify(overview.policy ?? {});
  const setTeam = (team: string, patch: { ceiling?: AutonomyLevel; rules?: AutonomyRule[] }) => {
    const teamsPolicy = { ...(draft.teams ?? {}) };
    const next = { ...(teamsPolicy[team] ?? {}), ...patch };
    if (!next.ceiling) delete next.ceiling;
    if (!next.rules?.length) delete next.rules;
    if (Object.keys(next).length) teamsPolicy[team] = next; else delete teamsPolicy[team];
    setDraft({ ...draft, ...(Object.keys(teamsPolicy).length ? { teams: teamsPolicy } : { teams: undefined }) });
  };
  const onSave = async () => {
    setSaving(true);
    try {
      const clean = JSON.parse(JSON.stringify(draft)) as AutonomyPolicy;
      await save(Object.keys(clean).length ? clean : null);
      toast.success("Autonomy saved");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6" data-testid="autonomy-settings">
      <section className="space-y-3">
        <div>
          <h2 className="text-h3 font-heading">Autonomy</h2>
          <p className="text-caption text-muted-foreground">
            What agents do alone, announce, ask a person first or never do. Each agent has a level per place it works (defaults: {Object.entries(overview.defaults).map(([c, l]) => `${CONTEXT_LABEL[c as keyof typeof CONTEXT_LABEL]} ${l}`).join(", ")}),
            set on its Autonomy tab. Ceilings here only lower it; a &quot;never&quot; from any layer wins.
          </p>
        </div>
        <div className="flex flex-wrap gap-4">
          <label className="space-y-1"><span className="block text-xs font-medium">Ceiling (every agent)</span>
            {levelSelect(draft.ceiling, (v) => setDraft({ ...draft, ceiling: v }), "Instance ceiling", names)}</label>
          <label className="space-y-1"><span className="block text-xs font-medium">Ceiling when the person is not the owner</span>
            {levelSelect(draft.untrustedCeiling, (v) => setDraft({ ...draft, untrustedCeiling: v }), "Not-owner ceiling", names)}</label>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Instance rules</h3>
        <RulesEditor rules={draft.rules ?? []} effects={overview.effects} onChange={(rules) => setDraft({ ...draft, rules: rules.length ? rules : undefined })} />
      </section>

      {teams.length > 0 && (
        <section className="space-y-3">
          <h3 className="text-sm font-medium">Teams</h3>
          {teams.map((t) => (
            <div key={t.name} className="space-y-2 rounded-md border p-3" data-testid={`autonomy-team-${t.name}`}>
              <div className="flex items-center gap-3">
                <span className="text-sm font-medium">{t.name}</span>
                <label className="flex items-center gap-2 text-xs">Ceiling {levelSelect(draft.teams?.[t.name]?.ceiling, (v) => setTeam(t.name, { ceiling: v }), `${t.name} ceiling`, names)}</label>
              </div>
              <RulesEditor rules={draft.teams?.[t.name]?.rules ?? []} effects={overview.effects} onChange={(rules) => setTeam(t.name, { rules })} />
            </div>
          ))}
        </section>
      )}

      <div className="flex justify-end">
        <Button size="sm" onClick={() => void onSave()} disabled={!dirty || saving}>{saving ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Save className="mr-1 h-3.5 w-3.5" />}Save</Button>
      </div>

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Levels</h3>
        <LevelTable overview={overview} />
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Built-in rules</h3>
        <p className="text-caption text-muted-foreground">They keep today&apos;s behaviour; a rule of yours above them decides first.</p>
        <ul className="space-y-1">{overview.seeded.map((r) => <RuleRow key={r.id} rule={r} muted />)}</ul>
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Try it</h3>
        <Simulator simulate={(c) => simulate(c)} agents={agents.map((a) => a.name)} />
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Latest decisions</h3>
        <DecisionLog decisions={decisions} />
      </section>
    </div>
  );
}

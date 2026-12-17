/**
 * AgentAutonomyTab — what this agent does alone (docs/autonomy.md): its level in each place it
 * works (chat, tasks, endpoints, channel peers), its ceiling and rules, the actions a person
 * allowed "always" (forget one and it asks again), the level it actually gets after the
 * instance's and team's ceilings, a simulator and its latest decisions.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Loader2, RotateCcw, Save, X } from "lucide-react";
import { toast } from "sonner";
import { useAutonomy } from "@polpo-ai/react";
import type { AutonomyContext, AutonomyLevel, AutonomyPolicy } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { DecisionLog, LevelTable, RuleRow, RulesEditor, Simulator } from "@/components/autonomy/autonomy-parts";
import { CONTEXTS, CONTEXT_LABEL, LEVELS, selectClass } from "@/lib/autonomy";
import { IntentsPanel } from "@/components/autonomy/intents-panel";
import { useAgentDetail } from "./agent-detail-context";

type Levels = Partial<Record<AutonomyContext, AutonomyLevel>>;

const levelsOf = (p: AutonomyPolicy): Levels => (typeof p.level === "string" ? Object.fromEntries(CONTEXTS.map((c) => [c, p.level as AutonomyLevel])) : { ...(p.level ?? {}) });

export function AgentAutonomyTab() {
  const { meta: { agentName } } = useAgentDetail();
  const { overview, agent, decisions, error, save, forgetAlways, simulate } = useAutonomy(agentName, { decisionsLimit: 20 });
  const [draft, setDraft] = useState<AutonomyPolicy>({});
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (agent) setDraft(agent.policy ?? {}); }, [agent]);

  if (error && !agent) return <p className="text-sm text-destructive" role="alert">{error.message}</p>;
  if (!overview || !agent) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;
  const names = Object.fromEntries(overview.levels.map((l) => [l.id, l.name]));
  const levels = levelsOf(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(agent.policy ?? {});
  const setLevel = (c: AutonomyContext, v: AutonomyLevel | undefined) => {
    const next = { ...levels };
    if (v) next[c] = v; else delete next[c];
    setDraft({ ...draft, level: Object.keys(next).length ? next : undefined });
  };
  const persist = async (policy: AutonomyPolicy | null) => {
    setSaving(true);
    try {
      await save(policy);
      toast.success("Autonomy saved");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="agent-autonomy-tab">
      <Card><CardContent className="space-y-4 pt-4">
        <div>
          <h3 className="text-sm font-medium">Level</h3>
          <p className="text-caption text-muted-foreground">
            How much {agentName} does alone in each place. Empty: the default. Instance and team ceilings (<Link className="underline" to="/config?section=autonomy">Settings → Autonomy</Link>) only lower it.
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {CONTEXTS.map((c) => (
            <label key={c} className="space-y-1">
              <span className="block text-xs font-medium">{CONTEXT_LABEL[c]}</span>
              <select className={`${selectClass} w-full`} value={levels[c] ?? ""} onChange={(e) => setLevel(c, (e.target.value || undefined) as AutonomyLevel | undefined)} aria-label={`${CONTEXT_LABEL[c]} level`}>
                <option value="">Default ({overview.defaults[c]})</option>
                {LEVELS.map((l) => <option key={l} value={l}>{l} · {names[l]}</option>)}
              </select>
              <span className="block text-xs text-muted-foreground" data-testid={`effective-${c}`}>Gets {agent.effectiveLevels[c]}</span>
            </label>
          ))}
        </div>
        <label className="space-y-1"><span className="block text-xs font-medium">Ceiling</span>
          <select className={selectClass} value={draft.ceiling ?? ""} onChange={(e) => setDraft({ ...draft, ceiling: (e.target.value || undefined) as AutonomyLevel | undefined })} aria-label="Agent ceiling">
            <option value="">None</option>{LEVELS.map((l) => <option key={l} value={l}>{l} · {names[l]}</option>)}
          </select></label>
        <div className="space-y-2">
          <h3 className="text-sm font-medium">Rules</h3>
          <RulesEditor rules={draft.rules ?? []} effects={overview.effects} onChange={(rules) => setDraft({ ...draft, rules: rules.length ? rules : undefined })} />
        </div>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => void persist(null)} disabled={saving || !agent.policy || !Object.keys(agent.policy).length}><RotateCcw className="mr-1 h-3.5 w-3.5" />Defaults</Button>
          <Button size="sm" onClick={() => void persist(JSON.parse(JSON.stringify(draft)) as AutonomyPolicy)} disabled={!dirty || saving}>
            {saving ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Save className="mr-1 h-3.5 w-3.5" />}Save</Button>
        </div>
      </CardContent></Card>

      <Card><CardContent className="space-y-2 pt-4">
        <h3 className="text-sm font-medium">Allowed always</h3>
        {agent.always.length ? (
          <ul className="space-y-1">
            {agent.always.map((r) => (
              <div key={r.id} className="flex items-center gap-1">
                <div className="flex-1"><RuleRow rule={r} /></div>
                <Button variant="ghost" size="icon" className="h-6 w-6" aria-label={`Forget ${r.id}`}
                  onClick={() => void forgetAlways(r.id).then(() => toast.success("It asks again next time")).catch((e: Error) => toast.error(e.message))}><X className="h-3.5 w-3.5" /></Button>
              </div>
            ))}
          </ul>
        ) : <p className="text-xs text-muted-foreground">Nothing yet: when a person answers &quot;always&quot; to a request, {agentName} does that alone from then on.</p>}
      </CardContent></Card>

      <Card><CardContent className="pt-4">
        <IntentsPanel agent={agentName} />
      </CardContent></Card>

      <Card><CardContent className="space-y-2 pt-4">
        <h3 className="text-sm font-medium">Levels</h3>
        <LevelTable overview={overview} highlight={agent.effectiveLevels.task} />
      </CardContent></Card>

      <Card><CardContent className="space-y-2 pt-4">
        <h3 className="text-sm font-medium">Try it</h3>
        <Simulator simulate={(c) => simulate({ ...c, agent: agentName })} />
      </CardContent></Card>

      <Card><CardContent className="space-y-2 pt-4">
        <h3 className="text-sm font-medium">Latest decisions</h3>
        <DecisionLog decisions={decisions} />
      </CardContent></Card>
    </div>
  );
}

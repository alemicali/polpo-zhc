/**
 * An agent's intents (docs/autonomy.md §5): what it set out to do and was approved once — status,
 * scope, how much is used, where (the chat or task) — with Revoke, and a form to write a standing
 * intent (active at once: the agent's calls inside it run without asking).
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import { Loader2, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { useIntents } from "@polpo-ai/react";
import type { AutonomyEffect, Intent } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { INTENT_STATUS_LABEL, intentIsOpen, intentScopeLine, intentUsageLine, listFromText } from "@/lib/intents";

function IntentRow({ intent, onRevoke }: { intent: Intent; onRevoke?: () => void }) {
  const where = intent.thread?.kind === "session" ? `/chat?session=${encodeURIComponent(intent.thread.id)}` : intent.thread?.kind === "task" ? `/tasks/${encodeURIComponent(intent.thread.id)}` : undefined;
  const variant = intent.status === "active" ? "default" : intent.status === "deviated" || intent.status === "rejected" ? "destructive" : "secondary";
  return (
    <li className="flex items-start gap-2 rounded-card border border-border/40 px-3 py-2" data-testid="intent-row" data-status={intent.status}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={variant as "default"}>{INTENT_STATUS_LABEL[intent.status]}</Badge>
          {intent.standing && <Badge variant="outline">Standing</Badge>}
          <span className="text-sm font-medium text-foreground">{intent.goal}</span>
        </div>
        <p className="text-xs text-muted-foreground">→ {intent.outcome}</p>
        <p className="text-micro text-muted-foreground">
          {[intentScopeLine(intent.scope), intentUsageLine(intent)].filter(Boolean).join(" · ")}
          {where && <> · <Link className="underline" to={where}>{intent.thread?.kind === "session" ? "the chat" : "the task"}</Link></>}
        </p>
        {intent.note && <p className="text-micro text-muted-foreground">{intent.note}</p>}
      </div>
      {onRevoke && intentIsOpen(intent) && (
        <Button variant="ghost" size="icon" className="h-6 w-6" aria-label={`Revoke ${intent.id}`} title="Revoke: its calls ask again" onClick={onRevoke}><X className="h-3.5 w-3.5" /></Button>
      )}
    </li>
  );
}

export function IntentsPanel({ agent }: { agent: string }) {
  const { intents, isLoading, create, revoke } = useIntents({ agent, limit: 50 });
  const [open, setOpen] = useState(false);
  const [goal, setGoal] = useState("");
  const [outcome, setOutcome] = useState("");
  const [tools, setTools] = useState("");
  const [domains, setDomains] = useState("");
  const [effects, setEffects] = useState("");
  const [irreversible, setIrreversible] = useState("");
  const [busy, setBusy] = useState(false);
  const top = intents.filter((i) => !i.parentId);
  const shown = [...top.filter(intentIsOpen), ...top.filter((i) => !intentIsOpen(i)).slice(0, 10)];

  const submit = async () => {
    setBusy(true);
    try {
      const max = Number(irreversible);
      await create({
        agent, goal: goal.trim(), outcome: outcome.trim(), standing: true,
        scope: {
          ...(listFromText(tools).length ? { tools: listFromText(tools) } : {}),
          ...(listFromText(domains).length ? { domains: listFromText(domains) } : {}),
          ...(listFromText(effects).length ? { effects: listFromText(effects) as AutonomyEffect[] } : {}),
          ...(irreversible && Number.isFinite(max) && max >= 0 ? { maxIrreversible: max } : {}),
        },
      });
      toast.success("Standing intent active");
      setOpen(false); setGoal(""); setOutcome(""); setTools(""); setDomains(""); setEffects(""); setIrreversible("");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2" data-testid="intents-panel">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium">Intents</h3>
          <p className="text-caption text-muted-foreground">What {agent} set out to do and was approved once: the calls inside run without asking, the rest asks.</p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setOpen((v) => !v)}><Plus className="h-3.5 w-3.5" /> Standing intent</Button>
      </div>
      {open && (
        <div className="space-y-2 rounded-card border border-border/40 p-3">
          <Input value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Goal (e.g. answer buyers about availability, sizes and shipping)" aria-label="Intent goal" />
          <Input value={outcome} onChange={(e) => setOutcome(e.target.value)} placeholder="Expected outcome" aria-label="Intent outcome" />
          <div className="grid gap-2 sm:grid-cols-2">
            <Input value={tools} onChange={(e) => setTools(e.target.value)} placeholder="Tools (comma separated, * allowed)" aria-label="Intent tools" />
            <Input value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="Sites (vinted.it, subito.it)" aria-label="Intent sites" />
            <Input value={effects} onChange={(e) => setEffects(e.target.value)} placeholder="Kinds of action (communicate, publish…)" aria-label="Intent kinds of action" />
            <Input value={irreversible} onChange={(e) => setIrreversible(e.target.value)} inputMode="numeric" placeholder="Irreversible actions included (0)" aria-label="Intent irreversible actions" />
          </div>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void submit()} disabled={busy || !goal.trim() || !outcome.trim() || (!tools.trim() && !domains.trim() && !effects.trim())}>
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Activate
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </div>
      )}
      {isLoading && !intents.length ? <p className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…</p>
        : shown.length ? (
          <ul className="space-y-1.5">
            {shown.map((i) => <IntentRow key={i.id} intent={i} onRevoke={() => void revoke(i.id).then(() => toast.success("Revoked: its calls ask again")).catch((e: Error) => toast.error(e.message))} />)}
          </ul>
        ) : <p className="text-xs text-muted-foreground">No intents yet: {agent} proposes one before a multi-step job (you approve it once), or write a standing one.</p>}
    </div>
  );
}

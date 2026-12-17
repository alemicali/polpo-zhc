/**
 * Autonomy building blocks (docs/autonomy.md), shared by Settings → Autonomy and an agent's
 * Autonomy tab: the level table, the rules editor, the simulator and the decision log.
 */
import { useState } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import type { AutonomyContext, AutonomyDecision, AutonomyDecisionKind, AutonomyDecisionRecord, AutonomyEffect, AutonomyLevel, AutonomyOverview, AutonomyRule } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export const LEVELS: AutonomyLevel[] = ["L0", "L1", "L2", "L3", "L4"];
export const CONTEXTS: AutonomyContext[] = ["chat", "task", "endpoint", "channel_peer"];
export const DECISIONS: AutonomyDecisionKind[] = ["auto", "notify", "ask", "deny"];
export const CONTEXT_LABEL: Record<AutonomyContext, string> = { chat: "Chat", task: "Tasks", endpoint: "Endpoints", channel_peer: "Channel peers" };
export const DECISION_LABEL: Record<AutonomyDecisionKind, string> = { auto: "Alone", notify: "Alone + tell", ask: "Ask first", deny: "Never" };

export const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";

/** The decision as a status badge (colour only for status). */
export function DecisionBadge({ decision }: { decision: AutonomyDecisionKind }) {
  const variant = decision === "deny" ? "destructive" : decision === "ask" ? "default" : "secondary";
  return <Badge variant={variant as "default"} data-decision={decision}>{DECISION_LABEL[decision]}</Badge>;
}

/** What each level does with each kind of action. */
export function LevelTable({ overview, highlight }: { overview: AutonomyOverview; highlight?: AutonomyLevel }) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-xs" data-testid="autonomy-level-table">
        <thead>
          <tr className="border-b bg-muted/40">
            <th className="px-2 py-1.5 text-left font-medium">Action</th>
            {overview.levels.map((l) => (
              <th key={l.id} className={cn("px-2 py-1.5 text-left font-medium", highlight === l.id && "bg-accent")}>{l.id} · {l.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {overview.table.map((row) => (
            <tr key={row.key} className="border-b last:border-0">
              <td className="px-2 py-1.5">{row.label}</td>
              {overview.levels.map((l) => (
                <td key={l.id} className={cn("px-2 py-1.5", highlight === l.id && "bg-accent")}><DecisionBadge decision={row.decisions[l.id]} /></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const ruleSummary = (r: AutonomyRule) => {
  const m = r.match;
  return [m.tools?.join(", "), m.effect?.join(", "), m.connector && `connector ${m.connector}`, m.context?.map((c) => CONTEXT_LABEL[c]).join(", "),
    m.topic && `topic ${m.topic}`, m.hours && `at ${m.hours}`, m.amountOver !== undefined && `over ${m.amountOver}`].filter(Boolean).join(" · ") || "everything";
};

export function RuleRow({ rule, onRemove, muted }: { rule: AutonomyRule; onRemove?: () => void; muted?: boolean }) {
  return (
    <li className={cn("flex items-start gap-2 rounded-md border px-2 py-1.5 text-xs", muted && "text-muted-foreground")} data-testid="autonomy-rule">
      <DecisionBadge decision={rule.decision} />
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{ruleSummary(rule)}</div>
        {rule.note && <div className="text-muted-foreground">{rule.note}</div>}
      </div>
      {onRemove && (
        <Button variant="ghost" size="icon" className="h-6 w-6" onClick={onRemove} aria-label={`Remove rule ${rule.id}`}><Trash2 className="h-3.5 w-3.5" /></Button>
      )}
    </li>
  );
}

/** A layer's rules: the list and a form to add one. */
export function RulesEditor({ rules, onChange, effects }: { rules: AutonomyRule[]; onChange: (rules: AutonomyRule[]) => void; effects: AutonomyEffect[] }) {
  const [tools, setTools] = useState("");
  const [effect, setEffect] = useState<AutonomyEffect | "">("");
  const [context, setContext] = useState<AutonomyContext | "">("");
  const [decision, setDecision] = useState<AutonomyDecisionKind>("ask");
  const [note, setNote] = useState("");
  const add = () => {
    const list = tools.split(",").map((t) => t.trim()).filter(Boolean);
    if (!list.length && !effect && !context) return;
    const id = `rule-${Date.now().toString(36)}`;
    onChange([...rules, {
      id, decision,
      match: { ...(list.length ? { tools: list } : {}), ...(effect ? { effect: [effect] } : {}), ...(context ? { context: [context] } : {}) },
      ...(note.trim() ? { note: note.trim() } : {}),
    }]);
    setTools(""); setEffect(""); setContext(""); setNote("");
  };
  return (
    <div className="space-y-2">
      {rules.length ? (
        <ul className="space-y-1">{rules.map((r) => <RuleRow key={r.id} rule={r} onRemove={() => onChange(rules.filter((x) => x.id !== r.id))} />)}</ul>
      ) : <p className="text-xs text-muted-foreground">No rules.</p>}
      <div className="flex flex-wrap items-end gap-2" data-testid="autonomy-rule-form">
        <label className="space-y-1"><span className="block text-xs font-medium">Tools</span>
          <Input className="h-8 w-56 text-xs" placeholder="mcp__gmail__send*, bash" value={tools} onChange={(e) => setTools(e.target.value)} aria-label="Tools" /></label>
        <label className="space-y-1"><span className="block text-xs font-medium">Effect</span>
          <select className={selectClass} value={effect} onChange={(e) => setEffect(e.target.value as AutonomyEffect | "")} aria-label="Effect">
            <option value="">any</option>{effects.map((x) => <option key={x} value={x}>{x}</option>)}
          </select></label>
        <label className="space-y-1"><span className="block text-xs font-medium">Where</span>
          <select className={selectClass} value={context} onChange={(e) => setContext(e.target.value as AutonomyContext | "")} aria-label="Where">
            <option value="">anywhere</option>{CONTEXTS.map((c) => <option key={c} value={c}>{CONTEXT_LABEL[c]}</option>)}
          </select></label>
        <label className="space-y-1"><span className="block text-xs font-medium">Then</span>
          <select className={selectClass} value={decision} onChange={(e) => setDecision(e.target.value as AutonomyDecisionKind)} aria-label="Decision">
            {DECISIONS.map((d) => <option key={d} value={d}>{DECISION_LABEL[d]}</option>)}
          </select></label>
        <label className="space-y-1"><span className="block text-xs font-medium">Why</span>
          <Input className="h-8 w-48 text-xs" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Why" /></label>
        <Button size="sm" variant="outline" onClick={add}><Plus className="mr-1 h-3.5 w-3.5" />Add rule</Button>
      </div>
    </div>
  );
}

/** Try a call: what the gate would decide and why (nothing runs). */
export function Simulator({ simulate, agents }: { simulate: (c: { tool: string; context: AutonomyContext; agent?: string }) => Promise<AutonomyDecision>; agents?: string[] }) {
  const [tool, setTool] = useState("");
  const [context, setContext] = useState<AutonomyContext>("chat");
  const [agent, setAgent] = useState("");
  const [result, setResult] = useState<AutonomyDecision | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (!tool.trim()) return;
    setBusy(true);
    try {
      setResult(await simulate({ tool: tool.trim(), context, ...(agent ? { agent } : {}) }));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2" data-testid="autonomy-simulator">
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1"><span className="block text-xs font-medium">Tool</span>
          <Input className="h-8 w-56 text-xs" placeholder="whatsapp_send" value={tool} onChange={(e) => setTool(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void run(); }} aria-label="Tool to simulate" /></label>
        {agents && (
          <label className="space-y-1"><span className="block text-xs font-medium">Agent</span>
            <select className={selectClass} value={agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agent">
              <option value="">Polpo</option>{agents.map((a) => <option key={a} value={a}>{a}</option>)}
            </select></label>
        )}
        <label className="space-y-1"><span className="block text-xs font-medium">Where</span>
          <select className={selectClass} value={context} onChange={(e) => setContext(e.target.value as AutonomyContext)} aria-label="Context">
            {CONTEXTS.map((c) => <option key={c} value={c}>{CONTEXT_LABEL[c]}</option>)}
          </select></label>
        <Button size="sm" variant="outline" onClick={() => void run()} disabled={busy}>{busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}Simulate</Button>
      </div>
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      {result && (
        <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="autonomy-simulation">
          <DecisionBadge decision={result.decision} />
          <span>{result.reason}</span>
          <span className="text-muted-foreground">({result.source.layer}{result.source.ruleId ? `: ${result.source.ruleId}` : ""} · {result.level} · {result.effect.effect})</span>
        </div>
      )}
    </div>
  );
}

/** The latest decisions, newest first. */
export function DecisionLog({ decisions }: { decisions: AutonomyDecisionRecord[] }) {
  if (!decisions.length) return <p className="text-xs text-muted-foreground">No decisions yet: actions that are not plain reads show up here.</p>;
  return (
    <ul className="divide-y rounded-md border text-xs" data-testid="autonomy-decisions">
      {decisions.map((d) => (
        <li key={d.id} className="flex items-center gap-2 px-2 py-1.5">
          <DecisionBadge decision={d.decision} />
          <span className="shrink-0 font-mono">{d.tool}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{d.agent ?? "Polpo"} · {d.reason}{d.outcome ? ` · ${d.outcome}` : ""}</span>
          <time className="shrink-0 text-muted-foreground" dateTime={d.ts}>{new Date(d.ts).toLocaleString()}</time>
        </li>
      ))}
    </ul>
  );
}

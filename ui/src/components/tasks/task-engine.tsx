/**
 * Task page and mission task cards → "Engine": the engine profile, reasoning effort and model this
 * task's runs use (Task.engineOverride, or a mission/playbook task entry's engineOverride).
 *
 * Inherit (the default: "as the agent", its own engine — or the mission's / agent's profile), or a
 * profile (Settings → Engines: it replaces the agent's and the mission's choice), a reasoning effort
 * and/or a model for this task only; on the task page also a profile for the next run only (e.g.
 * before a retry: cleared when that run starts). Polpo's engine picks the model from the agent's provider (the shared
 * ModelPicker); a harness or CLI engine takes the runtime's model id. The server checks both
 * against the agent's engine (400 INVALID_ENGINE_OVERRIDE). Saved with onSave (null = inherit). A
 * running task keeps its current run; retries and continuations use it. A disabled profile (its
 * safety switch) is offered greyed out with a "disabled" chip; picking it is allowed, with a warning:
 * the task's runs are paused until it is enabled.
 */
import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Brain, ChevronDown, Loader2, Route, RotateCcw } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ModelPicker } from "@/components/shared/model-picker";
import { useConfiguredProviders } from "@/hooks/use-configured-providers";
import { cn } from "@/lib/utils";
import {
  AS_AGENT, TASK_ENGINE_EFFORTS, agentEffortModel, describeTaskEngine, disabledPicks, effortLabel, modelProvider, normalizeEngineOverride,
  taskEngineKind, withEngineField, withRunProfile, type TaskEngineAgent, type TaskEngineOverrideValue, type TaskEngineProfileOption,
} from "@/lib/task-engine";
import { HARNESS_LABELS } from "@/lib/engines";
import { profileLogos } from "@/lib/engine-logos";
import { ProfileLogos } from "@/components/shared/engine-logo";

const profileOptionText = (p: TaskEngineProfileOption) =>
  `${p.label ?? p.id} · ${[HARNESS_LABELS[p.harness as keyof typeof HARNESS_LABELS] ?? p.harness, p.gateway, p.model].filter(Boolean).join(" · ")}`;

/** A profile in a picker: greyed out with a "disabled" chip when its safety switch is off. */
function ProfileOption({ p, text }: { p: TaskEngineProfileOption; text: string }) {
  const off = p.enabled === false;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", off && "text-muted-foreground")} data-disabled={off ? "true" : undefined}>
      <ProfileLogos logos={profileLogos(p)} inline size="sm" className={cn("mr-1 align-middle", off && "opacity-50 grayscale")} />
      <span className="truncate">{text}</span>
      {off && <span className="shrink-0 rounded-badge border px-1 text-micro" data-testid={`profile-option-disabled-${p.id}`}>disabled</span>}
    </span>
  );
}

/** A small read-only badge: shown only when the task overrides its agent's profile, effort or model. */
export function TaskEngineOverrideBadge({ override, className }: {
  override: { profile?: string; effort?: string; model?: string; run?: { profile?: string } } | null | undefined;
  className?: string;
}) {
  // raw values: a playbook's entry may hold {{param}} placeholders, filled when it runs
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const profile = str(override?.profile);
  const next = str(override?.run?.profile);
  const effort = str(override?.effort);
  const model = str(override?.model);
  if (!profile && !next && !effort && !model) return null;
  const text = [profile ? `profile ${profile}` : "", next ? `next run ${next}` : "", effort ? effortLabel(effort) : "", model].filter(Boolean).join(" · ");
  return (
    <Badge variant="outline" className={cn("text-micro px-1 py-0 gap-0.5 text-primary border-primary/40", className)}
      title={`Engine override for this task: ${text} (the rest as the agent)`} data-testid="task-engine-badge">
      <Brain className="h-2 w-2" />
      {text}
    </Badge>
  );
}

/** The models of the agent's provider (its model's provider when usable, else every usable one), mounted only while open. */
function AgentProviderModels({ agentModel, value, onSelect }: { agentModel: string | undefined; value: string | undefined; onSelect: (spec: string) => void }) {
  const { configuredProviders, providerSources } = useConfiguredProviders();
  const provider = modelProvider(agentModel);
  const providers = provider && configuredProviders.includes(provider) ? [provider] : configuredProviders;
  if (providers.length === 0) {
    return <div className="px-3 py-4 text-center text-xs text-muted-foreground">No authenticated providers. Configure one in Settings → Providers first.</div>;
  }
  return (
    <ModelPicker
      configuredProviders={providers}
      providerSources={providerSources}
      value={value ?? null}
      onSelect={onSelect}
      maxHeight="280px"
      heading={null}
      subheading={null}
    />
  );
}

export function TaskEngineControl({
  override, agent, onSave, disabled, compact, profiles, nextRun,
}: {
  override: TaskEngineOverrideValue | null | undefined;
  agent: TaskEngineAgent | undefined;
  /** null: back to the agent's effort and model. */
  onSave: (engineOverride: TaskEngineOverrideValue | null) => Promise<unknown>;
  disabled?: boolean;
  /** Mission task cards: no summary line. */
  compact?: boolean;
  /** The engine profiles to offer (Settings → Engines); none: no profile select. */
  profiles?: TaskEngineProfileOption[];
  /** Offer a profile for the next run only (a live task). */
  nextRun?: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const o = normalizeEngineOverride(override);
  const own = agentEffortModel(agent);
  const kind = taskEngineKind(agent);
  const summary = describeTaskEngine(o, agent);
  const [modelDraft, setModelDraft] = useState(o?.model ?? "");

  const save = async (next: TaskEngineOverrideValue | null, what: string) => {
    if (JSON.stringify(next ?? null) === JSON.stringify(o ?? null)) return;
    setSaving(true);
    try {
      await onSave(next);
      toast.success(next ? `This task now runs with ${what}` : "This task runs with its agent's engine");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not change the engine");
      setModelDraft(o?.model ?? "");
    } finally {
      setSaving(false);
    }
  };
  const off = disabled || saving || !agent;
  const offPicks = disabledPicks(profiles, o?.profile, o?.run?.profile);

  return (
    <div data-testid="task-engine" className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <Brain className="h-3 w-3 shrink-0" />
      <span className="shrink-0">Engine:</span>
      {!compact && (
        <span className="shrink-0" data-testid="task-engine-summary" title={`${summary.effort} · ${summary.model}`}>
          {o ? "override" : "inherit"}
        </span>
      )}
      {(profiles?.length || o?.profile) ? (
        <Select value={o?.profile ?? AS_AGENT} onValueChange={(v) => save(withEngineField(o, "profile", v), `profile ${v}`)} disabled={off}>
          <SelectTrigger size="sm" className="h-6 min-w-0 max-w-56 text-xs" aria-label="Engine profile" data-testid="task-engine-profile">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={AS_AGENT}>Profile: inherit</SelectItem>
            {o?.profile && !profiles?.some((p) => p.id === o.profile) && <SelectItem value={o.profile}>{`Profile: ${o.profile}`}</SelectItem>}
            {(profiles ?? []).map((p) => <SelectItem key={p.id} value={p.id}><ProfileOption p={p} text={`Profile: ${profileOptionText(p)}`} /></SelectItem>)}
          </SelectContent>
        </Select>
      ) : null}
      {nextRun && (profiles?.length || o?.run?.profile) ? (
        <Select value={o?.run?.profile ?? AS_AGENT} onValueChange={(v) => save(withRunProfile(o, v), `profile ${v} on the next run`)} disabled={off}>
          <SelectTrigger size="sm" className="h-6 min-w-0 max-w-56 text-xs" aria-label="Profile for the next run only" data-testid="task-engine-next-run">
            <Route className="h-3 w-3 shrink-0" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={AS_AGENT}>Next run: as the others</SelectItem>
            {o?.run?.profile && !profiles?.some((p) => p.id === o.run?.profile) && <SelectItem value={o.run.profile}>{`Next run only: ${o.run.profile}`}</SelectItem>}
            {(profiles ?? []).map((p) => <SelectItem key={p.id} value={p.id}><ProfileOption p={p} text={`Next run only: ${p.label ?? p.id}`} /></SelectItem>)}
          </SelectContent>
        </Select>
      ) : null}
      <Select
        value={o?.effort ?? AS_AGENT}
        onValueChange={(v) => save(withEngineField(o, "effort", v), `reasoning ${effortLabel(v)}`)}
        disabled={off}
      >
        <SelectTrigger size="sm" className="h-6 min-w-0 max-w-48 text-xs" aria-label="Reasoning effort" data-testid="task-engine-effort">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={AS_AGENT}>{`Reasoning: as the agent${own.effort ? ` (${effortLabel(own.effort)})` : ""}`}</SelectItem>
          {TASK_ENGINE_EFFORTS.map((e) => <SelectItem key={e} value={e}>{`Reasoning: ${effortLabel(e)} (override)`}</SelectItem>)}
        </SelectContent>
      </Select>

      {kind === "polpo" ? (
        <Popover open={modelOpen} onOpenChange={setModelOpen}>
          <PopoverTrigger asChild>
            <Button type="button" variant="outline" size="sm" disabled={off} aria-label="Model for this task"
              className="h-6 min-w-0 max-w-64 justify-between gap-1 px-2 text-xs font-normal" data-testid="task-engine-model">
              <span className={cn("truncate", !o?.model && "text-muted-foreground")}>{summary.model}</span>
              <ChevronDown className="h-3 w-3 shrink-0 opacity-50" />
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-[420px] p-0" align="start">
            <AgentProviderModels
              agentModel={own.model}
              value={o?.model}
              onSelect={(spec) => { setModelOpen(false); void save(withEngineField(o, "model", spec), `model ${spec}`); }}
            />
          </PopoverContent>
        </Popover>
      ) : (
        <Input
          value={modelDraft}
          onChange={(e) => setModelDraft(e.target.value)}
          onBlur={() => save(withEngineField(o, "model", modelDraft.trim() || undefined), `model ${modelDraft.trim()}`)}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
          placeholder={`Model: as the agent${own.model ? ` (${own.model})` : ""}`}
          aria-label="Model for this task"
          disabled={off}
          className="h-6 w-56 min-w-0 px-2 text-xs"
          data-testid="task-engine-model"
        />
      )}

      {o && (
        <Button type="button" variant="ghost" size="sm" className="h-6 gap-1 px-1.5 text-xs text-muted-foreground" disabled={off}
          onClick={() => { setModelDraft(""); void save(null, ""); }} aria-label="Inherit the agent's engine" data-testid="task-engine-inherit">
          <RotateCcw className="h-3 w-3" />
          Inherit
        </Button>
      )}
      {saving && <Loader2 className="h-3 w-3 shrink-0 animate-spin" />}
      {offPicks.length > 0 && (
        <span className="flex basis-full items-center gap-1 text-warning" data-testid="task-engine-disabled-warning">
          <AlertTriangle className="h-3 w-3 shrink-0" />
          Profile {offPicks.join(", ")} {offPicks.length === 1 ? "is" : "are"} disabled: this task&apos;s runs are paused until {offPicks.length === 1 ? "it is" : "they are"} enabled (Settings → Engines).
        </span>
      )}
    </div>
  );
}

/**
 * Task page and mission task cards → "Engine": the reasoning effort and model this task's runs use
 * (Task.engineOverride, or a mission/playbook task entry's engineOverride).
 *
 * Inherit (the default: "as the agent", its own effort and model), or a reasoning effort and/or a
 * model for this task only. Polpo's engine picks the model from the agent's provider (the shared
 * ModelPicker); a harness or CLI engine takes the runtime's model id. The server checks both
 * against the agent's engine (400 INVALID_ENGINE_OVERRIDE). Saved with onSave (null = inherit). A
 * running task keeps its current run; retries and continuations use it.
 */
import { useState } from "react";
import { toast } from "sonner";
import { Brain, ChevronDown, Loader2, RotateCcw } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ModelPicker } from "@/components/shared/model-picker";
import { useConfiguredProviders } from "@/hooks/use-configured-providers";
import { cn } from "@/lib/utils";
import {
  AS_AGENT, TASK_ENGINE_EFFORTS, agentEffortModel, describeTaskEngine, effortLabel, modelProvider, normalizeEngineOverride,
  taskEngineKind, withEngineField, type TaskEngineAgent, type TaskEngineOverrideValue,
} from "@/lib/task-engine";

/** A small read-only badge: shown only when the task overrides its agent's effort or model. */
export function TaskEngineOverrideBadge({ override, className }: { override: { effort?: string; model?: string } | null | undefined; className?: string }) {
  // raw values: a playbook's entry may hold {{param}} placeholders, filled when it runs
  const effort = typeof override?.effort === "string" ? override.effort.trim() : "";
  const model = typeof override?.model === "string" ? override.model.trim() : "";
  if (!effort && !model) return null;
  const text = [effort ? effortLabel(effort) : "", model].filter(Boolean).join(" · ");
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
  override, agent, onSave, disabled, compact,
}: {
  override: TaskEngineOverrideValue | null | undefined;
  agent: TaskEngineAgent | undefined;
  /** null: back to the agent's effort and model. */
  onSave: (engineOverride: TaskEngineOverrideValue | null) => Promise<unknown>;
  disabled?: boolean;
  /** Mission task cards: no summary line. */
  compact?: boolean;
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
      toast.success(next ? `This task now runs with ${what}` : "This task runs with its agent's effort and model");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not change the engine");
      setModelDraft(o?.model ?? "");
    } finally {
      setSaving(false);
    }
  };
  const off = disabled || saving || !agent;

  return (
    <div data-testid="task-engine" className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <Brain className="h-3 w-3 shrink-0" />
      <span className="shrink-0">Engine:</span>
      {!compact && (
        <span className="shrink-0" data-testid="task-engine-summary" title={`${summary.effort} · ${summary.model}`}>
          {o ? "override" : "inherit"}
        </span>
      )}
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
          onClick={() => { setModelDraft(""); void save(null, ""); }} aria-label="Inherit the agent's effort and model" data-testid="task-engine-inherit">
          <RotateCcw className="h-3 w-3" />
          Inherit
        </Button>
      )}
      {saving && <Loader2 className="h-3 w-3 shrink-0 animate-spin" />}
    </div>
  );
}

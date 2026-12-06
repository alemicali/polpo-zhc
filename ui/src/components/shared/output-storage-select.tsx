/**
 * The outputs cascade on a task, a mission or an agent (instance settings.outputs → agent →
 * mission → task, the most specific wins): inherit (default), bucket (the instance's bucket) or
 * local. On a task the effective value is shown with the level that decided it. Changing it never
 * brings back files already moved: they stay in the bucket and are read and restored through the
 * index.
 */
import { useState } from "react";
import { HardDrive, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { usePolpo } from "@polpo-ai/react";
import type { EffectiveOutputStorage, OutputStorageChoice } from "@polpo-ai/react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { outputStorageEffectiveText } from "@/lib/outputs-storage";

const INHERIT = "inherit";

export function OutputStorageSelect({ value, effective, level, disabled, onSave }: {
  value: OutputStorageChoice | undefined;
  /** The task's effective value (GET /tasks/:id outputStorageEffective). */
  effective?: EffectiveOutputStorage;
  /** Which level this selector sets (in the labels). */
  level: "task" | "mission" | "agent";
  disabled?: boolean;
  onSave: (value: OutputStorageChoice | null) => Promise<unknown>;
}) {
  const [saving, setSaving] = useState(false);
  const inheritFrom = level === "task" ? "the mission, agent or instance" : level === "mission" ? "the agent or instance" : "the instance";
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs" data-testid={`output-storage-${level}`}>
      <HardDrive className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
      <span className="font-medium">Outputs</span>
      <Select
        value={value ?? INHERIT}
        disabled={disabled || saving}
        onValueChange={(v) => {
          setSaving(true);
          void onSave(v === INHERIT ? null : (v as OutputStorageChoice))
            .then(() => toast.success(v === INHERIT ? `Outputs: inherited from ${inheritFrom}` : `Outputs: ${v === "bucket" ? "moved to the bucket" : "kept on this server"}`), (e: Error) => toast.error(e.message))
            .finally(() => setSaving(false));
        }}
      >
        <SelectTrigger className="h-7 w-auto min-w-36 text-xs" aria-label={`Outputs of this ${level}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={INHERIT}>Inherit ({inheritFrom})</SelectItem>
          <SelectItem value="bucket">Bucket</SelectItem>
          <SelectItem value="local">This server</SelectItem>
        </SelectContent>
      </Select>
      {saving && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
      {effective && (
        <span className={effective.problem ? "text-warning" : "text-muted-foreground"} data-testid="output-storage-effective">
          {outputStorageEffectiveText(effective)}
        </span>
      )}
    </div>
  );
}

/** The mission level, saved with PATCH /missions/:id (inherited by its tasks). */
export function MissionOutputStorage({ missionId, value }: { missionId: string; value: OutputStorageChoice | undefined }) {
  const { client } = usePolpo();
  const [current, setCurrent] = useState(value);
  return (
    <OutputStorageSelect level="mission" value={current} onSave={async (v) => {
      await client.updateMission(missionId, { outputStorage: v });
      setCurrent(v ?? undefined);
    }} />
  );
}

/** The agent level, saved with PATCH /agents/:name (its tasks inherit it). */
export function AgentOutputStorage({ agentName, value }: { agentName: string; value: OutputStorageChoice | undefined }) {
  const { client } = usePolpo();
  const [current, setCurrent] = useState(value);
  return (
    <OutputStorageSelect level="agent" value={current} onSave={async (v) => {
      await client.updateAgent(agentName, { outputStorage: v });
      setCurrent(v ?? undefined);
    }} />
  );
}

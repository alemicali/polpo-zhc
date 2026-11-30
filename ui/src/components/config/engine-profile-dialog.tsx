/**
 * Settings → Engines → a profile's form (create, edit, or adopt a derived one): id, label, the
 * harness, the gateway (from the gateways), model, effort, a budget per run, the loop guard, the
 * permission mode and the preferred computers (in order). The server checks the profile when it is
 * saved (its gateway exists, the engine can run on it) and answers with the reason otherwise.
 */
import { useEffect, useState } from "react";
import { Loader2, Save } from "lucide-react";
import type { EngineProfile, GatewayView } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ENGINE_EFFORTS, ENGINE_HARNESSES, GATEWAY_KIND_LABELS, HARNESS_LABELS, profileFormFrom, profileFromForm, type ProfileForm } from "@/lib/engines";
import { effortLabel } from "@/lib/task-engine";

const selectClass = "h-8 w-full rounded-md border bg-transparent px-2 text-xs";

export function EngineProfileDialog({
  open, mode, initial, gateways, computers, onClose, onSave,
}: {
  open: boolean;
  /** create (also adopting a derived profile: same id) or edit. */
  mode: "create" | "edit";
  initial?: Partial<EngineProfile>;
  gateways: GatewayView[];
  /** The instance's computer ids (preferred computers). */
  computers: string[];
  onClose: () => void;
  onSave: (profile: EngineProfile, create: boolean) => Promise<void>;
}) {
  const [form, setForm] = useState<ProfileForm>(() => profileFormFrom(initial));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (open) { setForm(profileFormFrom(initial)); setError(null); } }, [open, initial]);
  const set = (patch: Partial<ProfileForm>) => setForm((f) => ({ ...f, ...patch }));
  const computerIds = [...new Set([...form.computers, ...computers])];

  const submit = async () => {
    const { profile, error: invalid } = profileFromForm(form, initial);
    if (!profile) { setError(invalid ?? "Invalid profile"); return; }
    setSaving(true);
    try {
      await onSave(profile, mode === "create");
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-xl" data-testid="engine-profile-dialog">
        <DialogHeader>
          <DialogTitle>{mode === "edit" ? `Edit ${initial?.id}` : initial?.id ? `Adopt ${initial.id}` : "New profile"}</DialogTitle>
          <DialogDescription>An engine, the gateway its model requests go through, a model and engine parameters. Agents keep their identity, skills, vault and computers.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 text-xs sm:grid-cols-2">
          <label className="space-y-1"><span className="font-medium">Id</span>
            <Input className="h-8 font-mono" value={form.id} disabled={mode === "edit"} onChange={(e) => set({ id: e.target.value })} placeholder="nina-sol" aria-label="Profile id" /></label>
          <label className="space-y-1"><span className="font-medium">Label</span>
            <Input className="h-8" value={form.label} onChange={(e) => set({ label: e.target.value })} placeholder="GPT-6.2 Sol (ChatGPT plan)" aria-label="Profile label" /></label>
          <label className="space-y-1"><span className="font-medium">Harness</span>
            <select className={selectClass} value={form.harness} onChange={(e) => set({ harness: e.target.value as ProfileForm["harness"] })} aria-label="Harness">
              {ENGINE_HARNESSES.map((h) => <option key={h} value={h}>{HARNESS_LABELS[h]}</option>)}
            </select></label>
          <label className="space-y-1"><span className="font-medium">Gateway</span>
            <select className={selectClass} value={form.gateway} onChange={(e) => set({ gateway: e.target.value })} aria-label="Gateway">
              <option value="">{form.harness === "polpo" ? "By the model's provider" : "Choose a gateway"}</option>
              {gateways.map((g) => <option key={g.id} value={g.id}>{g.label ?? g.id} · {GATEWAY_KIND_LABELS[g.kind] ?? g.kind}</option>)}
            </select></label>
          <label className="space-y-1"><span className="font-medium">Model</span>
            <Input className="h-8 font-mono" value={form.model} onChange={(e) => set({ model: e.target.value })} placeholder={form.harness === "polpo" ? "anthropic:claude-sonnet-4-6" : "the runtime's model id"} aria-label="Model" /></label>
          <label className="space-y-1"><span className="font-medium">Effort</span>
            <select className={selectClass} value={form.effort} onChange={(e) => set({ effort: e.target.value })} aria-label="Effort">
              <option value="">Engine default</option>
              {ENGINE_EFFORTS.map((e) => <option key={e} value={e}>{effortLabel(e)}</option>)}
            </select></label>
          <label className="space-y-1"><span className="font-medium">Budget per run (USD)</span>
            <Input className="h-8" inputMode="decimal" value={form.maxBudgetUsd} onChange={(e) => set({ maxBudgetUsd: e.target.value })} placeholder="none" aria-label="Budget per run" /></label>
          <label className="space-y-1"><span className="font-medium">Loop guard (steps)</span>
            <Input className="h-8" inputMode="numeric" value={form.loopGuardSteps} onChange={(e) => set({ loopGuardSteps: e.target.value })} placeholder="engine default" aria-label="Loop guard steps" /></label>
          <label className="space-y-1 sm:col-span-2"><span className="font-medium">Permission mode</span>
            <Input className="h-8 font-mono" value={form.permissionMode} onChange={(e) => set({ permissionMode: e.target.value })} placeholder="allow-all (harnesses and CLIs)" aria-label="Permission mode" /></label>
          <div className="space-y-1 sm:col-span-2">
            <span className="font-medium">Preferred computers</span>
            <p className="text-muted-foreground">In order: a run uses the first one its agent may use when the task, the mission and the agent name none.</p>
            {computerIds.length === 0 ? <p className="text-muted-foreground">No computers.</p> : (
              <div className="flex flex-wrap gap-3" data-testid="engine-profile-computers">
                {computerIds.map((c) => (
                  <label key={c} className="flex items-center gap-1.5">
                    <Checkbox checked={form.computers.includes(c)} aria-label={`Prefer ${c}`}
                      onCheckedChange={(v) => set({ computers: v ? [...form.computers, c] : form.computers.filter((x) => x !== c) })} />
                    <span className="font-mono">{c}</span>
                    {form.computers.includes(c) && <span className="text-muted-foreground">#{form.computers.indexOf(c) + 1}</span>}
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>
        {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button size="sm" onClick={() => void submit()} disabled={saving} data-testid="engine-profile-save">
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Save profile
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

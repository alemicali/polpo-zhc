/**
 * Settings → Engines → a gateway's form (create, edit, or adopt a derived one): id, label, kind and
 * what the kind needs (provider; format, base URL and auth scheme; Bedrock's region; Vertex's region
 * and project), the key's vault entry (owner and service: the key itself is never typed here, it is
 * added in that owner's Credentials tab), the main model, a monthly budget with its levels (alert,
 * or hold new runs: running runs are never stopped) and rate limits.
 *
 * GatewayFields is the form itself: the profile composer's step 2 uses its essentials to create a
 * gateway inline (no budget or rate limits there: edit the gateway afterwards).
 */
import { useEffect, useState } from "react";
import { Loader2, Plus, Save, Trash2 } from "lucide-react";
import type { ModelGateway } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { GATEWAY_KINDS, GATEWAY_KIND_LABELS, gatewayFormFrom, gatewayFromForm, type GatewayForm } from "@/lib/engines";

const selectClass = "h-8 w-full rounded-md border bg-transparent px-2 text-xs";

export function GatewayFields({ form, set, idDisabled, essentials }: {
  form: GatewayForm;
  set: (patch: Partial<GatewayForm>) => void;
  idDisabled?: boolean;
  /** Only what a gateway needs to work (the composer's inline gateway): no budget, no rate limits. */
  essentials?: boolean;
}) {
  const setLevel = (i: number, patch: Partial<GatewayForm["levels"][number]>) => set({ levels: form.levels.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
  return (
    <div className="grid gap-3 text-xs sm:grid-cols-2">
      <label className="space-y-1"><span className="font-medium">Id</span>
        <Input className="h-8 font-mono" value={form.id} disabled={idDisabled} onChange={(e) => set({ id: e.target.value })} placeholder="cf-workers-ai" aria-label="Gateway id" /></label>
      <label className="space-y-1"><span className="font-medium">Label</span>
        <Input className="h-8" value={form.label} onChange={(e) => set({ label: e.target.value })} placeholder="Cloudflare Workers AI" aria-label="Gateway label" /></label>
      <label className="space-y-1"><span className="font-medium">Kind</span>
        <select className={selectClass} value={form.kind} onChange={(e) => set({ kind: e.target.value as GatewayForm["kind"] })} aria-label="Gateway kind">
          {GATEWAY_KINDS.map((k) => <option key={k} value={k}>{GATEWAY_KIND_LABELS[k]}</option>)}
        </select></label>
      {form.kind === "provider-api" && (
        <label className="space-y-1"><span className="font-medium">Provider</span>
          <Input className="h-8 font-mono" value={form.provider} onChange={(e) => set({ provider: e.target.value })} placeholder="anthropic, openai, google, xai…" aria-label="Provider" /></label>
      )}
      {form.kind === "custom" && (
        <>
          <label className="space-y-1"><span className="font-medium">Format</span>
            <select className={selectClass} value={form.format} onChange={(e) => set({ format: e.target.value })} aria-label="Format">
              <option value="anthropic">Anthropic</option>
              <option value="openai-responses">OpenAI Responses</option>
              <option value="openai-chat">OpenAI Chat</option>
            </select></label>
          <label className="space-y-1"><span className="font-medium">Base URL</span>
            <Input className="h-8 font-mono" value={form.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} placeholder="https://…" aria-label="Base URL" /></label>
          <label className="space-y-1"><span className="font-medium">Auth scheme</span>
            <Input className="h-8 font-mono" value={form.authScheme} onChange={(e) => set({ authScheme: e.target.value })} placeholder="bearer (or none)" aria-label="Auth scheme" /></label>
        </>
      )}
      {form.kind === "bedrock" && (
        <label className="space-y-1"><span className="font-medium">Region</span>
          <Input className="h-8 font-mono" value={form.bedrockRegion} onChange={(e) => set({ bedrockRegion: e.target.value })} placeholder="us-east-1" aria-label="Bedrock region" /></label>
      )}
      {form.kind === "vertex" && (
        <>
          <label className="space-y-1"><span className="font-medium">Region</span>
            <Input className="h-8 font-mono" value={form.vertexRegion} onChange={(e) => set({ vertexRegion: e.target.value })} placeholder="us-east5" aria-label="Vertex region" /></label>
          <label className="space-y-1"><span className="font-medium">Project id</span>
            <Input className="h-8 font-mono" value={form.vertexProjectId} onChange={(e) => set({ vertexProjectId: e.target.value })} aria-label="Vertex project id" /></label>
        </>
      )}
      <label className="space-y-1"><span className="font-medium">Main model</span>
        <Input className="h-8 font-mono" value={form.mainModel} onChange={(e) => set({ mainModel: e.target.value })} placeholder="optional" aria-label="Main model" /></label>

      <div className="space-y-1 sm:col-span-2">
        <span className="font-medium">Key (vault entry)</span>
        <div className="grid gap-2 sm:grid-cols-2">
          <Input className="h-8 font-mono" value={form.credentialOwner} onChange={(e) => set({ credentialOwner: e.target.value })} placeholder="owner (an agent, or $gateways)" aria-label="Credential owner" />
          <Input className="h-8 font-mono" value={form.credentialService} onChange={(e) => set({ credentialService: e.target.value })} placeholder="service (e.g. anthropic)" aria-label="Credential service" />
        </div>
        <p className="text-muted-foreground">Only the reference is saved here; the key is added in that owner&apos;s Credentials tab.</p>
      </div>

      {!essentials && (
        <>
          <div className="space-y-2 border-t pt-3 sm:col-span-2" data-testid="engine-gateway-budget">
            <label className="flex flex-wrap items-center gap-2"><span className="font-medium">Monthly budget (USD)</span>
              <Input className="h-8 w-28" inputMode="decimal" value={form.monthlyUsd} onChange={(e) => set({ monthlyUsd: e.target.value })} placeholder="none" aria-label="Monthly budget" /></label>
            {form.levels.map((l, i) => (
              <div key={i} className="flex items-center gap-2" data-testid="engine-gateway-level">
                <span className="text-muted-foreground">At</span>
                <Input className="h-7 w-16" inputMode="numeric" value={l.atPercent} onChange={(e) => setLevel(i, { atPercent: e.target.value })} aria-label={`Level ${i + 1} percent`} />
                <span className="text-muted-foreground">%</span>
                <select className="h-7 rounded-md border bg-transparent px-2 text-xs" value={l.action} onChange={(e) => setLevel(i, { action: e.target.value as "alert" | "hold-new" })} aria-label={`Level ${i + 1} action`}>
                  <option value="alert">Alert</option>
                  <option value="hold-new">Hold new runs</option>
                </select>
                <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => set({ levels: form.levels.filter((_, j) => j !== i) })} aria-label={`Remove level ${i + 1}`}><Trash2 className="h-3 w-3" /></Button>
              </div>
            ))}
            <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => set({ levels: [...form.levels, { atPercent: "", action: "alert" }] })}><Plus className="h-3 w-3" /> Add level</Button>
            <p className="text-muted-foreground">Alert fires the event costs:gateway-budget (route it with a rule). Hold new runs makes new runs through this gateway wait until the budget is raised or the month turns; running runs are never stopped.</p>
          </div>

          <label className="space-y-1"><span className="font-medium">Max concurrent runs</span>
            <Input className="h-8" inputMode="numeric" value={form.maxConcurrentRuns} onChange={(e) => set({ maxConcurrentRuns: e.target.value })} placeholder="no limit" aria-label="Max concurrent runs" /></label>
          <label className="space-y-1"><span className="font-medium">Requests per minute</span>
            <Input className="h-8" inputMode="numeric" value={form.rpm} onChange={(e) => set({ rpm: e.target.value })} placeholder="no limit" aria-label="Requests per minute" /></label>
        </>
      )}
    </div>
  );
}

export function EngineGatewayDialog({
  open, mode, initial, onClose, onSave,
}: {
  open: boolean;
  mode: "create" | "edit";
  initial?: Partial<ModelGateway>;
  onClose: () => void;
  onSave: (gateway: Omit<ModelGateway, "source">, create: boolean) => Promise<void>;
}) {
  const [form, setForm] = useState<GatewayForm>(() => gatewayFormFrom(initial));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (open) { setForm(gatewayFormFrom(initial)); setError(null); } }, [open, initial]);
  const set = (patch: Partial<GatewayForm>) => setForm((f) => ({ ...f, ...patch }));

  const submit = async () => {
    const { gateway, error: invalid } = gatewayFromForm(form, initial);
    if (!gateway) { setError(invalid ?? "Invalid gateway"); return; }
    setSaving(true);
    try {
      await onSave(gateway, mode === "create");
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-screen overflow-y-auto sm:max-w-xl" data-testid="engine-gateway-dialog">
        <DialogHeader>
          <DialogTitle>{mode === "edit" ? `Edit ${initial?.id}` : initial?.id ? `Adopt ${initial.id}` : "New gateway"}</DialogTitle>
          <DialogDescription>Where model requests go and how they authenticate. The key stays in the vault: name its entry, never the key.</DialogDescription>
        </DialogHeader>
        <GatewayFields form={form} set={set} idDisabled={mode === "edit"} />
        {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button size="sm" onClick={() => void submit()} disabled={saving} data-testid="engine-gateway-save">
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Save gateway
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

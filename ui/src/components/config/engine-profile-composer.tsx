/**
 * Settings → Engines → the profile composer (create, edit, or adopt a derived profile), in the order
 * a profile composes: 1 the harness, 2 the gateway its model requests go through (an existing one,
 * or a new one created inline: the key is a vault reference, never typed here), 3 the model (from the
 * gateway's catalog, or typed), 4 the parameters (effort, budget per run, loop guard, permission mode,
 * OpenCode's providerOptions) and the preferred computers, with the id and label.
 *
 * Each step is checked with the server's own rules (compositionProblem → @polpo-ai/core
 * engineCompatibilityProblem: the harness × gateway matrix and the gateway's models): incompatible
 * gateways say why, Next and Save stay blocked with the reason. Editing shows the profile's version
 * and its change history (who / what / when).
 */
import { useEffect, useMemo, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { AlertTriangle, ArrowRight, Check, ChevronLeft, ChevronRight, History, Loader2, Plus, Save, X } from "lucide-react";
import { useEngineHistory } from "@polpo-ai/react";
import type { EngineProfile, GatewayView, ModelGateway } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  ENGINE_EFFORTS, ENGINE_HARNESSES, GATEWAY_KIND_LABELS, HARNESS_HINTS, HARNESS_LABELS, compositionProblem, derivedGatewayLabel, gatewayBilling, gatewayFormFrom,
  gatewayFromForm, gatewayModelCatalog, harnessTakes, profileFormFrom, profileFromForm, suggestProfileId, type ComposerParam, type GatewayForm, type ProfileForm,
} from "@/lib/engines";
import { gatewayLogo, harnessLogo, profileLogos } from "@/lib/engine-logos";
import { EngineLogoGlyph, ProfileLogos } from "@/components/shared/engine-logo";
import { effortLabel } from "@/lib/task-engine";
import { cn } from "@/lib/utils";
import { GatewayFields } from "./engine-gateway-dialog";

const selectClass = "h-8 w-full rounded-md border bg-transparent px-2 text-xs";
const NEW_GATEWAY = "__new__";
const STEPS = ["Harness", "Gateway", "Model", "Parameters"] as const;
type Step = 0 | 1 | 2 | 3;

const PARAM_LABEL: Record<ComposerParam, string> = {
  effort: "Effort", maxBudgetUsd: "Budget per run", loopGuardSteps: "Loop guard", permissionMode: "Permission mode", providerOptions: "Provider options",
};

function ProfileHistory({ id, version, updatedAt, updatedBy }: { id: string; version?: number; updatedAt?: string; updatedBy?: string }) {
  const { changes, isLoading } = useEngineHistory({ kind: "profile", id, limit: 20 });
  return (
    <section className="space-y-1.5 border-t pt-3 text-xs" data-testid="composer-history">
      <p className="flex flex-wrap items-center gap-1.5 font-medium">
        <History className="h-3.5 w-3.5 text-muted-foreground" /> History
        {version !== undefined && <Badge variant="outline" className="text-micro font-normal" data-testid="composer-version">v{version}</Badge>}
        {updatedAt && <span className="font-normal text-muted-foreground">last changed {updatedBy ? `by ${updatedBy} ` : ""}{formatDistanceToNow(new Date(updatedAt), { addSuffix: true })}</span>}
      </p>
      {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : changes.length === 0 ? <p className="text-muted-foreground">No changes logged yet.</p> : (
        <ul className="max-h-36 space-y-1 overflow-y-auto">
          {changes.map((c) => (
            <li key={`${c.version}-${c.at}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5" data-testid="composer-history-row">
              <span className="font-mono text-muted-foreground">v{c.version}</span>
              <span>{c.action}</span>
              {c.fields?.length ? <span className="text-muted-foreground">{c.fields.join(", ")}</span> : null}
              <span className="ml-auto text-muted-foreground" title={new Date(c.at).toLocaleString()}>
                {c.by ? `${c.by} · ` : ""}{formatDistanceToNow(new Date(c.at), { addSuffix: true })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function OptionCard({ selected, disabled, onClick, label, children, testId }: {
  selected: boolean; disabled?: boolean; onClick: () => void; label: string; children: React.ReactNode; testId?: string;
}) {
  return (
    <button type="button" onClick={onClick} aria-label={label} aria-pressed={selected} data-testid={testId}
      className={cn("flex h-full w-full flex-col items-stretch justify-start gap-1 rounded-lg border p-2.5 text-left text-xs transition-colors hover:bg-muted/50",
        selected && "border-primary bg-primary/5 ring-1 ring-primary/30", disabled && "opacity-70")}>
      {children}
    </button>
  );
}

export function EngineProfileComposer({
  open, mode, initial, gateways, computers, onClose, onSave, onSaveGateway,
}: {
  open: boolean;
  /** create (also adopting a derived profile: same id) or edit. */
  mode: "create" | "edit";
  initial?: Partial<EngineProfile> & { version?: number; updatedAt?: string; updatedBy?: string };
  gateways: GatewayView[];
  /** The instance's computer ids (preferred computers). */
  computers: string[];
  onClose: () => void;
  onSave: (profile: EngineProfile, create: boolean) => Promise<void>;
  /** Creates the gateway composed inline in step 2 (before the profile is saved). */
  onSaveGateway: (gateway: Omit<ModelGateway, "source">) => Promise<void>;
}) {
  const [form, setForm] = useState<ProfileForm>(() => profileFormFrom(initial));
  const [gwForm, setGwForm] = useState<GatewayForm>(() => gatewayFormFrom());
  const [step, setStep] = useState<Step>(0);
  const [reached, setReached] = useState<Step>(0);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    setForm(profileFormFrom(initial));
    setGwForm(gatewayFormFrom());
    setStep(0);
    setReached(mode === "edit" || initial?.id ? 3 : 0);
    setError(null);
  }, [open, initial, mode]);
  const set = (patch: Partial<ProfileForm>) => { setForm((f) => ({ ...f, ...patch })); setError(null); };
  const setGw = (patch: Partial<GatewayForm>) => { setGwForm((f) => ({ ...f, ...patch })); setError(null); };

  const newGateway = form.gateway === NEW_GATEWAY;
  const inline = useMemo(() => (newGateway ? gatewayFromForm(gwForm) : undefined), [newGateway, gwForm]);
  const gateway: (Partial<ModelGateway> & Pick<ModelGateway, "id" | "kind">) | undefined = newGateway
    ? (inline?.gateway as ModelGateway | undefined)
    : gateways.find((g) => g.id === form.gateway);
  const gatewayId = newGateway ? gwForm.id.trim() : form.gateway;
  const catalog = gatewayModelCatalog(gateway);
  const computerIds = [...new Set([...form.computers, ...computers])];

  /** Why this step cannot be left (null: it can). */
  const problemAt = (s: Step): string | null => {
    if (s === 1) {
      if (newGateway) return inline?.error ?? compositionProblem(form.harness, gateway);
      if (form.gateway && !gateway) return `Gateway "${form.gateway}" does not exist`;
      return compositionProblem(form.harness, gateway);
    }
    if (s === 2) return form.model.trim() ? compositionProblem(form.harness, gateway, form.model) : null;
    if (s === 3) return profileFromForm({ ...form, gateway: gatewayId }, initial).error ?? null;
    return null;
  };
  const problem = problemAt(step);

  const go = (s: Step) => {
    if (s === 3 && !form.id.trim() && mode === "create") set({ id: suggestProfileId(form.harness, gatewayId || undefined, form.model) });
    setStep(s);
    setReached((r) => (s > r ? s : r));
    setError(null);
  };

  const submit = async () => {
    for (const s of [1, 2, 3] as Step[]) {
      const p = problemAt(s);
      if (p) { setStep(s); setError(p); return; }
    }
    const { profile, error: invalid } = profileFromForm({ ...form, gateway: gatewayId }, initial);
    if (!profile) { setError(invalid ?? "Invalid profile"); return; }
    setSaving(true);
    try {
      if (newGateway && inline?.gateway) await onSaveGateway(inline.gateway);
      await onSave(profile, mode === "create");
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const takes = (p: ComposerParam) => harnessTakes(form.harness, p);
  const notTaken = (p: ComposerParam) => (takes(p) ? null : <span className="text-muted-foreground"> · not used by {HARNESS_LABELS[form.harness]}</span>);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-screen overflow-y-auto sm:max-w-2xl" data-testid="engine-profile-dialog">
        <DialogHeader>
          <DialogTitle>{mode === "edit" ? `Edit ${initial?.id}` : initial?.id ? `Adopt ${initial.id}` : "New profile"}</DialogTitle>
          <DialogDescription>A harness, the gateway its model requests go through, a model and parameters. Agents keep their identity, skills, vault and computers.</DialogDescription>
        </DialogHeader>

        <ol className="grid grid-cols-4 gap-1" aria-label="Steps">
          {STEPS.map((label, i) => {
            const s = i as Step;
            const done = s < step || (s <= reached && s !== step && !problemAt(s));
            return (
              <li key={label}>
                <button type="button" disabled={s > reached} onClick={() => go(s)} data-testid={`composer-step-${s + 1}`} aria-current={s === step ? "step" : undefined}
                  className={cn("flex w-full items-center gap-1.5 rounded-md border px-2 py-1.5 text-left text-xs disabled:opacity-50",
                    s === step ? "border-primary bg-primary/5 font-medium" : "text-muted-foreground")}>
                  <span className={cn("flex h-4 w-4 shrink-0 items-center justify-center rounded-pill border text-micro", s === step && "border-primary text-primary", done && "border-success text-success")}>
                    {done ? <Check className="h-2.5 w-2.5" /> : s + 1}
                  </span>
                  <span className="truncate">{label}</span>
                </button>
              </li>
            );
          })}
        </ol>

        <p className="flex flex-wrap items-center gap-1 rounded-md bg-muted/50 px-2 py-1.5 text-xs" data-testid="composer-summary">
          <ProfileLogos inline logos={profileLogos({ harness: form.harness, ...(form.model.trim() ? { model: form.model.trim() } : {}) }, gateway)} className="mr-1" />
          <span className="font-medium">{HARNESS_LABELS[form.harness]}</span>
          <ArrowRight className="h-3 w-3 text-muted-foreground" />
          <span className={cn(!gatewayId && "text-muted-foreground")}>{gatewayId ? (gateway?.label ?? gatewayId) : newGateway ? "new gateway" : form.harness === "polpo" ? "by the model's provider" : "no gateway"}</span>
          <ArrowRight className="h-3 w-3 text-muted-foreground" />
          <span className={cn("font-mono", !form.model.trim() && "font-sans text-muted-foreground")}>{form.model.trim() || "engine's default model"}</span>
          {form.effort && <span className="text-muted-foreground">· {effortLabel(form.effort)}</span>}
        </p>

        <div className="min-h-48 text-xs">
          {step === 0 && (
            <div className="grid gap-2 sm:grid-cols-2" data-testid="composer-harnesses">
              {ENGINE_HARNESSES.map((h) => (
                <OptionCard key={h} selected={form.harness === h} onClick={() => set({ harness: h })} label={`Harness ${HARNESS_LABELS[h]}`}>
                  <span className="flex items-center gap-1.5 font-medium"><EngineLogoGlyph logo={harnessLogo(h)} size="md" decorative />{HARNESS_LABELS[h]}</span>
                  <span className="block text-muted-foreground">{HARNESS_HINTS[h]}</span>
                </OptionCard>
              ))}
            </div>
          )}

          {step === 1 && (
            <div className="space-y-2">
              <div className="grid gap-2 sm:grid-cols-2" data-testid="composer-gateways">
                {form.harness === "polpo" && (
                  <OptionCard selected={!form.gateway} onClick={() => set({ gateway: "" })} label="Gateway none">
                    <span className="font-medium">No gateway</span>
                    <span className="block text-muted-foreground">Routed by the model&apos;s provider (its key from Settings → Providers).</span>
                  </OptionCard>
                )}
                {gateways
                  .map((g) => ({ g, why: compositionProblem(form.harness, g) }))
                  // the gateways this harness can use first
                  .sort((a, b) => Number(!!a.why) - Number(!!b.why))
                  .map(({ g, why }) => {
                  const derived = derivedGatewayLabel(g);
                  return (
                    <OptionCard key={g.id} selected={form.gateway === g.id} disabled={!!why} onClick={() => set({ gateway: g.id })} label={`Gateway ${g.id}`} testId={`composer-gateway-${g.id}`}>
                      <span className="flex flex-wrap items-center gap-1.5">
                        <EngineLogoGlyph logo={gatewayLogo(g)} size="md" decorative />
                        <span className="font-medium">{g.label ?? g.id}</span>
                        <Badge variant="outline" className="text-micro font-normal">{GATEWAY_KIND_LABELS[g.kind] ?? g.kind}</Badge>
                        <Badge variant="outline" className="text-micro font-normal text-muted-foreground">{gatewayBilling(g)}</Badge>
                        {derived && <Badge variant="outline" className="text-micro font-normal text-muted-foreground">{derived}</Badge>}
                      </span>
                      <span className="block font-mono text-muted-foreground">{g.id}</span>
                      {g.credential && (
                        <span className={cn("block", g.credential.status === "missing" ? "text-destructive" : "text-muted-foreground")}>
                          key {g.credential.owner} / {g.credential.service}: {g.credential.status}
                        </span>
                      )}
                      {why
                        ? <span className="flex items-start gap-1 text-destructive" data-testid="composer-gateway-incompatible"><X className="mt-0.5 h-3 w-3 shrink-0" />{why}</span>
                        : <span className="flex items-center gap-1 text-success"><Check className="h-3 w-3" />Works with {HARNESS_LABELS[form.harness]}</span>}
                    </OptionCard>
                  );
                })}
                <OptionCard selected={newGateway} onClick={() => set({ gateway: NEW_GATEWAY })} label="New gateway" testId="composer-gateway-new">
                  <span className="flex items-center gap-1 font-medium"><Plus className="h-3 w-3" /> New gateway</span>
                  <span className="block text-muted-foreground">Create one here: where requests go and the key&apos;s vault entry (never the key).</span>
                </OptionCard>
              </div>
              {newGateway && (
                <div className="space-y-2 rounded-lg border border-dashed p-3" data-testid="composer-new-gateway">
                  <GatewayFields form={gwForm} set={setGw} essentials />
                  <p className="text-muted-foreground">Created when the profile is saved. Budget and rate limits: edit the gateway afterwards (Gateways below).</p>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="space-y-2">
              <label className="block space-y-1"><span className="font-medium">Model</span>
                <Input className="h-8 font-mono" value={form.model} onChange={(e) => set({ model: e.target.value })} list="composer-models"
                  placeholder={form.harness === "polpo" && !gatewayId ? "anthropic:claude-sonnet-4-6" : "the runtime's model id"} aria-label="Model" /></label>
              <datalist id="composer-models">{catalog.map((m) => <option key={m} value={m} />)}</datalist>
              {catalog.length > 0 ? (
                <div className="space-y-1">
                  <p className="text-muted-foreground">From {gateway?.label ?? gatewayId}&apos;s catalog:</p>
                  <div className="flex flex-wrap gap-1.5" data-testid="composer-catalog">
                    {catalog.map((m) => (
                      <button key={m} type="button" onClick={() => set({ model: m })} aria-label={`Model ${m}`} aria-pressed={form.model === m}
                        className={cn("rounded-badge border px-2 py-0.5 font-mono hover:bg-muted/50", form.model === m && "border-primary bg-primary/5")}>{m}</button>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="text-muted-foreground">{gatewayId ? "This gateway lists no models: type the runtime's model id." : "Empty: the engine's default model."}</p>
              )}
            </div>
          )}

          {step === 3 && (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1"><span className="font-medium">Id</span>
                <Input className="h-8 font-mono" value={form.id} disabled={mode === "edit"} onChange={(e) => set({ id: e.target.value })} placeholder="nina-sol" aria-label="Profile id" /></label>
              <label className="space-y-1"><span className="font-medium">Label</span>
                <Input className="h-8" value={form.label} onChange={(e) => set({ label: e.target.value })} placeholder="GPT-6.2 Sol (ChatGPT plan)" aria-label="Profile label" /></label>
              <label className="space-y-1"><span className="font-medium">{PARAM_LABEL.effort}</span>{notTaken("effort")}
                <select className={selectClass} value={form.effort} onChange={(e) => set({ effort: e.target.value })} aria-label="Effort">
                  <option value="">Engine default</option>
                  {ENGINE_EFFORTS.map((e) => <option key={e} value={e}>{effortLabel(e)}</option>)}
                </select></label>
              <label className="space-y-1"><span className="font-medium">Budget per run (USD)</span>{notTaken("maxBudgetUsd")}
                <Input className="h-8" inputMode="decimal" value={form.maxBudgetUsd} disabled={!takes("maxBudgetUsd") && !form.maxBudgetUsd} onChange={(e) => set({ maxBudgetUsd: e.target.value })} placeholder="none" aria-label="Budget per run" /></label>
              <label className="space-y-1"><span className="font-medium">Loop guard (steps)</span>{notTaken("loopGuardSteps")}
                <Input className="h-8" inputMode="numeric" value={form.loopGuardSteps} disabled={!takes("loopGuardSteps") && !form.loopGuardSteps} onChange={(e) => set({ loopGuardSteps: e.target.value })} placeholder="engine default" aria-label="Loop guard steps" /></label>
              <label className="space-y-1"><span className="font-medium">Permission mode</span>{notTaken("permissionMode")}
                <Input className="h-8 font-mono" value={form.permissionMode} disabled={!takes("permissionMode") && !form.permissionMode} onChange={(e) => set({ permissionMode: e.target.value })} placeholder="allow-all" aria-label="Permission mode" /></label>
              <label className="space-y-1 sm:col-span-2"><span className="font-medium">Provider options (JSON)</span>{notTaken("providerOptions")}
                <Textarea className="min-h-16 font-mono text-xs" value={form.providerOptions} disabled={!takes("providerOptions") && !form.providerOptions} onChange={(e) => set({ providerOptions: e.target.value })}
                  placeholder={'{ "temperature": 0.4 }'} aria-label="Provider options" />
                <span className="text-muted-foreground">The model&apos;s AI SDK providerOptions: plain JSON, no secrets.</span></label>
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
          )}
        </div>

        {(error ?? problem) && (
          <p className="flex items-start gap-1 text-xs text-destructive" role="alert" data-testid="composer-problem">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{error ?? problem}
          </p>
        )}

        {mode === "edit" && initial?.id && <ProfileHistory id={initial.id} version={initial.version} updatedAt={initial.updatedAt} updatedBy={initial.updatedBy} />}

        <DialogFooter className="gap-2">
          <Button variant="outline" size="sm" onClick={step === 0 ? onClose : () => go((step - 1) as Step)} disabled={saving} data-testid="composer-back">
            {step === 0 ? "Cancel" : <><ChevronLeft className="h-3.5 w-3.5" /> Back</>}
          </Button>
          {step < 3 && (
            <Button size="sm" variant={mode === "edit" ? "outline" : "default"} onClick={() => go((step + 1) as Step)} disabled={!!problem || saving} data-testid="composer-next">
              Next <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          )}
          {(step === 3 || mode === "edit") && (
            <Button size="sm" onClick={() => void submit()} disabled={saving} data-testid="engine-profile-save">
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Save profile
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

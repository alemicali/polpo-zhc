/**
 * A computer image's draft: name, what it is for, and the layers it adds to the Polpo runner —
 * apt, pip and global npm packages and extra shell steps (as root, as the user) — each row with
 * why it is in the image. Save keeps it in the draft; Publish turns it into a version.
 */
import { useEffect, useState } from "react";
import { Loader2, Plus, Save, Trash2, Upload } from "lucide-react";
import type { ComputerImageLayer, ComputerImageSpec } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { LAYER_LABELS, PACKAGE_PLACEHOLDERS, RUNNER_BASE_NOTE, recipeInput, sameRecipe, validateRecipe, type RecipeForm } from "@/lib/computer-images";

const clone = (s: ComputerImageSpec): RecipeForm => JSON.parse(JSON.stringify(s)) as RecipeForm;

export function ComputerImageRecipeEditor({ draft, hasChanges, onSave, onPublish }: {
  draft: ComputerImageSpec;
  /** The saved draft differs from production (Publish is offered). */
  hasChanges: boolean;
  onSave: (spec: ComputerImageSpec) => Promise<void>;
  onPublish: () => void;
}) {
  const [form, setForm] = useState<RecipeForm>(() => clone(draft));
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  // a draft saved elsewhere (another tab, Polpo, MCP) replaces an unchanged editor
  const draftKey = JSON.stringify(draft);
  useEffect(() => { setForm(clone(draft)); setShowErrors(false); }, [draftKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const errors = validateRecipe(form);
  const visible = showErrors ? errors : {};
  const dirty = !sameRecipe(form, draft);

  const save = async () => {
    if (Object.keys(errors).length) { setShowErrors(true); return; }
    setSaving(true);
    try { await onSave(recipeInput(form)); } finally { setSaving(false); }
  };

  const setRow = (layer: ComputerImageLayer, i: number, key: string, value: string) => setForm((f) => {
    const list = [...(f[layer] as unknown as Array<Record<string, string>>)];
    list[i] = { ...list[i]!, [key]: value };
    return { ...f, [layer]: list } as RecipeForm;
  });
  const addRow = (layer: ComputerImageLayer) => setForm((f) => ({ ...f, [layer]: [...f[layer], layer === "rootSteps" || layer === "userSteps" ? { run: "", why: "" } : { name: "", why: "" }] }) as RecipeForm);
  const removeRow = (layer: ComputerImageLayer, i: number) => setForm((f) => ({ ...f, [layer]: f[layer].filter((_, j) => j !== i) }) as RecipeForm);

  const err = (key: string) => visible[key] ? <span className="block text-caption text-destructive">{visible[key]}</span> : null;

  return (
    <div className="space-y-4" data-testid="image-recipe">
      <section className="space-y-3 rounded-lg border border-border/40 bg-card/80 p-4">
        <label className="block space-y-1">
          <span className="text-xs font-medium">Name</span>
          <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Image name" aria-invalid={!!visible.name} />
          {err("name")}
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium">What it is for</span>
          <Textarea rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} aria-label="What the image is for" aria-invalid={!!visible.description}
            placeholder="Data analysis: Python with pandas and DuckDB preinstalled" />
          {err("description")}
        </label>
        <p className="text-caption text-muted-foreground">{RUNNER_BASE_NOTE}</p>
      </section>

      {(["apt", "pip", "npm"] as const).map((layer) => (
        <section key={layer} className="rounded-lg border border-border/40 bg-card/80" data-layer={layer}>
          <header className="flex items-center gap-2 border-b border-border/40 px-4 py-2">
            <span className="min-w-0 flex-1 text-xs font-medium">{LAYER_LABELS[layer]} <span className="text-muted-foreground">({form[layer].length})</span></span>
            <Button variant="ghost" size="sm" className="h-7" onClick={() => addRow(layer)} aria-label={`Add to ${LAYER_LABELS[layer]}`}><Plus className="h-3.5 w-3.5" /> Add</Button>
          </header>
          {form[layer].length === 0 ? <p className="px-4 py-3 text-caption text-muted-foreground">None.</p> : (
            <ul className="divide-y divide-border/40">
              {form[layer].map((p, i) => (
                <li key={i} className="grid gap-2 px-4 py-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto]" data-row={`${layer}.${i}`}>
                  <div>
                    <Input className="h-8 font-mono text-xs" value={p.name} placeholder={PACKAGE_PLACEHOLDERS[layer]} onChange={(e) => setRow(layer, i, "name", e.target.value)}
                      aria-label={`${layer} package ${i + 1}`} aria-invalid={!!visible[`${layer}.${i}.name`]} />
                    {err(`${layer}.${i}.name`)}
                  </div>
                  <div>
                    <Input className="h-8 text-xs" value={p.why} placeholder="Why it is in the image" onChange={(e) => setRow(layer, i, "why", e.target.value)}
                      aria-label={`Why ${p.name || `${layer} package ${i + 1}`}`} aria-invalid={!!visible[`${layer}.${i}.why`]} />
                    {err(`${layer}.${i}.why`)}
                  </div>
                  <Button variant="ghost" size="sm" className="h-8" onClick={() => removeRow(layer, i)} aria-label={`Remove ${p.name || `${layer} package ${i + 1}`}`}><Trash2 className="h-3.5 w-3.5" /></Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}

      {(["rootSteps", "userSteps"] as const).map((layer) => (
        <section key={layer} className="rounded-lg border border-border/40 bg-card/80" data-layer={layer}>
          <header className="flex items-center gap-2 border-b border-border/40 px-4 py-2">
            <span className="min-w-0 flex-1 text-xs font-medium">{LAYER_LABELS[layer]} <span className="text-muted-foreground">({form[layer].length})</span></span>
            <Button variant="ghost" size="sm" className="h-7" onClick={() => addRow(layer)} aria-label={`Add to ${LAYER_LABELS[layer]}`}><Plus className="h-3.5 w-3.5" /> Add</Button>
          </header>
          {form[layer].length === 0 ? <p className="px-4 py-3 text-caption text-muted-foreground">None.</p> : (
            <ul className="divide-y divide-border/40">
              {form[layer].map((s, i) => (
                <li key={i} className="grid gap-2 px-4 py-2 sm:grid-cols-[minmax(0,1fr)_auto]" data-row={`${layer}.${i}`}>
                  <div className="space-y-2">
                    <Textarea rows={2} className="font-mono text-xs" value={s.run} placeholder="curl -fsSL https://… | sh" onChange={(e) => setRow(layer, i, "run", e.target.value)}
                      aria-label={`${LAYER_LABELS[layer]} ${i + 1}`} aria-invalid={!!visible[`${layer}.${i}.run`]} />
                    {err(`${layer}.${i}.run`)}
                    <Input className="h-8 text-xs" value={s.why} placeholder="Why it is in the image" onChange={(e) => setRow(layer, i, "why", e.target.value)}
                      aria-label={`Why ${LAYER_LABELS[layer].toLowerCase()} ${i + 1}`} aria-invalid={!!visible[`${layer}.${i}.why`]} />
                    {err(`${layer}.${i}.why`)}
                  </div>
                  <Button variant="ghost" size="sm" className="h-8" onClick={() => removeRow(layer, i)} aria-label={`Remove ${LAYER_LABELS[layer].toLowerCase()} ${i + 1}`}><Trash2 className="h-3.5 w-3.5" /></Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {dirty && <span className="mr-auto text-caption text-warning">Unsaved changes</span>}
        <Button variant="outline" onClick={() => setForm(clone(draft))} disabled={!dirty || saving}>Reset</Button>
        <Button variant="outline" onClick={() => void save()} disabled={!dirty || saving} data-testid="save-draft">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save draft
        </Button>
        <Button onClick={onPublish} disabled={dirty || !hasChanges} title={dirty ? "Save the draft first" : !hasChanges ? "The draft equals production" : undefined} data-testid="open-publish">
          <Upload className="h-4 w-4" /> Publish…
        </Button>
      </div>
    </div>
  );
}

/**
 * Settings → Media: the image model the media primitive uses (a gateway with images — Vercel AI
 * Gateway — and its model, e.g. openai/gpt-image-2), an optional fallback model, where the gateway's
 * key is (a vault entry chosen with the picker, else the gateway's env var, AI_GATEWAY_API_KEY),
 * the images a request may ask for, the media log's retention. Never shows a key.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, CheckCircle2, Loader2, Plus, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { usePolpo } from "@polpo-ai/react";
import type { MediaStatus } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { VaultRefPicker } from "@/components/vault/vault-ref-picker";
import { GRADIO_IMAGE_GATEWAY, isGradioGateway, mediaFormFrom, mediaPatchFrom, type MediaForm } from "@/lib/media";

const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";

export function MediaSection() {
  const { client } = usePolpo();
  const [status, setStatus] = useState<MediaStatus | null>(null);
  const [form, setForm] = useState<MediaForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      const [config, s] = await Promise.all([client.getConfig(), client.getMediaStatus()]);
      setStatus(s);
      setForm(mediaFormFrom(config.settings.imageModel, config.settings.media, config.settings.visionModel));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- load once
  useEffect(() => { void load(); }, [client]);

  if (error) return <p className="text-sm text-destructive" role="alert">{error}</p>;
  if (!form || !status) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;
  const set = (patch: Partial<MediaForm>) => setForm({ ...form, ...patch });
  // the saved Gradio apps come with the status; ones added in the form are offered too
  const gradioOptions: MediaStatus["gateways"] = Object.entries(form.gradio).map(([id, b]) => ({ id: `${GRADIO_IMAGE_GATEWAY}:${id}`, label: b.label ? `${b.label} (Gradio, experimental)` : `Gradio app: ${id} (experimental)`, envVar: "", experimental: true }));
  const gateways = [...status.gateways.filter((g) => !isGradioGateway(g.id)), ...gradioOptions];
  const gateway = gateways.find((g) => g.id === form.gateway) ?? gateways[0];
  const gradio = isGradioGateway(form.gateway);
  const keyless = !!gateway?.keyless || gradio;
  const setGradio = (id: string, patch: Record<string, unknown> | null) => {
    const next = { ...form.gradio };
    if (patch === null) delete next[id];
    else next[id] = Object.fromEntries(Object.entries({ ...next[id], ...patch }).filter(([, v]) => v !== "" && v !== undefined && v !== null));
    set({ gradio: next, ...(patch === null && form.gateway === `${GRADIO_IMAGE_GATEWAY}:${id}` ? { gateway: "vercel-ai-gateway" } : {}) });
  };

  return (
    <div className="space-y-6" data-testid="media-settings">
      <section className="space-y-3">
        <div>
          <h2 className="text-h3 font-heading">Image model</h2>
          <p className="text-caption text-muted-foreground">
            Image generation and editing go through a gateway: agents (image_generate, image_edit), missions and playbooks (image nodes), MCP and Polpo&apos;s chat use it.
            Every image is kept with its prompt, model and cost. <Link className="underline" to="/media">Try it</Link>.
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1"><span className="text-xs font-medium">Gateway</span>
            <select className={`${selectClass} w-full`} value={form.gateway} onChange={(e) => set({ gateway: e.target.value })} aria-label="Gateway">
              {gateways.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
            </select></label>
          {!gradio && <label className="space-y-1"><span className="text-xs font-medium">Model</span>
            <Input className="h-8 font-mono" value={form.model} onChange={(e) => set({ model: e.target.value })} placeholder={keyless ? "gpt-image" : "openai/gpt-image-2"} aria-label="Image model" /></label>}
          <label className="space-y-1"><span className="text-xs font-medium">Fallback model (optional)</span>
            <Input className="h-8 font-mono" value={form.fallbackModel} onChange={(e) => set({ fallbackModel: e.target.value })}
              placeholder={keyless ? `openai/gpt-image-2 (on Vercel AI Gateway, when ${gradio ? "the app" : "Codex"} fails)` : "bfl/flux-2-pro (tried once when the model fails)"} aria-label="Fallback model" /></label>
          <label className="space-y-1"><span className="text-xs font-medium">Images per request (at most)</span>
            <Input className="h-8" value={form.maxImages} onChange={(e) => set({ maxImages: e.target.value })} placeholder="4" aria-label="Images per request" inputMode="numeric" /></label>
          {!keyless && <><div className="space-y-1">
            <span className="text-xs font-medium">Key (vault entry)</span>
            <VaultRefPicker value={form.credentialRef} onChange={(v) => set({ credentialRef: v })} requiredKeys={["apiKey"]} aria-label="Gateway key vault entry"
              placeholder={gateway ? `Choose a vault entry (else ${gateway.envVar})` : "Choose a vault entry"} />
          </div>
          <label className="space-y-1"><span className="text-xs font-medium">Field in the entry</span>
            <Input className="h-8 font-mono" value={form.credentialField} disabled={!form.credentialRef} onChange={(e) => set({ credentialField: e.target.value })} placeholder="apiKey, key or token" aria-label="Vault field" /></label></>}
        </div>
        {gateway?.experimental && gradio && (
          <p className="flex items-start gap-1.5 text-caption text-warning" data-testid="media-experimental-gradio">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>Experimental: each image is a job on the Gradio app below (one image per job, with its queue), not billed per image (0 USD in the log).
              The token goes only to the app&apos;s own host. A fallback model is used when it fails.</span>
          </p>
        )}
        {gateway?.experimental && !gradio && (
          <p className="flex items-start gap-1.5 text-caption text-warning" data-testid="media-experimental">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>Experimental: each image is a Codex CLI turn on this server, with the ChatGPT account it is logged in with (codex login).
              It counts against the plan&apos;s usage limits, not billed per image (0 USD in the log). Slower than a gateway; a fallback model is used when it fails.</span>
          </p>
        )}
        <p className="flex items-start gap-1.5 text-caption" data-testid="media-key-status">
          {!status.configured ? <span className="text-muted-foreground">No image model is configured{status.error ? `: ${status.error}` : "."}</span>
            : status.key?.ok ? <><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" /><span>{status.model} · {status.key.source === "subscription" ? "" : "key from "}{status.key.detail}</span></>
            : <><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" /><span className="text-warning">{status.key?.detail ?? status.error}</span></>}
        </p>
      </section>

      <section className="space-y-3 border-t pt-4" data-testid="media-gradio">
        <div>
          <h2 className="text-h3 font-heading">Gradio apps (experimental)</h2>
          <p className="text-caption text-muted-foreground">
            Image models on your own GPU served by a Gradio app (e.g. a ComfyUI workflow). The vault entry holds the token and, when the address changes
            with the machine, a <span className="font-mono">baseUrl</span> field. Choose one as the gateway above.
          </p>
        </div>
        {Object.entries(form.gradio).map(([id, b]) => (
          <div key={id} className="grid gap-3 rounded-md border p-3 sm:grid-cols-2" data-testid={`gradio-${id}`}>
            <div className="flex items-center justify-between sm:col-span-2">
              <span className="font-mono text-xs">{GRADIO_IMAGE_GATEWAY}:{id}</span>
              <Button size="sm" variant="ghost" aria-label={`Remove ${id}`} onClick={() => setGradio(id, null)}><Trash2 className="h-3.5 w-3.5" /></Button>
            </div>
            <label className="space-y-1"><span className="text-xs font-medium">Name</span>
              <Input className="h-8" value={b.label ?? ""} onChange={(e) => setGradio(id, { label: e.target.value })} placeholder="Rapid 19" aria-label={`${id} name`} /></label>
            <label className="space-y-1"><span className="text-xs font-medium">Base URL (else the entry&apos;s baseUrl)</span>
              <Input className="h-8 font-mono" value={b.baseUrl ?? ""} onChange={(e) => setGradio(id, { baseUrl: e.target.value })} placeholder="https://7860-….daytonaproxy01.net" aria-label={`${id} base URL`} /></label>
            <div className="space-y-1"><span className="text-xs font-medium">Token (vault entry)</span>
              <VaultRefPicker value={b.credentialRef ?? null} onChange={(v) => setGradio(id, { credentialRef: v ?? undefined })} requiredKeys={["apiToken"]} aria-label={`${id} vault entry`} placeholder="Choose a vault entry" /></div>
            <label className="space-y-1"><span className="text-xs font-medium">Token header</span>
              <Input className="h-8 font-mono" value={b.tokenHeader ?? ""} onChange={(e) => setGradio(id, { tokenHeader: e.target.value })} placeholder="x-daytona-preview-token" aria-label={`${id} token header`} /></label>
          </div>
        ))}
        <form className="flex items-end gap-2" onSubmit={(e) => {
          e.preventDefault();
          const input = (e.currentTarget.elements.namedItem("gradio-id") as HTMLInputElement);
          const id = input.value.trim().toLowerCase();
          if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || form.gradio[id]) { toast.error("Use a new id: lowercase letters, digits, . _ -"); return; }
          setGradio(id, { profile: "rapid-aio" });
          input.value = "";
        }}>
          <label className="space-y-1"><span className="text-xs font-medium">New app id</span>
            <Input name="gradio-id" className="h-8 w-48 font-mono" placeholder="rapid-v19" aria-label="New Gradio app id" /></label>
          <Button size="sm" variant="outline" type="submit"><Plus className="h-3.5 w-3.5" /> Add</Button>
        </form>
      </section>

      <section className="space-y-3 border-t pt-4">
        <div>
          <h2 className="text-h3 font-heading">Vision model</h2>
          <p className="text-caption text-muted-foreground">
            Image analysis (image_analyze) is a chat turn with the image. It uses the agent&apos;s own model when that model sees images.
            Otherwise it uses this model, for example with harness agents (OpenCode, Claude Code, Codex) or text-only models.
            Leave it empty to use the first connected provider with a vision model. Bedrock always uses a global.* profile.
          </p>
        </div>
        <label className="block max-w-xl space-y-1"><span className="text-xs font-medium">Model (provider:model)</span>
          <Input className="h-8 font-mono" value={form.visionModel} onChange={(e) => set({ visionModel: e.target.value })}
            placeholder="amazon-bedrock:global.anthropic.claude-sonnet-5-5" aria-label="Vision model" data-testid="vision-model" /></label>
      </section>

      <section className="space-y-3 border-t pt-4">
        <h2 className="text-h3 font-heading">Media log</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1"><span className="text-xs font-medium">Requests kept (with their images)</span>
            <Input className="h-8" value={form.retention} onChange={(e) => set({ retention: e.target.value })} placeholder="1000" aria-label="Requests kept" inputMode="numeric" /></label>
          <label className="space-y-1"><span className="text-xs font-medium">Days kept (0: no limit)</span>
            <Input className="h-8" value={form.retentionDays} onChange={(e) => set({ retentionDays: e.target.value })} placeholder="90" aria-label="Days kept" inputMode="numeric" /></label>
        </div>
        <p className="text-caption text-muted-foreground">Copies an agent saved in its own workspace are not removed.</p>
      </section>

      <Button size="sm" disabled={saving} onClick={() => {
        setSaving(true);
        void client.updateSettings(mediaPatchFrom(form))
          .then(async () => { toast.success("Media settings saved"); await load(); }, (e: Error) => toast.error(e.message))
          .finally(() => setSaving(false));
      }}>{saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Save</Button>
    </div>
  );
}

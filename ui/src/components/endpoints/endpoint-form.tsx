/**
 * An agent endpoint's definition (the create dialog and the Settings tab): the agent and its
 * version, the mode, instructions, input / output JSON Schemas, the tools a user may reach (turn
 * mode: only user-safe ones and connectors' tools), connectors and machine (task mode), limits and
 * the browser origins allowed to call with a user token, and how it can be called (runs, OpenAI
 * compatible, voice through ElevenLabs, with the voice's settings), and its engine: the agent's by
 * default, or its own over it (the "endpoint" level of the engine cascade: profile, harness,
 * gateway, model, effort, other params).
 */
import { useMemo } from "react";
import { AlertTriangle } from "lucide-react";
import { useAgents, useAgentVersions, useConnectors, useEngines, connectorLabel } from "@polpo-ai/react";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { parseJson } from "@/lib/triggers";
import { LIMIT_FIELDS, MODES, PROTOCOLS, connectorTools, toolsFor, type EndpointFormState } from "@/lib/endpoints";
import { cn } from "@/lib/utils";
import { HARNESS_LABELS, profileSummary } from "@/lib/engines";
import { effortsFor } from "@/lib/agent-engine-summary";

const NONE = "__none__";
const PRODUCTION = "__production__";
const NO_EFFORT = "__agent__";

export function Field({ label, hint, children, className }: { label: string; hint?: string; children: React.ReactNode; className?: string }) {
  return (
    <label className={cn("block space-y-1", className)}>
      <span className="text-xs font-medium">{label}</span>
      {children}
      {hint && <span className="block text-caption text-muted-foreground">{hint}</span>}
    </label>
  );
}

function FormSection({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3 border-b pb-5 last:border-b-0">
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        {description && <p className="text-caption text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  );
}

function SchemaEditor({ label, hint, value, onChange }: { label: string; hint: string; value: string; onChange: (v: string) => void }) {
  const parsed = parseJson(value);
  const notObject = parsed.ok && parsed.value !== undefined && (typeof parsed.value !== "object" || parsed.value === null || Array.isArray(parsed.value));
  return (
    <Field label={label} hint={hint}>
      <Textarea rows={6} className="font-mono text-caption" value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}
        placeholder='{ "type": "object", "properties": { … } }' spellCheck={false} />
      {!parsed.ok && <span className="block text-caption text-destructive" data-testid={`${label}-error`}>{parsed.error}</span>}
      {notObject && <span className="block text-caption text-destructive">A JSON Schema is an object</span>}
    </Field>
  );
}

export function EndpointForm({ form, onChange, errors }: { form: EndpointFormState; onChange: (f: EndpointFormState) => void; errors?: string[] }) {
  const { agents } = useAgents();
  const { connectors } = useConnectors(form.agent ? { agent: form.agent } : {});
  const { data: versions } = useAgentVersions(form.agent || undefined);
  const set = <K extends keyof EndpointFormState>(k: K, v: EndpointFormState[K]) => onChange({ ...form, [k]: v });
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...new Set([...list, id])] : list.filter((x) => x !== id));
  const versionItems = useMemo(() => (versions?.versions ?? []).map((v) => v.version), [versions]);
  const { engines } = useEngines();
  const eng = form.engine;
  const setEngine = (patch: Partial<EndpointFormState["engine"]>) => set("engine", { ...eng, ...patch });
  const profiles = engines?.profiles ?? [];
  const gateways = engines?.gateways ?? [];
  const chosenProfile = profiles.find((p) => p.id === eng.profile);
  const harnessOptions = form.mode === "turn" ? (["polpo"] as const) : [];
  const efforts = effortsFor(eng.harness || chosenProfile?.harness || "polpo");

  return (
    <div className="space-y-5" data-testid="endpoint-form">
      <FormSection title="Endpoint">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name"><Input className="h-8" value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Support assistant" aria-label="Name" /></Field>
          <Field label="Mode">
            <Select value={form.mode} onValueChange={(v) => set("mode", v as EndpointFormState["mode"])}>
              <SelectTrigger className="h-8" aria-label="Mode"><SelectValue /></SelectTrigger>
              <SelectContent>{MODES.map((m) => <SelectItem key={m.id} value={m.id} >{m.label}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
        </div>
        <p className="text-caption text-muted-foreground">{MODES.find((m) => m.id === form.mode)?.hint}</p>
        <Field label="Description"><Textarea rows={2} value={form.description} onChange={(e) => set("description", e.target.value)} aria-label="Description" /></Field>
      </FormSection>

      <FormSection title="Protocols" description="How apps can call it: one or more. OpenAI compatible and Voice work in turn mode.">
        <div className="space-y-2" data-testid="endpoint-protocols">
          {PROTOCOLS.map((p) => {
            const off = form.mode === "task" && p.id !== "runs";
            return (
              <label key={p.id} className={cn("flex items-start gap-2 text-xs", off && "opacity-50")}>
                <Checkbox className="mt-0.5" checked={form.protocols.includes(p.id)} disabled={off} aria-label={`Protocol ${p.id}`}
                  onCheckedChange={(v) => {
                    let next = toggle(form.protocols, p.id, v === true) as EndpointFormState["protocols"];
                    // voice speaks through the OpenAI address: turning it on turns that on, turning that off turns voice off
                    if (p.id === "voice" && v === true) next = toggle(next, "openai", true) as EndpointFormState["protocols"];
                    if (p.id === "openai" && v !== true) next = next.filter((x) => x !== "voice");
                    set("protocols", next);
                  }} />
                <span><span className="font-medium">{p.label}</span> <span className="block text-caption text-muted-foreground">{p.hint}</span></span>
              </label>
            );
          })}
        </div>
        {form.protocols.includes("voice") && (
          <div className="space-y-3 rounded-md border p-3" data-testid="voice-fields">
            <p className="text-caption text-muted-foreground">
              The ElevenLabs key comes from the agent's vault (service <code>elevenlabs</code>, field <code>key</code>) or ELEVENLABS_API_KEY; ElevenLabs reaches the endpoint at this instance's public address.
            </p>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Language" hint="ISO 639-1"><Input className="h-8" value={form.voice.language} onChange={(e) => set("voice", { ...form.voice, language: e.target.value })} aria-label="Voice language" placeholder="it" /></Field>
              <Field label="Voice id" hint="Empty: ElevenLabs' default"><Input className="h-8 font-mono text-caption" value={form.voice.voiceId} onChange={(e) => set("voice", { ...form.voice, voiceId: e.target.value })} aria-label="Voice id" /></Field>
              <Field label="Longest call (min)"><Input className="h-8" inputMode="numeric" value={form.voice.maxDurationMinutes} onChange={(e) => set("voice", { ...form.voice, maxDurationMinutes: e.target.value.replace(/\D/g, "") })} aria-label="Longest call" /></Field>
            </div>
            <Field label="First message" hint="Said when the call starts. Empty: it waits for the user.">
              <Input className="h-8" value={form.voice.firstMessage} onChange={(e) => set("voice", { ...form.voice, firstMessage: e.target.value })} aria-label="First message" placeholder="Ciao! Come posso aiutarti?" />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="While it works" hint="Said at once when the agent uses a tool before answering.">
                <Input className="h-8" value={form.voice.toolFiller} onChange={(e) => set("voice", { ...form.voice, toolFiller: e.target.value })} aria-label="Tool filler" placeholder="Un attimo, controllo." />
              </Field>
              <Field label="TTS model" hint="Empty: ElevenLabs' default"><Input className="h-8 font-mono text-caption" value={form.voice.ttsModel} onChange={(e) => set("voice", { ...form.voice, ttsModel: e.target.value })} aria-label="TTS model" placeholder="eleven_flash_v2_5" /></Field>
            </div>
          </div>
        )}
      </FormSection>

      <FormSection title="Agent" description="The agent that answers. A published version pins what callers get; production follows each deploy.">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Agent">
            <Select value={form.agent} onValueChange={(v) => onChange({ ...form, agent: v, agentVersion: "", connectors: [], tools: form.tools.filter((t) => !t.startsWith("mcp__")) })}>
              <SelectTrigger className="h-8" aria-label="Agent"><SelectValue placeholder="Pick an agent" /></SelectTrigger>
              <SelectContent>{agents.map((a) => <SelectItem key={a.name} value={a.name}>{a.name}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
          <Field label="Version">
            <Select value={form.agentVersion || PRODUCTION} onValueChange={(v) => set("agentVersion", v === PRODUCTION ? "" : v)} disabled={!form.agent}>
              <SelectTrigger className="h-8" aria-label="Agent version"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={PRODUCTION}>Production{versions?.state.production ? ` (now v${versions.state.production})` : ""}, at each run</SelectItem>
                {form.agentVersion && !versionItems.includes(form.agentVersion) && <SelectItem value={form.agentVersion}>v{form.agentVersion}</SelectItem>}
                {versionItems.map((v) => <SelectItem key={v} value={v}>v{v}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
        </div>
        <Field label="Instructions" hint="What the agent is told for this endpoint, before the caller's message and input.">
          <Textarea rows={4} value={form.instructions} onChange={(e) => set("instructions", e.target.value)} aria-label="Instructions" />
        </Field>
      </FormSection>

      <FormSection title="Engine" description="What the agent thinks with on this endpoint. By default the agent's own engine; set one here to override it for this endpoint only (it sits over the agent's in the engine cascade, like a mission's). Turn mode runs on Polpo's engine.">
        <div className="space-y-3" data-testid="endpoint-engine">
          <Field label="Engine">
            <Select value={eng.own ? "own" : "agent"} onValueChange={(v) => setEngine({ own: v === "own" })}>
              <SelectTrigger className="h-8" aria-label="Engine"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="agent">The agent&apos;s engine</SelectItem>
                <SelectItem value="own">Its own (over the agent&apos;s)</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {eng.own && (
            <div className="space-y-3 rounded-md border p-3" data-testid="endpoint-engine-fields">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Profile" hint="Empty: keep the agent's, change only what is set below.">
                  <Select value={eng.profile || NONE} onValueChange={(v) => setEngine({ profile: v === NONE ? "" : v })}>
                    <SelectTrigger className="h-8" aria-label="Engine profile"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>None</SelectItem>
                      {eng.profile && !chosenProfile && <SelectItem value={eng.profile}>{eng.profile} (unknown)</SelectItem>}
                      {profiles.map((p) => <SelectItem key={p.id} value={p.id}>{p.label ?? p.id} · {profileSummary(p, gateways)}{p.enabled === false ? " (disabled)" : ""}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label="Model" hint={'The engine\'s model id: "provider:model" on Polpo\'s engine. Empty: the profile\'s or the agent\'s.'}>
                  <Input className="h-8 font-mono text-caption" value={eng.model} onChange={(e) => setEngine({ model: e.target.value })} aria-label="Engine model" placeholder="openai-codex:gpt-6.2-sol" />
                </Field>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Effort" hint="Empty: as the profile or the agent.">
                  <Select value={eng.effort || NONE} onValueChange={(v) => setEngine({ effort: v === NONE ? "" : v })}>
                    <SelectTrigger className="h-8" aria-label="Engine effort"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>As before</SelectItem>
                      {efforts.map((x) => <SelectItem key={x} value={x}>{x}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </Field>
                {form.mode === "turn" ? (
                  <>
                    <Field label="Harness" hint="Turn mode: Polpo's engine.">
                      <Select value={eng.harness || NONE} onValueChange={(v) => setEngine({ harness: v === NONE ? "" : v })}>
                        <SelectTrigger className="h-8" aria-label="Engine harness"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>As before</SelectItem>
                          {harnessOptions.map((h) => <SelectItem key={h} value={h}>{HARNESS_LABELS[h]}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field label="Gateway" hint="Empty: by the model's provider.">
                      <Select value={eng.gateway || NONE} onValueChange={(v) => setEngine({ gateway: v === NONE ? "" : v })}>
                        <SelectTrigger className="h-8" aria-label="Engine gateway"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>As before</SelectItem>
                          {eng.gateway && !gateways.some((g) => g.id === eng.gateway) && <SelectItem value={eng.gateway}>{eng.gateway} (unknown)</SelectItem>}
                          {gateways.map((g) => <SelectItem key={g.id} value={g.id}>{g.label ?? g.id}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </Field>
                  </>
                ) : null}
              </div>
              {form.mode === "turn" && (
                <Field label="Other params" hint="Optional engine params as JSON (effort aside), e.g. { &quot;maxTurns&quot;: 20 }.">
                  <Textarea rows={2} className="font-mono text-caption" value={eng.params} onChange={(e) => setEngine({ params: e.target.value })} aria-label="Engine params" spellCheck={false} />
                </Field>
              )}
            </div>
          )}
        </div>
      </FormSection>

      <FormSection title="Contract" description="JSON Schemas: callers' input that does not match is refused (400); with an output schema the agent answers JSON that matches, in the run's output.">
        <SchemaEditor label="Input schema" hint="Optional: what POST /runs takes in `input`." value={form.inputSchema} onChange={(v) => set("inputSchema", v)} />
        <SchemaEditor label="Output schema" hint="Optional: the shape of the run's `output`." value={form.outputSchema} onChange={(v) => set("outputSchema", v)} />
      </FormSection>

      <FormSection title="Tools" description={form.mode === "turn"
        ? "Only tools that are safe for an app's users: they reach nothing of this instance. Memory tools work on the user's own memory; http_fetch reaches the public internet only. Files, shell, browser, messaging, other agents and the vault are never available here."
        : "Only tools that are safe for an app's users. Files and shell work inside the run's own fresh machine (nothing of this server, no vault, no tailnet); http_fetch reaches the public internet only. The user's memory is in the run's prompt."}>
        <div className="grid gap-2 sm:grid-cols-2" data-testid="endpoint-tools">
          {toolsFor(form.mode).map((t) => (
            <label key={t.id} className="flex items-center gap-2 text-xs">
              <Checkbox checked={form.tools.includes(t.id)} onCheckedChange={(v) => set("tools", toggle(form.tools, t.id, v === true))} aria-label={t.id} />
              <code className="text-caption">{t.id}</code><span className="text-muted-foreground">{t.label}</span>
            </label>
          ))}
        </div>
        {connectors.length > 0 && (
          <div className="space-y-1.5">
            <span className="text-xs font-medium">Connectors</span>
            <p className="flex items-start gap-1.5 text-caption text-warning" data-testid="connector-warning">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
              A connector uses the agent's own account: what it can read reaches the app's users. Give one only if every user may see that data.
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {connectors.map((c) => (
                <label key={c.id} className="flex items-center gap-2 text-xs">
                  <Checkbox checked={form.tools.includes(connectorTools(c.id))} onCheckedChange={(v) => set("tools", toggle(form.tools, connectorTools(c.id), v === true))} aria-label={`Connector ${c.id}`} />
                  {connectorLabel(c)} <code className="text-caption text-muted-foreground">{connectorTools(c.id)}</code>
                </label>
              ))}
            </div>
          </div>
        )}
        <Field label="Other tools" hint="One per line: one connector tool (mcp__<connector>__<tool>). Patterns such as search_* or mcp__* are refused.">
          <Textarea rows={2} className="font-mono text-caption" value={form.extraTools} onChange={(e) => set("extraTools", e.target.value)} aria-label="Other tools" />
        </Field>
      </FormSection>

      {form.mode === "task" && (
        <FormSection title="Task" description="Each run is a Polpo task for that user alone: their memory only, no vault, no agent or shared memory, only the tools above, on a fresh machine made for the run and deleted after it (no image, egress or volumes of the agent's). The agent must run on Polpo's own engine.">
          <div className="grid gap-3 sm:grid-cols-3" data-testid="task-fields">
            <Field label="Machine provider">
              <Select value={form.provider} onValueChange={(v) => set("provider", v as EndpointFormState["provider"])}>
                <SelectTrigger className="h-8" aria-label="Machine provider"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="daytona">Daytona</SelectItem><SelectItem value="e2b">E2B</SelectItem></SelectContent>
              </Select>
            </Field>
            <Field label="Reasoning effort">
              <Select value={form.effort || NO_EFFORT} onValueChange={(v) => set("effort", v === NO_EFFORT ? "" : v as EndpointFormState["effort"])}>
                <SelectTrigger className="h-8" aria-label="Reasoning effort"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_EFFORT}>The agent's</SelectItem>
                  {["low", "medium", "high", "xhigh"].map((e) => <SelectItem key={e} value={e}>{e}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Time limit (min)"><Input className="h-8" inputMode="numeric" placeholder="30" value={form.timeoutMinutes} onChange={(e) => set("timeoutMinutes", e.target.value.replace(/\D/g, ""))} aria-label="Time limit" /></Field>
          </div>
        </FormSection>
      )}

      <FormSection title="Limits" description="Empty: the default.">
        <div className="grid gap-3 sm:grid-cols-2">
          {LIMIT_FIELDS.filter((f) => form.mode === "turn" || (f.key !== "syncTimeoutSeconds" && f.key !== "maxSteps")).map((f) => (
            <Field key={f.key} label={f.label} hint={f.hint}>
              <Input className="h-8" inputMode="numeric" value={form.limits[f.key] ?? ""} aria-label={f.label}
                onChange={(e) => set("limits", { ...form.limits, [f.key]: e.target.value.replace(/\D/g, "") })} />
            </Field>
          ))}
        </div>
      </FormSection>

      <FormSection title="Browsers" description="Origins whose pages may call with a user token (CORS). Empty: server to server only.">
        <Field label="Allowed origins" hint="One per line, e.g. https://app.example.com">
          <Textarea rows={2} className="font-mono text-caption" value={form.allowedOrigins} onChange={(e) => set("allowedOrigins", e.target.value)} aria-label="Allowed origins" />
        </Field>
      </FormSection>

      {errors && errors.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-xs text-destructive" data-testid="endpoint-form-errors">{errors.map((e) => <li key={e}>{e}</li>)}</ul>
      )}
    </div>
  );
}

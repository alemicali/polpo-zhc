/**
 * An agent endpoint's definition (the create dialog and the Settings tab): the agent and its
 * version, the mode, instructions, input / output JSON Schemas, the tools a user may reach (turn
 * mode: only user-safe ones and connectors' tools), connectors and machine (task mode), limits and
 * the browser origins allowed to call with a user token.
 */
import { useMemo } from "react";
import { AlertTriangle } from "lucide-react";
import { useAgents, useAgentVersions, useConnectors, connectorLabel } from "@polpo-ai/react";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { parseJson } from "@/lib/triggers";
import { LIMIT_FIELDS, MODES, TASK_MODE_REASON, USER_TOOLS, connectorTools, type EndpointFormState } from "@/lib/endpoints";
import { cn } from "@/lib/utils";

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

  return (
    <div className="space-y-5" data-testid="endpoint-form">
      <FormSection title="Endpoint">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name"><Input className="h-8" value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Support assistant" aria-label="Name" /></Field>
          <Field label="Mode">
            <Select value={form.mode} onValueChange={(v) => set("mode", v as EndpointFormState["mode"])}>
              <SelectTrigger className="h-8" aria-label="Mode"><SelectValue /></SelectTrigger>
              <SelectContent>{MODES.map((m) => <SelectItem key={m.id} value={m.id} disabled={!m.available && form.mode !== m.id}>{m.label}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
        </div>
        <p className="text-caption text-muted-foreground">{MODES.find((m) => m.id === form.mode)?.hint}</p>
        {form.mode === "turn" && <p className="text-caption text-muted-foreground" data-testid="task-mode-reason">Task mode — coming soon. {TASK_MODE_REASON}</p>}
        <Field label="Description"><Textarea rows={2} value={form.description} onChange={(e) => set("description", e.target.value)} aria-label="Description" /></Field>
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

      <FormSection title="Contract" description="JSON Schemas: callers' input that does not match is refused (400); with an output schema the agent answers JSON that matches, in the run's output.">
        <SchemaEditor label="Input schema" hint="Optional: what POST /runs takes in `input`." value={form.inputSchema} onChange={(v) => set("inputSchema", v)} />
        <SchemaEditor label="Output schema" hint="Optional: the shape of the run's `output`." value={form.outputSchema} onChange={(v) => set("outputSchema", v)} />
      </FormSection>

      {form.mode === "turn" ? (
        <FormSection title="Tools" description="Only tools that are safe for an app's users: they reach nothing of this instance. Memory tools work on the user's own memory; http_fetch reaches the public internet only. Files, shell, browser, messaging, other agents and the vault are never available here (use task mode).">
          <div className="grid gap-2 sm:grid-cols-2" data-testid="endpoint-tools">
            {USER_TOOLS.map((t) => (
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
      ) : (
        <FormSection title="Task" description="This endpoint is in task mode, which is not available yet: its runs are refused (503 task_mode_unavailable). Switch it to Turn to serve callers again.">
          <p className="flex items-start gap-1.5 text-caption text-warning" data-testid="task-mode-notice">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{TASK_MODE_REASON}
          </p>
          <fieldset disabled className="space-y-3 opacity-60" data-testid="task-fields">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Machine provider">
              <Select disabled value={form.provider} onValueChange={(v) => set("provider", v as EndpointFormState["provider"])}>
                <SelectTrigger className="h-8" aria-label="Machine provider"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="daytona">Daytona</SelectItem><SelectItem value="e2b">E2B</SelectItem></SelectContent>
              </Select>
            </Field>
            <Field label="Reasoning effort">
              <Select disabled value={form.effort || NO_EFFORT} onValueChange={(v) => set("effort", v === NO_EFFORT ? "" : v as EndpointFormState["effort"])}>
                <SelectTrigger className="h-8" aria-label="Reasoning effort"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_EFFORT}>The agent's</SelectItem>
                  {["low", "medium", "high", "xhigh"].map((e) => <SelectItem key={e} value={e}>{e}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Time limit (min)"><Input disabled className="h-8" inputMode="numeric" placeholder="30" value={form.timeoutMinutes} onChange={(e) => set("timeoutMinutes", e.target.value.replace(/\D/g, ""))} aria-label="Time limit" /></Field>
          </div>
          <div className="space-y-1.5">
            <span className="text-xs font-medium">Connectors the task may use</span>
            {connectors.length === 0
              ? <p className="text-caption text-muted-foreground">{form.agent ? "This agent has no connectors." : "Pick an agent first."}</p>
              : (
                <div className="grid gap-2 sm:grid-cols-2" data-testid="endpoint-connectors">
                  {connectors.map((c) => (
                    <label key={c.id} className="flex items-center gap-2 text-xs">
                      <Checkbox disabled checked={form.connectors.includes(c.id)} onCheckedChange={(v) => set("connectors", toggle(form.connectors, c.id, v === true))} aria-label={`Task connector ${c.id}`} />
                      {connectorLabel(c)}
                    </label>
                  ))}
                </div>
              )}
          </div>
          </fieldset>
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

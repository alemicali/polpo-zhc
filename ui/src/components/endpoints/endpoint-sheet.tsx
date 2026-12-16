/**
 * An agent endpoint's sheet: Overview (URL, curl examples, on/off, stats, delete), Settings (the
 * definition: endpoint-form.tsx), Keys (one per app: create → the secret shown once, rotate with
 * an overlap, budgets, revoke; revoke every user token), Runs (by status, a run live), Test (a run
 * from the dashboard, and a voice call when the voice protocol is on) and Users (per app, with erasure).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Ban, KeyRound, Loader2, Mic, Pencil, PhoneOff, Play, Plus, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useEndpoint, useEndpointRuns, useEndpointUsers } from "@polpo-ai/react";
import type { AgentEndpoint, AgentEndpointInput, EndpointKeyView, EndpointRunStatus, EndpointRun } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { CopyBox } from "@/components/triggers/trigger-sheet";
import { parseJson } from "@/lib/triggers";
import { type EndpointTab, RUN_STATUSES, RUN_STATUS_LABEL, ago, curlOpenAiExample, curlRunExample, curlTokenExample, curlVoiceExample, engineLabel, formOf, inputOf, usd, when } from "@/lib/endpoints";
import { cn } from "@/lib/utils";
import { EndpointForm, Field } from "./endpoint-form";
import { RunStatusBadge, RunView } from "./run-view";


type Save = (input: AgentEndpointInput, done?: string) => Promise<AgentEndpoint | undefined>;

function Section({ title, description, children, actions }: { title: string; description?: string; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <section className="space-y-3 border-b pb-5 last:border-b-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{title}</h3>
          {description && <p className="text-caption text-muted-foreground">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

// ── Overview ──

function OverviewTab({ e, save, onDelete }: { e: AgentEndpoint; save: Save; onDelete: () => void }) {
  const local = e.url.startsWith("/");
  const protocols = e.protocols ?? ["runs"];
  return (
    <div className="space-y-5">
      <Section title="URL" description="Callers POST to <url>/runs with a key (Authorization: Bearer pak_…), or from a browser with a user token their backend mints.">
        <CopyBox text={e.url} label="url" />
        {local
          ? <p className="text-xs text-warning">POLPO_PUBLIC_URL is not set: callers need the instance's public address in front of this path.</p>
          : <p className="text-caption text-muted-foreground">Behind Tailscale Funnel the path <code>/&lt;instance&gt;/a/</code> must be published (see docs/agent-endpoints.md).</p>}
        {protocols.includes("runs") && (<>
          <p className="text-xs font-medium">Start a run (server key)</p>
          <CopyBox text={curlRunExample(e)} label="curl" multiline />
          <p className="text-caption text-muted-foreground">
            In a React app: <code>useRun({"{ url: runUrl, token }"})</code> from <code>@polpo-ai/react</code> follows a run live (text, steps, output); <code>useRuns</code> a conversation's runs.
          </p>
        </>)}
        <p className="text-xs font-medium">A user token for a browser</p>
        <CopyBox text={curlTokenExample(e)} label="token-curl" multiline />
      </Section>
      {protocols.includes("openai") && (
        <Section title="OpenAI compatible" description="Any OpenAI client: base URL below, the key as API key, the user in `user`, the conversation in metadata.session (or header x-polpo-session). Only the last user message is the turn: the conversation lives in Polpo.">
          <CopyBox text={e.urls?.openai ?? `${e.url}/v1`} label="openai-url" />
          <CopyBox text={curlOpenAiExample(e)} label="openai-curl" multiline />
        </Section>
      )}
      {protocols.includes("voice") && (
        <Section title="Voice" description="A realtime call through ElevenLabs Agents, answered by this agent. The app's backend starts a call for a user; the browser or phone opens it with the ElevenLabs client SDK (startSession with signedUrl or conversationToken, plus dynamicVariables).">
          {e.voice?.syncError
            ? <p className="text-xs text-destructive" data-testid="voice-sync-error">ElevenLabs: {e.voice.syncError}</p>
            : <p className="text-caption text-muted-foreground">ElevenLabs agent <code>{e.voice?.agentId ?? "—"}</code>{e.voice?.syncedAt ? `, in step since ${when(e.voice.syncedAt)}` : ""}. Language {e.voice?.language}{e.voice?.voiceId ? `, voice ${e.voice.voiceId}` : ""}.</p>}
          <CopyBox text={curlVoiceExample(e)} label="voice-curl" multiline />
          <p className="text-caption text-muted-foreground">Try it in Test.</p>
        </Section>
      )}
      {e.mode === "task" && (
        <p className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground" data-testid="task-mode-notice">
          Task mode: each run is a task for that user alone, on a fresh {e.task?.provider === "e2b" ? "E2B" : "Daytona"} machine made for it — their memory only, no vault, only the endpoint's tools. A run answers 202: watch it (live view or GET the run).
        </p>
      )}
      <Section title="Status" actions={<Switch checked={e.enabled} onCheckedChange={(v) => void save({ enabled: v }, v ? "Endpoint enabled" : "Endpoint disabled")} aria-label="Enabled" />}>
        <p className="text-xs text-muted-foreground">{e.enabled ? "Answering callers." : "Disabled: callers get 404 and nothing runs."}</p>
        <div className="flex flex-wrap gap-1.5" data-testid="endpoint-stats">
          <Badge variant="outline" className="font-normal">{e.stats.runs} runs</Badge>
          <Badge variant="outline" className={cn("font-normal", e.stats.active ? "border-info/30 bg-info/10 text-info" : "")}>{e.stats.active} active</Badge>
          <Badge variant="outline" className="font-normal">{e.stats.users} users</Badge>
          <Badge variant="outline" className="font-normal">{usd(e.stats.todayUsd)} today</Badge>
          <Badge variant="outline" className="font-normal">{usd(e.stats.monthUsd)} this month</Badge>
        </div>
        <p className="text-caption text-muted-foreground">Last run: {e.stats.lastRunAt ? when(e.stats.lastRunAt) : "none yet"}. Agent <code>{e.agent}</code>{e.agentVersion ? ` v${e.agentVersion}` : " (production)"}, {e.mode} mode. Engine: <span data-testid="endpoint-engine-line">{engineLabel(e.engine) ?? "the agent's"}</span>.</p>
      </Section>
      <Section title="Danger zone">
        <p className="text-caption text-muted-foreground">Created {when(e.createdAt)}{e.createdBy ? ` by ${e.createdBy}` : ""}.</p>
        <Button size="sm" variant="ghost" className="text-destructive" onClick={onDelete}><Trash2 className="h-3.5 w-3.5" /> Delete</Button>
      </Section>
    </div>
  );
}

// ── Settings ──

function SettingsTab({ e, save }: { e: AgentEndpoint; save: Save }) {
  const [form, setForm] = useState(() => formOf(e));
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  return (
    <div className="space-y-4">
      <EndpointForm form={form} onChange={setForm} errors={errors} />
      <Button size="sm" disabled={busy} onClick={() => {
        const { input, errors: problems } = inputOf(form);
        setErrors(problems);
        if (problems.length) return;
        setBusy(true);
        void save(input, "Saved").finally(() => setBusy(false));
      }}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Save</Button>
    </div>
  );
}

// ── Keys ──

const OVERLAPS = [{ v: "0", label: "Revoke now" }, { v: "3600", label: "1 hour" }, { v: "86400", label: "1 day" }, { v: "604800", label: "7 days" }];

const money = (s: string): number | null | "bad" => {
  if (!s.trim()) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : "bad";
};

function BudgetFields({ name, daily, monthly, onChange }: { name: string; daily: string; monthly: string; onChange: (v: { name: string; daily: string; monthly: string }) => void }) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <Field label="App (key) name"><Input className="h-8" value={name} onChange={(ev) => onChange({ name: ev.target.value, daily, monthly })} placeholder="Acme web app" aria-label="Key name" /></Field>
      <Field label="Daily budget (USD)" hint="Empty: no cap"><Input className="h-8" inputMode="decimal" value={daily} onChange={(ev) => onChange({ name, daily: ev.target.value, monthly })} aria-label="Daily budget" /></Field>
      <Field label="Monthly budget (USD)" hint="Empty: no cap"><Input className="h-8" inputMode="decimal" value={monthly} onChange={(ev) => onChange({ name, daily, monthly: ev.target.value })} aria-label="Monthly budget" /></Field>
    </div>
  );
}

function KeyRow({ k, onRotate, onEdit, onRevoke }: { k: EndpointKeyView; onRotate: () => void; onEdit: () => void; onRevoke: () => void }) {
  const revoked = k.status === "revoked";
  return (
    <li className={cn("flex flex-wrap items-center gap-2 px-3 py-2 text-xs", revoked && "opacity-60")} data-key={k.id}>
      <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
      <span className="font-medium">{k.name}</span>
      {k.channel
        ? <Badge variant="outline" className="font-normal">channel {k.channel} · its people are users</Badge>
        : <code className="rounded-xs bg-muted/40 px-1.5">{k.hint}</code>}
      <Badge variant="outline" className={cn("font-normal", revoked ? "border-destructive/30 bg-destructive/10 text-destructive" : "border-success/30 bg-success/10 text-success")}>{revoked ? "Revoked" : "Active"}</Badge>
      {k.previousUntil && !revoked && <Badge variant="outline" className="border-warning/30 bg-warning/10 font-normal text-warning">previous secret works until {when(k.previousUntil)}</Badge>}
      {(k.budget?.dailyUsd !== undefined || k.budget?.monthlyUsd !== undefined) && (
        <Badge variant="outline" className="font-normal">{[k.budget?.dailyUsd !== undefined ? `${usd(k.budget.dailyUsd)}/day` : "", k.budget?.monthlyUsd !== undefined ? `${usd(k.budget.monthlyUsd)}/month` : ""].filter(Boolean).join(" · ")}</Badge>
      )}
      <span className="text-muted-foreground">created {when(k.createdAt)} · {k.lastUsedAt ? `used ${ago(k.lastUsedAt)}` : "never used"}{k.revokedAt ? ` · revoked ${when(k.revokedAt)}` : ""}</span>
      {!revoked && (
        <span className="ml-auto flex items-center gap-1">
          <Button size="sm" variant="ghost" className="h-7" onClick={onEdit}><Pencil className="h-3.5 w-3.5" /> Budget</Button>
          {!k.channel && <Button size="sm" variant="ghost" className="h-7" onClick={onRotate}><RotateCcw className="h-3.5 w-3.5" /> Rotate</Button>}
          <Button size="sm" variant="ghost" className="h-7 text-destructive" onClick={onRevoke}><Ban className="h-3.5 w-3.5" /> Revoke</Button>
        </span>
      )}
    </li>
  );
}

function KeysTab({ e, onSecret }: { e: AgentEndpoint; onSecret: (secret: string, what: string) => void }) {
  // its own copy: refreshed as soon as an action returns (the list follows on the event)
  const { endpoint: fresh, createKey, rotateKey, revokeKey, updateKey, revokeTokens } = useEndpoint(e.id);
  const keys = (fresh && fresh.updatedAt >= e.updatedAt ? fresh : e).keys;
  const [draft, setDraft] = useState({ name: "", daily: "", monthly: "" });
  const [busy, setBusy] = useState(false);
  const [rotating, setRotating] = useState<EndpointKeyView | null>(null);
  const [overlap, setOverlap] = useState("86400");
  const [editing, setEditing] = useState<{ k: EndpointKeyView; name: string; daily: string; monthly: string } | null>(null);
  const [revoking, setRevoking] = useState<EndpointKeyView | null>(null);
  const [revokeAll, setRevokeAll] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } catch (err) { toast.error((err as Error).message); } finally { setBusy(false); }
  };
  const draftDaily = money(draft.daily), draftMonthly = money(draft.monthly);
  const editDaily = editing ? money(editing.daily) : null, editMonthly = editing ? money(editing.monthly) : null;
  return (
    <div className="space-y-5">
      <Section title="New key" description="One key per app (customer) that calls the endpoint. Its secret is shown once: Polpo keeps only a hash.">
        <BudgetFields {...draft} onChange={setDraft} />
        {(draftDaily === "bad" || draftMonthly === "bad") && <p className="text-caption text-destructive">Budgets: a number of USD from 0</p>}
        <Button size="sm" disabled={busy || !draft.name.trim() || draftDaily === "bad" || draftMonthly === "bad"} onClick={() => void run(async () => {
          const r = await createKey({ name: draft.name.trim(), ...(draftDaily !== null && draftDaily !== "bad" ? { dailyUsd: draftDaily } : {}), ...(draftMonthly !== null && draftMonthly !== "bad" ? { monthlyUsd: draftMonthly } : {}) });
          setDraft({ name: "", daily: "", monthly: "" });
          onSecret(r.secret, `The key for ${r.key.name}`);
        })}><Plus className="h-3.5 w-3.5" /> Create key</Button>
      </Section>
      <Section title="Keys">
        <ul className="divide-y rounded-md border" data-testid="key-list">
          {keys.length === 0 && <li className="px-3 py-6 text-center text-xs text-muted-foreground">No keys yet: nobody can call the endpoint.</li>}
          {keys.map((k) => (
            <KeyRow key={k.id} k={k} onRotate={() => setRotating(k)} onRevoke={() => setRevoking(k)}
              onEdit={() => setEditing({ k, name: k.name, daily: k.budget?.dailyUsd !== undefined ? String(k.budget.dailyUsd) : "", monthly: k.budget?.monthlyUsd !== undefined ? String(k.budget.monthlyUsd) : "" })} />
          ))}
        </ul>
      </Section>
      <Section title="User tokens" description="Browsers call with short-lived user tokens an app's backend mints with its key. Revoking them all changes the signing secret: every token issued so far stops working.">
        <Button size="sm" variant="outline" className="text-destructive" disabled={busy} onClick={() => setRevokeAll(true)}><Ban className="h-3.5 w-3.5" /> Revoke all user tokens</Button>
      </Section>

      <Dialog open={!!rotating} onOpenChange={(o) => { if (!o) setRotating(null); }}>
        <DialogContent className="sm:max-w-md" data-testid="rotate-key">
          <DialogHeader>
            <DialogTitle>Rotate {rotating?.name}</DialogTitle>
            <DialogDescription>A new secret, shown once. The current one can keep working for a while, so the app can switch without downtime.</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <Field label="The current secret keeps working">
              <Select value={overlap} onValueChange={setOverlap}>
                <SelectTrigger className="h-8 w-40" aria-label="Overlap"><SelectValue /></SelectTrigger>
                <SelectContent>{OVERLAPS.map((o) => <SelectItem key={o.v} value={o.v}>{o.label}</SelectItem>)}</SelectContent>
              </Select>
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button size="sm" variant="ghost" onClick={() => setRotating(null)}>Cancel</Button>
            <Button size="sm" disabled={busy} onClick={() => void run(async () => {
              const k = rotating!;
              const r = await rotateKey(k.id, Number(overlap));
              setRotating(null);
              onSecret(r.secret, `The new key for ${r.key.name}`);
            })}><RotateCcw className="h-3.5 w-3.5" /> Rotate</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editing} onOpenChange={(o) => { if (!o) setEditing(null); }}>
        <DialogContent className="sm:max-w-lg" data-testid="edit-key">
          <DialogHeader>
            <DialogTitle>{editing?.k.name}</DialogTitle>
            <DialogDescription>Runs past a budget are refused (USD per UTC day / month); test runs do not count.</DialogDescription>
          </DialogHeader>
          <DialogBody>{editing && <BudgetFields name={editing.name} daily={editing.daily} monthly={editing.monthly} onChange={(v) => setEditing({ ...editing, ...v })} />}</DialogBody>
          <DialogFooter>
            <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            <Button size="sm" disabled={busy || !editing?.name.trim() || editDaily === "bad" || editMonthly === "bad"} onClick={() => void run(async () => {
              const ed = editing!;
              await updateKey(ed.k.id, { name: ed.name.trim(), dailyUsd: editDaily === "bad" ? null : editDaily, monthlyUsd: editMonthly === "bad" ? null : editMonthly });
              setEditing(null);
              toast.success("Key saved");
            })}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={!!revoking} onOpenChange={(o) => { if (!o) setRevoking(null); }} destructive title={`Revoke ${revoking?.name ?? "the key"}?`}
        description="The key stops working at once, and so do the user tokens it minted. Its users' data stays until erased."
        confirmLabel="Revoke" loading={busy} onConfirm={() => void run(async () => { await revokeKey(revoking!.id); setRevoking(null); toast.success("Key revoked"); })} />
      <ConfirmDialog open={revokeAll} onOpenChange={setRevokeAll} destructive title="Revoke every user token?"
        description="Every user token issued so far stops working at once. Apps mint new ones with their keys; the keys keep working."
        confirmLabel="Revoke all" loading={busy} onConfirm={() => void run(async () => { await revokeTokens(); setRevokeAll(false); toast.success("User tokens revoked"); })} />
    </div>
  );
}

// ── Runs ──

function RunsTab({ e, initialRun }: { e: AgentEndpoint; initialRun?: string }) {
  const [status, setStatus] = useState<EndpointRunStatus[]>([]);
  const [open, setOpen] = useState<string | null>(initialRun ?? null);
  const { runs, hasMore, isLoading, error, loadMore } = useEndpointRuns(e.id, { ...(status.length ? { status } : {}), limit: 50 });
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter by status">
        <Button size="sm" variant={status.length ? "ghost" : "secondary"} className="h-7" onClick={() => setStatus([])}>All</Button>
        {RUN_STATUSES.map((s) => (
          <Button key={s} size="sm" variant={status.includes(s) ? "secondary" : "ghost"} className="h-7" data-filter={s}
            onClick={() => setStatus(status.includes(s) ? status.filter((x) => x !== s) : [...status, s])}>{RUN_STATUS_LABEL[s]}</Button>
        ))}
      </div>
      {error && <p className="text-xs text-destructive">{error.message}</p>}
      {isLoading && !runs.length ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /> : (
        <ul className="divide-y rounded-md border" data-testid="run-list">
          {runs.length === 0 && <li className="px-3 py-6 text-center text-xs text-muted-foreground">No runs{status.length ? " with this status" : " yet"}.</li>}
          {runs.map((r) => (
            <li key={r.id}>
              <button type="button" onClick={() => setOpen(r.id)} data-run={r.id}
                className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left text-xs hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <RunStatusBadge status={r.status} />
                {r.test && <Badge variant="outline" className="border-info/30 bg-info/10 font-normal text-info">test</Badge>}
                <span className="tabular-nums text-muted-foreground">{when(r.createdAt)} · {r.user}/{r.session} · {usd(r.costUsd)}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{r.error ?? r.preview ?? ""}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {hasMore && <Button size="sm" variant="ghost" onClick={() => void loadMore()}>Load more</Button>}
      <Dialog open={!!open} onOpenChange={(o) => { if (!o) setOpen(null); }}>
        <DialogContent className="sm:max-w-2xl" data-testid="run-dialog">
          <DialogHeader>
            <DialogTitle className="font-mono text-sm">{open}</DialogTitle>
            <DialogDescription>Live: the reply, steps and status as they change.</DialogDescription>
          </DialogHeader>
          <DialogBody className="max-h-[70vh] overflow-y-auto">{open && <RunView endpointId={e.id} runId={open} />}</DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ── Test ──

function TestTab({ e }: { e: AgentEndpoint }) {
  const { test } = useEndpoint(e.id);
  const [message, setMessage] = useState("");
  const [inputText, setInputText] = useState("");
  const [user, setUser] = useState("dashboard");
  const [session, setSession] = useState("");
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<EndpointRun | null>(null);
  const input = parseJson(inputText);
  return (
    <div className="space-y-5">
      <Section title="Test run" description={`A run from the dashboard, marked test (no key, not counted in budgets).${e.mode === "turn" ? " A turn is awaited up to the sync timeout." : " A task run starts a fresh machine: follow it under Runs."}`}>
        <Field label="Message"><Textarea rows={3} value={message} onChange={(ev) => setMessage(ev.target.value)} aria-label="Test message" placeholder="Hello!" /></Field>
        <Field label="Input (JSON)" hint={e.inputSchema ? "Checked against the input schema." : "Optional structured data."}>
          <Textarea rows={3} className="font-mono text-caption" value={inputText} onChange={(ev) => setInputText(ev.target.value)} aria-label="Test input" spellCheck={false} />
          {!input.ok && <span className="block text-caption text-destructive">{input.error}</span>}
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="User"><Input className="h-8" value={user} onChange={(ev) => setUser(ev.target.value)} aria-label="Test user" /></Field>
          <Field label="Session" hint="Empty: default"><Input className="h-8" value={session} onChange={(ev) => setSession(ev.target.value)} aria-label="Test session" /></Field>
        </div>
        <Button size="sm" disabled={busy || !input.ok || (!message.trim() && (!input.ok || input.value === undefined))} onClick={() => {
          setBusy(true);
          void test({ ...(message.trim() ? { message } : {}), ...(input.ok && input.value !== undefined ? { input: input.value } : {}), ...(user.trim() ? { user: user.trim() } : {}), ...(session.trim() ? { session: session.trim() } : {}) })
            .then((r) => setLast(r), (err: Error) => toast.error(err.message))
            .finally(() => setBusy(false));
        }}>{busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} Run</Button>
      </Section>
      {last && <Section title="Result"><RunView key={last.id} endpointId={e.id} runId={last.id} /></Section>}
      {(e.protocols ?? []).includes("voice") && <VoiceTest e={e} user={user} session={session} />}
    </div>
  );
}

type VoiceCall = { endSession: () => Promise<void>; setMicMuted: (m: boolean) => void };

/** A test voice call from the dashboard: the ElevenLabs client SDK (loaded only here), the turns are test runs. */
function VoiceTest({ e, user, session }: { e: AgentEndpoint; user: string; session: string }) {
  const { startVoiceSession } = useEndpoint(e.id);
  const call = useRef<VoiceCall | null>(null);
  const [status, setStatus] = useState<"idle" | "connecting" | "connected">("idle");
  const [mode, setMode] = useState<"listening" | "speaking">("listening");
  const [lines, setLines] = useState<Array<{ role: "user" | "agent"; text: string }>>([]);
  useEffect(() => () => { void call.current?.endSession(); }, []);
  const stop = () => { void call.current?.endSession(); call.current = null; setStatus("idle"); };
  const start = async () => {
    setStatus("connecting");
    setLines([]);
    try {
      await navigator.mediaDevices.getUserMedia({ audio: true });
      const creds = await startVoiceSession({ ...(user.trim() ? { user: user.trim() } : {}), ...(session.trim() ? { session: session.trim() } : {}) });
      const { Conversation } = await import("@elevenlabs/client");
      call.current = await Conversation.startSession({
        // WebSocket: audio plays through the page's AudioContext (the WebRTC path stayed silent in the dashboard)
        signedUrl: creds.signedUrl,
        connectionType: "websocket",
        dynamicVariables: creds.dynamicVariables,
        onConnect: () => setStatus("connected"),
        onDisconnect: (d: { reason: string; message?: string; closeReason?: string }) => {
          call.current = null;
          setStatus("idle");
          if (d.reason === "error") toast.error(`Voice: the call ended — ${d.message ?? d.closeReason ?? "error"}`);
          else if (d.reason === "agent") toast.info(`Voice: ElevenLabs ended the call${d.closeReason ? ` (${d.closeReason})` : ""}`);
        },
        onError: (message: string) => toast.error(`Voice: ${message}`),
        onModeChange: ({ mode: m }: { mode: "listening" | "speaking" }) => setMode(m),
        onMessage: ({ message, source }: { message: string; source: "user" | "ai" }) => setLines((l) => [...l.slice(-30), { role: source === "ai" ? "agent" : "user", text: message }]),
      }) as unknown as VoiceCall;
    } catch (err) {
      toast.error((err as Error).message);
      setStatus("idle");
    }
  };
  return (
    <Section title="Voice call" description="A live call with the agent through ElevenLabs, as the user and session above. Its turns are test runs (under Runs).">
      {e.voice?.syncError && <p className="text-xs text-destructive">ElevenLabs: {e.voice.syncError}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {status === "idle"
          ? <Button size="sm" onClick={() => void start()} disabled={!e.voice?.agentId} data-testid="voice-start"><Mic className="h-3.5 w-3.5" /> Start call</Button>
          : <Button size="sm" variant="outline" onClick={stop} data-testid="voice-stop">{status === "connecting" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PhoneOff className="h-3.5 w-3.5" />} End call</Button>}
        {status === "connected" && <Badge variant="outline" className={cn("font-normal", mode === "speaking" ? "border-info/30 bg-info/10 text-info" : "")}>{mode === "speaking" ? "Speaking" : "Listening"}</Badge>}
      </div>
      {lines.length > 0 && (
        <div className="space-y-1 rounded-md border p-2 text-xs" data-testid="voice-transcript">
          {lines.map((l, i) => <p key={i}><span className="font-medium">{l.role === "agent" ? e.name : "You"}:</span> {l.text}</p>)}
        </div>
      )}
    </Section>
  );
}

// ── Users ──

function UsersTab({ e }: { e: AgentEndpoint }) {
  const { users, isLoading, error, refetch } = useEndpointUsers(e.id);
  const { eraseUser } = useEndpoint(e.id);
  const [erasing, setErasing] = useState<{ user: string; keyId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const keyName = useMemo(() => new Map(e.keys.map((k) => [k.id, k.name])), [e.keys]);
  return (
    <div className="space-y-3">
      <p className="text-caption text-muted-foreground">The apps' users who called the endpoint: each has their own conversations and memory. Erasing one removes their conversations, memory, runs and files (GDPR).</p>
      {error && <p className="text-xs text-destructive">{error.message}</p>}
      {isLoading && !users.length ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /> : (
        <ul className="divide-y rounded-md border" data-testid="user-list">
          {users.length === 0 && <li className="px-3 py-6 text-center text-xs text-muted-foreground">No users yet.</li>}
          {users.map((u) => (
            <li key={`${u.keyId}|${u.user}`} className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs" data-user={u.user}>
              <code className="font-medium">{u.user}</code>
              <Badge variant="outline" className="font-normal">{keyName.get(u.keyId) ?? (u.keyId === "_dashboard" ? "Dashboard" : u.keyId)}</Badge>
              <span className="tabular-nums text-muted-foreground">{u.sessions} conversation{u.sessions === 1 ? "" : "s"} · {u.runs} runs · {usd(u.costUsd)} · last {ago(u.lastRunAt)}</span>
              <Button size="sm" variant="ghost" className="ml-auto h-7 text-destructive" onClick={() => setErasing({ user: u.user, keyId: u.keyId })}><Trash2 className="h-3.5 w-3.5" /> Erase</Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog open={!!erasing} onOpenChange={(o) => { if (!o) setErasing(null); }} destructive title={`Erase ${erasing?.user ?? "the user"}?`}
        description="Their conversations, memory, runs, files and the tasks their runs started are deleted. This cannot be undone."
        confirmLabel="Erase" loading={busy} onConfirm={() => {
          const target = erasing!;
          setBusy(true);
          void eraseUser(target.user, target.keyId)
            .then((r) => { toast.success(`Erased ${target.user}: ${r.runs} runs, ${r.sessions} conversations`); setErasing(null); return refetch(); }, (err: Error) => toast.error(err.message))
            .finally(() => setBusy(false));
        }} />
    </div>
  );
}

// ── The sheet ──

export function EndpointSheet({ endpoint, open, onOpenChange, tab, onTab, save, onSecret, onDelete, initialRun }: {
  endpoint: AgentEndpoint | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tab: EndpointTab;
  onTab: (tab: EndpointTab) => void;
  save: (id: string, input: AgentEndpointInput, done?: string) => Promise<AgentEndpoint | undefined>;
  onSecret: (secret: string, what: string) => void;
  onDelete: (id: string) => Promise<void>;
  /** A run to open (a deep link). */
  initialRun?: string;
}) {
  const [confirm, setConfirm] = useState(false);
  const e = endpoint;
  const bound = useMemo<Save>(() => (e ? (input, done) => save(e.id, input, done) : async () => undefined), [e, save]);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl" data-testid="endpoint-sheet">
        {e && (
          <>
            <SheetHeader className="shrink-0 border-b pr-12">
              <SheetTitle className="flex flex-wrap items-center gap-2">{e.name}{!e.enabled && <Badge variant="outline" className="font-normal">Disabled</Badge>}</SheetTitle>
              <SheetDescription className="truncate font-mono text-caption">{e.id}</SheetDescription>
            </SheetHeader>
            <Tabs value={tab} onValueChange={(v) => onTab(v as EndpointTab)} className="flex min-h-0 flex-1 flex-col">
              <TabsList className="mx-4 mt-3 w-auto shrink-0 justify-start overflow-x-auto">
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="settings">Settings</TabsTrigger>
                <TabsTrigger value="keys">Keys{e.keys.filter((k) => k.status === "active").length ? ` ${e.keys.filter((k) => k.status === "active").length}` : ""}</TabsTrigger>
                <TabsTrigger value="runs">Runs</TabsTrigger>
                <TabsTrigger value="test">Test</TabsTrigger>
                <TabsTrigger value="users">Users</TabsTrigger>
              </TabsList>
              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
                <TabsContent value="overview"><OverviewTab e={e} save={bound} onDelete={() => setConfirm(true)} /></TabsContent>
                <TabsContent value="settings"><SettingsTab key={`${e.id}-${e.updatedAt}`} e={e} save={bound} /></TabsContent>
                <TabsContent value="keys"><KeysTab e={e} onSecret={onSecret} /></TabsContent>
                <TabsContent value="runs"><RunsTab e={e} initialRun={initialRun} /></TabsContent>
                <TabsContent value="test"><TestTab e={e} /></TabsContent>
                <TabsContent value="users"><UsersTab e={e} /></TabsContent>
              </div>
            </Tabs>
            <ConfirmDialog open={confirm} onOpenChange={setConfirm} destructive title={`Delete ${e.name}?`}
              description="Callers get 404 at once; its keys, runs and its users' conversations and memories are removed."
              confirmLabel="Delete" onConfirm={() => { setConfirm(false); void onDelete(e.id); }} />
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

/**
 * Agent endpoints: a public API per agent (POST <public URL>/a/{id}/runs). The list (status, mode,
 * agent, URL, keys, stats), New endpoint (the whole definition), and an endpoint's sheet
 * (overview with curl examples, settings, keys, runs live, test, users). A key's secret is shown
 * once. Deep links: ?endpoint=<id>&tab=<tab>&run=<runId>.
 */
import { useCallback, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Check, Copy, Loader2, Plus, Search, Waypoints } from "lucide-react";
import { toast } from "sonner";
import { useEndpoints } from "@polpo-ai/react";
import type { AgentEndpoint, AgentEndpointInput } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/shared/page-header";
import { PageScroll } from "@/components/layout/page-scroll";
import { EndpointForm } from "@/components/endpoints/endpoint-form";
import { ENDPOINT_TABS, EndpointSheet, type EndpointTab } from "@/components/endpoints/endpoint-sheet";
import { ago, formOf, inputOf, usd } from "@/lib/endpoints";
import { cn } from "@/lib/utils";

function EndpointRow({ e, onOpen }: { e: AgentEndpoint; onOpen: () => void }) {
  const activeKeys = e.keys.filter((k) => k.status === "active").length;
  return (
    <button type="button" onClick={onOpen} data-endpoint={e.id}
      className={cn("flex w-full flex-col gap-3 rounded-lg border bg-card p-4 text-left shadow-card transition-colors hover:border-primary/20 sm:flex-row sm:items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        !e.enabled && "opacity-60")}>
      <div className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-xl", e.enabled ? "bg-info/10" : "bg-muted-foreground/10")}>
        <Waypoints className={cn("h-4 w-4", e.enabled ? "text-info" : "text-muted-foreground")} />
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium">{e.name}</span>
          <Badge variant="outline" className={cn("text-micro font-normal", e.enabled ? "text-success" : "text-warning")}>{e.enabled ? "Enabled" : "Disabled"}</Badge>
          <Badge variant="outline" className={cn("text-micro font-normal", e.mode === "task" && "text-warning")}>{e.mode === "turn" ? "Turn" : "Task — unavailable"}</Badge>
          <Badge variant="outline" className="text-micro font-normal">{e.agent}{e.agentVersion ? ` v${e.agentVersion}` : ""}</Badge>
          <Badge variant="outline" className={cn("text-micro font-normal", !activeKeys && "text-warning")} data-testid="row-keys">
            {activeKeys ? `${activeKeys} key${activeKeys === 1 ? "" : "s"}` : "No keys"}
          </Badge>
        </div>
        <p className="truncate font-mono text-caption text-muted-foreground">{e.url}</p>
        {e.description && <p className="truncate text-caption text-muted-foreground">{e.description}</p>}
      </div>
      <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
        <div className="flex items-center gap-2 text-caption text-muted-foreground">
          {ago(e.stats.lastRunAt)}
          {e.stats.active > 0 && <Badge variant="outline" className="border-info/30 bg-info/10 font-normal text-info">{e.stats.active} running</Badge>}
        </div>
        <p className="text-caption tabular-nums text-muted-foreground" data-testid="row-stats">
          {e.stats.runs} runs · {e.stats.users} users · {usd(e.stats.todayUsd)} today
        </p>
      </div>
    </button>
  );
}

function SecretDialog({ secret, onClose }: { secret: { value: string; what: string } | null; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog open={!!secret} onOpenChange={(o) => { if (!o) { setCopied(false); onClose(); } }}>
      <DialogContent className="sm:max-w-lg" data-testid="secret-dialog">
        <DialogHeader>
          <DialogTitle>{secret?.what ?? "The key"} — shown only now</DialogTitle>
          <DialogDescription>Copy it into the app's backend now. You won't see it again: Polpo keeps only a hash. If it is lost, rotate the key.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 break-all rounded-xs border bg-muted/40 px-2 py-1.5 font-mono text-caption" data-testid="secret-value">{secret?.value}</code>
            <Button size="icon" variant="ghost" className="h-8 w-8 shrink-0" aria-label="Copy the key"
              onClick={() => { void navigator.clipboard?.writeText(secret?.value ?? "").then(() => setCopied(true)).catch(() => undefined); }}>
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            </Button>
          </div>
          <p className="mt-2 text-caption text-muted-foreground">Keep it on a server: browsers get short-lived user tokens minted with it (POST …/tokens), never the key.</p>
        </DialogBody>
        <DialogFooter><Button size="sm" onClick={onClose}>I copied it</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateDialog({ open, onOpenChange, onCreate }: { open: boolean; onOpenChange: (o: boolean) => void; onCreate: (input: AgentEndpointInput & { name: string; agent: string }) => Promise<boolean> }) {
  const [form, setForm] = useState(() => formOf());
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-testid="create-endpoint">
        <DialogHeader>
          <DialogTitle>New endpoint</DialogTitle>
          <DialogDescription>A public API for one agent. Apps call it with a key (created next, shown once); each of their users gets their own conversations and memory.</DialogDescription>
        </DialogHeader>
        <DialogBody className="max-h-[65vh] overflow-y-auto">
          <EndpointForm form={form} onChange={setForm} errors={errors} />
        </DialogBody>
        <DialogFooter>
          <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button size="sm" disabled={busy} onClick={() => {
            const { input, errors: problems } = inputOf(form);
            setErrors(problems);
            if (problems.length) return;
            setBusy(true);
            void onCreate(input).then((ok) => { if (ok) { setForm(formOf()); setErrors([]); } }).finally(() => setBusy(false));
          }}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Create</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function EndpointsPage() {
  const { endpoints, isLoading, error, createEndpoint, updateEndpoint, deleteEndpoint } = useEndpoints();
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<{ value: string; what: string } | null>(null);
  const selectedId = params.get("endpoint") ?? undefined;
  const runLink = params.get("run") ?? undefined;
  const tabParam = params.get("tab") as EndpointTab | null;
  const [tab, setTab] = useState<EndpointTab>(tabParam && ENDPOINT_TABS.includes(tabParam) ? tabParam : runLink ? "runs" : "overview");
  const selected = endpoints.find((e) => e.id === selectedId);

  const open = useCallback((id: string | undefined, nextTab: EndpointTab = "overview") => {
    const next = new URLSearchParams(params);
    if (id) next.set("endpoint", id); else { next.delete("endpoint"); next.delete("tab"); next.delete("run"); }
    setParams(next, { replace: true });
    setTab(nextTab);
  }, [params, setParams]);

  const save = useCallback(async (id: string, input: AgentEndpointInput, done?: string) => {
    try {
      const r = await updateEndpoint(id, input);
      if (done) toast.success(done);
      return r;
    } catch (e) {
      toast.error((e as Error).message);
      return undefined;
    }
  }, [updateEndpoint]);

  const q = query.trim().toLowerCase();
  const visible = endpoints.filter((e) => !q || `${e.name} ${e.id} ${e.agent} ${e.description ?? ""}`.toLowerCase().includes(q));

  return (
    <PageScroll className="gap-4 p-4 sm:p-6">
      <PageHeader title="Endpoints" icon={Waypoints}
        description="A public API per agent for your apps: they call it with a key, their users' browsers with short-lived tokens. Each user gets their own conversations and memory; runs answer in the request (turn) or as a task on a fresh machine, and stream live."
        actions={<Button size="sm" onClick={() => setCreating(true)}><Plus className="h-3.5 w-3.5" /> New endpoint</Button>} />
      <div className="relative max-w-sm">
        <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-muted-foreground" />
        <Input className="h-8 pl-8" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search endpoints" aria-label="Search endpoints" />
      </div>
      {error && <p className="text-sm text-destructive">{error.message}</p>}
      {isLoading && !endpoints.length ? (
        <div className="flex justify-center py-12"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
      ) : visible.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-16 text-center" data-testid="endpoints-empty">
          <Waypoints className="h-8 w-8 text-muted-foreground" />
          <p className="text-sm font-medium">{endpoints.length ? "No endpoint matches" : "No endpoints yet"}</p>
          <p className="max-w-md text-xs text-muted-foreground">Create one for an agent, give an app a key, and every call shows up here live with its reply, steps, cost and user.</p>
        </div>
      ) : (
        <div className="space-y-2" data-testid="endpoint-list">
          {visible.map((e) => <EndpointRow key={e.id} e={e} onOpen={() => open(e.id)} />)}
        </div>
      )}
      <CreateDialog open={creating} onOpenChange={setCreating} onCreate={async (input) => {
        try {
          const e = await createEndpoint(input);
          setCreating(false);
          toast.success(`Created ${e.name}: now create a key for the app that calls it`);
          open(e.id, "keys");
          return true;
        } catch (err) {
          toast.error((err as Error).message);
          return false;
        }
      }} />
      <EndpointSheet endpoint={selected} open={!!selected} onOpenChange={(o) => { if (!o) open(undefined); }} tab={tab} onTab={setTab}
        save={save} onSecret={(value, what) => setSecret({ value, what })} initialRun={runLink}
        onDelete={async (id) => {
          try { await deleteEndpoint(id); toast.success("Endpoint deleted"); open(undefined); } catch (e) { toast.error((e as Error).message); }
        }} />
      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
    </PageScroll>
  );
}

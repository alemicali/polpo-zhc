/**
 * Settings → Engines (docs/engine-profiles.md): one agent, several engines.
 *
 * - Profiles: an engine (Polpo's, a harness, a CLI), the gateway it goes through, a model and
 *   parameters, preferred computers; who uses each (agents, missions, open tasks), the reason one
 *   cannot run. Settings profiles are created, edited and deleted here (a profile in use asks to
 *   force it: 409 IN_USE); derived ones (from today's configuration) are read-only and can be
 *   adopted (a settings copy with the same id). The default profile: agents with no engine and no
 *   model of their own.
 * - Gateways: where model requests go (provider API, Bedrock, Vertex, Vercel AI Gateway, a custom
 *   endpoint, a ChatGPT or CLI plan), the key's vault entry with its status (a missing key links to
 *   its owner's Credentials tab: keys are never typed here), the monthly budget against this
 *   month's spend ("New runs held" when a hold-new level is reached).
 * - History: the latest gateway / profile changes. Migrations: dry run first, then Apply.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { formatDistanceToNow } from "date-fns";
import { AlertTriangle, ChevronDown, ChevronRight, History, Loader2, Pencil, Plus, Route, Server, Trash2, Copy } from "lucide-react";
import { toast } from "sonner";
import { useEngineHistory, useEngines } from "@polpo-ai/react";
import type { EngineProfile, GatewayView, ModelGateway, ProfileView } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { computersApi } from "@/lib/computers-api";
import { costUsd } from "@/lib/costs";
import { GATEWAY_KIND_LABELS, HARNESS_LABELS, adoptedProfile, gatewayTarget, isInUseError, usageText, vaultEntryLink } from "@/lib/engines";
import { effortLabel } from "@/lib/task-engine";
import { cn } from "@/lib/utils";
import { EngineProfileDialog } from "./engine-profile-dialog";
import { EngineGatewayDialog } from "./engine-gateway-dialog";
import { EngineMigrations } from "./engine-migrations";

const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";

type Editing<T> = { mode: "create" | "edit"; initial?: Partial<T> } | null;
type Deleting = { kind: "profile" | "gateway"; id: string; force?: string } | null;

function OriginBadge({ origin }: { origin: "settings" | "derived" }) {
  return origin === "derived"
    ? <Badge variant="outline" className="text-micro font-normal text-muted-foreground" title="From today's configuration: read-only (adopt it to edit a settings copy)">derived</Badge>
    : <Badge variant="secondary" className="text-micro font-normal">settings</Badge>;
}

function ProfileRow({ p, gateways, onEdit, onDelete, onAdopt }: {
  p: ProfileView; gateways: GatewayView[]; onEdit: () => void; onDelete: () => void; onAdopt: () => void;
}) {
  const gw = p.gateway ? gateways.find((g) => g.id === p.gateway) : undefined;
  return (
    <div className="space-y-1 rounded-lg border p-2 text-xs" data-testid={`engine-profile-${p.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Route className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-medium">{p.label ?? p.id}</span>
        {p.label && <span className="font-mono text-muted-foreground">{p.id}</span>}
        <OriginBadge origin={p.origin} />
        {p.usage.default && <Badge className="text-micro font-normal" data-testid="engine-profile-default">default</Badge>}
        <div className="ml-auto flex gap-1">
          {p.editable ? (
            <>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onEdit} aria-label={`Edit ${p.id}`}><Pencil className="h-3 w-3" /> Edit</Button>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-destructive" onClick={onDelete} aria-label={`Delete ${p.id}`}><Trash2 className="h-3 w-3" /> Delete</Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onAdopt} aria-label={`Adopt ${p.id}`} title="Create a settings copy with the same id (then editable)"><Copy className="h-3 w-3" /> Adopt</Button>
          )}
        </div>
      </div>
      <p className="text-muted-foreground">
        {HARNESS_LABELS[p.harness] ?? p.harness}
        {p.gateway && <> · {gw?.label ?? p.gateway}</>}
        {p.model && <> · <span className="font-mono">{p.model}</span></>}
        {p.params?.effort && <> · {effortLabel(p.params.effort)}</>}
        {p.computers?.length ? <> · prefers {p.computers.join(", ")}</> : null}
      </p>
      <p className="text-muted-foreground" data-testid="engine-profile-usage" title={[...p.usage.agents, ...p.usage.missions.map((m) => m.name), ...p.usage.tasks.map((t) => t.title)].join(", ")}>
        {usageText(p.usage)}
      </p>
      {p.problem && <p className="flex items-start gap-1 text-destructive" data-testid="engine-profile-problem"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{p.problem}</p>}
    </div>
  );
}

function CredentialLine({ g }: { g: GatewayView }) {
  const c = g.credential;
  if (!c) return g.kind === "cli-plan" ? <span className="text-muted-foreground">signed in in the CLI</span> : null;
  const link = c.status === "missing" ? vaultEntryLink(c.owner, c.service) : undefined;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5" data-testid="engine-gateway-credential">
      <span className="text-muted-foreground">key</span>
      <span className="font-mono">{c.owner} / {c.service}</span>
      <Badge variant="outline" className={cn("text-micro font-normal", c.status === "present" ? "border-success/30 text-success" : c.status === "missing" ? "border-destructive/30 text-destructive" : "text-muted-foreground")}>
        {c.status}
      </Badge>
      {link && <Link to={link} className="underline" data-testid="engine-gateway-add-key">Add the key</Link>}
      {c.status === "missing" && !link && <span className="text-muted-foreground">(run the secrets migration below)</span>}
    </span>
  );
}

function GatewayRow({ g, onEdit, onDelete, onAdopt }: { g: GatewayView; onEdit: () => void; onDelete: () => void; onAdopt?: () => void }) {
  const b = g.budgetStatus;
  const target = gatewayTarget(g);
  return (
    <div className="space-y-1.5 rounded-lg border p-2 text-xs" data-testid={`engine-gateway-${g.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Server className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-medium">{g.label ?? g.id}</span>
        {g.label && <span className="font-mono text-muted-foreground">{g.id}</span>}
        <Badge variant="outline" className="text-micro font-normal">{GATEWAY_KIND_LABELS[g.kind] ?? g.kind}</Badge>
        {g.source !== "settings" && <Badge variant="outline" className="text-micro font-normal text-muted-foreground">{g.source}</Badge>}
        <OriginBadge origin={g.origin} />
        <div className="ml-auto flex gap-1">
          {g.editable ? (
            <>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onEdit} aria-label={`Edit ${g.id}`}><Pencil className="h-3 w-3" /> Edit</Button>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-destructive" onClick={onDelete} aria-label={`Delete ${g.id}`}><Trash2 className="h-3 w-3" /> Delete</Button>
            </>
          ) : onAdopt ? (
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onAdopt} aria-label={`Adopt ${g.id}`} title="Create a settings gateway with the same id (then editable)"><Copy className="h-3 w-3" /> Adopt</Button>
          ) : null}
        </div>
      </div>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        {target && <span className="font-mono">{target}</span>}
        {g.models?.main && <span>model <span className="font-mono">{g.models.main}</span></span>}
        {g.profiles.length > 0 && <span>{g.profiles.length} profile{g.profiles.length === 1 ? "" : "s"}</span>}
        <CredentialLine g={g} />
      </p>
      {b && (
        <div className="space-y-1" data-testid="engine-gateway-budget-status">
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">This month</span>
            <span className={cn("tabular-nums", b.percent >= 100 && "text-destructive")}>{costUsd(b.spentUsd)} of {costUsd(b.monthlyUsd)} · {Math.round(b.percent)}%</span>
          </div>
          <Progress value={Math.min(100, b.percent)} aria-label={`${g.id} budget used`}
            className={cn(b.percent >= 100 ? "[&>[data-slot=progress-indicator]]:bg-destructive" : b.reached.length ? "[&>[data-slot=progress-indicator]]:bg-warning" : "")} />
          {b.holdsNew && <p className="flex items-center gap-1 text-warning" data-testid="engine-gateway-holds"><AlertTriangle className="h-3 w-3" />New runs held (running runs continue)</p>}
        </div>
      )}
    </div>
  );
}

function EngineHistory() {
  const [open, setOpen] = useState(false);
  const { changes, isLoading } = useEngineHistory({ limit: 50 });
  return (
    <section className="space-y-2" data-testid="engine-history">
      <button type="button" className="flex items-center gap-1.5 text-h3 font-heading" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}<History className="h-4 w-4 text-muted-foreground" /> History
        <span className="text-caption font-normal text-muted-foreground">{changes.length ? `${changes.length} latest changes` : ""}</span>
      </button>
      {open && (isLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : changes.length === 0 ? <p className="text-caption text-muted-foreground">No changes yet.</p> : (
        <ul className="space-y-1 text-xs">
          {changes.map((c) => (
            <li key={`${c.kind}-${c.id}-${c.version}-${c.at}`} className="flex flex-wrap items-center gap-2" data-testid="engine-history-row">
              <Badge variant="outline" className="text-micro font-normal">{c.kind}</Badge>
              <span className="font-mono">{c.id}</span>
              <span className="text-muted-foreground">v{c.version}</span>
              <span>{c.action}</span>
              {c.fields?.length ? <span className="text-muted-foreground">{c.fields.join(", ")}</span> : null}
              <span className="ml-auto text-muted-foreground" title={new Date(c.at).toLocaleString()}>
                {c.by ? `${c.by} · ` : ""}{formatDistanceToNow(new Date(c.at), { addSuffix: true })}
              </span>
            </li>
          ))}
        </ul>
      ))}
    </section>
  );
}

export function EnginesSection() {
  const { engines, isLoading, error, refetch, saveProfile, deleteProfile, saveGateway, deleteGateway, setDefaultProfile } = useEngines();
  const [computers, setComputers] = useState<string[]>([]);
  const [editProfile, setEditProfile] = useState<Editing<EngineProfile>>(null);
  const [editGateway, setEditGateway] = useState<Editing<ModelGateway>>(null);
  const [deleting, setDeleting] = useState<Deleting>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    computersApi.list(false).then((l) => setComputers((l ?? []).map((c) => c.id))).catch(() => setComputers([]));
  }, []);

  if (error && !engines.profiles.length && !engines.gateways.length) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">
        {error.message}
        <Button size="sm" variant="outline" className="ml-auto h-7" onClick={() => void refetch()}>Retry</Button>
      </div>
    );
  }
  if (isLoading && !engines.profiles.length) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;

  const remove = async (d: NonNullable<Deleting>, force: boolean) => {
    setBusy(true);
    try {
      if (d.kind === "profile") await deleteProfile(d.id, { force });
      else await deleteGateway(d.id, { force });
      toast.success(`${d.kind === "profile" ? "Profile" : "Gateway"} ${d.id} deleted`);
      setDeleting(null);
    } catch (e) {
      if (!force && isInUseError(e)) setDeleting({ ...d, force: (e as Error).message });
      else { toast.error((e as Error).message); setDeleting(null); }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6" data-testid="engines-settings">
      <p className="text-caption text-muted-foreground">
        One agent, several engines: a profile names an engine, the gateway its model requests go through, a model and parameters.
        A task, a mission or a single run picks a profile; the agent keeps its identity, skills, vault and computers.
      </p>
      {engines.warnings.map((w) => <p key={w} className="flex items-start gap-1 text-caption text-warning"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{w}</p>)}

      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-h3 font-heading">Profiles</h2>
          <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">Default profile
            <select className={selectClass} aria-label="Default profile" value={engines.defaultProfile ?? ""}
              onChange={(e) => void setDefaultProfile(e.target.value || null).then(() => toast.success(e.target.value ? `Default profile ${e.target.value}` : "No default profile"), (err: Error) => toast.error(err.message))}>
              <option value="">None</option>
              {engines.profiles.map((p) => <option key={p.id} value={p.id}>{p.label ?? p.id}</option>)}
            </select>
          </label>
          <Button size="sm" className="h-8 text-xs" onClick={() => setEditProfile({ mode: "create" })} data-testid="engine-profile-new"><Plus className="h-3.5 w-3.5" /> New profile</Button>
        </div>
        <p className="text-caption text-muted-foreground">The default profile runs agents that have no engine and no model of their own.</p>
        {engines.profiles.length === 0 ? <p className="text-caption text-muted-foreground">No profiles yet.</p> : (
          <div className="space-y-2">
            {engines.profiles.map((p) => (
              <ProfileRow key={p.id} p={p} gateways={engines.gateways}
                onEdit={() => setEditProfile({ mode: "edit", initial: p })}
                onDelete={() => setDeleting({ kind: "profile", id: p.id })}
                onAdopt={() => setEditProfile({ mode: "create", initial: adoptedProfile(p) })} />
            ))}
          </div>
        )}
      </section>

      <section className="space-y-3 border-t pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-h3 font-heading">Gateways</h2>
          <Button size="sm" className="ml-auto h-8 text-xs" onClick={() => setEditGateway({ mode: "create" })} data-testid="engine-gateway-new"><Plus className="h-3.5 w-3.5" /> New gateway</Button>
        </div>
        <p className="text-caption text-muted-foreground">Where model requests go and how they authenticate, with a monthly budget and rate limits. Keys stay in the vault.</p>
        {engines.gateways.length === 0 ? <p className="text-caption text-muted-foreground">No gateways yet.</p> : (
          <div className="space-y-2">
            {engines.gateways.map((g) => (
              <GatewayRow key={g.id} g={g}
                onEdit={() => setEditGateway({ mode: "edit", initial: g })}
                onDelete={() => setDeleting({ kind: "gateway", id: g.id })}
                {...(g.source === "env" || g.source === "oauth" ? {} : { onAdopt: () => setEditGateway({ mode: "create", initial: { ...g, source: "settings" } }) })} />
            ))}
          </div>
        )}
      </section>

      <div className="border-t pt-4"><EngineHistory /></div>
      <div className="border-t pt-4"><EngineMigrations /></div>

      <EngineProfileDialog
        open={!!editProfile} mode={editProfile?.mode ?? "create"} initial={editProfile?.initial}
        gateways={engines.gateways} computers={computers}
        onClose={() => setEditProfile(null)}
        onSave={async (profile, create) => {
          const r = await saveProfile(profile, { create });
          toast.success(`Profile ${profile.id} saved`);
          r.warnings.forEach((w) => toast.warning(w));
        }}
      />
      <EngineGatewayDialog
        open={!!editGateway} mode={editGateway?.mode ?? "create"} initial={editGateway?.initial}
        onClose={() => setEditGateway(null)}
        onSave={async (gateway, create) => {
          const r = await saveGateway(gateway, { create });
          toast.success(`Gateway ${gateway.id} saved`);
          r.warnings.forEach((w) => toast.warning(w));
        }}
      />
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(o) => { if (!o) setDeleting(null); }}
        title={deleting?.force ? `${deleting.id} is in use: delete it anyway?` : `Delete ${deleting?.kind} ${deleting?.id}?`}
        description={deleting?.force
          ? <>{deleting.force} Forcing it leaves those references pointing to a missing {deleting.kind}: their runs fail until they get another one.</>
          : "Past runs keep the engine they used. The change is logged."}
        confirmLabel={deleting?.force ? "Delete anyway" : "Delete"}
        destructive
        loading={busy}
        onConfirm={() => { if (deleting) void remove(deleting, !!deleting.force); }}
      />
    </div>
  );
}

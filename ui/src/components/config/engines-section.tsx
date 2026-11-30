/**
 * Settings → Engines (docs/engine-profiles.md): one agent, several engines. Profile-centric.
 *
 * - Profiles, the main list: each card reads as its composition, harness → gateway → model → key
 *   params (effort, budget per run, loop guard, provider options), then who uses it (agents with
 *   agent.engineProfile, missions and open tasks overriding to it), its preferred computers, its
 *   gateway's budget (spent vs budget, levels, new runs held) and the tasks waiting out a rate limit
 *   (429) on it, and the reason it cannot run. The default profile is marked and changed inline.
 *   Settings profiles are edited and deleted (a profile in use asks to force it: 409 IN_USE);
 *   derived ones (from today's configuration) are read-only and can be adopted. On phones a card
 *   shows its name and composition, the rest on tap.
 * - New profile / Edit: the stepped composer (engine-profile-composer.tsx): harness, gateway (or a
 *   new one inline), model from the gateway's catalog, params; checked with the server's rules.
 * - Gateways, secondary and collapsible: kind, key status (a missing key links to its owner's
 *   Credentials tab: keys are never typed here), models, billing, budget levels and spend, and
 *   "used by N profiles" (filters the profile list). Derived gateways (env, OAuth, legacy) are
 *   labelled and read-only.
 * - History: the latest gateway / profile changes. Migrations: dry run first, then Apply.
 */
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { formatDistanceToNow } from "date-fns";
import {
  AlertTriangle, ArrowRight, ChevronDown, ChevronRight, Clock, Copy, Filter, History, Loader2, Monitor, Pencil, Plus, Server, Star, Trash2, Users, X,
} from "lucide-react";
import { toast } from "sonner";
import { useEngineHistory, useEngines, useTasks } from "@polpo-ai/react";
import type { EngineProfile, GatewayView, ModelGateway, ProfileView } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { ProfileBadge } from "@/components/shared/profile-badge";
import { computersApi } from "@/lib/computers-api";
import { costUsd } from "@/lib/costs";
import {
  GATEWAY_KIND_LABELS, HARNESS_LABELS, adoptedProfile, budgetLevelsText, derivedGatewayLabel, gatewayBilling, gatewayModelCatalog, gatewayTarget,
  isInUseError, profileBadgeInfo, rateLimitWaitsByProfile, retryInText, usageText, vaultEntryLink, type RateLimitWait,
} from "@/lib/engines";
import { effortLabel } from "@/lib/task-engine";
import { cn } from "@/lib/utils";
import { EngineProfileComposer } from "./engine-profile-composer";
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

/** A step of a profile's composition: a small labelled chip. */
function Part({ label, children, className, title }: { label: string; children: React.ReactNode; className?: string; title?: string }) {
  return (
    <span className={cn("inline-flex min-w-0 max-w-full items-baseline gap-1 rounded-control border bg-card px-1.5 py-0.5", className)} title={title}>
      <span className="shrink-0 text-micro uppercase tracking-label text-muted-foreground">{label}</span>
      <span className="truncate">{children}</span>
    </span>
  );
}
const Arrow = () => <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />;

/** harness → gateway → model → params, as a chain. */
function Composition({ p, gw }: { p: ProfileView; gw?: GatewayView }) {
  const params = p.params ?? {};
  const extras = [
    params.effort ? effortLabel(params.effort) : "",
    params.maxBudgetUsd !== undefined ? `${costUsd(params.maxBudgetUsd)}/run` : "",
    params.loopGuardSteps !== undefined ? `loop guard ${params.loopGuardSteps}` : "",
    params.permissionMode ? params.permissionMode : "",
    params.providerOptions && Object.keys(params.providerOptions).length ? "provider options" : "",
  ].filter(Boolean);
  return (
    <div className="flex flex-wrap items-center gap-1 text-xs" data-testid="engine-profile-composition">
      <Part label="harness"><span className="font-medium">{HARNESS_LABELS[p.harness] ?? p.harness}</span></Part>
      <Arrow />
      <Part label="gateway" title={gw ? `${GATEWAY_KIND_LABELS[gw.kind] ?? gw.kind} · ${gatewayBilling(gw)}` : undefined}
        className={cn(p.gateway && !gw && "border-destructive/40 text-destructive")}>
        {p.gateway ? (gw?.label ?? p.gateway) : <span className="text-muted-foreground">{p.harness === "polpo" ? "by provider" : "none"}</span>}
      </Part>
      <Arrow />
      <Part label="model"><span className={cn(p.model ? "font-mono" : "text-muted-foreground")}>{p.model ?? "default"}</span></Part>
      {extras.length > 0 && <><Arrow /><Part label="params">{extras.join(" · ")}</Part></>}
    </div>
  );
}

function BudgetBar({ g, compact }: { g: GatewayView; compact?: boolean }) {
  const b = g.budgetStatus;
  if (!b) return null;
  return (
    <div className="space-y-1" data-testid="engine-gateway-budget-status">
      <div className="flex flex-wrap justify-between gap-x-2">
        <span className="text-muted-foreground">{compact ? `${g.label ?? g.id} this month` : "This month"}</span>
        <span className={cn("tabular-nums", b.percent >= 100 ? "text-destructive" : b.reached.length ? "text-warning" : "")}>{costUsd(b.spentUsd)} of {costUsd(b.monthlyUsd)} · {Math.round(b.percent)}%</span>
      </div>
      <Progress value={Math.min(100, b.percent)} aria-label={`${g.id} budget used`}
        className={cn(b.percent >= 100 ? "[&>[data-slot=progress-indicator]]:bg-destructive" : b.reached.length ? "[&>[data-slot=progress-indicator]]:bg-warning" : "")} />
      {!compact && g.budget?.levels?.length ? <p className="text-muted-foreground" data-testid="engine-gateway-levels">Levels: {budgetLevelsText(g.budget.levels)}</p> : null}
      {b.holdsNew && <p className="flex items-center gap-1 text-warning" data-testid="engine-gateway-holds"><AlertTriangle className="h-3 w-3" />New runs held (running runs continue)</p>}
    </div>
  );
}

function RateLimitLine({ waits }: { waits: RateLimitWait[] }) {
  if (!waits.length) return null;
  const next = [...waits].sort((a, b) => a.retryAt.localeCompare(b.retryAt))[0]!;
  return (
    <p className="flex items-start gap-1 text-warning" data-testid="engine-rate-limits" title={waits.map((w) => `${w.title}: ${w.provider}, retry ${new Date(w.retryAt).toLocaleTimeString()}`).join("\n")}>
      <Clock className="mt-0.5 h-3 w-3 shrink-0" />
      <span>
        {waits.length} task{waits.length === 1 ? "" : "s"} waiting on a rate limit (429) from {next.provider}
        {" · "}next retry {retryInText(next.retryAt)}
      </span>
    </p>
  );
}

function UsedBy({ p }: { p: ProfileView }) {
  const u = p.usage;
  const tasksTitle = u.tasks.map((t) => t.title).join(", ");
  return (
    <div className="space-y-1">
      <p className="flex items-center gap-1 text-muted-foreground"><Users className="h-3 w-3" />Used by ·{" "}
        <span data-testid="engine-profile-usage" title={[...u.agents, ...u.missions.map((m) => m.name), ...u.tasks.map((t) => t.title)].join(", ")}>{usageText(u)}</span>
      </p>
      {(u.agents.length > 0 || u.missions.length > 0 || u.tasks.length > 0) && (
        <div className="flex flex-wrap gap-1" data-testid="engine-profile-users">
          {u.agents.map((a) => (
            <Link key={a} to={`/agents/${encodeURIComponent(a)}`} className="rounded-badge border px-1.5 py-0.5 hover:bg-muted/50" data-testid="engine-profile-agent">{a}</Link>
          ))}
          {u.missions.map((m) => (
            <Link key={m.id} to={`/missions/${encodeURIComponent(m.id)}`} className="max-w-48 truncate rounded-badge border border-dashed px-1.5 py-0.5 hover:bg-muted/50" title={`Mission ${m.name}`}>{m.name}</Link>
          ))}
          {u.tasks.length > 0 && (
            u.tasks.length === 1
              ? <Link to={`/tasks/${encodeURIComponent(u.tasks[0]!.id)}`} className="max-w-48 truncate rounded-badge bg-muted px-1.5 py-0.5 hover:bg-muted/70" title={`Task ${u.tasks[0]!.title}`}>{u.tasks[0]!.title}</Link>
              : <span className="rounded-badge bg-muted px-1.5 py-0.5" title={tasksTitle}>{u.tasks.length} open tasks</span>
          )}
        </div>
      )}
    </div>
  );
}

function ProfileCard({ p, engines, waits, onEdit, onDelete, onAdopt, onMakeDefault, onFilterGateway }: {
  p: ProfileView;
  engines: { profiles: ProfileView[]; gateways: GatewayView[] };
  waits: RateLimitWait[];
  onEdit: () => void; onDelete: () => void; onAdopt: () => void; onMakeDefault: () => void; onFilterGateway: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const gw = p.gateway ? engines.gateways.find((g) => g.id === p.gateway) : undefined;
  return (
    <div className={cn("space-y-2 rounded-card border bg-card p-3 text-xs", p.usage.default && "border-primary/40 ring-1 ring-primary/20", p.problem && "border-destructive/30")}
      data-testid={`engine-profile-${p.id}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <button type="button" className="flex min-w-0 items-center gap-1.5 text-left sm:pointer-events-none" onClick={() => setOpen(!open)} aria-expanded={open}
          data-testid={`engine-profile-toggle-${p.id}`}>
          <span className="sm:hidden">{open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}</span>
          <span className="truncate text-small font-medium">{p.label ?? p.id}</span>
        </button>
        <ProfileBadge id={p.id} info={profileBadgeInfo(p.id, engines)} />
        {p.usage.default && <Badge className="gap-0.5 text-micro font-normal" data-testid="engine-profile-default" title="Runs agents with no engine and no model of their own"><Star className="h-2.5 w-2.5" />default</Badge>}
        <OriginBadge origin={p.origin} />
        {p.version !== undefined && <span className="text-micro text-muted-foreground">v{p.version}</span>}
        <div className="ml-auto flex flex-wrap gap-1">
          {!p.usage.default && !p.problem && (
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onMakeDefault} aria-label={`Make ${p.id} default`} title="Make it the default profile"><Star className="h-3 w-3" /><span className="hidden md:inline"> Make default</span></Button>
          )}
          {p.editable ? (
            <>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onEdit} aria-label={`Edit ${p.id}`}><Pencil className="h-3 w-3" /> Edit</Button>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-destructive" onClick={onDelete} aria-label={`Delete ${p.id}`}><Trash2 className="h-3 w-3" /><span className="hidden md:inline"> Delete</span></Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onAdopt} aria-label={`Adopt ${p.id}`} title="Create a settings copy with the same id (then editable)"><Copy className="h-3 w-3" /> Adopt</Button>
          )}
        </div>
      </div>

      <Composition p={p} gw={gw} />
      {p.problem && <p className="flex items-start gap-1 text-destructive" data-testid="engine-profile-problem"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{p.problem}</p>}

      <div className={cn("grid gap-2 border-t pt-2 sm:grid-cols-2", open ? "grid" : "hidden sm:grid")} data-testid="engine-profile-details">
        <UsedBy p={p} />
        <div className="space-y-1.5">
          {p.computers?.length ? (
            <p className="flex items-center gap-1 text-muted-foreground" data-testid="engine-profile-computers-line"><Monitor className="h-3 w-3" />Prefers <span className="font-mono text-foreground">{p.computers.join(", ")}</span></p>
          ) : null}
          {gw && (
            <p className="flex flex-wrap items-center gap-1 text-muted-foreground">
              <Server className="h-3 w-3" />
              <button type="button" className="underline-offset-2 hover:underline" onClick={() => onFilterGateway(gw.id)} title="Show the profiles on this gateway">{gw.label ?? gw.id}</button>
              <span>· {gatewayBilling(gw)}</span>
              {gw.credential?.status === "missing" && <span className="text-destructive">· key missing</span>}
            </p>
          )}
          {gw && <BudgetBar g={gw} compact />}
          <RateLimitLine waits={waits} />
        </div>
      </div>
    </div>
  );
}

function CredentialLine({ g }: { g: GatewayView }) {
  const c = g.credential;
  if (!c) {
    if (g.kind === "cli-plan") return <span className="text-muted-foreground">signed in in the CLI</span>;
    if (g.source === "env") return <span className="text-muted-foreground">key from the environment{g.envVar ? ` (${g.envVar})` : ""}</span>;
    if (g.source === "oauth") return <span className="text-muted-foreground">OAuth sign-in</span>;
    return null;
  }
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

function GatewayCard({ g, waits, filtered, onEdit, onDelete, onAdopt, onFilter }: {
  g: GatewayView; waits: RateLimitWait[]; filtered: boolean;
  onEdit: () => void; onDelete: () => void; onAdopt?: () => void; onFilter: () => void;
}) {
  const target = gatewayTarget(g);
  const derived = derivedGatewayLabel(g);
  const models = gatewayModelCatalog(g);
  return (
    <div className={cn("space-y-1.5 rounded-card border p-3 text-xs", filtered && "border-primary/40 ring-1 ring-primary/20")} data-testid={`engine-gateway-${g.id}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Server className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-medium">{g.label ?? g.id}</span>
        {g.label && <span className="font-mono text-muted-foreground">{g.id}</span>}
        <Badge variant="outline" className="text-micro font-normal">{GATEWAY_KIND_LABELS[g.kind] ?? g.kind}</Badge>
        <Badge variant="outline" className="text-micro font-normal text-muted-foreground" data-testid="engine-gateway-billing">{gatewayBilling(g)}</Badge>
        {derived ? <Badge variant="outline" className="text-micro font-normal text-muted-foreground" data-testid="engine-gateway-derived" title="Read-only: from today's configuration">{derived}</Badge> : <OriginBadge origin={g.origin} />}
        <div className="ml-auto flex gap-1">
          {g.editable ? (
            <>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onEdit} aria-label={`Edit ${g.id}`}><Pencil className="h-3 w-3" /> Edit</Button>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-destructive" onClick={onDelete} aria-label={`Delete ${g.id}`}><Trash2 className="h-3 w-3" /><span className="hidden md:inline"> Delete</span></Button>
            </>
          ) : onAdopt ? (
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onAdopt} aria-label={`Adopt ${g.id}`} title="Create a settings gateway with the same id (then editable)"><Copy className="h-3 w-3" /> Adopt</Button>
          ) : null}
        </div>
      </div>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        {target && <span className="max-w-full truncate font-mono">{target}</span>}
        <CredentialLine g={g} />
      </p>
      {models.length > 0 && (
        <p className="flex flex-wrap items-center gap-1 text-muted-foreground" data-testid="engine-gateway-models">
          models
          {models.slice(0, 6).map((m) => <span key={m} className="rounded-badge bg-muted px-1.5 py-0.5 font-mono text-foreground">{m}</span>)}
          {models.length > 6 && <span title={models.slice(6).join(", ")}>+{models.length - 6}</span>}
        </p>
      )}
      <BudgetBar g={g} />
      <RateLimitLine waits={waits} />
      <button type="button" onClick={onFilter} disabled={!g.profiles.length} data-testid={`engine-gateway-filter-${g.id}`}
        className="inline-flex items-center gap-1 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:no-underline disabled:opacity-60">
        <Filter className="h-3 w-3" />{g.profiles.length ? `Used by ${g.profiles.length} profile${g.profiles.length === 1 ? "" : "s"}` : "Used by no profile"}
      </button>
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
  const { tasks } = useTasks();
  const [computers, setComputers] = useState<string[]>([]);
  const [editProfile, setEditProfile] = useState<Editing<ProfileView>>(null);
  const [editGateway, setEditGateway] = useState<Editing<ModelGateway>>(null);
  const [deleting, setDeleting] = useState<Deleting>(null);
  const [busy, setBusy] = useState(false);
  const [gatewayFilter, setGatewayFilter] = useState<string | null>(null);
  const [gatewaysOpen, setGatewaysOpen] = useState(false);

  useEffect(() => {
    computersApi.list(false).then((l) => setComputers((l ?? []).map((c) => c.id))).catch(() => setComputers([]));
  }, []);

  const waits = useMemo(() => rateLimitWaitsByProfile(tasks ?? [], engines.defaultProfile), [tasks, engines.defaultProfile]);
  const gatewayWaits = (g: GatewayView) => g.profiles.flatMap((id) => waits.get(id) ?? []);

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
  const makeDefault = (id: string | null) => void setDefaultProfile(id).then(
    () => toast.success(id ? `Default profile ${id}` : "No default profile"),
    (err: Error) => toast.error(err.message),
  );

  const filterGw = gatewayFilter ? engines.gateways.find((g) => g.id === gatewayFilter) : undefined;
  const profiles = [...engines.profiles]
    .filter((p) => !gatewayFilter || p.gateway === gatewayFilter)
    .sort((a, b) => Number(b.usage.default) - Number(a.usage.default));
  const missingKeys = engines.gateways.filter((g) => g.credential?.status === "missing").length;
  const held = engines.gateways.filter((g) => g.budgetStatus?.holdsNew).length;
  const showGateways = gatewaysOpen || !!gatewayFilter;

  return (
    <div className="space-y-6" data-testid="engines-settings">
      <p className="text-caption text-muted-foreground">
        One agent, several engines: a profile composes a harness, the gateway its model requests go through, a model and parameters.
        An agent, a mission, a task or a single run picks a profile; the agent keeps its identity, skills, vault and computers.
      </p>
      {engines.warnings.map((w) => <p key={w} className="flex items-start gap-1 text-caption text-warning"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{w}</p>)}

      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-h3 font-heading">Profiles</h2>
          <span className="text-caption text-muted-foreground">{engines.profiles.length}</span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">Default
              <select className={selectClass} aria-label="Default profile" value={engines.defaultProfile ?? ""} onChange={(e) => makeDefault(e.target.value || null)}>
                <option value="">None</option>
                {engines.profiles.map((p) => <option key={p.id} value={p.id}>{p.label ?? p.id}</option>)}
              </select>
            </label>
            <Button size="sm" className="h-8 text-xs" onClick={() => setEditProfile({ mode: "create" })} data-testid="engine-profile-new"><Plus className="h-3.5 w-3.5" /> New profile</Button>
          </div>
        </div>
        <p className="text-caption text-muted-foreground">The default profile runs agents that have no engine and no model of their own.</p>
        {gatewayFilter && (
          <p className="flex flex-wrap items-center gap-2 rounded-md bg-muted/50 px-2 py-1.5 text-xs" data-testid="engine-profile-filter">
            <Filter className="h-3 w-3 text-muted-foreground" />
            Profiles on gateway <span className="font-medium">{filterGw?.label ?? gatewayFilter}</span>
            <span className="text-muted-foreground">({profiles.length} of {engines.profiles.length})</span>
            <Button size="sm" variant="ghost" className="ml-auto h-6 px-2 text-xs" onClick={() => setGatewayFilter(null)} data-testid="engine-profile-filter-clear"><X className="h-3 w-3" /> Show all</Button>
          </p>
        )}
        {profiles.length === 0 ? <p className="text-caption text-muted-foreground">{gatewayFilter ? "No profile uses this gateway." : "No profiles yet."}</p> : (
          <div className="space-y-2">
            {profiles.map((p) => (
              <ProfileCard key={p.id} p={p} engines={engines} waits={waits.get(p.id) ?? []}
                onEdit={() => setEditProfile({ mode: "edit", initial: p })}
                onDelete={() => setDeleting({ kind: "profile", id: p.id })}
                onAdopt={() => setEditProfile({ mode: "create", initial: adoptedProfile(p) })}
                onMakeDefault={() => makeDefault(p.id)}
                onFilterGateway={(id) => { setGatewayFilter(id); setGatewaysOpen(true); }} />
            ))}
          </div>
        )}
      </section>

      <section className="space-y-3 border-t pt-4" data-testid="engine-gateways">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="flex items-center gap-1.5 text-h3 font-heading" onClick={() => setGatewaysOpen(!showGateways)} aria-expanded={showGateways} data-testid="engine-gateways-toggle">
            {showGateways ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}Gateways
          </button>
          <span className="flex flex-wrap gap-x-2 text-caption text-muted-foreground" data-testid="engine-gateways-summary">
            <span>{engines.gateways.length}</span>
            {missingKeys > 0 && <span className="text-destructive">{missingKeys} key{missingKeys === 1 ? "" : "s"} missing</span>}
            {held > 0 && <span className="text-warning">{held} holding new runs</span>}
          </span>
          <Button size="sm" variant="outline" className="ml-auto h-8 text-xs" onClick={() => setEditGateway({ mode: "create" })} data-testid="engine-gateway-new"><Plus className="h-3.5 w-3.5" /> New gateway</Button>
        </div>
        {showGateways && (
          <>
            <p className="text-caption text-muted-foreground">Where model requests go and how they authenticate, with a monthly budget and rate limits. Keys stay in the vault.</p>
            {engines.gateways.length === 0 ? <p className="text-caption text-muted-foreground">No gateways yet.</p> : (
              <div className="grid gap-2 lg:grid-cols-2">
                {engines.gateways.map((g) => (
                  <GatewayCard key={g.id} g={g} waits={gatewayWaits(g)} filtered={gatewayFilter === g.id}
                    onEdit={() => setEditGateway({ mode: "edit", initial: g })}
                    onDelete={() => setDeleting({ kind: "gateway", id: g.id })}
                    onFilter={() => setGatewayFilter(gatewayFilter === g.id ? null : g.id)}
                    {...(g.source === "env" || g.source === "oauth" ? {} : { onAdopt: () => setEditGateway({ mode: "create", initial: { ...g, source: "settings" } }) })} />
                ))}
              </div>
            )}
          </>
        )}
      </section>

      <div className="border-t pt-4"><EngineHistory /></div>
      <div className="border-t pt-4"><EngineMigrations /></div>

      <EngineProfileComposer
        open={!!editProfile} mode={editProfile?.mode ?? "create"} initial={editProfile?.initial}
        gateways={engines.gateways} computers={computers}
        onClose={() => setEditProfile(null)}
        onSave={async (profile: EngineProfile, create) => {
          const r = await saveProfile(profile, { create });
          toast.success(`Profile ${profile.id} saved`);
          r.warnings.forEach((w) => toast.warning(w));
        }}
        onSaveGateway={async (gateway) => {
          const r = await saveGateway(gateway, { create: true });
          toast.success(`Gateway ${gateway.id} created`);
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

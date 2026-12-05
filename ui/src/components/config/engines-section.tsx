/**
 * Settings → Engines (docs/engine-profiles.md): one agent, several engines. Profile-centric, in the
 * look of the agent page's connectors: tabs with their counts and compact rows with the official marks;
 * a row opens its detail in a sheet, the way a connector opens its sheet.
 *
 * - Profiles (the default tab): one row per profile — the marks of its harness, gateway and model
 *   maker, its name, one line "Codex on the ChatGPT plan with GPT-6.2 Sol · 1 agent · 2 open tasks"
 *   (or why it is unhealthy), a status pill (disabled, unhealthy, unhealthy · key missing, runs held
 *   by the budget, default, healthy), its safety switch (enabled / disabled: disabling one that agents,
 *   missions or open tasks use asks first and lists them — their new runs are paused, running runs go
 *   on) and Make default / Edit (Adopt for derived ones, always enabled). Its detail: the composition
 *   harness → gateway → model → key params (effort, budget per run, loop guard, provider options),
 *   who uses it (agents with agent.engineProfile, missions and open tasks overriding to it), its
 *   preferred computers, its gateway's budget (spent vs budget, levels, new runs held), the tasks
 *   waiting out a rate limit (429) on it, and Delete (a profile in use asks to force it: 409 IN_USE).
 *   Derived ones (from today's configuration) are read-only and can be adopted.
 * - New profile / Edit: the stepped composer (engine-profile-composer.tsx): harness, gateway (or a
 *   new one inline), model from the gateway's catalog, params; checked with the server's rules.
 * - Gateways: one row per gateway with its mark — kind, billing, how many profiles use it, budget
 *   used, a status pill; its detail has the key status (a missing key links to its owner's
 *   Credentials tab: keys are never typed here), models, budget levels and spend, rate limits, and
 *   "used by N profiles" (filters the profile list). Derived gateways (env, OAuth, legacy) are
 *   labelled and read-only.
 * - Harnesses: Polpo, Claude Code, Codex, OpenCode and the CLI, with how many profiles run on each,
 *   a new profile on it and their settings (Settings → Harnesses).
 * - Usage: how much of each subscription plan account is used, its rules (subscription-usage.tsx);
 *   a profile on a plan shows its account's highest window as a chip.
 * - History: the latest gateway / profile changes. Migrations: dry run first, then Apply.
 */
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { formatDistanceToNow } from "date-fns";
import {
  AlertTriangle, ArrowRight, CheckCircle2, ChevronDown, ChevronRight, CircleDashed, Clock, Copy, Filter, History, KeyRound, Loader2, Monitor, PauseCircle, Pencil, Plus,
  Server, Settings2, Star, Trash2, Users, X,
} from "lucide-react";
import { toast } from "sonner";
import { useEngineHistory, useEngines, useSubscriptionUsage, useTasks, useTasksInfinite } from "@polpo-ai/react";
import type { TaskSlim, EngineHarness, EngineProfile, GatewayView, ModelGateway, ProfileView, UsageAccount } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { ProfileBadge } from "@/components/shared/profile-badge";
import { EngineLogoGlyph, EngineLogoTile, ProfileLogos } from "@/components/shared/engine-logo";
import { EngineChip, EngineRow } from "@/components/shared/engine-row";
import { EngineDetailBlock, EngineDetailSheet } from "@/components/shared/engine-detail-sheet";
import { StatusPill, Switch } from "@/components/connectors/connector-bits";
import { computersApi } from "@/lib/computers-api";
import { costUsd } from "@/lib/costs";
import {
  ENGINE_HARNESSES, GATEWAY_KIND_LABELS, HARNESS_HINTS, HARNESS_LABELS, adoptedProfile, budgetLevelsText, derivedGatewayLabel, gatewayBilling, gatewayModelCatalog, gatewayTarget,
  isInUseError, profileBadgeInfo, profileUsers, rateLimitWaitsByProfile, retryInText, usageText, vaultEntryLink, type RateLimitWait,
} from "@/lib/engines";
import { gatewayLogo, harnessLogo, profileLogos } from "@/lib/engine-logos";
import { effortLabel } from "@/lib/task-engine";
import { cn } from "@/lib/utils";
import { EngineProfileComposer } from "./engine-profile-composer";
import { EngineGatewayDialog } from "./engine-gateway-dialog";
import { EngineMigrations } from "./engine-migrations";
import { InstanceDefaultProfile } from "./instance-default-profile";
import { SubscriptionUsagePanel, UsagePercentChip } from "./subscription-usage";

/** The rows' grid: one column, two on wide screens (the agent page's connector rows). */
const listClass = "space-y-1.5";
const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";

type Editing<T> = { mode: "create" | "edit"; initial?: Partial<T> } | null;
type Deleting = { kind: "profile" | "gateway"; id: string; force?: string } | null;
/** A profile about to be disabled whose users are asked about first. */
type Disabling = { id: string; users: string[] } | null;
type EnginesTab = "profiles" | "gateways" | "harnesses" | "usage";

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
    <div className="space-y-1 text-xs" data-testid="engine-gateway-budget-status">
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
    <p className="flex items-start gap-1 text-xs text-warning" data-testid="engine-rate-limits" title={waits.map((w) => `${w.title}: ${w.provider}, retry ${new Date(w.retryAt).toLocaleTimeString()}`).join("\n")}>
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

/** A profile's status in one pill: disabled first, then what stops it, else default / healthy. */
function ProfileStatus({ p, gw }: { p: ProfileView; gw?: GatewayView }) {
  if (p.enabled === false) {
    return (
      <span data-testid="engine-profile-disabled" title="Disabled: new runs naming it are paused (running runs go on)" className="inline-flex shrink-0">
        <StatusPill tone="muted" icon={PauseCircle} label="Disabled" />
      </span>
    );
  }
  if (p.problem) return <span title={p.problem} className="inline-flex shrink-0"><StatusPill tone="destructive" icon={AlertTriangle} label="Unhealthy" /></span>;
  if (gw?.credential?.status === "missing") return <StatusPill tone="warning" icon={KeyRound} label="Unhealthy · key missing" />;
  if (gw?.budgetStatus?.holdsNew) return <StatusPill tone="warning" icon={PauseCircle} label="Budget reached" />;
  if (p.usage.default) {
    return (
      <span data-testid="engine-profile-default" title="Runs agents with no engine and no model of their own" className="inline-flex shrink-0">
        <StatusPill tone="success" icon={Star} label="Default" />
      </span>
    );
  }
  return <StatusPill tone="success" icon={CheckCircle2} label="Healthy" />;
}

/** A profile's safety switch: settings profiles only (derived ones are always enabled). */
function ProfileSwitch({ p, busy, onToggle }: { p: ProfileView; busy: boolean; onToggle: (enabled: boolean) => void }) {
  const on = p.enabled !== false;
  return (
    <span className="inline-flex shrink-0 items-center" data-testid={`engine-profile-switch-${p.id}`} data-enabled={String(on)}
      title={p.editable ? (on ? "Enabled: disable it to pause the new runs that name it" : "Disabled: enable it to resume its paused tasks") : "Derived profiles are always enabled (adopt it to get one you can disable)"}>
      <Switch label={`${p.id} enabled`} checked={on} disabled={busy || !p.editable} onChange={onToggle} />
    </span>
  );
}


const iconButton = "h-7 w-7";

/** A profile as a compact row: marks, name, sentence and who uses it, status, its switch; Make default, Edit / Adopt. */
function ProfileRow({ p, gw, waits, busy, usage, onOpen, onEdit, onAdopt, onMakeDefault, onToggle }: {
  p: ProfileView; gw?: GatewayView; waits: RateLimitWait[]; busy: boolean; usage?: UsageAccount;
  onOpen: () => void; onEdit: () => void; onAdopt: () => void; onMakeDefault: () => void; onToggle: (enabled: boolean) => void;
}) {
  const logos = profileLogos(p, gw);
  const off = p.enabled === false;
  return (
    <EngineRow
      testId={`engine-profile-${p.id}`}
      openTestId={`engine-profile-open-${p.id}`}
      openLabel={`Open ${p.id}`}
      onOpen={onOpen}
      data-disabled={off ? "true" : undefined}
      className={cn(p.usage.default && "border-primary/40", p.problem && !off && "border-destructive/30", off && "bg-muted/40")}
      icon={<span className={cn("inline-flex shrink-0", off && "opacity-50 grayscale")}><ProfileLogos logos={logos} size="sm" /></span>}
      title={<span className={cn(off && "text-muted-foreground")}>{p.label ?? p.id}</span>}
      chips={<>
        {off && <EngineChip testId="engine-profile-disabled-chip" title="New runs naming it are paused">disabled</EngineChip>}
        {p.origin === "derived" && <EngineChip title="From today's configuration: read-only (adopt it to edit a settings copy)">derived</EngineChip>}
        <UsagePercentChip account={usage} />
      </>}
      line={off
        ? <span data-testid="engine-profile-paused-line">New runs paused{p.pausedTasks ? ` · ${p.pausedTasks} task${p.pausedTasks === 1 ? "" : "s"} paused` : ""} · <span data-testid="engine-profile-usage">{usageText(p.usage)}</span></span>
        : p.problem
        ? <span className="text-destructive" data-testid="engine-profile-problem">Unhealthy · {p.problem}</span>
        : <>
            <span data-testid="engine-profile-sentence">{logos.sentence}</span>
            {" · "}<span data-testid="engine-profile-usage">{usageText(p.usage)}</span>
            {waits.length > 0 && <span className="text-warning" data-testid="engine-profile-waits"> · {waits.length} waiting on a rate limit</span>}
          </>}
      status={<ProfileStatus p={p} gw={gw} />}
      actions={<>
        <ProfileSwitch p={p} busy={busy} onToggle={onToggle} />
        {!p.usage.default && !p.problem && (
          <Button size="icon" variant="ghost" className={iconButton} onClick={onMakeDefault} aria-label={`Make ${p.id} default`} title="Make it the default profile"><Star className="h-3.5 w-3.5" /></Button>
        )}
        {p.editable
          ? <Button size="icon" variant="ghost" className={iconButton} onClick={onEdit} aria-label={`Edit ${p.id}`} title="Edit"><Pencil className="h-3.5 w-3.5" /></Button>
          : <Button size="icon" variant="ghost" className={iconButton} onClick={onAdopt} aria-label={`Adopt ${p.id}`} title="Create a settings copy with the same id (then editable)"><Copy className="h-3.5 w-3.5" /></Button>}
      </>}
    />
  );
}

/** A profile's detail: composition, who uses it, computers, its gateway's budget, rate limits, actions. */
function ProfileDetail({ p, engines, waits, busy, onClose, onEdit, onDelete, onAdopt, onMakeDefault, onFilterGateway, onToggle }: {
  p: ProfileView;
  engines: { profiles: ProfileView[]; gateways: GatewayView[] };
  waits: RateLimitWait[];
  busy: boolean;
  onClose: () => void; onEdit: () => void; onDelete: () => void; onAdopt: () => void; onMakeDefault: () => void; onFilterGateway: (id: string) => void;
  onToggle: (enabled: boolean) => void;
}) {
  const gw = p.gateway ? engines.gateways.find((g) => g.id === p.gateway) : undefined;
  const logos = profileLogos(p, gw);
  return (
    <EngineDetailSheet
      open onOpenChange={(o) => { if (!o) onClose(); }}
      testId="engine-profile-detail"
      icon={<ProfileLogos logos={logos} />}
      title={p.label ?? p.id}
      subtitle={logos.sentence}
      status={<ProfileStatus p={p} gw={gw} />}
      badges={<>
        <ProfileBadge id={p.id} info={profileBadgeInfo(p.id, engines)} />
        <OriginBadge origin={p.origin} />
        {p.version !== undefined && <span className="text-micro text-muted-foreground">v{p.version}</span>}
      </>}
      actions={<>
        {p.editable && (
          <Button size="sm" variant="ghost" className="h-8 text-xs text-destructive" onClick={onDelete} aria-label={`Delete ${p.id}`}><Trash2 className="h-3.5 w-3.5" /> Delete</Button>
        )}
        {!p.usage.default && !p.problem && (
          <Button size="sm" variant="outline" className="h-8 text-xs" onClick={onMakeDefault} aria-label={`Make ${p.id} default`}><Star className="h-3.5 w-3.5" /> Make default</Button>
        )}
        {p.editable
          ? <Button size="sm" className="h-8 text-xs" onClick={onEdit} aria-label={`Edit ${p.id}`}><Pencil className="h-3.5 w-3.5" /> Edit</Button>
          : <Button size="sm" className="h-8 text-xs" onClick={onAdopt} aria-label={`Adopt ${p.id}`} title="Create a settings copy with the same id (then editable)"><Copy className="h-3.5 w-3.5" /> Adopt</Button>}
      </>}
    >
      <EngineDetailBlock label="Safety switch" testId="engine-profile-switch-block">
        <div className="flex items-start gap-3 text-xs">
          <ProfileSwitch p={p} busy={busy} onToggle={onToggle} />
          <p className="text-muted-foreground">
            {!p.editable
              ? "Derived profiles are always enabled. Adopt it to get a settings copy you can disable."
              : p.enabled === false
                ? <>Disabled: new runs naming it (as the default, an agent&apos;s, a mission&apos;s or a task&apos;s profile) are paused, not moved to another engine.{p.pausedTasks ? <> <span className="text-foreground" data-testid="engine-profile-paused-count">{p.pausedTasks} task{p.pausedTasks === 1 ? "" : "s"} paused</span>: they resume when it is enabled again.</> : " Enabling it resumes the tasks paused for it."}</>
                : "Enabled. Turn it off to stop every new run that names it at once; runs already going are not stopped."}
          </p>
        </div>
      </EngineDetailBlock>
      <EngineDetailBlock label="Composition"><Composition p={p} gw={gw} /></EngineDetailBlock>
      {p.problem && <p className="flex items-start gap-1 text-xs text-destructive" data-testid="engine-profile-problem"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />Unhealthy · {p.problem}</p>}
      <div className="grid gap-2 text-xs" data-testid="engine-profile-details">
        <UsedBy p={p} />
        {p.computers?.length ? (
          <p className="flex items-center gap-1 text-muted-foreground" data-testid="engine-profile-computers-line"><Monitor className="h-3 w-3" />Prefers <span className="font-mono text-foreground">{p.computers.join(", ")}</span></p>
        ) : null}
        {gw && (
          <p className="flex flex-wrap items-center gap-1 text-muted-foreground">
            <EngineLogoGlyph logo={gatewayLogo(gw)} size="xs" decorative />
            <button type="button" className="underline-offset-2 hover:underline" onClick={() => onFilterGateway(gw.id)} title="Show the profiles on this gateway">{gw.label ?? gw.id}</button>
            <span>· {gatewayBilling(gw)}</span>
            {gw.credential?.status === "missing" && <span className="text-destructive">· key missing</span>}
          </p>
        )}
        {gw && <BudgetBar g={gw} compact />}
        <RateLimitLine waits={waits} />
      </div>
    </EngineDetailSheet>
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

/** A gateway's status in one pill: key missing, runs held, connected. */
function GatewayStatus({ g }: { g: GatewayView }) {
  if (g.credential?.status === "missing") return <StatusPill tone="destructive" icon={KeyRound} label="Key missing" />;
  if (g.budgetStatus?.holdsNew) return <StatusPill tone="warning" icon={PauseCircle} label="Budget reached" />;
  if (g.credential?.status === "present" || g.kind === "cli-plan" || g.source === "env" || g.source === "oauth") return <StatusPill tone="success" icon={CheckCircle2} label="Connected" />;
  return <StatusPill tone="muted" icon={CircleDashed} label="No key" />;
}

const usedByText = (g: GatewayView) => (g.profiles.length ? `used by ${g.profiles.length} profile${g.profiles.length === 1 ? "" : "s"}` : "used by no profile");

/** A gateway as a compact row: mark, name, kind · billing · how many profiles, status; Edit / Adopt. */
function GatewayRow({ g, filtered, onOpen, onEdit, onAdopt }: {
  g: GatewayView; filtered: boolean; onOpen: () => void; onEdit: () => void; onAdopt?: () => void;
}) {
  const derived = derivedGatewayLabel(g);
  return (
    <EngineRow
      testId={`engine-gateway-${g.id}`}
      openTestId={`engine-gateway-open-${g.id}`}
      openLabel={`Open ${g.id}`}
      onOpen={onOpen}
      className={cn(filtered && "border-primary/40")}
      icon={<EngineLogoTile logo={gatewayLogo(g)} size="sm" />}
      title={g.label ?? g.id}
      chips={derived ? <EngineChip testId="engine-gateway-derived" title="Read-only: from today's configuration">{derived}</EngineChip> : undefined}
      line={<>
        {GATEWAY_KIND_LABELS[g.kind] ?? g.kind} · <span data-testid="engine-gateway-billing">{gatewayBilling(g)}</span> · {usedByText(g)}
        {g.budgetStatus && <> · <span className={cn(g.budgetStatus.percent >= 100 ? "text-destructive" : g.budgetStatus.reached.length ? "text-warning" : "")}>{Math.round(g.budgetStatus.percent)}% of budget</span></>}
      </>}
      status={<GatewayStatus g={g} />}
      actions={g.editable
        ? <Button size="icon" variant="ghost" className={iconButton} onClick={onEdit} aria-label={`Edit ${g.id}`} title="Edit"><Pencil className="h-3.5 w-3.5" /></Button>
        : onAdopt ? <Button size="icon" variant="ghost" className={iconButton} onClick={onAdopt} aria-label={`Adopt ${g.id}`} title="Create a settings gateway with the same id (then editable)"><Copy className="h-3.5 w-3.5" /></Button>
        : undefined}
    />
  );
}

/** A gateway's detail: key, models, budget and levels, rate limits, its profiles, actions. */
function GatewayDetail({ g, waits, onClose, onEdit, onDelete, onAdopt, onFilter }: {
  g: GatewayView; waits: RateLimitWait[];
  onClose: () => void; onEdit: () => void; onDelete: () => void; onAdopt?: () => void; onFilter: () => void;
}) {
  const target = gatewayTarget(g);
  const derived = derivedGatewayLabel(g);
  const models = gatewayModelCatalog(g);
  return (
    <EngineDetailSheet
      open onOpenChange={(o) => { if (!o) onClose(); }}
      testId="engine-gateway-detail"
      icon={<EngineLogoTile logo={gatewayLogo(g)} />}
      title={<>{g.label ?? g.id}{g.label && <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">{g.id}</span>}</>}
      subtitle={[GATEWAY_KIND_LABELS[g.kind] ?? g.kind, target].filter(Boolean).join(" · ")}
      status={<GatewayStatus g={g} />}
      badges={<>
        <Badge variant="outline" className="text-micro font-normal text-muted-foreground">{gatewayBilling(g)}</Badge>
        {derived ? <Badge variant="outline" className="text-micro font-normal text-muted-foreground" title="Read-only: from today's configuration">{derived}</Badge> : <OriginBadge origin={g.origin} />}
      </>}
      actions={<>
        {g.editable && <Button size="sm" variant="ghost" className="h-8 text-xs text-destructive" onClick={onDelete} aria-label={`Delete ${g.id}`}><Trash2 className="h-3.5 w-3.5" /> Delete</Button>}
        {g.editable
          ? <Button size="sm" className="h-8 text-xs" onClick={onEdit} aria-label={`Edit ${g.id}`}><Pencil className="h-3.5 w-3.5" /> Edit</Button>
          : onAdopt ? <Button size="sm" className="h-8 text-xs" onClick={onAdopt} aria-label={`Adopt ${g.id}`} title="Create a settings gateway with the same id (then editable)"><Copy className="h-3.5 w-3.5" /> Adopt</Button>
          : null}
      </>}
    >
      <EngineDetailBlock label="Key">
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"><CredentialLine g={g} /></p>
      </EngineDetailBlock>
      {models.length > 0 && (
        <EngineDetailBlock label="Models">
          <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground" data-testid="engine-gateway-models">
            {models.map((m) => <span key={m} className="rounded-badge bg-muted px-1.5 py-0.5 font-mono text-foreground">{m}</span>)}
          </p>
        </EngineDetailBlock>
      )}
      {g.budgetStatus && <EngineDetailBlock label="Budget"><BudgetBar g={g} /></EngineDetailBlock>}
      <RateLimitLine waits={waits} />
      <button type="button" onClick={onFilter} disabled={!g.profiles.length} data-testid={`engine-gateway-filter-${g.id}`}
        className="inline-flex items-center gap-1 self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:no-underline disabled:opacity-60">
        <Filter className="h-3 w-3" />{g.profiles.length ? `Used by ${g.profiles.length} profile${g.profiles.length === 1 ? "" : "s"}` : "Used by no profile"}
      </button>
    </EngineDetailSheet>
  );
}

/** A harness as a compact row: its mark, what it is, how many profiles run on it; its settings, a new profile on it. */
function HarnessRow({ harness, profiles, onNewProfile }: { harness: EngineHarness; profiles: ProfileView[]; onNewProfile: () => void }) {
  const on = profiles.filter((p) => p.harness === harness);
  return (
    <EngineRow
      testId={`engine-harness-${harness}`}
      icon={<EngineLogoTile logo={harnessLogo(harness)} size="sm" />}
      title={HARNESS_LABELS[harness]}
      line={<span title={HARNESS_HINTS[harness]}>{harness === "polpo" ? "Polpo's own engine" : harness === "cli" ? "Official CLI on a person's plan" : "Agent harness"} · {HARNESS_HINTS[harness]}</span>}
      status={on.length
        ? <StatusPill tone="success" icon={CheckCircle2} label={`${on.length} profile${on.length === 1 ? "" : "s"}`} />
        : <StatusPill tone="muted" icon={CircleDashed} label="No profile" />}
      actions={<>
        {harness !== "polpo" && (
          <Button asChild size="icon" variant="ghost" className={iconButton}>
            <Link to="/config?section=harnesses" aria-label={`${HARNESS_LABELS[harness]} settings`} title="Settings"><Settings2 className="h-3.5 w-3.5" /></Link>
          </Button>
        )}
        <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={onNewProfile} data-testid={`engine-harness-new-${harness}`} aria-label={`New profile on ${HARNESS_LABELS[harness]}`}><Plus className="h-3 w-3" /><span className="hidden sm:inline"> Profile</span></Button>
      </>}
    />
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
  const { engines, isLoading, error, refetch, saveProfile, deleteProfile, saveGateway, deleteGateway, setDefaultProfile, setProfileEnabled } = useEngines();
  // Rate-limit waits are on pending tasks only: their slim rows (bounded page), plus the live
  // store's pending ones (SSE moves a task back to pending when it hits a limit). Never every task.
  const { tasks: pendingRows } = useTasksInfinite<TaskSlim>({ status: "pending", slim: true, limit: 500, counts: false });
  const { tasks: livePending } = useTasks({ status: "pending" }, { enabled: false });
  const tasks = useMemo(() => {
    const live = new Set(livePending.map((t) => t.id));
    return [...livePending, ...pendingRows.filter((t) => !live.has(t.id))];
  }, [livePending, pendingRows]);
  const { accounts: usageAccounts } = useSubscriptionUsage();
  const usageOfProfile = (id: string) => usageAccounts.find((a) => a.profiles.includes(id));
  const [computers, setComputers] = useState<string[]>([]);
  const [editProfile, setEditProfile] = useState<Editing<ProfileView>>(null);
  const [editGateway, setEditGateway] = useState<Editing<ModelGateway>>(null);
  const [deleting, setDeleting] = useState<Deleting>(null);
  const [disabling, setDisabling] = useState<Disabling>(null);
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [gatewayFilter, setGatewayFilter] = useState<string | null>(null);
  const [tab, setTab] = useState<EnginesTab>("profiles");
  // the item whose detail is open (looked up live, so the sheet follows SSE updates)
  const [openItem, setOpenItem] = useState<{ kind: "profile" | "gateway"; id: string } | null>(null);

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
  const switchTo = async (id: string, enabled: boolean) => {
    setSwitching(true);
    try {
      const r = await setProfileEnabled(id, enabled);
      toast.success(enabled
        ? `Profile ${id} enabled${r.resumed.length ? `: ${r.resumed.length} paused task${r.resumed.length === 1 ? "" : "s"} resumed` : ""}`
        : `Profile ${id} disabled: new runs on it are paused`);
      setDisabling(null);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSwitching(false);
    }
  };
  // disabling one in use asks first, listing who uses it
  const toggle = (p: ProfileView, enabled: boolean) => {
    const users = profileUsers(p.usage);
    if (!enabled && users.length) setDisabling({ id: p.id, users });
    else void switchTo(p.id, enabled);
  };
  const makeDefault = (id: string | null) => void setDefaultProfile(id).then(
    () => {
      toast.success(id ? `Default profile ${id}` : "No default profile");
      if (id && engines.profiles.find((p) => p.id === id)?.enabled === false) toast.warning(`${id} is disabled: the runs it is the default for are paused until it is enabled`);
    },
    (err: Error) => toast.error(err.message),
  );
  const filterBy = (id: string | null) => { setGatewayFilter(id); if (id) setTab("profiles"); };

  const filterGw = gatewayFilter ? engines.gateways.find((g) => g.id === gatewayFilter) : undefined;
  const profiles = [...engines.profiles]
    .filter((p) => !gatewayFilter || p.gateway === gatewayFilter)
    .sort((a, b) => Number(b.usage.default) - Number(a.usage.default));
  const gatewayOf = (id?: string) => (id ? engines.gateways.find((g) => g.id === id) : undefined);
  const adoptGateway = (g: GatewayView) => (g.source === "env" || g.source === "oauth" ? undefined : () => setEditGateway({ mode: "create", initial: { ...g, source: "settings" } }));
  const shownProfile = openItem?.kind === "profile" ? engines.profiles.find((p) => p.id === openItem.id) : undefined;
  const shownGateway = openItem?.kind === "gateway" ? gatewayOf(openItem.id) : undefined;
  // an action that opens a dialog closes the sheet first (one dialog at a time)
  const fromSheet = (fn: () => void) => () => { setOpenItem(null); fn(); };
  const missingKeys = engines.gateways.filter((g) => g.credential?.status === "missing").length;
  const held = engines.gateways.filter((g) => g.budgetStatus?.holdsNew).length;

  return (
    <div className="space-y-6" data-testid="engines-settings">
      <p className="text-caption text-muted-foreground">
        One agent, several engines: a profile composes a harness, the gateway its model requests go through, a model and parameters.
        An agent, a mission, a task or a single run picks a profile; the agent keeps its identity, skills, vault and computers.
      </p>
      {engines.warnings.map((w) => <p key={w} className="flex items-start gap-1 text-caption text-warning"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{w}</p>)}

      <Tabs value={tab} onValueChange={(v) => setTab(v as EnginesTab)} className="gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <TabsList className="max-w-full overflow-x-auto">
            <TabsTrigger value="profiles" data-testid="engine-tab-profiles">Profiles ({engines.profiles.length})</TabsTrigger>
            <TabsTrigger value="gateways" data-testid="engine-tab-gateways"><Server className="h-3.5 w-3.5" /> Gateways ({engines.gateways.length})</TabsTrigger>
            <TabsTrigger value="harnesses" data-testid="engine-tab-harnesses">Harnesses ({ENGINE_HARNESSES.length})</TabsTrigger>
            <TabsTrigger value="usage" data-testid="engine-tab-usage">Usage ({usageAccounts.length})</TabsTrigger>
          </TabsList>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button size="sm" variant={tab === "gateways" ? "default" : "outline"} className="h-8 text-xs" onClick={() => setEditGateway({ mode: "create" })} data-testid="engine-gateway-new"><Plus className="h-3.5 w-3.5" /> New gateway</Button>
            <Button size="sm" variant={tab === "gateways" ? "outline" : "default"} className="h-8 text-xs" onClick={() => setEditProfile({ mode: "create" })} data-testid="engine-profile-new"><Plus className="h-3.5 w-3.5" /> New profile</Button>
          </div>
        </div>

        <TabsContent value="profiles" forceMount className="space-y-3 data-[state=inactive]:hidden" data-testid="engine-profiles">
          <InstanceDefaultProfile engines={engines} onChange={makeDefault} selectClassName={selectClass} />
          {gatewayFilter && (
            <p className="flex flex-wrap items-center gap-2 rounded-md bg-muted/50 px-2 py-1.5 text-xs" data-testid="engine-profile-filter">
              <Filter className="h-3 w-3 text-muted-foreground" />
              Profiles on gateway <span className="font-medium">{filterGw?.label ?? gatewayFilter}</span>
              <span className="text-muted-foreground">({profiles.length} of {engines.profiles.length})</span>
              <Button size="sm" variant="ghost" className="ml-auto h-6 px-2 text-xs" onClick={() => setGatewayFilter(null)} data-testid="engine-profile-filter-clear"><X className="h-3 w-3" /> Show all</Button>
            </p>
          )}
          {profiles.length === 0 ? <p className="text-caption text-muted-foreground">{gatewayFilter ? "No profile uses this gateway." : "No profiles yet."}</p> : (
            <div className={listClass}>
              {profiles.map((p) => (
                <ProfileRow key={p.id} p={p} gw={gatewayOf(p.gateway)} waits={waits.get(p.id) ?? []} busy={switching} usage={usageOfProfile(p.id)}
                  onToggle={(on) => toggle(p, on)}
                  onOpen={() => setOpenItem({ kind: "profile", id: p.id })}
                  onEdit={() => setEditProfile({ mode: "edit", initial: p })}
                  onAdopt={() => setEditProfile({ mode: "create", initial: adoptedProfile(p) })}
                  onMakeDefault={() => makeDefault(p.id)} />
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="gateways" forceMount className="space-y-3 data-[state=inactive]:hidden" data-testid="engine-gateways">
          <p className="flex flex-wrap gap-x-2 text-caption text-muted-foreground" data-testid="engine-gateways-summary">
            <span>{engines.gateways.length}</span>
            {missingKeys > 0 && <span className="text-destructive">{missingKeys} key{missingKeys === 1 ? "" : "s"} missing</span>}
            {held > 0 && <span className="text-warning">{held} holding new runs</span>}
          </p>
          <p className="text-caption text-muted-foreground">Where model requests go and how they authenticate, with a monthly budget and rate limits. Keys stay in the vault.</p>
          {engines.gateways.length === 0 ? <p className="text-caption text-muted-foreground">No gateways yet.</p> : (
            <div className={listClass}>
              {engines.gateways.map((g) => (
                <GatewayRow key={g.id} g={g} filtered={gatewayFilter === g.id}
                  onOpen={() => setOpenItem({ kind: "gateway", id: g.id })}
                  onEdit={() => setEditGateway({ mode: "edit", initial: g })}
                  {...(adoptGateway(g) ? { onAdopt: adoptGateway(g) } : {})} />
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="usage" className="space-y-3" data-testid="engine-usage">
          <SubscriptionUsagePanel profiles={engines.profiles} />
        </TabsContent>

        <TabsContent value="harnesses" forceMount className="space-y-3 data-[state=inactive]:hidden" data-testid="engine-harnesses">
          <p className="text-caption text-muted-foreground">The runtimes a profile runs on. Their sign-ins and keys are in Settings → Harnesses.</p>
          <div className={listClass}>
            {ENGINE_HARNESSES.map((h) => (
              <HarnessRow key={h} harness={h} profiles={engines.profiles} onNewProfile={() => setEditProfile({ mode: "create", initial: { harness: h } })} />
            ))}
          </div>
        </TabsContent>
      </Tabs>

      {shownProfile && (
        <ProfileDetail p={shownProfile} engines={engines} waits={waits.get(shownProfile.id) ?? []} busy={switching}
          onToggle={(on) => { if (!on && profileUsers(shownProfile.usage).length) setOpenItem(null); toggle(shownProfile, on); }}
          onClose={() => setOpenItem(null)}
          onEdit={fromSheet(() => setEditProfile({ mode: "edit", initial: shownProfile }))}
          onDelete={fromSheet(() => setDeleting({ kind: "profile", id: shownProfile.id }))}
          onAdopt={fromSheet(() => setEditProfile({ mode: "create", initial: adoptedProfile(shownProfile) }))}
          onMakeDefault={() => makeDefault(shownProfile.id)}
          onFilterGateway={(id) => { setOpenItem(null); filterBy(id); }} />
      )}
      {shownGateway && (
        <GatewayDetail g={shownGateway} waits={gatewayWaits(shownGateway)}
          onClose={() => setOpenItem(null)}
          onEdit={fromSheet(() => setEditGateway({ mode: "edit", initial: shownGateway }))}
          onDelete={fromSheet(() => setDeleting({ kind: "gateway", id: shownGateway.id }))}
          onFilter={fromSheet(() => filterBy(gatewayFilter === shownGateway.id ? null : shownGateway.id))}
          {...(adoptGateway(shownGateway) ? { onAdopt: fromSheet(adoptGateway(shownGateway)!) } : {})} />
      )}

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
        open={!!disabling}
        onOpenChange={(o) => { if (!o) setDisabling(null); }}
        title={`Disable ${disabling?.id}?`}
        description={disabling ? (
          <span className="block space-y-2" data-testid="engine-profile-disable-confirm">
            <span className="block">New runs will be paused for:</span>
            <span className="block">
              {disabling.users.map((u) => <span key={u} className="block font-medium text-foreground" data-testid="engine-profile-disable-user">{u}</span>)}
            </span>
            <span className="block">They are not moved to another engine: their tasks wait, paused, and resume when you enable it again. Runs already going are not stopped.</span>
          </span>
        ) : ""}
        confirmLabel="Disable"
        destructive
        loading={switching}
        onConfirm={() => { if (disabling) void switchTo(disabling.id, false); }}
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

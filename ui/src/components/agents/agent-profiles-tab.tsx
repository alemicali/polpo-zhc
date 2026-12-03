/**
 * The agent's engine profiles (Settings → Engines, docs/engine-profiles.md), on its own page:
 *
 * Everything is a compact row in the look of the agent's connectors (agent-connectors-section.tsx):
 * the marks, the name, one line, a status pill and a small action; the name opens the detail sheet.
 *
 * - "Runs on now": the resolved engine (POST /engines/resolve { agent }) with the marks of its
 *   harness, gateway and model maker. Named after its profile when `resolved.profile` is set; unset (a
 *   level replaced harness, gateway or model without naming a profile) it is a custom engine — the
 *   agent's own. Its detail: harness, gateway, model, effort, where it comes from and the selection trace;
 * - the profiles it can use: a profile can be the agent's default (agent.engineProfile) or picked
 *   per task (task.engineOverride.profile), so every profile is listed, in two sub-tabs with their
 *   counts — "Used by this agent" (the default tab: its default, its open tasks', the ones its tasks
 *   ran on, the ones naming it) and "Also available". A row: the profile's marks, its name, "Codex on
 *   the ChatGPT plan with GPT-6.2 Sol" (or why it is unhealthy for this agent: resolved with run:
 *   { profile }), a Healthy / Unhealthy / Disabled pill, "Set as default" (PATCH /agents/:name
 *   { engineProfile }; a disabled profile can be set, with a warning). Its detail: the engine, its
 *   preferred computers against the agent's, this agent's open tasks on it.
 * - A disabled profile (its safety switch, Settings → Engines) is greyed out with a "disabled" chip;
 *   when the engine it runs on now names one, "Runs on now" warns that its new runs are paused.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Cpu, Loader2, PauseCircle, Route, Settings2 } from "lucide-react";
import { useEngineResolution, useEngines, usePolpo } from "@polpo-ai/react";
import type { GatewayView } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SectionHeader } from "@/components/shared/section-header";
import { ProfileLogos } from "@/components/shared/engine-logo";
import { EngineChip, EngineRow } from "@/components/shared/engine-row";
import { EngineDetailBlock, EngineDetailSheet } from "@/components/shared/engine-detail-sheet";
import { StatusPill } from "@/components/connectors/connector-bits";
import { HARNESS_LABELS, effectiveProfile, traceRows } from "@/lib/engines";
import { agentComputersOf, agentProfileRows, type AgentProfileRow } from "@/lib/agent-profiles";
import { profileLogos } from "@/lib/engine-logos";
import { harnessesApi } from "@/lib/harnesses-api";
import { cn } from "@/lib/utils";
import { useAgentDetail } from "./agent-detail-context";

type Check = { state: "checking" } | { state: "ok" } | { state: "problem"; problem: string } | { state: "disabled" };

// ── Current engine ──

function CurrentEngine({ agentName }: { agentName: string }) {
  const { resolution, isLoading, error } = useEngineResolution({ agent: agentName });
  const { engines } = useEngines();
  const r = resolution?.resolved;
  const gw = r?.gateway ? engines.gateways.find((g) => g.id === r.gateway) : undefined;
  const gateway = r?.gateway ? gw?.label ?? r.gateway : undefined;
  const problem = resolution?.problem ?? r?.problem;
  // the safety switch: a disabled profile in its cascade pauses its new runs
  const disabled = r?.disabledProfiles?.length ? r.disabledProfiles : undefined;
  const pill = disabled
    ? <span data-testid="agent-current-disabled" className="inline-flex shrink-0"><StatusPill tone="warning" icon={PauseCircle} label="Disabled" /></span>
    : problem
      ? <StatusPill tone="destructive" icon={AlertTriangle} label="Unhealthy" />
      : <StatusPill tone="success" icon={CheckCircle2} label="In use" />;
  const disabledText = disabled ? `Profile ${disabled.join(", ")} ${disabled.length === 1 ? "is" : "are"} disabled: this agent's new runs are paused until it is enabled again (Settings → Engines)` : undefined;
  const rows = traceRows(r?.trace);
  const [open, setOpen] = useState(false);
  const source = effectiveProfile(r);
  const gatewayInfo = gw ?? resolution?.snapshot?.gatewayInfo;
  const logos = r ? profileLogos({ harness: r.harness, ...(r.model ? { model: r.model } : {}) }, gatewayInfo) : undefined;
  return (
    <section aria-label="Current engine" className="space-y-2" data-testid="agent-current-engine">
      <h4 className="text-xs font-medium">Runs on now</h4>
      {isLoading && !resolution ? (
        <p className="flex items-center gap-2 text-caption text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Resolving its engine…</p>
      ) : error ? (
        <p className="text-caption text-destructive">{error.message}</p>
      ) : !r || !logos ? (
        <p className="text-caption text-muted-foreground">Unknown</p>
      ) : (
        <>
          <EngineRow
            testId="agent-current-row"
            openTestId="agent-current-open"
            openLabel="Open the engine it runs on now"
            onOpen={() => setOpen(true)}
            className={cn(disabled ? "border-warning/40" : problem && "border-destructive/30")}
            icon={<ProfileLogos logos={logos} size="sm" />}
            title={<span data-testid="agent-current-name">{source.profile ?? "Custom engine"}</span>}
            line={disabled
              ? <span className="text-warning" data-testid="agent-current-disabled-warning">{disabledText}</span>
              : problem ? <span className="text-destructive">Unhealthy · {problem}</span> : <span data-testid="agent-current-sentence">{logos.sentence}</span>}
            status={pill}
          />
          <EngineDetailSheet
            open={open} onOpenChange={setOpen}
            testId="agent-current-detail"
            icon={<ProfileLogos logos={logos} />}
            title={source.profile ?? "Custom engine"}
            subtitle={logos.sentence}
            status={pill}
          >
            {disabledText && <p className="flex items-start gap-1.5 text-caption text-warning"><PauseCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{disabledText}. Runs already going are not stopped.</p>}
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
              <div className="min-w-0"><dt className="text-label text-muted-foreground">Harness</dt><dd className="truncate" data-testid="agent-current-harness">{HARNESS_LABELS[r.harness] ?? r.harness}</dd></div>
              <div className="min-w-0"><dt className="text-label text-muted-foreground">Gateway</dt><dd className="truncate" data-testid="agent-current-gateway">{gateway ?? "—"}</dd></div>
              <div className="min-w-0"><dt className="text-label text-muted-foreground">Model</dt><dd className="truncate font-mono" data-testid="agent-current-model">{r.model ?? "default"}</dd></div>
              <div className="min-w-0"><dt className="text-label text-muted-foreground">Effort</dt><dd className="truncate">{r.params?.effort ?? "default"}</dd></div>
            </dl>
            <p className="text-caption text-muted-foreground" data-testid="agent-current-source">
              {source.profile
                ? <>From profile <span className="font-mono text-foreground">{source.profile}</span>{source.overrides.length ? `, changed at the ${source.overrides.join(", ")} level` : ""}.</>
                : "Custom: the agent's own engine (no profile sets its harness)."}
              {resolution?.computers?.length ? ` Computers: ${resolution.computers.join(", ")}.` : ""}
            </p>
            {rows.length > 0 && (
              <EngineDetailBlock label="How it was chosen (later levels win)">
                <ol className="space-y-0.5 text-caption" data-testid="agent-current-trace">
                  {rows.map((t, i) => (
                    <li key={`${t.level}-${i}`} className="flex gap-2"><span className="w-28 shrink-0 text-muted-foreground">{t.label}</span><span className="min-w-0 break-words font-mono">{t.choice}</span></li>
                  ))}
                </ol>
              </EngineDetailBlock>
            )}
            {problem && !disabled && <p className="flex items-start gap-1.5 text-caption text-destructive"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />Unhealthy · {problem}</p>}
            {r.warnings?.length ? <p className="text-caption text-warning">{r.warnings.join(" · ")}</p> : null}
          </EngineDetailSheet>
        </>
      )}
    </section>
  );
}

// ── Profiles ──

function CheckPill({ check }: { check: Check | undefined }) {
  if (!check || check.state === "checking") return <StatusPill tone="muted" icon={Loader2} label="Checking" busy />;
  if (check.state === "disabled") return <span data-testid="profile-disabled" title="Disabled: new runs naming it are paused" className="inline-flex shrink-0"><StatusPill tone="muted" icon={PauseCircle} label="Disabled" /></span>;
  if (check.state === "ok") return <span data-testid="profile-healthy" className="inline-flex shrink-0"><StatusPill tone="success" icon={CheckCircle2} label="Healthy" /></span>;
  return <span data-testid="profile-unhealthy" title={check.problem} className="inline-flex shrink-0"><StatusPill tone="destructive" icon={AlertTriangle} label="Unhealthy" /></span>;
}

/** Why "Set as default" is off (an unhealthy profile), or the warning a disabled one carries. */
const defaultTitle = (check: Check | undefined): string | undefined =>
  check?.state === "problem" ? `Unhealthy · ${check.problem}`
    : check?.state === "disabled" ? "Disabled: it can be its default, but its new runs are paused until the profile is enabled" : undefined;

function ProfileRow({ row, check, gateway, onSetDefault, busy, onOpen }: {
  row: AgentProfileRow;
  check: Check | undefined;
  gateway?: GatewayView;
  onSetDefault: (id: string | null) => void;
  busy: boolean;
  onOpen: () => void;
}) {
  const p = row.profile;
  const usable = check?.state !== "problem";
  const off = check?.state === "disabled";
  const logos = profileLogos(p, gateway);
  return (
    <li className="flex min-w-0" data-testid={`agent-profile-${p.id}`} data-usable={check?.state === "checking" ? undefined : String(usable)} data-disabled={off ? "true" : undefined}>
      <EngineRow
        className={cn("w-full", off && "bg-muted/40")}
        openTestId={`agent-profile-open-${p.id}`}
        openLabel={`Open ${p.id}`}
        onOpen={onOpen}
        icon={<span className={cn("inline-flex shrink-0", off && "opacity-50 grayscale")}><ProfileLogos logos={logos} size="sm" /></span>}
        title={<span className={cn(off && "text-muted-foreground")}>{p.label ?? p.id}</span>}
        chips={<>
          {off && <EngineChip testId={`agent-profile-disabled-chip-${p.id}`} title="New runs naming it are paused">disabled</EngineChip>}
          {row.isCurrent && <EngineChip tone="primary">In use now</EngineChip>}
          {row.isDefault && <EngineChip>Agent default</EngineChip>}
        </>}
        line={check?.state === "problem"
          ? <span className="text-destructive" data-testid={`agent-profile-problem-${p.id}`}>{check.problem}</span>
          : <span data-testid={`agent-profile-sentence-${p.id}`}>{logos.sentence}</span>}
        status={<CheckPill check={check} />}
        actions={row.isDefault ? (
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={() => onSetDefault(null)}>Clear default</Button>
        ) : (
          <span className="inline-flex" title={defaultTitle(check)}>
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busy || !usable} onClick={() => onSetDefault(p.id)} data-testid={`agent-profile-default-${p.id}`}
              aria-label={`Set ${p.id} as default`}>
              <span className="sm:hidden">Default</span><span className="hidden sm:inline">Set as default</span>
            </Button>
          </span>
        )}
      />
    </li>
  );
}

/** A profile's detail for this agent: its engine, whether it can run, computers, this agent's tasks on it. */
function ProfileDetail({ row, check, gateway, agentComputers, onSetDefault, busy, onClose }: {
  row: AgentProfileRow;
  check: Check | undefined;
  gateway?: GatewayView;
  agentComputers: string[];
  onSetDefault: (id: string | null) => void;
  busy: boolean;
  onClose: () => void;
}) {
  const p = row.profile;
  const usable = check?.state !== "problem";
  const logos = profileLogos(p, gateway);
  return (
    <EngineDetailSheet
      open onOpenChange={(o) => { if (!o) onClose(); }}
      testId="agent-profile-detail"
      icon={<ProfileLogos logos={logos} />}
      title={<>{p.label ?? p.id}{p.label && p.label !== p.id && <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">{p.id}</span>}</>}
      subtitle={logos.sentence}
      status={<CheckPill check={check} />}
      badges={<>
        {row.isCurrent && <Badge className="text-micro">In use now</Badge>}
        {row.isDefault && <Badge variant="secondary" className="text-micro">Agent default</Badge>}
      </>}
      actions={row.isDefault ? (
        <Button size="sm" variant="ghost" className="h-8 text-xs" disabled={busy} onClick={() => onSetDefault(null)}>Clear default</Button>
      ) : (
        <span className="inline-flex" title={defaultTitle(check)}>
          <Button size="sm" className="h-8 text-xs" disabled={busy || !usable} onClick={() => onSetDefault(p.id)}>Set as default</Button>
        </span>
      )}
    >
      {check?.state === "disabled" && (
        <p className="flex items-start gap-1.5 text-caption text-warning" data-testid={`agent-profile-disabled-${p.id}`}>
          <PauseCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />Disabled: new runs naming it are paused until it is enabled again (Settings → Engines). It can still be set as the default, to have it ready.
        </p>
      )}
      <EngineDetailBlock label="Engine">
        <p className="text-xs" data-testid={`agent-profile-engine-${p.id}`}>
          {[HARNESS_LABELS[p.harness] ?? p.harness, gateway?.label ?? p.gateway, p.model, p.params?.effort ? `effort ${p.params.effort}` : ""].filter(Boolean).join(" · ")}
        </p>
      </EngineDetailBlock>
      {check?.state === "problem" && <p className="text-caption text-destructive">Unhealthy · {check.problem}</p>}
      <div className="space-y-1 text-caption text-muted-foreground" data-testid={`agent-profile-details-${p.id}`}>
        <p className="flex items-start gap-1">
          <Cpu className="mt-0.5 h-3 w-3 shrink-0" />
          <span>
            {p.computers?.length
              ? row.sharedComputers.length
                ? <>Preferred computers: {p.computers.join(", ")} · this agent has {row.sharedComputers.join(", ")}</>
                : <>Preferred computers: {p.computers.join(", ")} · none is this agent&apos;s (it runs on {agentComputers[0]})</>
              : "No preferred computer: runs on the agent's"}
          </span>
        </p>
        <p data-testid={`agent-profile-open-tasks-${p.id}`}>
          {row.openTasks.length ? `${row.openTasks.length} open task${row.openTasks.length === 1 ? "" : "s"} of this agent` : "No open task of this agent"}
          {row.ranTasks ? ` · ran ${row.ranTasks} of its task${row.ranTasks === 1 ? "" : "s"}` : ""}
        </p>
        {row.openTasks.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {row.openTasks.map((t) => (
              <Link key={t.id} to={`/tasks/${encodeURIComponent(t.id)}`} className="max-w-48 truncate rounded-badge border px-1.5 py-0.5 hover:bg-muted/50" title={t.title}>{t.title}</Link>
            ))}
          </div>
        )}
      </div>
    </EngineDetailSheet>
  );
}

type ProfilesTab = "related" | "others";

export function AgentProfilesTab() {
  const { state: { agent, sortedTasks }, actions: { refetch }, meta: { agentName } } = useAgentDetail();
  const { engines, isLoading, error, refetch: refetchEngines } = useEngines();
  const { resolution, refetch: refetchResolution } = useEngineResolution({ agent: agentName });
  const { client } = usePolpo();
  const clientRef = useRef(client);
  clientRef.current = client;
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<ProfilesTab>("related");
  // the profile whose detail is open (looked up live in the rows)
  const [openId, setOpenId] = useState<string | null>(null);
  const agentLike = agent as typeof agent & { engineProfile?: unknown; computers?: string[]; defaultComputer?: string };
  const agentComputers = agentComputersOf(agentLike);
  // what it runs: a profile only when the server says so (unset: a custom engine)
  const current = effectiveProfile(resolution?.resolved).profile ?? undefined;
  const rows = useMemo(() => agentProfileRows(engines.profiles, agentLike, sortedTasks, current), [engines.profiles, agentLike, sortedTasks, current]);
  const ids = engines.profiles.map((p) => `${p.id}${p.enabled === false ? ":off" : ""}`).join(",");

  // can each profile run for this agent? the server resolves it as a run-level choice
  useEffect(() => {
    let cancelled = false;
    const profiles = engines.profiles;
    setChecks(Object.fromEntries(profiles.map((p): [string, Check] => [p.id,
      p.enabled === false ? { state: "disabled" } : p.problem ? { state: "problem", problem: p.problem } : { state: "checking" }])));
    for (const p of profiles) {
      if (p.problem || p.enabled === false) continue;
      clientRef.current.resolveEngine({ agent: agentName, run: { profile: p.id } }).then(
        (r) => {
          const problem = r.problem ?? r.resolved?.problem;
          if (!cancelled) setChecks((c) => ({ ...c, [p.id]: problem ? { state: "problem", problem } : { state: "ok" } }));
        },
        (e: Error) => { if (!cancelled) setChecks((c) => ({ ...c, [p.id]: { state: "problem", problem: e.message } })); },
      );
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-check when the set of profiles (or their switches) changes
  }, [agentName, ids]);

  const setDefault = async (id: string | null) => {
    setBusy(true);
    try {
      await harnessesApi.setEngineProfile(agentName, id);
      await Promise.all([refetch(), refetchEngines(), refetchResolution()]);
      toast.success(id ? `${agentName} now runs on profile ${id}` : `${agentName} runs on its own engine`);
      if (id && engines.profiles.find((p) => p.id === id)?.enabled === false) toast.warning(`${id} is disabled: ${agentName}'s new runs are paused until it is enabled`);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const related = rows.filter((r) => r.related);
  const others = rows.filter((r) => !r.related);
  const gatewayOf = (id?: string) => (id ? engines.gateways.find((g) => g.id === id) : undefined);
  const list = (items: AgentProfileRow[], testId: string) => (
    <ul className="space-y-1.5" data-testid={testId}>
      {items.map((r) => (
        <ProfileRow key={r.profile.id} row={r} check={checks[r.profile.id]} gateway={gatewayOf(r.profile.gateway)}
          onOpen={() => setOpenId(r.profile.id)} onSetDefault={(id) => void setDefault(id)} busy={busy} />
      ))}
    </ul>
  );
  const shown = openId ? rows.find((r) => r.profile.id === openId) : undefined;

  return (
    <Card className="gap-0 border-border/40 bg-card/80 py-0" data-testid="agent-profiles-tab">
      <CardContent className="space-y-5 px-4 py-4">
        <SectionHeader
          title="Engine profiles"
          icon={Route}
          actions={<Link to="/config?section=engines" className="inline-flex items-center gap-1 text-caption text-muted-foreground underline hover:text-foreground"><Settings2 className="h-3 w-3" /> Settings → Engines</Link>}
          className="mb-0"
        />
        <p className="text-caption text-muted-foreground">
          A profile is a ready-made engine: harness, gateway, model and parameters. The agent can have one as its default, and any task can pick another one for itself.
        </p>
        <CurrentEngine agentName={agentName} />
        {isLoading && !engines.profiles.length ? (
          <p className="flex items-center gap-2 text-caption text-muted-foreground" data-testid="agent-profiles-loading"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading profiles…</p>
        ) : error ? (
          <p className="text-caption text-destructive">{error.message}</p>
        ) : !rows.length ? (
          <p className="py-4 text-center text-sm text-muted-foreground" data-testid="agent-profiles-empty">
            No engine profiles yet. Create one in <Link to="/config?section=engines" className="underline">Settings → Engines</Link>.
          </p>
        ) : (
          <Tabs value={tab} onValueChange={(v) => setTab(v as ProfilesTab)} className="gap-3">
            <TabsList className="max-w-full overflow-x-auto">
              <TabsTrigger value="related" data-testid="agent-profiles-tab-related">Used by this agent ({related.length})</TabsTrigger>
              <TabsTrigger value="others" data-testid="agent-profiles-tab-others">Also available ({others.length})</TabsTrigger>
            </TabsList>
            <TabsContent value="related" forceMount className="space-y-2 data-[state=inactive]:hidden" aria-label="Profiles this agent uses">
              {related.length ? list(related, "agent-profiles-related") : (
                <p className="text-caption text-muted-foreground">None yet: it runs on its own engine and no task of it picked a profile.</p>
              )}
            </TabsContent>
            <TabsContent value="others" forceMount className="space-y-2 data-[state=inactive]:hidden" aria-label="Other profiles">
              <p className="text-caption text-muted-foreground">Any of these can be its default or be picked for one of its tasks.</p>
              {others.length ? list(others, "agent-profiles-others") : (
                <p className="text-caption text-muted-foreground">Every profile is already used by this agent.</p>
              )}
            </TabsContent>
          </Tabs>
        )}
        {shown && (
          <ProfileDetail row={shown} check={checks[shown.profile.id]} gateway={gatewayOf(shown.profile.gateway)} agentComputers={agentComputers}
            onSetDefault={(id) => void setDefault(id)} busy={busy} onClose={() => setOpenId(null)} />
        )}
      </CardContent>
    </Card>
  );
}

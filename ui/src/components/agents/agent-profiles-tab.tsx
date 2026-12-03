/**
 * The agent's engine profiles (Settings → Engines, docs/engine-profiles.md), on its own page:
 *
 * - the engine it runs on now: the resolved one (POST /engines/resolve { agent }) with harness,
 *   gateway, model, effort and the selection trace of the cascade;
 * - the profiles it can use: a profile can be the agent's default (agent.engineProfile) or picked
 *   per task (task.engineOverride.profile), so every profile is listed — first the ones this agent
 *   uses (its default, its open tasks', the ones its tasks ran on, the ones naming it), then the
 *   others. For each: harness · gateway · model, whether it can run for this agent (resolved with
 *   run: { profile }), its preferred computers against the agent's, and this agent's open tasks
 *   on it; "Set as default" saves it as the agent's profile (PATCH /agents/:name { engineProfile }).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Cpu, Loader2, Route, Settings2 } from "lucide-react";
import { useEngineResolution, useEngines, usePolpo } from "@polpo-ai/react";
import type { ProfileView, Task } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { SectionHeader } from "@/components/shared/section-header";
import { HARNESS_LABELS, agentProfileId, taskProfileOf, traceRows } from "@/lib/engines";
import { harnessesApi } from "@/lib/harnesses-api";
import { useAgentDetail } from "./agent-detail-context";

const FINAL = new Set(["done", "failed", "cancelled"]);

type Check = { state: "checking" } | { state: "ok" } | { state: "problem"; problem: string };

/** The computers an agent can run on: its own list, its default, and this server. */
export function agentComputersOf(agent: { computers?: string[]; defaultComputer?: string }): string[] {
  return [...new Set([...(agent.computers ?? []), ...(agent.defaultComputer ? [agent.defaultComputer] : []), "host"])];
}

export interface AgentProfileRow {
  profile: ProfileView;
  /** This agent's open tasks set to it. */
  openTasks: Array<{ id: string; title: string }>;
  /** This agent's tasks whose runs used it. */
  ranTasks: number;
  isDefault: boolean;
  isCurrent: boolean;
  namesAgent: boolean;
  /** The profile's preferred computers that are the agent's too. */
  sharedComputers: string[];
  related: boolean;
}

/** Every profile with what it means for this agent; the related ones first. */
export function agentProfileRows(
  profiles: ReadonlyArray<ProfileView>,
  agent: { name: string; engineProfile?: unknown; computers?: string[]; defaultComputer?: string },
  tasks: ReadonlyArray<Task>,
  currentProfile?: string,
): AgentProfileRow[] {
  const defaultId = agentProfileId(agent);
  const computers = agentComputersOf(agent);
  const rows = profiles.map((p) => {
    const usageIds = new Set(p.usage?.tasks.map((t) => t.id) ?? []);
    const openTasks = tasks
      .filter((t) => !FINAL.has(t.status) && (usageIds.has(t.id) || t.engineOverride?.profile === p.id || t.engineOverride?.run?.profile === p.id))
      .map((t) => ({ id: t.id, title: t.title }));
    const ranTasks = tasks.filter((t) => t.runs?.some((r) => r.profile === p.id) || (taskProfileOf(t)?.source === "run" && taskProfileOf(t)?.profile === p.id)).length;
    const isDefault = defaultId === p.id;
    const isCurrent = currentProfile === p.id;
    const namesAgent = !!p.usage?.agents.includes(agent.name);
    const sharedComputers = (p.computers ?? []).filter((c) => computers.includes(c));
    return {
      profile: p, openTasks, ranTasks, isDefault, isCurrent, namesAgent, sharedComputers,
      related: isDefault || isCurrent || namesAgent || openTasks.length > 0 || ranTasks > 0,
    };
  });
  const rank = (r: AgentProfileRow) => (r.isCurrent ? 0 : r.isDefault ? 1 : r.related ? 2 : 3);
  return rows.sort((a, b) => rank(a) - rank(b) || a.profile.id.localeCompare(b.profile.id));
}

// ── Current engine ──

function CurrentEngine({ agentName }: { agentName: string }) {
  const { resolution, isLoading, error } = useEngineResolution({ agent: agentName });
  const { engines } = useEngines();
  const r = resolution?.resolved;
  const gateway = r?.gateway ? engines.gateways.find((g) => g.id === r.gateway)?.label ?? r.gateway : undefined;
  const problem = resolution?.problem ?? r?.problem;
  const rows = traceRows(r?.trace);
  return (
    <section aria-label="Current engine" className="space-y-2" data-testid="agent-current-engine">
      <h4 className="text-xs font-medium">Runs on now</h4>
      {isLoading && !resolution ? (
        <p className="flex items-center gap-2 text-caption text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Resolving its engine…</p>
      ) : error ? (
        <p className="text-caption text-destructive">{error.message}</p>
      ) : !r ? (
        <p className="text-caption text-muted-foreground">Unknown</p>
      ) : (
        <div className="space-y-2 rounded-lg border border-border/40 bg-card/60 p-3">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
            <div className="min-w-0"><dt className="text-label text-muted-foreground">Harness</dt><dd className="truncate" data-testid="agent-current-harness">{HARNESS_LABELS[r.harness] ?? r.harness}</dd></div>
            <div className="min-w-0"><dt className="text-label text-muted-foreground">Gateway</dt><dd className="truncate">{gateway ?? "—"}</dd></div>
            <div className="min-w-0"><dt className="text-label text-muted-foreground">Model</dt><dd className="truncate font-mono" data-testid="agent-current-model">{r.model ?? "default"}</dd></div>
            <div className="min-w-0"><dt className="text-label text-muted-foreground">Effort</dt><dd className="truncate">{r.params?.effort ?? "default"}</dd></div>
          </dl>
          <p className="text-caption text-muted-foreground" data-testid="agent-current-source">
            {resolution?.profileDriven && r.profile
              ? <>From profile <span className="font-mono text-foreground">{r.profile}</span>.</>
              : "From the agent's own engine (no profile in the cascade)."}
            {resolution?.computers?.length ? ` Computers: ${resolution.computers.join(", ")}.` : ""}
          </p>
          {rows.length > 0 && (
            <div>
              <p className="text-label text-muted-foreground">How it was chosen (later levels win)</p>
              <ol className="mt-1 space-y-0.5 text-caption" data-testid="agent-current-trace">
                {rows.map((t, i) => (
                  <li key={`${t.level}-${i}`} className="flex gap-2"><span className="w-28 shrink-0 text-muted-foreground">{t.label}</span><span className="min-w-0 break-words font-mono">{t.choice}</span></li>
                ))}
              </ol>
            </div>
          )}
          {problem && <p className="flex items-start gap-1.5 text-caption text-destructive"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{problem}</p>}
          {r.warnings?.length ? <p className="text-caption text-warning">{r.warnings.join(" · ")}</p> : null}
        </div>
      )}
    </section>
  );
}

// ── Profiles ──

function CheckBadge({ check }: { check: Check | undefined }) {
  if (!check || check.state === "checking") {
    return <Badge variant="outline" className="gap-1 text-micro font-normal text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /> Checking</Badge>;
  }
  if (check.state === "ok") {
    return <Badge variant="outline" className="gap-1 border-success/40 text-micro font-normal text-success" data-testid="profile-can-run"><CheckCircle2 className="h-3 w-3" /> Can run</Badge>;
  }
  return <Badge variant="outline" className="gap-1 border-destructive/40 text-micro font-normal text-destructive" title={check.problem} data-testid="profile-cannot-run"><AlertTriangle className="h-3 w-3" /> Can't run</Badge>;
}

function ProfileRow({ row, check, gatewayLabel, agentComputers, onSetDefault, busy }: {
  row: AgentProfileRow;
  check: Check | undefined;
  gatewayLabel?: string;
  agentComputers: string[];
  onSetDefault: (id: string | null) => void;
  busy: boolean;
}) {
  const p = row.profile;
  const usable = check?.state !== "problem";
  return (
    <li className="space-y-1.5 rounded-lg border border-border/40 bg-card/60 p-3" data-testid={`agent-profile-${p.id}`} data-usable={check?.state === "checking" ? undefined : String(usable)}>
      <div className="flex flex-wrap items-center gap-2">
        <Route className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate font-mono text-xs font-medium">{p.id}</span>
        {p.label && p.label !== p.id && <span className="min-w-0 truncate text-xs text-muted-foreground">{p.label}</span>}
        {row.isCurrent && <Badge className="text-micro">In use now</Badge>}
        {row.isDefault && <Badge variant="secondary" className="text-micro">Agent default</Badge>}
        <CheckBadge check={check} />
        <div className="ml-auto">
          {row.isDefault ? (
            <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={busy} onClick={() => onSetDefault(null)}>Clear default</Button>
          ) : (
            <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy || !usable} onClick={() => onSetDefault(p.id)} data-testid={`agent-profile-default-${p.id}`}>Set as default</Button>
          )}
        </div>
      </div>
      <p className="text-xs" data-testid={`agent-profile-engine-${p.id}`}>
        {[HARNESS_LABELS[p.harness] ?? p.harness, gatewayLabel ?? p.gateway, p.model, p.params?.effort ? `effort ${p.params.effort}` : ""].filter(Boolean).join(" · ")}
      </p>
      {check?.state === "problem" && <p className="text-caption text-destructive" data-testid={`agent-profile-problem-${p.id}`}>{check.problem}</p>}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <Cpu className="h-3 w-3" />
          {p.computers?.length
            ? row.sharedComputers.length
              ? <>Preferred computers: {p.computers.join(", ")} · this agent has {row.sharedComputers.join(", ")}</>
              : <>Preferred computers: {p.computers.join(", ")} · none is this agent's (it runs on {agentComputers[0]})</>
            : "No preferred computer: runs on the agent's"}
        </span>
        <span data-testid={`agent-profile-open-${p.id}`}>
          {row.openTasks.length ? `${row.openTasks.length} open task${row.openTasks.length === 1 ? "" : "s"} of this agent` : "No open task of this agent"}
          {row.ranTasks ? ` · ran ${row.ranTasks} of its task${row.ranTasks === 1 ? "" : "s"}` : ""}
        </span>
      </div>
    </li>
  );
}

export function AgentProfilesTab() {
  const { state: { agent, sortedTasks }, actions: { refetch }, meta: { agentName } } = useAgentDetail();
  const { engines, isLoading, error, refetch: refetchEngines } = useEngines();
  const { resolution, refetch: refetchResolution } = useEngineResolution({ agent: agentName });
  const { client } = usePolpo();
  const clientRef = useRef(client);
  clientRef.current = client;
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [busy, setBusy] = useState(false);
  const agentLike = agent as typeof agent & { engineProfile?: unknown; computers?: string[]; defaultComputer?: string };
  const agentComputers = agentComputersOf(agentLike);
  const current = resolution?.profileDriven ? resolution.resolved.profile : undefined;
  const rows = useMemo(() => agentProfileRows(engines.profiles, agentLike, sortedTasks, current), [engines.profiles, agentLike, sortedTasks, current]);
  const ids = engines.profiles.map((p) => p.id).join(",");

  // can each profile run for this agent? the server resolves it as a run-level choice
  useEffect(() => {
    let cancelled = false;
    const profiles = engines.profiles;
    setChecks(Object.fromEntries(profiles.map((p) => [p.id, p.problem ? { state: "problem", problem: p.problem } : { state: "checking" }])));
    for (const p of profiles) {
      if (p.problem) continue;
      clientRef.current.resolveEngine({ agent: agentName, run: { profile: p.id } }).then(
        (r) => {
          const problem = r.problem ?? r.resolved?.problem;
          if (!cancelled) setChecks((c) => ({ ...c, [p.id]: problem ? { state: "problem", problem } : { state: "ok" } }));
        },
        (e: Error) => { if (!cancelled) setChecks((c) => ({ ...c, [p.id]: { state: "problem", problem: e.message } })); },
      );
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-check when the set of profiles changes
  }, [agentName, ids]);

  const setDefault = async (id: string | null) => {
    setBusy(true);
    try {
      await harnessesApi.setEngineProfile(agentName, id);
      await Promise.all([refetch(), refetchEngines(), refetchResolution()]);
      toast.success(id ? `${agentName} now runs on profile ${id}` : `${agentName} runs on its own engine`);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const related = rows.filter((r) => r.related);
  const others = rows.filter((r) => !r.related);
  const gatewayLabel = (id?: string) => (id ? engines.gateways.find((g) => g.id === id)?.label : undefined);
  const list = (items: AgentProfileRow[], testId: string) => (
    <ul className="space-y-2" data-testid={testId}>
      {items.map((r) => (
        <ProfileRow key={r.profile.id} row={r} check={checks[r.profile.id]} gatewayLabel={gatewayLabel(r.profile.gateway)}
          agentComputers={agentComputers} onSetDefault={(id) => void setDefault(id)} busy={busy} />
      ))}
    </ul>
  );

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
          <>
            <section aria-label="Profiles this agent uses" className="space-y-2">
              <h4 className="text-xs font-medium">Used by this agent <span className="font-normal text-muted-foreground">({related.length})</span></h4>
              {related.length ? list(related, "agent-profiles-related") : (
                <p className="text-caption text-muted-foreground">None yet: it runs on its own engine and no task of it picked a profile.</p>
              )}
            </section>
            {others.length > 0 && (
              <section aria-label="Other profiles" className="space-y-2">
                <h4 className="text-xs font-medium">Also available <span className="font-normal text-muted-foreground">({others.length})</span></h4>
                <p className="text-caption text-muted-foreground">Any of these can be its default or be picked for one of its tasks.</p>
                {list(others, "agent-profiles-others")}
              </section>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

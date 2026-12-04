/**
 * The agent's engine at a glance, in the left column (a display card: it is changed in the Computer
 * tab's Engine card). Everything the engine brings, even when the agent just uses a profile: the
 * profile's name, harness, gateway and model with their marks, effort, budget per run, other params,
 * preferred computers.
 *
 * - its own profile used as is: «as profile»; a field the agent (or another level) changes is marked
 *   with an «override» chip whose tooltip says «profile: high → agent: medium»;
 * - no profile of its own: «instance default: codex-sol» and the same breakdown;
 * - a custom engine (fields without a profile, or the legacy agent.engine / agent.model): «custom
 *   engine», its fields and a «convert to profile» hint.
 *
 * What it runs comes from POST /engines/resolve { agent } (the trace says which level set which
 * field), the profiles from GET /engines; until they answer, the agent's own selection is shown.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Cpu, PenLine } from "lucide-react";
import type { EngineResolution, EnginesView, UsageAccount } from "@polpo-ai/react";
import { AccountUsageLine } from "@/components/config/subscription-usage";
import { Card, CardContent } from "@/components/ui/card";
import { SectionHeader } from "@/components/shared/section-header";
import { EngineLogoGlyph, ProfileLogos } from "@/components/shared/engine-logo";
import { agentEngineSummary, legacyEngineText, type EngineSummary, type SummaryRow } from "@/lib/agent-engine-summary";
import { harnessesApi } from "@/lib/harnesses-api";
import { cn } from "@/lib/utils";
import { useAgentDetail } from "./agent-detail-context";

export function OverrideChip({ row, testId = "engine-override-chip" }: { row: SummaryRow; testId?: string }) {
  if (!row.override) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-0.5 rounded-badge border border-warning/40 bg-warning/10 px-1 text-micro text-warning"
      title={row.override.text}
      aria-label={`${row.label} overridden: ${row.override.text}`}
      role="img"
      data-testid={testId}
    >
      <PenLine className="h-2.5 w-2.5" aria-hidden /> {row.override.levelLabel}
    </span>
  );
}

/** The rows: label → mark + value (an override in the warning colour, with its chip). */
export function EngineSummaryRows({ summary, testId = "engine-summary-rows" }: { summary: EngineSummary; testId?: string }) {
  if (!summary.rows.length) return null;
  return (
    <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 text-small" data-testid={testId}>
      {summary.rows.map((r) => (
        <div key={r.key} className="contents" data-row={r.key} data-override={r.override ? "true" : undefined}>
          <dt className="text-muted-foreground">{r.label}</dt>
          <dd className="flex min-w-0 items-center justify-end gap-1.5" data-testid={`engine-row-${r.key}`}>
            {r.logo && <EngineLogoGlyph logo={r.logo} size="sm" decorative />}
            <span
              className={cn("min-w-0 truncate", r.key === "model" && "font-mono", r.override ? "font-medium text-warning" : r.value ? "text-foreground" : "italic text-muted-foreground/70")}
              title={r.value ? `${r.label}: ${r.value}${r.override ? ` (${r.override.text})` : ""}` : undefined}
            >
              {r.value ?? "default"}
            </span>
            <OverrideChip row={r} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Where the engine comes from, in a line (the profile's name and marks, or why there is none). */
function SourceLine({ s }: { s: EngineSummary }) {
  const name = s.profileId ? (
    <span className="min-w-0 truncate font-mono font-medium text-foreground" title={s.profileLabel ? `${s.profileLabel} (${s.profileId})` : s.profileId} data-testid="engine-summary-profile">{s.profileId}</span>
  ) : null;
  const pill = (text: string, tone: "muted" | "primary" | "warning" = "muted", title?: string) => (
    <span title={title} data-testid="engine-summary-badge" className={cn("shrink-0 rounded-badge border px-1.5 text-micro",
      tone === "primary" ? "border-primary/40 text-primary" : tone === "warning" ? "border-warning/40 text-warning" : "border-border/60 text-muted-foreground")}>{text}</span>
  );
  const overrides = s.overrides.length;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="engine-summary-source" data-source={s.source}>
      {s.logos && <ProfileLogos logos={s.logos} inline className="text-foreground" />}
      {s.source === "agent-profile" && <>{name}{overrides
        ? pill(`${overrides} override${overrides === 1 ? "" : "s"}`, "warning", s.overrides.map((r) => `${r.label}: ${r.override!.text}`).join("\n"))
        : pill("as profile", "primary", "Runs the profile as it is")}</>}
      {s.source === "instance-default" && <>
        <span className="shrink-0 text-muted-foreground">instance default:</span>{name}
        {overrides ? pill(`${overrides} override${overrides === 1 ? "" : "s"}`, "warning") : null}
      </>}
      {s.source === "inherited-profile" && <>{name}{pill("inherited")}</>}
      {(s.source === "custom" || s.source === "legacy") && <span className="font-medium text-foreground">custom engine</span>}
      {s.source === "external" && <span className="font-medium text-foreground">External worker</span>}
      {s.source === "none" && <span className="text-muted-foreground">Polpo&apos;s engine, default model</span>}
      {s.disabled && pill("Disabled", "warning", "This profile is switched off in Settings → Engines: new runs on it are paused")}
    </div>
  );
}

export function AgentEngineSummaryCard() {
  const { state: { agent }, meta: { agentName } } = useAgentDetail();
  const a = agent as typeof agent & { engineProfile?: unknown; engine?: unknown; reasoning?: string };
  const [engines, setEngines] = useState<EnginesView | null>(null);
  const [resolution, setResolution] = useState<EngineResolution | null>(null);
  const key = JSON.stringify([a.engineProfile ?? null, a.engine ?? null, a.model ?? null]);
  useEffect(() => {
    let cancelled = false;
    void harnessesApi.engines().then((v) => { if (!cancelled) setEngines(v); }, () => undefined);
    void harnessesApi.resolve(agentName).then((r) => { if (!cancelled) setResolution(r); }, () => { if (!cancelled) setResolution(null); });
    return () => { cancelled = true; };
  }, [agentName, key]);

  // an external worker has no engine to resolve; otherwise the server's answer wins
  const summary = agentEngineSummary(a, engines, a.engine === "external" ? undefined : resolution?.resolved);
  const problem = resolution?.problem ?? summary.problem;
  // a plan account (Claude Code CLI account, ChatGPT plan): its usage, the account's limits
  const [usageAccount, setUsageAccount] = useState<UsageAccount | undefined>();
  useEffect(() => {
    let cancelled = false;
    void harnessesApi.subscriptionUsage().then((l) => { if (!cancelled) setUsageAccount((Array.isArray(l) ? l : []).find((x) => x.agents?.includes(agentName))); }, () => undefined);
    return () => { cancelled = true; };
  }, [agentName, key]);

  return (
    <Card className="gap-0 py-0" data-testid="agent-engine-summary">
      <CardContent className="min-w-0 space-y-2.5 pb-4 pt-4">
        <SectionHeader title="Engine" icon={Cpu} className="mb-0"
          actions={<Link to="?tab=computer" className="text-caption text-muted-foreground underline hover:text-foreground" data-testid="engine-summary-edit">Change</Link>} />
        <SourceLine s={summary} />
        {summary.logos && <p className="truncate text-caption text-muted-foreground" title={summary.logos.sentence}>{summary.logos.sentence}</p>}
        <EngineSummaryRows summary={summary} />
        <AccountUsageLine account={usageAccount} />
        {(summary.source === "custom" || summary.source === "legacy") && (
          <p className="text-caption text-muted-foreground" data-testid="engine-summary-convert">
            {summary.legacy && <span className="block truncate" title={legacyEngineText(summary.legacy)}>Legacy fields: {legacyEngineText(summary.legacy)}</span>}
            Tip: <Link to="?tab=computer" className="underline hover:text-foreground">convert it to a profile</Link> to reuse it and see overrides.
          </p>
        )}
        {problem && (
          <p className="flex items-start gap-1 text-caption text-destructive" data-testid="engine-summary-problem">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden /><span className="min-w-0 break-words">Unhealthy · {problem}</span>
          </p>
        )}
        {summary.warnings.length > 0 && <p className="break-words text-caption text-warning">{summary.warnings.join(" · ")}</p>}
      </CardContent>
    </Card>
  );
}

/**
 * An agent's engine in one compact line (the agents list, the mobile agent header): the marks of
 * its harness, gateway and model maker, then «codex-sol · Codex · GPT-6.2 Sol · high»; «instance
 * default» when it inherits the instance's default profile; an override marker (tooltip «profile:
 * high → agent: medium») when the agent changes something of its profile. Without a profile (a
 * custom or legacy engine) it falls back to the model with its engine's mark.
 *
 * Reads the page's shared engines view (engine-index.tsx), so a list of agents fetches it once.
 */
import { PenLine } from "lucide-react";
import { useEngineIndex } from "@/components/shared/engine-index-context";
import { ProfileLogos } from "@/components/shared/engine-logo";
import { AgentModelWithEngine } from "@/components/shared/model-with-engine";
import { agentEngineSummary, type SummaryAgent } from "@/lib/agent-engine-summary";
import { cn } from "@/lib/utils";

export function AgentEngineLabel({ agent, className, testId = "agent-engine-label" }: {
  agent: SummaryAgent & { name: string };
  className?: string;
  testId?: string;
}) {
  const engines = useEngineIndex(true);
  const s = agentEngineSummary(agent, engines);
  if (s.source !== "agent-profile" && s.source !== "instance-default") {
    return (
      <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1", className)} data-testid={testId} data-source={s.source}>
        <AgentModelWithEngine agent={agent} mono size={12} testId="agent-row-model" />
        {(s.source === "custom" || s.source === "legacy") && (
          <span className="shrink-0 rounded-badge border border-border/60 px-1 text-micro" title="Its own engine fields, no profile: convert it to a profile on its page">custom</span>
        )}
      </span>
    );
  }
  const overrides = s.overrides.map((r) => `${r.label}: ${r.override!.text}`).join("\n");
  const title = [
    s.source === "instance-default" ? `Instance default profile ${s.profileId}` : `Engine profile ${s.profileId}`,
    s.logos?.sentence,
    overrides,
  ].filter(Boolean).join("\n");
  return (
    <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1", className)} title={title} data-testid={testId} data-source={s.source}>
      {s.logos && <ProfileLogos logos={s.logos} inline size="sm" className="text-foreground" />}
      {s.source === "instance-default" && (
        <span className="shrink-0 rounded-badge border border-border/60 px-1 text-micro" data-testid={`${testId}-default`}>instance default</span>
      )}
      <span className="min-w-0 truncate" data-testid={`${testId}-text`}>{s.line}</span>
      {s.disabled && <span className="shrink-0 rounded-badge border border-warning/40 px-1 text-micro text-warning" title="Profile disabled in Settings → Engines: new runs are paused" data-testid={`${testId}-disabled`}>Disabled</span>}
      {s.overrides.length > 0 && (
        <span className="inline-flex shrink-0 items-center gap-0.5 rounded-badge border border-warning/40 px-1 text-micro text-warning"
          role="img" aria-label={`Overrides its profile: ${overrides}`} title={overrides} data-testid={`${testId}-override`}>
          <PenLine className="h-2.5 w-2.5" aria-hidden />override
        </span>
      )}
    </span>
  );
}

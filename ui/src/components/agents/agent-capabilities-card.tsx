/**
 * AgentCapabilitiesCard — the agent's computers (its default first) and skills, as chips in the
 * left column. Chips wrap, long names are cut and shown whole on hover, and long lists show their
 * first items with «+N more». Each chip opens the computer's / skill's page.
 * Reads data from AgentDetailContext.
 */
import { Link } from "react-router-dom";
import { Monitor, Sparkles, Star } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { SectionHeader } from "@/components/shared/section-header";
import { CollapsibleList } from "@/components/shared/collapsible-list";
import { cn } from "@/lib/utils";
import { useAgentDetail } from "./agent-detail-context";

/** Chips shown before «+N more». */
export const CHIPS_LIMIT = 8;

function Chip({ to, label, title, testId, highlight }: { to: string; label: string; title: string; testId: string; highlight?: boolean }) {
  return (
    <Link
      to={to}
      title={title}
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1 rounded-badge border px-1.5 py-0.5 font-mono text-micro hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        highlight ? "border-primary/40 text-foreground" : "border-border/40 text-muted-foreground",
      )}
      data-testid={testId}
    >
      {highlight && <Star className="h-2.5 w-2.5 shrink-0 text-primary" aria-label="Default computer" />}
      <span className="min-w-0 truncate">{label}</span>
    </Link>
  );
}

export function AgentCapabilitiesCard() {
  const { state: { agent } } = useAgentDetail();
  const a = agent as typeof agent & { computers?: string[]; defaultComputer?: string };
  const def = a.defaultComputer && a.defaultComputer !== "host" ? a.defaultComputer : undefined;
  const computers = [...new Set([...(def ? [def] : []), ...(a.computers ?? [])])];
  const skills = agent.skills ?? [];
  if (!computers.length && !skills.length) return null;

  return (
    <Card className="gap-0 py-0" data-testid="agent-capabilities-card">
      <CardContent className="min-w-0 space-y-3 pb-4 pt-4">
        {computers.length > 0 && (
          <div className="min-w-0">
            <SectionHeader title="Computers" icon={Monitor} count={computers.length} className="mb-2"
              actions={<Link to="?tab=computer" className="text-caption text-muted-foreground underline hover:text-foreground">Manage</Link>} />
            <CollapsibleList
              items={computers}
              limit={CHIPS_LIMIT}
              chips
              itemKey={(c) => c}
              render={(c) => (
                <Chip to={`/computers/${encodeURIComponent(c)}`} label={c} title={c === def ? `${c} (default computer)` : c} testId="agent-computer-chip" highlight={c === def} />
              )}
              label="computers"
              testId="agent-computers-list"
            />
          </div>
        )}
        {skills.length > 0 && (
          <div className="min-w-0">
            <SectionHeader title="Skills" icon={Sparkles} count={skills.length} className="mb-2"
              actions={<Link to="?tab=tools" className="text-caption text-muted-foreground underline hover:text-foreground">Manage</Link>} />
            <CollapsibleList
              items={skills}
              limit={CHIPS_LIMIT}
              chips
              itemKey={(s) => s}
              render={(s) => <Chip to={`/skills/${encodeURIComponent(s)}`} label={s} title={s} testId="agent-skill-chip" />}
              label="skills"
              testId="agent-skills-list"
            />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

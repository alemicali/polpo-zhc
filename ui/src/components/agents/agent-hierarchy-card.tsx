/**
 * AgentHierarchyCard — the agent's place in the team: its manager (reports to), the agents it
 * manages (direct reports) and the ones it talks to (its communication lines).
 * Reads data from AgentDetailContext.
 *
 * Built for big teams (a foreman managing 20 agents): long lists show their first items and
 * «+N more» expands them, long names are cut with an ellipsis and shown whole on hover, chips wrap.
 */

import { Link } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import {
  Users,
  ArrowUpRight,
  ChevronRight,
  MessagesSquare,
} from "lucide-react";
import type { AgentConfig } from "@polpo-ai/react";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { SectionHeader } from "@/components/shared/section-header";
import { CollapsibleList } from "@/components/shared/collapsible-list";
import { useAgentDetail } from "./agent-detail-context";

/** Direct reports shown before «+N more». */
export const HIERARCHY_LIMIT = 5;
/** Talks-to chips shown before «+N more». */
export const TALKS_TO_LIMIT = 8;

const TALKS_MODE_LABELS: Record<string, string> = {
  org: "Org chart", list: "Only listed agents", anyone: "Anyone", none: "Nobody",
};

function AgentLinkRow({ agent }: { agent: Pick<AgentConfig, "name" | "identity"> }) {
  const name = agent.identity?.displayName ?? agent.name;
  return (
    <Link
      to={`/agents/${encodeURIComponent(agent.name)}`}
      className="flex min-w-0 items-center gap-2 rounded-md border border-border/30 bg-muted/10 px-2.5 py-1.5 transition-colors hover:bg-accent/10"
      title={agent.identity?.title ? `${name} — ${agent.identity.title}` : name}
      data-testid="hierarchy-agent"
    >
      <AgentAvatar avatar={agent.identity?.avatar} name={agent.name} size="sm" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium">{name}</p>
        {agent.identity?.title && <p className="truncate text-micro text-muted-foreground">{agent.identity.title}</p>}
      </div>
      <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
    </Link>
  );
}

function Label({ icon: Icon, children }: { icon: React.ElementType; children: React.ReactNode }) {
  return (
    <p className="mb-1.5 flex min-w-0 items-center gap-1 text-caption font-medium normal-case tracking-normal text-muted-foreground">
      <Icon className="h-2.5 w-2.5 shrink-0" />
      <span className="min-w-0 truncate">{children}</span>
    </p>
  );
}

export function AgentHierarchyCard() {
  const { state: { agent, manager, subordinates } } = useAgentDetail();
  const talksTo = agent.talksTo;
  const talkAgents = talksTo?.agents ?? [];
  const showTalks = !!talksTo && (talkAgents.length > 0 || talksTo.mode !== "anyone");

  if (!agent.reportsTo && subordinates.length === 0 && !showTalks) return null;

  return (
    <Card className="gap-0 py-0" data-testid="agent-hierarchy-card">
      <CardContent className="min-w-0 space-y-3 pb-4 pt-4">
        <SectionHeader title="Hierarchy" icon={Users} />

        {/* Reports to */}
        {manager && (
          <div className="min-w-0" data-testid="hierarchy-manager">
            <Label icon={ArrowUpRight}>Reports to</Label>
            <AgentLinkRow agent={manager} />
          </div>
        )}
        {agent.reportsTo && !manager && (
          <div className="min-w-0" data-testid="hierarchy-manager">
            <Label icon={ArrowUpRight}>Reports to</Label>
            <div className="flex min-w-0 items-center gap-2 rounded-md border border-border/30 bg-muted/10 px-2.5 py-1.5 text-xs text-muted-foreground">
              <AgentAvatar name={agent.reportsTo} size="md" iconClassName="shrink-0" />
              <span className="min-w-0 truncate font-mono" title={agent.reportsTo}>{agent.reportsTo}</span>
            </div>
          </div>
        )}

        {/* Manages */}
        {subordinates.length > 0 && (
          <div className="min-w-0">
            <Label icon={Users}>Manages ({subordinates.length})</Label>
            <CollapsibleList
              items={subordinates}
              limit={HIERARCHY_LIMIT}
              itemKey={(s) => s.name}
              render={(s) => <AgentLinkRow agent={s} />}
              label="direct reports"
              testId="hierarchy-reports"
            />
          </div>
        )}

        {/* Talks to */}
        {showTalks && (
          <div className="min-w-0" data-testid="hierarchy-talks">
            <Label icon={MessagesSquare}>
              Talks to · {TALKS_MODE_LABELS[talksTo!.mode] ?? talksTo!.mode}{talkAgents.length ? ` (+${talkAgents.length})` : ""}
            </Label>
            {talkAgents.length > 0 && (
              <CollapsibleList
                items={talkAgents}
                limit={TALKS_TO_LIMIT}
                chips
                itemKey={(n) => n}
                render={(n) => (
                  <Link
                    to={`/agents/${encodeURIComponent(n)}`}
                    title={n}
                    className="inline-flex min-w-0 max-w-full items-center rounded-badge border border-border/40 px-1.5 py-0.5 font-mono text-micro text-muted-foreground hover:text-foreground"
                    data-testid="hierarchy-talk-chip"
                  >
                    <span className="min-w-0 truncate">{n}</span>
                  </Link>
                )}
                label="agents it talks to"
                testId="hierarchy-talks-list"
              />
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

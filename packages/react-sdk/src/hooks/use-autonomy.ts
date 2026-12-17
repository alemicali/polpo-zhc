import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type { AgentAutonomy, AutonomyDecision, AutonomyDecisionRecord, AutonomyOverview, AutonomyPolicy } from "@polpo-ai/sdk";

export interface UseAutonomyReturn {
  /** Without agent: the instance overview; with agent: also its own policy. */
  overview: AutonomyOverview | undefined;
  agent: AgentAutonomy | undefined;
  /** The latest decisions (the agent's, with agent). */
  decisions: AutonomyDecisionRecord[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Save the instance policy (no agent) or the agent's (null: defaults). */
  save: (policy: AutonomyPolicy | null) => Promise<void>;
  forgetAlways: (id: string) => Promise<void>;
  simulate: (call: Parameters<ReturnType<typeof usePolpoContext>["client"]["simulateAutonomy"]>[0]) => Promise<AutonomyDecision>;
}

/** The autonomy policy (instance, or one agent's), its decision log live on autonomy:decided. */
export function useAutonomy(agentName?: string, opts: { decisionsLimit?: number } = {}): UseAutonomyReturn {
  const { client } = usePolpoContext();
  const [overview, setOverview] = useState<AutonomyOverview | undefined>(undefined);
  const [agent, setAgent] = useState<AgentAutonomy | undefined>(undefined);
  const [decisions, setDecisions] = useState<AutonomyDecisionRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const limit = opts.decisionsLimit ?? 50;

  const refetch = useCallback(async () => {
    setIsLoading(true);
    try {
      const [o, a, d] = await Promise.all([
        client.getAutonomy(),
        agentName ? client.getAgentAutonomy(agentName) : Promise.resolve(undefined),
        client.getAutonomyDecisions({ ...(agentName ? { agent: agentName } : {}), limit }),
      ]);
      setOverview(o);
      setAgent(a);
      setDecisions(d.decisions);
      setError(null);
    } catch (err) {
      setError(err as Error);
    } finally {
      setIsLoading(false);
    }
  }, [client, agentName, limit]);
  useEffect(() => { void refetch(); }, [refetch]);

  const { events } = useEvents(["autonomy:decided", "approval:resolved"], 5);
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    const last = events.at(-1);
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    const data = last.data as { agent?: string } | undefined;
    if (!agentName || !data?.agent || data.agent === agentName) {
      void client.getAutonomyDecisions({ ...(agentName ? { agent: agentName } : {}), limit }).then((d) => setDecisions(d.decisions)).catch(() => undefined);
      if (agentName && last.event === "approval:resolved") void client.getAgentAutonomy(agentName).then(setAgent).catch(() => undefined);
    }
  }, [events, client, agentName, limit]);

  const save = useCallback<UseAutonomyReturn["save"]>(async (policy) => {
    if (agentName) setAgent(await client.setAgentAutonomy(agentName, policy));
    else await client.setAutonomy(policy);
    await refetch();
  }, [client, agentName, refetch]);

  const forgetAlways = useCallback(async (id: string) => {
    if (!agentName) throw new Error("no agent");
    await client.forgetAutonomyAlways(agentName, id);
    setAgent(await client.getAgentAutonomy(agentName));
  }, [client, agentName]);

  const simulate = useCallback<UseAutonomyReturn["simulate"]>((call) => client.simulateAutonomy({ ...(agentName ? { agent: agentName } : {}), ...call }), [client, agentName]);

  return { overview, agent, decisions, isLoading, error, refetch, save, forgetAlways, simulate };
}

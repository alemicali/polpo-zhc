/** Keeps the agents' chosen colours (identity.color) in lib/agent-colors' store, for every avatar. */
import { useEffect } from "react";
import { useAgents } from "@polpo-ai/react";
import { setAgentColorChoices } from "@/lib/agent-colors";
import { setAgentFaces } from "@/lib/agent-faces";

export function AgentColorsSync() {
  const { agents } = useAgents();
  useEffect(() => {
    if (!agents) return;
    setAgentColorChoices(agents as Array<{ name: string; identity?: { color?: unknown } | null }>);
    setAgentFaces(agents);
  }, [agents]);
  return null;
}

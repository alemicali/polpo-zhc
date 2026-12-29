/**
 * Agents as people know them: the name they are shown with ("Atlas") and their picture, from the
 * technical name the server uses everywhere ("casa"). One shared store, kept in step with the
 * agents by <AgentColorsSync />, so any piece of the UI can name an agent without fetching.
 */
import { useCallback, useSyncExternalStore } from "react";
import { useOrchestratorName } from "@/lib/orchestrator-name";

export interface AgentFace {
  /** The technical name (colour, links). */
  name: string;
  /** The name to show. */
  label: string;
  avatar?: string;
  /** Not an agent: Polpo itself (whatever it is called here). */
  orchestrator?: boolean;
}

type AgentLike = { name: string; identity?: { displayName?: string; avatar?: string } | null };

let faces = new Map<string, AgentFace>();
const listeners = new Set<() => void>();

/** Record the agents' names and pictures; whatever shows them re-renders. */
export function setAgentFaces(agents: AgentLike[]): void {
  const next = new Map<string, AgentFace>();
  for (const a of agents) {
    next.set(a.name, { name: a.name, label: a.identity?.displayName?.trim() || a.name, ...(a.identity?.avatar ? { avatar: a.identity.avatar } : {}) });
  }
  if (JSON.stringify([...next.values()]) === JSON.stringify([...faces.values()])) return;
  faces = next;
  for (const l of listeners) l();
}

function find(all: Map<string, AgentFace>, name: string, orchestrator: string): AgentFace {
  const wanted = name.trim().toLowerCase();
  return all.get(name)
    ?? [...all.values()].find((f) => f.name.toLowerCase() === wanted)
    // before the shown names: an agent may be shown with the orchestrator's name
    ?? (wanted === "polpo" || wanted === orchestrator.toLowerCase() ? { name, label: name, orchestrator: true } : undefined)
    ?? [...all.values()].find((f) => f.label.toLowerCase() === wanted)
    ?? { name, label: name };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** How to show an agent, by its name (technical or shown); unknown names stay as they are. */
export function useAgentFace(): (name: string) => AgentFace {
  const all = useSyncExternalStore(subscribe, () => faces, () => faces);
  const orchestrator = useOrchestratorName();
  return useCallback((name: string) => find(all, name, orchestrator), [all, orchestrator]);
}

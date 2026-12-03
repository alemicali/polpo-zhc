/**
 * The engine profiles an agent can use, with what each means for it (its default, its open tasks
 * on it, the runs that used it, shared computers): the rows of the agent page's Profiles tab.
 */
import type { ProfileView, Task } from "@polpo-ai/react";
import { agentProfileId, taskProfileOf } from "@/lib/engines";

const FINAL = new Set(["done", "failed", "cancelled"]);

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

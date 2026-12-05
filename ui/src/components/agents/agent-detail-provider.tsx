/**
 * AgentDetailProvider — context + data fetching + derived state.
 *
 * Follows the Vercel composition pattern: the provider is the ONLY place
 * that knows how state is managed. UI components consume the context
 * interface (state, actions, meta) — they don't know which hooks produce
 * the data.
 */

import { useMemo } from "react";
import { useParams } from "react-router-dom";
import {
  useAgent,
  useAgents,
  useProcesses,
  useSkills,
  useTasks,
  useTaskFacets,
  useVaultEntries,
} from "@polpo-ai/react";
import type {
  AgentConfig,
  AgentProcess,
  SkillInfo,
  Task,
} from "@polpo-ai/react";
import { taskStatusOrder } from "@/lib/agent-meta";
import { categoryEnabled, toolCategories } from "@/lib/agent-meta";
import { isNotReached } from "@/lib/task-not-reached";
import { ranByStatus } from "@/lib/task-facets";
import { useAsyncAction } from "@/hooks/use-polpo";
import { AgentDetailContext } from "./agent-detail-context";
import type { AgentDetailContextValue, TaskStats } from "./agent-detail-context";

// ── Provider ──

/** The agent's newest tasks loaded (lists, performance, profiles): the server's page cap. */
const AGENT_TASKS_LIMIT = 500;

export function AgentDetailProvider({ children }: { children: React.ReactNode }) {
  const { name } = useParams<{ name: string }>();
  const agentName = name ?? "";

  // the draft (working copy): the dashboard edits it; production runs the deployed version
  const { agent, isLoading, error, refetch: refetchAgent } = useAgent(agentName, { view: "draft" });
  const { agents, teams, refetch: refetchAgents } = useAgents();
  const { processes, refetch: refetchProcesses } = useProcesses();
  const { skills: allSkills, refetch: refetchSkills } = useSkills();
  const { entries: vaultEntries, refetch: refetchVault } = useVaultEntries(agentName);
  // the agent's newest tasks (a bounded page, live), and its counts from the server's aggregates
  const { tasks: agentTasks, isLoading: tasksLoading, refetch: refetchTasks } = useTasks({ assignTo: agentName }, { limit: AGENT_TASKS_LIMIT });
  const { counts: agentCounts, refresh: refreshCounts } = useTaskFacets({ assignTo: agentName });

  const [refetch, isRefreshing] = useAsyncAction(async () => {
    await Promise.all([
      refetchAgent(),
      refetchAgents(),
      refetchProcesses(),
      refetchSkills(),
      refetchVault(),
      refetchTasks(),
      refreshCounts(),
    ]);
  });

  // Skill pool map
  const skillPool = useMemo(() => {
    const map = new Map<string, SkillInfo>();
    for (const s of allSkills) map.set(s.name, s);
    return map;
  }, [allSkills]);

  // Active process
  const process = processes.find((p: AgentProcess) => p.agentName === agentName);

  // Subordinates
  const subordinates = useMemo(
    () => agents.filter((a: AgentConfig) => a.reportsTo === agentName),
    [agents, agentName],
  );

  // Manager
  const manager = useMemo(
    () => agent?.reportsTo ? agents.find((a: AgentConfig) => a.name === agent.reportsTo) ?? null : null,
    [agents, agent],
  );

  // Task stats
  const taskStats = useMemo<TaskStats>(() => {
    // every task of the agent, counted by the server (the loaded page is only the newest ones)
    const byStatus: Record<string, number> = agentCounts ? ranByStatus(agentCounts) : {};
    if (!agentCounts) for (const t of agentTasks) if (!isNotReached(t)) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
    const n = (...statuses: string[]) => statuses.reduce((sum, st) => sum + (byStatus[st] ?? 0), 0);
    // a task a decision left out (done without running) is not work the agent did
    const done = n("done");
    const failed = n("failed");
    // stopped on purpose: neither a success nor a failure (left out of the success rate)
    const cancelled = n("cancelled");
    const active = n("in_progress", "review", "assigned");
    const pending = n("pending", "awaiting_approval", "draft");
    const total = agentCounts?.total ?? agentTasks.length;
    const successRate = done + failed > 0 ? Math.round((done / (done + failed)) * 100) : null;
    const avgScoreAcc = agentTasks
      .filter((t: Task) => t.result?.assessment?.globalScore != null)
      .reduce((acc: { sum: number; count: number }, t: Task) => ({
        sum: acc.sum + (t.result!.assessment!.globalScore ?? 0),
        count: acc.count + 1,
      }), { sum: 0, count: 0 });
    return {
      done,
      failed,
      cancelled,
      active,
      pending,
      total,
      successRate,
      avgScore: avgScoreAcc.count > 0 ? avgScoreAcc.sum / avgScoreAcc.count : null,
    };
  }, [agentTasks, agentCounts]);

  // Sorted tasks
  const sortedTasks = useMemo(() =>
    [...agentTasks].sort((a, b) => {
      const oa = taskStatusOrder[a.status] ?? 10;
      const ob = taskStatusOrder[b.status] ?? 10;
      if (oa !== ob) return oa - ob;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    }),
    [agentTasks],
  );

  // Team membership
  const teamInfo = useMemo(() => {
    const idx = teams.findIndex((t) => t.agents.some((a: AgentConfig) => a.name === agentName));
    const teamName: string | null = idx >= 0 ? teams[idx].name : null;
    return { teamName, teamColorIndex: idx >= 0 ? idx : 0 };
  }, [teams, agentName]);

  // Allowed tools
  const agentAllowedTools = useMemo<string[]>(
    () => ((agent as unknown as Record<string, unknown> | undefined)?.allowedTools as string[] | undefined) ?? [],
    [agent],
  );
  const enabledCategories = useMemo(
    () => toolCategories.filter(c => categoryEnabled(c, agentAllowedTools)),
    [agentAllowedTools],
  );

  const contextValue = useMemo<AgentDetailContextValue>(() => ({
    state: {
      agent: agent!,
      isLoading,
      isRefreshing,
      error: error ?? null,
      process,
      subordinates,
      manager,
      taskStats,
      sortedTasks,
      tasksLoading,
      skillPool,
      vaultEntries,
      agentAllowedTools,
      enabledCategories,
      teamName: teamInfo.teamName,
      teamColorIndex: teamInfo.teamColorIndex,
    },
    actions: { refetch, refetchVault },
    meta: { agentName },
  }), [
    agent, isLoading, isRefreshing, error, process, subordinates, manager,
    taskStats, sortedTasks, tasksLoading, skillPool, vaultEntries,
    agentAllowedTools, enabledCategories, teamInfo, refetch, refetchVault, agentName,
  ]);

  return (
    <AgentDetailContext value={contextValue}>
      {children}
    </AgentDetailContext>
  );
}

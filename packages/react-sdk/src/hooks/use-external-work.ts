import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type { ExternalAgentSummary, ExternalClaim, ExternalCompleteRequest, ExternalTask, TaskRunContext } from "@polpo-ai/sdk";

/** Live: a claim, a release, any status change (a task became ready, a completion was assessed). */
const EXTERNAL_EVENTS = ["task:claimed", "task:released", "task:transition", "task:created", "task:removed", "agent:updated"];
const EVENT_THROTTLE_MS = 1_500;

function useEventRefetch(refetch: () => Promise<void>): void {
  const { events } = useEvents(EXTERNAL_EVENTS, 1);
  const last = events.at(-1);
  const handled = useRef(last?.id);
  const lastRun = useRef(0);
  useEffect(() => {
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    const wait = Math.max(0, EVENT_THROTTLE_MS - (Date.now() - lastRun.current));
    const t = setTimeout(() => { lastRun.current = Date.now(); void refetch(); }, wait);
    return () => clearTimeout(t);
  }, [last, refetch]);
}

export interface UseExternalTasksReturn {
  tasks: ExternalTask[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  claim: (taskId: string, req?: { worker?: string; note?: string }) => Promise<{ claimId: string; task: ExternalTask }>;
  heartbeat: (taskId: string, req: { claimId?: string; worker?: string; note?: string }) => Promise<ExternalClaim>;
  complete: (taskId: string, req: ExternalCompleteRequest) => Promise<{ run: TaskRunContext }>;
  release: (taskId: string, req: { claimId?: string; worker?: string; reason?: string }) => Promise<ExternalTask>;
}

/**
 * External agents' tasks (agents with engine "external": an outside worker claims and completes
 * them), live. Default: every open task (claimable, waiting, claimed, paused) — pass `state` for one.
 */
export function useExternalTasks(query: { agent?: string; state?: ExternalTask["state"] | "all" } = {}): UseExternalTasksReturn {
  const { client } = usePolpoContext();
  const [tasks, setTasks] = useState<ExternalTask[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const agent = query.agent;
  const state = query.state ?? "all";
  const refetch = useCallback(async () => {
    try {
      setTasks(await client.listExternalTasks({ ...(agent ? { agent } : {}), state }));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client, agent, state]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useEventRefetch(refetch);
  const after = useCallback(<T,>(p: Promise<T>): Promise<T> => p.then(async (v) => { await refetch(); return v; }), [refetch]);
  return {
    tasks, isLoading, error, refetch,
    claim: (taskId, req = {}) => after(client.claimExternalTask(taskId, req)),
    heartbeat: (taskId, req) => after(client.heartbeatExternalTask(taskId, req)),
    complete: (taskId, req) => after(client.completeExternalTask(taskId, req)),
    release: (taskId, req) => after(client.releaseExternalTask(taskId, req)),
  };
}

export interface UseExternalAgentsReturn {
  agents: ExternalAgentSummary[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

/** The team's external agents with their claimable, waiting and claimed counts, live. */
export function useExternalAgents(): UseExternalAgentsReturn {
  const { client } = usePolpoContext();
  const [agents, setAgents] = useState<ExternalAgentSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      setAgents(await client.listExternalAgents());
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useEventRefetch(refetch);
  return { agents, isLoading, error, refetch };
}

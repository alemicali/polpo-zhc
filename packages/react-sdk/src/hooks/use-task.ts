import { useSyncExternalStore, useCallback, useEffect, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { selectTask } from "@polpo-ai/sdk";
import type { Task, TaskEngineOverride, TaskKillResult, UpdateTaskRequest } from "@polpo-ai/sdk";

export interface UseTaskReturn {
  task: Task | undefined;
  isLoading: boolean;
  error: Error | null;
  updateTask: (req: UpdateTaskRequest) => Promise<Task>;
  /** Set (effort and/or model over the agent's) or clear (null) the task's engine override. */
  setEngineOverride: (engineOverride: TaskEngineOverride | null) => Promise<Task>;
  deleteTask: () => Promise<void>;
  /** Stop it for good: cancelled (not failed), with the optional reason; its waiting dependents go with it (cascaded) unless cascade: false (waiting). */
  killTask: (reason?: string, o?: { cascade?: boolean }) => Promise<TaskKillResult>;
  /** Pause it (pending, assigned or running): a running one's run stops and continues on resume. */
  pauseTask: (reason?: string) => Promise<void>;
  /** Resume it (paused), with an optional message for its agent. */
  resumeTask: (message?: string) => Promise<void>;
  reassessTask: () => Promise<void>;
  retryTask: () => Promise<void>;
  queueTask: () => Promise<void>;
}

export function useTask(taskId: string): UseTaskReturn {
  const { client, store } = usePolpoContext();

  const task = useSyncExternalStore(
    store.subscribe,
    () => selectTask(store.getSnapshot(), taskId),
    () => selectTask(store.getServerSnapshot(), taskId),
  );

  const [isLoading, setIsLoading] = useState(!task);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (task) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    client
      .getTask(taskId)
      .then((t) => {
        if (!cancelled) {
          // Merge into store — setTasks would overwrite, so we use applyEvent
          store.applyEvent({
            id: "",
            event: "task:updated",
            data: { taskId: t.id, task: t },
            timestamp: new Date().toISOString(),
          });
          setIsLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err as Error);
          setIsLoading(false);
        }
      });
    return () => { cancelled = true; };
  }, [client, store, taskId, !!task]);

  const updateTask = useCallback(
    async (req: UpdateTaskRequest) => {
      return client.updateTask(taskId, req);
    },
    [client, taskId],
  );

  const setEngineOverride = useCallback(
    async (engineOverride: TaskEngineOverride | null) => client.setTaskEngineOverride(taskId, engineOverride),
    [client, taskId],
  );

  const deleteTask = useCallback(async () => {
    await client.deleteTask(taskId);
  }, [client, taskId]);

  // the task is cancelled (not failed); the optional reason is recorded on it. Its waiting
  // dependents are cancelled with it (cascaded) unless cascade: false (they stay pending: waiting)
  const killTask = useCallback(async (reason?: string, o: { cascade?: boolean } = {}) => {
    return client.killTask(taskId, { ...(reason?.trim() ? { reason: reason.trim() } : {}), ...(o.cascade === false ? { cascade: false } : {}) });
  }, [client, taskId]);

  const pauseTask = useCallback(async (reason?: string) => {
    await client.pauseTask(taskId, reason?.trim() ? { reason: reason.trim() } : {});
  }, [client, taskId]);

  const resumeTask = useCallback(async (message?: string) => {
    await client.resumeTask(taskId, message?.trim() ? { message: message.trim() } : {});
  }, [client, taskId]);

  const reassessTask = useCallback(async () => {
    await client.reassessTask(taskId);
  }, [client, taskId]);

  const retryTask = useCallback(async () => {
    await client.retryTask(taskId);
  }, [client, taskId]);

  const queueTask = useCallback(async () => {
    await client.queueTask(taskId);
  }, [client, taskId]);

  return { task, isLoading, error, updateTask, setEngineOverride, deleteTask, killTask, pauseTask, resumeTask, reassessTask, retryTask, queueTask };
}

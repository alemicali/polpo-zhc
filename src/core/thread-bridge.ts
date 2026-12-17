/**
 * Thread state from a task run (runner.ts, any engine): the runner is a separate process, so the
 * task's thread state (goal, topics, facts: docs/autonomy.md §8) is read and written by the server
 * over the notification socket. The thread is always the run's own task (taken from the run record,
 * never from the request).
 */
import { renderThreadHeader, threadUpdateToEvents, type ThreadUpdateArgs } from "@polpo-ai/core/thread-state";
import type { RunRecord } from "./run-store.js";
import { requestOverSocket } from "./notification.js";
import type { ThreadStateService } from "./thread-state-service.js";

const THREAD_TIMEOUT_MS = 20_000;

export interface ThreadWireRequest {
  type: "thread";
  runId: string;
  op: "get" | "update";
  update?: ThreadUpdateArgs;
}

export type ThreadWireReply = { ok: true; header: string } | { ok: false; error: string };

/** A task run's way to its thread state. */
export interface TaskThreadAccess {
  /** The header the agent sees (empty when there is nothing yet). */
  header(): Promise<string>;
  /** thread_update: returns the new header, or throws. */
  update(args: ThreadUpdateArgs): Promise<string>;
}

/** Runner side, over the notification socket. */
export function socketThread(socketPath: string, runId: string): TaskThreadAccess {
  return {
    header: async () => {
      const r = await requestOverSocket(socketPath, { type: "thread", runId, op: "get" }, THREAD_TIMEOUT_MS);
      return r.ok ? r.header : "";
    },
    update: async (update) => {
      const r = await requestOverSocket(socketPath, { type: "thread", runId, op: "update", update }, THREAD_TIMEOUT_MS);
      if (!r.ok) throw new Error(r.error);
      return r.header;
    },
  };
}

/** Server side: the run's task thread. */
export async function handleThreadWire(
  msg: ThreadWireRequest,
  deps: { service: ThreadStateService; run(runId: string): Promise<Pick<RunRecord, "agentName" | "taskId" | "status"> | undefined> },
): Promise<ThreadWireReply> {
  const run = typeof msg.runId === "string" ? await deps.run(msg.runId) : undefined;
  if (!run || run.status !== "running") return { ok: false, error: "this run is not running" };
  const thread = { kind: "task" as const, id: run.taskId };
  try {
    if (msg.op === "update") {
      const before = await deps.service.get(thread);
      const events = threadUpdateToEvents(msg.update ?? {}, before);
      if (!events.length) return { ok: false, error: "nothing to update: pass at least one field" };
      const { state } = await deps.service.append(thread, events, { agentName: run.agentName });
      return { ok: true, header: renderThreadHeader(state) };
    }
    return { ok: true, header: renderThreadHeader(await deps.service.get(thread)) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

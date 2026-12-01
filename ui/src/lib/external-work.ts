/**
 * External agents (agent.engine "external"): helpers shared by the agent page, the task page and
 * the task lists — is an agent external, what its workers' runs took, how to name a run's usage.
 */
import type { Task, TaskRunContext } from "@polpo-ai/react";

export function isExternalEngine(engine: unknown): boolean {
  return engine === "external";
}

export interface ExternalRunTotals {
  runs: number;
  tokens: number;
  cachedTokens: number;
  durationMs: number;
  /** What the runs actually cost (as the workers reported it; 0 on a subscription). */
  actualUsd: number;
  /** Their pay-as-you-go equivalent (reported, else estimated at list price; the actual cost when neither). */
  equivalentUsd: number;
}

/** The external runs (engine "external", finished) of these tasks, added up. */
export function externalRunTotals(tasks: Array<Pick<Task, "runs">>): ExternalRunTotals {
  const t: ExternalRunTotals = { runs: 0, tokens: 0, cachedTokens: 0, durationMs: 0, actualUsd: 0, equivalentUsd: 0 };
  for (const task of tasks) {
    for (const run of task.runs ?? []) {
      if (run.engine !== "external" || (run.status !== "completed" && run.status !== "failed")) continue;
      const actual = run.cost?.harnessUsd ?? 0;
      t.runs++;
      t.tokens += run.cost?.tokens ?? 0;
      t.cachedTokens += run.cost?.cachedTokens ?? 0;
      t.durationMs += run.durationMs ?? 0;
      t.actualUsd += actual;
      t.equivalentUsd += run.cost?.equivalentUsd ?? actual;
    }
  }
  return t;
}

/** The task's open external claim, from its runs (the server also sends it as `externalClaim`). */
export function openExternalRun(task: Pick<Task, "status" | "runs">): TaskRunContext | undefined {
  if (task.status !== "in_progress") return undefined;
  const last = task.runs?.at(-1);
  return last && last.engine === "external" && last.status === "running" ? last : undefined;
}

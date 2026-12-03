/**
 * A task's waiting dependents: what a kill cancels with it (the cascade), or leaves pending with
 * `cascade: false`. Pure (no stores), so clients (MCP tools, the UI) can show the chain before
 * the kill is confirmed.
 */

/** The fields of a task the walk reads. */
export interface DependentTaskLike {
  id: string;
  title: string;
  status: string;
  dependsOn?: readonly string[];
}

/**
 * The waiting tasks (pending, awaiting approval) that depend on `taskId`, directly or down the
 * chain through other waiting tasks, in discovery order.
 */
export function waitingDependents<T extends DependentTaskLike>(tasks: readonly T[], taskId: string): T[] {
  const out: T[] = [];
  const reach = new Set([taskId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of tasks) {
      if (reach.has(t.id) || (t.status !== "pending" && t.status !== "awaiting_approval")) continue;
      if (!(t.dependsOn ?? []).some((id) => reach.has(id))) continue;
      reach.add(t.id);
      out.push(t);
      changed = true;
    }
  }
  return out;
}

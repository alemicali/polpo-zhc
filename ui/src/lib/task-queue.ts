/**
 * Why a ready (pending) task waits for a free slot (core computer-capacity.ts): its agent is at its
 * maxConcurrency, the computer it runs on is at its maxConcurrentRuns (every computer it could
 * use, for an agent with several), or the instance is at settings.maxConcurrency. It starts by
 * itself when a slot frees. "external": an external agent's task, waiting for an outside worker.
 * Live through the task:queued event.
 */
import type { Task, TaskQueueReason } from "@polpo-ai/react";

/** The queue reason of a task that waits now (pending only). */
export function taskQueueOf(task: Pick<Task, "status" | "queue">): TaskQueueReason | undefined {
  return task.status === "pending" ? task.queue : undefined;
}

/** «in coda: ms-nina-01 al massimo (2/2)», «in coda: agente nina al massimo (8/8)». */
export function taskQueueText(q: TaskQueueReason): string {
  if (q.reason === "external") return "in attesa di un lavoratore esterno";
  if (q.reason === "computer") {
    if (q.computers && q.computers.length > 1) {
      return `in coda: tutti i computer di ${q.agent} al massimo (${q.computers.map((c) => `${c.id} ${c.running}/${c.max}`).join(", ")})`;
    }
    return `in coda: ${q.computer ?? "il computer"} al massimo (${q.running}/${q.max})`;
  }
  if (q.reason === "agent") return `in coda: agente ${q.agent} al massimo (${q.running}/${q.max})`;
  return `in coda: istanza al massimo (${q.running}/${q.max})`;
}

/** What frees it, in a line. */
export function taskQueueHint(q: TaskQueueReason): string {
  if (q.reason === "external") return `Polpo non avvia i task di ${q.agent}: li prende un lavoratore esterno dall'API (/api/v1/external). I limiti di concorrenza non si applicano.`;
  if (q.reason === "computer") return "Parte da solo appena il computer ha uno slot libero (il limite vale per tutti gli agenti che lo usano). Puoi alzarlo dalle Impostazioni del computer.";
  if (q.reason === "agent") return `Parte da solo appena ${q.agent} finisce un altro task. Puoi alzare il massimo dell'agente dalle sue impostazioni.`;
  return "Parte da solo appena si libera uno slot dell'istanza (settings.maxConcurrency).";
}

/**
 * Confirmation of a task's Kill: the task is cancelled (not failed), and so are the waiting tasks
 * that depend on it, down the chain (listed here before it happens). "Also cancel the tasks that
 * depend on it" off kills only this task (cascade: false): its dependents stay pending until it is
 * retried and done, or their dependsOn points at another task. After the kill, a toast says which
 * tasks went with it (the server's answer).
 */
import { useEffect, useMemo, useState } from "react";
import { waitingDependents } from "@polpo-ai/core/task-dependents";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

export interface KillTarget {
  id: string;
  title: string;
  status: string;
}

export interface KillChoice {
  cascade: boolean;
  reason?: string;
}

export function KillTaskDialog({
  target, tasks, onCancel, onConfirm,
}: {
  target: KillTarget | null;
  /** Every task known (to list the dependents); the server's answer is what counts. */
  tasks: ReadonlyArray<{ id: string; title: string; status: string; dependsOn?: readonly string[] }>;
  onCancel: () => void;
  onConfirm: (choice: KillChoice) => void;
}) {
  const [cascade, setCascade] = useState(true);
  const [reason, setReason] = useState("");
  useEffect(() => { if (target) { setCascade(true); setReason(""); } }, [target?.id]);
  const dependents = useMemo(() => (target ? waitingDependents(tasks, target.id) : []), [tasks, target]);
  return (
    <Dialog open={!!target} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent className="sm:max-w-md" data-testid="kill-task-dialog">
        <DialogHeader>
          <DialogTitle>Kill "{target?.title}"?</DialogTitle>
          <DialogDescription>
            Its run stops and the task is cancelled, not failed. Retry runs it again.
          </DialogDescription>
        </DialogHeader>
        {dependents.length > 0 && (
          <div className="space-y-2 text-sm">
            <label className="flex items-start gap-2">
              <Checkbox checked={cascade} onCheckedChange={(v) => setCascade(v === true)} aria-label="Also cancel the tasks that depend on it" data-testid="kill-cascade" />
              <span>
                Also cancel the {dependents.length} task{dependents.length === 1 ? "" : "s"} that depend{dependents.length === 1 ? "s" : ""} on it
                <span className="block text-xs text-muted-foreground">
                  {cascade
                    ? "They would never run without it."
                    : "They stay pending: they run once this task is retried and done, or once their dependency points at another task."}
                </span>
              </span>
            </label>
            <ul data-testid="kill-dependents" className="max-h-40 space-y-0.5 overflow-y-auto rounded-md border border-border p-2 text-xs">
              {dependents.map((t) => (
                <li key={t.id} className="flex items-baseline justify-between gap-2">
                  <span className={cascade ? "text-foreground" : "text-muted-foreground"}>{t.title}</span>
                  <span className="shrink-0 font-mono text-muted-foreground">{cascade ? "cancelled" : "stays pending"}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} rows={2} placeholder="Why (optional, recorded on the task)" aria-label="Reason" />
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button variant="destructive" data-testid="kill-confirm"
            onClick={() => onConfirm({ cascade, ...(reason.trim() ? { reason: reason.trim() } : {}) })}>
            {dependents.length && cascade ? `Kill ${dependents.length + 1} tasks` : "Kill"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The toast after a kill: which tasks went with it, or stayed pending. */
export function killResultMessage(r: { cascaded?: Array<{ title: string }>; waiting?: Array<{ title: string }> } | undefined): string {
  const names = (list: Array<{ title: string }>) => list.slice(0, 5).map((t) => `"${t.title}"`).join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");
  if (r?.cascaded?.length) return `Task stopped (cancelled, not failed), with ${r.cascaded.length} that depended on it: ${names(r.cascaded)}`;
  if (r?.waiting?.length) return `Task stopped (cancelled, not failed). Its dependents stay pending: ${names(r.waiting)}`;
  return "Task stopped: cancelled, not failed";
}

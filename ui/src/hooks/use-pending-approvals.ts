import { useCallback, useEffect, useRef, useState } from "react";
import { useEvents, usePolpo } from "@polpo-ai/react";
import type { ApprovalRequest } from "@polpo-ai/react";

const APPROVAL_EVENTS = ["approval:requested", "approval:resolved", "approval:rejected", "approval:timeout", "approval:withdrawn"];

/** Pending requests (of one task, or of one mission), live on approval events. */
export function usePendingApprovals(filter: { taskId?: string; missionId?: string; enabled?: boolean } = {}): { pending: ApprovalRequest[]; refetch: () => void } {
  const { client } = usePolpo();
  const [pending, setPending] = useState<ApprovalRequest[]>([]);
  const enabled = filter.enabled !== false;
  const { taskId, missionId } = filter;

  const refetch = useCallback(() => {
    if (!enabled || typeof client?.getApprovals !== "function") return;
    client.getApprovals("pending", taskId ? { taskId } : undefined)
      .then((list) => setPending(list
        .filter((a) => !missionId || a.missionId === missionId || (a.payload as { task?: { missionId?: string } } | null)?.task?.missionId === missionId)
        .sort((a, b) => new Date(a.requestedAt).getTime() - new Date(b.requestedAt).getTime())))
      .catch(() => {});
  }, [client, enabled, taskId, missionId]);

  useEffect(() => { refetch(); }, [refetch]);

  const { events } = useEvents(APPROVAL_EVENTS, 1);
  const latest = events.at(-1)?.id;
  const handled = useRef(latest);
  useEffect(() => {
    if (!latest || handled.current === latest) return;
    handled.current = latest;
    refetch();
  }, [latest, refetch]);

  return { pending: enabled ? pending : [], refetch };
}

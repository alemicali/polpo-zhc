/**
 * Where approvals show up outside their page: the task page (the full card of its pending
 * request), the mission page and the notifications page (compact cards of what waits), the chat
 * (compact cards under a list of approvals).
 */
import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { usePolpo } from "@polpo-ai/react";
import type { ApprovalRequest } from "@polpo-ai/react";
import { usePendingApprovals } from "@/hooks/use-pending-approvals";
import { ApprovalCard, ApprovalCompactCard, ApprovalCompactList } from "./approval-card";

/** The task page: the full card of what the task waits for. */
export function TaskApprovalPanel({ taskId, enabled = true }: { taskId: string; enabled?: boolean }) {
  const { pending, refetch } = usePendingApprovals({ taskId, enabled });
  if (!pending.length) return null;
  return (
    <div className="space-y-2" data-testid="task-approval-panel">
      {pending.map((r) => <ApprovalCard key={r.id} request={r} onResolved={refetch} />)}
    </div>
  );
}

function WaitingHeading({ count }: { count: number }) {
  return (
    <h3 className="flex items-center gap-1.5 text-label text-warning">
      <ShieldAlert className="h-3.5 w-3.5" aria-hidden />
      Waiting for your decision ({count})
    </h3>
  );
}

/** The mission page: compact cards of its pending requests. */
export function MissionApprovalsPanel({ missionId }: { missionId: string }) {
  const { pending } = usePendingApprovals({ missionId });
  if (!pending.length) return null;
  return (
    <section className="shrink-0 space-y-2" data-testid="mission-approvals-panel">
      <WaitingHeading count={pending.length} />
      <ApprovalCompactList requests={pending} max={3} />
    </section>
  );
}

/** The notifications page: what waits for a decision, on top of what was sent. */
export function PendingApprovalsStrip({ max = 3 }: { max?: number }) {
  const { pending } = usePendingApprovals();
  if (!pending.length) return null;
  return (
    <section className="space-y-2 shrink-0" data-testid="pending-approvals-strip">
      <WaitingHeading count={pending.length} />
      <ApprovalCompactList requests={pending} max={max} />
    </section>
  );
}

/** The chat: compact cards of the pending requests a tool listed (by id). */
export function ChatApprovalCards({ ids }: { ids: readonly string[] }) {
  const { client } = usePolpo();
  const [requests, setRequests] = useState<ApprovalRequest[]>([]);
  const key = ids.join(",");
  useEffect(() => {
    if (!key || typeof client?.getApprovals !== "function") return;
    let cancelled = false;
    client.getApprovals("pending")
      .then((list) => { if (!cancelled) setRequests(key.split(",").map((id) => list.find((a) => a.id === id)).filter((a): a is ApprovalRequest => !!a)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [client, key]);
  if (!requests.length) return null;
  return (
    <div className="my-2 space-y-2" data-testid="chat-approval-cards">
      {requests.map((r) => <ApprovalCompactCard key={r.id} request={r} />)}
    </div>
  );
}

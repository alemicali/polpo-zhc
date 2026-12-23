import { useState, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Card,
  CardContent,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ShieldCheck,
  ShieldAlert,
  CheckCircle2,
  XCircle,
  Loader2,
  RefreshCw,
  Search,
} from "lucide-react";
import { useApprovals } from "@polpo-ai/react";
import type { ApprovalRequest } from "@polpo-ai/react";
import { useAsyncAction } from "@/hooks/use-polpo";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { StatValue } from "@/components/shared/stat-value";
import { ApprovalCard } from "@/components/approvals/approval-card";
import { PageScroll } from "@/components/layout/page-scroll";

/** Words of a request's payload snapshot to search in (task title, group). */
function payloadWords(a: ApprovalRequest): string {
  const p = a.payload as { task?: { title?: unknown; group?: unknown; assignTo?: unknown } } | null | undefined;
  const t = p && typeof p === "object" ? p.task : undefined;
  return t ? [t.title, t.group, t.assignTo].filter((x) => typeof x === "string").join(" ").toLowerCase() : "";
}

// ── Stat card ──

const statGradients: Record<string, string> = {
  "text-warning": "from-warning/60 to-warning/20",
  "text-info": "from-info/60 to-info/20",
  "text-success": "from-success/60 to-success/20",
  "text-destructive": "from-destructive/60 to-destructive/20",
};

function StatCard({
  label,
  value,
  icon: Icon,
  color,
  bg,
  accent,
}: {
  label: string;
  value: number;
  icon: React.ElementType;
  color: string;
  bg: string;
  accent?: boolean;
}) {
  return (
    <Card className={cn(
      "relative overflow-hidden transition-all bg-card/80 backdrop-blur-surface border-border/40",
      accent && value > 0 && "ring-1 ring-warning/30 glow-warning"
    )}>
      <CardContent className="p-4">
        <div className="flex items-start justify-between">
          <StatValue label={label} value={value} tone={accent && value > 0 ? "warning" : "default"} />
          <div className={cn("flex h-9 w-9 items-center justify-center rounded-lg", bg)}>
            <Icon className={cn("h-4 w-4", color)} />
          </div>
        </div>
      </CardContent>
      <div className={cn("absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r", statGradients[color] ?? "from-primary/40 to-primary/10")} />
    </Card>
  );
}

// ── Main page ──

export function ApprovalsPage() {
  const { approvals, pending, approve, reject, refetch, loading } = useApprovals();
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState<"pending" | "all" | "approved" | "rejected">("pending");
  const [searchParams] = useSearchParams();
  // /approvals?request=<id>: a link from a notification, the task page or the chat.
  const focusId = searchParams.get("request");
  const [handleRefresh, isRefreshing] = useAsyncAction(async () => {
    await refetch();
  });

  const handleApprove = async (id: string, note?: string) => {
    try {
      await approve(id, { resolvedBy: "ui-operator", ...(note ? { note } : {}) });
      toast.success(note ? `Approved: ${note.length > 60 ? `${note.slice(0, 60)}…` : note}` : "Request approved");
    } catch (e) {
      toast.error(`Approval failed: ${(e as Error).message}`);
    }
  };

  const handleReject = async (id: string, feedback: string) => {
    try {
      await reject(id, feedback, "ui-operator");
      toast.success("Rejected: the agent gets your note");
    } catch (e) {
      toast.error(`Rejection failed: ${(e as Error).message}`);
    }
  };

  // Filtered list
  const filtered = useMemo(() => {
    let list = approvals;
    const focused = focusId ? approvals.find((a) => a.id === focusId) : undefined;
    if (focused && !search) {
      const rest = approvals.filter((a) => a.id !== focusId && (tab === "all" || a.status === "pending"));
      return [focused, ...rest.sort((a, b) => new Date(b.requestedAt).getTime() - new Date(a.requestedAt).getTime())];
    }
    if (tab === "pending") list = list.filter((a) => a.status === "pending");
    else if (tab === "approved") list = list.filter((a) => a.status === "approved");
    else if (tab === "rejected") list = list.filter((a) => a.status === "rejected" || a.status === "timeout" || a.status === "withdrawn");

    if (search) {
      const q = search.toLowerCase();
      list = list.filter(
        (a) =>
          a.gateName.toLowerCase().includes(q) ||
          a.gateId.toLowerCase().includes(q) ||
          (a.taskId ?? "").toLowerCase().includes(q) ||
          (a.missionId ?? "").toLowerCase().includes(q) ||
          (a.note ?? "").toLowerCase().includes(q) ||
          (a.resolvedBy ?? "").toLowerCase().includes(q) ||
          payloadWords(a).includes(q)
      );
    }

    return list.sort(
      (a, b) => new Date(b.requestedAt).getTime() - new Date(a.requestedAt).getTime()
    );
  }, [approvals, tab, search, focusId]);

  // Counts for tabs
  const counts = useMemo(() => ({
    pending: approvals.filter((a) => a.status === "pending").length,
    approved: approvals.filter((a) => a.status === "approved").length,
    rejected: approvals.filter((a) => a.status === "rejected" || a.status === "timeout" || a.status === "withdrawn").length,
    all: approvals.length,
  }), [approvals]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  const tabs = [
    { value: "pending" as const, label: "Pending", count: counts.pending, accent: true },
    { value: "all" as const, label: "All", count: counts.all },
    { value: "approved" as const, label: "Approved", count: counts.approved },
    { value: "rejected" as const, label: "Not approved", count: counts.rejected },
  ];

  return (
    <PageScroll className="gap-4">
      {/* ── Stats row ── */}
      <div className="grid grid-cols-2 gap-2 shrink-0 sm:grid-cols-4 sm:gap-3">
        <StatCard
          label="Total Requests"
          value={counts.all}
          icon={ShieldCheck}
          color="text-info"
          bg="bg-info/10"
        />
        <StatCard
          label="Awaiting Review"
          value={counts.pending}
          icon={ShieldAlert}
          color="text-warning"
          bg="bg-warning/10"
          accent
        />
        <StatCard
          label="Approved"
          value={counts.approved}
          icon={CheckCircle2}
          color="text-success"
          bg="bg-success/10"
        />
        <StatCard
          label="Not approved"
          value={counts.rejected}
          icon={XCircle}
          color="text-destructive"
          bg="bg-destructive/10"
        />
      </div>

      {/* ── Toolbar ── */}
      <div className="flex shrink-0 flex-col gap-2 lg:flex-row lg:items-center lg:gap-3">
        {/* Tab buttons */}
        <div className="flex max-w-full items-center gap-1 overflow-x-auto scrollbar-none pb-0.5 lg:overflow-visible lg:pb-0">
          {tabs.map((t) => (
            <Button
              key={t.value}
              variant={tab === t.value ? "default" : "ghost"}
              size="sm"
              className={cn(
                "h-7 text-xs gap-1.5",
                t.accent && tab !== t.value && counts.pending > 0 && "text-warning"
              )}
              onClick={() => setTab(t.value)}
            >
              {t.label}
              <Badge
                variant="secondary"
                className={cn(
                  "text-micro",
                  t.accent && counts.pending > 0 && tab !== t.value && "bg-warning/20 text-warning"
                )}
              >
                {t.count}
              </Badge>
            </Button>
          ))}
        </div>

        <div className="relative min-w-0 flex-1 lg:w-64 lg:flex-none">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            placeholder="Search approvals..."
            className="pl-9 h-8 text-sm"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <Button variant="outline" size="sm" className="h-8 shrink-0 gap-1.5 self-start lg:self-auto" onClick={handleRefresh} disabled={isRefreshing}>
          <RefreshCw className={cn("h-3.5 w-3.5", isRefreshing && "animate-spin")} />
        </Button>
      </div>

      {/* ── Pending highlight banner ── */}
      {pending.length > 0 && tab !== "pending" && (
        <div
          className="flex items-center gap-3 rounded-lg border border-warning/20 bg-warning/5 backdrop-blur-surface px-4 py-2.5 cursor-pointer hover:bg-warning/10 transition-colors shrink-0"
          onClick={() => setTab("pending")}
        >
          <ShieldAlert className="h-4 w-4 text-warning shrink-0" />
          <span className="text-xs font-medium text-warning">
            {pending.length} approval{pending.length !== 1 ? "s" : ""} awaiting review
          </span>
          <span className="text-micro text-muted-foreground ml-auto">Click to view</span>
        </div>
      )}

      {/* ── Approval list ── */}
      {filtered.length === 0 ? (
        <Card className="flex-1">
          <CardContent className="flex flex-col items-center justify-center py-20 text-muted-foreground">
            <ShieldCheck className="h-12 w-12 mb-4 text-primary/30" />
            <p className="text-sm font-medium">
              {approvals.length === 0
                ? "No approval requests yet"
                : tab === "pending"
                  ? "No pending approvals"
                  : "No matching approvals"}
            </p>
            <p className="text-xs mt-1 text-center max-w-xs">
              {approvals.length === 0
                ? "Approval gates pause task execution until a human reviewer acts"
                : "Try switching tabs or adjusting your search"}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div>
          <div className="mx-auto max-w-4xl space-y-3 pb-bottom-nav lg:pb-0">
            {filtered.map((req) => (
              <ApprovalCard
                key={req.id}
                request={req}
                onApprove={handleApprove}
                onReject={handleReject}
                onResolved={refetch}
                highlighted={req.id === focusId}
              />
            ))}
          </div>
        </div>
      )}

    </PageScroll>
  );
}

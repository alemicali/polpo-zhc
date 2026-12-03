import { useState, useMemo, memo, createContext, use } from "react";
import { Virtuoso } from "react-virtuoso";
import {
  Card,
  CardContent,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  CheckCircle2,
  AlertTriangle,
  Ban,
  Loader2,
  RotateCcw,
  XCircle,
  Search,
  RefreshCw,
  Eye,
  EyeOff,
  Star,
  ListChecks,
  Bot,
  GitBranch,
  Wrench,
  Zap,
  FileEdit,
  LayoutList,
  Columns3,
  Target,
  Users,
  Check,
  ArrowUpDown,
  Layers,
  ChevronRight,
  ChevronDown,
  Settings2,
  Pause,
  Play,
  Hourglass,
  UserRoundCog,
} from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import type { Task, TaskStatus, AgentProcess, AgentConfig, TaskFacets } from "@polpo-ai/react";
import { formatDistanceToNow } from "date-fns";
import { cn } from "@/lib/utils";
import { taskStatusStyles, taskPhaseStyles, taskNotReachedStyle } from "@/lib/status-tokens";
import { isNotReached, notReachedOf, notReachedTooltip, taskDisplayStyle } from "@/lib/task-not-reached";
import { MultiSelectFilter } from "@/components/shared/multi-select-filter";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { TaskCostBadge, TaskEngineBadge } from "@/components/shared/run-context";
import { ProfileBadge } from "@/components/shared/profile-badge";
import { taskProfileOf } from "@/lib/engines";
import { taskCostSummaryOf } from "@/lib/task-cost";
import { canPauseTask, pauseSummary } from "@/lib/task-pause";
import { taskQueueHint, taskQueueOf, taskQueueText } from "@/lib/task-queue";
import { cancellationSummary } from "@/lib/task-cancel";
import {
  useTasksPageState,
  useTaskActions,
} from "@/hooks/use-tasks-page";
import { TaskActionsProvider } from "@/hooks/task-actions-provider";
import type {
  GroupByKey,
  ColumnByKey,
  SortKey,
  CardFieldVisibility,
  StatusTab,
} from "@/hooks/use-tasks-page";
import { TimeRangeFilter } from "@/components/shared/time-range-filter";
import { getTimeRangeLabel } from "@/lib/time-filter";
import { PageFill } from "@/components/layout/page-scroll";
import { KillTaskDialog } from "@/components/tasks/kill-task-dialog";

// ── Slim rows ──
// The list loads the slim projection (counts instead of the arrays); a task updated by a live
// event is the full record. Both read the same here.

/** The engine profile its latest run used (else the one set on the task, or for its next run). */
function TaskProfileBadge({ task }: { task: object }) {
  const p = taskProfileOf(task as Parameters<typeof taskProfileOf>[0]);
  return p ? <ProfileBadge id={p.profile} prefix={p.source === "next-run" ? "next" : undefined} className="shrink-0" /> : null;
}

/** An assessment's checks: the full record's list, or the slim row's count. */
function checksCountOf(assessment: { checks?: readonly unknown[]; checksCount?: number }): number {
  return assessment.checks?.length ?? assessment.checksCount ?? 0;
}

/** A task's expectations: the full record's list, or the slim row's count. */
function expectationsCountOf(task: { expectations?: readonly unknown[]; expectationsCount?: number }): number {
  return task.expectations?.length ?? task.expectationsCount ?? 0;
}

// ── Card settings context (avoids prop drilling) ──

interface CardSettingsCtx {
  fields: CardFieldVisibility;
  agentConfigMap: Record<string, AgentConfig>;
}

const CardSettingsContext = createContext<CardSettingsCtx | null>(null);

function useCardSettings(): CardSettingsCtx {
  const ctx = use(CardSettingsContext);
  if (!ctx) throw new Error("useCardSettings must be used within CardSettingsContext");
  return ctx;
}

// ── Task row for list view ──

const TaskRow = memo(function TaskRow({
  task,
  process,
  allTasks,
}: {
  task: Task;
  process?: AgentProcess;
  allTasks?: Task[];
}) {
  const { retry, kill, pause, resume, queue, click } = useTaskActions();
  const { fields, agentConfigMap } = useCardSettings();
  // a task a decision left out shows "Not reached" (muted, dashed), never done
  const cfg = taskDisplayStyle(task);
  const skip = notReachedOf(task);
  const Icon = cfg.icon;
  const assessment = task.result?.assessment;
  const phase = task.phase && task.phase !== "execution" ? phaseConfig[task.phase] : null;
  const agent = agentConfigMap[task.assignTo];
  const identity = agent?.identity;
  const hasAvatar = !!identity?.avatar;

  const unresolvedDeps = task.dependsOn.filter((depId) => {
    const dep = allTasks?.find(t => t.id === depId);
    return !dep || dep.status !== "done";
  });
  const isBlocked = unresolvedDeps.length > 0 && (task.status === "pending" || task.status === "assigned");

  return (
    <div
      className={cn(
        "group flex items-center gap-3 px-3 py-2 rounded-lg border transition-all cursor-pointer",
        "hover:shadow-raised hover:border-primary/25",
        "bg-card shadow-card",
        isBlocked ? "border-warning/40 bg-warning/[0.03]" : "border-border",
        skip && "border-dashed opacity-60 shadow-none",
      )}
      data-not-reached={skip ? "true" : undefined}
      onClick={() => click(task.id)}
    >
      {/* Status icon */}
      <Tooltip>
        <TooltipTrigger asChild>
          <Icon className={cn("h-4 w-4 shrink-0", cfg.color, task.status === "in_progress" && "animate-spin")} />
        </TooltipTrigger>
        <TooltipContent side="left" className="text-xs">{skip ? `${cfg.label}: ${notReachedTooltip(skip)}` : cfg.label}</TooltipContent>
      </Tooltip>

      {/* Title — takes remaining space */}
      <span className="text-sm font-medium truncate min-w-0 flex-1">{task.title}</span>

      {/* Paused: who and why in the tooltip */}
      {task.status === "paused" && <PausedBadge task={task} />}
      {/* An external agent's task claimed by an outside worker: who and since when */}
      <ExternalClaimBadge task={task} />
      {task.status === "cancelled" && <CancelledBadge task={task} />}

      {/* Waiting for a free slot: its agent's, its computer's or the instance's cap */}
      {taskQueueOf(task) && <QueuedBadge task={task} />}

      {/* Phase badge */}
      {fields.phase && phase && (
        <span className={cn(
          "inline-flex items-center gap-0.5 rounded-sm px-1.5 py-0.5 text-micro font-medium leading-none shrink-0",
          phase.color, "bg-current/10",
        )}>
          <phase.icon className="h-2.5 w-2.5" />
          {phase.label}
        </span>
      )}

      {/* Blocked indicator */}
      {fields.deps && isBlocked && (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex items-center gap-0.5 rounded-sm bg-warning/15 text-warning px-1.5 py-0.5 text-micro font-semibold leading-none shrink-0">
              <AlertTriangle className="h-2.5 w-2.5" />
              Blocked
            </span>
          </TooltipTrigger>
          <TooltipContent className="text-xs">
            {unresolvedDeps.map((depId) => {
              const dep = allTasks?.find(t => t.id === depId);
              return <div key={depId}>Blocked by {dep ? dep.title : depId.slice(0, 8)}</div>;
            })}
          </TooltipContent>
        </Tooltip>
      )}

      {/* Mission */}
      {fields.mission && task.group && (
        <span className="inline-block rounded-sm bg-primary/10 text-primary px-1.5 py-0.5 text-micro font-medium leading-none truncate max-w-[100px] shrink-0">
          {task.group}
        </span>
      )}

      {/* Agent */}
      {(fields.identityName || fields.agentId) && (
        <div className="flex items-center gap-1.5 shrink-0 min-w-0 max-w-[140px]">
          {fields.avatar && (
            <div className="shrink-0">
              {hasAvatar
                ? <AgentAvatar avatar={identity?.avatar} name={task.assignTo} size="xs" />
                : <div className="flex items-center justify-center rounded-lg size-5 bg-muted/50">
                    <AgentAvatar name={task.assignTo} size="xs" />
                  </div>
              }
            </div>
          )}
          <span className="text-micro text-muted-foreground truncate">
            {fields.identityName && identity?.displayName ? identity.displayName : task.assignTo}
          </span>
          <TaskEngineBadge task={task} agentEngine={(agent as { engine?: unknown } | undefined)?.engine} size={12} />
          <TaskProfileBadge task={task} />
        </div>
      )}

      {/* Score */}
      {fields.score && assessment?.globalScore != null && (
        <Tooltip>
          <TooltipTrigger asChild>
            <div className={cn(
              "flex items-center gap-0.5 rounded-sm px-1 py-0.5 shrink-0",
              assessment.passed ? "bg-success/10" : "bg-destructive/10"
            )}>
              <Star className={cn("h-2.5 w-2.5", assessment.passed ? "text-success" : "text-destructive")} />
              <span className={cn("text-micro font-bold tabular-nums", assessment.passed ? "text-success" : "text-destructive")}>
                {assessment.globalScore.toFixed(1)}
              </span>
            </div>
          </TooltipTrigger>
          <TooltipContent className="text-xs">
            {assessment.passed ? "Passed" : "Failed"} — {checksCountOf(assessment)} check{checksCountOf(assessment) !== 1 ? "s" : ""}
          </TooltipContent>
        </Tooltip>
      )}

      {/* Dependencies count */}
      {fields.deps && task.dependsOn.length > 0 && !isBlocked && (
        <span className="inline-flex items-center gap-0.5 text-micro text-muted-foreground/50 shrink-0">
          <GitBranch className="h-2.5 w-2.5" />{task.dependsOn.length}
        </span>
      )}

      {/* Retries */}
      {fields.retries && task.retries > 0 && (
        <span className="inline-flex items-center gap-0.5 text-micro text-muted-foreground shrink-0">
          <RotateCcw className="h-2.5 w-2.5" />{task.retries}
        </span>
      )}

      {/* Total cost: every run (retries, continuations), not the latest */}
      {fields.cost && <TaskCostBadge cost={taskCostSummaryOf(task)} />}

      {/* Live activity (compact) */}
      {process && (
        <div className="flex items-center gap-1.5 shrink-0 min-w-0 max-w-[150px]">
          <div className="h-1.5 w-1.5 rounded-pill bg-primary animate-pulse shrink-0" />
          {process.activity.lastTool && (
            <span className="text-micro font-mono text-primary truncate">{process.activity.lastTool}</span>
          )}
          {process.activity.toolCalls > 0 && (
            <span className="text-micro text-muted-foreground/50 flex items-center gap-0.5 shrink-0">
              <Zap className="h-2 w-2" />{process.activity.toolCalls}
            </span>
          )}
        </div>
      )}

      {/* Time */}
      {fields.time && (
        <span className="text-micro text-muted-foreground/40 shrink-0 tabular-nums w-[70px] text-right">
          {formatDistanceToNow(new Date(task.updatedAt), { addSuffix: true })}
        </span>
      )}

      {/* Actions */}
      <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
        {task.status === "draft" && (
          <Button variant="ghost" size="sm" className="h-5 w-5 p-0 text-muted-foreground hover:text-info" onClick={(e) => { e.stopPropagation(); queue(task.id); }}>
            <Zap className="h-3 w-3" />
          </Button>
        )}
        {(task.status === "failed" || task.status === "cancelled") && (
          <Button variant="ghost" size="sm" className="h-5 w-5 p-0 text-muted-foreground hover:text-warning" aria-label="Retry" title="Retry" onClick={(e) => { e.stopPropagation(); retry(task.id); }}>
            <RotateCcw className="h-3 w-3" />
          </Button>
        )}
        {canPauseTask(task) && (
          <Button variant="ghost" size="sm" className="h-5 w-5 p-0 text-muted-foreground hover:text-warning" aria-label="Pause" title="Pause" onClick={(e) => { e.stopPropagation(); pause(task.id); }}>
            <Pause className="h-3 w-3" />
          </Button>
        )}
        {task.status === "paused" && (
          <Button variant="ghost" size="sm" className="h-5 w-5 p-0 text-muted-foreground hover:text-success" aria-label="Resume" title="Resume" onClick={(e) => { e.stopPropagation(); resume(task.id); }}>
            <Play className="h-3 w-3" />
          </Button>
        )}
        {(task.status === "in_progress" || task.status === "assigned") && (
          <Button variant="ghost" size="sm" className="h-5 w-5 p-0 text-muted-foreground hover:text-destructive" onClick={(e) => { e.stopPropagation(); kill(task.id); }}>
            <XCircle className="h-3 w-3" />
          </Button>
        )}
      </div>
    </div>
  );
});

// ── Paused badge (who and why in the tooltip) ──

function PausedBadge({ task }: { task: Task }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span data-testid="task-paused-badge" className="inline-flex items-center gap-0.5 rounded-sm bg-warning/15 text-warning px-1.5 py-0.5 text-micro font-semibold leading-none shrink-0 max-w-[200px] truncate">
          <Pause className="h-2.5 w-2.5 shrink-0" />
          Paused
        </span>
      </TooltipTrigger>
      <TooltipContent className="text-xs max-w-xs">{pauseSummary(task)}</TooltipContent>
    </Tooltip>
  );
}

// ── Queued badge (why it waits for a slot) ──

function QueuedBadge({ task }: { task: Task }) {
  const q = taskQueueOf(task)!;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span data-testid="task-queued-badge" data-reason={q.reason} className="inline-flex items-center gap-0.5 rounded-sm bg-info/15 text-info px-1.5 py-0.5 text-micro font-semibold leading-none shrink-0 max-w-[240px] truncate">
          <Hourglass className="h-2.5 w-2.5 shrink-0" />
          {q.reason === "external" ? "lavoratore esterno" : q.reason === "computer" ? `${q.computer ?? "computer"} ${q.running}/${q.max}` : q.reason === "agent" ? `agente ${q.running}/${q.max}` : `istanza ${q.running}/${q.max}`}
        </span>
      </TooltipTrigger>
      <TooltipContent className="text-xs max-w-xs"><span className="first-letter:uppercase block">{taskQueueText(q)}</span>{taskQueueHint(q)}</TooltipContent>
    </Tooltip>
  );
}

// ── External claim badge (an outside worker has the task) ──

function ExternalClaimBadge({ task }: { task: Task }) {
  const claim = task.externalClaim;
  if (!claim || task.status !== "in_progress") return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span data-testid="task-external-claim-badge" className="inline-flex items-center gap-0.5 rounded-sm bg-info/15 text-info px-1.5 py-0.5 text-micro font-semibold leading-none shrink-0 max-w-[200px] truncate">
          <UserRoundCog className="h-2.5 w-2.5 shrink-0" />
          {claim.worker ?? "External"}
        </span>
      </TooltipTrigger>
      <TooltipContent className="text-xs max-w-xs">
        Claimed by {claim.worker ?? "an external worker"} {formatDistanceToNow(new Date(claim.claimedAt), { addSuffix: true })}
        {claim.heartbeatAt ? ` · last heartbeat ${formatDistanceToNow(new Date(claim.heartbeatAt), { addSuffix: true })}` : ""}
      </TooltipContent>
    </Tooltip>
  );
}

// ── Cancelled badge (who and why in the tooltip; never the failed colour) ──

function CancelledBadge({ task }: { task: Task }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span data-testid="task-cancelled-badge" className="inline-flex items-center gap-0.5 rounded-sm bg-status-cancelled/15 text-status-cancelled px-1.5 py-0.5 text-micro font-semibold leading-none shrink-0 max-w-[200px] truncate">
          <Ban className="h-2.5 w-2.5 shrink-0" />
          Cancelled
        </span>
      </TooltipTrigger>
      <TooltipContent className="text-xs max-w-xs">{cancellationSummary(task)}</TooltipContent>
    </Tooltip>
  );
}

// ── Status config ──

const statusConfig = taskStatusStyles;
const phaseConfig = taskPhaseStyles;

// ── Server aggregates ──
//
// A task and a server bucket (TaskFacets.buckets) share one key: status, group, agent, not
// reached. Columns and groups match on that key, so their counts are sums over the server's
// buckets (every task matching the filters) while their cards are the tasks loaded so far.

interface TaskKey {
  status: string;
  group: string | null;
  assignTo: string;
  notReached: boolean;
}

function taskKey(t: Task): TaskKey {
  return { status: t.status, group: t.group ?? null, assignTo: t.assignTo, notReached: isNotReached(t) };
}

/** How many tasks on the server match (null while the aggregates are not known). */
function countWhere(counts: TaskFacets | null, match: (k: TaskKey) => boolean): number | null {
  if (!counts) return null;
  let n = 0;
  for (const b of counts.buckets) if (match(b)) n += b.count;
  return n;
}

/** Tasks per status for a mini summary: running, done (ran), failed, cancelled (apart: not failures). */
function statusSummary(counts: TaskFacets | null, match: (k: TaskKey) => boolean, loaded: Task[]) {
  if (!counts) {
    return {
      running: loaded.filter((t) => t.status === "in_progress").length,
      done: loaded.filter((t) => t.status === "done" && !isNotReached(t)).length,
      failed: loaded.filter((t) => t.status === "failed").length,
      cancelled: loaded.filter((t) => t.status === "cancelled").length,
    };
  }
  return {
    running: countWhere(counts, (k) => match(k) && k.status === "in_progress") ?? 0,
    done: countWhere(counts, (k) => match(k) && k.status === "done" && !k.notReached) ?? 0,
    failed: countWhere(counts, (k) => match(k) && k.status === "failed") ?? 0,
    cancelled: countWhere(counts, (k) => match(k) && k.status === "cancelled") ?? 0,
  };
}

// ── Kanban columns (ordering) ──

const statusKanbanColumns: { key: string; label: string; match: (k: TaskKey) => boolean }[] = [
  { key: "draft", label: "Draft", match: (k) => k.status === "draft" },
  { key: "queued", label: "Queued", match: (k) => k.status === "pending" || k.status === "assigned" },
  { key: "in_progress", label: "Running", match: (k) => k.status === "in_progress" },
  { key: "paused", label: "Paused", match: (k) => k.status === "paused" },
  { key: "review", label: "Review", match: (k) => k.status === "review" },
  { key: "done", label: "Done", match: (k) => k.status === "done" && !k.notReached },
  { key: "failed", label: "Failed", match: (k) => k.status === "failed" },
  // stopped on purpose (killed, mission aborted, dependency cancelled): not failures
  { key: "cancelled", label: "Cancelled", match: (k) => k.status === "cancelled" },
  // closed without running: a decision node took another branch
  { key: "not_reached", label: "Not reached", match: (k) => k.notReached },
];

// ── Column-by modes for Kanban ──

const columnByOptions: { value: ColumnByKey; label: string; icon: React.ElementType }[] = [
  { value: "status", label: "Status", icon: Columns3 },
  { value: "mission", label: "Mission", icon: Target },
  { value: "team", label: "Team", icon: Users },
  { value: "agent", label: "Agent", icon: Bot },
];

interface DynamicColumn {
  key: string;
  label: string;
  /** Matches a task's key or a server bucket: the column's cards and its count. */
  match: (k: TaskKey) => boolean;
}

/** Every key the board knows: the server's buckets (all matching tasks) and the loaded tasks. */
function knownKeys(tasks: Task[], counts: TaskFacets | null): TaskKey[] {
  return [...(counts?.buckets ?? []), ...tasks.map(taskKey)];
}

function buildDynamicColumns(
  mode: ColumnByKey,
  tasks: Task[],
  agentTeamMap: Record<string, string>,
  counts: TaskFacets | null,
): DynamicColumn[] {
  const keys = knownKeys(tasks, counts);
  switch (mode) {
    case "status":
      // the "Not reached" column only when a decision left tasks out
      return keys.some((k) => k.notReached) ? statusKanbanColumns : statusKanbanColumns.filter((c) => c.key !== "not_reached");
    case "mission": {
      const groups = new Set<string>();
      let hasUngrouped = false;
      for (const k of keys) {
        if (k.group) groups.add(k.group);
        else hasUngrouped = true;
      }
      const cols: DynamicColumn[] = Array.from(groups)
        .sort((a, b) => a.localeCompare(b))
        .map((g) => ({ key: `mission:${g}`, label: g, match: (k: TaskKey) => k.group === g }));
      if (hasUngrouped) {
        cols.push({ key: "mission:__none__", label: "No mission", match: (k: TaskKey) => !k.group });
      }
      return cols.length > 0 ? cols : [{ key: "mission:__all__", label: "All tasks", match: () => true }];
    }
    case "team": {
      const teamNames = new Set<string>();
      let hasUnmapped = false;
      for (const k of keys) {
        const team = agentTeamMap[k.assignTo];
        if (team) teamNames.add(team);
        else hasUnmapped = true;
      }
      const cols: DynamicColumn[] = Array.from(teamNames)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ key: `team:${name}`, label: name, match: (k: TaskKey) => agentTeamMap[k.assignTo] === name }));
      if (hasUnmapped) {
        cols.push({ key: "team:__none__", label: "No team", match: (k: TaskKey) => !agentTeamMap[k.assignTo] });
      }
      return cols.length > 0 ? cols : [{ key: "team:__all__", label: "All tasks", match: () => true }];
    }
    case "agent": {
      const agents = new Set<string>();
      for (const k of keys) agents.add(k.assignTo);
      const cols: DynamicColumn[] = Array.from(agents)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ key: `agent:${name}`, label: name, match: (k: TaskKey) => k.assignTo === name }));
      return cols.length > 0 ? cols : [{ key: "agent:__all__", label: "All tasks", match: () => true }];
    }
    default:
      return statusKanbanColumns.filter((c) => c.key !== "not_reached" || keys.some((k) => k.notReached));
  }
}

// ── Sort options ──

const sortOptions: { value: SortKey; label: string }[] = [
  { value: "updated", label: "Last updated" },
  { value: "created", label: "Created" },
  { value: "name", label: "Name" },
  { value: "status", label: "Status" },
  { value: "priority", label: "Priority" },
  { value: "score", label: "Score" },
];

// ── Task card ──

const TaskCard = memo(function TaskCard({
  task,
  process,
  size = "default",
  allTasks,
  enableStatusDrag = false,
}: {
  task: Task;
  process?: AgentProcess;
  size?: "default" | "compact";
  allTasks?: Task[];
  enableStatusDrag?: boolean;
}) {
  const { retry, kill, pause, resume, queue, click } = useTaskActions();
  const { fields, agentConfigMap } = useCardSettings();
  const compact = size === "compact";
  // a task a decision left out shows "Not reached" (muted, dashed), never done
  const cfg = taskDisplayStyle(task);
  const skip = notReachedOf(task);
  const Icon = cfg.icon;
  const assessment = task.result?.assessment;
  const phase = task.phase && task.phase !== "execution" ? phaseConfig[task.phase] : null;
  const agent = agentConfigMap[task.assignTo];
  const identity = agent?.identity;
  const hasAvatar = !!identity?.avatar;

  // Check if task is blocked by unresolved dependencies
  const unresolvedDeps = task.dependsOn.filter((depId) => {
    const dep = allTasks?.find(t => t.id === depId);
    return !dep || dep.status !== "done";
  });
  const isBlocked = unresolvedDeps.length > 0 && (task.status === "pending" || task.status === "assigned");
  const canDragToQueued = enableStatusDrag && task.status === "draft";

  const handleDragStart = (event: React.DragEvent<HTMLDivElement>) => {
    if (!canDragToQueued) return;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-polpo-task-id", task.id);
    event.dataTransfer.setData("text/plain", task.id);
  };

  return (
    <div
      draggable={canDragToQueued}
      onDragStart={handleDragStart}
      className={cn(
        "group rounded-lg border bg-card shadow-card transition-all cursor-pointer",
        "hover:shadow-raised hover:border-primary/25",
        "w-full max-w-full overflow-hidden box-border",
        canDragToQueued && "cursor-grab active:cursor-grabbing",
        isBlocked
          ? "border-warning/40 bg-warning/[0.03]"
          : "border-border",
        skip && "border-dashed opacity-60 shadow-none",
        compact ? "p-2" : "p-2.5",
      )}
      data-not-reached={skip ? "true" : undefined}
      onClick={() => click(task.id)}
    >
      <div className="flex gap-2 w-full min-w-0">
        {/* ── Content ── */}
        <div className="min-w-0 flex-1">
          {/* Top labels: phase, mission, blocked */}
          <div className="flex items-center gap-1 flex-wrap mb-1">
            {fields.phase && phase && (
              <span className={cn(
                "inline-flex items-center gap-0.5 rounded-sm px-1.5 py-0.5 text-micro font-medium leading-none",
                phase.color, "bg-current/10",
              )}>
                <phase.icon className="h-2.5 w-2.5" />
                {phase.label}
              </span>
            )}
            {fields.mission && task.group && (
              <span className="inline-block rounded-sm bg-primary/10 text-primary px-1.5 py-0.5 text-micro font-medium leading-none truncate max-w-[120px]">
                {task.group}
              </span>
            )}
            {task.status === "paused" && <PausedBadge task={task} />}
            <ExternalClaimBadge task={task} />
            {task.status === "cancelled" && <CancelledBadge task={task} />}
            {fields.deps && isBlocked && unresolvedDeps.map((depId) => {
              const dep = allTasks?.find(t => t.id === depId);
              return (
                <span key={depId} className="inline-flex items-center gap-0.5 rounded-sm bg-warning/15 text-warning px-1.5 py-0.5 text-micro font-semibold leading-none truncate max-w-[200px]">
                  <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                  Blocked by {dep ? dep.title : depId.slice(0, 8)}
                </span>
              );
            })}
          </div>

          {/* Title with status icon inline */}
          <div className="flex items-start gap-1.5 min-w-0">
            <Tooltip>
              <TooltipTrigger asChild>
                <Icon className={cn("h-3.5 w-3.5 shrink-0 mt-0.5", cfg.color, task.status === "in_progress" && "animate-spin")} />
              </TooltipTrigger>
              <TooltipContent side="left" className="text-xs">{skip ? `${cfg.label}: ${notReachedTooltip(skip)}` : cfg.label}</TooltipContent>
            </Tooltip>
            <p
              className={cn("font-medium leading-snug", compact ? "text-xs" : "text-sm")}
              style={{ overflowWrap: "anywhere", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}
            >
              {task.title}
            </p>
          </div>

          {/* Agent: avatar + identity name / @id */}
          {(fields.identityName || fields.agentId) && (
            <div className="flex items-center gap-1.5 mt-1 min-w-0">
              {fields.avatar && (
                <div className="shrink-0">
                  {hasAvatar
                    ? <AgentAvatar avatar={identity?.avatar} name={task.assignTo} size="xs" />
                    : <div className="flex items-center justify-center rounded-lg size-5 bg-muted/50">
                        <AgentAvatar name={task.assignTo} size="xs" />
                      </div>
                  }
                </div>
              )}
              <div className="flex flex-col min-w-0">
                {fields.identityName && identity?.displayName && (
                  <span className="text-micro font-medium text-foreground/70 truncate leading-tight">
                    {identity.displayName}
                  </span>
                )}
                {fields.agentId && (
                  <span className="text-micro text-muted-foreground truncate leading-tight">
                    {fields.identityName && identity?.displayName ? `@${task.assignTo}` : task.assignTo}
                  </span>
                )}
              </div>
              <TaskEngineBadge task={task} agentEngine={(agent as { engine?: unknown } | undefined)?.engine} size={12} className="ml-auto" />
              <TaskProfileBadge task={task} />
            </div>
          )}

          {/* Indicators: score, deps, retries, expectations */}
          <div className="flex items-center gap-1.5 mt-1 flex-wrap">
            {fields.score && assessment?.globalScore != null && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <div className={cn(
                    "flex items-center gap-0.5 rounded-sm px-1 py-0.5",
                    assessment.passed ? "bg-success/10" : "bg-destructive/10"
                  )}>
                    <Star className={cn("h-2.5 w-2.5", assessment.passed ? "text-success" : "text-destructive")} />
                    <span className={cn("text-micro font-bold tabular-nums", assessment.passed ? "text-success" : "text-destructive")}>
                      {assessment.globalScore.toFixed(1)}
                    </span>
                  </div>
                </TooltipTrigger>
                <TooltipContent className="text-xs">
                  {assessment.passed ? "Passed" : "Failed"} — {checksCountOf(assessment)} check{checksCountOf(assessment) !== 1 ? "s" : ""}
                </TooltipContent>
              </Tooltip>
            )}
            {fields.deps && task.dependsOn.length > 0 && task.dependsOn.map((depId) => {
              const dep = allTasks?.find(t => t.id === depId);
              const done = dep?.status === "done";
              return (
                <span key={depId} className={cn(
                  "inline-flex items-center gap-0.5 text-micro truncate max-w-[180px]",
                  done ? "text-muted-foreground/50 line-through" : isBlocked ? "text-warning font-medium" : "text-muted-foreground",
                )}>
                  <GitBranch className="h-2.5 w-2.5 shrink-0" />
                  {dep ? dep.title : depId.slice(0, 8)}
                </span>
              );
            })}
            {fields.retries && task.retries > 0 && (
              <span className="inline-flex items-center gap-0.5 text-micro text-muted-foreground">
                <RotateCcw className="h-2.5 w-2.5" />{task.retries}
              </span>
            )}
            {fields.cost && <TaskCostBadge cost={taskCostSummaryOf(task)} />}
            {fields.expectations && expectationsCountOf(task) > 0 && !assessment && (
              <span className="inline-flex items-center gap-0.5 text-micro text-muted-foreground">
                <Wrench className="h-2.5 w-2.5" />{expectationsCountOf(task)}
              </span>
            )}
          </div>

          {/* Live activity strip */}
          {process && (
            <div className="mt-1.5 pt-1.5 border-t border-primary/10 space-y-0.5 min-w-0 overflow-hidden">
              <div className="flex items-center gap-1.5 min-w-0">
                <div className="h-1.5 w-1.5 rounded-pill bg-primary animate-pulse shrink-0" />
                {process.activity.lastTool && (
                  <span className="text-micro font-mono text-primary truncate">{process.activity.lastTool}</span>
                )}
                <div className="flex items-center gap-1.5 ml-auto shrink-0">
                  {process.activity.toolCalls > 0 && (
                    <span className="text-micro text-muted-foreground/60 flex items-center gap-0.5">
                      <Zap className="h-2 w-2" />{process.activity.toolCalls}
                    </span>
                  )}
                  {(process.activity.filesCreated.length + process.activity.filesEdited.length) > 0 && (
                    <span className="text-micro text-muted-foreground/60 flex items-center gap-0.5">
                      <FileEdit className="h-2 w-2" />{process.activity.filesCreated.length + process.activity.filesEdited.length}
                    </span>
                  )}
                </div>
              </div>
              {process.activity.lastFile && (
                <p className="text-micro font-mono text-muted-foreground/50 truncate pl-3">
                  {process.activity.lastFile}
                </p>
              )}
            </div>
          )}

          {/* Hover actions */}
          <div className="flex items-center gap-1 mt-1 opacity-0 group-hover:opacity-100 transition-opacity">
            {task.status === "draft" && (
              <Button variant="ghost" size="sm" className="h-5 px-1.5 text-micro text-muted-foreground hover:text-info" onClick={(e) => { e.stopPropagation(); queue(task.id); }}>
                <Zap className="h-2.5 w-2.5 mr-0.5" /> Queue
              </Button>
            )}
            {(task.status === "failed" || task.status === "cancelled") && (
              <Button variant="ghost" size="sm" className="h-5 px-1.5 text-micro text-muted-foreground hover:text-warning" onClick={(e) => { e.stopPropagation(); retry(task.id); }}>
                <RotateCcw className="h-2.5 w-2.5 mr-0.5" /> Retry
              </Button>
            )}
            {canPauseTask(task) && (
              <Button variant="ghost" size="sm" className="h-5 px-1.5 text-micro text-muted-foreground hover:text-warning" onClick={(e) => { e.stopPropagation(); pause(task.id); }}>
                <Pause className="h-2.5 w-2.5 mr-0.5" /> Pause
              </Button>
            )}
            {task.status === "paused" && (
              <Button variant="ghost" size="sm" className="h-5 px-1.5 text-micro text-muted-foreground hover:text-success" onClick={(e) => { e.stopPropagation(); resume(task.id); }}>
                <Play className="h-2.5 w-2.5 mr-0.5" /> Resume
              </Button>
            )}
            {(task.status === "in_progress" || task.status === "assigned") && (
              <Button variant="ghost" size="sm" className="h-5 px-1.5 text-micro text-muted-foreground hover:text-destructive" onClick={(e) => { e.stopPropagation(); kill(task.id); }}>
                <XCircle className="h-2.5 w-2.5 mr-0.5" /> Kill
              </Button>
            )}
          </div>

          {/* Time — last row */}
          {fields.time && (
            <span className="block text-micro text-muted-foreground/40 mt-1 text-right">
              {formatDistanceToNow(new Date(task.updatedAt), { addSuffix: true })}
            </span>
          )}
        </div>

      </div>
    </div>
  );
});

// ── Group-by logic ──

const groupByOptions: { value: GroupByKey; label: string; icon: React.ElementType }[] = [
  { value: "none", label: "None", icon: Layers },
  { value: "status", label: "Status", icon: Columns3 },
  { value: "mission", label: "Mission", icon: Target },
  { value: "team", label: "Team", icon: Users },
  { value: "agent", label: "Agent", icon: Bot },
];

const groupByIcons: Record<string, React.ElementType> = {
  status: Columns3,
  mission: Target,
  team: Users,
  agent: Bot,
};

/** The group a task (or a server bucket) falls in. */
function groupKeyOf(mode: GroupByKey, k: TaskKey, agentTeamMap: Record<string, string>): string {
  switch (mode) {
    case "status":
      return k.notReached ? "not_reached" : k.status;
    case "mission":
      return k.group || "__ungrouped__";
    case "team":
      return agentTeamMap[k.assignTo] || "__ungrouped__";
    case "agent":
      return k.assignTo;
    default:
      return "__ungrouped__";
  }
}

/**
 * The groups of a column: every group the server counts in it (its buckets) plus those of the
 * loaded tasks, each with the loaded tasks that belong to it.
 */
function groupTasksBy(
  tasks: Task[],
  mode: GroupByKey,
  agentTeamMap: Record<string, string>,
  serverKeys: TaskKey[] = [],
): Record<string, Task[]> | null {
  if (mode === "none") return null;
  const groups: Record<string, Task[]> = {};
  for (const k of serverKeys) {
    const key = groupKeyOf(mode, k, agentTeamMap);
    if (!groups[key]) groups[key] = [];
  }
  for (const task of tasks) {
    const key = groupKeyOf(mode, taskKey(task), agentTeamMap);
    if (!groups[key]) groups[key] = [];
    groups[key].push(task);
  }
  return groups;
}

function getGroupLabel(mode: GroupByKey, key: string): string {
  if (key === "__ungrouped__") {
    switch (mode) {
      case "mission": return "No mission";
      case "team": return "No team";
      default: return "Ungrouped";
    }
  }
  if (mode === "status") {
    return key === "not_reached" ? taskNotReachedStyle.label : statusConfig[key as TaskStatus]?.label ?? key;
  }
  return key;
}

// ── Collapsible group block (generic) ──

function GroupBlock({
  label,
  icon: GroupIcon,
  tasks,
  processes,
  allTasks,
  enableStatusDrag,
  counts,
  match,
}: {
  label: string;
  icon: React.ElementType;
  tasks: Task[];
  processes: AgentProcess[];
  allTasks: Task[];
  enableStatusDrag: boolean;
  /** Server aggregates: the group's count and summary cover every matching task, not the loaded ones. */
  counts: TaskFacets | null;
  /** The group's tasks (column and group) as a key match. */
  match: (k: TaskKey) => boolean;
}) {
  const [open, setOpen] = useState(false);

  const total = countWhere(counts, match) ?? tasks.length;
  const { running, done, failed, cancelled } = statusSummary(counts, match, tasks);
  const notLoaded = Math.max(0, total - tasks.length);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full max-w-full overflow-hidden">
      <CollapsibleTrigger asChild>
        <button
          className={cn(
            "w-full max-w-full rounded-lg border border-border bg-card shadow-card transition-all cursor-pointer overflow-hidden box-border",
            "hover:border-primary/20 hover:shadow-glow",
            "p-2.5 text-left",
          )}
        >
          <div className="flex items-center gap-2 min-w-0">
            {open ? (
              <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0" />
            ) : (
              <ChevronRight className="h-3 w-3 text-muted-foreground shrink-0" />
            )}
            <GroupIcon className="h-3 w-3 text-primary/70 shrink-0" />
            <span className="text-xs font-medium truncate min-w-0 flex-1">{label}</span>
            <Badge variant="secondary" className="text-micro shrink-0 tabular-nums">{total}</Badge>
          </div>
          {/* Mini status summary */}
          <div className="flex items-center gap-2 mt-1 pl-5">
            {running > 0 && (
              <span className="text-micro text-info flex items-center gap-0.5">
                <Loader2 className="h-2 w-2 animate-spin" />{running}
              </span>
            )}
            {done > 0 && (
              <span className="text-micro text-success flex items-center gap-0.5">
                <CheckCircle2 className="h-2 w-2" />{done}
              </span>
            )}
            {failed > 0 && (
              <span className="text-micro text-destructive flex items-center gap-0.5">
                <AlertTriangle className="h-2 w-2" />{failed}
              </span>
            )}
            {cancelled > 0 && (
              <span className="text-micro text-status-cancelled flex items-center gap-0.5" title="Cancelled (stopped on purpose, not failed)">
                <Ban className="h-2 w-2" />{cancelled}
              </span>
            )}
          </div>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden">
        <div className="space-y-1.5 pt-1.5 pl-2 overflow-hidden">
          {tasks.map((task) => (
            <TaskCard
              key={task.id}
              task={task}
              process={processes.find(p => p.taskId === task.id)}
              size="compact"
              allTasks={allTasks}
              enableStatusDrag={enableStatusDrag}
            />
          ))}
          {notLoaded > 0 && (
            <p className="text-micro text-muted-foreground/60 px-1 tabular-nums">
              {notLoaded} more not loaded yet
            </p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

// ── Kanban board ──

function KanbanColumn({
  col,
  tasks,
  allTasks,
  processes,
  groupBy,
  columnBy,
  agentTeamMap,
  counts,
}: {
  col: DynamicColumn;
  tasks: Task[];
  allTasks: Task[];
  processes: AgentProcess[];
  groupBy: GroupByKey;
  columnBy: ColumnByKey;
  agentTeamMap: Record<string, string>;
  counts: TaskFacets | null;
}) {
  const colTasks = useMemo(() => tasks.filter((t) => col.match(taskKey(t))), [tasks, col]);
  // the column's count: every matching task on the server, not just the loaded cards
  const colCount = countWhere(counts, col.match) ?? colTasks.length;
  const { moveToKanbanColumn } = useTaskActions();
  const [isDragOver, setIsDragOver] = useState(false);
  const acceptsStatusDrop = columnBy === "status" && col.key === "queued";

  // Status dot color — resolve from statusConfig when column-by is status
  const statusKey = col.key === "queued" ? "pending" : col.key;
  const colCfg = columnBy === "status" && statusKey === "not_reached"
    ? taskNotReachedStyle
    : columnBy === "status" && statusKey in statusConfig
      ? statusConfig[statusKey as TaskStatus]
      : null;

  // Effective groupBy: skip if same dimension as columns (redundant)
  const effectiveGroupBy = groupBy === columnBy ? "none" : groupBy;

  const groups = useMemo(
    () => groupTasksBy(colTasks, effectiveGroupBy, agentTeamMap, (counts?.buckets ?? []).filter((b) => col.match(b))),
    [colTasks, effectiveGroupBy, agentTeamMap, counts, col],
  );

  const GroupIcon = effectiveGroupBy !== "none" ? (groupByIcons[effectiveGroupBy] ?? Layers) : Layers;

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!acceptsStatusDrop) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setIsDragOver(true);
  };

  const handleDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (!acceptsStatusDrop) return;
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setIsDragOver(false);
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!acceptsStatusDrop) return;
    event.preventDefault();
    setIsDragOver(false);
    const taskId = event.dataTransfer.getData("application/x-polpo-task-id") || event.dataTransfer.getData("text/plain");
    if (!taskId) return;
    const task = allTasks.find((t) => t.id === taskId);
    if (!task) return;
    moveToKanbanColumn(task, col.key);
  };

  return (
    <div
      className={cn(
        "flex flex-col w-[260px] min-w-[260px] max-w-[260px] shrink-0 overflow-hidden rounded-lg border border-dashed border-transparent transition-colors",
        acceptsStatusDrop && "data-[drop=true]:border-info/60 data-[drop=true]:bg-info/[0.06]",
      )}
      data-drop={isDragOver ? "true" : undefined}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Column header */}
      <div className="flex items-center gap-2 px-2 pb-2 shrink-0 border-t-2 border-border/30 pt-2 min-w-0">
        {colCfg ? (
          <div className={cn("h-2 w-2 rounded-pill shrink-0", colCfg.dot)} />
        ) : (
          <div className="h-2 w-2 rounded-pill bg-muted-foreground/40 shrink-0" />
        )}
        <span className="text-xs font-medium truncate">{col.label}</span>
        <Badge variant="secondary" className="text-micro ml-auto shrink-0 tabular-nums">{colCount}</Badge>
      </div>

      {/* Column body — [&>div>div]:!block overrides Radix ScrollArea viewport's display:table that causes width overflow */}
      <ScrollArea className="flex-1 min-h-0 [&>div>div]:!block">
        <div className="space-y-1.5 px-1 pb-1">
          {colTasks.length === 0 ? (
            <div className="flex items-center justify-center py-8 text-muted-foreground/60">
              <p className="text-micro">{colCount > 0 ? `${colCount} not loaded yet` : "No tasks"}</p>
            </div>
          ) : groups ? (
            Object.entries(groups).map(([groupName, groupTasks]) => (
              <GroupBlock
                key={groupName}
                label={getGroupLabel(effectiveGroupBy, groupName)}
                icon={GroupIcon}
                tasks={groupTasks}
                processes={processes}
                allTasks={allTasks}
                enableStatusDrag={columnBy === "status"}
                counts={counts}
                match={(k) => col.match(k) && groupKeyOf(effectiveGroupBy, k, agentTeamMap) === groupName}
              />
            ))
          ) : (
            colTasks.map((task) => (
              <TaskCard
                key={task.id}
                task={task}
                process={processes.find(p => p.taskId === task.id)}
                size="compact"
                allTasks={allTasks}
                enableStatusDrag={columnBy === "status"}
              />
            ))
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

function KanbanBoard({
  tasks,
  processes,
  groupBy,
  columnBy,
  showEmptyColumns,
  agentTeamMap,
  counts,
  total,
  hasMore,
  fetchNextPage,
  isLoadingMore,
}: {
  tasks: Task[];
  processes: AgentProcess[];
  groupBy: GroupByKey;
  columnBy: ColumnByKey;
  showEmptyColumns: boolean;
  agentTeamMap: Record<string, string>;
  counts: TaskFacets | null;
  total: number | null;
  hasMore: boolean;
  fetchNextPage: () => Promise<void> | void;
  isLoadingMore: boolean;
}) {
  const columns = useMemo(
    () => buildDynamicColumns(columnBy, tasks, agentTeamMap, counts),
    [columnBy, tasks, agentTeamMap, counts],
  );

  // Filter out empty columns unless showEmptyColumns is on (empty: no matching task on the server)
  const visibleColumns = useMemo(() => {
    if (showEmptyColumns) return columns;
    const keys = knownKeys(tasks, counts);
    const hasDrafts = keys.some((k) => k.status === "draft");
    return columns.filter((col) => keys.some(col.match) || (columnBy === "status" && hasDrafts && col.key === "queued"));
  }, [columns, tasks, counts, showEmptyColumns, columnBy]);

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2">
      <div className="flex gap-3 flex-1 min-h-0 overflow-x-auto pb-2">
        {visibleColumns.map((col) => (
          <KanbanColumn
            key={col.key}
            col={col}
            tasks={tasks}
            allTasks={tasks}
            processes={processes}
            groupBy={groupBy}
            columnBy={columnBy}
            agentTeamMap={agentTeamMap}
            counts={counts}
          />
        ))}
      </div>
      {hasMore && (
        <div className="flex items-center justify-center gap-2 shrink-0 text-caption text-muted-foreground tabular-nums">
          <span>{total !== null ? `${tasks.length} of ${total} tasks loaded` : `${tasks.length} tasks loaded`}</span>
          <Button variant="outline" size="sm" className="h-7 text-xs gap-1.5" onClick={() => void fetchNextPage()} disabled={isLoadingMore}>
            {isLoadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}

// ── List view with status tabs ──

/** "Running + Review": the label of a status set that is no tab's. */
function customStatusLabel(statuses: readonly TaskStatus[]): string {
  return statuses.map((s) => taskStatusStyles[s]?.label ?? s).join(" + ");
}

function ListView({
  tasks,
  processes,
  hasMore,
  fetchNextPage,
  isLoadingMore,
  tab,
  onTabChange,
  tabCounts,
  custom,
  loading,
}: {
  tasks: Task[];
  processes: AgentProcess[];
  hasMore: boolean;
  fetchNextPage: () => Promise<void> | void;
  isLoadingMore: boolean;
  /** The status tab: a server-side filter (the loaded pages are already the tab's tasks). */
  tab: StatusTab;
  onTabChange: (tab: StatusTab) => void;
  /** Each tab's count from the server aggregates (every task matching the other filters); null while loading. */
  tabCounts: Record<StatusTab, number> | null;
  /** Statuses from the URL that are no tab's (a dashboard link: Running = in_progress + review): the open tab. */
  custom?: { statuses: TaskStatus[]; count: number | null } | null;
  /** The list is (re)loading: a filter or tab changed. */
  loading: boolean;
}) {
  const filtered = tasks;

  const tabs: { value: StatusTab; label: string; count: number | null }[] = [
    { value: "all", label: "All", count: tabCounts?.all ?? null },
    { value: "in_progress", label: "Running", count: tabCounts?.in_progress ?? null },
    { value: "review", label: "Review", count: tabCounts?.review ?? null },
    { value: "done", label: "Done", count: tabCounts?.done ?? null },
    { value: "failed", label: "Failed", count: tabCounts?.failed ?? null },
    { value: "cancelled", label: "Cancelled", count: tabCounts?.cancelled ?? null },
    { value: "pending", label: "Queued", count: tabCounts?.pending ?? null },
    // shown when there are some, or when it is the open tab
    ...((tabCounts?.paused ?? 0) > 0 || tab === "paused" ? [{ value: "paused" as const, label: "Paused", count: tabCounts?.paused ?? null }] : []),
    ...((tabCounts?.not_reached ?? 0) > 0 || tab === "not_reached" ? [{ value: "not_reached" as const, label: "Not reached", count: tabCounts?.not_reached ?? null }] : []),
  ];
  const isOpen = (value: StatusTab) => !custom && tab === value;

  // Pre-build a Map for O(1) process lookups in itemContent — re-rendered
  // on every fetched page; cheap relative to the list.
  const processByTask = useMemo(() => {
    const m = new Map<string, AgentProcess>();
    for (const p of processes) m.set(p.taskId, p);
    return m;
  }, [processes]);

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-3">
      {/* Tab bar */}
      <div className="flex items-center gap-1 shrink-0 overflow-x-auto scrollbar-none pb-1">
        {custom && (
          <Button asChild variant="default" size="sm" className="h-7 text-xs gap-1.5 shrink-0">
            <span data-testid="tasks-custom-status-tab" title="Status filter from the link: pick a tab to change it">
              {customStatusLabel(custom.statuses)}
              {custom.count !== null && <Badge variant="secondary" className="text-micro tabular-nums">{custom.count}</Badge>}
            </span>
          </Button>
        )}
        {tabs.map((t) => (
          <Button
            key={t.value}
            variant={isOpen(t.value) ? "default" : "ghost"}
            aria-pressed={isOpen(t.value)}
            size="sm"
            className="h-7 text-xs gap-1.5 shrink-0"
            onClick={() => onTabChange(t.value)}
          >
            {t.label}
            {t.count !== null && <Badge variant="secondary" className="text-micro tabular-nums">{t.count}</Badge>}
          </Button>
        ))}
      </div>

      {/* Task list — virtualised. Virtuoso handles windowing so we can
          render a 1000+ row list without paying the React reconciliation
          tax. `endReached` fires when the user scrolls within `overscan`
          px of the bottom; we use it as the cursor-pagination trigger. */}
      {filtered.length === 0 && loading ? (
        <div className="flex flex-1 items-center justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-primary" />
        </div>
      ) : filtered.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12 text-muted-foreground">
            <ListChecks className="h-10 w-10 mb-3 opacity-40" />
            <p className="text-sm font-medium">
              {tab !== "all" || custom ? "No tasks in this category" : "No tasks match the filters"}
            </p>
            {tab === "all" && !custom && tabCounts?.all === 0 && (
              <p className="text-xs mt-1 text-center max-w-xs">
                Tasks are created when a mission is executed. Use the CLI or Chat to create and run a mission.
              </p>
            )}
          </CardContent>
        </Card>
      ) : (
        <Virtuoso
          style={{ height: "100%" }}
          className="flex-1 min-h-0 -mx-1"
          data={filtered}
          endReached={() => {
            if (hasMore && !isLoadingMore) {
              void fetchNextPage();
            }
          }}
          overscan={300}
          computeItemKey={(_, task) => task.id}
          itemContent={(_, task) => (
            <div className="px-1 pb-1.5">
              <TaskRow
                task={task}
                process={processByTask.get(task.id)}
                allTasks={tasks}
              />
            </div>
          )}
          components={{
            Footer: () =>
              isLoadingMore ? (
                <div className="flex items-center justify-center py-4 text-muted-foreground/60">
                  <Loader2 className="h-3.5 w-3.5 animate-spin mr-2" />
                  <span className="text-xs">Loading more…</span>
                </div>
              ) : hasMore ? (
                <div className="h-2" />
              ) : null,
          }}
        />
      )}
    </div>
  );
}

// ── Card field settings popover ──

const CARD_FIELD_LABELS: Record<keyof CardFieldVisibility, string> = {
  avatar: "Agent avatar",
  identityName: "Identity name",
  agentId: "Agent ID",
  mission: "Mission group",
  time: "Updated time",
  score: "Assessment score",
  retries: "Retry count",
  cost: "Total cost",
  deps: "Dependencies",
  expectations: "Expectations",
  phase: "Phase badge",
};

const CARD_FIELD_ORDER: (keyof CardFieldVisibility)[] = [
  "avatar", "identityName", "agentId", "mission", "time",
  "phase", "score", "deps", "retries", "cost", "expectations",
];

function CardFieldSettings({
  fields,
  onToggle,
}: {
  fields: CardFieldVisibility;
  onToggle: (field: keyof CardFieldVisibility) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs">
          <Settings2 className="h-3 w-3" />
          Card fields
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-52 p-2" align="end">
        <p className="text-label text-muted-foreground mb-2 px-1">
          Visible fields
        </p>
        <div className="space-y-0.5">
          {CARD_FIELD_ORDER.map((key) => (
            <button
              key={key}
              className={cn(
                "flex items-center gap-2 w-full rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                "hover:bg-muted",
              )}
              onClick={() => onToggle(key)}
            >
              <div className={cn(
                "flex h-4 w-4 shrink-0 items-center justify-center rounded-xs border transition-colors",
                fields[key]
                  ? "bg-primary border-primary"
                  : "border-muted-foreground/30",
              )}>
                {fields[key] && (
                  <Check className="h-2.5 w-2.5 text-primary-foreground" />
                )}
              </div>
              <span className="text-xs">{CARD_FIELD_LABELS[key]}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ── Main page ──

export function TasksPage() {
  const state = useTasksPageState();
  const {
    tasks, filtered, total, counts, tabCounts, processes, loading, teamsLoading,
    search, setSearch, statusTab, setStatusTab, customStatuses, customCount,
    selectedMissions, setSelectedMissions, selectedTeams, setSelectedTeams,
    timeFilter, setTimeFilter, hasActiveFilters, clearAllFilters,
    toggleMission, toggleTeam,
    missionFilterOptions, teamFilterOptions,
    viewMode, setViewMode, sortKey, setSortKey,
    groupBy, setGroupBy, columnBy, setColumnBy,
    showEmptyColumns, toggleEmptyColumns,
    cardFields, toggleCardField,
    taskActions, handleRefresh, isRefreshing,
    hasMore, fetchNextPage, isLoadingMore,
    agentTeamMap, agentConfigMap,
    killTarget, confirmKill, cancelKill,
  } = state;

  const cardSettingsCtx = useMemo<CardSettingsCtx>(
    () => ({ fields: cardFields, agentConfigMap }),
    [cardFields, agentConfigMap],
  );

  // The full-page spinner is for the first load only: a filter or tab change reloads the list
  // (server-side filters) without unmounting the filter bar.
  const [loadedOnce, setLoadedOnce] = useState(!loading);
  if (!loading && !loadedOnce) setLoadedOnce(true);
  if (loading && !loadedOnce) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <TaskActionsProvider actions={taskActions}>
      <KillTaskDialog target={killTarget} tasks={tasks} onCancel={cancelKill} onConfirm={(choice) => void confirmKill(choice)} />
      <CardSettingsContext value={cardSettingsCtx}>
      <PageFill className="gap-2">
        {/* ── Row 1: Search + data filters + active chips ── */}
        <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative min-w-0 flex-1 sm:max-w-xs">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground/50" />
            <Input
              placeholder="Search..."
              className="pl-8 h-8 text-sm"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="flex max-w-full items-center gap-1.5 overflow-x-auto scrollbar-none pb-0.5 sm:overflow-visible sm:pb-0">
            <MultiSelectFilter
              icon={<Target className="h-3.5 w-3.5" />}
              label="Missions"
              options={missionFilterOptions}
              selected={selectedMissions}
              onToggle={toggleMission}
              onClear={() => setSelectedMissions(new Set())}
            />
            <MultiSelectFilter
              icon={<Users className="h-3.5 w-3.5" />}
              label="Teams"
              options={teamFilterOptions}
              selected={selectedTeams}
              onToggle={toggleTeam}
              onClear={() => setSelectedTeams(new Set())}
              isLoading={teamsLoading}
            />
            <TimeRangeFilter
              value={timeFilter}
              onChange={setTimeFilter}
              onClear={() => setTimeFilter(null)}
            />
          </div>
          {/* Active filter chips (inline) */}
          {hasActiveFilters && (
            <>
              <div className="h-4 w-px bg-border/50 mx-0.5" />
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                {Array.from(selectedMissions).map((name) => (
                  <Badge
                    key={`m-${name}`}
                    variant="secondary"
                    className="text-micro gap-0.5 cursor-pointer bg-primary/10 text-primary hover:bg-destructive/20 py-0 h-5"
                    onClick={() => toggleMission(name)}
                  >
                    {name}
                    <XCircle className="h-2.5 w-2.5" />
                  </Badge>
                ))}
                {Array.from(selectedTeams).map((name) => (
                  <Badge
                    key={`t-${name}`}
                    variant="secondary"
                    className="text-micro gap-0.5 cursor-pointer bg-status-assigned/10 text-status-assigned hover:bg-destructive/20 py-0 h-5"
                    onClick={() => toggleTeam(name)}
                  >
                    {name}
                    <XCircle className="h-2.5 w-2.5" />
                  </Badge>
                ))}
                {timeFilter && (
                  <Badge
                    variant="secondary"
                    className="text-micro gap-0.5 cursor-pointer bg-info/10 text-info hover:bg-destructive/20 py-0 h-5"
                    onClick={() => setTimeFilter(null)}
                  >
                    {getTimeRangeLabel(timeFilter.range)}
                    <XCircle className="h-2.5 w-2.5" />
                  </Badge>
                )}
                <button className="text-micro text-muted-foreground/50 hover:text-foreground ml-0.5" onClick={clearAllFilters}>
                  Clear
                </button>
              </div>
            </>
          )}
          <div className="flex items-center justify-between gap-2 sm:ml-auto">
            <span className="shrink-0 text-caption tabular-nums text-muted-foreground/50">
              {/* every task matching the filters (server total), not the loaded pages */}
              {total !== null
                ? `${total} ${search ? "result" : "task"}${total !== 1 ? "s" : ""}`
                : `${filtered.length}${hasMore ? "+" : ""} ${search ? "result" : "task"}${filtered.length !== 1 ? "s" : ""}`}
            </span>
            <Button variant="outline" size="sm" className="h-7 px-2 shrink-0" onClick={handleRefresh} disabled={isRefreshing}>
              <RefreshCw className={cn("h-3.5 w-3.5", isRefreshing && "animate-spin")} />
            </Button>
          </div>
        </div>

        {/* ── Row 2: View controls ── */}
        <div className="flex max-w-full shrink-0 items-center gap-1.5 overflow-x-auto scrollbar-none pb-0.5">
          {/* View toggle */}
          <div className="flex items-center rounded-md border border-border/50 mr-1">
            <Button
              variant={viewMode === "list" ? "default" : "ghost"}
              size="sm"
              className="h-7 px-2 rounded-r-none"
              onClick={() => setViewMode("list")}
            >
              <LayoutList className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant={viewMode === "kanban" ? "default" : "ghost"}
              size="sm"
              className="h-7 px-2 rounded-l-none"
              onClick={() => setViewMode("kanban")}
            >
              <Columns3 className="h-3.5 w-3.5" />
            </Button>
          </div>

          {/* Sort */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className="h-7 gap-1 text-xs">
                <ArrowUpDown className="h-3 w-3" />
                {sortOptions.find(o => o.value === sortKey)?.label ?? "Sort"}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {sortOptions.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  className={cn("text-xs gap-2", sortKey === opt.value && "font-medium")}
                  onClick={() => setSortKey(opt.value)}
                >
                  {sortKey === opt.value ? <Check className="h-3 w-3" /> : <span className="w-3" />}
                  {opt.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Kanban-only: Columns, Group, Empty cols — grouped with a separator */}
          {viewMode === "kanban" && (
            <>
              <div className="h-4 w-px bg-border/50 mx-0.5" />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" className="h-7 gap-1 text-xs">
                    <Columns3 className="h-3 w-3" />
                    {columnByOptions.find(o => o.value === columnBy)?.label ?? "Status"}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {columnByOptions.map((opt) => {
                    const OptIcon = opt.icon;
                    return (
                      <DropdownMenuItem
                        key={opt.value}
                        className={cn("text-xs gap-2", columnBy === opt.value && "font-medium")}
                        onClick={() => setColumnBy(opt.value)}
                      >
                        {columnBy === opt.value ? <Check className="h-3 w-3" /> : <span className="w-3" />}
                        <OptIcon className="h-3 w-3" />
                        {opt.label}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant={groupBy !== "none" ? "default" : "outline"} size="sm" className="h-7 gap-1 text-xs">
                    <Layers className="h-3 w-3" />
                    {groupBy === "none" ? "Group" : groupByOptions.find(o => o.value === groupBy)?.label}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {groupByOptions.map((opt) => {
                    const OptIcon = opt.icon;
                    if (opt.value === columnBy) return null;
                    return (
                      <DropdownMenuItem
                        key={opt.value}
                        className={cn("text-xs gap-2", groupBy === opt.value && "font-medium")}
                        onClick={() => setGroupBy(opt.value)}
                      >
                        {groupBy === opt.value ? <Check className="h-3 w-3" /> : <span className="w-3" />}
                        <OptIcon className="h-3 w-3" />
                        {opt.label}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="outline" size="sm" className="h-7 px-2" onClick={toggleEmptyColumns}>
                    {showEmptyColumns ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="text-xs">
                  {showEmptyColumns ? "Hide empty columns" : "Show empty columns"}
                </TooltipContent>
              </Tooltip>
            </>
          )}

          {/* Spacer */}
          <div className="hidden flex-1 sm:block" />

          {/* Card fields */}
          <CardFieldSettings fields={cardFields} onToggle={toggleCardField} />
        </div>

        {/* Content — "No tasks yet" only when the server has none at all (no filter narrows it) */}
        {loading && tasks.length === 0 && viewMode === "kanban" ? (
          <div className="flex flex-1 items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-primary" />
          </div>
        ) : !loading && tasks.length === 0 && !search && !hasActiveFilters && (viewMode === "kanban" || (statusTab === "all" && !customStatuses)) && (counts ? counts.total === 0 : !hasMore) ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center py-16 text-muted-foreground">
              <ListChecks className="h-12 w-12 mb-4 opacity-40" />
              <p className="text-sm font-medium">No tasks yet</p>
              <p className="text-xs mt-1 text-center max-w-xs">
                Tasks are created when a mission is executed. Use the CLI or Chat to create and run a mission.
              </p>
              <kbd className="mt-3 rounded-xs border border-border bg-muted px-2 py-1 font-mono text-micro">
                polpo mission &lt;prompt&gt;
              </kbd>
            </CardContent>
          </Card>
        ) : viewMode === "kanban" ? (
          <KanbanBoard
            tasks={filtered}
            processes={processes}
            groupBy={groupBy}
            columnBy={columnBy}
            showEmptyColumns={showEmptyColumns}
            agentTeamMap={agentTeamMap}
            counts={counts}
            total={total}
            hasMore={hasMore}
            fetchNextPage={fetchNextPage}
            isLoadingMore={isLoadingMore}
          />
        ) : (
          <ListView
            tasks={filtered}
            processes={processes}
            hasMore={hasMore}
            fetchNextPage={fetchNextPage}
            isLoadingMore={isLoadingMore}
            tab={statusTab}
            onTabChange={setStatusTab}
            tabCounts={tabCounts}
            custom={customStatuses ? { statuses: customStatuses, count: customCount } : null}
            loading={loading}
          />
        )}
      </PageFill>
      </CardSettingsContext>
    </TaskActionsProvider>
  );
}

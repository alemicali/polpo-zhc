import { useCallback, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  Card,
  CardContent,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Progress } from "@/components/ui/progress";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Play,
  MoreVertical,
  Loader2,
  Target,
  RotateCcw,
  XCircle,
  RefreshCw,
  ListChecks,
  ArrowRight,
  Search,
  Filter,
  Check,
  Calendar,
  Repeat,
  Timer,
  Star,
  Users,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useMissions, useTaskFacets, useAgents } from "@polpo-ai/react";
import { taskStatsByGroup } from "@/lib/task-facets";
import { MissionCostBadge } from "@/components/missions/mission-cost";
import type { Mission, MissionStatus } from "@polpo-ai/react";
import { useAsyncAction } from "@/hooks/use-polpo";
import { useNow } from "@/hooks/use-now";
import { toast } from "sonner";
import { formatDistanceToNow } from "date-fns";
import { cn } from "@/lib/utils";
import { cronToHuman } from "@/lib/cron";
import { missionStatusStyles, missionStatusFilterOptions } from "@/lib/status-tokens";
import {
  TimeRangeFilter,
} from "@/components/shared/time-range-filter";
import {
  createDefaultTimeFilter,
  getTimeRangeLabel,
  type TimeFilterState,
} from "@/lib/time-filter";
import { PageScroll } from "@/components/layout/page-scroll";
import { STATUS_PARAM, missionStatusesFromParam, timeFilterFromParams, writeTimeFilterParams } from "@/lib/url-filters";

// ── Schedule type filter ──

type ScheduleType = "all" | "recurring" | "one-shot";

const scheduleTypeOptions: { value: ScheduleType; label: string; icon: typeof Repeat }[] = [
  { value: "all",       label: "All",       icon: Target },
  { value: "recurring", label: "Recurring", icon: Repeat },
  { value: "one-shot",  label: "One-shot",  icon: Calendar },
];

function ScheduleTypeFilter({
  value,
  onChange,
}: {
  value: ScheduleType;
  onChange: (v: ScheduleType) => void;
}) {
  return (
    <SegmentedControl size="sm" aria-label="Schedule type" value={value} onValueChange={onChange}>
      {scheduleTypeOptions.map((opt) => {
        const Icon = opt.icon;
        return (
          <ToggleGroupItem key={opt.value} value={opt.value}>
            <Icon className="h-4 w-4" />
            {opt.label}
          </ToggleGroupItem>
        );
      })}
    </SegmentedControl>
  );
}

function isRecurringMission(m: Mission): boolean {
  return m.status === "recurring";
}

function isOneShotMission(m: Mission): boolean {
  return !isRecurringMission(m);
}

// ── Parse mission data (lightweight — only extract counts) ──

function parseMissionCounts(data: string): { taskCount: number } {
  try {
    const parsed = JSON.parse(data);
    return {
      taskCount: Array.isArray(parsed.tasks) ? parsed.tasks.length : 0,
    };
  } catch {
    return { taskCount: 0 };
  }
}

/** Extract unique agent names used by a mission (from tasks.assignTo + team[].name). */
function parseMissionAgents(data: string): string[] {
  try {
    const parsed = JSON.parse(data);
    const agents = new Set<string>();
    if (Array.isArray(parsed.tasks)) {
      for (const t of parsed.tasks) {
        if (t.assignTo) agents.add(t.assignTo);
      }
    }
    if (Array.isArray(parsed.team)) {
      for (const a of parsed.team) {
        if (a.name) agents.add(a.name);
      }
    }
    return Array.from(agents);
  } catch {
    return [];
  }
}



// ── Mission stats shape ──

export interface MissionStats {
  /** Tasks that ran and finished (not the ones a decision left out). */
  done: number;
  /** Tasks a decision left out (done without running). */
  notReached?: number;
  failed: number;
  /** Stopped on purpose (killed, mission aborted, dependency cancelled): not failed. */
  cancelled?: number;
  running: number;
  total: number;
}

// ── Deadline badge (extracted from inline IIFE) ──

function DeadlineBadge({ deadline }: { deadline: string }) {
  const deadlineDate = new Date(deadline);
  const now = useNow();
  const isOverdue = deadlineDate.getTime() < now;
  return (
    <Badge variant="outline" className={cn("text-micro gap-1", isOverdue ? "text-destructive border-destructive/30" : "text-warning")}>
      <Timer className="h-2.5 w-2.5" />
      {isOverdue ? "Overdue" : `due ${formatDistanceToNow(deadlineDate, { addSuffix: true })}`}
    </Badge>
  );
}

// ── Mission row ──

const actionableStatuses = new Set<MissionStatus>(["draft", "scheduled", "recurring", "active", "failed", "paused"]);

function MissionRow({
  mission,
  stats,
  onExecute,
  onResume,
  onAbort,
  onClick,
}: {
  mission: Mission;
  stats: MissionStats;
  onExecute: () => void;
  onResume: () => void;
  onAbort: () => void;
  onClick: () => void;
}) {
  const style = missionStatusStyles[mission.status];
  const StatusIcon = style.icon;
  // tasks a decision left out are neither done nor still to reach
  const reachable = Math.max(0, stats.total - (stats.notReached ?? 0));
  const progress = reachable > 0 ? Math.round((stats.done / reachable) * 100) : 0;
  const counts = useMemo(() => parseMissionCounts(mission.data), [mission.data]);

  const isActive = mission.status === "active";
  const hasActions = actionableStatuses.has(mission.status);

  return (
    <div
      className={cn(
        "group relative flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4 p-4 rounded-lg",
        "bg-card border border-border shadow-card",
        "transition-all duration-200 hover:border-primary/20 cursor-pointer",
        isActive && "border-l-2 border-l-primary/60 glow-cyan",
        mission.status === "paused" && "border-l-2 border-l-warning/60 glow-amber",
      )}
      onClick={onClick}
    >
      {/* Status icon */}
      <div className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-xl", style.bg)}>
        <StatusIcon className={cn("h-4 w-4", style.color, isActive && "animate-spin")} />
      </div>

      {/* Name + meta */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium truncate">{mission.name}</span>
          <Badge variant="outline" className={cn("text-micro capitalize shrink-0", style.color)}>
            {style.label}
          </Badge>
        </div>
        <div className="flex items-center gap-3 mt-0.5 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <ListChecks className="h-3 w-3" /> {counts.taskCount} task{counts.taskCount !== 1 ? "s" : ""}
          </span>
          <span>created {formatDistanceToNow(new Date(mission.createdAt), { addSuffix: true })}</span>
          <span>updated {formatDistanceToNow(new Date(mission.updatedAt), { addSuffix: true })}</span>
        </div>
        {/* Schedule / deadline / quality badges */}
        {(mission.schedule || mission.deadline || mission.qualityThreshold != null) && (
          <div className="flex items-center gap-2 mt-1 flex-wrap">
            {mission.schedule && (
              <Badge variant="outline" className="text-micro gap-1 text-info">
                <Calendar className="h-2.5 w-2.5" />
                {cronToHuman(mission.schedule)}
                {mission.status === "recurring" ? (
                  <span className="flex items-center gap-0.5 ml-0.5 text-chart-5"><Repeat className="h-2 w-2" />Recurring</span>
                ) : (
                  <span className="ml-0.5 text-muted-foreground">One-shot</span>
                )}
              </Badge>
            )}
            {mission.endDate && (
              <Badge variant="outline" className="text-micro gap-1 text-muted-foreground">
                <Calendar className="h-2.5 w-2.5" />
                until {new Date(mission.endDate).toLocaleDateString()}
              </Badge>
            )}
            {mission.deadline && <DeadlineBadge deadline={mission.deadline} />}
            {mission.qualityThreshold != null && (
              <Badge variant="outline" className="text-micro gap-1 text-warning">
                <Star className="h-2.5 w-2.5" />
                {mission.qualityThreshold}
              </Badge>
            )}
          </div>
        )}
      </div>

      {/* Progress for active missions */}
      {isActive && stats.total > 0 && (
        <div className="flex items-center gap-2 shrink-0">
          <Progress value={progress} className="h-1.5 w-20 [&>div]:bg-primary" />
          <span className="text-micro text-muted-foreground font-mono">{stats.done}/{reachable}</span>
        </div>
      )}

      {/* Status badges */}
      <div className="flex items-center gap-1.5 shrink-0">
        <MissionCostBadge cost={mission.cost} budgetUsd={mission.budgetUsd} className="mr-1" />
        {mission.status === "paused" && mission.pauseReason === "budget" && (
          <Badge variant="outline" className="text-micro border-destructive/30 text-destructive">over budget</Badge>
        )}
        {stats.running > 0 && (
          <Badge variant="secondary" className="text-micro">{stats.running} running</Badge>
        )}
        {stats.failed > 0 && (
          <Badge variant="destructive" className="text-micro">{stats.failed} failed</Badge>
        )}
        {(stats.cancelled ?? 0) > 0 && (
          <Badge variant="outline" className="text-micro border-status-cancelled/40 text-status-cancelled" title="Stopped on purpose (killed, mission aborted, or a dependency cancelled): not failed">{stats.cancelled} cancelled</Badge>
        )}
        {mission.status === "completed" && stats.done > 0 && (
          <Badge variant="secondary" className="text-micro">{stats.done} done</Badge>
        )}
        {(stats.notReached ?? 0) > 0 && (
          <Badge variant="outline" className="text-micro border-dashed text-muted-foreground" title="A decision took another branch: these tasks were closed without running">{stats.notReached} not reached</Badge>
        )}
      </div>

      {/* Actions dropdown */}
      {hasActions && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity"
              onClick={(e) => e.stopPropagation()}
            >
              <MoreVertical className="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {mission.status === "draft" && (
              <DropdownMenuItem onClick={(e) => { e.stopPropagation(); onExecute(); }}>
                <Play className="h-3.5 w-3.5 mr-2" /> Execute
              </DropdownMenuItem>
            )}
            {(mission.status === "active" || mission.status === "failed" || mission.status === "paused") && (
              <DropdownMenuItem onClick={(e) => { e.stopPropagation(); onResume(); }}>
                <RotateCcw className="h-3.5 w-3.5 mr-2" /> Resume
              </DropdownMenuItem>
            )}
            {mission.status === "active" && (
              <DropdownMenuItem onClick={(e) => { e.stopPropagation(); onAbort(); }}>
                <XCircle className="h-3.5 w-3.5 mr-2" /> Abort
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {/* Navigate arrow */}
      <ArrowRight className="h-4 w-4 text-muted-foreground shrink-0 opacity-0 group-hover:opacity-100 transition-opacity" />
    </div>
  );
}

// ── Main page ──

// ── Status filter popover ──

function StatusFilter({
  selected,
  onToggle,
}: {
  selected: Set<MissionStatus>;
  onToggle: (status: MissionStatus) => void;
}) {
  const hasFilter = selected.size > 0;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant={hasFilter ? "default" : "outline"} size="sm" className="gap-1.5">
          <Filter className="h-3.5 w-3.5" />
          Status
          {hasFilter && (
            <Badge variant="secondary" className="text-micro ml-1">{selected.size}</Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-48 p-2" align="start">
        <div className="space-y-1">
          {missionStatusFilterOptions.map((opt) => (
            <button
              key={opt.value}
              className={cn(
                "flex items-center gap-2 w-full rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                selected.has(opt.value) ? "bg-accent text-accent-foreground" : "hover:bg-muted"
              )}
              onClick={() => onToggle(opt.value)}
            >
              <div className={cn(
                "flex h-4 w-4 shrink-0 items-center justify-center rounded-xs border",
                selected.has(opt.value) ? "bg-primary border-primary" : "border-muted-foreground/30"
              )}>
                {selected.has(opt.value) && <Check className="h-3 w-3 text-primary-foreground" />}
              </div>
              <span className={cn("truncate", opt.color)}>{opt.label}</span>
            </button>
          ))}
        </div>
        {hasFilter && (
          <Button
            variant="ghost"
            size="sm"
            className="w-full mt-1 text-xs"
            onClick={() => missionStatusFilterOptions.forEach(o => { if (selected.has(o.value)) onToggle(o.value); })}
          >
            Clear all
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}

// ── Team filter popover ──

function TeamFilter({
  teamNames,
  selected,
  onToggle,
}: {
  teamNames: string[];
  selected: Set<string>;
  onToggle: (team: string) => void;
}) {
  const hasFilter = selected.size > 0;

  if (teamNames.length === 0) return null;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant={hasFilter ? "default" : "outline"} size="sm" className="gap-1.5">
          <Users className="h-3.5 w-3.5" />
          Team
          {hasFilter && (
            <Badge variant="secondary" className="text-micro ml-1">{selected.size}</Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-48 p-2" align="start">
        <div className="space-y-1">
          {teamNames.map((name) => (
            <button
              key={name}
              className={cn(
                "flex items-center gap-2 w-full rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                selected.has(name) ? "bg-accent text-accent-foreground" : "hover:bg-muted"
              )}
              onClick={() => onToggle(name)}
            >
              <div className={cn(
                "flex h-4 w-4 shrink-0 items-center justify-center rounded-xs border",
                selected.has(name) ? "bg-primary border-primary" : "border-muted-foreground/30"
              )}>
                {selected.has(name) && <Check className="h-3 w-3 text-primary-foreground" />}
              </div>
              <span className="truncate">{name}</span>
            </button>
          ))}
        </div>
        {hasFilter && (
          <Button
            variant="ghost"
            size="sm"
            className="w-full mt-1 text-xs"
            onClick={() => teamNames.forEach(n => { if (selected.has(n)) onToggle(n); })}
          >
            Clear all
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}

// ── Main page ──

export function MissionsPage() {
  const navigate = useNavigate();
  const {
    missions,
    isLoading: loading,
    refetch,
    executeMission,
    resumeMission,
    abortMission,
  } = useMissions();

  // per-mission progress from the server's aggregates (one SQL GROUP BY), not from loading every task
  const { counts: taskFacets } = useTaskFacets();
  const { teams } = useAgents();
  const [search, setSearch] = useState("");
  // The status and the time window live in the URL (?status=active&period=7d&from=…, see
  // lib/url-filters): the dashboard's Active Missions card links here, Back works. A filter change
  // replaces the entry.
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedStatuses = useMemo(() => missionStatusesFromParam(searchParams.get(STATUS_PARAM)), [searchParams]);
  const setSelectedStatuses = useCallback((next: Set<MissionStatus>) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      if (next.size > 0) params.set(STATUS_PARAM, [...next].join(","));
      else params.delete(STATUS_PARAM);
      return params;
    }, { replace: true });
  }, [setSearchParams]);
  const [selectedTeams, setSelectedTeams] = useState<Set<string>>(new Set());
  const [scheduleType, setScheduleType] = useState<ScheduleType>("one-shot");
  const [defaultTimeFilter] = useState<TimeFilterState>(() => createDefaultTimeFilter());
  const urlTimeFilter = useMemo(() => timeFilterFromParams(searchParams), [searchParams]);
  const timeFilter = urlTimeFilter === undefined ? defaultTimeFilter : urlTimeFilter;
  const setTimeFilter = useCallback((next: TimeFilterState | null) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      writeTimeFilterParams(params, next);
      return params;
    }, { replace: true });
  }, [setSearchParams]);

  const [handleRefresh, isRefreshing] = useAsyncAction(async () => {
    await refetch();
  });

  const handleAction = async (action: () => Promise<unknown>, label: string) => {
    try {
      await action();
      toast.success(label);
      refetch();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const toggleStatus = (status: MissionStatus) => {
    const next = new Set(selectedStatuses);
    if (next.has(status)) next.delete(status);
    else next.add(status);
    setSelectedStatuses(next);
  };

  const toggleTeam = (team: string) => {
    setSelectedTeams(prev => {
      const next = new Set(prev);
      if (next.has(team)) next.delete(team);
      else next.add(team);
      return next;
    });
  };

  // Build agent → team name mapping
  const agentToTeam = useMemo(() => {
    const map: Record<string, string> = {};
    for (const team of teams) {
      for (const agent of team.agents) {
        map[agent.name] = team.name;
      }
    }
    return map;
  }, [teams]);

  const teamNames = useMemo(() => teams.map(t => t.name), [teams]);

  // Compute task stats per mission group
  const missionStats = useMemo(() => {
    const byGroup = taskStatsByGroup(taskFacets);
    const map: Record<string, MissionStats> = {};
    for (const mission of missions) {
      const stats = byGroup.get(mission.name);
      map[mission.id] = {
        done: stats?.done ?? 0,
        notReached: stats?.notReached ?? 0,
        failed: stats?.failed ?? 0,
        cancelled: stats?.cancelled ?? 0,
        running: stats?.running ?? 0,
        total: stats?.total || (() => { try { return JSON.parse(mission.data)?.tasks?.length ?? 0; } catch { return 0; } })(),
      };
    }
    return map;
  }, [missions, taskFacets]);

  // Filter missions by search + status + team + schedule type
  const filtered = useMemo(() => {
    return missions.filter(m => {
      // Schedule type filter
      if (scheduleType === "recurring" && !isRecurringMission(m)) return false;
      if (scheduleType === "one-shot" && !isOneShotMission(m)) return false;
      // Status filter
      if (selectedStatuses.size > 0 && !selectedStatuses.has(m.status)) return false;
      // Time filter
      if (timeFilter) {
        const timestamp = new Date(m[timeFilter.field]).getTime();
        // a closed window (yesterday) has an end too
        if (timestamp < timeFilter.after || (timeFilter.before !== undefined && timestamp >= timeFilter.before)) return false;
      }
      // Team filter
      if (selectedTeams.size > 0) {
        const missionAgents = parseMissionAgents(m.data);
        const missionTeams = new Set(missionAgents.map(a => agentToTeam[a]).filter(Boolean));
        if (!Array.from(selectedTeams).some(t => missionTeams.has(t))) return false;
      }
      // Search filter
      if (search) {
        const q = search.toLowerCase();
        return m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || (m.prompt ?? "").toLowerCase().includes(q);
      }
      return true;
    });
  }, [missions, search, selectedStatuses, selectedTeams, agentToTeam, scheduleType, timeFilter]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-8 w-8 animate-spin text-primary glow-cyan" />
      </div>
    );
  }

  const hasFilters = search.length > 0 || selectedStatuses.size > 0 || selectedTeams.size > 0 || scheduleType !== "all" || timeFilter !== null;

  const active = filtered.filter(p => p.status === "active" || p.status === "paused");
  const scheduledOnce = filtered.filter(p => p.status === "scheduled");
  const recurring = filtered.filter(p => p.status === "recurring");
  const drafts = filtered.filter(p => p.status === "draft");
  const completed = filtered.filter(p => p.status === "completed" || p.status === "failed" || p.status === "cancelled");

  const sections = [
    { label: "Active", missions: active, defaultOpen: true },
    { label: "Scheduled", missions: scheduledOnce, defaultOpen: true },
    { label: "Recurring", missions: recurring, defaultOpen: true },
    { label: "Drafts", missions: drafts, defaultOpen: true },
    { label: "Completed", missions: completed, defaultOpen: false },
  ].filter(s => s.missions.length > 0);

  return (
    <PageScroll className="gap-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 lg:gap-3 shrink-0">
        {/* Search */}
        <div className="relative w-full sm:w-64">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            placeholder="Search missions..."
            className="pl-8 h-8 text-sm"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {/* Status filter */}
        <StatusFilter selected={selectedStatuses} onToggle={toggleStatus} />

        {/* Team filter */}
        <TeamFilter teamNames={teamNames} selected={selectedTeams} onToggle={toggleTeam} />

        {/* Schedule type toggle */}
        <ScheduleTypeFilter value={scheduleType} onChange={setScheduleType} />

        {/* Time filter */}
        <TimeRangeFilter
          value={timeFilter}
          onChange={setTimeFilter}
          onClear={() => setTimeFilter(null)}
        />

        {/* Spacer */}
        <div className="flex-1" />

        {/* Count + refresh */}
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground">
            <span className="font-mono">{filtered.length}</span>{hasFilters ? ` of ${missions.length}` : ""} mission{filtered.length !== 1 ? "s" : ""}
          </span>
          {active.length > 0 && (
            <Badge variant="default" className="text-micro font-mono">
              {active.length} running
            </Badge>
          )}
          <Button variant="outline" size="sm" onClick={handleRefresh} disabled={isRefreshing} className="hover:bg-accent/50">
            <RefreshCw className={cn("h-3.5 w-3.5", isRefreshing && "animate-spin")} />
          </Button>
        </div>
      </div>

      {/* Active filter indicators */}
      {(selectedStatuses.size > 0 || selectedTeams.size > 0 || scheduleType !== "all" || timeFilter) && (
        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          <span className="text-micro text-muted-foreground">Filtering by:</span>
          {scheduleType !== "all" && (
            <Badge
              variant="secondary"
              className={cn(
                "text-micro gap-1 cursor-pointer hover:bg-destructive/20",
                scheduleType === "recurring" ? "text-chart-5" : "text-info"
              )}
              onClick={() => setScheduleType("all")}
            >
              {scheduleType === "recurring" ? <Repeat className="h-2.5 w-2.5" /> : <Calendar className="h-2.5 w-2.5" />}
              {scheduleType === "recurring" ? "Recurring" : "One-shot"}
              <XCircle className="h-2.5 w-2.5" />
            </Badge>
          )}
          {timeFilter && (
            <Badge
              variant="secondary"
              className="text-micro gap-1 cursor-pointer hover:bg-destructive/20 text-info"
              onClick={() => setTimeFilter(null)}
            >
              <Calendar className="h-2.5 w-2.5" />
              {getTimeRangeLabel(timeFilter.range)}
              <XCircle className="h-2.5 w-2.5" />
            </Badge>
          )}
          {Array.from(selectedStatuses).map((status) => {
            const opt = missionStatusFilterOptions.find(o => o.value === status);
            return (
              <Badge
                key={status}
                variant="secondary"
                className={cn("text-micro gap-1 cursor-pointer hover:bg-destructive/20", opt?.color)}
                onClick={() => toggleStatus(status)}
              >
                {opt?.label ?? status}
                <XCircle className="h-2.5 w-2.5" />
              </Badge>
            );
          })}
          {Array.from(selectedTeams).map((team) => (
            <Badge
              key={`team-${team}`}
              variant="secondary"
              className="text-micro gap-1 cursor-pointer hover:bg-destructive/20 text-info"
              onClick={() => toggleTeam(team)}
            >
              <Users className="h-2.5 w-2.5" />
              {team}
              <XCircle className="h-2.5 w-2.5" />
            </Badge>
          ))}
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-1.5 text-micro text-muted-foreground"
            onClick={() => { setSelectedStatuses(new Set()); setSelectedTeams(new Set()); setScheduleType("all"); setTimeFilter(null); }}
          >
            Clear all
          </Button>
        </div>
      )}

      {missions.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-16 text-muted-foreground">
            <Target className="h-12 w-12 mb-4 text-primary/30" />
            <p className="text-sm font-medium">No missions yet</p>
            <p className="text-xs mt-1 text-center max-w-xs">
              Missions are created when you give the orchestrator a prompt via the CLI or Chat.
            </p>
            <kbd className="mt-3 rounded-xs border border-border bg-muted px-2 py-1 font-mono text-micro">
              polpo mission &lt;prompt&gt;
            </kbd>
          </CardContent>
        </Card>
      ) : (
        <div className="pb-bottom-nav lg:pb-0">
          <div className="space-y-6">
            {sections.map(({ label, missions: sectionMissions }) => (
              <section key={label}>
                <div className="mb-3">
                  <h3 className="text-label text-muted-foreground">
                    {label} ({sectionMissions.length})
                  </h3>
                  <div className="mt-1.5 h-px bg-border/40" />
                </div>
                <div className="space-y-2">
                  {sectionMissions.map((mission) => (
                      <MissionRow
                        key={mission.id}
                        mission={mission}
                        stats={missionStats[mission.id] ?? { done: 0, failed: 0, running: 0, total: 0 }}
                        onExecute={() => handleAction(() => executeMission(mission.id), "Mission executed")}
                        onResume={() => handleAction(() => resumeMission(mission.id), "Mission resumed")}
                        onAbort={() => handleAction(() => abortMission(mission.id), "Mission aborted")}
                        onClick={() => navigate(`/missions/${mission.id}`)}
                      />
                    ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}
    </PageScroll>
  );
}

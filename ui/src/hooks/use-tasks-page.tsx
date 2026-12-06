/**
 * State management hook and context for the Tasks page.
 *
 * Extracts all filter, sort, grouping, view mode, and action logic
 * out of the page component into a reusable hook. Also provides a
 * TaskActionsContext to eliminate prop drilling through KanbanBoard →
 * KanbanColumn → GroupBlock → TaskCard.
 */

import { useState, useMemo, useCallback, useRef, useEffect, createContext, use } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useTasksInfinite, usePolpo, useProcesses, useMissions, useAgents } from "@polpo-ai/react";
import type { Task, TaskFacets } from "@polpo-ai/react";
import type { FilterOption } from "@/components/shared/multi-select-filter";
import {
  createDefaultTimeFilter,
  type TimeFilterState,
} from "@/lib/time-filter";
import {
  STATUS_PARAM,
  customStatusFilter,
  statusTabParam,
  taskStatusSelectionFromParam,
  timeFilterFromParams,
  writeTimeFilterParams,
  type StatusTab,
} from "@/lib/url-filters";
import { useAsyncAction } from "@/hooks/use-polpo";
import { tasksPageSize } from "@/lib/tasks-page-size";
import { toast } from "sonner";
import { Target, Users } from "lucide-react";
import type { KillChoice, KillTarget } from "@/components/tasks/kill-task-dialog";
import { killResultMessage } from "@/lib/kill-result";

// ── Re-export types used by the page ──

export type ViewMode = "list" | "kanban";
export type SortKey = "updated" | "created" | "name" | "status" | "priority" | "score";
export type GroupByKey = "none" | "status" | "mission" | "team" | "agent";
export type ColumnByKey = "status" | "mission" | "team" | "agent";
/** The list view's status tabs: every one is a server-side filter, counted by the server. */
export type { StatusTab };

/** A status tab as the list's server filters. "pending" is queued (pending + assigned); "done" is what ran. */
export function statusTabFilter(tab: StatusTab): { status?: string[]; notReached?: boolean } {
  switch (tab) {
    case "all": return {};
    case "pending": return { status: ["pending", "assigned"] };
    case "done": return { status: ["done"], notReached: false };
    case "not_reached": return { notReached: true };
    default: return { status: [tab] };
  }
}

/** The status tabs' counts from the server aggregates (every task matching the other filters). */
export function statusTabCounts(counts: TaskFacets | null): Record<StatusTab, number> | null {
  if (!counts) return null;
  const s = counts.byStatus;
  const n = (k: string) => s[k] ?? 0;
  const all = Object.values(s).reduce((a, b) => a + b, 0);
  return {
    all,
    in_progress: n("in_progress"),
    review: n("review"),
    done: n("done") - counts.notReached,
    // real execution errors only: cancelled tasks (stopped on purpose) have their own tab
    failed: n("failed"),
    cancelled: n("cancelled"),
    pending: n("pending") + n("assigned"),
    paused: n("paused"),
    not_reached: counts.notReached,
  };
}

/** Toggleable fields on task cards. */
export interface CardFieldVisibility {
  avatar: boolean;
  identityName: boolean;
  agentId: boolean;
  mission: boolean;
  time: boolean;
  score: boolean;
  retries: boolean;
  /** What every run of the task cost in all (not just the latest). */
  cost: boolean;
  deps: boolean;
  expectations: boolean;
  phase: boolean;
}

const DEFAULT_CARD_FIELDS: CardFieldVisibility = {
  avatar: true,
  identityName: true,
  agentId: true,
  mission: true,
  time: true,
  score: true,
  retries: false,
  cost: true,
  deps: true,
  expectations: false,
  phase: true,
};

const CARD_FIELDS_KEY = "polpo-tasks-card-fields";

function loadCardFields(): CardFieldVisibility {
  try {
    const raw = localStorage.getItem(CARD_FIELDS_KEY);
    if (raw) return { ...DEFAULT_CARD_FIELDS, ...JSON.parse(raw) };
  } catch { /* ignore */ }
  return { ...DEFAULT_CARD_FIELDS };
}

// ── Sort helpers ──

import type { TaskStatus } from "@polpo-ai/react";

const statusOrder: Record<TaskStatus, number> = {
  in_progress: 0,
  review: 1,
  awaiting_approval: 2,
  paused: 2,
  assigned: 3,
  pending: 4,
  draft: 5,
  failed: 6,
  done: 7,
  cancelled: 8,
};

function sortTasks(tasks: Task[], key: SortKey): Task[] {
  const sorted = [...tasks];
  switch (key) {
    case "updated":
      return sorted.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    case "created":
      return sorted.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    case "name":
      return sorted.sort((a, b) => a.title.localeCompare(b.title));
    case "status":
      return sorted.sort((a, b) => (statusOrder[a.status] ?? 99) - (statusOrder[b.status] ?? 99));
    case "priority":
      return sorted.sort((a, b) => (b.priority ?? 1) - (a.priority ?? 1));
    case "score": {
      return sorted.sort((a, b) => {
        const sa = a.result?.assessment?.globalScore ?? -1;
        const sb = b.result?.assessment?.globalScore ?? -1;
        return sb - sa;
      });
    }
    default:
      return sorted;
  }
}

// ── Task Actions Context ──

export interface TaskActions {
  retry: (id: string) => void;
  kill: (id: string) => void;
  /** Pause (pending, assigned, running) or resume (paused) without a reason or message: the task page asks for them. */
  pause: (id: string) => void;
  resume: (id: string) => void;
  queue: (id: string) => void;
  moveToKanbanColumn: (task: Task, columnKey: string) => void;
  click: (id: string) => void;
}

/** Provided by <TaskActionsProvider> (see ./task-actions-provider.tsx). */
export const TaskActionsContext = createContext<TaskActions | null>(null);

export function useTaskActions(): TaskActions {
  const ctx = use(TaskActionsContext);
  if (!ctx) throw new Error("useTaskActions must be used within TaskActionsProvider");
  return ctx;
}

// ── Main hook ──

export function useTasksPageState() {
  const navigate = useNavigate();
  const { processes } = useProcesses();
  const { client } = usePolpo();
  const { missions } = useMissions();
  const { agents, teams, isLoading: teamsLoading } = useAgents();

  // ── Filter state ──
  const [search, setSearch] = useState("");
  const [selectedMissions, setSelectedMissions] = useState<Set<string>>(new Set());
  const [selectedTeams, setSelectedTeams] = useState<Set<string>>(new Set());
  // The status and the time window live in the URL (?status=failed&period=7d&from=…, see
  // lib/url-filters): the dashboard's numbers link here, a filtered list can be shared, Back works.
  // A filter change replaces the entry, so Back leaves the page instead of undoing filters.
  const [searchParams, setSearchParams] = useSearchParams();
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
  const statusSelection = useMemo(() => taskStatusSelectionFromParam(searchParams.get(STATUS_PARAM)), [searchParams]);
  const statusTab = statusSelection.tab;
  /** Statuses from the URL that are no tab's (the dashboard's "Running" is in_progress + review); null: a tab. */
  const customStatuses = statusSelection.custom;
  const setStatusTab = useCallback((tab: StatusTab) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      const value = statusTabParam(tab);
      if (value) params.set(STATUS_PARAM, value);
      else params.delete(STATUS_PARAM);
      return params;
    }, { replace: true });
  }, [setSearchParams]);

  // ── View preferences (persisted to localStorage) ──
  // a link with a status opens the list, where the status tabs are
  const [viewMode, setViewModeState] = useState<ViewMode>(() => {
    if (searchParams.has(STATUS_PARAM)) return "list";
    return (localStorage.getItem("polpo-tasks-view") as ViewMode) ?? "list";
  });

  // Every filter goes to the server, so the list and its aggregates (total, per-status,
  // per-mission, per-agent counts) cover every matching task, not the pages loaded so far.
  // A team is its agents; a team with none matches nothing.
  const teamAgents = useMemo(() => {
    if (selectedTeams.size === 0) return undefined;
    const names = teams.filter((t) => selectedTeams.has(t.name)).flatMap((t) => t.agents.map((a) => a.name));
    return names.length > 0 ? [...new Set(names)].sort() : ["__polpo_no_agent__"];
  }, [teams, selectedTeams]);
  // the status tabs belong to the list view; the board shows every status in its columns
  const tabFilter = viewMode !== "list" ? {} : customStatuses ? customStatusFilter(customStatuses) : statusTabFilter(statusTab);
  const timeSince = timeFilter ? new Date(timeFilter.after).toISOString() : undefined;
  // a closed window (yesterday) also has an end
  const timeBefore = timeFilter?.before !== undefined ? new Date(timeFilter.before).toISOString() : undefined;

  // Cursor pagination + FTS5 search. A desktop asks for TASKS_PAGE_SIZE.desktop
  // (500) tasks per page, a phone 50 (see lib/tasks-page-size); Virtuoso fires
  // fetchNextPage() when the user scrolls within the buffer. `q` is the
  // debounced full-text query (handled inside the hook). The rows are the slim
  // projection (~1 KB a task instead of ~3-5 KB: no description, output,
  // outcomes or runs); the task page reads the full record.
  const [pageSize] = useState(tasksPageSize);
  const {
    tasks,
    total,
    counts,
    hasMore,
    isLoading: loading,
    isLoadingMore,
    fetchNextPage,
    refresh: refetch,
  } = useTasksInfinite({
    limit: pageSize,
    slim: true,
    q: search,
    group: selectedMissions.size > 0 ? [...selectedMissions].sort() : undefined,
    assignTo: teamAgents,
    status: tabFilter.status,
    notReached: tabFilter.notReached,
    ...(timeFilter?.field === "createdAt"
      ? { createdSince: timeSince, createdBefore: timeBefore }
      : { updatedSince: timeSince, updatedBefore: timeBefore }),
    counts: true,
  }) as {
    tasks: Task[];
    total: number | null;
    counts: TaskFacets | null;
    hasMore: boolean;
    isLoading: boolean;
    isLoadingMore: boolean;
    fetchNextPage: () => Promise<void>;
    refresh: () => Promise<void>;
    error: Error | null;
  };

  const retryTask = useCallback(
    async (id: string) => { await client.retryTask(id); },
    [client],
  );
  const [sortKey, setSortKeyState] = useState<SortKey>(() => {
    return (localStorage.getItem("polpo-tasks-sort") as SortKey) ?? "updated";
  });
  const [groupBy, setGroupByState] = useState<GroupByKey>(() => {
    // Migrate old boolean setting
    const legacy = localStorage.getItem("polpo-tasks-group-mission");
    if (legacy !== null) {
      localStorage.removeItem("polpo-tasks-group-mission");
      const val = legacy === "true" ? "mission" : "none";
      localStorage.setItem("polpo-tasks-group-by", val);
      return val as GroupByKey;
    }
    return (localStorage.getItem("polpo-tasks-group-by") as GroupByKey) ?? "mission";
  });
  const [columnBy, setColumnByState] = useState<ColumnByKey>(() => {
    return (localStorage.getItem("polpo-tasks-column-by") as ColumnByKey) ?? "status";
  });
  const [showEmptyColumns, setShowEmptyColumnsState] = useState(() => {
    return localStorage.getItem("polpo-tasks-show-empty-cols") === "true";
  });
  const [cardFields, setCardFieldsState] = useState<CardFieldVisibility>(loadCardFields);

  // ── Persisted setters ──
  const setViewMode = useCallback((mode: ViewMode) => {
    setViewModeState(mode);
    localStorage.setItem("polpo-tasks-view", mode);
  }, []);

  const setSortKey = useCallback((key: SortKey) => {
    setSortKeyState(key);
    localStorage.setItem("polpo-tasks-sort", key);
  }, []);

  const setGroupBy = useCallback((key: GroupByKey) => {
    setGroupByState(key);
    localStorage.setItem("polpo-tasks-group-by", key);
  }, []);

  const setColumnBy = useCallback((key: ColumnByKey) => {
    setColumnByState(key);
    localStorage.setItem("polpo-tasks-column-by", key);
  }, []);

  const toggleEmptyColumns = useCallback(() => {
    setShowEmptyColumnsState((prev) => {
      const next = !prev;
      localStorage.setItem("polpo-tasks-show-empty-cols", String(next));
      return next;
    });
  }, []);

  const toggleCardField = useCallback((field: keyof CardFieldVisibility) => {
    setCardFieldsState((prev) => {
      const next = { ...prev, [field]: !prev[field] };
      localStorage.setItem(CARD_FIELDS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  // ── Filter toggles ──
  const toggleMission = useCallback((name: string) => {
    setSelectedMissions((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const toggleTeam = useCallback((name: string) => {
    setSelectedTeams((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const clearAllFilters = useCallback(() => {
    setSelectedMissions(new Set());
    setSelectedTeams(new Set());
    setTimeFilter(null);
  }, [setTimeFilter]);

  // ── Derived data ──
  const agentTeamMap = useMemo(() => {
    const m: Record<string, string> = {};
    for (const team of teams) {
      for (const agent of team.agents) {
        m[agent.name] = team.name;
      }
    }
    return m;
  }, [teams]);

  /** Lookup map: agent name → AgentConfig (for avatar, identity, etc.) */
  const agentConfigMap = useMemo(() => {
    const m: Record<string, (typeof agents)[number]> = {};
    for (const a of agents) m[a.name] = a;
    return m;
  }, [agents]);

  // Every filter (search, missions, teams, time, status tab) is applied by the server: the
  // loaded pages are already the filtered list. Only the order is local.
  const filtered = useMemo(() => sortTasks(tasks, sortKey), [tasks, sortKey]);

  /** The status tabs' counts: server aggregates of every task matching the other filters. */
  const tabCounts = useMemo(() => statusTabCounts(counts), [counts]);
  /** The custom status set's count (null while loading or without one): the same rule as the tabs. */
  const customCount = useMemo(() => {
    if (!customStatuses || !counts) return null;
    const sum = customStatuses.reduce((n, s) => n + (counts.byStatus[s] ?? 0), 0);
    return customStatuses.includes("done") ? sum - counts.notReached : sum;
  }, [customStatuses, counts]);

  const missionFilterOptions = useMemo((): FilterOption[] => {
    const names = new Set<string>();
    for (const p of missions) names.add(p.name);
    for (const g of Object.keys(counts?.byGroup ?? {})) {
      if (g) names.add(g);
    }
    for (const t of tasks) {
      if (t.group) names.add(t.group);
    }
    return Array.from(names)
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({
        value: name,
        icon: <Target className="h-3 w-3 text-muted-foreground shrink-0" />,
      }));
  }, [missions, tasks, counts]);

  const teamFilterOptions = useMemo((): FilterOption[] => {
    return teams.map((t) => ({
      value: t.name,
      icon: <Users className="h-3 w-3 text-muted-foreground shrink-0" />,
    }));
  }, [teams]);

  const hasActiveFilters = selectedMissions.size > 0 || selectedTeams.size > 0 || timeFilter !== null;

  // ── Task actions (stable callbacks) ──
  const handleRetry = useCallback(async (id: string) => {
    try {
      await retryTask(id);
      toast.success("Task retried");
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [retryTask]);

  // Kill asks first (KillTaskDialog): the tasks that depend on it go with it unless kept pending
  const [killTarget, setKillTarget] = useState<KillTarget | null>(null);
  const tasksRef = useRef(tasks);
  useEffect(() => { tasksRef.current = tasks; }, [tasks]);
  const handleKill = useCallback(async (id: string) => {
    const t = tasksRef.current.find((x) => x.id === id);
    setKillTarget({ id, title: t?.title ?? id, status: t?.status ?? "" });
  }, []);
  const confirmKill = useCallback(async (choice: KillChoice) => {
    const target = killTarget;
    setKillTarget(null);
    if (!target) return;
    try {
      const r = await client.killTask(target.id, { ...(choice.reason ? { reason: choice.reason } : {}), ...(choice.cascade ? {} : { cascade: false }) });
      toast.success(killResultMessage(r));
      refetch();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [client, refetch, killTarget]);
  const cancelKill = useCallback(() => setKillTarget(null), []);

  const handlePause = useCallback(async (id: string) => {
    try {
      await client.pauseTask(id);
      toast.success("Task paused");
      refetch();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [client, refetch]);

  const handleResume = useCallback(async (id: string) => {
    try {
      const r = await client.resumeTask(id);
      toast.success(r.continued ? "Task resumed: it continues where it was" : "Task resumed");
      refetch();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [client, refetch]);

  const handleQueue = useCallback(async (id: string) => {
    try {
      await client.queueTask(id);
      toast.success("Task queued");
      refetch();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [client, refetch]);

  const handleMoveToKanbanColumn = useCallback(async (task: Task, columnKey: string) => {
    if (columnKey !== "queued") {
      toast.info("Only Draft → Queued is supported right now");
      return;
    }
    if (task.status !== "draft") {
      toast.info("Only draft tasks can be queued from the board");
      return;
    }
    try {
      await client.queueTask(task.id);
      toast.success("Task queued");
      refetch();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [client, refetch]);

  const handleTaskClick = useCallback((id: string) => {
    navigate(`/tasks/${id}`);
  }, [navigate]);

  const [handleRefresh, isRefreshing] = useAsyncAction(async () => {
    await refetch();
  });

  const taskActions: TaskActions = useMemo(() => ({
    retry: handleRetry,
    kill: handleKill,
    pause: handlePause,
    resume: handleResume,
    queue: handleQueue,
    moveToKanbanColumn: handleMoveToKanbanColumn,
    click: handleTaskClick,
  }), [handleRetry, handleKill, handlePause, handleResume, handleQueue, handleMoveToKanbanColumn, handleTaskClick]);

  return {
    // Data
    tasks,
    filtered,
    /** Every task matching the filters (server). Null until the first page arrives. */
    total,
    /** Server aggregates of every task matching the filters (status filters left out). */
    counts,
    tabCounts,
    processes,
    loading,
    teamsLoading,

    // Filter state
    search,
    setSearch,
    statusTab,
    setStatusTab,
    customStatuses,
    customCount,
    selectedMissions,
    setSelectedMissions,
    selectedTeams,
    setSelectedTeams,
    timeFilter,
    setTimeFilter,
    hasActiveFilters,
    clearAllFilters,

    // Filter toggles
    toggleMission,
    toggleTeam,

    // Filter options
    missionFilterOptions,
    teamFilterOptions,

    // View preferences
    viewMode,
    setViewMode,
    sortKey,
    setSortKey,
    groupBy,
    setGroupBy,
    columnBy,
    setColumnBy,
    showEmptyColumns,
    toggleEmptyColumns,
    cardFields,
    toggleCardField,

    // Actions
    taskActions,
    killTarget, confirmKill, cancelKill,
    handleRefresh,
    isRefreshing,

    // Pagination
    hasMore,
    fetchNextPage,
    isLoadingMore,

    // Derived
    agentTeamMap,
    agentConfigMap,
  } as const;
}

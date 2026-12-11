import { memo, useCallback, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SegmentedControl, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { PieChart, Pie, Cell, Label } from "recharts";
import {
  ListChecks,
  Bot,
  Target,
  Clock,
  Loader2,
  ArrowRight,
  ArrowDown,
  Zap,
  Star,
  Binary,
  CalendarDays,
  Globe2,
} from "lucide-react";
import { useTasks, useTaskFacets, useTasksInfinite, useTasksByIds, useMissions, useProcesses, useAgents } from "@polpo-ai/react";
import type { Task, TaskSlim, TaskStatus, AgentProcess, PolpoStats } from "@polpo-ai/react";
import { computeTaskTiming } from "@polpo-ai/core/task-timing";
import { ranByStatus } from "@/lib/task-facets";
import { cn } from "@/lib/utils";
import { taskStatusStyles, taskPhaseStyles } from "@/lib/status-tokens";
import { isNotReached } from "@/lib/task-not-reached";
import { Eyebrow } from "@/components/shared/eyebrow";
import { StatValue, type StatTone } from "@/components/shared/stat-value";
import { useTokenUsage, type TokenUsageRange, type TokenUsageWindow } from "@/hooks/use-token-usage";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { MessageResponse } from "@/components/ai-elements/message";
import { PageScroll } from "@/components/layout/page-scroll";
import {
  ACTIVE_AGENTS_ANCHOR,
  DASHBOARD_STATUS_GROUPS,
  dashboardAgentsLabel,
  dashboardGroupOf,
  dashboardMissionsHref,
  dashboardMissionsLabel,
  dashboardRangeEnd,
  dashboardRangeStart,
  dashboardTasksHref,
  dashboardTasksLabel,
  dashboardShowsOpenNow,
  dashboardStatusCounts,
  inDashboardRange,
  type DashboardStatusGroup,
} from "@/lib/dashboard-links";

/** A dashboard number as a link: pointer, hover and keyboard focus from the theme tokens. */
const NUMBER_LINK = "rounded-control transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const DASHBOARD_RANGES: { value: TokenUsageRange; label: string; shortLabel: string }[] = [
  { value: "today", label: "Today", shortLabel: "Today" },
  // the previous local calendar day, 00:00 to 24:00: a closed window (the others run to now)
  { value: "yesterday", label: "Yesterday", shortLabel: "Yesterday" },
  { value: "7d", label: "Last 7 days", shortLabel: "7d" },
  { value: "30d", label: "Last 30 days", shortLabel: "30d" },
  { value: "all", label: "All time", shortLabel: "All" },
];

function formatTokens(value: number): string {
  return new Intl.NumberFormat("en", {
    notation: value >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: 1,
  }).format(value);
}

/** `bounds`: the period's exact window in the viewer's time zone (yesterday), else the server's range. */
function TokenUsageStrip({ range, bounds }: { range: TokenUsageRange; bounds?: TokenUsageWindow }) {
  const { usage, loading } = useTokenUsage(range, bounds);
  const metrics: Array<{ label: string; display: string; raw: string | number; detail?: string }> = [
    { label: "Processed", display: formatTokens(usage?.totalTokens ?? 0), raw: usage?.totalTokens ?? 0 },
    { label: "Uncached input", display: formatTokens(usage?.inputTokens ?? 0), raw: usage?.inputTokens ?? 0 },
    { label: "Generated", display: formatTokens(usage?.outputTokens ?? 0), raw: usage?.outputTokens ?? 0 },
    {
      label: "Cache read",
      display: formatTokens(usage?.cacheReadTokens ?? 0),
      raw: `${(usage?.cacheReadTokens ?? 0).toLocaleString()} read / ${(usage?.cacheWriteTokens ?? 0).toLocaleString()} write`,
      detail: `${formatTokens(usage?.cacheWriteTokens ?? 0)} write`,
    },
    { label: "Task processed", display: formatTokens(usage?.taskTokens ?? 0), raw: usage?.taskTokens ?? 0 },
  ] as const;

  return (
    <section className="border-y border-border/70 bg-card/35 px-4 py-3" aria-label="Token usage">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center">
        <div className="flex items-center gap-2 lg:w-36 lg:shrink-0">
          <Binary className="h-4 w-4 text-primary" />
          <div className="min-w-0">
            <div className="text-xs font-semibold">Token usage</div>
            <div className="text-micro text-muted-foreground">{usage?.calls ?? 0} chat calls</div>
          </div>
          {loading && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
        </div>
        <div className="grid min-w-0 flex-1 grid-cols-2 gap-x-5 gap-y-3 sm:grid-cols-5">
          {metrics.map((metric) => (
            <div key={metric.label} className="min-w-0 border-l border-border/60 pl-3">
              <div className="truncate text-micro text-muted-foreground" title={metric.label}>{metric.label}</div>
              <div className="mt-1 truncate font-mono text-lg font-semibold tabular-nums" title={String(metric.raw)}>
                {metric.display}
              </div>
              {metric.detail && <div className="text-micro text-muted-foreground">{metric.detail}</div>}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function dashboardRangeLabel(range: TokenUsageRange): string {
  return DASHBOARD_RANGES.find((option) => option.value === range)?.label ?? "Last 24 hours";
}

function DashboardRangeControl({ range, onChange }: { range: TokenUsageRange; onChange: (range: TokenUsageRange) => void }) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <span className="hidden items-center gap-1.5 text-small font-medium text-muted-foreground sm:flex">
        <CalendarDays className="h-4 w-4" /> Period
      </span>
      <SegmentedControl size="sm" aria-label="Dashboard period" value={range} onValueChange={onChange}>
        {DASHBOARD_RANGES.map((option) => (
          <ToggleGroupItem key={option.value} value={option.value} title={option.label}>
            {option.shortLabel}
          </ToggleGroupItem>
        ))}
      </SegmentedControl>
    </div>
  );
}

// ── Phase icon helper ──

function PhaseIcon({ phase }: { phase?: string }) {
  if (phase !== "fix" && phase !== "review" && phase !== "clarification") return null;
  const p = taskPhaseStyles[phase];
  return <p.icon className={cn("h-3 w-3", p.color)} />;
}

// ── Live ticker ──

const TICKER_ITEMS = [
  { label: "Pending", key: "pending" as const, color: "bg-status-queued", glow: "" },
  { label: "Queued", key: "queued" as const, color: "bg-status-assigned", glow: "shadow-glow-strong glow-status-assigned" },
  { label: "Running", key: "running" as const, color: "bg-status-running", glow: "shadow-glow-strong glow-status-running" },
  { label: "Done", key: "done" as const, color: "bg-success", glow: "shadow-glow-strong glow-success" },
  { label: "Failed", key: "failed" as const, color: "bg-destructive", glow: "shadow-glow-strong glow-destructive" },
  // stopped on purpose (killed, mission aborted, dependency cancelled): apart from failed, neutral
  { label: "Cancelled", key: "cancelled" as const, color: "bg-status-cancelled", glow: "" },
] satisfies { label: string; key: keyof DashboardStats & DashboardStatusGroup; color: string; glow: string }[];

/** The ticker's numbers: every status counts in one of them (cancelled apart from failed). */
type DashboardStats = Required<PolpoStats>;

/** The ticker's groups: every status counts in one of them. */
const TICKER_GROUPS = ["done", "failed", "cancelled", "running", "queued", "pending"] as const;

/** Each number opens the Tasks page on its statuses (DASHBOARD_STATUS_GROUPS) in the dashboard's window. */
const LiveTicker = memo(function LiveTicker({ stats, range, cutoff }: { stats: DashboardStats | null; range: TokenUsageRange; cutoff: number }) {
  if (!stats) return null;
  const total = stats.pending + stats.queued + stats.running + stats.done + stats.failed + stats.cancelled;

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {TICKER_ITEMS.map((item) => {
        const value = stats[item.key];
        // no cancelled tasks: no number (the ticker stays as it was)
        if (item.key === "cancelled" && value === 0) return null;
        return (
          <Link
            key={item.label}
            to={dashboardTasksHref(DASHBOARD_STATUS_GROUPS[item.key], range, cutoff)}
            aria-label={dashboardTasksLabel(value, item.key, range)}
            data-testid={`ticker-${item.key}`}
            className={cn("flex items-center gap-1.5 px-1.5 py-0.5", NUMBER_LINK)}
          >
            <div className={cn(
              "h-2 w-2 rounded-pill",
              item.color,
              value > 0 && item.glow,
              value > 0 && item.key === "running" && "animate-pulse",
            )} />
            <span className="text-xs text-muted-foreground">{item.label}</span>
            <span className="text-xs font-bold font-mono">{value}</span>
          </Link>
        );
      })}
      {total > 0 && (
        <div className="text-micro text-muted-foreground ml-2 font-mono">
          Total: {total}
        </div>
      )}
    </div>
  );
});

// ── Stat card ──

const ACCENT_BAR_COLORS: Record<StatTone, string> = {
  default: "bg-primary/30",
  muted: "bg-primary/30",
  info: "bg-info/60",
  success: "bg-success/60",
  warning: "bg-warning/60",
  destructive: "bg-destructive/60",
};

/** Where a stat card leads: a page (`to`) or a section of the dashboard (`anchor`, scrolled to). */
type StatCardLink =
  | { to: string; label: string; testId: string }
  | { anchor: string; label: string; testId: string };

const StatCard = memo(function StatCard({
  title,
  value,
  icon,
  description,
  tone = "default",
  link,
}: {
  title: string;
  value: number | string;
  icon: React.ElementType;
  description?: string;
  tone?: StatTone;
  link?: StatCardLink;
}) {
  const card = (
    <Card
      className={cn(
        "relative h-full overflow-hidden transition-shadow hover:shadow-glow",
        link && "transition-colors group-hover:border-primary/40 group-focus-visible:border-primary/60",
      )}
    >
      <CardContent>
        <StatValue label={title} value={value} hint={description} icon={icon} tone={tone} />
      </CardContent>
      {link && (
        "anchor" in link
          ? <ArrowDown className="absolute right-3 top-3 h-3.5 w-3.5 text-muted-foreground/60 transition-colors group-hover:text-primary" aria-hidden />
          : <ArrowRight className="absolute right-3 top-3 h-3.5 w-3.5 text-muted-foreground/60 transition-colors group-hover:text-primary" aria-hidden />
      )}
      {/* Accent bar */}
      <div className={cn("absolute bottom-0 left-0 right-0 h-[2px]", ACCENT_BAR_COLORS[tone])} />
    </Card>
  );
  if (!link) return card;
  const linkClass = "group block h-full cursor-pointer rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";
  if ("anchor" in link) {
    return (
      <a
        href={`#${link.anchor}`}
        aria-label={link.label}
        data-testid={link.testId}
        className={linkClass}
        onClick={(e) => {
          e.preventDefault(); // no route change (the Electron build routes on the hash)
          scrollToSection(link.anchor);
        }}
      >
        {card}
      </a>
    );
  }
  return (
    <Link to={link.to} aria-label={link.label} data-testid={link.testId} className={linkClass}>
      {card}
    </Link>
  );
});

/** Smoothly scrolls to a dashboard section and moves the keyboard focus there (instantly with reduced motion). */
function scrollToSection(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  const reduce = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView?.({ behavior: reduce ? "auto" : "smooth", block: "start" });
  el.focus({ preventScroll: true });
}

// ── Task progress donut chart ──

const STATUS_COLORS = {
  done: taskStatusStyles.done.css,
  failed: taskStatusStyles.failed.css,
  cancelled: taskStatusStyles.cancelled.css,
  running: taskStatusStyles.in_progress.css,
  queued: "var(--status-assigned)",
  paused: taskStatusStyles.paused.css,
};

const progressChartConfig = {
  done: { label: "Done", color: STATUS_COLORS.done },
  failed: { label: "Failed", color: STATUS_COLORS.failed },
  cancelled: { label: "Cancelled", color: STATUS_COLORS.cancelled },
  running: { label: "Running", color: STATUS_COLORS.running },
  queued: { label: "Queued", color: STATUS_COLORS.queued },
  paused: { label: "Paused", color: STATUS_COLORS.paused },
} satisfies ChartConfig;

const PROGRESS_GROUPS = ["done", "failed", "cancelled", "running", "waiting", "paused"] as const;
/** The donut's segments and legend, as the dashboard's status groups (its "Queued" is the Tasks page's). */
const PROGRESS_GROUP_OF = { done: "done", failed: "failed", cancelled: "cancelled", running: "running", queued: "waiting", paused: "paused" } as const satisfies Record<keyof typeof STATUS_COLORS, DashboardStatusGroup>;

const TaskProgress = memo(function TaskProgress({ byStatus, tasks: allTasks, range, now, cutoff }: {
  /** Tasks per status in the window, the ones a decision left out not counted (ranByStatus). */
  byStatus: Record<string, number>;
  /** The window's tasks loaded for the throughput strip (the newest ones: a bounded sample). */
  tasks: Task[];
  range: TokenUsageRange;
  now: number;
  cutoff: number;
}) {
  const navigate = useNavigate();
  const hrefOf = useCallback(
    (key: keyof typeof PROGRESS_GROUP_OF) => dashboardTasksHref(DASHBOARD_STATUS_GROUPS[PROGRESS_GROUP_OF[key]], range, cutoff),
    [range, cutoff],
  );
  // tasks a decision left out (done without running) are neither done nor work to do
  const tasks = useMemo(() => allTasks.filter((t) => !isNotReached(t)), [allTasks]);
  const total = useMemo(() => Object.values(byStatus).reduce((a, b) => a + b, 0), [byStatus]);
  const counts = useMemo(() => {
    const c = { done: 0, failed: 0, cancelled: 0, running: 0, queued: 0, paused: 0 };
    for (const [status, n] of Object.entries(byStatus)) {
      const group = dashboardGroupOf(status as TaskStatus, PROGRESS_GROUPS);
      if (group === "waiting") c.queued += n;
      else if (group) c[group] += n;
    }
    return c;
  }, [byStatus]);
  // cancelled tasks were stopped on purpose: not work left to do, and not failures (success rate)
  const toComplete = total - counts.cancelled;
  const completionRate = toComplete > 0 ? Math.round((counts.done / toComplete) * 100) : 0;
  const successRate = counts.done + counts.failed > 0
    ? Math.round((counts.done / (counts.done + counts.failed)) * 100)
    : 100;

  const chartData = [
    { status: "done", count: counts.done, fill: STATUS_COLORS.done },
    { status: "failed", count: counts.failed, fill: STATUS_COLORS.failed },
    { status: "cancelled", count: counts.cancelled, fill: STATUS_COLORS.cancelled },
    { status: "running", count: counts.running, fill: STATUS_COLORS.running },
    { status: "queued", count: counts.queued, fill: STATUS_COLORS.queued },
    { status: "paused", count: counts.paused, fill: STATUS_COLORS.paused },
  ].filter(d => d.count > 0);

  const isEmpty = chartData.length === 0;

  // If no tasks, show a visible empty ring
  if (isEmpty) {
    chartData.push({ status: "queued", count: 1, fill: "var(--muted)" });
  }

  return (
    <Card className="lg:col-span-7">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="text-sm font-medium">Task Progress</CardTitle>
            <CardDescription>{counts.done} of {toComplete} completed{counts.cancelled > 0 ? ` · ${counts.cancelled} cancelled` : ""}</CardDescription>
          </div>
          <div className="text-right">
            <p className="text-micro text-muted-foreground">
              {successRate}% success rate
            </p>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <div className="flex items-center gap-5">
          {/* Donut chart */}
          <ChartContainer config={progressChartConfig} className="h-[120px] w-[120px] shrink-0">
            <PieChart>
              <ChartTooltip content={<ChartTooltipContent hideLabel />} />
              <Pie
                data={chartData}
                dataKey="count"
                nameKey="status"
                innerRadius={36}
                outerRadius={56}
                strokeWidth={2}
                stroke="var(--background)"
              >
                {chartData.map((entry) => (
                  // a segment opens its tasks (the legend next to it is the keyboard way there)
                  <Cell
                    key={entry.status}
                    fill={entry.fill}
                    className={isEmpty ? undefined : "cursor-pointer"}
                    data-testid={isEmpty ? undefined : `progress-segment-${entry.status}`}
                    onClick={isEmpty ? undefined : () => navigate(hrefOf(entry.status as keyof typeof PROGRESS_GROUP_OF))}
                  />
                ))}
                <Label
                  content={({ viewBox }) => {
                    if (viewBox && "cx" in viewBox && "cy" in viewBox) {
                      return isEmpty ? (
                        <text x={viewBox.cx} y={viewBox.cy} textAnchor="middle" dominantBaseline="middle">
                          <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) - 3} className="fill-muted-foreground text-caption font-medium">
                            No tasks
                          </tspan>
                          <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) + 10} className="fill-muted-foreground/60 text-micro">
                            yet
                          </tspan>
                        </text>
                      ) : (
                        <text x={viewBox.cx} y={viewBox.cy} textAnchor="middle" dominantBaseline="middle">
                          <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) - 5} className="fill-foreground text-xl font-bold">
                            {completionRate}%
                          </tspan>
                          <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) + 10} className="fill-muted-foreground text-micro">
                            complete
                          </tspan>
                        </text>
                      );
                    }
                  }}
                />
              </Pie>
            </PieChart>
          </ChartContainer>

          {/* Legend + counts */}
          <div className="flex-1 grid grid-cols-2 gap-2.5">
            {([
              ["done", "Done", counts.done, STATUS_COLORS.done, "text-success"],
              ["failed", "Failed", counts.failed, STATUS_COLORS.failed, "text-destructive"],
              ["running", "Running", counts.running, STATUS_COLORS.running, "text-status-running"],
              ["queued", "Queued", counts.queued, STATUS_COLORS.queued, "text-status-assigned"],
              ["paused", "Paused", counts.paused, STATUS_COLORS.paused, "text-warning"],
              // shown when there are some: stopped on purpose, apart from failed
              ...(counts.cancelled > 0 ? [["cancelled", "Cancelled", counts.cancelled, STATUS_COLORS.cancelled, "text-status-cancelled"] as const] : []),
            ] as const).map(([key, label, count, dotColor, textColor]) => (
              <Link
                key={label}
                to={hrefOf(key)}
                aria-label={dashboardTasksLabel(count, PROGRESS_GROUP_OF[key], range)}
                data-testid={`progress-legend-${key}`}
                className={cn("-m-1 flex items-center gap-2 p-1", NUMBER_LINK)}
              >
                <div className="h-2.5 w-2.5 rounded-sm shrink-0" style={{ backgroundColor: dotColor }} />
                <div>
                  <p className={cn("text-base font-semibold leading-none tabular-nums", count > 0 ? textColor : "text-muted-foreground")}>
                    {count}
                  </p>
                  <p className="text-micro text-muted-foreground mt-0.5">{label}</p>
                </div>
              </Link>
            ))}
          </div>
        </div>

        {/* ── Vital signs strip ── */}
        <VitalSignsStrip tasks={tasks} completed={counts.done} range={range} now={now} doneHref={hrefOf("done")} />
      </CardContent>
    </Card>
  );
});

// ── Vital signs strip — range-aware throughput, quality and completion metrics.

function Sparkline({ data, height = 30 }: { data: number[]; height?: number }) {
  if (data.length === 0) return null;
  const max = Math.max(...data, 1);
  const w = 100;
  const stepX = w / Math.max(data.length - 1, 1);
  const pad = 1.5; // top padding so the line never touches the edge
  const yFor = (v: number) => height - pad - (v / max) * (height - pad * 2);
  const linePts = data.map((v, i) => `${(i * stepX).toFixed(2)},${yFor(v).toFixed(2)}`).join(" ");
  const areaPts = `0,${height} ${linePts} ${(data.length - 1) * stepX},${height}`;
  return (
    <svg
      viewBox={`0 0 ${w} ${height}`}
      preserveAspectRatio="none"
      className="w-full block"
      style={{ height }}
    >
      <polygon points={areaPts} fill="var(--primary)" opacity="0.16" />
      <polyline
        points={linePts}
        fill="none"
        stroke="var(--primary)"
        strokeWidth="1.4"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

const VitalSignsStrip = memo(function VitalSignsStrip({ tasks, completed: completedTotal, range, now, doneHref }: {
  tasks: Task[];
  /** Every task completed in the window (the server's count): `tasks` may be only the newest ones. */
  completed?: number;
  range: TokenUsageRange;
  now: number;
  doneHref: string;
}) {
  const stats = useMemo(() => {
    const start = range === "all"
      ? Math.min(...tasks.map((task) => Date.parse(task.updatedAt)).filter(Number.isFinite), now)
      : dashboardRangeStart(range, new Date(now));
    // yesterday is a closed day: its 24 hourly buckets end at today's midnight, not now
    const end = dashboardRangeEnd(range, start) ?? now;
    const bucketCount = range === "today" || range === "yesterday" || range === "24h" ? 24 : range === "7d" ? 7 : range === "30d" ? 30 : 24;
    const span = Math.max(1, end - start);
    const buckets = Array<number>(bucketCount).fill(0);
    const durations: number[] = [];
    const workDurations: number[] = [];
    const scores: number[] = [];
    let completed = 0;
    let doneOrFailed = 0;
    let firstPass = 0;

    for (const t of tasks) {
      if (isNotReached(t)) continue; // a decision left it out: it did not run
      const ts = new Date(t.updatedAt).getTime();
      if (t.status === "done") {
        completed++;
        const bucket = Math.min(bucketCount - 1, Math.max(0, Math.floor(((ts - start) / span) * bucketCount)));
        buckets[bucket]++;
        // total: creation → done (queue, waits and pauses included); work: its runs' time only
        const created = new Date(t.createdAt).getTime();
        const dur = ts - created;
        if (dur > 0) durations.push(dur);
        const timing = t.timing ?? computeTaskTiming(t, now);
        if (timing.runs > 0 && timing.workMs > 0) workDurations.push(timing.workMs);
      }
      const score = t.result?.assessment?.globalScore;
      if (score != null) scores.push(score);
      if (t.status === "done" || t.status === "failed") {
        doneOrFailed++;
        if (t.status === "done" && (t.retries ?? 0) === 0) firstPass++;
      }
    }

    const medianDuration = median(durations);
    const medianWork = median(workDurations);

    return {
      buckets,
      completed: completedTotal ?? completed,
      averageScore: scores.length > 0 ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null,
      firstPassRate: doneOrFailed > 0 ? (firstPass / doneOrFailed) * 100 : null,
      medianDuration,
      medianWork,
    };
  }, [now, range, tasks, completedTotal]);

  const period = dashboardRangeLabel(range).toLocaleLowerCase();

  return (
    <div className="mt-6 pt-5 border-t border-border/40 flex flex-col gap-6">
      <div className="min-w-0 flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-3">
          <Eyebrow as="span" className="leading-none text-muted-foreground/80">
            Throughput
          </Eyebrow>
          <Link
            to={doneHref}
            aria-label={dashboardTasksLabel(stats.completed, "done", range)}
            data-testid="throughput-link"
            className={cn("-m-1 flex items-baseline gap-1.5 p-1", NUMBER_LINK)}
          >
            <span className="text-base font-semibold tabular-nums leading-none">{stats.completed}</span>
            <span className="text-micro text-muted-foreground/70 leading-none">tasks</span>
          </Link>
        </div>
        <Sparkline data={stats.buckets} height={36} />
        <span className="text-micro text-muted-foreground/55 leading-none">
          Completed during {period}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-x-6">
        <Metric label="Avg Quality" caption={period}>
          {stats.averageScore != null ? (
            <MetricBigValue
              value={stats.averageScore.toFixed(1)}
              unit={
                <span className="flex items-center gap-1">
                  / 5 <Star className="h-3 w-3 text-warning" fill="currentColor" />
                </span>
              }
            />
          ) : (
            <MetricEmpty text="No assessments yet" />
          )}
        </Metric>

        <Metric label="First-Pass" caption={`no retries · ${period}`}>
          {stats.firstPassRate != null ? (
            <MetricBigValue
              value={Math.round(stats.firstPassRate).toString()}
              unit="%"
            />
          ) : (
            <MetricEmpty text="No completed yet" />
          )}
        </Metric>

        <Metric
          label="Median Duration"
          caption={stats.medianDuration != null ? `total ${formatShortDuration(stats.medianDuration)} with waits and pauses · ${period}` : `time to complete · ${period}`}
        >
          {stats.medianWork != null ? (
            <span data-testid="median-work" title="Median time its runs actually worked (pauses, queue and waits on other tasks excluded)">
              <MetricBigValue value={formatShortDuration(stats.medianWork)} unit="working" />
            </span>
          ) : stats.medianDuration != null ? (
            <MetricBigValue value={formatShortDuration(stats.medianDuration)} unit="total" />
          ) : (
            <MetricEmpty text="No completed yet" />
          )}
        </Metric>
      </div>
    </div>
  );
});

// ── Strip primitives — keep markup uniform across cells ──

function Metric({ label, caption, children }: { label: string; caption?: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 flex flex-col gap-2">
      <Eyebrow as="span" className="leading-none text-muted-foreground/80">
        {label}
      </Eyebrow>
      <div className="flex-1 flex flex-col justify-center min-h-[40px]">
        {children}
      </div>
      {caption && (
        <span className="text-micro text-muted-foreground/55 leading-none">
          {caption}
        </span>
      )}
    </div>
  );
}

function MetricBigValue({
  value,
  unit,
  delta,
}: {
  value: string;
  unit: React.ReactNode;
  delta?: React.ReactNode;
}) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span className="font-heading text-h1 tabular-nums leading-none">{value}</span>
      {unit && <span className="text-micro text-muted-foreground/70 leading-none">{unit}</span>}
      {delta && <span className="ml-auto self-center">{delta}</span>}
    </div>
  );
}

function MetricEmpty({ text }: { text: string }) {
  return <span className="text-xs text-muted-foreground/55">{text}</span>;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 === 0 ? (v[mid - 1]! + v[mid]!) / 2 : v[mid]!;
}

function formatShortDuration(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec === 0 ? `${min}m` : `${min}m ${remSec}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin === 0 ? `${hr}h` : `${hr}h ${remMin}m`;
}

// ── Active agents with narrative ──

type AgentLite = { name: string; identity?: { displayName?: string; avatar?: string; title?: string; color?: unknown } };

/** Who is working (avatar and name from the agent's identity), on which task, and what it is doing; each row opens its task. */
const ActiveAgents = memo(function ActiveAgents({ processes, agents, tasks }: { processes: AgentProcess[]; agents: AgentLite[]; tasks: Task[] }) {
  // the Agents Online card scrolls here and moves the focus here (tabIndex -1: focusable, not a tab stop)
  const anchor = {
    id: ACTIVE_AGENTS_ANCHOR,
    tabIndex: -1,
    className: "scroll-mt-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
  };
  if (processes.length === 0) {
    return (
      <Card {...anchor}>
        <CardHeader>
          <CardTitle className="text-sm font-medium">Active Agents</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col items-center justify-center py-6 text-muted-foreground">
            <Bot className="h-8 w-8 mb-2 opacity-40" />
            <p className="text-sm">No agents running</p>
            <p className="text-xs">Agents will appear here when tasks are executing</p>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card {...anchor} className={cn(anchor.className, processes.length > 0 && "glow-cyan")}>
      <CardHeader className="pb-3">
        <CardTitle className="text-sm font-medium">Active Agents</CardTitle>
        <CardDescription>{processes.length} agent{processes.length !== 1 ? "s" : ""} working</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {processes.map((p) => {
          const activity = p.activity;
          const agent = agents.find((a) => a.name === p.agentName);
          const task = tasks.find((t) => t.id === p.taskId);
          const narrative = activity?.summary
            ? activity.summary
            : activity?.lastTool && activity?.lastFile
            ? `Using **${activity.lastTool}** on \`${activity.lastFile}\``
            : activity?.lastTool
            ? `Using **${activity.lastTool}**`
            : "Working...";

          return (
            <Link
              key={`${p.agentName}-${p.taskId}`}
              to={`/tasks/${encodeURIComponent(p.taskId)}`}
              className="block rounded-lg border border-border/40 bg-card/60 backdrop-blur-surface p-3 transition-colors hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={`active-agent-${p.agentName}`}
            >
              <div className="flex items-center gap-3 mb-2">
                <AgentAvatar avatar={agent?.identity?.avatar} name={p.agentName} color={agent?.identity?.color} size="md" />
                <div className="flex-1 min-w-0">
                  <p className="truncate text-sm font-medium">{agent?.identity?.displayName ?? p.agentName}</p>
                  <p className="truncate text-caption text-muted-foreground" title={task?.title}>
                    {task?.title ?? agent?.identity?.title ?? `@${p.agentName}`}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Badge variant="secondary" className="text-micro">
                    {activity?.toolCalls ?? 0} calls
                  </Badge>
                  {activity?.filesCreated && activity.filesCreated.length > 0 && (
                    <Badge variant="outline" className="text-micro">
                      +{activity.filesCreated.length} files
                    </Badge>
                  )}
                  <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                </div>
              </div>
              <div className="line-clamp-3 text-xs text-muted-foreground [&_p]:m-0 [&_p]:inline" data-testid="active-agent-narrative">
                <MessageResponse>{narrative}</MessageResponse>
              </div>
            </Link>
          );
        })}
      </CardContent>
    </Card>
  );
});

// ── Recent tasks with richer info ──

/** Latest task updates: each row opens its task; the assignee shows with a small inline avatar. */
export const RecentTasks = memo(function RecentTasks({ tasks, agents = [] }: { tasks: Task[]; agents?: AgentLite[] }) {
  const recent = [...tasks]
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .slice(0, 6);

  return (
    <Card className="lg:col-span-5">
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <div>
          <CardTitle className="text-sm font-medium">Recent Activity</CardTitle>
          <CardDescription>Latest task updates</CardDescription>
        </div>
        <Link to="/tasks">
          <Button variant="ghost" size="sm" className="text-xs">
            View all <ArrowRight className="ml-1 h-3 w-3" />
          </Button>
        </Link>
      </CardHeader>
      <CardContent>
        {recent.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-6 text-muted-foreground">
            <ListChecks className="h-8 w-8 mb-2 opacity-40" />
            <p className="text-sm">No tasks yet</p>
            <p className="text-xs">Tasks will appear when a mission is executed</p>
          </div>
        ) : (
          <div className="space-y-1.5">
            {recent.map((task) => {
              const cfg = taskStatusStyles[task.status] ?? { icon: Clock, color: "text-muted-foreground" };
              const agent = task.assignTo ? agents.find((a) => a.name === task.assignTo) : undefined;

              return (
                <Link
                  key={task.id}
                  to={`/tasks/${encodeURIComponent(task.id)}`}
                  className="flex items-center gap-3 rounded-md px-3 py-2 transition-colors hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`recent-task-${task.id}`}
                >
                  <cfg.icon className={cn("h-4 w-4 shrink-0", cfg.color, task.status === "in_progress" && "animate-spin")} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium truncate">{task.title}</p>
                      <PhaseIcon phase={task.phase} />
                    </div>
                    <div className="flex min-w-0 items-center gap-1 text-micro text-muted-foreground" data-testid="recent-task-agent">
                      {task.assignTo && (
                        <AgentAvatar
                          avatar={agent?.identity?.avatar}
                          name={task.assignTo}
                          color={agent?.identity?.color}
                          size="2xs"
                          shape="circle"
                          fallbackVariant="circle"
                          className="shrink-0"
                        />
                      )}
                      <span className="truncate">
                        {task.assignTo}
                        {task.group && ` / ${task.group}`}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {task.result?.assessment?.globalScore != null && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Badge
                            variant={task.result.assessment.passed ? "default" : "destructive"}
                            className={cn(
                              "text-micro cursor-help",
                              task.result.assessment.passed
                                ? "bg-success/20 text-success border-success/30 hover:bg-success/30"
                                : "bg-destructive/20 text-destructive border-destructive/30 hover:bg-destructive/30",
                            )}
                          >
                            <Star className="h-2.5 w-2.5 mr-0.5" />
                            {task.result.assessment.globalScore.toFixed(1)}
                          </Badge>
                        </TooltipTrigger>
                        <TooltipContent className="text-xs">
                          Assessment score: {task.result.assessment.globalScore.toFixed(1)}/5
                        </TooltipContent>
                      </Tooltip>
                    )}
                    {task.retries > 0 && (
                      <span className="text-micro text-muted-foreground">
                        retry {task.retries}{task.maxRetries != null ? `/${task.maxRetries}` : ""}
                      </span>
                    )}
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
});

// ── Main ──

/** The newest tasks of the window loaded in full (Recent Activity shows the first ones). */
const DASHBOARD_RECENT_LIMIT = 20;
/** The window's tasks loaded (slim) for the throughput strip: the newest ones, bounded. */
const DASHBOARD_SAMPLE_LIMIT = 500;

/** The same from loaded tasks (while the aggregates are not there). */
function ranByStatusOfTasks(tasks: readonly Task[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of tasks) if (!isNotReached(t)) out[t.status] = (out[t.status] ?? 0) + 1;
  return out;
}

export function DashboardPage() {
  const { missions } = useMissions();
  const { processes } = useProcesses();
  const { agents } = useAgents();
  const [range, setRange] = useState<TokenUsageRange>("today");
  const [rangeNow] = useState(() => Date.now());
  // The window every number is computed on: updated at or after the cutoff (and, for yesterday,
  // before today's midnight). The links carry the same window (lib/dashboard-links), so the Tasks
  // and Missions pages count the same.
  const cutoff = useMemo(() => dashboardRangeStart(range, new Date(rangeNow)), [range, rangeNow]);
  const end = useMemo(() => dashboardRangeEnd(range, cutoff), [range, cutoff]);
  const since = range === "all" ? undefined : new Date(cutoff).toISOString();
  const until = end === undefined ? undefined : new Date(end).toISOString();
  // the token usage of a closed day in the viewer's time zone (the server's "yesterday" is its own)
  const usageBounds = useMemo(() => (end === undefined ? undefined : { since: cutoff, until: end }), [cutoff, end]);
  // Never the whole task list (thousands of ~10 KB tasks): the numbers are the server's aggregates
  // of the window, the rows its newest tasks — full ones from the live store (SSE adds new ones),
  // slim ones for the throughput strip — and the running agents' tasks by id.
  // Open tasks (to do, running, paused) are the current state: counted as they are now, whatever
  // day they last changed, in every period that runs to now. Closed ones count on the day they closed.
  const showsOpenNow = dashboardShowsOpenNow(range);
  const { counts: openCounts } = useTaskFacets({ enabled: showsOpenNow });
  const { counts: taskCounts, isLoading: countsLoading } = useTaskFacets({ updatedSince: since, updatedBefore: until });
  const { tasks: recentTasks, isLoading: recentLoading } = useTasks(undefined, { updatedSince: since, updatedBefore: until, limit: DASHBOARD_RECENT_LIMIT });
  const { tasks: sampleTasks } = useTasksInfinite<TaskSlim>({ updatedSince: since, updatedBefore: until, slim: true, limit: DASHBOARD_SAMPLE_LIMIT, counts: false });
  const { tasks: processTasks } = useTasksByIds(useMemo(() => processes.map((p) => p.taskId), [processes]));
  const filteredTasks = useMemo(() => {
    const seen = new Set<string>();
    const out: Task[] = [];
    // the store's (full, live) copy first, then the slim rows it does not hold
    for (const t of [...recentTasks, ...(sampleTasks as unknown as Task[])]) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      if (inDashboardRange(Date.parse(t.updatedAt), range, cutoff)) out.push(t);
    }
    return out;
  }, [recentTasks, sampleTasks, range, cutoff]);
  const activeTasks = useMemo(() => [...processTasks.values(), ...filteredTasks], [processTasks, filteredTasks]);
  const byStatus = useMemo(
    () => dashboardStatusCounts(
      taskCounts ? ranByStatus(taskCounts) : ranByStatusOfTasks(filteredTasks),
      showsOpenNow && openCounts ? openCounts.byStatus : null,
      range,
    ),
    [taskCounts, filteredTasks, openCounts, showsOpenNow, range],
  );
  // the closed ones of the window, the not-reached ones included (as the Tasks page's All tab), plus the open ones now
  const taskTotal = useMemo(
    () => Object.values(byStatus).reduce((a, b) => a + b, 0) + (taskCounts?.notReached ?? 0),
    [byStatus, taskCounts],
  );
  // active missions are open too: as they are now, whatever day they last changed
  const filteredMissions = useMemo(
    () => missions.filter((mission) => inDashboardRange(Date.parse(mission.updatedAt), range, cutoff)
      || (showsOpenNow && mission.status === "active")),
    [missions, range, cutoff, showsOpenNow],
  );

  const { activeMissions, doneCount, failedCount, cancelledCount, stats } = useMemo(() => {
    let active = 0, done = 0, failed = 0, cancelled = 0;
    const nextStats: DashboardStats = { pending: 0, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
    for (const mission of filteredMissions) if (mission.status === "active") active++;
    // the ones a decision left out are not in byStatus: not done, not to do
    for (const [status, n] of Object.entries(byStatus)) {
      const group = dashboardGroupOf(status as TaskStatus, TICKER_GROUPS) ?? "pending";
      nextStats[group] += n;
      if (group === "done") done += n;
      else if (group === "failed") failed += n;
      else if (group === "cancelled") cancelled += n;
    }
    return { activeMissions: active, doneCount: done, failedCount: failed, cancelledCount: cancelled, stats: nextStats };
  }, [filteredMissions, byStatus]);

  const tasksLoading = !taskCounts && filteredTasks.length === 0 && (countsLoading || recentLoading);
  if (tasksLoading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <PageScroll className="space-y-6 pb-bottom-nav lg:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 pb-3">
        <LiveTicker stats={stats} range={range} cutoff={cutoff} />
        <div className="flex items-center gap-2">
          <Button asChild variant="outline" size="sm" className="h-8">
            <Link to="/3d"><Globe2 className="h-4 w-4" />3D View</Link>
          </Button>
          <DashboardRangeControl range={range} onChange={setRange} />
        </div>
      </div>

      {/* Stats row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 lg:gap-4">
        <StatCard
          title="Tasks"
          value={taskTotal}
          icon={ListChecks}
          description={`${doneCount} completed, ${failedCount} failed${cancelledCount > 0 ? `, ${cancelledCount} cancelled` : ""} · ${dashboardRangeLabel(range).toLocaleLowerCase()}`}
          link={{ to: dashboardTasksHref("all", range, cutoff), label: dashboardTasksLabel(taskTotal, "all", range), testId: "stat-tasks" }}
        />
        <StatCard
          title="Active Missions"
          value={activeMissions}
          icon={Target}
          description={`${filteredMissions.length} in selected period`}
          tone={activeMissions > 0 ? "info" : undefined}
          link={{ to: dashboardMissionsHref(range, cutoff), label: dashboardMissionsLabel(activeMissions, range), testId: "stat-missions" }}
        />
        <StatCard
          title="Agents Online"
          value={processes.length}
          icon={Bot}
          description={`${agents.length} configured · live now`}
          tone={processes.length > 0 ? "success" : undefined}
          link={{ anchor: ACTIVE_AGENTS_ANCHOR, label: dashboardAgentsLabel(processes.length), testId: "stat-agents" }}
        />
        <StatCard
          title="Success Rate"
          value={
            doneCount + failedCount > 0
              ? `${Math.round((doneCount / (doneCount + failedCount)) * 100)}%`
              : "N/A"
          }
          icon={Zap}
          description={failedCount > 0 ? `${failedCount} failed` : "All clear"}
          tone={(() => {
            if (doneCount + failedCount === 0) return undefined;
            const rate = Math.round((doneCount / (doneCount + failedCount)) * 100);
            if (rate >= 90) return "success";
            if (rate >= 70) return "warning";
            return "destructive";
          })()}
        />
      </div>

      <TokenUsageStrip range={range} bounds={usageBounds} />

      {/* Main content — TaskProgress + Recent Activity in the top row,
          Active Agents below at full width so a busy team doesn't get
          squashed into 1/3 of the viewport.
          12-col grid lets us narrow TaskProgress a touch (7/12 ≈ 58%) so
          Recent Activity gets a more comfortable column. */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <TaskProgress byStatus={byStatus} tasks={filteredTasks} range={range} now={rangeNow} cutoff={cutoff} />
        <RecentTasks tasks={filteredTasks} agents={agents} />
      </div>

      <ActiveAgents processes={processes} agents={agents} tasks={activeTasks} />
    </PageScroll>
  );
}

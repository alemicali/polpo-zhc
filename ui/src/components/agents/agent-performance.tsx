/**
 * An agent's performance, readable at a glance: a donut of how its tasks ended (done, failed,
 * cancelled, in progress, queued) with a legend and percentages, the success rate with what it
 * means, the average score, cost and duration of a task, and the finished tasks week by week.
 *
 * - AgentPerformanceView: the whole view from a list of tasks (the Performance tab; tests).
 * - AgentPerformanceSummary: the compact donut + legend (the sidebar card).
 * - AgentPerformanceCard / AgentPerformanceTab: the same, reading the agent page's context.
 *
 * Colours are the status tokens (lib/status-tokens.ts); the chart has an aria-label and the legend
 * is its text equivalent.
 */
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { Bar, BarChart, CartesianGrid, Cell, Label, Pie, PieChart, XAxis, YAxis } from "recharts";
import { BarChart3, Loader2, Star } from "lucide-react";
import type { Task } from "@polpo-ai/react";
import { Card, CardContent } from "@/components/ui/card";
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { SectionHeader } from "@/components/shared/section-header";
import {
  formatTaskDuration, formatTaskUsd, outcomeCounts, outcomeSlices, outcomesText, successRateOf, taskAverages, weeklyTrend,
  type OutcomeSlice,
} from "@/lib/agent-performance";
import { tones } from "@/lib/status-tokens";
import { cn } from "@/lib/utils";
import { useAgentDetail } from "./agent-detail-context";

// ── Donut ──

const donutConfig = { count: { label: "Tasks" } } satisfies ChartConfig;

export function OutcomeDonut({ slices, total, size = "md" }: { slices: OutcomeSlice[]; total: number; size?: "sm" | "md" }) {
  const sm = size === "sm";
  return (
    <div role="img" aria-label={`Task outcomes: ${outcomesText(slices)}`} data-testid="agent-performance-donut" className={cn("shrink-0", sm ? "size-28" : "size-40")}>
      <ChartContainer config={donutConfig} className="aspect-square size-full" aria-hidden>
        <PieChart>
          <ChartTooltip content={<ChartTooltipContent hideLabel nameKey="label" />} />
          <Pie data={slices} dataKey="count" nameKey="label" innerRadius={sm ? "62%" : "64%"} outerRadius="96%" strokeWidth={2} stroke="var(--background)" isAnimationActive={false}>
            {slices.map((s) => <Cell key={s.key} fill={s.color} data-testid={`agent-performance-slice-${s.key}`} />)}
            <Label
              content={({ viewBox }) => {
                if (!viewBox || !("cx" in viewBox) || !("cy" in viewBox)) return null;
                const cx = viewBox.cx ?? 0;
                const cy = viewBox.cy ?? 0;
                return (
                  <text x={cx} y={cy} textAnchor="middle" dominantBaseline="middle">
                    <tspan x={cx} y={cy - (sm ? 4 : 6)} className={cn("fill-foreground font-bold", sm ? "text-lg" : "text-2xl")}>{total}</tspan>
                    <tspan x={cx} y={cy + (sm ? 11 : 14)} className="fill-muted-foreground text-micro">{total === 1 ? "task" : "tasks"}</tspan>
                  </text>
                );
              }}
            />
          </Pie>
        </PieChart>
      </ChartContainer>
    </div>
  );
}

export function OutcomeLegend({ slices, detailed }: { slices: OutcomeSlice[]; detailed?: boolean }) {
  return (
    <ul className="min-w-0 flex-1 space-y-1.5" aria-label="Task outcomes" data-testid="agent-performance-legend">
      {slices.map((s) => (
        <li key={s.key} className="flex min-w-0 items-start gap-2" data-testid={`agent-performance-legend-${s.key}`}>
          <span className={cn("mt-1 h-2.5 w-2.5 shrink-0 rounded-xs", tones[s.tone].dot)} aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className="truncate">{s.label}</span>
              <span className="shrink-0 font-mono tabular-nums">
                {s.count} <span className="text-muted-foreground">· {s.percent}%</span>
              </span>
            </div>
            {detailed && <p className="text-caption text-muted-foreground">{s.help}</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}

// ── Figures ──

function Figure({ label, value, help, tone, testId }: { label: string; value: React.ReactNode; help: string; tone?: "success" | "warning" | "destructive"; testId: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-border/40 bg-card/60 p-3" data-testid={testId}>
      <p className="text-label text-muted-foreground">{label}</p>
      <p className={cn("mt-0.5 font-mono text-xl font-semibold tabular-nums", tone && tones[tone].color)}>{value}</p>
      <p className="mt-0.5 text-caption text-muted-foreground">{help}</p>
    </div>
  );
}

function rateTone(rate: number | null): "success" | "warning" | "destructive" | undefined {
  if (rate == null) return undefined;
  return rate >= 70 ? "success" : rate >= 40 ? "warning" : "destructive";
}

// ── Trend ──

const trendConfig = {
  done: { label: "Done", color: tones.success.css },
  failed: { label: "Failed", color: tones.destructive.css },
} satisfies ChartConfig;

function WeeklyTrend({ tasks }: { tasks: ReadonlyArray<Task> }) {
  const points = useMemo(() => weeklyTrend(tasks), [tasks]);
  const finished = points.reduce((s, p) => s + p.done + p.failed, 0);
  const text = points.filter((p) => p.done + p.failed > 0)
    .map((p) => `week of ${p.label}: ${p.done} done, ${p.failed} failed${p.successRate != null ? ` (${p.successRate}% success)` : ""}`).join("; ");
  return (
    <section aria-label="Finished tasks per week" data-testid="agent-performance-trend">
      <h4 className="text-xs font-medium">Finished tasks per week</h4>
      <p className="text-caption text-muted-foreground">Done and failed tasks in the last 8 weeks, by when they finished. The success rate of each week is in the tooltip.</p>
      {finished === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground" data-testid="agent-performance-trend-empty">No tasks finished in the last 8 weeks</p>
      ) : (
        <div role="img" aria-label={`Finished tasks per week: ${text}`}>
            <ChartContainer config={trendConfig} className="mt-2 aspect-auto h-44 w-full" aria-hidden>
              <BarChart data={points} margin={{ left: 0, right: 8, top: 8, bottom: 0 }}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={6} minTickGap={12} />
                <YAxis allowDecimals={false} tickLine={false} axisLine={false} width={28} />
                <ChartTooltip content={<ChartTooltipContent labelFormatter={(_, payload) => {
                  const p = (payload?.[0] as { payload?: { label?: string; successRate?: number | null } } | undefined)?.payload;
                  return p ? `Week of ${p.label}${p.successRate != null ? ` · ${p.successRate}% success` : ""}` : "";
                }} />} />
                <ChartLegend content={<ChartLegendContent />} />
                <Bar dataKey="done" stackId="finished" fill="var(--color-done)" isAnimationActive={false} />
                <Bar dataKey="failed" stackId="finished" fill="var(--color-failed)" radius={[4, 4, 0, 0]} isAnimationActive={false} />
              </BarChart>
            </ChartContainer>
        </div>
      )}
    </section>
  );
}

// ── Views ──

function EmptyState({ compact }: { compact?: boolean }) {
  return (
    <div className={cn("text-center", compact ? "py-2" : "py-10")} data-testid="agent-performance-empty">
      <BarChart3 className="mx-auto h-6 w-6 text-muted-foreground/40" />
      <p className="mt-2 text-sm text-muted-foreground">No tasks yet</p>
      <p className="text-caption text-muted-foreground">When this agent works on tasks, how they end and what they cost show up here.</p>
    </div>
  );
}

function LoadingState() {
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground" data-testid="agent-performance-loading">
      <Loader2 className="h-4 w-4 animate-spin" /> Loading tasks…
    </div>
  );
}

/** The whole Performance view, from the agent's tasks. */
export function AgentPerformanceView({ tasks, isLoading }: { tasks: ReadonlyArray<Task>; isLoading?: boolean }) {
  const counts = useMemo(() => outcomeCounts(tasks as Task[]), [tasks]);
  const slices = useMemo(() => outcomeSlices(counts), [counts]);
  const averages = useMemo(() => taskAverages(tasks as Task[]), [tasks]);
  const scored = useMemo(() => tasks.filter((t) => t.result?.assessment?.globalScore != null), [tasks]);
  const avgScore = scored.length ? scored.reduce((s, t) => s + (t.result!.assessment!.globalScore ?? 0), 0) / scored.length : null;
  const total = slices.reduce((s, x) => s + x.count, 0);
  const rate = successRateOf(counts.done, counts.failed);

  if (isLoading && !tasks.length) return <LoadingState />;
  if (!total) return <EmptyState />;

  return (
    <div className="space-y-5" data-testid="agent-performance-view">
      <section aria-label="How its tasks ended" className="space-y-2">
        <h4 className="text-xs font-medium">How its tasks ended</h4>
        <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center">
          <OutcomeDonut slices={slices} total={total} />
          <OutcomeLegend slices={slices} detailed />
        </div>
      </section>

      <section aria-label="Key figures" className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
        <Figure
          testId="agent-performance-success"
          label="Success rate"
          value={rate != null ? `${rate}%` : "—"}
          tone={rateTone(rate)}
          help={rate != null ? `${counts.done} done out of ${counts.done + counts.failed} finished. Cancelled tasks are left out.` : "No task finished yet."}
        />
        <Figure
          testId="agent-performance-score"
          label="Average review score"
          value={avgScore != null ? <>{avgScore.toFixed(1)}<span className="text-xs font-normal text-muted-foreground">/5</span></> : "—"}
          help={avgScore != null ? `What the reviewer gave its work, over ${scored.length} reviewed task${scored.length === 1 ? "" : "s"}.` : "No task reviewed yet."}
        />
        <Figure
          testId="agent-performance-cost"
          label="Cost per task"
          value={averages.avgCostUsd != null ? formatTaskUsd(averages.avgCostUsd) : "—"}
          help={averages.costTasks ? `Average of all runs of a task, over ${averages.costTasks} task${averages.costTasks === 1 ? "" : "s"} (${formatTaskUsd(averages.totalCostUsd)} in all).` : "No cost recorded yet."}
        />
        <Figure
          testId="agent-performance-duration"
          label="Time per task"
          value={averages.avgDurationMs != null ? formatTaskDuration(averages.avgDurationMs) : "—"}
          help={averages.durationTasks
            ? `Working time of a finished task (all its runs; pauses, queue and waits excluded), on average over ${averages.durationTasks}.`
              + (averages.avgTotalMs != null ? ` In all, from creation to the end: ${formatTaskDuration(averages.avgTotalMs)} on average.` : "")
            : "No finished run timed yet."}
        />
      </section>

      <WeeklyTrend tasks={tasks} />
    </div>
  );
}

/** The compact donut + legend (sidebar). */
export function AgentPerformanceSummary({ tasks }: { tasks: ReadonlyArray<Task> }) {
  const counts = useMemo(() => outcomeCounts(tasks as Task[]), [tasks]);
  const slices = useMemo(() => outcomeSlices(counts), [counts]);
  const total = slices.reduce((s, x) => s + x.count, 0);
  const rate = successRateOf(counts.done, counts.failed);
  if (!total) return <EmptyState compact />;
  return (
    <div className="space-y-3" data-testid="agent-performance-summary">
      <div className="flex items-center gap-3">
        <OutcomeDonut slices={slices} total={total} size="sm" />
        <OutcomeLegend slices={slices} />
      </div>
      <p className="text-caption text-muted-foreground" data-testid="agent-performance-summary-rate">
        {rate != null ? (
          <><span className={cn("font-mono font-semibold", rateTone(rate) && tones[rateTone(rate)!].color)}>{rate}%</span> success rate: {counts.done} of {counts.done + counts.failed} finished tasks done (cancelled ones left out).</>
        ) : "No task finished yet."}
      </p>
    </div>
  );
}

// ── Context-bound ──

export function AgentPerformanceCard() {
  const { state: { sortedTasks } } = useAgentDetail();
  return (
    <Card className="py-0 gap-0">
      <CardContent className="pt-4 pb-4">
        <SectionHeader
          title="Performance"
          icon={Star}
          actions={sortedTasks.length > 0 ? <Link to="?tab=performance" className="text-caption text-muted-foreground underline hover:text-foreground">Details</Link> : undefined}
        />
        <AgentPerformanceSummary tasks={sortedTasks} />
      </CardContent>
    </Card>
  );
}

export function AgentPerformanceTab() {
  const { state: { sortedTasks, tasksLoading } } = useAgentDetail();
  return (
    <Card className="py-0 gap-0 border-border/40 bg-card/80">
      <CardContent className="px-4 py-4">
        <SectionHeader title="Performance" icon={Star} />
        <AgentPerformanceView tasks={sortedTasks} isLoading={tasksLoading} />
      </CardContent>
    </Card>
  );
}

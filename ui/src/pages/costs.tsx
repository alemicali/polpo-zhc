/**
 * Costs: where the money goes (docs/costs.md).
 *
 * - Period: today, 7 days, 30 days, this month, or custom days (URL state: ?range=&from=&to=).
 * - Tiles: metered spend (runs, chats, media, external costs); subscriptions (personal plans: an
 *   estimated list-price equivalent, not billed) and compute (an estimate: uptime × rate) apart.
 * - Daily trend: the metered spend stacked by kind, the compute estimate on top (same USD axis).
 * - Engines, providers and models: the spend by engine (Polpo, Claude Code, Codex, OpenCode, CLIs),
 *   by provider (who bills: API key, Bedrock, Vertex, a gateway, a personal plan, an external
 *   service) and by model — a compact chart and a table; subscription rows read "subscription"
 *   (tokens, not billed per call) and rows without a price "unpriced" (tokens), never "$0".
 * - Breakdowns: by agent, mission, group (the mission name's prefix before " · ": cost per lead or
 *   site, with the missions counted and the cost per mission), playbook, phase, computer, source.
 * - The page scrolls itself: the outlet it renders in is a fixed, overflow-hidden box.
 * - Budgets: the monthly one with its thresholds, the model gateways' (Settings → Engines: levels
 *   reached, new runs held), the missions'. External costs: list and report.
 * - Breakdowns also by engine profile and by model gateway ("(no profile)" / "(no gateway)" rows
 *   are labelled by the server).
 * - Computers: the estimates with their rate and where it comes from (a computer's own rate can be set).
 */
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { AlertTriangle, Coins, Cpu, Layers, Loader2, Plus, Receipt, Trash2, UserRoundCog, Wallet } from "lucide-react";
import { toast } from "sonner";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { useCostBreakdown, useCostBudget, useCostSummary, useCostsByProvider, useExternalCosts } from "@polpo-ai/react";
import type { CostBreakdownRow, CostDimension, CostRangeQuery, CostRowBilling, CostSummary } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { SegmentedControl, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { PageHeader } from "@/components/shared/page-header";
import { cn } from "@/lib/utils";
import { BILLING_LABELS, BREAKDOWN_TABS, costUsd, parseUsdInput, periodLabel, rowAmount, SPLIT_TABS, tokensText, type RangeChoice, type SplitBy } from "@/lib/costs";
import { PageScroll } from "@/components/layout/page-scroll";

/** The metered kinds in a fixed order (their colour follows the kind, never its rank), the compute estimate last. */
const trendConfig = {
  runsUsd: { label: "Task runs", color: "var(--chart-1)" },
  chatUsd: { label: "Chats", color: "var(--chart-2)" },
  mediaUsd: { label: "Media", color: "var(--chart-3)" },
  externalUsd: { label: "External", color: "var(--chart-4)" },
  computeUsd: { label: "Compute (estimate)", color: "var(--chart-5)" },
} satisfies ChartConfig;
const TREND_KEYS = Object.keys(trendConfig) as Array<keyof typeof trendConfig>;

function Tile({ icon: Icon, label, value, sub, muted, testId }: { icon: React.ElementType; label: string; value: string; sub?: React.ReactNode; muted?: boolean; testId?: string }) {
  return (
    <div className="rounded-lg border bg-card p-4 shadow-card" data-testid={testId}>
      <div className="flex items-center gap-2 text-caption text-muted-foreground"><Icon className="h-3.5 w-3.5" />{label}</div>
      <div className={cn("mt-1 text-h2 font-heading tabular-nums", muted && "text-muted-foreground")}>{value}</div>
      {sub && <div className="mt-1 text-caption text-muted-foreground">{sub}</div>}
    </div>
  );
}

function Trend({ summary }: { summary: CostSummary }) {
  const data = summary.daily.map((d) => ({ ...d, day: d.date.slice(5) }));
  const any = data.some((d) => d.meteredUsd > 0 || d.computeUsd > 0);
  return (
    <section className="rounded-lg border bg-card p-4 shadow-card" aria-label="Daily spend">
      <h2 className="text-h3 font-heading">Daily spend</h2>
      <p className="text-caption text-muted-foreground">Metered spend by kind; the compute estimate on top. Subscriptions are not spend and are not drawn.</p>
      {!any ? <p className="py-8 text-center text-sm text-muted-foreground">No spend in this period</p> : (
        <ChartContainer config={trendConfig} className="mt-3 aspect-auto h-56 w-full" data-testid="costs-trend">
          <BarChart data={data} margin={{ left: 0, right: 8, top: 8, bottom: 0 }}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="day" tickLine={false} axisLine={false} tickMargin={6} minTickGap={16} />
            <YAxis tickLine={false} axisLine={false} width={48} tickFormatter={(v: number) => costUsd(v)} />
            <ChartTooltip content={<ChartTooltipContent formatter={(value, name) => (
              <div className="flex w-full justify-between gap-3"><span className="text-muted-foreground">{trendConfig[name as keyof typeof trendConfig]?.label ?? name}</span><span className="font-mono tabular-nums">{costUsd(Number(value))}</span></div>
            )} />} />
            <ChartLegend content={<ChartLegendContent />} />
            {TREND_KEYS.map((k, i) => (
              <Bar key={k} dataKey={k} stackId="spend" fill={`var(--color-${k})`} stroke="var(--card)" strokeWidth={1}
                radius={i === TREND_KEYS.length - 1 ? [4, 4, 0, 0] : 0} isAnimationActive={false} />
            ))}
          </BarChart>
        </ChartContainer>
      )}
    </section>
  );
}

function BreakdownTable({ rows, by }: { rows: CostBreakdownRow[]; by: CostDimension }) {
  if (!rows.length) return <p className="py-6 text-center text-sm text-muted-foreground">No spend in this period</p>;
  const perOutcome = by === "group" || by === "playbook";
  const max = Math.max(...rows.map((r) => r.meteredUsd + (r.computeEstimateUsd ?? 0)), 0);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" data-testid="costs-breakdown-table">
        <thead>
          <tr className="text-left text-caption text-muted-foreground">
            <th className="py-2 pr-3 font-medium">{BREAKDOWN_TABS.find((t) => t.by === by)?.label}</th>
            <th className="py-2 pr-3 font-medium text-right">Metered</th>
            <th className="py-2 pr-3 font-medium text-right">Share</th>
            {perOutcome && <th className="py-2 pr-3 font-medium text-right">Missions</th>}
            {perOutcome && <th className="py-2 pr-3 font-medium text-right">Per mission</th>}
            {by === "computer" && <th className="py-2 pr-3 font-medium text-right">Compute (est.)</th>}
            {by === "mission" && <th className="py-2 pr-3 font-medium text-right">Budget</th>}
            <th className="py-2 pr-3 font-medium text-right">Subscription (est., not billed)</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key || "(none)"} className="border-t border-border/40" data-row={r.key}>
              <td className="py-2 pr-3">
                <div className={cn("truncate", !r.key && "text-muted-foreground")}>
                  {by === "mission" && r.key ? <Link className="hover:underline" to={`/missions/${encodeURIComponent(r.key)}`}>{r.label}</Link> : r.label}
                </div>
                <div className="mt-1 h-1.5 w-full max-w-60 overflow-hidden rounded-pill bg-muted/50" aria-hidden>
                  <div className="h-full rounded-pill bg-chart-1" style={{ width: `${max > 0 ? ((r.meteredUsd + (r.computeEstimateUsd ?? 0)) / max) * 100 : 0}%` }} />
                </div>
              </td>
              <td className={cn("py-2 pr-3 text-right font-mono tabular-nums", (r.billing === "subscription" || r.billing === "unpriced") && "text-muted-foreground")}>{rowAmount(r)}</td>
              <td className="py-2 pr-3 text-right tabular-nums text-muted-foreground">{r.share ? `${Math.round(r.share * 100)}%` : "—"}</td>
              {perOutcome && <td className="py-2 pr-3 text-right tabular-nums">{r.missions ?? "—"}</td>}
              {perOutcome && <td className="py-2 pr-3 text-right font-mono tabular-nums">{r.perMissionUsd !== undefined ? costUsd(r.perMissionUsd) : "—"}</td>}
              {by === "computer" && <td className="py-2 pr-3 text-right font-mono tabular-nums text-muted-foreground">{r.computeEstimateUsd !== undefined ? `≈ ${costUsd(r.computeEstimateUsd)}` : "—"}</td>}
              {by === "mission" && <td className="py-2 pr-3 text-right font-mono tabular-nums">{r.budgetUsd ? costUsd(r.budgetUsd) : "—"}</td>}
              <td className="py-2 pr-3 text-right tabular-nums text-muted-foreground">
                {r.subscriptionTokens ? `${r.subscriptionTokens.toLocaleString()} tok ≈ ${costUsd(r.subscriptionListUsd)}` : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const SPLIT_KINDS = ["runsUsd", "chatUsd", "mediaUsd", "externalUsd"] as const;
const splitConfig = Object.fromEntries(SPLIT_KINDS.map((k) => [k, trendConfig[k]])) as Pick<typeof trendConfig, (typeof SPLIT_KINDS)[number]>;

function BillingBadge({ billing }: { billing: CostRowBilling }) {
  if (billing === "metered") return null;
  return (
    <Badge variant="outline" className={cn("text-micro", billing === "unpriced" && "border-warning/40 text-warning")} title={BILLING_LABELS[billing].hint} data-billing={billing}>
      {BILLING_LABELS[billing].label}
    </Badge>
  );
}

/** The most expensive rows' metered spend stacked by kind (subscription-only and unpriced rows have none to draw). */
function SplitChart({ rows }: { rows: CostBreakdownRow[] }) {
  const data = rows.filter((r) => r.meteredUsd > 0).slice(0, 6).map((r) => ({ ...r, name: r.label }));
  if (!data.length) return null;
  return (
    <ChartContainer config={splitConfig} className="aspect-auto h-44 w-full" data-testid="costs-split-chart">
      <BarChart data={data} layout="vertical" margin={{ left: 0, right: 8, top: 0, bottom: 0 }}>
        <CartesianGrid horizontal={false} />
        <XAxis type="number" tickLine={false} axisLine={false} tickFormatter={(v: number) => costUsd(v)} />
        <YAxis type="category" dataKey="name" tickLine={false} axisLine={false} width={120} interval={0}
          tickFormatter={(v: string) => (v.length > 18 ? `${v.slice(0, 17)}…` : v)} />
        <ChartTooltip content={<ChartTooltipContent formatter={(value, name) => (
          <div className="flex w-full justify-between gap-3"><span className="text-muted-foreground">{splitConfig[name as keyof typeof splitConfig]?.label ?? name}</span><span className="font-mono tabular-nums">{costUsd(Number(value))}</span></div>
        )} />} />
        {SPLIT_KINDS.map((k, i) => (
          <Bar key={k} dataKey={k} stackId="split" fill={`var(--color-${k})`} stroke="var(--card)" strokeWidth={1}
            radius={i === SPLIT_KINDS.length - 1 ? [0, 4, 4, 0] : 0} isAnimationActive={false} />
        ))}
      </BarChart>
    </ChartContainer>
  );
}

function SplitTable({ rows, by }: { rows: CostBreakdownRow[]; by: SplitBy }) {
  if (!rows.length) return <p className="py-6 text-center text-sm text-muted-foreground">No spend in this period</p>;
  const max = Math.max(...rows.map((r) => r.meteredUsd), 0);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" data-testid="costs-split-table">
        <thead>
          <tr className="text-left text-caption text-muted-foreground">
            <th className="py-2 pr-3 font-medium">{SPLIT_TABS.find((t) => t.by === by)?.label}</th>
            <th className="py-2 pr-3 text-right font-medium">Metered</th>
            <th className="py-2 pr-3 text-right font-medium">Share</th>
            <th className="py-2 pr-3 text-right font-medium">Tokens</th>
            <th className="py-2 pr-3 text-right font-medium">Subscription (not billed)</th>
            <th className="py-2 pr-3 text-right font-medium">Unpriced</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const related = [...(r.engines ?? []), ...(r.providers ?? [])].filter((x, i, a) => a.indexOf(x) === i);
            return (
              <tr key={r.key || "(none)"} className="border-t border-border/40" data-row={r.key}>
                <td className="py-2 pr-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={cn("truncate", !r.key && "text-muted-foreground")}>{r.label}</span>
                    <BillingBadge billing={r.billing} />
                  </div>
                  {related.length > 0 && <div className="truncate text-caption text-muted-foreground">{related.join(" · ")}</div>}
                  <div className="mt-1 h-1.5 w-full max-w-60 overflow-hidden rounded-pill bg-muted/50" aria-hidden>
                    <div className="h-full rounded-pill bg-chart-1" style={{ width: `${max > 0 ? (r.meteredUsd / max) * 100 : 0}%` }} />
                  </div>
                </td>
                <td className={cn("py-2 pr-3 text-right font-mono tabular-nums", r.billing !== "metered" && r.billing !== "mixed" && "text-muted-foreground")}>{rowAmount(r)}</td>
                <td className="py-2 pr-3 text-right tabular-nums text-muted-foreground">{r.share ? `${Math.round(r.share * 100)}%` : "—"}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{r.tokens ? tokensText(r.tokens) : "—"}</td>
                <td className="py-2 pr-3 text-right tabular-nums text-muted-foreground">
                  {r.subscriptionTokens ? `${tokensText(r.subscriptionTokens)} tok${r.subscriptionListUsd ? ` ≈ ${costUsd(r.subscriptionListUsd)}` : ""}` : "—"}
                </td>
                <td className={cn("py-2 pr-3 text-right tabular-nums", r.unpricedTokens ? "text-warning" : "text-muted-foreground")}>
                  {r.unpricedTokens ? `${tokensText(r.unpricedTokens)} tok` : "—"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Spend by engine, provider (who bills) and model: subscriptions as tokens on a plan, unpriced tokens apart — never "$0". */
function ProviderSplit({ range }: { range: CostRangeQuery }) {
  const [by, setBy] = useState<SplitBy>("engines");
  const { split, isLoading, error } = useCostsByProvider(range);
  const t = split?.totals;
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4 shadow-card" aria-label="Engines and providers" data-testid="costs-split">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2"><Layers className="h-4 w-4 text-muted-foreground" /><h2 className="text-h3 font-heading">Engines, providers and models</h2></div>
        <SegmentedControl size="sm" aria-label="Split by" value={by} onValueChange={setBy} className="flex-wrap">
          {SPLIT_TABS.map((s) => <ToggleGroupItem key={s.by} value={s.by} data-testid={`costs-split-${s.by}`}>{s.label}</ToggleGroupItem>)}
        </SegmentedControl>
      </div>
      <p className="text-caption text-muted-foreground">{SPLIT_TABS.find((s) => s.by === by)?.hint}</p>
      {t && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption" data-testid="costs-split-totals">
          <span><span className="text-muted-foreground">Metered </span><span className="font-mono tabular-nums">{costUsd(t.meteredUsd)}</span><span className="text-muted-foreground"> · {tokensText(t.tokens)} tok</span></span>
          {t.subscriptionEntries > 0 && (
            <span className="text-muted-foreground" title={BILLING_LABELS.subscription.hint}>
              Subscription {tokensText(t.subscriptionTokens)} tok{t.subscriptionListUsd ? ` ≈ ${costUsd(t.subscriptionListUsd)} list price` : ""} · not billed
            </span>
          )}
          {t.unpricedEntries > 0 && (
            <span className="text-warning" title={BILLING_LABELS.unpriced.hint}>Unpriced {tokensText(t.unpricedTokens)} tok · cost unknown</span>
          )}
        </div>
      )}
      {error ? <p className="text-caption text-destructive">{error.message}</p>
        : isLoading && !split ? <div className="flex justify-center py-6"><Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /></div>
          : split && (
            <>
              <SplitChart rows={split[by]} />
              <SplitTable rows={split[by]} by={by} />
            </>
          )}
    </section>
  );
}

function Breakdowns({ range }: { range: CostRangeQuery }) {
  const [by, setBy] = useState<CostDimension>("agent");
  const { breakdown, isLoading, error } = useCostBreakdown(by, range, 100);
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4 shadow-card" aria-label="Breakdowns">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-h3 font-heading">Where it goes</h2>
        <SegmentedControl size="sm" aria-label="Group by" value={by} onValueChange={setBy} className="flex-wrap">
          {BREAKDOWN_TABS.map((t) => <ToggleGroupItem key={t.by} value={t.by} data-testid={`costs-by-${t.by}`}>{t.label}</ToggleGroupItem>)}
        </SegmentedControl>
      </div>
      <p className="text-caption text-muted-foreground">{BREAKDOWN_TABS.find((t) => t.by === by)?.hint}</p>
      {error ? <p className="text-caption text-destructive">{error.message}</p>
        : isLoading && !breakdown ? <div className="flex justify-center py-6"><Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /></div>
          : <BreakdownTable rows={breakdown?.by === by ? breakdown.rows : []} by={by} />}
    </section>
  );
}

function Budgets() {
  const { budget, setMonthlyBudget, setMissionBudget, error } = useCostBudget();
  const [amount, setAmount] = useState("");
  const [thresholds, setThresholds] = useState("");
  const [saving, setSaving] = useState(false);
  const save = async () => {
    const usd = amount.trim() ? parseUsdInput(amount) : null;
    if (amount.trim() && usd === undefined) { toast.error("The budget is a positive number of USD"); return; }
    const list = thresholds.trim() ? thresholds.split(/[,\s]+/).filter(Boolean).map((t) => Number(t.replace("%", "")) / 100) : undefined;
    if (list?.some((t) => !(t > 0 && t <= 2))) { toast.error("Thresholds are percentages, e.g. 50, 80, 100"); return; }
    setSaving(true);
    try {
      await setMonthlyBudget({ monthlyBudgetUsd: usd ?? null, ...(list ? { thresholds: list } : {}) });
      toast.success(usd ? `Monthly budget ${costUsd(usd)}` : "Monthly budget cleared");
      setAmount("");
      setThresholds("");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const inst = budget?.instance;
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4 shadow-card" aria-label="Budgets" data-testid="costs-budgets">
      <div className="flex items-center gap-2"><Wallet className="h-4 w-4 text-muted-foreground" /><h2 className="text-h3 font-heading">Budgets</h2></div>
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {inst ? (
        <div className="space-y-1" data-testid="costs-monthly-budget">
          <div className="flex justify-between text-sm">
            <span>Monthly · {inst.period}</span>
            <span className={cn("tabular-nums", inst.over && "text-destructive")}>{costUsd(inst.spentUsd)} of {costUsd(inst.budgetUsd)} · {Math.round(inst.used * 100)}%</span>
          </div>
          <Progress value={Math.min(100, inst.used * 100)} className={cn(inst.over ? "[&>[data-slot=progress-indicator]]:bg-destructive" : inst.used >= (inst.thresholds[0] ?? 0.8) ? "[&>[data-slot=progress-indicator]]:bg-warning" : "")} />
          {inst.over && <p className="flex items-center gap-1 text-caption text-destructive"><AlertTriangle className="h-3 w-3" />Over budget</p>}
        </div>
      ) : <p className="text-caption text-muted-foreground">No monthly budget. Alerts fire at each threshold (event costs:budget-threshold); route them with a notification rule.</p>}
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1 text-caption text-muted-foreground">Monthly budget (USD)
          <Input className="h-8 w-32" inputMode="decimal" value={amount} placeholder={inst ? String(inst.budgetUsd) : "500"} onChange={(e) => setAmount(e.target.value)} aria-label="Monthly budget" />
        </label>
        <label className="space-y-1 text-caption text-muted-foreground">Thresholds (%)
          <Input className="h-8 w-32" value={thresholds} placeholder={(budget?.thresholds ?? [0.8, 1]).map((t) => Math.round(t * 100)).join(", ")} onChange={(e) => setThresholds(e.target.value)} aria-label="Thresholds" />
        </label>
        <Button size="sm" onClick={save} disabled={saving}>{amount.trim() || thresholds.trim() ? "Save" : inst ? "Clear" : "Save"}</Button>
      </div>
      {!!budget?.gateways?.length && (
        <div className="space-y-2 border-t border-border/40 pt-3" data-testid="costs-gateway-budgets">
          <p className="text-caption font-medium text-muted-foreground">Gateways with a budget <Link className="font-normal underline" to="/config?section=engines">Settings → Engines</Link></p>
          {budget.gateways.map((g) => (
            <div key={g.gateway} className="space-y-1" data-gateway={g.gateway}>
              <div className="flex justify-between gap-2 text-sm">
                <span className="truncate font-mono">{g.gateway}</span>
                <span className={cn("flex-none tabular-nums", g.percent >= 100 && "text-destructive")}>{costUsd(g.spentUsd)} of {costUsd(g.monthlyUsd)} · {Math.round(g.percent)}%</span>
              </div>
              <Progress value={Math.min(100, g.percent)} aria-label={`${g.gateway} budget used`}
                className={cn(g.percent >= 100 ? "[&>[data-slot=progress-indicator]]:bg-destructive" : g.reached.length ? "[&>[data-slot=progress-indicator]]:bg-warning" : "")} />
              {(g.reached.length > 0 || g.holdsNew) && (
                <p className={cn("flex items-center gap-1 text-caption", g.holdsNew ? "text-warning" : "text-muted-foreground")}>
                  {g.holdsNew && <AlertTriangle className="h-3 w-3" />}
                  {g.reached.length > 0 && `Reached ${g.reached.map((l) => `${l.atPercent}% (${l.action === "hold-new" ? "hold new runs" : "alert"})`).join(", ")}`}
                  {g.holdsNew && " · new runs held, running runs continue"}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
      {!!budget?.missions.length && (
        <div className="space-y-2 border-t border-border/40 pt-3">
          <p className="text-caption font-medium text-muted-foreground">Missions with a budget</p>
          {budget.missions.map((m) => (
            <div key={m.id} className="space-y-1" data-mission={m.id}>
              <div className="flex justify-between gap-2 text-sm">
                <Link className="truncate hover:underline" to={`/missions/${encodeURIComponent(m.id)}`}>{m.name}</Link>
                <span className={cn("flex-none tabular-nums", m.over && "text-destructive")}>{costUsd(m.spentUsd)} of {costUsd(m.budgetUsd)}</span>
              </div>
              <div className="flex items-center gap-2">
                <Progress value={Math.min(100, m.used * 100)} className={cn("flex-1", m.over ? "[&>[data-slot=progress-indicator]]:bg-destructive" : m.reached.length ? "[&>[data-slot=progress-indicator]]:bg-warning" : "")} />
                <Button variant="ghost" size="sm" className="h-6 px-2 text-caption" onClick={() => void setMissionBudget(m.id, null).then(() => toast.success("Budget cleared"), (e: Error) => toast.error(e.message))}>Clear</Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function ExternalCosts({ range }: { range: CostRangeQuery }) {
  const { list, report, remove, error } = useExternalCosts({ ...range, limit: 50 });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ source: "", amount: "", description: "" });
  const submit = async () => {
    const usd = parseUsdInput(form.amount);
    if (!form.source.trim() || usd === undefined) { toast.error("Give the service and an amount in USD"); return; }
    try {
      await report({ source: form.source, amountUsd: usd, ...(form.description.trim() ? { description: form.description.trim() } : {}) });
      toast.success("Cost recorded");
      setForm({ source: "", amount: "", description: "" });
      setOpen(false);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4 shadow-card" aria-label="External costs" data-testid="costs-external">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2"><Receipt className="h-4 w-4 text-muted-foreground" /><h2 className="text-h3 font-heading">External services</h2></div>
        <Button variant="outline" size="sm" onClick={() => setOpen((o) => !o)}><Plus className="h-3.5 w-3.5" />Report</Button>
      </div>
      <p className="text-caption text-muted-foreground">
        What agents (report_cost tool), scripts (POST /api/v1/costs/external) and people report: paid API calls, lookups, generated assets. Image generation is under Media.
      </p>
      {open && (
        <div className="flex flex-wrap items-end gap-2">
          <Input className="h-8 w-40" placeholder="google-places" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })} aria-label="Service" />
          <Input className="h-8 w-24" inputMode="decimal" placeholder="USD" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} aria-label="Amount" />
          <Input className="h-8 min-w-40 flex-1" placeholder="What it was for" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} aria-label="Description" />
          <Button size="sm" onClick={submit}>Record</Button>
        </div>
      )}
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {!list?.records.length ? <p className="py-3 text-center text-sm text-muted-foreground">Nothing reported in this period</p> : (
        <ul className="divide-y divide-border/40">
          {list.records.map((r) => (
            <li key={r.id} className="flex items-center gap-3 py-2 text-sm" data-cost={r.id}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2"><span className="font-medium">{r.source}</span>{r.estimated && <Badge variant="outline" className="text-micro">estimate</Badge>}</div>
                <div className="truncate text-caption text-muted-foreground">
                  {[new Date(r.at).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }), r.description, r.units !== undefined ? `${r.units} ${r.unit ?? "units"}` : "", r.agent, r.reportedBy].filter(Boolean).join(" · ")}
                </div>
              </div>
              <span className="font-mono tabular-nums">{costUsd(r.amountUsd)}</span>
              <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Remove ${r.id}`} onClick={() => void remove(r.id).catch((e: Error) => toast.error(e.message))}><Trash2 className="h-3.5 w-3.5" /></Button>
            </li>
          ))}
        </ul>
      )}
      {list && list.total > list.records.length && <p className="text-caption text-muted-foreground">{list.total} in all · {costUsd(list.totalUsd)}</p>}
    </section>
  );
}

function Computers({ summary }: { summary: CostSummary }) {
  const { updateSettings, settings } = useCostBudget();
  const [edit, setEdit] = useState<Record<string, string>>({});
  if (!summary.computers.length) return null;
  const saveRate = async (id: string) => {
    const raw = edit[id]?.trim() ?? "";
    const usd = raw ? parseUsdInput(raw, { allowZero: true }) : null;
    if (raw && usd === undefined) { toast.error("An hourly rate in USD"); return; }
    const next = { ...(settings?.settings.computerHourlyUsd ?? {}) };
    if (usd === null || usd === undefined) delete next[id]; else next[id] = usd;
    try {
      await updateSettings({ computerHourlyUsd: Object.keys(next).length ? next : null });
      toast.success("Rate saved");
      setEdit((e) => ({ ...e, [id]: "" }));
    } catch (e) { toast.error((e as Error).message); }
  };
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4 shadow-card" aria-label="Computers" data-testid="costs-computers">
      <div className="flex items-center gap-2"><Cpu className="h-4 w-4 text-muted-foreground" /><h2 className="text-h3 font-heading">Computers (estimate)</h2></div>
      <p className="text-caption text-muted-foreground">Running hours × an hourly rate: the provider defaults are estimates from public prices (disk, snapshots and plan fees not counted). Set a computer's real rate below.</p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="text-left text-caption text-muted-foreground">
            <th className="py-2 pr-3 font-medium">Computer</th><th className="py-2 pr-3 text-right font-medium">Hours</th><th className="py-2 pr-3 text-right font-medium">Rate</th>
            <th className="py-2 pr-3 text-right font-medium">Estimate</th><th className="py-2 pr-3 text-right font-medium">Since created</th><th className="py-2 font-medium">Own rate (USD/h)</th>
          </tr></thead>
          <tbody>
            {summary.computers.map((c) => (
              <tr key={c.id} className="border-t border-border/40" data-computer={c.id}>
                <td className="py-2 pr-3"><Link className="hover:underline" to={`/computers/${encodeURIComponent(c.id)}`}>{c.name}</Link> <span className="text-caption text-muted-foreground">{c.kind}{c.partial ? " · partial" : ""}</span></td>
                <td className="py-2 pr-3 text-right tabular-nums">{c.hours}</td>
                <td className="py-2 pr-3 text-right tabular-nums text-muted-foreground">{costUsd(c.ratePerHourUsd)}/h · {c.rateSource}</td>
                <td className="py-2 pr-3 text-right font-mono tabular-nums">≈ {costUsd(c.usd)}</td>
                <td className="py-2 pr-3 text-right tabular-nums text-muted-foreground">{c.lifetimeHours} h ≈ {costUsd(c.lifetimeUsd)}</td>
                <td className="py-2">
                  <div className="flex items-center gap-1">
                    <Input className="h-7 w-20" inputMode="decimal" placeholder={settings?.settings.computerHourlyUsd?.[c.id]?.toString() ?? "—"} value={edit[c.id] ?? ""} onChange={(e) => setEdit({ ...edit, [c.id]: e.target.value })} aria-label={`Hourly rate of ${c.name}`} />
                    <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => void saveRate(c.id)}>Set</Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function CostsPage() {
  const [params, setParams] = useSearchParams();
  const choice = (params.get("range") as RangeChoice | null) ?? "30d";
  const range: CostRangeQuery = useMemo(() => (choice === "custom"
    ? { range: "custom", ...(params.get("from") ? { from: params.get("from")! } : {}), ...(params.get("to") ? { to: params.get("to")! } : {}) }
    : { range: choice }), [choice, params]);
  const customReady = choice !== "custom" || !!range.from;
  const { summary, isLoading, error } = useCostSummary(customReady ? range : { range: "30d" });
  const setRange = (next: RangeChoice) => {
    const p = new URLSearchParams(params);
    p.set("range", next);
    if (next !== "custom") { p.delete("from"); p.delete("to"); }
    setParams(p, { replace: true });
  };
  const setDay = (k: "from" | "to", v: string) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v); else p.delete(k);
    setParams(p, { replace: true });
  };
  const t = summary?.totals;
  return (
    <PageScroll className="gap-4 p-4 sm:p-6" data-testid="costs-page">
      <PageHeader title="Costs" icon={Coins} description="Where the money goes: task runs, chats, media and external services, with subscriptions and compute estimates kept apart." />
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl size="sm" aria-label="Period" value={choice} onValueChange={setRange}>
          {(["today", "7d", "30d", "month", "custom"] as RangeChoice[]).map((r) => <ToggleGroupItem key={r} value={r} data-testid={`costs-range-${r}`}>{periodLabel(r)}</ToggleGroupItem>)}
        </SegmentedControl>
        {choice === "custom" && (
          <>
            <Input type="date" className="h-8 w-40" value={range.from ?? ""} onChange={(e) => setDay("from", e.target.value)} aria-label="From" />
            <Input type="date" className="h-8 w-40" value={range.to ?? ""} onChange={(e) => setDay("to", e.target.value)} aria-label="To" />
          </>
        )}
      </div>
      {error && <p className="text-sm text-destructive">{error.message}</p>}
      {isLoading && !summary ? <div className="flex justify-center py-12"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div> : summary && t && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Tile icon={Coins} label="Metered spend" value={costUsd(t.meteredUsd)} testId="costs-metered"
              sub={`runs ${costUsd(t.runsUsd)} · chats ${costUsd(t.chatUsd)} · media ${costUsd(t.mediaUsd)} · external ${costUsd(t.externalUsd)}${t.unpriced?.entries ? ` · ${tokensText(t.unpriced.tokens)} tok unpriced` : ""}`} />
            <Tile icon={Receipt} label="External services" value={costUsd(t.externalUsd + t.mediaUsd)} sub="Reported costs and image generation" />
            <Tile icon={Wallet} label="Subscriptions (not billed)" value={`≈ ${costUsd(t.subscription.listUsd)}`} muted testId="costs-subscription"
              sub={`${t.subscription.tokens.toLocaleString()} tokens on personal plans · estimated list price, not in the spend`} />
            <Tile icon={Cpu} label="Compute (estimate)" value={`≈ ${costUsd(t.computeEstimateUsd)}`} muted testId="costs-compute"
              sub={summary.computers.length ? `${summary.computers.length} computer(s) · uptime × rate, not in the spend` : "No remote computers"} />
          </div>
          {/* external agents' workers: what their runs actually cost and the pay-as-you-go equivalent (both in the tiles above, by billing) */}
          {t.externalWorkers && t.externalWorkers.entries > 0 && (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="costs-external-workers">
              <Tile icon={UserRoundCog} label="External workers · actual cost" value={costUsd(t.externalWorkers.actualUsd)} testId="costs-external-actual"
                sub={`${t.externalWorkers.entries} run(s) by outside workers · ${tokensText(t.externalWorkers.tokens)} tok · as reported (0 on a subscription)`} />
              <Tile icon={UserRoundCog} label="External workers · pay-as-you-go equivalent" value={`≈ ${costUsd(t.externalWorkers.equivalentUsd)}`} muted testId="costs-external-equivalent"
                sub="What the same work would cost at API prices (reported by the worker, else the model's list price)" />
            </div>
          )}
          {summary.notes.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-caption text-muted-foreground" data-testid="costs-notes">{summary.notes.map((n) => <li key={n}>{n}</li>)}</ul>
          )}
          <Trend summary={summary} />
          <ProviderSplit range={customReady ? range : { range: "30d" }} />
          <div className="grid gap-4 xl:grid-cols-3">
            <div className="space-y-4 xl:col-span-2">
              <Breakdowns range={customReady ? range : { range: "30d" }} />
              <ExternalCosts range={customReady ? range : { range: "30d" }} />
            </div>
            <div className="space-y-4">
              <Budgets />
            </div>
          </div>
          <Computers summary={summary} />
        </>
      )}
    </PageScroll>
  );
}

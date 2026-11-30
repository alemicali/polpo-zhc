/**
 * The cost service (docs/costs.md): it collects what the instance already records — task runs,
 * token-usage records, the media log, harness chat sessions, computers' uptime — plus the external
 * costs reported to it, and answers "where is the money going" with the pure aggregation of
 * @polpo-ai/core/costs. It records nothing but external costs and which budget alerts were sent.
 *
 * Budgets: the instance's monthly budget (settings.costs.monthlyBudgetUsd, metered spend this
 * month) and the missions' (Mission.budgetUsd, what their tasks spent: the same number the
 * orchestrator pauses a mission on). Each threshold (settings.costs.thresholds, default 80% and
 * 100%) emits `costs:budget-threshold` once per budget and period, which notification rules route.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  breakdownCosts, budgetStatus, computerCostEstimates, ephemeralComputeEstimates, costsByProvider, DEFAULT_BUDGET_THRESHOLDS, enrichCostEntries, externalCostEntries,
  harnessChatCostEntries, inRange, mediaCostEntries, missionSpentUsd, monthKey, newThresholds, resolveCostRange, runCostEntries,
  summarizeCosts, tasksOfMission, usageCostEntries, gatewayBudgetStatus,
  type GatewayBudgetStatus, type ModelGateway,
  type BudgetStatus, type ComputerCostEstimate, type CostBreakdownRow, type CostComputerInput, type CostComputerRuntimeInput, type CostDimension,
  type CostEntry, type CostHarnessSessionInput, type CostProviderBreakdown, type CostMediaInput, type CostMissionInput, type CostRange, type CostSettings, type CostSummary,
  type CostTaskInput, type CostUsageInput, type ExternalCostInput, type ExternalCostRecord, type ListPriceOf,
} from "@polpo-ai/core";
import { FileExternalCostStore } from "./external-store.js";

export interface CostServiceDeps {
  polpoDir: () => string;
  tasks: () => Promise<CostTaskInput[]>;
  missions: () => Promise<CostMissionInput[]>;
  /** Every token-usage record (oldest first). */
  usage: () => Promise<CostUsageInput[]>;
  /** Every media log entry. */
  media: () => CostMediaInput[];
  harnessSessions: () => CostHarnessSessionInput[];
  computers: () => CostComputerInput[];
  computerRuntimes: () => Record<string, CostComputerRuntimeInput | undefined>;
  settings: () => CostSettings | undefined;
  /** Model list prices for subscription estimates. */
  listPrice?: () => Promise<ListPriceOf | undefined>;
  /** Harness cost per task id from usage records (tasks whose older runs were dropped). */
  harnessUsage?: (records: CostUsageInput[], taskIds: string[]) => Record<string, { usd: number; tokens: number }>;
  emit?: (event: "costs:budget-threshold" | "costs:gateway-budget" | "costs:reported", payload: Record<string, unknown>) => void;
  /** The model gateways (settings + derived): the ones with a budget are checked (docs/engine-profiles.md). */
  gateways?: () => Promise<ModelGateway[]>;
  now?: () => number;
}

export type RangeInput = { range?: string; from?: string; to?: string };

export interface MissionBudgetView {
  id: string;
  name: string;
  status?: string;
  budgetUsd: number;
  spentUsd: number;
  used: number;
  reached: number[];
  over: boolean;
}

export interface CostBudgetView {
  /** The instance's monthly budget against this month's metered spend (absent: none set). */
  instance?: BudgetStatus;
  thresholds: number[];
  /** Missions with a budget, the most used first. */
  missions: MissionBudgetView[];
  /** Model gateways with a monthly budget (levels: alert / hold-new), the most used first. */
  gateways: GatewayBudgetStatus[];
}

export interface ExternalCostQuery extends RangeInput {
  source?: string;
  missionId?: string;
  taskId?: string;
  agent?: string;
  limit?: number;
}

interface AlertState {
  version: 1;
  /** month (YYYY-MM) → thresholds alerted. */
  instance: Record<string, number[]>;
  /** mission id → the budget the alerts were for, and the thresholds alerted. */
  missions: Record<string, { budgetUsd: number; alerted: number[] }>;
  /** month (YYYY-MM) → gateway id → levels (atPercent) alerted. */
  gateways?: Record<string, Record<string, number[]>>;
}

const CACHE_MS = 5_000;

export class CostService {
  readonly external: FileExternalCostStore;
  private cache: { at: number; entries: CostEntry[]; tasks: CostTaskInput[]; missions: CostMissionInput[] } | undefined;

  constructor(private readonly deps: CostServiceDeps) {
    this.external = new FileExternalCostStore(deps.polpoDir);
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Forget the collected entries (a report, a change). */
  invalidate(): void { this.cache = undefined; }

  /** Every priced entry, enriched with its task, mission, playbook, group and phase (cached a few seconds). */
  async collect(): Promise<{ entries: CostEntry[]; tasks: CostTaskInput[]; missions: CostMissionInput[] }> {
    const now = this.now();
    if (this.cache && now - this.cache.at < CACHE_MS) return this.cache;
    const [tasks, missions, usage, listPrice] = await Promise.all([
      this.deps.tasks().catch(() => [] as CostTaskInput[]),
      this.deps.missions().catch(() => [] as CostMissionInput[]),
      this.deps.usage().catch(() => [] as CostUsageInput[]),
      this.deps.listPrice?.().catch(() => undefined),
    ]);
    const settings = this.deps.settings();
    const inputShare = settings?.subscriptionInputShare;
    const opts = { ...(listPrice ? { listPrice } : {}), ...(inputShare !== undefined ? { inputShare } : {}) };
    const harnessUsage = this.deps.harnessUsage?.(usage, tasks.filter((t) => (t.runs?.length ?? 0) >= 20).map((t) => t.id));
    const usageEntries = usageCostEntries(usage, opts);
    // chat sessions a token-usage record already priced (their harness session would count twice)
    const priced = new Set(usage.filter((r) => (r.cost ?? 0) > 0 && r.sessionId).map((r) => r.sessionId!));
    const raw: CostEntry[] = [
      ...runCostEntries(tasks, { ...opts, ...(harnessUsage ? { harnessUsage } : {}) }),
      ...usageEntries,
      ...mediaCostEntries(safe(() => this.deps.media(), [])),
      ...harnessChatCostEntries(safe(() => this.deps.harnessSessions(), []), priced),
      ...externalCostEntries(this.external.list()),
    ];
    const entries = enrichCostEntries(raw, tasks, missions);
    this.cache = { at: now, entries, tasks, missions };
    return this.cache;
  }

  range(input: RangeInput): CostRange {
    return resolveCostRange(input, this.now());
  }

  /**
   * The compute estimates of the remote computers in a period, and of the ephemeral machines (one
   * row per provider, from the runs' compute time: the tasks of the last collect()).
   */
  computers(range: CostRange): ComputerCostEstimate[] {
    const computers = computerCostEstimates(safe(() => this.deps.computers(), []), safe(() => this.deps.computerRuntimes(), {}), range, this.deps.settings(), this.now());
    const ephemeral = ephemeralComputeEstimates(this.cache?.tasks ?? [], range, this.deps.settings());
    return ephemeral.length ? [...computers, ...ephemeral].sort((a, b) => b.usd - a.usd || b.lifetimeUsd - a.lifetimeUsd) : computers;
  }

  /** This month's metered spend (what the monthly budget is checked against). */
  private monthSpent(entries: CostEntry[]): number {
    const month = resolveCostRange({ range: "month" }, this.now());
    return entries.filter((e) => e.billing === "metered" && inRange(e.at, month)).reduce((s, e) => s + e.usd, 0);
  }

  /** This month's metered spend per gateway (runs through it). */
  async gatewaySpend(): Promise<Record<string, number>> {
    const { entries } = await this.collect();
    const month = resolveCostRange({ range: "month" }, this.now());
    const out: Record<string, number> = {};
    for (const e of entries) {
      if (!e.gateway || e.billing !== "metered" || !inRange(e.at, month)) continue;
      out[e.gateway] = (out[e.gateway] ?? 0) + e.usd;
    }
    return out;
  }

  /** A gateway's monthly budget at this month's spend (undefined without a budget). */
  async gatewayBudget(g: ModelGateway): Promise<GatewayBudgetStatus | undefined> {
    if (!g.budget) return undefined;
    return gatewayBudgetStatus(g, Math.round(((await this.gatewaySpend())[g.id] ?? 0) * 1e6) / 1e6);
  }

  private async gatewayBudgets(): Promise<GatewayBudgetStatus[]> {
    const gateways = (await this.deps.gateways?.().catch(() => [] as ModelGateway[])) ?? [];
    const withBudget = gateways.filter((g) => g.budget);
    if (!withBudget.length) return [];
    const spend = await this.gatewaySpend();
    return withBudget.map((g) => gatewayBudgetStatus(g, Math.round((spend[g.id] ?? 0) * 1e6) / 1e6)!).sort((a, b) => b.percent - a.percent);
  }

  async summary(input: RangeInput): Promise<CostSummary> {
    const range = this.range(input);
    const { entries } = await this.collect();
    const notes: string[] = [];
    const media = safe(() => this.deps.media(), []);
    const oldestMedia = media.reduce<string | undefined>((min, e) => (!min || e.at < min ? e.at : min), undefined);
    if (oldestMedia && Date.parse(oldestMedia) > range.from && media.length >= 50) notes.push("Image costs come from the media log, which keeps its latest requests only (settings.media retention).");
    return summarizeCosts(entries, range, {
      computers: this.computers(range), monthSpentUsd: this.monthSpent(entries), settings: this.deps.settings() ?? {}, now: this.now(), notes,
    });
  }

  async breakdown(input: RangeInput, by: CostDimension, limit?: number): Promise<{ range: CostRange; rows: CostBreakdownRow[] }> {
    const range = this.range(input);
    const { entries, missions } = await this.collect();
    const rows = breakdownCosts(entries.filter((e) => inRange(e.at, range)), by, {
      ...(limit ? { limit } : {}), missions, ...(by === "computer" ? { computers: this.computers(range) } : {}),
    });
    return { range, rows };
  }

  /** A period's spend by engine, provider (who bills) and model, subscriptions and unpriced tokens apart. */
  async byProvider(input: RangeInput, limit?: number): Promise<{ range: CostRange } & CostProviderBreakdown> {
    const range = this.range(input);
    const { entries } = await this.collect();
    return { range, ...costsByProvider(entries.filter((e) => inRange(e.at, range)), limit ? { limit } : {}) };
  }

  /** External costs of a period, newest first, filtered. */
  listExternal(q: ExternalCostQuery): { records: ExternalCostRecord[]; total: number; totalUsd: number } {
    const range = q.range || q.from ? this.range(q) : undefined;
    const all = this.external.list().filter((r) => (!range || inRange(r.at, range))
      && (!q.source || r.source === q.source) && (!q.missionId || r.missionId === q.missionId)
      && (!q.taskId || r.taskId === q.taskId) && (!q.agent || r.agent === q.agent)).reverse();
    const totalUsd = Math.round(all.reduce((s, r) => s + r.amountUsd, 0) * 1e6) / 1e6;
    return { records: all.slice(0, Math.max(1, Math.min(q.limit ?? 100, 500))), total: all.length, totalUsd };
  }

  /** Record an external cost; throws an Error with `problems` when the report is invalid. */
  report(input: ExternalCostInput, reportedBy?: string): ExternalCostRecord {
    const record = this.external.add(input, reportedBy, new Date(this.now()));
    this.invalidate();
    this.deps.emit?.("costs:reported", {
      id: record.id, source: record.source, amountUsd: record.amountUsd,
      ...(record.estimated ? { estimated: true } : {}), ...(record.taskId ? { taskId: record.taskId } : {}),
      ...(record.missionId ? { missionId: record.missionId } : {}), ...(record.agent ? { agent: record.agent } : {}),
      ...(record.reportedBy ? { reportedBy: record.reportedBy } : {}),
    });
    void this.checkBudgets().catch(() => undefined);
    return record;
  }

  removeExternal(id: string): boolean {
    const ok = this.external.remove(id);
    if (ok) this.invalidate();
    return ok;
  }

  /** The instance's monthly budget and every mission budget, against what was spent. */
  async budget(): Promise<CostBudgetView> {
    const settings = this.deps.settings();
    const thresholds = settings?.thresholds ?? [...DEFAULT_BUDGET_THRESHOLDS];
    const { entries, tasks, missions } = await this.collect();
    const instance = settings?.monthlyBudgetUsd ? budgetStatus(this.monthSpent(entries), settings.monthlyBudgetUsd, thresholds, monthKey(this.now())) : undefined;
    const withBudget = missions.filter((m) => typeof m.budgetUsd === "number" && m.budgetUsd > 0);
    const views: MissionBudgetView[] = withBudget.map((m) => {
      // the same spend the orchestrator pauses a mission on (its tasks' recorded runs)
      const spent = missionSpentUsd(tasksOfMission(m, tasks) as Parameters<typeof missionSpentUsd>[0]);
      const s = budgetStatus(spent, m.budgetUsd!, thresholds);
      return { id: m.id, name: m.name, ...(m.status ? { status: m.status } : {}), budgetUsd: m.budgetUsd!, spentUsd: s.spentUsd, used: s.used, reached: s.reached, over: s.over };
    }).sort((a, b) => b.used - a.used);
    return { ...(instance ? { instance } : {}), thresholds, missions: views, gateways: await this.gatewayBudgets() };
  }

  private stateFile(): string { return join(this.deps.polpoDir(), "costs", "alerts.json"); }

  private readState(): AlertState {
    try {
      const s = JSON.parse(readFileSync(this.stateFile(), "utf-8")) as AlertState;
      if (s && s.version === 1) return { version: 1, instance: s.instance ?? {}, missions: s.missions ?? {}, gateways: s.gateways ?? {} };
    } catch { /* none yet */ }
    return { version: 1, instance: {}, missions: {} };
  }

  private writeState(s: AlertState): void {
    const file = this.stateFile();
    mkdirSync(join(file, ".."), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, file);
  }

  /**
   * Emit `costs:budget-threshold` for every threshold a budget reached since the last check (once
   * per threshold: per month for the instance, per budget value for a mission). Returns what fired.
   */
  async checkBudgets(): Promise<Array<Record<string, unknown>>> {
    const view = await this.budget();
    const state = this.readState();
    const fired: Array<Record<string, unknown>> = [];
    let changed = false;
    if (view.instance) {
      const month = view.instance.period!;
      const fresh = newThresholds(view.instance.reached, state.instance[month]);
      if (fresh.length) {
        state.instance[month] = [...(state.instance[month] ?? []), ...fresh];
        changed = true;
        // the highest reached is the news; the lower ones are marked so they never fire late
        const t = fresh[fresh.length - 1]!;
        fired.push({ scope: "instance", threshold: t, spentUsd: view.instance.spentUsd, budgetUsd: view.instance.budgetUsd, used: view.instance.used, period: month });
      }
    }
    for (const m of view.missions) {
      const prev = state.missions[m.id];
      const alerted = prev && prev.budgetUsd === m.budgetUsd ? prev.alerted : [];
      const fresh = newThresholds(m.reached, alerted);
      if (!prev || prev.budgetUsd !== m.budgetUsd || fresh.length) {
        state.missions[m.id] = { budgetUsd: m.budgetUsd, alerted: [...alerted, ...fresh] };
        changed = true;
      }
      if (fresh.length) {
        fired.push({ scope: "mission", threshold: fresh[fresh.length - 1]!, spentUsd: m.spentUsd, budgetUsd: m.budgetUsd, used: m.used, missionId: m.id, name: m.name });
      }
    }
    // gateway budgets: each level once per gateway and month (the highest new one is the news)
    const gatewayFired: Array<Record<string, unknown>> = [];
    const month = monthKey(this.now());
    for (const g of view.gateways) {
      const alerted = state.gateways?.[month]?.[g.gateway] ?? [];
      const fresh = g.reached.filter((l) => !alerted.includes(l.atPercent));
      if (!fresh.length) continue;
      state.gateways ??= {};
      state.gateways[month] = { ...(state.gateways[month] ?? {}), [g.gateway]: [...alerted, ...fresh.map((l) => l.atPercent)] };
      changed = true;
      const top = fresh[fresh.length - 1]!;
      const gw = ((await this.deps.gateways?.().catch(() => [] as ModelGateway[])) ?? []).find((x) => x.id === g.gateway);
      gatewayFired.push({
        gateway: g.gateway, ...(gw?.label ? { label: gw.label } : {}), atPercent: top.atPercent,
        action: fresh.some((l) => l.action === "hold-new") ? "hold-new" : top.action,
        spentUsd: g.spentUsd, monthlyUsd: g.monthlyUsd, percent: g.percent, period: month,
      });
    }
    // older months: forget them
    for (const m of Object.keys(state.gateways ?? {})) if (m !== month) { delete state.gateways![m]; changed = true; }
    // missions without a budget any more: forget them
    const live = new Set(view.missions.map((m) => m.id));
    for (const id of Object.keys(state.missions)) if (!live.has(id)) { delete state.missions[id]; changed = true; }
    if (changed || !existsSync(this.stateFile())) this.writeState(state);
    for (const f of fired) this.deps.emit?.("costs:budget-threshold", f);
    for (const f of gatewayFired) this.deps.emit?.("costs:gateway-budget", f);
    return [...fired, ...gatewayFired];
  }
}

function safe<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

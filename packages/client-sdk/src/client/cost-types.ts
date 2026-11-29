/**
 * Costs (GET /costs/*): where the money goes — metered spend of a period (task runs, chats, media,
 * external costs) with its daily trend and breakdowns, subscription runs apart (an estimated
 * list-price equivalent, not billed), compute estimates per remote computer, budgets.
 * Mirrors @polpo-ai/core/costs (this SDK has no dependencies).
 */

export type CostRangePreset = "today" | "7d" | "30d" | "month" | "custom";
export type CostDimension = "agent" | "mission" | "group" | "playbook" | "phase" | "engine" | "model" | "computer" | "kind" | "source" | "task" | "day";

/** A period: a preset, or custom from..to (local days, YYYY-MM-DD, `to` included). */
export interface CostRangeQuery {
  range?: CostRangePreset;
  from?: string;
  to?: string;
}

export interface CostTotals {
  meteredUsd: number;
  runsUsd: number;
  chatUsd: number;
  mediaUsd: number;
  externalUsd: number;
  /** The part of meteredUsd that is itself an estimate. */
  estimatedUsd: number;
  tokens: number;
  /** Personal plans: tokens and an estimated list-price equivalent (not billed, not in meteredUsd). */
  subscription: { tokens: number; listUsd: number; entries: number };
  /** Compute estimate (uptime × rate), not in meteredUsd. */
  computeEstimateUsd: number;
  entries: number;
}

export interface CostDay {
  date: string;
  meteredUsd: number;
  runsUsd: number;
  chatUsd: number;
  mediaUsd: number;
  externalUsd: number;
  computeUsd: number;
  subscriptionListUsd: number;
  tokens: number;
}

export interface CostBreakdownRow {
  key: string;
  label: string;
  meteredUsd: number;
  runsUsd: number;
  chatUsd: number;
  mediaUsd: number;
  externalUsd: number;
  tokens: number;
  subscriptionTokens: number;
  subscriptionListUsd: number;
  entries: number;
  /** Share of the period's metered spend, 0..1. */
  share: number;
  /** group / playbook: how many missions and the spend per mission (cost per outcome). */
  missions?: number;
  perMissionUsd?: number;
  /** computer: its compute estimate. */
  computeEstimateUsd?: number;
  budgetUsd?: number;
  status?: string;
}

export interface ComputerCostEstimate {
  id: string;
  name: string;
  kind: string;
  hours: number;
  ratePerHourUsd: number;
  rateSource: "computer" | "settings" | "default";
  cpus?: number;
  memoryGb?: number;
  usd: number;
  lifetimeHours: number;
  lifetimeUsd: number;
  partial: boolean;
  status: string;
  byDay: Record<string, number>;
}

export interface BudgetStatus {
  budgetUsd: number;
  spentUsd: number;
  used: number;
  remainingUsd: number;
  thresholds: number[];
  reached: number[];
  over: boolean;
  period?: string;
}

export interface CostSummary {
  currency: "USD";
  range: CostRangePreset;
  from: string;
  to: string;
  totals: CostTotals;
  daily: CostDay[];
  top: { agents: CostBreakdownRow[]; missions: CostBreakdownRow[]; sources: CostBreakdownRow[] };
  computers: ComputerCostEstimate[];
  budget?: BudgetStatus;
  notes: string[];
}

export interface CostBreakdown {
  by: CostDimension;
  from: string;
  to: string;
  rows: CostBreakdownRow[];
}

export interface ExternalCost {
  id: string;
  at: string;
  source: string;
  description?: string;
  amountUsd: number;
  units?: number;
  unit?: string;
  estimated?: boolean;
  category?: string;
  taskId?: string;
  missionId?: string;
  agent?: string;
  reportedBy?: string;
}

export interface ExternalCostReport {
  /** The service, a slug: google-places, serpapi, twilio… */
  source: string;
  amountUsd?: number;
  units?: number;
  unit?: string;
  unitCostUsd?: number;
  description?: string;
  estimated?: boolean;
  category?: string;
  taskId?: string;
  missionId?: string;
  agent?: string;
  at?: string;
}

export interface ExternalCostList {
  records: ExternalCost[];
  total: number;
  totalUsd: number;
}

export interface ExternalCostQuery extends CostRangeQuery {
  source?: string;
  missionId?: string;
  taskId?: string;
  agent?: string;
  limit?: number;
}

export interface MissionBudget {
  id: string;
  name: string;
  status?: string;
  budgetUsd: number;
  spentUsd: number;
  used: number;
  reached: number[];
  over: boolean;
}

export interface CostBudget {
  instance?: BudgetStatus;
  thresholds: number[];
  missions: MissionBudget[];
}

export interface ComputeRate {
  hourlyUsd?: number;
  cpuHourUsd?: number;
  memoryGbHourUsd?: number;
  defaultCpus?: number;
  defaultMemoryGb?: number;
}

export interface CostSettings {
  monthlyBudgetUsd?: number;
  thresholds?: number[];
  computeRates?: { daytona?: ComputeRate; e2b?: ComputeRate };
  computerHourlyUsd?: Record<string, number>;
  subscriptionInputShare?: number;
}

export interface CostSettingsView {
  settings: CostSettings;
  defaults: { thresholds: number[]; computeRates: Record<string, ComputeRate>; subscriptionInputShare: number };
}

/** A change of settings.costs: null clears a field. */
export type CostSettingsUpdate = { [K in keyof CostSettings]?: CostSettings[K] | null };

/** costs:budget-threshold — a budget reached an alert threshold. */
export interface CostBudgetThresholdEvent {
  scope: "instance" | "mission";
  threshold: number;
  spentUsd: number;
  budgetUsd: number;
  used: number;
  period?: string;
  missionId?: string;
  name?: string;
}

/** costs:reported — an external cost was reported. */
export interface CostReportedEvent {
  id: string;
  source: string;
  amountUsd: number;
  estimated?: boolean;
  taskId?: string;
  missionId?: string;
  agent?: string;
  reportedBy?: string;
}

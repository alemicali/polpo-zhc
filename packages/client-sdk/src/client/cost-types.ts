/**
 * Costs (GET /costs/*): where the money goes — metered spend of a period (task runs, chats, media,
 * external costs) with its daily trend and breakdowns, subscription runs apart (an estimated
 * list-price equivalent, not billed), compute estimates per remote computer, budgets.
 * Mirrors @polpo-ai/core/costs (this SDK has no dependencies).
 */

export type CostRangePreset = "today" | "7d" | "30d" | "month" | "custom";
export type CostDimension = "agent" | "mission" | "group" | "playbook" | "phase" | "engine" | "provider" | "model" | "computer" | "kind" | "source" | "task" | "day" | "profile" | "gateway";

/** How a breakdown row is billed: metered (priced), subscription (a personal plan: not billed per call), unpriced (tokens without a price), or mixed. */
export type CostRowBilling = "metered" | "subscription" | "unpriced" | "mixed";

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
  /** Metered entries without a known price (in tokens and entries, $0 in the spend): their cost is unknown. */
  unpriced: { tokens: number; entries: number };
  /** Compute estimate (uptime × rate), not in meteredUsd. */
  computeEstimateUsd: number;
  entries: number;
  /** Runs of external agents' workers (in the totals above): what they actually cost and their pay-as-you-go equivalent. */
  externalWorkers?: { actualUsd: number; equivalentUsd: number; tokens: number; entries: number };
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
  subscriptionEntries: number;
  /** Metered tokens without a known price (part of `tokens`): their cost is unknown, not $0. */
  unpricedTokens: number;
  unpricedEntries: number;
  entries: number;
  billing: CostRowBilling;
  /** Share of the period's metered spend, 0..1. */
  share: number;
  /** by-provider: the engines (labels) a provider's or a model's spend ran on. */
  engines?: string[];
  /** by-provider: the providers (labels) that billed an engine's or a model's spend. */
  providers?: string[];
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
  top: { agents: CostBreakdownRow[]; missions: CostBreakdownRow[]; sources: CostBreakdownRow[]; engines?: CostBreakdownRow[]; providers?: CostBreakdownRow[] };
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

export interface CostProviderTotals {
  meteredUsd: number;
  /** Metered tokens (unpriced included). */
  tokens: number;
  subscriptionTokens: number;
  /** Estimated list-price equivalent of the subscription tokens (not billed). */
  subscriptionListUsd: number;
  subscriptionEntries: number;
  unpricedTokens: number;
  unpricedEntries: number;
  entries: number;
}

/** GET /costs/by-provider: the spend by engine, provider (who bills) and model. */
export interface CostProviderBreakdown {
  from: string;
  to: string;
  totals: CostProviderTotals;
  engines: CostBreakdownRow[];
  providers: CostBreakdownRow[];
  models: CostBreakdownRow[];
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
  /** Model gateways with a monthly budget (levels: alert / hold-new), the most used first. */
  gateways?: import("./engine-types.js").GatewayBudgetStatus[];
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

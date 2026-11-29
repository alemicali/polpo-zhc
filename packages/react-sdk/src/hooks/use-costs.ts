import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type {
  CostBreakdown, CostBudget, CostDimension, CostProviderBreakdown, CostRangeQuery, CostSettingsUpdate, CostSettingsView, CostSummary,
  ExternalCost, ExternalCostList, ExternalCostQuery, ExternalCostReport,
} from "@polpo-ai/sdk";

/** Live: spend lands (a run ended, a chat turn, an image, a report) or a budget alert fired. */
const COST_EVENTS = ["agent:finished", "token-usage:recorded", "media:generated", "costs:reported", "costs:budget-threshold", "mission:updated", "config:reloaded"];
/** Refetch at most this often on events (spend lands in bursts). */
const EVENT_THROTTLE_MS = 5_000;

/** Refetch when a cost event arrives, throttled. */
function useCostEventRefetch(refetch: () => Promise<void>): void {
  const { events } = useEvents(COST_EVENTS, 1);
  const last = events.at(-1);
  const handled = useRef(last?.id);
  const lastRun = useRef(0);
  useEffect(() => {
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    const wait = Math.max(0, EVENT_THROTTLE_MS - (Date.now() - lastRun.current));
    const t = setTimeout(() => { lastRun.current = Date.now(); void refetch(); }, wait);
    return () => clearTimeout(t);
  }, [last, refetch]);
}

const rangeKey = (r: CostRangeQuery) => `${r.range ?? ""}|${r.from ?? ""}|${r.to ?? ""}`;

export interface UseCostSummaryReturn {
  summary: CostSummary | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

/** A period's spend (totals, daily trend, top rows, subscriptions and compute estimates apart, the monthly budget), live. */
export function useCostSummary(range: CostRangeQuery = {}): UseCostSummaryReturn {
  const { client } = usePolpoContext();
  const [summary, setSummary] = useState<CostSummary | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const key = rangeKey(range);
  const refetch = useCallback(async () => {
    try {
      setSummary(await client.getCostSummary(range));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the range by value
  }, [client, key]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useCostEventRefetch(refetch);
  return { summary, isLoading, error, refetch };
}

export interface UseCostBreakdownReturn {
  breakdown: CostBreakdown | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

/** A period's spend grouped by a dimension (agent, mission, group, playbook, phase, engine, model, computer…), live. */
export function useCostBreakdown(by: CostDimension, range: CostRangeQuery = {}, limit?: number): UseCostBreakdownReturn {
  const { client } = usePolpoContext();
  const [breakdown, setBreakdown] = useState<CostBreakdown | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const key = rangeKey(range);
  const refetch = useCallback(async () => {
    try {
      setBreakdown(await client.getCostBreakdown(by, range, limit));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the range by value
  }, [client, by, key, limit]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useCostEventRefetch(refetch);
  return { breakdown, isLoading, error, refetch };
}

export interface UseCostsByProviderReturn {
  split: CostProviderBreakdown | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

/** A period's spend by engine, provider (who bills) and model, subscription and unpriced tokens apart, live. */
export function useCostsByProvider(range: CostRangeQuery = {}, limit?: number): UseCostsByProviderReturn {
  const { client } = usePolpoContext();
  const [split, setSplit] = useState<CostProviderBreakdown | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const key = rangeKey(range);
  const refetch = useCallback(async () => {
    try {
      setSplit(await client.getCostsByProvider(range, limit));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the range by value
  }, [client, key, limit]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useCostEventRefetch(refetch);
  return { split, isLoading, error, refetch };
}

export interface UseExternalCostsReturn {
  list: ExternalCostList | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Report an external cost; the list refreshes. */
  report: (r: ExternalCostReport) => Promise<ExternalCost>;
  /** Remove a mistaken report; the list refreshes. */
  remove: (id: string) => Promise<void>;
}

/** External costs reported by agents, scripts and people (newest first), and reporting one. */
export function useExternalCosts(q: ExternalCostQuery = {}): UseExternalCostsReturn {
  const { client } = usePolpoContext();
  const [list, setList] = useState<ExternalCostList | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const key = `${rangeKey(q)}|${q.source ?? ""}|${q.missionId ?? ""}|${q.taskId ?? ""}|${q.agent ?? ""}|${q.limit ?? ""}`;
  const refetch = useCallback(async () => {
    try {
      setList(await client.getExternalCosts(q));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the query by value
  }, [client, key]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useCostEventRefetch(refetch);
  const report = useCallback(async (r: ExternalCostReport) => {
    const rec = await client.reportCost(r);
    await refetch();
    return rec;
  }, [client, refetch]);
  const remove = useCallback(async (id: string) => {
    await client.deleteExternalCost(id);
    await refetch();
  }, [client, refetch]);
  return { list, isLoading, error, refetch, report, remove };
}

export interface UseCostBudgetReturn {
  budget: CostBudget | undefined;
  settings: CostSettingsView | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Set or clear (null) the monthly budget and the alert thresholds. */
  setMonthlyBudget: (b: { monthlyBudgetUsd?: number | null; thresholds?: number[] | null }) => Promise<void>;
  /** Set or clear (null) a mission's budget. */
  setMissionBudget: (missionId: string, budgetUsd: number | null) => Promise<void>;
  /** Change settings.costs (compute rates, per-computer rates, subscription input share). */
  updateSettings: (change: CostSettingsUpdate) => Promise<void>;
}

/** Budgets (the monthly one and the missions') and the cost settings, live. */
export function useCostBudget(): UseCostBudgetReturn {
  const { client } = usePolpoContext();
  const [budget, setBudget] = useState<CostBudget | undefined>(undefined);
  const [settings, setSettings] = useState<CostSettingsView | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      const [b, s] = await Promise.all([client.getCostBudget(), client.getCostSettings()]);
      setBudget(b);
      setSettings(s);
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useCostEventRefetch(refetch);
  const setMonthlyBudget = useCallback(async (b: { monthlyBudgetUsd?: number | null; thresholds?: number[] | null }) => {
    setBudget(await client.setCostBudget(b));
    setSettings(await client.getCostSettings());
  }, [client]);
  const setMissionBudget = useCallback(async (missionId: string, budgetUsd: number | null) => {
    setBudget(await client.setMissionBudget(missionId, budgetUsd));
  }, [client]);
  const updateSettings = useCallback(async (change: CostSettingsUpdate) => {
    setSettings(await client.updateCostSettings(change));
  }, [client]);
  return { budget, settings, isLoading, error, refetch, setMonthlyBudget, setMissionBudget, updateSettings };
}

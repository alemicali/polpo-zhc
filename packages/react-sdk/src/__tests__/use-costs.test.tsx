import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useCostBreakdown, useCostBudget, useCostSummary, useExternalCosts } from "../hooks/use-costs.js";
import { createMockClient, createMockStore, createWrapper } from "./helpers.js";
import type { CostBudget, CostSummary, PolpoClient, PolpoStore } from "@polpo-ai/sdk";

const summary: CostSummary = {
  currency: "USD", range: "7d", from: "2026-11-23T00:00:00Z", to: "2026-11-30T00:00:00Z",
  totals: { meteredUsd: 12.5, runsUsd: 10, chatUsd: 1.5, mediaUsd: 0.5, externalUsd: 0.5, estimatedUsd: 0, tokens: 1000, subscription: { tokens: 5000, listUsd: 3, entries: 2 }, computeEstimateUsd: 4, entries: 9 },
  daily: [], top: { agents: [], missions: [], sources: [] }, computers: [], notes: [],
};
const budget: CostBudget = { thresholds: [0.8, 1], missions: [] };

describe("cost hooks", () => {
  let client: PolpoClient;
  let store: PolpoStore;
  let wrapper: React.ComponentType<{ children: React.ReactNode }>;

  beforeEach(() => {
    client = createMockClient({
      getCostSummary: vi.fn().mockResolvedValue(summary),
      getCostBreakdown: vi.fn().mockResolvedValue({ by: "agent", from: "a", to: "b", rows: [{ key: "dev", label: "dev", meteredUsd: 10 }] }),
      getExternalCosts: vi.fn().mockResolvedValue({ records: [], total: 0, totalUsd: 0 }),
      reportCost: vi.fn().mockResolvedValue({ id: "cost_abcdef123456", at: "x", source: "google-places", amountUsd: 0.17 }),
      deleteExternalCost: vi.fn().mockResolvedValue({ id: "cost_abcdef123456", removed: true }),
      getCostBudget: vi.fn().mockResolvedValue(budget),
      getCostSettings: vi.fn().mockResolvedValue({ settings: {}, defaults: { thresholds: [0.8, 1], computeRates: {}, subscriptionInputShare: 0.8 } }),
      setCostBudget: vi.fn().mockResolvedValue({ ...budget, instance: { budgetUsd: 100, spentUsd: 12.5, used: 0.125, remainingUsd: 87.5, thresholds: [0.8, 1], reached: [], over: false, period: "2026-11" } }),
      setMissionBudget: vi.fn().mockResolvedValue(budget),
      updateCostSettings: vi.fn().mockResolvedValue({ settings: { computerHourlyUsd: { nina: 0.2 } }, defaults: { thresholds: [0.8, 1], computeRates: {}, subscriptionInputShare: 0.8 } }),
    });
    store = createMockStore();
    wrapper = createWrapper(client, store);
  });

  it("useCostSummary reads the period's summary and refetches when the range changes", async () => {
    const { result, rerender } = renderHook(({ range }) => useCostSummary({ range }), { wrapper, initialProps: { range: "7d" as const } });
    await waitFor(() => expect(result.current.summary?.totals.meteredUsd).toBe(12.5));
    expect(client.getCostSummary).toHaveBeenCalledWith({ range: "7d" });
    rerender({ range: "30d" as never });
    await waitFor(() => expect(client.getCostSummary).toHaveBeenCalledWith({ range: "30d" }));
  });

  it("useCostBreakdown groups by a dimension", async () => {
    const { result } = renderHook(() => useCostBreakdown("group", { range: "month" }, 10), { wrapper });
    await waitFor(() => expect(result.current.breakdown?.rows).toHaveLength(1));
    expect(client.getCostBreakdown).toHaveBeenCalledWith("group", { range: "month" }, 10);
  });

  it("useExternalCosts reports and removes, refreshing the list", async () => {
    const { result } = renderHook(() => useExternalCosts({ range: "30d" }), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    await act(async () => { await result.current.report({ source: "google-places", units: 5, unitCostUsd: 0.034 }); });
    expect(client.reportCost).toHaveBeenCalledWith({ source: "google-places", units: 5, unitCostUsd: 0.034 });
    await act(async () => { await result.current.remove("cost_abcdef123456"); });
    expect(client.deleteExternalCost).toHaveBeenCalledWith("cost_abcdef123456");
    expect((client.getExternalCosts as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("useCostBudget sets the monthly budget, a mission's and the settings", async () => {
    const { result } = renderHook(() => useCostBudget(), { wrapper });
    await waitFor(() => expect(result.current.budget).toBeDefined());
    await act(async () => { await result.current.setMonthlyBudget({ monthlyBudgetUsd: 100 }); });
    expect(result.current.budget?.instance?.budgetUsd).toBe(100);
    await act(async () => { await result.current.setMissionBudget("m1", 20); });
    expect(client.setMissionBudget).toHaveBeenCalledWith("m1", 20);
    await act(async () => { await result.current.updateSettings({ computerHourlyUsd: { nina: 0.2 } }); });
    expect(result.current.settings?.settings.computerHourlyUsd).toEqual({ nina: 0.2 });
  });
});

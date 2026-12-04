import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type { ResetCreditUseResult, Task, UsageAccount, UsageRule } from "@polpo-ai/sdk";

/** Live: an account's usage was read or reported by a run, a rule was reached, a reset credit was spent or is about to expire. */
const USAGE_EVENTS = ["usage:updated", "usage:threshold", "usage:reset-credit", "usage:reset-credit-expiring"];

export interface UseSubscriptionUsageReturn {
  /** Every plan account (Claude Code CLI accounts, ChatGPT plans): usage per window, rules, agents on it. */
  accounts: UsageAccount[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Read an account now with the official program (no tokens; a stopped computer is not woken). */
  refresh: (account: string) => Promise<UsageAccount>;
  /** An account's rules (null or []: the defaults, notify at 85% and 100%; undefined: kept) and, for Codex plans, creditExpiryNoticeDays. */
  setRules: (account: string, rules: UsageRule[] | null | undefined, opts?: { creditExpiryNoticeDays?: number | null }) => Promise<UsageAccount>;
  /** Spend one of a Codex plan's free reset credits (cannot be undone: confirm with the person first). */
  spendResetCredit: (account: string, opts?: { creditId?: string }) => Promise<ResetCreditUseResult>;
  /** The account a key names ("cli:<id>" or "gateway:<id>"), if any. */
  byKey: (account: string | undefined) => UsageAccount | undefined;
}

/** The instance's subscription accounts and their usage, live (usage:* events refresh them). */
export function useSubscriptionUsage(): UseSubscriptionUsageReturn {
  const { client } = usePolpoContext();
  const [accounts, setAccounts] = useState<UsageAccount[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      setAccounts(await client.getSubscriptionUsage());
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  const { events } = useEvents(USAGE_EVENTS, 1);
  const last = events.at(-1);
  const handled = useRef(last?.id);
  useEffect(() => {
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    void refetch();
  }, [last, refetch]);
  const refresh = useCallback(async (account: string) => {
    try {
      return await client.refreshSubscriptionUsage(account);
    } finally {
      await refetch();
    }
  }, [client, refetch]);
  const setRules = useCallback(async (account: string, rules: UsageRule[] | null | undefined, opts: { creditExpiryNoticeDays?: number | null } = {}) => {
    const r = await client.setSubscriptionUsageRules(account, rules, opts);
    await refetch();
    return r;
  }, [client, refetch]);
  const spendResetCredit = useCallback(async (account: string, opts: { creditId?: string } = {}) => {
    try {
      return await client.spendSubscriptionResetCredit(account, opts);
    } finally {
      await refetch();
    }
  }, [client, refetch]);
  const byKey = useCallback((account: string | undefined) => (account ? accounts.find((a) => a.account === account) : undefined), [accounts]);
  return { accounts, isLoading, error, refetch, refresh, setRules, spendResetCredit, byKey };
}

/** Set or clear a paused task's automatic resume. */
export function useTaskAutoResume(): (taskId: string, at: string | null) => Promise<Task> {
  const { client } = usePolpoContext();
  return useCallback((taskId: string, at: string | null) => client.setTaskAutoResume(taskId, at), [client]);
}

import { useCallback, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import type { ComputerDiskCleanResult, ComputerDiskCleanTarget, ComputerDiskReport, ComputerExecResult } from "@polpo-ai/sdk";

export interface UseComputerDiskReturn {
  /** The last disk report (load() fetches it: it runs a scan on the machine, so it is never automatic). */
  report: ComputerDiskReport | undefined;
  isLoading: boolean;
  /** Why the last load failed (code NOT_RUNNING: the machine is off; load({ start: true }) starts it). */
  error: Error | null;
  /** Scan the disk now; start: start a stopped machine for it. */
  load: (o?: { start?: boolean }) => Promise<ComputerDiskReport | undefined>;
  /** Remove safe files (all targets when none is named), then scan again. */
  clean: (o?: { targets?: ComputerDiskCleanTarget[] }) => Promise<ComputerDiskCleanResult>;
  /** The last clean's result. */
  lastClean: ComputerDiskCleanResult | undefined;
  isCleaning: boolean;
}

/**
 * A remote computer's disk without SSH: what fills it (df, biggest directories, files deleted but
 * held open, Polpo's leftovers) and a clean of safe targets only. Nothing runs until load().
 */
export function useComputerDisk(id: string | undefined): UseComputerDiskReturn {
  const { client } = usePolpoContext();
  const [report, setReport] = useState<ComputerDiskReport>();
  const [isLoading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [lastClean, setLastClean] = useState<ComputerDiskCleanResult>();
  const [isCleaning, setCleaning] = useState(false);
  const load = useCallback(async (o: { start?: boolean } = {}) => {
    if (!id) return undefined;
    setLoading(true);
    try {
      const r = await client.getComputerDisk(id, o);
      setReport(r);
      setError(null);
      return r;
    } catch (err) {
      setError(err as Error);
      return undefined;
    } finally {
      setLoading(false);
    }
  }, [client, id]);
  const clean = useCallback(async (o: { targets?: ComputerDiskCleanTarget[] } = {}) => {
    if (!id) throw new Error("No computer");
    setCleaning(true);
    try {
      const r = await client.cleanComputerDisk(id, { confirm: true, ...(o.targets ? { targets: o.targets } : {}) });
      setLastClean(r);
      await load();
      return r;
    } finally {
      setCleaning(false);
    }
  }, [client, id, load]);
  return { report, isLoading, error, load, clean, lastClean, isCleaning };
}

export interface UseComputerExecReturn {
  /** Admins: run one command on the machine (confirmed by the caller's UI). */
  run: (command: string, o?: { timeoutMs?: number }) => Promise<ComputerExecResult>;
  result: ComputerExecResult | undefined;
  isRunning: boolean;
  error: Error | null;
}

/** Admins: one shell command on a remote computer's machine (exit code, capped stdout/stderr). */
export function useComputerExec(id: string | undefined): UseComputerExecReturn {
  const { client } = usePolpoContext();
  const [result, setResult] = useState<ComputerExecResult>();
  const [isRunning, setRunning] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const run = useCallback(async (command: string, o: { timeoutMs?: number } = {}) => {
    if (!id) throw new Error("No computer");
    setRunning(true);
    try {
      const r = await client.execOnComputer(id, command, { confirm: true, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
      setResult(r);
      setError(null);
      return r;
    } catch (err) {
      setError(err as Error);
      throw err;
    } finally {
      setRunning(false);
    }
  }, [client, id]);
  return { run, result, isRunning, error };
}

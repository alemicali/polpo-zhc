import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import type { OutputsMigration, OutputsScan, OutputsStatus } from "@polpo-ai/sdk";

export interface UseOutputsStorageReturn {
  /** Mode, bucket, moves waiting or retried, latest migration. */
  status: OutputsStatus | undefined;
  /** The latest dry run (scan()). */
  scanResult: OutputsScan | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** The migration's dry run: counts and bytes, nothing changes. */
  scan: (opts?: { all?: boolean }) => Promise<OutputsScan>;
  /** Start moving existing outputs to the bucket (its progress is polled while it runs). */
  migrate: (opts?: { all?: boolean }) => Promise<OutputsMigration>;
  cancel: () => Promise<boolean>;
  /** Retry the failed moves now. */
  retry: () => Promise<OutputsStatus>;
}

/**
 * Task outputs storage (settings.outputs): its status, the dry run and the migration of existing
 * outputs, polled every 2 s while a migration runs. Moved files keep their path: build their URLs
 * as for any file (client.fileUrl / GET /files/read?path=).
 */
export function useOutputsStorage(o: { pollMs?: number } = {}): UseOutputsStorageReturn {
  const { client } = usePolpoContext();
  const [status, setStatus] = useState<OutputsStatus | undefined>();
  const [scanResult, setScanResult] = useState<OutputsScan | undefined>();
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const refetch = useCallback(async () => {
    try {
      const s = await client.getOutputsStorage();
      if (mounted.current) { setStatus(s); setError(null); }
    } catch (err) {
      if (mounted.current) setError(err as Error);
    } finally {
      if (mounted.current) setIsLoading(false);
    }
  }, [client]);

  useEffect(() => { void refetch(); }, [refetch]);

  // a running migration: its progress
  const running = status?.migration?.state === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => { void refetch(); }, o.pollMs ?? 2000);
    return () => clearInterval(timer);
  }, [running, refetch, o.pollMs]);

  const scan = useCallback(async (opts?: { all?: boolean }) => {
    const r = await client.scanOutputs(opts);
    if (mounted.current) setScanResult(r);
    return r;
  }, [client]);
  const migrate = useCallback(async (opts?: { all?: boolean }) => {
    const m = await client.migrateOutputs(opts);
    await refetch();
    return m;
  }, [client, refetch]);
  const cancel = useCallback(async () => {
    const r = await client.cancelOutputsMigration();
    await refetch();
    return r.cancelled;
  }, [client, refetch]);
  const retry = useCallback(async () => {
    const s = await client.retryOutputs();
    if (mounted.current) setStatus(s);
    return s;
  }, [client]);

  return { status, scanResult, isLoading, error, refetch, scan, migrate, cancel, retry };
}

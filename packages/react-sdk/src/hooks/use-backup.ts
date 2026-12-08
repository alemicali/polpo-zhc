import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type { BackupConfigPatch, BackupRun, BackupSettings, BackupSnapshots, BackupStatus, BackupTestResult, BackupVerifyResult } from "@polpo-ai/sdk";

/** Live: a backup, verify or test ended; an alert was raised. */
const BACKUP_EVENTS = ["backup:run", "backup:alert"];

export interface UseBackupReturn {
  /** Settings, tools, keys (resolved or not, never shown), newest backups, alerts, latest runs. */
  status: BackupStatus | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Change settings.backup (only the fields given); refreshes the status. */
  save: (patch: BackupConfigPatch) => Promise<{ config: BackupSettings | null }>;
  /** Back up now (in the background). */
  run: (kind?: "files" | "database" | "all") => Promise<{ started?: string[]; runs?: BackupRun[] }>;
  verify: () => Promise<BackupVerifyResult>;
  test: () => Promise<BackupTestResult>;
  snapshots: () => Promise<BackupSnapshots>;
}

/** The instance's backups (settings.backup), live on backup:* events. */
export function useBackup(): UseBackupReturn {
  const { client } = usePolpoContext();
  const [status, setStatus] = useState<BackupStatus | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      setStatus(await client.getBackupStatus());
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  const { events } = useEvents(BACKUP_EVENTS, 1);
  const last = events.at(-1);
  const handled = useRef(last?.id);
  useEffect(() => {
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    void refetch();
  }, [last, refetch]);
  const save = useCallback(async (patch: BackupConfigPatch) => {
    const r = await client.updateBackupConfig(patch);
    await refetch();
    return r;
  }, [client, refetch]);
  const run = useCallback(async (kind: "files" | "database" | "all" = "all") => {
    const r = await client.runBackup(kind);
    await refetch();
    return r;
  }, [client, refetch]);
  const verify = useCallback(async () => {
    const r = await client.verifyBackup();
    await refetch();
    return r;
  }, [client, refetch]);
  const test = useCallback(async () => {
    const r = await client.testBackup();
    await refetch();
    return r;
  }, [client, refetch]);
  const snapshots = useCallback(() => client.getBackupSnapshots(), [client]);
  return { status, isLoading, error, refetch, save, run, verify, test, snapshots };
}

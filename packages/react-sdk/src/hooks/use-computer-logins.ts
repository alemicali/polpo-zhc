import { useCallback, useEffect, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import type { ComputerLogins } from "@polpo-ai/sdk";

export interface UseComputerLoginsReturn {
  /** What the server keeps of its sign-ins (never the contents). */
  logins: ComputerLogins | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Copy its sign-ins now (it must be running). */
  backup: () => Promise<ComputerLogins>;
  /** Put the copy back on its running machine (overwrites those files). */
  restore: () => Promise<ComputerLogins>;
  /** Delete the copy. */
  remove: () => Promise<ComputerLogins>;
}

/**
 * A remote computer's sign-ins kept across a recreation (persistLogins): the encrypted copy of its
 * CLI accounts' config directories and browser profiles' sign-in files, put back by the server on a
 * machine recreated from its image (recover, reset).
 */
export function useComputerLogins(id: string | undefined): UseComputerLoginsReturn {
  const { client } = usePolpoContext();
  const [logins, setLogins] = useState<ComputerLogins>();
  const [isLoading, setLoading] = useState(!!id);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    if (!id) return;
    try {
      setLogins(await client.getComputerLogins(id));
      setError(null);
    } catch (err) {
      setError(err as Error);
    } finally {
      setLoading(false);
    }
  }, [client, id]);
  useEffect(() => { void refetch(); }, [refetch]);
  const act = useCallback(async (fn: () => Promise<ComputerLogins>) => {
    const next = await fn();
    setLogins(next);
    return next;
  }, []);
  const backup = useCallback(() => { if (!id) throw new Error("No computer"); return act(() => client.backupComputerLogins(id)); }, [act, client, id]);
  const restore = useCallback(() => { if (!id) throw new Error("No computer"); return act(() => client.restoreComputerLogins(id, { confirm: true })); }, [act, client, id]);
  const remove = useCallback(() => { if (!id) throw new Error("No computer"); return act(() => client.deleteComputerLogins(id)); }, [act, client, id]);
  return { logins, isLoading, error, refetch, backup, restore, remove };
}

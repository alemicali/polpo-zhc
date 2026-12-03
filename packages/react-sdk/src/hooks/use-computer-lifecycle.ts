import { useCallback, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import type { ComputerControlResult } from "@polpo-ai/sdk";

export type ComputerLifecycleAction = "start" | "stop" | "restart" | "reset" | "recover";

export interface UseComputerLifecycleReturn {
  /**
   * Start, stop, restart, reset or recover the computer. reset and recover need confirm (reset:
   * its disk is lost; recover: a broken computer gets a new machine from its image, its local disk
   * and memory state are lost, its volumes kept). stop/restart refuse while busy unless force.
   */
  control: (action: ComputerLifecycleAction, o?: { force?: boolean; confirm?: boolean }) => Promise<ComputerControlResult>;
  /** Recover a broken computer (`broken` on it): confirm required. Its paused tasks resume (`resumedTasks`). */
  recover: (o: { confirm: true }) => Promise<ComputerControlResult>;
  /** The action in progress, if any. */
  pending: ComputerLifecycleAction | undefined;
  /** Why the last action failed (PolpoApiError: code COMPUTER_BUSY, NOT_BROKEN, CONFIRM_REQUIRED…). */
  error: Error | null;
  /** The last action's answer. */
  last: ComputerControlResult | undefined;
}

/** A remote computer's lifecycle actions, recover included (computer:changed events follow each change). */
export function useComputerLifecycle(id: string | undefined): UseComputerLifecycleReturn {
  const { client } = usePolpoContext();
  const [pending, setPending] = useState<ComputerLifecycleAction>();
  const [error, setError] = useState<Error | null>(null);
  const [last, setLast] = useState<ComputerControlResult>();
  const control = useCallback(async (action: ComputerLifecycleAction, o: { force?: boolean; confirm?: boolean } = {}) => {
    if (!id) throw new Error("No computer");
    setPending(action);
    try {
      const r = await client.controlComputer(id, action, o);
      setLast(r);
      setError(null);
      return r;
    } catch (err) {
      setError(err as Error);
      throw err;
    } finally {
      setPending(undefined);
    }
  }, [client, id]);
  const recover = useCallback((o: { confirm: true }) => control("recover", o), [control]);
  return { control, recover, pending, error, last };
}

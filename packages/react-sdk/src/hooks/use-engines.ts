import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type {
  EngineConfigChange, EngineProfile, EngineResolution, EngineSelection, EnginesView, ModelGateway, ProfileSwitchResult, SaveGatewayResult, SaveProfileResult,
} from "@polpo-ai/sdk";

/** Live: a gateway, a profile or the default profile changed, or a migration ran. */
const ENGINE_EVENTS = ["engine:changed"];

function useRefetchOnEngineChange(refetch: () => void) {
  const { events } = useEvents(ENGINE_EVENTS, 1);
  const last = events.at(-1);
  const handled = useRef(last?.id);
  useEffect(() => {
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    refetch();
  }, [last, refetch]);
}

export interface UseEnginesReturn {
  /** Gateways and profiles (settings + derived, who uses each), the default profile, warnings. */
  engines: EnginesView;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  saveGateway: (gateway: Partial<ModelGateway> & { id: string }, opts?: { create?: boolean }) => Promise<SaveGatewayResult>;
  deleteGateway: (id: string, opts?: { force?: boolean }) => Promise<void>;
  saveProfile: (profile: Partial<EngineProfile> & { id: string }, opts?: { create?: boolean }) => Promise<SaveProfileResult>;
  deleteProfile: (id: string, opts?: { force?: boolean }) => Promise<void>;
  /** The safety switch: disabled, new runs naming it are paused; enabled again, its paused tasks resume. */
  setProfileEnabled: (id: string, enabled: boolean) => Promise<ProfileSwitchResult>;
  setDefaultProfile: (id: string | null) => Promise<void>;
}

const EMPTY: EnginesView = { gateways: [], profiles: [], warnings: [] };

/** The instance's model gateways and engine profiles, live (engine:changed refreshes them). */
export function useEngines(): UseEnginesReturn {
  const { client } = usePolpoContext();
  const [engines, setEngines] = useState<EnginesView>(EMPTY);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      setEngines(await client.getEngines());
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useRefetchOnEngineChange(() => { void refetch(); });
  const saveGateway = useCallback(async (g: Partial<ModelGateway> & { id: string }, opts: { create?: boolean } = {}) => {
    const r = opts.create ? await client.createGateway(g as never) : await client.updateGateway(g.id, g);
    await refetch();
    return r;
  }, [client, refetch]);
  const deleteGateway = useCallback(async (id: string, opts: { force?: boolean } = {}) => {
    await client.deleteGateway(id, opts);
    await refetch();
  }, [client, refetch]);
  const saveProfile = useCallback(async (p: Partial<EngineProfile> & { id: string }, opts: { create?: boolean } = {}) => {
    const r = opts.create ? await client.createEngineProfile(p as never) : await client.updateEngineProfile(p.id, p);
    await refetch();
    return r;
  }, [client, refetch]);
  const deleteProfile = useCallback(async (id: string, opts: { force?: boolean } = {}) => {
    await client.deleteEngineProfile(id, opts);
    await refetch();
  }, [client, refetch]);
  const setProfileEnabled = useCallback(async (id: string, enabled: boolean) => {
    const r = await client.setEngineProfileEnabled(id, enabled);
    await refetch();
    return r;
  }, [client, refetch]);
  const setDefaultProfile = useCallback(async (id: string | null) => {
    await client.setDefaultEngineProfile(id);
    await refetch();
  }, [client, refetch]);
  return { engines, isLoading, error, refetch, saveGateway, deleteGateway, saveProfile, deleteProfile, setProfileEnabled, setDefaultProfile };
}

export interface UseEngineHistoryReturn {
  changes: EngineConfigChange[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

/** The gateway / profile change log (newest first), optionally of one object; live. */
export function useEngineHistory(q: { kind?: "gateway" | "profile"; id?: string; limit?: number } = {}): UseEngineHistoryReturn {
  const { client } = usePolpoContext();
  const [changes, setChanges] = useState<EngineConfigChange[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const { kind, id, limit } = q;
  const refetch = useCallback(async () => {
    try {
      setChanges(await client.getEngineHistory({ ...(kind ? { kind } : {}), ...(id ? { id } : {}), ...(limit ? { limit } : {}) }));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client, kind, id, limit]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useRefetchOnEngineChange(() => { void refetch(); });
  return { changes, isLoading, error, refetch };
}

export interface UseEngineResolutionReturn {
  resolution: EngineResolution | null;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

/** Which engine a run of the agent would use (a preview, recomputed when the inputs or the engines change). */
export function useEngineResolution(input: { agent?: string; missionId?: string; taskId?: string; run?: EngineSelection }): UseEngineResolutionReturn {
  const { client } = usePolpoContext();
  const [resolution, setResolution] = useState<EngineResolution | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const key = JSON.stringify(input);
  const refetch = useCallback(async () => {
    const i = JSON.parse(key) as typeof input;
    if (!i.agent) { setResolution(null); return; }
    try {
      setResolution(await client.resolveEngine(i as { agent: string }));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client, key]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useRefetchOnEngineChange(() => { void refetch(); });
  return { resolution, isLoading, error, refetch };
}

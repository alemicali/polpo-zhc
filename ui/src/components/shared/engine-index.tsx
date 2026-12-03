/**
 * The engines view (profiles and gateways), shared by every profile badge of a page so a badge can
 * show its profile's marks (harness, gateway, model maker) without each badge fetching it. Fetched
 * on demand — only once a badge asks — and at most once a minute. Outside the provider (tests, the
 * setup wizard) badges simply show the profile id.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { usePolpo } from "@polpo-ai/react";
import type { EnginesView } from "@polpo-ai/react";

interface EngineIndex {
  engines: Pick<EnginesView, "profiles" | "gateways"> | null;
  request: () => void;
}

const EngineIndexContext = createContext<EngineIndex | null>(null);
const STALE_MS = 60_000;

export function EngineIndexProvider({ children }: { children: React.ReactNode }) {
  const { client } = usePolpo();
  const [engines, setEngines] = useState<EngineIndex["engines"]>(null);
  const last = useRef(0);
  const inFlight = useRef(false);
  const request = useCallback(() => {
    if (inFlight.current || Date.now() - last.current < STALE_MS) return;
    inFlight.current = true;
    last.current = Date.now();
    client.getEngines().then(
      (v) => setEngines({ profiles: v.profiles, gateways: v.gateways }),
      () => { /* badges keep the id only */ },
    ).finally(() => { inFlight.current = false; });
  }, [client]);
  const value = useMemo(() => ({ engines, request }), [engines, request]);
  return <EngineIndexContext.Provider value={value}>{children}</EngineIndexContext.Provider>;
}

/** The shared engines view (null until fetched, or outside the provider); asks for it on mount. */
export function useEngineIndex(enabled = true): EngineIndex["engines"] {
  const ctx = useContext(EngineIndexContext);
  useEffect(() => { if (enabled) ctx?.request(); }, [ctx, enabled]);
  return ctx?.engines ?? null;
}

/**
 * The engines view shared by every profile badge of a page (see EngineIndexProvider in
 * engine-index.tsx): the context and the hook badges read it with.
 */
import { createContext, useContext, useEffect } from "react";
import type { EnginesView } from "@polpo-ai/react";

export interface EngineIndex {
  engines: Pick<EnginesView, "profiles" | "gateways" | "defaultProfile"> | null;
  request: () => void;
}

export const EngineIndexContext = createContext<EngineIndex | null>(null);

/** The shared engines view (null until fetched, or outside the provider); asks for it on mount. */
export function useEngineIndex(enabled = true): EngineIndex["engines"] {
  const ctx = useContext(EngineIndexContext);
  useEffect(() => { if (enabled) ctx?.request(); }, [ctx, enabled]);
  return ctx?.engines ?? null;
}

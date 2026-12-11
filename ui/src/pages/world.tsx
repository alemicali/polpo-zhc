/**
 * 3D View — the instance in 3D, on a page of its own (launched from the Dashboard and the sidebar):
 * the Activity map (computers, connectors, deliveries, costs, live) and the Office (every agent at
 * its desk, by team). The three.js code loads only here.
 */

import { Suspense, lazy } from "react";
import { useSearchParams } from "react-router-dom";
import { Armchair, Globe2, Loader2 } from "lucide-react";
import { SegmentedControl, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PageFill } from "@/components/layout/page-scroll";
import { AgentsPageProvider } from "@/components/agents/agents-page-provider";
import { useAgentsPage } from "@/components/agents/agents-page-context";
import type { WorldMode } from "@/components/agents/world/agents-world-view";

const AgentsWorldView = lazy(() => import("@/components/agents/world/agents-world-view"));

function Loading() {
  return (
    <div className="flex h-full items-center justify-center">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
    </div>
  );
}

function WorldPageInner({ mode, setMode }: { mode: WorldMode; setMode: (m: WorldMode) => void }) {
  const { state } = useAgentsPage();
  if (state.isLoading) return <Loading />;
  return (
    <PageFill className="gap-3 sm:gap-4">
      <div className="flex items-center gap-2">
        <SegmentedControl size="sm" aria-label="3D view" value={mode} onValueChange={(v) => { if (v) setMode(v as WorldMode); }}>
          <Tooltip>
            <TooltipTrigger asChild>
              <ToggleGroupItem value="map" aria-label="Activity map">
                <Globe2 className="h-4 w-4" />
                <span>Activity map</span>
              </ToggleGroupItem>
            </TooltipTrigger>
            <TooltipContent className="text-xs">The whole instance: computers, connectors, deliveries, costs, live</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <ToggleGroupItem value="office" aria-label="Office">
                <Armchair className="h-4 w-4" />
                <span>Office</span>
              </ToggleGroupItem>
            </TooltipTrigger>
            <TooltipContent className="text-xs">Every agent at its desk, by team, live</TooltipContent>
          </Tooltip>
        </SegmentedControl>
      </div>
      <Suspense fallback={<Loading />}>
        <AgentsWorldView mode={mode} />
      </Suspense>
    </PageFill>
  );
}

export function WorldPage() {
  const [params, setParams] = useSearchParams();
  const mode: WorldMode = params.get("view") === "office" ? "office" : "map";
  const setMode = (m: WorldMode) => setParams(m === "map" ? {} : { view: m }, { replace: true });
  return (
    <AgentsPageProvider>
      <WorldPageInner mode={mode} setMode={setMode} />
    </AgentsPageProvider>
  );
}

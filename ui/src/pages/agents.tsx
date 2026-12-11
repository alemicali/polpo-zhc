/**
 * AgentsPage — thin shell that composes provider + UI children.
 *
 * All data fetching and state management lives in AgentsPageProvider.
 * Each child component consumes context — no prop drilling.
 */

import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Bot,
  Loader2,
  RefreshCw,
  Search,
  LayoutList,
  Network,
  Armchair,
  Globe2,
} from "lucide-react";
import { AgentsPageProvider } from "@/components/agents/agents-page-provider";
import { useAgentsPage } from "@/components/agents/agents-page-context";
import { SummaryHeader } from "@/components/agents/agents-summary";
import { AddAgentDialog, AddTeamDialog } from "@/components/agents/agents-dialogs";
import { ListView } from "@/components/agents/agents-list-view";
import { OrgChartView } from "@/components/agents/agents-org-chart";
import { cn } from "@/lib/utils";
import { PageFill } from "@/components/layout/page-scroll";
import { Suspense, lazy } from "react";

/** The 3D views (three.js) load only when opened. */
const loadWorldView = () => import("@/components/agents/world/agents-world-view");
const AgentsWorldView = lazy(loadWorldView);
/** Start downloading the 3D views as soon as the pointer gets near their buttons. */
const prefetchWorldView = () => { void loadWorldView(); };

// ─── Toolbar ─────────────────────────────────────────────

function ViewToggle() {
  const { state, actions } = useAgentsPage();
  const { view } = state;

  return (
    <SegmentedControl size="sm" aria-label="Agents view" value={view} onValueChange={actions.setView}>
      <Tooltip>
        <TooltipTrigger asChild>
          <ToggleGroupItem value="chart" aria-label="Org Chart">
            <Network className="h-4 w-4" />
            <span className="hidden sm:inline">Org Chart</span>
          </ToggleGroupItem>
        </TooltipTrigger>
        <TooltipContent className="text-xs">Visual org chart with reporting structure</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <ToggleGroupItem value="list" aria-label="List">
            <LayoutList className="h-4 w-4" />
            <span className="hidden sm:inline">List</span>
          </ToggleGroupItem>
        </TooltipTrigger>
        <TooltipContent className="text-xs">Grouped list view by team</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <ToggleGroupItem value="office" aria-label="Office" onPointerEnter={prefetchWorldView} onFocus={prefetchWorldView}>
            <Armchair className="h-4 w-4" />
            <span className="hidden sm:inline">Office</span>
          </ToggleGroupItem>
        </TooltipTrigger>
        <TooltipContent className="text-xs">3D office: every agent at its desk, live</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <ToggleGroupItem value="map" aria-label="Activity map" onPointerEnter={prefetchWorldView} onFocus={prefetchWorldView}>
            <Globe2 className="h-4 w-4" />
            <span className="hidden sm:inline">Activity map</span>
          </ToggleGroupItem>
        </TooltipTrigger>
        <TooltipContent className="text-xs">The whole instance in 3D: computers, connectors, deliveries, costs, live</TooltipContent>
      </Tooltip>
    </SegmentedControl>
  );
}

function SearchBar() {
  const { state, actions } = useAgentsPage();
  return (
    <div className="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
      <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
      <Input
        placeholder="Search agents..."
        className="pl-9 h-8"
        value={state.search}
        onChange={(e) => actions.setSearch(e.target.value)}
      />
    </div>
  );
}

function RefreshButton() {
  const { state, actions } = useAgentsPage();
  return (
    <Button variant="outline" size="sm" onClick={actions.handleRefresh} disabled={state.isRefreshing}>
      <RefreshCw className={cn("h-3.5 w-3.5", state.isRefreshing && "animate-spin")} />
    </Button>
  );
}

function Toolbar() {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-2 sm:gap-3">
        <ViewToggle />
        <SearchBar />
      </div>
      <div className="flex items-center gap-2 overflow-x-auto scrollbar-none pb-0.5 sm:justify-end sm:overflow-visible sm:pb-0">
        <AddTeamDialog />
        <AddAgentDialog />
        <RefreshButton />
      </div>
    </div>
  );
}

// ─── Empty state ─────────────────────────────────────────

function EmptyState() {
  return (
    <Card className="flex-1">
      <CardContent className="flex flex-col items-center justify-center py-16 text-muted-foreground h-full">
        <Bot className="h-12 w-12 mb-4 opacity-40" />
        <p className="text-sm font-medium">No agents yet</p>
        <p className="text-xs mt-1 text-center max-w-sm">
          Create a team and add your first agent to get started. Agents are saved in your project configuration.
        </p>
        <div className="mt-4 flex items-center gap-2">
          <AddTeamDialog />
          <AddAgentDialog />
        </div>
      </CardContent>
    </Card>
  );
}

// ─── Content switcher ────────────────────────────────────

function AgentsContent() {
  const { state } = useAgentsPage();
  const { agents, search, view } = state;

  if (agents.length === 0 && !search) {
    return <EmptyState />;
  }

  if (view === "office" || view === "map") {
    return (
      <Suspense fallback={<LoadingState />}>
        <AgentsWorldView mode={view} />
      </Suspense>
    );
  }
  return view === "chart" ? <OrgChartView /> : <ListView />;
}

// ─── Loading state ───────────────────────────────────────

function LoadingState() {
  return (
    <div className="flex items-center justify-center h-full">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
    </div>
  );
}

function AgentsPageInner() {
  const { state } = useAgentsPage();

  if (state.isLoading) {
    return <LoadingState />;
  }

  return (
    <PageFill className="gap-3 sm:gap-4">
      <SummaryHeader />
      <Toolbar />
      <AgentsContent />
    </PageFill>
  );
}

// ─── Exported page (provider + children) ─────────────────

export function AgentsPage() {
  return (
    <AgentsPageProvider>
      <AgentsPageInner />
    </AgentsPageProvider>
  );
}

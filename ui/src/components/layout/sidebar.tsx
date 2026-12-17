import { useState, useEffect } from "react";
import { NavLink } from "react-router-dom";
import {
  LayoutDashboard,
  ListChecks,
  Target,
  Bot,
  Plug,
  Monitor,
  MessageCircle,
  Brain,
  Sparkles,
  Columns2,
  Bell,
  ShieldCheck,
  Workflow,
  Settings2,
  FolderOpen,
  Terminal,
  Code2,
  AppWindow,
  Boxes,
  ExternalLink,
  Database,
  Shapes,
  BrainCircuit,
  Radio,
  MessagesSquare,
  Gauge,
  Columns3,
  Globe2,
  MessageSquareText,
} from "lucide-react";
import { usePolpo } from "@polpo-ai/react";
import { useProjectInfo } from "@/hooks/use-polpo";
import { cn } from "@/lib/utils";
import { BrandMark } from "@/components/shared/brand-mark";
import { productName, productTagline, useInstanceBranding } from "@/lib/branding";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useSidebarStyle } from "@/hooks/use-sidebar-style";
import { PendingBadge } from "./pending-badge";
import { BetaBadge } from "@/components/shared/beta-badge";
import { isBetaPath } from "@/lib/beta";
import { DrillInNav } from "./drill-in-nav";
import { SidebarStyleBanner } from "./sidebar-style-banner";
import { WhatsNewStack } from "@/components/whats-new/whats-new-stack";
import { SidebarSearchButton } from "@/components/search/sidebar-search-button";

type NavItem = { to: string; icon: typeof LayoutDashboard; label: string; external?: boolean };
type NavSection = { section: string; items: NavItem[] };

const nav: NavSection[] = [
  {
    section: "Overview",
    items: [
      { to: "/dashboard", icon: LayoutDashboard, label: "Dashboard" },
      { to: "/chat", icon: MessageCircle, label: "Chat" },
      { to: "/events", icon: Radio, label: "Events" },
    ],
  },
  {
    section: "Work",
    items: [
      { to: "/missions", icon: Target, label: "Missions" },
      { to: "/tasks", icon: ListChecks, label: "Tasks" },
      { to: "/approvals", icon: ShieldCheck, label: "Approvals" },
      { to: "/whatsapp", icon: MessageSquareText, label: "WhatsApp" },
    ],
  },
  {
    section: "Knowledge",
    items: [
      { to: "/agents", icon: Bot, label: "Agents" },
      { to: "/3d", icon: Globe2, label: "3D View" },
      { to: "/benchmarks", icon: Gauge, label: "Benchmarks" },
      { to: "/playground", icon: Columns3, label: "Playground" },
      { to: "/connectors", icon: Plug, label: "Connectors" },
      { to: "/computers", icon: Monitor, label: "Computers" },
      { to: "/agent-talk", icon: MessagesSquare, label: "Agent conversations" },
      { to: "/skills", icon: Sparkles, label: "Skills" },
      { to: "/memory", icon: Brain, label: "Memory" },
      { to: "/playbooks", icon: Workflow, label: "Playbooks" },
      { to: "/brain", icon: BrainCircuit, label: "Company Brain" },
    ],
  },
  {
    section: "System",
    items: [
      { to: "/files", icon: FolderOpen, label: "Files" },
      { to: "/apps", icon: Boxes, label: "Apps" },
      { to: "/data", icon: Database, label: "Data" },
      { to: "/artifacts", icon: Shapes, label: "Artifacts" },
      { to: "/coding", icon: Code2, label: "Coding" },
      { to: "/terminal", icon: Terminal, label: "Terminal" },
      { to: "/browser", icon: AppWindow, label: "App Preview" },
      { to: "/notifications", icon: Bell, label: "Notifications" },
      { to: "/config", icon: Settings2, label: "Configuration" },
    ],
  },
];

const statusConfig: Record<string, { color: string; pulse: boolean; label: string }> = {
  connected: {
    color: "bg-success",
    pulse: true,
    label: "Connected",
  },
  connecting: {
    color: "bg-warning",
    pulse: true,
    label: "Connecting...",
  },
  reconnecting: {
    color: "bg-warning",
    pulse: true,
    label: "Reconnecting...",
  },
  disconnected: {
    color: "bg-destructive",
    pulse: false,
    label: "Disconnected",
  },
  error: {
    color: "bg-destructive",
    pulse: false,
    label: "Error",
  },
};

const STORAGE_KEY = "polpo-sidebar-collapsed";

// ── Nav item variants ──

function NavItemCollapsed({ to, icon: Icon, label, external }: NavItem) {
  if (external) {
    return (
      <Tooltip delayDuration={0}>
        <TooltipTrigger asChild>
          <div>
            <a
              href={to}
              target="_blank"
              rel="noopener noreferrer"
              className="flex h-10 w-10 items-center justify-center rounded-lg text-sidebar-foreground/70 transition-colors duration-200 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <Icon className="h-[18px] w-[18px]" />
            </a>
          </div>
        </TooltipTrigger>
        <TooltipContent side="right" className="text-xs font-medium">
          {label}
        </TooltipContent>
      </Tooltip>
    );
  }

  const linkClasses = ({ isActive }: { isActive: boolean }) =>
    cn(
      "flex items-center rounded-lg transition-colors duration-200 group/link relative",
      "justify-center h-10 w-10 mx-auto",
      isActive
        ? "bg-sidebar-primary/10 text-sidebar-primary"
        : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
    );

  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>
        <div>
          <NavLink to={to} className={linkClasses}>
            <Icon className="h-[18px] w-[18px]" />
            {to === "/approvals" && <PendingBadge collapsed />}
          </NavLink>
        </div>
      </TooltipTrigger>
      <TooltipContent side="right" className="text-xs font-medium">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function NavItemExpanded({ to, icon: Icon, label, external }: NavItem) {
  if (external) {
    return (
      <a
        href={to}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center rounded-lg transition-all duration-200 relative gap-3 px-3 py-2.5 text-small font-medium text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
      >
        <Icon className="h-[18px] w-[18px] shrink-0" />
        <span className="truncate">{label}</span>
        <ExternalLink className="h-3 w-3 ml-auto shrink-0 text-sidebar-foreground/40" />
      </a>
    );
  }

  const linkClasses = ({ isActive }: { isActive: boolean }) =>
    cn(
      "flex items-center rounded-lg transition-colors duration-200 group/link relative",
      "gap-3 px-3 py-2.5 text-small font-medium",
      isActive
        ? "bg-sidebar-primary/10 text-sidebar-primary"
        : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
    );

  return (
    <NavLink to={to} className={linkClasses}>
      <Icon className="h-[18px] w-[18px] shrink-0" />
      <span className="truncate">{label}</span>
      {isBetaPath(to) && <BetaBadge className="ml-auto" />}
      {to === "/approvals" && <PendingBadge collapsed={false} />}
    </NavLink>
  );
}

export function Sidebar() {
  const { connectionStatus } = usePolpo();
  const { info } = useProjectInfo();
  const branding = useInstanceBranding();
  const status = statusConfig[connectionStatus];
  const sidebarStyle = useSidebarStyle();

  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, String(collapsed));
    } catch {
      // silent
    }
  }, [collapsed]);

  return (
    <aside
      className={cn(
        "relative flex h-full flex-col border-r border-sidebar-border sidebar-surface text-sidebar-foreground transition-all duration-300 ease-out",
        collapsed ? "w-[56px]" : "w-64"
      )}
    >
      {/* Logo area */}
      <div className="relative flex h-14 shrink-0 items-center border-b border-sidebar-border group">
        {collapsed ? (
          <div className="flex w-full items-center justify-center">
            <BrandMark className="rounded-xl" bareMaxWidthClassName="max-w-10" />
            <button
              onClick={() => setCollapsed(false)}
              className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity bg-sidebar/90 backdrop-blur-surface cursor-pointer"
              aria-label="Expand sidebar"
            >
              <Columns2 className="h-4 w-4 text-sidebar-foreground" />
            </button>
          </div>
        ) : (
          <div className="flex w-full items-center justify-between px-5">
            <div className="flex items-center gap-3">
              <BrandMark className="rounded-xl" />
              <div>
                <h1 className="max-w-36 truncate text-sm font-bold tracking-tight text-sidebar-foreground">{productName(branding)}</h1>
                <p className="max-w-36 truncate text-label text-sidebar-foreground/60">{productTagline(branding)}</p>
              </div>
            </div>
            <button
              onClick={() => setCollapsed(true)}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-sidebar-foreground/70 hover:text-sidebar-accent-foreground hover:bg-sidebar-accent transition-all cursor-pointer"
              aria-label="Collapse sidebar"
            >
              <Columns2 className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      {/* Search (⌘K) — above Dashboard, in both sidebar styles */}
      <SidebarSearchButton collapsed={collapsed} />

      {/* Navigation — scrolls when the items exceed the viewport height */}
      {sidebarStyle === "drill-in" ? (
        <DrillInNav
          variant="sidebar"
          collapsed={collapsed}
          onExpand={() => setCollapsed(false)}
          className="flex-1 min-h-0"
          // Settings is pinned at the bottom of the nav: the banner and the Novità cards sit above
          // it (the cards on the top level only, not inside Work, Team, Settings…)
          aboveBottom={({ top }) => (
            <>
              {!collapsed && <SidebarStyleBanner className="mx-3 mb-2 shrink-0" />}
              {top && <WhatsNewStack collapsed={collapsed} className={collapsed ? "mx-auto mb-2" : "mx-3 mb-2"} />}
            </>
          )}
        />
      ) : (
      <nav
        aria-label="Main navigation"
        className={cn(
          "flex-1 min-h-0 flex flex-col overflow-y-auto overflow-x-hidden overscroll-contain",
          collapsed ? "items-center py-3 gap-1" : "p-3 gap-1"
        )}
      >
        {nav.map(({ section, items }, sectionIdx) => (
          <div key={section} className={cn(sectionIdx > 0 && (collapsed ? "mt-2" : "mt-3"))}>
            {collapsed ? (
              <div className="mx-auto mb-1 h-px w-5 bg-sidebar-border" />
            ) : (
              <div className="px-3 mb-1 text-label text-sidebar-foreground/50">
                {section}
              </div>
            )}
            <div className={cn("flex flex-col gap-0.5", collapsed && "items-center")}>
              {items.map((item) =>
                collapsed ? (
                  <NavItemCollapsed key={item.to} {...item} />
                ) : (
                  <NavItemExpanded key={item.to} {...item} />
                )
              )}
            </div>
          </div>
        ))}
      </nav>
      )}

      {/* Try the other sidebar (dismissible; the drill-in one shows its banner above Settings) */}
      {!collapsed && sidebarStyle === "classic" && <SidebarStyleBanner className="mx-3 mb-2 shrink-0" />}

      {/* What's new — the latest entries as a stack of cards (the rail: one icon) */}
      {sidebarStyle === "classic" && (
        <div className={cn("shrink-0 border-t border-sidebar-border", collapsed ? "flex justify-center py-2" : "px-3 py-2")}>
          <WhatsNewStack collapsed={collapsed} />
        </div>
      )}

      {/* Footer — project + connection */}
      <div
        className={cn(
          "shrink-0 border-t border-sidebar-border",
          collapsed ? "p-0 py-3 flex flex-col items-center" : "px-4 py-3"
        )}
      >
        {collapsed ? (
          <Tooltip delayDuration={0}>
            <TooltipTrigger asChild>
              <div className="flex items-center justify-center">
                <div
                  className={cn(
                    "h-2.5 w-2.5 rounded-pill",
                    status.color,
                    status.pulse && "bio-pulse"
                  )}
                />
              </div>
            </TooltipTrigger>
            <TooltipContent side="right" className="text-xs">
              <div className="flex items-center gap-1.5">
                <span className={cn("h-1.5 w-1.5 rounded-pill", status.color, status.pulse && "bio-pulse")} />
                <span>{status.label}</span>
                <span className="text-muted-foreground/40">·</span>
                <span className="font-semibold text-foreground">{info?.project ?? "Polpo"}</span>
              </div>
              {info?.version && (
                <p className="text-muted-foreground/60 mt-0.5 font-mono">v{info.version}</p>
              )}
            </TooltipContent>
          </Tooltip>
        ) : (
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              className={cn(
                "h-2 w-2 shrink-0 rounded-pill",
                status.color,
                status.pulse && "bio-pulse"
              )}
            />
            <span className="shrink-0 text-xs font-medium text-sidebar-foreground/70">
              {status.label}
            </span>
            <div className="h-4 w-px shrink-0 bg-sidebar-border" />
            <span className="min-w-0 truncate text-micro font-mono uppercase tracking-widest text-sidebar-foreground/60">
              {info?.project ?? "Polpo"}
            </span>
            {info?.version && (
              <span className="ml-auto shrink-0 text-micro font-mono text-sidebar-foreground/50">
                v{info.version}
              </span>
            )}
            </div>
        )}
      </div>
    </aside>
  );
}

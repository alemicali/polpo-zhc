import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Routes, Route, Navigate, useLocation, useParams } from "react-router-dom";
import { PolpoProvider } from "@polpo-ai/react";
import { EngineIndexProvider } from "@/components/shared/engine-index";
import { AppLayout } from "@/components/layout/app-layout";
import { Loader2 } from "lucide-react";
import { config } from "@/lib/config";
import { ChatProvider } from "@/hooks/chat-provider";

// Lazy-load all pages for code splitting
const DashboardPage = lazy(() => import("@/pages/dashboard").then(m => ({ default: m.DashboardPage })));
const TasksPage = lazy(() => import("@/pages/tasks").then(m => ({ default: m.TasksPage })));
const TaskDetailPage = lazy(() => import("@/pages/task-detail").then(m => ({ default: m.TaskDetailPage })));
const MissionsPage = lazy(() => import("@/pages/missions").then(m => ({ default: m.MissionsPage })));
const MissionDetailPage = lazy(() => import("@/pages/mission-detail").then(m => ({ default: m.MissionDetailPage })));
const AgentsPage = lazy(() => import("@/pages/agents").then(m => ({ default: m.AgentsPage })));
const WorldPage = lazy(() => import("@/pages/world").then(m => ({ default: m.WorldPage })));
const ConnectorsPage = lazy(() => import("@/pages/connectors").then(m => ({ default: m.ConnectorsPage })));
const ComputersPage = lazy(() => import("@/pages/computers").then(m => ({ default: m.ComputersPage })));
const ComputerDetailPage = lazy(() => import("@/pages/computer-detail").then(m => ({ default: m.ComputerDetailPage })));
const ComputerImagesPage = lazy(() => import("@/pages/computer-images").then(m => ({ default: m.ComputerImagesPage })));
const ComputerImageDetailPage = lazy(() => import("@/pages/computer-image-detail").then(m => ({ default: m.ComputerImageDetailPage })));
const AgentDetailPage = lazy(() => import("@/pages/agent-detail").then(m => ({ default: m.AgentDetailPage })));
const AgentTalkPage = lazy(() => import("@/pages/agent-talk").then(m => ({ default: m.AgentTalkPage })));
const BenchmarksPage = lazy(() => import("@/pages/benchmarks").then(m => ({ default: m.BenchmarksPage })));
const PlaygroundPage = lazy(() => import("@/pages/playground").then(m => ({ default: m.PlaygroundPage })));
const EventsPage = lazy(() => import("@/pages/activity").then(m => ({ default: m.EventsPage })));
const ChatPage = lazy(() => import("@/pages/chat").then(m => ({ default: m.ChatPage })));
const ChangelogPage = lazy(() => import("@/pages/changelog").then(m => ({ default: m.ChangelogPage })));
const MemoryPage = lazy(() => import("@/pages/memory").then(m => ({ default: m.MemoryPage })));

const NotificationsPage = lazy(() => import("@/pages/notifications").then(m => ({ default: m.NotificationsPage })));
const ApprovalsPage = lazy(() => import("@/pages/approvals").then(m => ({ default: m.ApprovalsPage })));
const PlaybooksPage = lazy(() => import("@/pages/playbooks").then(m => ({ default: m.PlaybooksPage })));
const PlaybookDetailPage = lazy(() => import("@/pages/playbook-detail").then(m => ({ default: m.PlaybookDetailPage })));
const WhatsAppPage = lazy(() => import("@/pages/whatsapp").then(m => ({ default: m.WhatsAppPage })));
const ConfigPage = lazy(() => import("@/pages/config").then(m => ({ default: m.ConfigPage })));
const SkillsPage = lazy(() => import("@/pages/skills").then(m => ({ default: m.SkillsPage })));
const SkillDetailPage = lazy(() => import("@/pages/skill-detail").then(m => ({ default: m.SkillDetailPage })));
const SchedulesPage = lazy(() => import("@/pages/schedules").then(m => ({ default: m.SchedulesPage })));
const TriggersPage = lazy(() => import("@/pages/triggers").then(m => ({ default: m.TriggersPage })));
const EndpointsPage = lazy(() => import("@/pages/endpoints").then(m => ({ default: m.EndpointsPage })));
const DecisionsPage = lazy(() => import("@/pages/decisions").then(m => ({ default: m.DecisionsPage })));
const MediaPage = lazy(() => import("@/pages/media").then(m => ({ default: m.MediaPage })));
const CostsPage = lazy(() => import("@/pages/costs").then(m => ({ default: m.CostsPage })));

const FilesPage = lazy(() => import("@/pages/files").then(m => ({ default: m.FilesPage })));
const BrowserPage = lazy(() => import("@/pages/browser").then(m => ({ default: m.BrowserPage })));
const AgentBrowserLivePage = lazy(() => import("@/pages/agent-browser-live").then(m => ({ default: m.AgentBrowserLivePage })));
const AppsPage = lazy(() => import("@/pages/apps").then(m => ({ default: m.AppsPage })));
const DataPage = lazy(() => import("@/pages/data").then(m => ({ default: m.DataPage })));
const ArtifactGenerationPage = lazy(() => import("@/components/artifacts/artifact-generation").then(m => ({ default: m.ArtifactGenerationPage })));
const ArtifactsPage = lazy(() => import("@/pages/artifacts").then(m => ({ default: m.ArtifactsPage })));
const CompanyBrainPage = lazy(() => import("@/pages/company-brain").then(m => ({ default: m.CompanyBrainPage })));
const SetupPage = lazy(() => import("@/pages/setup").then(m => ({ default: m.SetupPage })));
const LoginPage = lazy(() => import("@/pages/login").then(m => ({ default: m.LoginPage })));

/** /views and /views?view=<id> (the former Views) → the artifacts of type view. */
function ViewsRedirect() {
  const view = new URLSearchParams(useLocation().search).get("view");
  return <Navigate to={view ? `/artifacts/${encodeURIComponent(`view:${view}`)}` : "/artifacts?type=view"} replace />;
}

// Check if server is in setup mode — blocks all rendering until resolved
function SetupModeRedirect({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const [state, setState] = useState<"loading" | "ready">("loading");
  const [message, setMessage] = useState("Connecting to Polpo...");
  const [redirectTo, setRedirectTo] = useState<string | null>(null);
  const validatedRef = useRef(false);
  const isPublicRoute = location.pathname === "/setup" || location.pathname === "/login";

  // Keep the bootstrap gate alive until the server answers. In hosted deploys the
  // UI container can become reachable before the server container; giving up on
  // the first failed status call drops users into the app with a permanent
  // "Connecting..." sidebar instead of routing them to setup/login.
  useEffect(() => {
    if (isPublicRoute) {
      validatedRef.current = false;
      setRedirectTo(null);
      setState("ready");
      return;
    }
    if (validatedRef.current) return;

    const next = `${location.pathname}${location.search}${location.hash}`;
    const loginPath = `/login?next=${encodeURIComponent(next === "/" ? "/chat" : next)}`;

    let cancelled = false;
    let retry: number | undefined;
    let attempt = 0;

    const check = async () => {
      try {
        const res = await fetch(`${config.baseUrl}/api/v1/config/status`, { credentials: "include" });
        const r = await res.json();
        if (cancelled) return;

        if (!r?.ok) {
          throw new Error(r?.error || "Could not read setup status.");
        }

        const auth = r.data?.auth;
        if (!r.data?.initialized || (auth?.enabled && !auth.configured)) {
          setRedirectTo("/setup");
          setState("ready");
          return;
        }

        if (auth?.enabled) {
          const authStatus = await fetch(`${config.baseUrl}/api/v1/auth/instance/status`, { credentials: "include" })
            .then((res) => res.json())
            .catch(() => null);
          if (cancelled) return;
          if (authStatus?.ok && !authStatus.data.authenticated) {
            setRedirectTo(loginPath);
            setState("ready");
            return;
          }
          if (!authStatus?.ok) {
            setRedirectTo(loginPath);
            setState("ready");
            return;
          }
        }
        validatedRef.current = true;
        setRedirectTo(null);
        setState("ready");
      } catch {
        if (cancelled) return;
        attempt += 1;
        setMessage(attempt > 4 ? "Still waiting for the Polpo server..." : "Connecting to Polpo...");
        retry = window.setTimeout(check, Math.min(500 * attempt, 2500));
      }
    };

    check();

    return () => {
      cancelled = true;
      if (retry) window.clearTimeout(retry);
    };
  // Revalidate only when entering the authenticated app from setup/login.
  // Normal in-app navigation must not add a blocking status round-trip.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPublicRoute]);

  // Block rendering only during the initial setup check
  if (state === "loading") {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        <p className="text-sm text-muted-foreground">{message}</p>
      </div>
    );
  }

  if (redirectTo) {
    return <Navigate to={redirectTo} replace />;
  }

  return <>{children}</>;
}

/** Groups now live inside the chat: /groups → /chat, /groups/:roomId → /chat?room=:roomId. */
function GroupsRedirect() {
  const { roomId } = useParams<{ roomId?: string }>();
  return <Navigate to={roomId ? `/chat?room=${encodeURIComponent(roomId)}` : "/chat"} replace />;
}

function PageLoader() {
  return (
    <div className="flex items-center justify-center flex-1">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  );
}

function AuthenticatedApp() {
  return (
    <PolpoProvider
      baseUrl={config.baseUrl}
      apiKey={config.apiKey}
    >
      <EngineIndexProvider>
        <ChatProvider>
          <AppLayout />
        </ChatProvider>
      </EngineIndexProvider>
    </PolpoProvider>
  );
}

export function App() {
  return (
    <SetupModeRedirect>
      <Routes>
        {/* Setup wizard — full-screen, no sidebar */}
        <Route path="setup" element={<Suspense fallback={<PageLoader />}><SetupPage /></Suspense>} />
        <Route path="login" element={<Suspense fallback={<PageLoader />}><LoginPage /></Suspense>} />

        {/* Main app with sidebar layout */}
        <Route element={<AuthenticatedApp />}>
          <Route index element={<Navigate to="/chat" replace />} />
          <Route path="dashboard" element={<Suspense fallback={<PageLoader />}><DashboardPage /></Suspense>} />
          <Route path="tasks" element={<Suspense fallback={<PageLoader />}><TasksPage /></Suspense>} />
          <Route path="tasks/:taskId" element={<Suspense fallback={<PageLoader />}><TaskDetailPage /></Suspense>} />
          <Route path="missions" element={<Suspense fallback={<PageLoader />}><MissionsPage /></Suspense>} />
          <Route path="missions/:missionId" element={<Suspense fallback={<PageLoader />}><MissionDetailPage /></Suspense>} />
          <Route path="agents" element={<Suspense fallback={<PageLoader />}><AgentsPage /></Suspense>} />
          <Route path="3d" element={<Suspense fallback={<PageLoader />}><WorldPage /></Suspense>} />
          <Route path="agents/:name" element={<Suspense fallback={<PageLoader />}><AgentDetailPage /></Suspense>} />
          <Route path="connectors" element={<Suspense fallback={<PageLoader />}><ConnectorsPage /></Suspense>} />
          <Route path="computers" element={<Suspense fallback={<PageLoader />}><ComputersPage /></Suspense>} />
          <Route path="computers/images" element={<Suspense fallback={<PageLoader />}><ComputerImagesPage /></Suspense>} />
          <Route path="computers/images/:id" element={<Suspense fallback={<PageLoader />}><ComputerImageDetailPage /></Suspense>} />
          <Route path="computers/:id" element={<Suspense fallback={<PageLoader />}><ComputerDetailPage /></Suspense>} />
          <Route path="agent-talk" element={<Suspense fallback={<PageLoader />}><AgentTalkPage /></Suspense>} />
          <Route path="benchmarks" element={<Suspense fallback={<PageLoader />}><BenchmarksPage /></Suspense>} />
          <Route path="playground" element={<Suspense fallback={<PageLoader />}><PlaygroundPage /></Suspense>} />
          <Route path="skills" element={<Suspense fallback={<PageLoader />}><SkillsPage /></Suspense>} />
          <Route path="skills/:skillName" element={<Suspense fallback={<PageLoader />}><SkillDetailPage /></Suspense>} />
          <Route path="events" element={<Suspense fallback={<PageLoader />}><EventsPage /></Suspense>} />
          <Route path="activity" element={<Navigate to="/events" replace />} />
          <Route path="chat" element={<Suspense fallback={<PageLoader />}><ChatPage /></Suspense>} />
          <Route path="groups" element={<GroupsRedirect />} />
          <Route path="groups/:roomId" element={<GroupsRedirect />} />
          <Route path="changelog" element={<Suspense fallback={<PageLoader />}><ChangelogPage /></Suspense>} />
          <Route path="memory" element={<Suspense fallback={<PageLoader />}><MemoryPage /></Suspense>} />
          <Route path="logs" element={<Navigate to="/events?view=history" replace />} />
          <Route path="notifications" element={<Suspense fallback={<PageLoader />}><NotificationsPage /></Suspense>} />
          <Route path="whatsapp" element={<Suspense fallback={<PageLoader />}><WhatsAppPage /></Suspense>} />
          <Route path="approvals" element={<Suspense fallback={<PageLoader />}><ApprovalsPage /></Suspense>} />
          <Route path="playbooks" element={<Suspense fallback={<PageLoader />}><PlaybooksPage /></Suspense>} />
          <Route path="playbooks/:name" element={<Suspense fallback={<PageLoader />}><PlaybookDetailPage /></Suspense>} />
          <Route path="schedules" element={<Suspense fallback={<PageLoader />}><SchedulesPage /></Suspense>} />
          <Route path="triggers" element={<Suspense fallback={<PageLoader />}><TriggersPage /></Suspense>} />
          <Route path="endpoints" element={<Suspense fallback={<PageLoader />}><EndpointsPage /></Suspense>} />
          <Route path="decisions" element={<Suspense fallback={<PageLoader />}><DecisionsPage /></Suspense>} />
          <Route path="media" element={<Suspense fallback={<PageLoader />}><MediaPage /></Suspense>} />
          <Route path="costs" element={<Suspense fallback={<PageLoader />}><CostsPage /></Suspense>} />
          <Route path="config" element={<Suspense fallback={<PageLoader />}><ConfigPage /></Suspense>} />
          <Route path="files" element={<Suspense fallback={<PageLoader />}><FilesPage /></Suspense>} />
          <Route path="browser" element={<Suspense fallback={<PageLoader />}><BrowserPage /></Suspense>} />
          <Route path="apps" element={<Suspense fallback={<PageLoader />}><AppsPage /></Suspense>} />
          <Route path="apps/:appId" element={<Suspense fallback={<PageLoader />}><AppsPage /></Suspense>} />
          <Route path="data" element={<Suspense fallback={<PageLoader />}><DataPage /></Suspense>} />
          {/* volumes (buckets included) are managed in Files */}
          <Route path="storage" element={<Navigate to="/files" replace />} />
          <Route path="artifacts" element={<Suspense fallback={<PageLoader />}><ArtifactsPage /></Suspense>} />
          <Route path="artifacts/preparing/:toolId" element={<Suspense fallback={<PageLoader />}><ArtifactGenerationPage /></Suspense>} />
          <Route path="artifacts/:artifactId" element={<Suspense fallback={<PageLoader />}><ArtifactsPage /></Suspense>} />
          {/* the former Views are artifacts of type "view" */}
          <Route path="views" element={<ViewsRedirect />} />
          <Route path="brain" element={<Suspense fallback={<PageLoader />}><CompanyBrainPage /></Suspense>} />
          <Route path="agent-live" element={<Suspense fallback={<PageLoader />}><AgentBrowserLivePage /></Suspense>} />
          <Route path="terminal" element={<></>} />
          <Route path="coding" element={<></>} />
        </Route>
      </Routes>
    </SetupModeRedirect>
  );
}

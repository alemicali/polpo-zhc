import { computeTaskTiming, formatTimingMs } from "@polpo-ai/core/task-timing";
import { useMemo, useState, memo } from "react";
import { useParams, useNavigate, useSearchParams, Link } from "react-router-dom";
import { OriginLink } from "@/components/triggers/origin-link";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Loader2,
  RotateCcw,
  XCircle,
  RefreshCw,
  ChevronDown,
  Eye,
  Star,
  Bot,
  GitBranch,
  FileText,
  Wrench,
  Timer,
  ArrowUpCircle,
  Terminal,
  Activity,
  FileEdit,
  Zap,
  Hash,
  Target,
  Copy,
  Check,
  FileCode,
  Scale,
  Package,
  Image,
  FileAudio,
  Link2,
  FileJson,
  File,
  Download,
  ArrowRightLeft,
  Search,
  MessageSquare,
  AlertCircle,
  FolderOpen,
  Bell,
  Send,
  History,
  ListTree,
  MessagesSquare,
} from "lucide-react";
import { MessageResponse } from "@/components/ai-elements/message";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { FilePreviewDialog } from "@/components/shared/file-preview";
import { fileReadUrl, previewCategory } from "@/components/shared/file-preview-utils";
import { useFilePreview } from "@/components/shared/use-file-preview";
import { TaskApprovalPanel } from "@/components/approvals/approval-panels";
import { ToolResultArtifacts } from "@/components/shared/tool-result-artifacts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useTask, useTasks, useTasksByIds, useProcesses, useTaskActivity, useTaskDirections, useAssessmentProgress, useAgents, useMissions, useEngines } from "@polpo-ai/react";
import type { TaskStatus, DimensionScore, CheckResult, ReviewerResult, EvalDimension, AssessmentResult, AssessmentTrigger, AgentConfig, AgentProcess, RunActivityEntry, Task, TaskDirection, UseTaskDirectionsReturn } from "@polpo-ai/react";
import { useAsyncAction, useConfig } from "@/hooks/use-polpo";
import { AppliedRulesPanel } from "@/components/shared/applied-rules-panel";
import type { AnyRule, ScopedRules } from "@/lib/applied-rules";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { RunContextCard, TaskCostBadge } from "@/components/shared/run-context";
import { AgentModelWithEngine, RunModelWithEngine } from "@/components/shared/model-with-engine";
import { ProfileBadge } from "@/components/shared/profile-badge";
import { agentProfileId, profileBadgeInfo, taskProfileOf } from "@/lib/engines";
import { taskCostOf } from "@/lib/task-cost";
import { TaskToolScopeCard } from "@/components/tasks/task-tool-scope";
import { TaskComputerSelect } from "@/components/tasks/task-computer";
import { OutputStorageSelect } from "@/components/shared/output-storage-select";
import { TaskEngineControl } from "@/components/tasks/task-engine";
import { TaskPauseControl, TaskPausedBanner } from "@/components/tasks/task-pause";
import { harnessesApi } from "@/lib/harnesses-api";
import { TaskRateLimitBanner } from "@/components/tasks/task-rate-limit";
import { TaskQueueBanner } from "@/components/tasks/task-queue";
import { TaskExternalBanner } from "@/components/tasks/task-external-claim";
import { TaskCancelledBanner } from "@/components/tasks/task-cancelled";
import { TaskChatView } from "@/components/tasks/task-chat-view";
import { ComputerSidePanel } from "@/components/computer-panel/computer-side-panel";
import { ComputerPanelToggle } from "@/components/computer-panel/computer-panel-toggle";
import { activityFromRunEntries, lastNamedComputer, NOT_A_REMOTE_COMPUTER } from "@/lib/computer-activity";
import { useComputerPanel } from "@/lib/computer-panel-store";
import { SegmentedControl, ToggleGroupItem } from "@/components/ui/toggle-group";
import { groupActivityRuns, type ActivityRunGroup } from "@/lib/task-transcript";
import { defaultTaskTab, parseExecutionView, parseTaskTab, readExecutionView, writeExecutionView, type TaskDetailTab, type TaskExecutionView } from "@/lib/task-execution-view";
import { directionSentMessage, sendTaskDirection, taskSteering } from "@/hooks/use-task-steering";
import { useComputers } from "@/hooks/use-computers";
import { toast } from "sonner";
import { formatDistanceToNow, format } from "date-fns";
import { cn } from "@/lib/utils";
import { taskStatusStyles, taskPhaseStyles, tones, scoreTone } from "@/lib/status-tokens";
import { confidenceText, notReachedOf, notReachedTooltip, taskDisplayStyle } from "@/lib/task-not-reached";
import { PageFill } from "@/components/layout/page-scroll";
import { KillTaskDialog, type KillChoice } from "@/components/tasks/kill-task-dialog";
import { killResultMessage } from "@/lib/kill-result";

// ── Heavy-content helpers ──
//
// Detail tab can carry tens-of-KB stdout/stderr/description blobs. Streamdown
// markdown + Shiki highlighting on every render of these freezes the main
// thread, especially when a parent state change re-mounts the subtree.
// These helpers memoize the markdown parse and gate large content behind
// a "Show full" dialog so the page stays responsive.

const LARGE_TEXT_THRESHOLD = 4000; // chars
const LARGE_TEXT_PREVIEW_LINES = 80;

/**
 * Memoized markdown — re-renders only when the string content changes.
 * Prevents Streamdown from re-parsing on parent re-renders that don't
 * actually touch the body.
 */
const MemoMarkdown = memo(function MemoMarkdown({
  children,
  className,
}: {
  children: string;
  className?: string;
}) {
  return (
    <MessageResponse mode="static" className={className}>
      {children}
    </MessageResponse>
  );
});

/**
 * Renders potentially-large output. Small payloads inline (memoized).
 * Large payloads: tail preview in a plain <pre>, with "Open full" dialog
 * that shows the full content as <pre> (no markdown parse, no Shiki).
 */
const LargeTextBlock = memo(function LargeTextBlock({
  content,
  label,
  tone = "default",
}: {
  content: string;
  label: string;
  tone?: "default" | "error";
}) {
  const isLarge = content.length > LARGE_TEXT_THRESHOLD;
  const lineCount = useMemo(() => content.split("\n").length, [content]);

  const tail = useMemo(() => {
    if (!isLarge) return content;
    const lines = content.split("\n");
    const tailLines = lines.slice(Math.max(0, lines.length - LARGE_TEXT_PREVIEW_LINES));
    return tailLines.join("\n");
  }, [content, isLarge]);

  const preCls = tone === "error"
    ? "text-xs bg-destructive/5 px-4 py-3 whitespace-pre-wrap font-mono text-destructive/80 leading-relaxed"
    : "text-xs bg-muted/30 px-4 py-3 whitespace-pre-wrap font-mono text-foreground/90 leading-relaxed";

  if (!isLarge) {
    if (tone === "error") {
      return <pre className={preCls}>{content}</pre>;
    }
    return (
      <div className="rounded-md border border-border/30 px-4 py-3 bg-muted/20">
        <MemoMarkdown className="text-sm">{content}</MemoMarkdown>
      </div>
    );
  }

  return (
    <div className="rounded-md border border-border/30 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 bg-muted/30 border-b border-border/30 text-micro">
        <span className="text-muted-foreground">
          Showing last {Math.min(LARGE_TEXT_PREVIEW_LINES, lineCount)} of {lineCount.toLocaleString()} lines
          ({(content.length / 1024).toFixed(1)} KB)
        </span>
        <Dialog>
          <DialogTrigger asChild>
            <Button variant="ghost" size="sm" className="h-6 px-2 text-micro gap-1">
              <Eye className="h-3 w-3" /> Open full
            </Button>
          </DialogTrigger>
          <DialogContent className="!max-w-none w-[96vw] h-[92dvh] p-0 flex flex-col gap-0">
            <DialogTitle className="px-5 pt-4 pb-2 text-sm font-semibold flex items-center gap-2">
              <Terminal className="h-4 w-4" /> {label}
              <span className="ml-auto text-micro text-muted-foreground font-normal">
                {lineCount.toLocaleString()} lines · {(content.length / 1024).toFixed(1)} KB
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-micro gap-1 mr-7"
                onClick={() => { navigator.clipboard.writeText(content); toast.success(`${label} copied`); }}
              >
                <Copy className="h-3 w-3" /> Copy all
              </Button>
            </DialogTitle>
            <div className="flex-1 min-h-0 overflow-auto m-0">
              <pre className={cn(preCls, "h-full m-0 rounded-none")}>{content}</pre>
            </div>
          </DialogContent>
        </Dialog>
      </div>
      <pre className={preCls}>{tail}</pre>
    </div>
  );
});

// ── Status config ──

const statusConfig = taskStatusStyles;
const phaseConfig = taskPhaseStyles;

const triggerLabels: Record<AssessmentTrigger, { label: string; color: string }> = {
  initial: { label: "Initial", color: "text-info" },
  reassess: { label: "Re-assessed", color: "text-warning" },
  fix: { label: "After Fix", color: taskPhaseStyles.fix.color },
  retry: { label: "After Retry", color: "text-status-assigned" },
  "auto-correct": { label: "Auto-corrected", color: "text-success" },
  judge: { label: "Judge Review", color: "text-chart-1" },
};

function filesLinkForPath(filePath: string): string | null {
  const normalized = filePath
    .replace(/\\/g, "/")
    .trim();
  if (!normalized) return null;
  const parts = normalized.split("/");
  const dir = parts.length > 1 ? (parts.slice(0, -1).join("/") || "/") : ".";
  const params = new URLSearchParams({ path: dir, highlight: normalized });
  return `/files?${params.toString()}`;
}

function TriggerBadge({ trigger }: { trigger?: AssessmentTrigger }) {
  if (!trigger) return null;
  const cfg = triggerLabels[trigger];
  return (
    <Badge variant="outline" className={cn("text-micro", cfg.color)}>
      {cfg.label}
    </Badge>
  );
}

// ── Copyable ID ──

function CopyableId({ id, label }: { id: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={() => {
        navigator.clipboard.writeText(id);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className="inline-flex items-center gap-1 text-micro font-mono text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
      title={`Copy ${label ?? "ID"}: ${id}`}
    >
      {copied ? <Check className="h-2.5 w-2.5 text-success" /> : <Copy className="h-2.5 w-2.5" />}
      {id.slice(0, 12)}...
    </button>
  );
}

function ScoreBar({ score, label }: { score: number; label: string }) {
  const pct = Math.round(score * 100);
  const color = pct >= 80 ? "bg-success" : pct >= 60 ? "bg-warning" : "bg-destructive";
  return (
    <div className="flex items-center gap-2">
      <span className="text-micro text-muted-foreground w-24 truncate capitalize">{label}</span>
      <div className="flex-1 h-1.5 rounded-pill bg-muted/40 overflow-hidden">
        <div className={cn("h-full rounded-pill transition-all", color)} style={{ width: `${pct}%` }} />
      </div>
      <span className="text-micro font-mono w-8 text-right">{pct}%</span>
    </div>
  );
}

function DimensionScores({ scores }: { scores: DimensionScore[] }) {
  return (
    <div className="space-y-2">
      {scores.map((s) => (
        <div key={s.dimension}>
          <div className="flex items-center gap-2">
            <ScoreBar score={s.score / 5} label={s.dimension} />
            <span className="text-micro text-muted-foreground shrink-0">
              <Scale className="h-2.5 w-2.5 inline mr-0.5" />w:{s.weight}
            </span>
          </div>
          {s.reasoning && (
            <p className="text-caption text-muted-foreground ml-[104px] mt-0.5">
              {s.reasoning}
            </p>
          )}
          {s.evidence && s.evidence.length > 0 && (
            <div className="ml-[104px] mt-1 space-y-0.5">
              {s.evidence.map((e, i) => (
                <div key={i} className="flex items-center gap-2 text-micro">
                  <FileCode className="h-3 w-3 text-muted-foreground shrink-0" />
                  <code className="font-mono text-muted-foreground">{e.file}:{e.line}</code>
                  <span className="text-muted-foreground truncate">{e.note}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// ── Live activity strip ──

function LiveActivityStrip({ process }: { process: AgentProcess }) {
  const { activity } = process;
  if (!activity.lastTool && !activity.lastFile && !activity.summary) {
    return (
      <div className="flex items-center gap-2 px-4 py-2 bg-primary/5 rounded-lg border border-primary/10">
        <div className="h-1.5 w-1.5 rounded-pill bg-primary animate-pulse" />
        <span className="text-xs text-primary">Running...</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3 px-4 py-2 bg-primary/5 rounded-lg border border-primary/10">
      <div className="h-1.5 w-1.5 rounded-pill bg-primary animate-pulse shrink-0" />
      {activity.lastTool && (
        <Badge variant="outline" className="text-micro font-mono px-1.5 py-0 text-primary border-primary/30">
          <Wrench className="h-2.5 w-2.5 mr-0.5" />
          {activity.lastTool}
        </Badge>
      )}
      {activity.lastFile && (
        <span className="text-caption font-mono text-muted-foreground truncate">
          {activity.lastFile.split("/").pop()}
        </span>
      )}
      {activity.summary && !activity.lastTool && (
        <span className="text-xs text-muted-foreground truncate">{activity.summary}</span>
      )}
      <div className="flex items-center gap-3 ml-auto shrink-0">
        {activity.toolCalls > 0 && (
          <span className="text-caption text-muted-foreground flex items-center gap-1">
            <Zap className="h-3 w-3" /> {activity.toolCalls} calls
          </span>
        )}
        {(activity.filesCreated.length + activity.filesEdited.length) > 0 && (
          <span className="text-caption text-muted-foreground flex items-center gap-1">
            <FileEdit className="h-3 w-3" /> {activity.filesCreated.length + activity.filesEdited.length} files
          </span>
        )}
        {(activity.totalTokens ?? 0) > 0 && (
          <span className="text-caption text-muted-foreground flex items-center gap-1">
            {((activity.totalTokens ?? 0) / 1000).toFixed(1)}k tokens
          </span>
        )}
      </div>
    </div>
  );
}

// ── Activity entry ──

function ActivityEntry({ entry }: { entry: RunActivityEntry }) {
  const [open, setOpen] = useState(false);
  if (entry._run) return null;

  // Determine what to show in the collapsed row and in the expanded body
  const isToolUse = entry.type === "tool_use";
  const isToolResult = entry.type === "tool_result";
  const isAssistant = entry.type === "assistant";
  // agent harness runs (Claude Code, Codex, OpenCode) also log lines, reasoning and per-turn usage
  const isLog = entry.type === "log";
  const isUsage = entry.type === "usage";
  const isError = entry.type === "error";

  const eventLabel = entry.event ?? entry.type ?? "unknown";

  // Build expandable content depending on entry type
  let expandContent: string | undefined;
  if (isToolUse && entry.input) {
    expandContent = JSON.stringify(entry.input, null, 2);
  } else if (isToolResult) {
    expandContent = entry.content ?? entry.text;
  } else if (isAssistant) {
    expandContent = entry.text;
  } else if (isUsage) {
    expandContent = JSON.stringify({
      inputTokens: entry.inputTokens, outputTokens: entry.outputTokens, cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens, totalTokens: entry.totalTokens, ...(entry.costUsd !== undefined ? { costUsd: entry.costUsd } : {}),
    }, null, 2);
  } else if ((isLog || isError) && entry.message) {
    expandContent = entry.message;
  } else if (entry.data != null) {
    expandContent = JSON.stringify(entry.data, null, 2);
  } else if (entry.text) {
    expandContent = entry.text;
  } else if (entry.content) {
    expandContent = entry.content;
  }

  const hasPayload = expandContent != null && expandContent.length > 0;

  const getStyle = () => {
    if (entry.event === "direction:applied") return { icon: MessageSquare, color: "text-info", dot: "bg-info" };
    if (entry.event === "checkpoint") return { icon: History, color: "text-success", dot: "bg-success" };
    if (entry.event === "activity") return { icon: Activity, color: "text-info", dot: "bg-info" };
    if (entry.event === "spawning" || entry.event === "spawned") return { icon: Loader2, color: "text-success", dot: "bg-success" };
    if (entry.event === "done") return { icon: CheckCircle2, color: "text-muted-foreground", dot: "bg-muted-foreground" };
    if (entry.event === "error") return { icon: XCircle, color: "text-destructive", dot: "bg-destructive" };
    if (entry.event === "sigterm") return { icon: XCircle, color: "text-warning", dot: "bg-warning" };
    if (entry.type === "stdout") return { icon: Terminal, color: "text-success", dot: "bg-success" };
    if (isError) return { icon: XCircle, color: "text-destructive", dot: "bg-destructive" };
    if (isUsage) return { icon: Activity, color: "text-muted-foreground", dot: "bg-muted-foreground" };
    if (isToolUse) return { icon: Wrench, color: "text-primary", dot: "bg-primary" };
    if (isToolResult && entry.isError) return { icon: XCircle, color: "text-destructive", dot: "bg-destructive" };
    if (isToolResult) return { icon: CheckCircle2, color: "text-success", dot: "bg-success" };
    if (isAssistant) return { icon: Bot, color: "text-info", dot: "bg-info" };
    return { icon: FileText, color: "text-muted-foreground", dot: "bg-muted-foreground" };
  };

  const style = getStyle();
  const Icon = style.icon;

  // Inline summary for the collapsed row
  let inlineSummary: string | undefined;
  if (isToolUse && entry.tool) {
    // Show tool name + short arg hint
    const args = entry.input;
    const hint = args
      ? Object.entries(args)
          .filter(([, v]) => typeof v === "string" && (v as string).length < 80)
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .slice(0, 2)
          .join(", ")
      : "";
    inlineSummary = hint ? `${hint}` : undefined;
  } else if (isToolResult && entry.tool) {
    const preview = (entry.content ?? entry.text ?? "").slice(0, 80).replace(/\n/g, " ");
    inlineSummary = preview || undefined;
  } else if (isAssistant && entry.text) {
    inlineSummary = entry.text.slice(0, 100).replace(/\n/g, " ");
  } else if ((isLog || isError) && entry.message) {
    inlineSummary = entry.message.slice(0, 120).replace(/\n/g, " ");
  } else if (entry.type === "reasoning" && entry.text) {
    inlineSummary = entry.text.slice(0, 100).replace(/\n/g, " ");
  } else if (isUsage) {
    const tokens = entry.totalTokens ?? ((entry.inputTokens ?? 0) + (entry.outputTokens ?? 0));
    inlineSummary = `${(tokens / 1000).toFixed(1)}k tokens${entry.costUsd !== undefined ? ` · $${entry.costUsd.toFixed(4)}` : ""}${entry.harness ? ` · ${entry.harness}` : ""}`;
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <div className={cn(
          "flex items-center gap-2.5 px-3 py-2.5 rounded-md cursor-pointer transition-colors",
          open ? "bg-accent/10" : "hover:bg-accent/20"
        )}>
          <div className={cn("h-2 w-2 rounded-pill shrink-0", style.dot)} />
          <Icon className={cn("h-4 w-4 shrink-0", style.color)} />
          <Badge variant="outline" className="text-xs font-mono px-2 py-0.5 shrink-0">
            {eventLabel}
          </Badge>
          {/* Tool name badge for tool_use / tool_result */}
          {entry.tool && (
            <Badge variant="secondary" className={cn(
              "text-micro font-mono px-1.5 py-0 shrink-0",
              isToolResult && entry.isError && "text-destructive border-destructive/30"
            )}>
              {entry.tool}
            </Badge>
          )}
          {/* a harness's Polpo tool runs on the Polpo server, not in the runtime */}
          {entry.host && (
            <Badge variant="outline" className="text-micro px-1.5 py-0 shrink-0 text-primary border-primary/30" title="Polpo tool: it ran on the Polpo server" data-testid="activity-host-tool">
              Polpo
            </Badge>
          )}
          {/* Inline summary */}
          {inlineSummary && (
            <span className="text-xs text-muted-foreground truncate min-w-0">
              {inlineSummary}
            </span>
          )}
          <span className="text-sm text-muted-foreground ml-auto shrink-0">
            {entry.ts ? new Date(entry.ts).toLocaleTimeString() : ""}
          </span>
          {hasPayload && (
            <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground transition-transform shrink-0", open && "rotate-180")} />
          )}
        </div>
      </CollapsibleTrigger>
      {hasPayload && (
        <CollapsibleContent>
          <div className="ml-7 mr-2 mb-0.5">
            <pre className={cn(
              "text-sm rounded-xs px-3 py-2 whitespace-pre-wrap font-mono overflow-x-auto max-h-56 overflow-y-auto leading-normal border",
              isToolResult && entry.isError
                ? "bg-destructive/5 text-destructive/80 border-destructive/20"
                : "bg-muted/20 text-muted-foreground border-border/30"
            )}>
              {expandContent}
            </pre>
            {isToolResult && !entry.isError && expandContent && (
              <ToolResultArtifacts result={expandContent} className="mt-2" />
            )}
          </div>
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}

type ActivityFilter = "all" | "conversation" | "tools" | "lifecycle";

function activityMatchesFilter(entry: RunActivityEntry, filter: ActivityFilter): boolean {
  if (entry.event === "activity") return false;
  if (filter === "all") return true;
  if (filter === "conversation") {
    return entry.type === "assistant" || entry.type === "tool_use" || entry.type === "tool_result" || entry.type === "reasoning"
      || entry.type === "error" || entry.type === "result" || entry.event === "error" || entry.event === "direction:applied";
  }
  if (filter === "tools") return entry.type === "tool_use" || entry.type === "tool_result";
  return entry.event === "spawning" || entry.event === "spawned" || entry.event === "done"
    || entry.event === "sigterm" || entry.event === "error" || entry.event === "checkpoint" || entry.type === "log" || entry.type === "usage";
}

function ActivityRunHeader({
  run,
  totalRuns,
  isActive,
}: {
  run: ActivityRunGroup;
  totalRuns: number;
  isActive?: boolean;
}) {
  const isLatest = run.attempt === totalRuns;
  const done = [...run.entries].reverse().find((entry) => entry.event === "done");
  const doneData = done?.data && typeof done.data === "object"
    ? done.data as { status?: string }
    : undefined;
  const status = isLatest && isActive ? "running" : doneData?.status;
  const startedAt = run.header?.startedAt;

  return (
    <div className="sticky top-0 z-10 flex min-h-9 items-center gap-2 border-y border-border bg-background/95 px-3 py-2 backdrop-blur-surface">
      <GitBranch className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="text-xs font-semibold text-foreground">Run {run.attempt}</span>
      {isLatest && totalRuns > 1 && (
        <span className="text-micro font-medium uppercase text-primary">Latest</span>
      )}
      {status && (
        <span className="flex items-center gap-1 text-micro capitalize text-muted-foreground">
          <span className={cn(
            "h-1.5 w-1.5 rounded-pill",
            status === "running" ? "bg-success animate-pulse"
              : status === "completed" ? "bg-success"
                : status === "failed" || status === "killed" ? "bg-destructive" : "bg-muted-foreground",
          )} />
          {status}
        </span>
      )}
      <span className="ml-auto truncate text-micro text-muted-foreground">
        {run.header?.agentName && <span className="mr-2">{run.header.agentName}</span>}
        {startedAt ? format(new Date(startedAt), "MMM d, yyyy HH:mm:ss") : run.header?.runId?.slice(0, 8)}
      </span>
    </div>
  );
}

type TaskActivity = ReturnType<typeof useTaskActivity>;

function ActivityPanel({ activity, isActive }: { activity: TaskActivity; isActive?: boolean }) {
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const { entries, isLoading, error, refetch } = activity;
  const [handleActivityRefresh, isActivityRefreshing] = useAsyncAction(async () => {
    await refetch();
  });

  const stats = entries.reduce((acc, e) => {
    if (e.event === "activity") acc.snapshots++;
    if (e.type === "assistant") acc.assistant++;
    if (e.type === "tool_use") acc.tools++;
    if (e.type === "tool_result") acc.results++;
    if (e.event === "direction:applied") acc.directions++;
    if (e.event === "error" || e.type === "error") acc.errors++;
    if (e.event === "spawning" || e.event === "spawned" || e.event === "done" || e.event === "sigterm" || e.event === "checkpoint") acc.lifecycle++;
    return acc;
  }, { snapshots: 0, assistant: 0, tools: 0, results: 0, directions: 0, errors: 0, lifecycle: 0 });

  const activityRuns = groupActivityRuns(entries);
  const filteredRuns = activityRuns
    .map((run) => ({ ...run, entries: run.entries.filter((entry) => activityMatchesFilter(entry, filter)) }))
    .filter((run) => run.entries.length > 0);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-5 w-5 animate-spin text-primary" />
      </div>
    );
  }

  if (error || entries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
        <Activity className="h-8 w-8 mb-2 opacity-40" />
        <p className="text-sm">{error ? "Failed to load activity" : "No activity history yet"}</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-3">
      {/* Filter bar + stats */}
      <div className="flex items-center justify-between shrink-0">
        <div className="flex items-center gap-1.5">
          {(
            [
              { key: "all", label: "All", icon: Hash, count: entries.filter(e => !e._run && e.event !== "activity").length },
              { key: "conversation", label: "Conversation", icon: Bot, count: stats.assistant + stats.tools + stats.results + stats.directions },
              { key: "tools", label: "Tools", icon: Wrench, count: stats.tools },
              { key: "lifecycle", label: "Lifecycle", icon: Activity, count: stats.lifecycle },
            ] as const
          ).map(({ key, label, icon: FIcon, count }) => (
            <Button
              key={key}
              variant={filter === key ? "secondary" : "ghost"}
              size="sm"
              className={cn("text-xs h-7 px-2.5 gap-1.5", filter === key && "font-medium")}
              onClick={() => setFilter(key)}
            >
              <FIcon className="h-3 w-3" />
              {label}
              <span className="text-micro text-muted-foreground">{count}</span>
            </Button>
          ))}
          {stats.errors > 0 && (
            <span className="text-xs text-destructive flex items-center gap-1 ml-2">
              <XCircle className="h-3.5 w-3.5" /> {stats.errors} errors
            </span>
          )}
        </div>
        <Button variant="ghost" size="sm" onClick={handleActivityRefresh} disabled={isActivityRefreshing}>
          <RefreshCw className={cn("h-3.5 w-3.5", isActivityRefreshing && "animate-spin")} />
        </Button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto pr-1">
        <div className="space-y-3">
          {[...filteredRuns].reverse().map((run) => (
            <section key={run.header?.runId ?? `legacy-${run.attempt}`} aria-label={`Run ${run.attempt}`}>
              <ActivityRunHeader run={run} totalRuns={activityRuns.length} isActive={isActive} />
              <div className="space-y-0.5 py-1">
                {[...run.entries].reverse().map((entry, index) => (
                  <ActivityEntry
                    key={`${run.header?.runId ?? run.attempt}-${entry.ts}-${entry.type ?? entry.event}-${index}`}
                    entry={entry}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── Assessment history row (compact, collapsible) ──

function AssessmentHistoryRow({ assessment, index }: { assessment: AssessmentResult; index: number }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <div className={cn(
          "flex items-center gap-2 px-3 py-2 rounded-md cursor-pointer transition-colors",
          open ? "bg-accent/10" : "hover:bg-accent/20"
        )}>
          <span className="text-micro text-muted-foreground w-5 text-center shrink-0">#{index + 1}</span>
          {assessment.passed ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0" />
          ) : (
            <XCircle className="h-3.5 w-3.5 text-destructive shrink-0" />
          )}
          <TriggerBadge trigger={assessment.trigger} />
          {assessment.globalScore != null && (
            <span className="text-xs font-mono">{assessment.globalScore.toFixed(1)}/5</span>
          )}
          <span className="text-caption text-muted-foreground ml-auto shrink-0">
            {assessment.timestamp ? formatDistanceToNow(new Date(assessment.timestamp), { addSuffix: true }) : ""}
          </span>
          <ChevronDown className={cn("h-3 w-3 text-muted-foreground transition-transform shrink-0", open && "rotate-180")} />
        </div>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="ml-8 mr-2 mb-2 space-y-3 pt-1">
          {assessment.checks.length > 0 && (
            <div className="space-y-1.5">
              {assessment.checks.map((c: CheckResult, i: number) => (
                <div key={i} className="space-y-1">
                  <div className="flex items-center gap-2 text-xs">
                    {c.passed ? (
                      <CheckCircle2 className="h-3 w-3 text-success shrink-0" />
                    ) : (
                      <XCircle className="h-3 w-3 text-destructive shrink-0" />
                    )}
                    <Badge variant="outline" className="text-micro font-mono px-1 py-0">{c.type}</Badge>
                    <span className="text-muted-foreground">{c.message}</span>
                    {c.globalScore != null && (
                      <span className="text-micro font-mono text-muted-foreground ml-auto">{c.globalScore.toFixed(2)}/5</span>
                    )}
                  </div>
                  {c.details && <p className="text-micro text-muted-foreground ml-5">{c.details}</p>}
                  {c.scores && c.scores.length > 0 && (
                    <div className="ml-5">
                      <DimensionScores scores={c.scores} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {assessment.scores && assessment.scores.length > 0 && (
            <DimensionScores scores={assessment.scores} />
          )}
          {assessment.llmReview && (
            <p className="text-xs text-muted-foreground line-clamp-4">{assessment.llmReview.slice(0, 300)}</p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

const directionStatusStyle: Record<TaskDirection["status"], string> = {
  queued: "bg-warning",
  delivered: "bg-info",
  applied: "bg-success",
  failed: "bg-destructive",
};

function TaskDirectionComposer({ task, process, taskDirections }: { task: Task; process?: AgentProcess; taskDirections: UseTaskDirectionsReturn }) {
  const [message, setMessage] = useState("");
  const [confirmSideEffects, setConfirmSideEffects] = useState(false);
  const steering = taskSteering(task, process);
  const { isLive, isStopping, isAvailable, needsConfirmation, actionLabel } = steering;
  const { directions, isSending, sendDirection } = taskDirections;

  if (!isAvailable) return null;

  const canSend = message.trim().length > 0
    && !isSending
    && !isStopping
    && (!needsConfirmation || confirmSideEffects);

  const submit = async () => {
    if (!canSend) return;
    try {
      const result = await sendTaskDirection(steering, sendDirection, message, confirmSideEffects);
      setMessage("");
      setConfirmSideEffects(false);
      toast.success(directionSentMessage(result));
    } catch (cause) {
      toast.error((cause as Error).message);
    }
  };

  const recentDirections = directions.slice(-3).reverse();

  return (
    <section className="shrink-0 border-y border-border/50 bg-muted/10 px-3 py-3" aria-label="Task direction">
      <div className="flex items-start gap-3">
        <MessageSquare className="mt-2 h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <Textarea
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder={isLive ? "Steer the current run..." : "Continue with a new direction..."}
            className="min-h-10 max-h-28 resize-y bg-background/50 text-sm"
            maxLength={8_000}
            disabled={isStopping}
          />
          <div className="mt-2 flex min-h-7 flex-wrap items-center gap-x-3 gap-y-2">
            {needsConfirmation && (
              <label className="flex items-center gap-2 text-xs text-warning">
                <input
                  type="checkbox"
                  checked={confirmSideEffects}
                  onChange={(event) => setConfirmSideEffects(event.target.checked)}
                  className="h-3.5 w-3.5 accent-warning"
                />
                External actions may repeat
              </label>
            )}
            {isStopping && (
              <span className="text-xs text-muted-foreground">Waiting for the runner to stop</span>
            )}
            <Button
              size="sm"
              className="ml-auto h-7 gap-1.5 px-2.5 text-xs"
              disabled={!canSend}
              onClick={() => void submit()}
            >
              {isSending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              {actionLabel}
            </Button>
          </div>
        </div>
      </div>
      {recentDirections.length > 0 && (
        <div className="mt-2 ml-7 flex flex-col gap-1 border-t border-border/40 pt-2">
          {recentDirections.map((direction) => (
            <div key={direction.id} className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
              <span className={cn("h-1.5 w-1.5 shrink-0 rounded-pill", directionStatusStyle[direction.status])} />
              <span className="shrink-0 font-medium uppercase text-foreground/60">{direction.mode.replace("_", " ")}</span>
              <span className="truncate">{direction.message}</span>
              <span className="ml-auto shrink-0 capitalize">{direction.status}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ── Main page ──

export function TaskDetailPage() {
  const { taskId } = useParams<{ taskId: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { task, isLoading, error, updateTask, setEngineOverride, retryTask, killTask, pauseTask, resumeTask, reassessTask, queueTask } = useTask(taskId ?? "");
  // The task's mission siblings (its dependents for the Kill dialog, most dependencies): a
  // server-filtered page, never the whole list. A task without a mission sees what the store holds.
  const { tasks: siblingTasks } = useTasks(task?.group ? { group: task.group } : undefined, { enabled: !!task?.group, limit: 500 });
  // dependencies not among them (another mission's, or none's): fetched by id
  const { tasks: depTasks } = useTasksByIds(task?.dependsOn ?? []);
  const allTasks = useMemo(() => {
    const extra = [...depTasks.values()].filter((d) => !siblingTasks.some((t) => t.id === d.id));
    return extra.length > 0 ? [...siblingTasks, ...extra] : siblingTasks;
  }, [siblingTasks, depTasks]);
  const { processes } = useProcesses();
  const { agents } = useAgents();
  const { engines } = useEngines();
  const { progress: assessmentProgress, isAssessing, checks: assessmentChecks } = useAssessmentProgress(taskId ?? "");

  // Resolve dependsOn IDs to task titles
  const depTitleMap: Record<string, string> = {};
  if (task?.dependsOn) {
    for (const depId of task.dependsOn) {
      const dep = allTasks.find(t => t.id === depId);
      if (dep) depTitleMap[depId] = dep.title;
    }
  }
  const process = task ? processes.find(p => p.taskId === task.id) : undefined;
  const agentConfig = task ? agents.find(a => a.name === task.assignTo) : undefined;
  const identity = agentConfig?.identity;

  const [actionPending, setActionPending] = useState<string | null>(null);
  // Kill asks first: the tasks that depend on it go with it unless kept pending (KillTaskDialog)
  const [killOpen, setKillOpen] = useState(false);
  const confirmKill = async (choice: KillChoice) => {
    setKillOpen(false);
    if (actionPending) return;
    setActionPending("Killed");
    try {
      const r = await killTask(choice.reason, { cascade: choice.cascade });
      toast.success(killResultMessage(r));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setActionPending(null);
    }
  };
  const handleAction = async (action: () => Promise<unknown>, label: string) => {
    if (actionPending) return;
    setActionPending(label);
    try {
      await action();
      toast.success(label);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setActionPending(null);
    }
  };

  // The tab the page opens on (no ?tab=) follows the status the task had when it was opened, and
  // stays put while the page is open: a run that ends doesn't pull the reader off Execution, nor
  // one that starts off Details. Another task (navigation) gets its own.
  const [openedOn, setOpenedOn] = useState<{ taskId: string; tab: TaskDetailTab } | null>(null);
  if (task && openedOn?.taskId !== task.id) setOpenedOn({ taskId: task.id, tab: defaultTaskTab(task.status) });

  // The run's activity (Execution and the computer and browser panel): live while it runs
  const taskActive = task?.status === "in_progress" || task?.status === "assigned";
  const activity = useTaskActivity(taskId ?? null, { pollIntervalMs: taskActive ? 1000 : 0 });
  const panelItems = useMemo(() => activityFromRunEntries(activity.entries, taskActive), [activity.entries, taskActive]);
  const panelLive = panelItems.some((i) => i.state === "running");
  const panel = useComputerPanel(taskId ? `task:${taskId}` : null, { count: panelItems.length, live: panelLive }, !activity.isLoading);

  // ── File preview state ──
  const { previewState, openPreview, closePreview } = useFilePreview();
  // the run card shows the computer's live status (cached state: no provider call)
  const { computers } = useComputers({ live: false });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (error || !task) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 text-muted-foreground">
        <AlertTriangle className="h-10 w-10 opacity-40" />
        <p className="text-sm">Task not found</p>
        <Button variant="outline" size="sm" onClick={() => navigate("/tasks")}>
          <ArrowLeft className="h-3.5 w-3.5 mr-1.5" />
          Back to Tasks
        </Button>
      </div>
    );
  }

  // a decision took another branch: "Not reached" (closed without running), never done
  const skip = notReachedOf(task);
  const cfg = skip ? taskDisplayStyle(task) : statusConfig[task.status];
  const StatusIcon = cfg.icon;
  const assessment = task.result?.assessment;
  const phase = task.phase && task.phase !== "execution" ? phaseConfig[task.phase] : null;
  // what every run cost in all (retries, continuations, directions), not just the latest
  const totalCost = taskCostOf(task);

  // Show dedicated Assessment tab when we have rich review data (exploration traces)
  // OR when an assessment is actively running (review state / live progress)
  const hasExplorationData = assessment?.checks.some(c =>
    c.type === "llm_review" && c.reviewers?.some(r => r.exploration),
  ) ?? false;
  const isReviewing = task.status === "review" || isAssessing;
  const showAssessmentTab = (!!assessment && hasExplorationData) || isReviewing;

  // ?tab= deep links (older links: detail, activity); the assessment tab only while it exists.
  // Without one: Execution for a running task, Details otherwise (as it was when opened).
  const requestedTab = parseTaskTab(searchParams.get("tab"));
  const openingTab = openedOn?.taskId === task.id ? openedOn.tab : defaultTaskTab(task.status);
  const activeTab: TaskDetailTab = requestedTab === "assessment" && !showAssessmentTab
    ? "details"
    : requestedTab ?? openingTab;
  const setTab = (value: string) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.set("tab", value);
      if (value !== "execution") next.delete("view");
      return next;
    }, { replace: true });
  };

  // the computer the latest run used (a remote one: its live view), else the one its calls named
  const runComputer = task.runs?.at(-1)?.computer;
  const panelComputerId = runComputer && !NOT_A_REMOTE_COMPUTER.has(runComputer.id) ? runComputer.id : lastNamedComputer(panelItems) ?? runComputer?.id;

  return (
    <PageFill className="flex-row">
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      <KillTaskDialog target={killOpen ? { id: task.id, title: task.title, status: task.status } : null} tasks={allTasks}
        onCancel={() => setKillOpen(false)} onConfirm={(choice) => void confirmKill(choice)} />
      {/* Slim header: back, title, status, the actions. Everything else is in Details. */}
      <div className="flex items-start justify-between gap-2 shrink-0" data-testid="task-header">
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
          <Button variant="ghost" size="sm" onClick={() => navigate("/tasks")} className="shrink-0" aria-label="Back to tasks">
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-lg", cfg.bg)}>
            <StatusIcon className={cn("h-4 w-4", cfg.color, task.status === "in_progress" && "animate-spin")} />
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h1 className="font-heading min-w-0 truncate text-h3 sm:text-h2">{task.title}</h1>
            <Badge variant="outline" className={cn("text-xs shrink-0 border-border/40", cfg.color, skip && "border-dashed")} data-testid="task-status-badge" title={skip ? notReachedTooltip(skip) : undefined}>{cfg.label}</Badge>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
          <ComputerPanelToggle open={panel.open} count={panelItems.length} live={panelLive} onToggle={panel.toggle} />
          {task.status === "draft" && (
            <Button variant="outline" size="sm" disabled={!!actionPending} onClick={() => handleAction(queueTask, "Queued")}>
              {actionPending === "Queued" ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Zap className="h-3.5 w-3.5 mr-1.5" />} Queue
            </Button>
          )}
          {(task.status === "failed" || task.status === "cancelled") && (
            <Button variant="outline" size="sm" disabled={!!actionPending} onClick={() => handleAction(retryTask, "Retried")}>
              {actionPending === "Retried" ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5 mr-1.5" />} Retry
            </Button>
          )}
          <TaskPauseControl
            task={task}
            disabled={!!actionPending}
            onPause={async (reason) => { await pauseTask(reason); toast.success("Paused"); }}
            onResume={async (message) => { await resumeTask(message); toast.success("Resumed"); }}
          />
          {/* Status change dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" disabled={!!actionPending}>
                <ArrowRightLeft className="h-3.5 w-3.5 mr-1.5" /> Status
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {(["pending", "assigned", "in_progress", "review", "done", "failed", "cancelled"] as TaskStatus[])
                .filter(s => s !== task.status)
                .map(s => (
                  <DropdownMenuItem
                    key={s}
                    onSelect={() => handleAction(() => updateTask({ status: s }), `Status → ${s}`)}
                    className="text-xs capitalize"
                  >
                    {s.replace(/_/g, " ")}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {(task.status === "in_progress" || task.status === "assigned") && (
            <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" disabled={!!actionPending} onClick={() => setKillOpen(true)}>
              {actionPending === "Killed" ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5 mr-1.5" />} Kill
            </Button>
          )}
          {(task.status === "failed" || (task.status === "done" && assessment?.globalScore != null && assessment.globalScore < 0.8)) && (
            <Button variant="outline" size="sm" disabled={!!actionPending} onClick={() => handleAction(reassessTask, "Re-assessed")}>
              {actionPending === "Re-assessed" ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1.5" />} Re-assess
            </Button>
          )}
        </div>
      </div>

      {/* Paused: why, who, when (and what resumes it) */}
      <TaskPausedBanner task={task} className="shrink-0" onAutoResume={(at) => harnessesApi.taskAutoResume(task.id, at)} />
      <TaskRateLimitBanner task={task} className="shrink-0" />
      <TaskQueueBanner task={task} className="shrink-0" />
      {/* an external agent's task: waiting for an outside worker, or who claimed it and when */}
      <TaskExternalBanner task={task} agentEngine={agentConfig?.engine} className="shrink-0" />
      <TaskCancelledBanner task={task} className="shrink-0" />

      {/* Content — tabs: Assessment (conditional) | Details | Execution | Rules */}
      <Tabs value={activeTab} onValueChange={setTab} className="flex flex-col flex-1 min-h-0">
        {/* The bar never scrolls vertically (overflow-x alone makes overflow-y auto too): on a
            narrow screen it scrolls sideways; only the tab content below scrolls. */}
        <TabsList className="shrink-0 w-fit max-w-full justify-start overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>[data-slot=tabs-trigger]]:shrink-0" data-testid="task-tabs-list">
          {showAssessmentTab && <TabsTrigger value="assessment"><Scale className="h-3 w-3" /> Assessment</TabsTrigger>}
          <TabsTrigger value="details"><FileText className="h-3 w-3" /> Details</TabsTrigger>
          <TabsTrigger value="execution"><Activity className="h-3 w-3" /> Execution</TabsTrigger>
          <TabsTrigger value="rules"><Bell className="h-3 w-3" /> Rules</TabsTrigger>
        </TabsList>

        {/* ── Assessment tab (conditional) ── */}
        {showAssessmentTab && (
          <TabsContent value="assessment" className="mt-4 flex-1 min-h-0">
            <ScrollArea className="h-full">

              {/* Live assessment progress feed (shown while reviewing) */}
              {isReviewing && assessmentProgress.length > 0 && (
                <Card className="border-l-2 border-l-info py-0 gap-0 mb-4">
                  <CardContent className="pt-4 pb-4 space-y-3">
                    <div className="flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin text-info" />
                      <p className="text-xs font-medium text-info">Assessment in progress...</p>
                      <span className="text-micro text-muted-foreground ml-auto">{assessmentProgress.length} steps</span>
                    </div>
                    <div className="space-y-0.5 max-h-64 overflow-y-auto pr-1">
                      {assessmentProgress.map((entry, i) => {
                        const isLatest = i === assessmentProgress.length - 1;
                        // Categorize the message for styling
                        const isPhase = entry.message.startsWith("Phase ");
                        const isExploration = entry.message.includes("Exploring") || entry.message.startsWith("Reading ") || entry.message.startsWith("Searching ") || entry.message.startsWith("Grep:");
                        const isScoring = entry.message.includes("Scoring") || entry.message.includes("scoring");
                        const isComplete = entry.message.includes("complete") || entry.message.includes("consensus");
                        const isFailed = entry.message.includes("failed") || entry.message.includes("Failed");
                        const isGeneration = entry.message.includes("Generating") || entry.message.includes("Generated");

                        const dotColor = isFailed ? "bg-destructive" : isComplete ? "bg-success" : isScoring ? "bg-chart-5" : isExploration ? "bg-info" : isPhase ? "bg-warning" : isGeneration ? "bg-status-assigned" : "bg-muted-foreground";
                        const textColor = isFailed ? "text-destructive" : isComplete ? "text-success" : isLatest ? "text-foreground" : "text-muted-foreground/70";
                        const MsgIcon = isFailed ? XCircle : isComplete ? CheckCircle2 : isScoring ? Scale : isExploration ? Search : isPhase ? Zap : isGeneration ? Star : Activity;
                        const iconColor = isFailed ? "text-destructive" : isComplete ? "text-success" : isScoring ? "text-chart-5" : isExploration ? "text-info" : isPhase ? "text-warning" : isGeneration ? "text-status-assigned" : "text-muted-foreground";

                        return (
                          <div key={i} className={cn(
                            "flex items-center gap-2 px-2.5 py-1.5 rounded-md transition-colors",
                            isLatest && "bg-accent/10",
                          )}>
                            <div className={cn("h-1.5 w-1.5 rounded-pill shrink-0", dotColor, isLatest && "animate-pulse")} />
                            <MsgIcon className={cn("h-3 w-3 shrink-0", iconColor)} />
                            <span className={cn("text-caption truncate min-w-0", textColor, isLatest && "font-medium")}>
                              {entry.message}
                            </span>
                            <span className="text-micro text-muted-foreground/40 ml-auto shrink-0 tabular-nums font-mono">
                              {new Date(entry.timestamp).toLocaleTimeString()}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* Review in progress but no progress events yet */}
              {isReviewing && assessmentProgress.length === 0 && (
                <Card className="border-l-2 border-l-info py-0 gap-0 mb-4">
                  <CardContent className="flex items-center gap-3 py-6 justify-center">
                    <Loader2 className="h-5 w-5 animate-spin text-info" />
                    <p className="text-sm text-muted-foreground">Waiting for assessment to start...</p>
                  </CardContent>
                </Card>
              )}

              {/* Completed assessment results */}
              {assessment && (
              <div className="grid grid-cols-1 lg:grid-cols-5 gap-4 pr-4 pb-6">

                {/* ── Left column (3/5): score card, breakdown, judge votes ── */}
                <div className="lg:col-span-3 space-y-4">

                  {/* Score hero card */}
                  <Card className={cn(
                    "bg-card/80 backdrop-blur-surface border-border/40 overflow-hidden py-0 gap-0",
                    assessment.passed ? "border-l-2 border-l-success" : "border-l-2 border-l-destructive"
                  )}>
                    <CardContent className="pt-4 pb-4 space-y-3">
                      <div className="flex items-center gap-4">
                        {assessment.globalScore != null ? (
                          <div className={cn(
                            "flex items-center justify-center h-14 w-14 rounded-xl text-xl font-bold shrink-0",
                            assessment.passed ? "bg-success/10 text-success" : "bg-destructive/10 text-destructive"
                          )}>
                            {assessment.globalScore.toFixed(1)}
                          </div>
                        ) : (
                          <div className={cn(
                            "flex items-center justify-center h-14 w-14 rounded-xl shrink-0",
                            assessment.passed ? "bg-success/10 text-success" : "bg-destructive/10 text-destructive"
                          )}>
                            {assessment.passed ? <CheckCircle2 className="h-6 w-6" /> : <XCircle className="h-6 w-6" />}
                          </div>
                        )}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 mb-1">
                            <span className="text-sm font-semibold">
                              Assessment {assessment.passed ? "Passed" : "Failed"}
                            </span>
                            <TriggerBadge trigger={assessment.trigger} />
                            {assessment.timestamp && (
                              <span className="text-micro text-muted-foreground ml-auto shrink-0">
                                {formatDistanceToNow(new Date(assessment.timestamp), { addSuffix: true })}
                              </span>
                            )}
                          </div>
                          {assessment.scores && assessment.scores.length > 0 && (
                            <div className="space-y-1 mt-2">
                              {assessment.scores.map((s) => (
                                <ScoreBar key={s.dimension} score={s.score / 5} label={s.dimension} />
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </CardContent>
                  </Card>

                  {/* Score Breakdown — dimension tiles */}
                  {assessment.scores && assessment.scores.some(s => s.reasoning || (s.evidence && s.evidence.length > 0)) && (
                    <Card className="py-0 gap-0">
                      <CardContent className="pt-4 pb-4 space-y-3">
                        <p className="text-label text-muted-foreground flex items-center gap-1.5">
                          <Scale className="h-3 w-3" /> Score Breakdown
                        </p>
                        <div className="grid grid-cols-1 gap-2">
                          {assessment.scores.filter(s => s.reasoning || (s.evidence && s.evidence.length > 0)).map((s) => {
                            const pct = Math.round((s.score / 5) * 100);
                            const scoreColor = pct >= 80 ? "text-success" : pct >= 60 ? "text-warning" : "text-destructive";
                            const barColor = pct >= 80 ? "bg-success" : pct >= 60 ? "bg-warning" : "bg-destructive";
                            const bgGlow = pct >= 80 ? "from-success/[0.03]" : pct >= 60 ? "from-warning/[0.03]" : "from-destructive/[0.03]";
                            return (
                              <div key={s.dimension} className={cn(
                                "relative rounded-lg border border-border/30 overflow-hidden",
                                "bg-gradient-to-r to-transparent", bgGlow
                              )}>
                                <div className={cn("absolute inset-y-0 left-0 opacity-5", barColor)} style={{ width: `${pct}%` }} />
                                <div className="relative flex items-start gap-3 p-3">
                                  <div className="shrink-0 flex flex-col items-center gap-0.5">
                                    <div
                                      className="relative h-10 w-10 rounded-pill flex items-center justify-center"
                                      style={{ background: `conic-gradient(${tones[scoreTone(pct)].css} ${pct * 3.6}deg, color-mix(in oklch, var(--muted-foreground) 10%, transparent) 0deg)` }}
                                    >
                                      <div className="h-7 w-7 rounded-pill bg-card flex items-center justify-center">
                                        <span className={cn("text-caption font-bold font-mono tabular-nums", scoreColor)}>{s.score.toFixed(1)}</span>
                                      </div>
                                    </div>
                                    <span className="text-micro text-muted-foreground/50 font-mono">w:{s.weight}</span>
                                  </div>
                                  <div className="flex-1 min-w-0 space-y-1.5">
                                    <div className="flex items-center gap-2">
                                      <span className="text-xs font-semibold capitalize tracking-tight">{s.dimension}</span>
                                      <span className={cn("text-micro font-mono font-bold", scoreColor)}>{pct}%</span>
                                    </div>
                                    {s.reasoning && <p className="text-caption text-muted-foreground/80 leading-relaxed">{s.reasoning}</p>}
                                    {s.evidence && s.evidence.length > 0 && (
                                      <div className="flex flex-wrap gap-1 pt-0.5">
                                        {s.evidence.map((e, i) => (
                                          <span key={i} className="inline-flex items-center gap-1 rounded-md bg-muted/40 px-1.5 py-0.5 text-micro font-mono text-muted-foreground hover:bg-muted/60 transition-colors" title={e.note}>
                                            <FileCode className="h-2.5 w-2.5 shrink-0 opacity-60" />
                                            {e.file.split('/').pop()}:{e.line}
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </CardContent>
                    </Card>
                  )}

                </div>{/* end left column */}

                {/* ── Right column (2/5): judge votes, metrics, history ── */}
                <div className="lg:col-span-2 space-y-4">

                  {/* Judge Votes — reviewer cards with tabbed exploration traces */}
                  {(() => {
                    const llmCheck = assessment.checks.find(c => c.type === "llm_review");
                    const reviewers = llmCheck?.reviewers as ReviewerResult[] | undefined;
                    if (!reviewers || reviewers.length === 0) return null;
                    const medianScore = llmCheck?.globalScore ?? 3;
                    return (
                      <Card className="py-0 gap-0">
                        <CardContent className="pt-4 pb-4 space-y-3">
                          <p className="text-label text-muted-foreground flex items-center gap-1.5">
                            <Star className="h-3 w-3" /> Judge Votes ({reviewers.length})
                          </p>
                          <div className="space-y-2">
                            {reviewers.map((r) => {
                              const isAboveMedian = r.globalScore >= medianScore;
                              const rPct = Math.round((r.globalScore / 5) * 100);
                              const rColor = rPct >= 80 ? "text-success" : rPct >= 60 ? "text-warning" : "text-destructive";
                              const hasExploration = !!r.exploration;
                              const hasFiles = hasExploration && r.exploration!.filesRead.length > 0;
                              const hasMessages = hasExploration && r.exploration!.messages.length > 0;
                              const hasRetries = r.scoringAttemptErrors && r.scoringAttemptErrors.length > 0;
                              return (
                                <Collapsible key={r.index} defaultOpen>
                                  <div className="rounded-lg border border-border/30 overflow-hidden">
                                    <CollapsibleTrigger className="flex items-center gap-2.5 w-full px-3 py-2 hover:bg-muted/20 transition-colors cursor-pointer group/rv">
                                      <div className={cn(
                                        "flex h-7 items-center justify-center rounded-md text-micro font-bold font-mono shrink-0 px-2",
                                        isAboveMedian
                                          ? "bg-success/10 text-success ring-1 ring-success/20"
                                          : "bg-warning/10 text-warning ring-1 ring-warning/20"
                                      )}>
                                        Judge {r.index}
                                      </div>
                                      <span className={cn("text-sm font-bold font-mono tabular-nums", rColor)}>
                                        {r.globalScore.toFixed(1)}
                                      </span>
                                      <div className="flex-1 flex items-center gap-px h-2 rounded-sm overflow-hidden bg-muted/30">
                                        {r.scores.map((s, si) => {
                                          const sPct = (s.score / 5) * 100;
                                          const sColor = sPct >= 80 ? "bg-success" : sPct >= 60 ? "bg-warning" : "bg-destructive";
                                          return (
                                            <div key={si} className="flex-1 h-full relative" title={`${s.dimension}: ${s.score.toFixed(1)}/5`}>
                                              <div className={cn("absolute inset-y-0 left-0 rounded-xs", sColor)} style={{ width: `${sPct}%` }} />
                                            </div>
                                          );
                                        })}
                                      </div>
                                      <ChevronDown className="h-3 w-3 text-muted-foreground/50 transition-transform group-data-[state=open]/rv:rotate-180 shrink-0" />
                                    </CollapsibleTrigger>
                                    <CollapsibleContent>
                                      <div className="px-3 pb-3 pt-1 space-y-3 border-t border-border/20">
                                        <p className="text-caption text-muted-foreground/80 leading-relaxed">{r.summary}</p>
                                        <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
                                          {r.scores.map((s) => {
                                            const dimPct = Math.round((s.score / 5) * 100);
                                            const dimColor = dimPct >= 80 ? "text-success" : dimPct >= 60 ? "text-warning" : "text-destructive";
                                            const dimBg = dimPct >= 80 ? "bg-success/5" : dimPct >= 60 ? "bg-warning/5" : "bg-destructive/5";
                                            return (
                                              <div key={s.dimension} className={cn("rounded-md px-2.5 py-2 border border-border/15", dimBg)}>
                                                <div className="flex items-center justify-between gap-1.5">
                                                  <span className="text-micro text-muted-foreground/70 capitalize truncate">{s.dimension}</span>
                                                  <span className={cn("text-sm font-mono font-bold tabular-nums shrink-0", dimColor)}>{s.score.toFixed(1)}</span>
                                                </div>
                                              </div>
                                            );
                                          })}
                                        </div>

                                        {/* Exploration tabs */}
                                        {(hasExploration || hasRetries) && (
                                          <Tabs defaultValue={hasExploration ? "analysis" : "retries"} className="w-full">
                                            <TabsList className="w-full justify-start">
                                              {hasExploration && (
                                                <TabsTrigger value="analysis" className="flex-none text-small">
                                                  <Search className="h-3 w-3" /> Analysis
                                                </TabsTrigger>
                                              )}
                                              {hasMessages && (
                                                <TabsTrigger value="conversation" className="flex-none text-small">
                                                  <MessageSquare className="h-3 w-3" /> Conversation
                                                  <span className="text-micro text-muted-foreground">({r.exploration!.messages.length})</span>
                                                </TabsTrigger>
                                              )}
                                              {hasFiles && (
                                                <TabsTrigger value="files" className="flex-none text-small">
                                                  <FolderOpen className="h-3 w-3" /> Files
                                                  <span className="text-micro text-muted-foreground">({r.exploration!.filesRead.length})</span>
                                                </TabsTrigger>
                                              )}
                                              {hasRetries && (
                                                <TabsTrigger value="retries" className="flex-none text-small text-warning/70 data-[state=active]:text-warning">
                                                  <AlertCircle className="h-3 w-3" /> Retries
                                                  <span className="text-micro">({r.scoringAttemptErrors!.length})</span>
                                                </TabsTrigger>
                                              )}
                                            </TabsList>

                                            {/* Analysis tab */}
                                            {hasExploration && (
                                              <TabsContent value="analysis" className="mt-2">
                                                <div className="rounded-md bg-muted/10 border-l-2 border-info/30 pl-3 pr-2.5 py-2.5 max-h-72 overflow-y-auto">
                                                  <MessageResponse mode="static" className="text-caption leading-relaxed text-muted-foreground/90 [&_p]:mb-1.5 [&_ul]:mb-1.5 [&_ol]:mb-1.5 [&_li]:text-caption [&_code]:text-micro [&_h1]:text-xs [&_h2]:text-xs [&_h3]:text-caption">
                                                    {r.exploration!.analysis}
                                                  </MessageResponse>
                                                </div>
                                              </TabsContent>
                                            )}

                                            {/* Conversation tab */}
                                            {hasMessages && (
                                              <TabsContent value="conversation" className="mt-2">
                                                <div className="max-h-[28rem] overflow-y-auto pr-1 space-y-0.5">
                                                  {r.exploration!.messages.map((msg, mi) => {
                                                    const isAssistantMsg = msg.role === "assistant";
                                                    const isTResult = msg.role === "toolResult";
                                                    const isError = msg.isError;
                                                    const msgDot = isError ? "bg-destructive" : isAssistantMsg ? "bg-info" : isTResult ? "bg-success" : "bg-muted-foreground";
                                                    const MsgIcon = isError ? XCircle : isAssistantMsg ? Bot : isTResult ? CheckCircle2 : FileText;
                                                    const msgIconColor = isError ? "text-destructive" : isAssistantMsg ? "text-info" : isTResult ? "text-success" : "text-muted-foreground";
                                                    const roleLabel = isTResult ? (msg.toolName ?? "tool") : msg.role;
                                                    let inlineSummary: string | undefined;
                                                    if (isAssistantMsg && msg.toolCalls && msg.toolCalls.length > 0) {
                                                      inlineSummary = msg.toolCalls.map(tc => tc.name).join(", ");
                                                    } else if (isAssistantMsg && msg.content) {
                                                      inlineSummary = msg.content.slice(0, 100).replace(/\n/g, " ");
                                                    } else if (isTResult && msg.content) {
                                                      inlineSummary = msg.content.slice(0, 80).replace(/\n/g, " ");
                                                    }
                                                    const hasContent = (msg.content && msg.content.length > 0) || (msg.toolCalls && msg.toolCalls.length > 0);
                                                    return (
                                                      <Collapsible key={mi}>
                                                        <CollapsibleTrigger asChild>
                                                          <div className="flex items-center gap-2 px-2.5 py-2 rounded-md cursor-pointer transition-colors hover:bg-accent/20">
                                                            <div className={cn("h-1.5 w-1.5 rounded-pill shrink-0", msgDot)} />
                                                            <MsgIcon className={cn("h-3.5 w-3.5 shrink-0", msgIconColor)} />
                                                            <Badge variant="outline" className="text-micro font-mono px-1.5 py-0 shrink-0">
                                                              {roleLabel}
                                                            </Badge>
                                                            {msg.toolCalls && msg.toolCalls.length > 0 && (
                                                              <>
                                                                {msg.toolCalls.slice(0, 2).map((tc, tci) => (
                                                                  <Badge key={tci} variant="secondary" className="text-micro font-mono px-1.5 py-0 shrink-0">
                                                                    {tc.name}
                                                                  </Badge>
                                                                ))}
                                                                {msg.toolCalls.length > 2 && (
                                                                  <span className="text-micro text-muted-foreground">+{msg.toolCalls.length - 2}</span>
                                                                )}
                                                              </>
                                                            )}
                                                            {isError && (
                                                              <Badge variant="destructive" className="text-micro px-1 py-0 shrink-0">error</Badge>
                                                            )}
                                                            {inlineSummary && !msg.toolCalls?.length && (
                                                              <span className="text-micro text-muted-foreground truncate min-w-0">
                                                                {inlineSummary}
                                                              </span>
                                                            )}
                                                            {hasContent && (
                                                              <ChevronDown className="h-3 w-3 text-muted-foreground/50 ml-auto shrink-0 transition-transform group-data-[state=open]:rotate-180" />
                                                            )}
                                                          </div>
                                                        </CollapsibleTrigger>
                                                        {hasContent && (
                                                          <CollapsibleContent>
                                                            <div className="ml-6 mr-2 mb-0.5">
                                                              {msg.toolCalls && msg.toolCalls.length > 0 && (
                                                                <div className="space-y-1 mb-1.5">
                                                                  {msg.toolCalls.map((tc, tci) => (
                                                                    <div key={tci} className="rounded-xs border border-border/30 bg-muted/20 px-2.5 py-1.5">
                                                                      <span className="text-micro font-mono font-semibold text-warning/90">{tc.name}</span>
                                                                      <pre className="text-micro text-muted-foreground/60 font-mono whitespace-pre-wrap break-words mt-0.5 max-h-24 overflow-y-auto">
                                                                        {JSON.stringify(tc.arguments, null, 2)}
                                                                      </pre>
                                                                    </div>
                                                                  ))}
                                                                </div>
                                                              )}
                                                              {msg.content && (
                                                                <div className={cn(
                                                                  "rounded-xs px-2.5 py-2 max-h-56 overflow-y-auto border",
                                                                  isError ? "bg-destructive/5 border-destructive/20" : "bg-muted/20 border-border/30"
                                                                )}>
                                                                  <MessageResponse mode="static" className={cn(
                                                                    "text-caption leading-relaxed [&_p]:mb-1.5 [&_ul]:mb-1.5 [&_ol]:mb-1.5 [&_li]:text-caption [&_code]:text-micro [&_pre]:text-micro [&_pre]:max-h-32 [&_pre]:overflow-y-auto [&_h1]:text-xs [&_h2]:text-xs [&_h3]:text-caption",
                                                                    isError ? "text-destructive/80" : "text-muted-foreground"
                                                                  )}>
                                                                    {msg.content.length > 2000 ? msg.content.slice(0, 2000) + "\n...truncated" : msg.content}
                                                                  </MessageResponse>
                                                                </div>
                                                              )}
                                                            </div>
                                                          </CollapsibleContent>
                                                        )}
                                                      </Collapsible>
                                                    );
                                                  })}
                                                </div>
                                              </TabsContent>
                                            )}

                                            {/* Files tab */}
                                            {hasFiles && (
                                              <TabsContent value="files" className="mt-2">
                                                <div className="rounded-md border border-border/20 bg-muted/10 divide-y divide-border/10 overflow-hidden max-h-72 overflow-y-auto">
                                                  {r.exploration!.filesRead.map((f, fi) => {
                                                    const parts = f.split("/");
                                                    const fileName = parts.pop() ?? f;
                                                    const dirPath = parts.length > 0 ? parts.join("/") + "/" : "";
                                                    return (
                                                      <div key={fi} className="flex items-center gap-2 px-2.5 py-1.5 hover:bg-muted/20 transition-colors">
                                                        <FileText className="h-3 w-3 shrink-0 text-info/60" />
                                                        <span className="text-micro font-mono truncate text-muted-foreground/50">{dirPath}</span>
                                                        <span className="text-micro font-mono font-semibold text-foreground/80 shrink-0">{fileName}</span>
                                                      </div>
                                                    );
                                                  })}
                                                </div>
                                              </TabsContent>
                                            )}

                                            {/* Retries tab */}
                                            {hasRetries && (
                                              <TabsContent value="retries" className="mt-2">
                                                <div className="space-y-1.5">
                                                  {r.scoringAttemptErrors!.map((err, ei) => (
                                                    <div key={ei} className="rounded-md bg-warning/5 border border-warning/15 px-3 py-2">
                                                      <p className="text-micro font-mono text-warning/70 leading-relaxed break-words">{err}</p>
                                                    </div>
                                                  ))}
                                                </div>
                                              </TabsContent>
                                            )}
                                          </Tabs>
                                        )}
                                      </div>
                                    </CollapsibleContent>
                                  </div>
                                </Collapsible>
                              );
                            })}
                          </div>
                        </CardContent>
                      </Card>
                    );
                  })()}

                  {/* Metrics */}
                  {assessment.metrics && assessment.metrics.length > 0 && (
                    <Card className="py-0 gap-0">
                      <CardContent className="pt-4 pb-4 space-y-3">
                        <p className="text-label text-muted-foreground flex items-center gap-1.5">
                          <Activity className="h-3 w-3" /> Metrics ({assessment.metrics.length})
                        </p>
                        <div className="space-y-1.5">
                          {assessment.metrics.map((m, i) => (
                            <div key={i} className={cn(
                              "flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs",
                              m.passed ? "bg-success/8 text-success dark:text-success" : "bg-destructive/8 text-destructive dark:text-destructive"
                            )}>
                              {m.passed ? <CheckCircle2 className="h-3 w-3 shrink-0" /> : <XCircle className="h-3 w-3 shrink-0" />}
                              <span className="font-medium">{m.name}</span>
                              <span className="font-mono text-micro opacity-60 ml-auto">{m.value}/{m.threshold}</span>
                            </div>
                          ))}
                        </div>
                      </CardContent>
                    </Card>
                  )}

                  {/* Assessment History */}
                  {task.result?.assessmentHistory && task.result.assessmentHistory.length > 0 && (
                    <Card className="py-0 gap-0">
                      <CardContent className="pt-4 pb-4 space-y-3">
                        <p className="text-label text-muted-foreground flex items-center gap-1.5">
                          <Clock className="h-3 w-3" /> Previous Assessments ({task.result.assessmentHistory.length})
                        </p>
                        <div className="rounded-lg border border-border/50 divide-y divide-border/30">
                          {task.result.assessmentHistory.map((a, i) => (
                            <AssessmentHistoryRow key={i} assessment={a} index={i} />
                          ))}
                        </div>
                      </CardContent>
                    </Card>
                  )}

                </div>{/* end right column */}
              </div>
              )}
            </ScrollArea>
          </TabsContent>
        )}

        <TabsContent value="details" className="mt-4 flex-1 min-h-0" data-testid="task-details-tab">
          <ScrollArea className="h-full">
            <div className="space-y-4 pr-4 pb-6">

              {/* ── Waiting for approval: what is asked, the material, approve / reject ── */}
              {task.status === "awaiting_approval" && <TaskApprovalPanel taskId={task.id} />}

              {/* ── Not reached: a decision took another branch, the task was closed without running ── */}
              {skip && (
                <div className="rounded-lg border border-dashed border-border px-4 py-3 space-y-1" data-testid="task-not-reached">
                  <p className="text-label text-muted-foreground flex items-center gap-1.5">
                    <StatusIcon className="h-3 w-3" /> Not reached
                  </p>
                  <p className="text-sm">
                    {notReachedTooltip(skip)}
                    {skip.answer && <span className="text-muted-foreground"> ({skip.answer}{skip.confidence !== undefined && !skip.answer.includes(confidenceText(skip.confidence) ?? "") ? `, confidence ${confidenceText(skip.confidence)}` : ""})</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">This task did not run: it was closed without running when the decision took another branch.</p>
                </div>
              )}

              {/* ── Why it failed (and whether it was retried) ── */}
              {task.status === "failed" && (task.failure || task.result?.retryable === false) && (
                <Card className="py-0 gap-0 border-l-2 border-l-destructive" data-testid="task-failure">
                  <CardContent className="pt-3 pb-3 space-y-1">
                    <p className="text-label text-destructive flex items-center gap-1.5">
                      <AlertCircle className="h-3 w-3" /> Failure
                      {task.failure?.kind && <Badge variant="outline" className="text-micro ml-1">{task.failure.kind.replace(/_/g, " ")}</Badge>}
                    </p>
                    {task.failure?.reason && <p className="text-sm break-words">{task.failure.reason}</p>}
                    {(task.failure?.retryable === false || task.result?.retryable === false) && (
                      <p className="text-xs text-muted-foreground" data-testid="task-not-retried">Not retried: the error is not retryable (a re-run would fail the same way)</p>
                    )}
                  </CardContent>
                </Card>
              )}

              {/* ── Overview: status & timing, agent, mission, cost, ids (full width, on top) ── */}
              <Card className="py-0 gap-0" data-testid="task-overview">
                <CardContent className="pt-4 pb-4">
                  <p className="text-label text-muted-foreground mb-3">Overview</p>
                  <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-x-6 gap-y-3 text-sm">
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground mb-0.5">Status</dt>
                      <dd className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className={cn("text-xs border-border/40", cfg.color)}>{cfg.label}</Badge>
                        {phase && (
                          <Badge variant="outline" className={cn("text-xs gap-1", phase.color)} data-testid="task-phase">
                            <phase.icon className="h-3 w-3" />
                            {phase.label}
                          </Badge>
                        )}
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground mb-0.5">Agent</dt>
                      <dd>
                        <Link to={`/agents/${task.assignTo}`} className="inline-flex min-w-0 items-center gap-1.5 hover:text-foreground transition-colors" data-testid="task-agent">
                          <AgentAvatar avatar={identity?.avatar} name={task.assignTo} size="xs" />
                          {identity?.displayName && <span className="font-medium">{identity.displayName}</span>}
                          <span className="truncate text-muted-foreground">{identity?.displayName ? `@${task.assignTo}` : task.assignTo}</span>
                        </Link>
                        {(() => {
                          // the profile its runs use: the latest run's, else the task's, else the agent's.
                          // A latest run resolved to a custom engine (no profile) has no badge, unless a next-run profile is set.
                          const shown = taskProfileOf(task);
                          const last = task.runs?.at(-1);
                          const custom = !!last?.engineSnapshot && !last.profile && shown?.source !== "next-run";
                          const id = custom ? undefined : shown?.profile ?? agentProfileId(agentConfig);
                          return <ProfileBadge id={id} info={profileBadgeInfo(id, engines)} className="ml-1.5" testId="task-profile" />;
                        })()}
                      </dd>
                    </div>
                    {task.origin && (
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground mb-0.5">Started by</dt>
                        <dd className="min-w-0"><OriginLink origin={task.origin} /></dd>
                      </div>
                    )}
                    {/* what ran last (as recorded), else what its agent is set to */}
                    {(task.runs?.length || agentConfig) && (
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground mb-0.5">Model</dt>
                        <dd className="flex min-w-0">
                          {task.runs?.length
                            ? <RunModelWithEngine run={task.runs[task.runs.length - 1]!} mono size={13} testId="task-model" />
                            : <AgentModelWithEngine agent={agentConfig} fallback="default" mono size={13} testId="task-model" />}
                        </dd>
                      </div>
                    )}
                    {task.group && (
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground mb-0.5">Mission</dt>
                        <dd>
                          <Link to={task.missionId ? `/missions/${task.missionId}` : "/missions"} className="inline-flex items-center gap-1 hover:text-foreground transition-colors break-all" data-testid="task-mission">
                            <Target className="h-3 w-3 shrink-0" /> {task.group}
                          </Link>
                        </dd>
                      </div>
                    )}
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground mb-0.5">Cost</dt>
                      <dd data-testid="task-cost">{totalCost ? <TaskCostBadge cost={totalCost} /> : <span className="text-muted-foreground">—</span>}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground mb-0.5">Created</dt>
                      <dd>{format(new Date(task.createdAt), "MMM d, yyyy HH:mm")}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground mb-0.5">Updated</dt>
                      <dd>{formatDistanceToNow(new Date(task.updatedAt), { addSuffix: true })}</dd>
                    </div>
                    {task.deadline && (
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground mb-0.5">Deadline</dt>
                        <dd>{format(new Date(task.deadline), "MMM d, yyyy HH:mm")}</dd>
                      </div>
                    )}
                    {task.priority != null && task.priority !== 1 && (
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground mb-0.5">Priority</dt>
                        <dd>{task.priority}</dd>
                      </div>
                    )}
                    {task.sideEffects && (
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground mb-0.5">Side effects</dt>
                        <dd className="text-warning">External actions: not retried automatically</dd>
                      </div>
                    )}
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground mb-0.5">Task ID</dt>
                      <dd><CopyableId id={task.id} label="Task ID" /></dd>
                    </div>
                    {task.sessionId && (
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground mb-0.5">Session</dt>
                        <dd className="font-mono text-micro break-all">{task.sessionId}</dd>
                      </div>
                    )}
                  </dl>
                </CardContent>
              </Card>

              {/* ── Description (half the page, left) | runs and everything else (right) ── */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">

              <div className="space-y-4 min-w-0">
              {/* ── Description (collapsible, open by default) ── */}
              <Collapsible defaultOpen>
              <Card className="py-0 gap-0">
                <CardContent className="pt-4 space-y-4">
                  <CollapsibleTrigger className="flex items-center gap-1.5 text-label text-muted-foreground hover:text-foreground transition-colors cursor-pointer group w-full">
                    <FileText className="h-3 w-3" /> Description
                    <ChevronDown className="h-3 w-3 ml-auto transition-transform group-data-[state=open]:rotate-180" />
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className="space-y-4 pt-1">
                      <div className="rounded-md bg-muted/30 px-4 py-3 text-sm">
                        <MemoMarkdown>{task.description}</MemoMarkdown>
                      </div>
                      {task.originalDescription && task.originalDescription !== task.description && (
                        <Collapsible>
                          <CollapsibleTrigger className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer group">
                            <ChevronDown className="h-3 w-3 transition-transform group-data-[state=open]:rotate-180" />
                            Original Description
                          </CollapsibleTrigger>
                          <CollapsibleContent>
                            <div className="rounded-md bg-muted/20 px-4 py-3 text-sm opacity-70 mt-2">
                              <MemoMarkdown>{task.originalDescription}</MemoMarkdown>
                            </div>
                          </CollapsibleContent>
                        </Collapsible>
                      )}
                    </div>
                  </CollapsibleContent>
                </CardContent>
              </Card>
              </Collapsible>

              </div>{/* end left column */}

              {/* ── Right column: assessment, output, runs, computer, engine, tools, expectations, outcomes, details ── */}
              <div className="space-y-4 min-w-0">

              {/* Assessment compact summary (when not in dedicated tab) */}
              {assessment && !showAssessmentTab && (
                <Card className={cn(
                  "bg-card/80 backdrop-blur-surface border-border/40 overflow-hidden py-0 gap-0",
                  assessment.passed ? "border-l-2 border-l-success" : "border-l-2 border-l-destructive"
                )}>
                  <CardContent className="pt-3 pb-3">
                    <div className="flex items-center gap-3">
                      {assessment.passed ? <CheckCircle2 className="h-4 w-4 text-success shrink-0" /> : <XCircle className="h-4 w-4 text-destructive shrink-0" />}
                      <span className="text-xs font-medium">
                        Assessment {assessment.passed ? "Passed" : "Failed"}
                      </span>
                      {assessment.globalScore != null && (
                        <span className={cn(
                          "text-sm font-bold font-mono tabular-nums",
                          assessment.passed ? "text-success" : "text-destructive"
                        )}>
                          {assessment.globalScore.toFixed(1)}/5
                        </span>
                      )}
                      {assessment.trigger && <TriggerBadge trigger={assessment.trigger} />}
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* ── Output (stdout/stderr — collapsible) ──
                  Auto-collapsed when content is large to keep render light;
                  large blocks expose a "Open full" dialog with plain <pre>. */}
              {task.result && (task.result.stdout || task.result.stderr) && (() => {
                const stdoutLen = task.result.stdout?.length ?? 0;
                const stderrLen = task.result.stderr?.length ?? 0;
                const hasLarge = stdoutLen > LARGE_TEXT_THRESHOLD || stderrLen > LARGE_TEXT_THRESHOLD;
                return (
                <Collapsible defaultOpen={!hasLarge}>
                  <Card className="py-0 gap-0">
                    <CardContent className="pt-4 space-y-3">
                      <CollapsibleTrigger className="flex items-center gap-1.5 text-label text-muted-foreground hover:text-foreground transition-colors cursor-pointer group w-full">
                        <Terminal className="h-3 w-3" /> Output
                        {hasLarge && (
                          <span className="text-micro text-warning/80 font-normal normal-case tracking-normal">
                            (large — click to expand)
                          </span>
                        )}
                        <ChevronDown className="h-3 w-3 ml-auto transition-transform group-data-[state=open]:rotate-180" />
                      </CollapsibleTrigger>
                      <CollapsibleContent>
                        <div className="space-y-3 pt-1">
                          {task.result.stdout && (
                            <div>
                              <div className="flex items-center justify-between mb-1.5">
                                <span className="text-micro text-muted-foreground font-medium">stdout</span>
                                <div className="flex items-center gap-2">
                                  <span className="text-micro font-mono text-muted-foreground/50">{task.result.stdout.split("\n").length} lines</span>
                                  <Button
                                    variant="ghost" size="icon" className="h-5 w-5"
                                    onClick={() => { navigator.clipboard.writeText(task.result!.stdout!); toast.success("stdout copied"); }}
                                  >
                                    <Copy className="h-3 w-3" />
                                  </Button>
                                </div>
                              </div>
                              <LargeTextBlock content={task.result.stdout} label="stdout" />
                            </div>
                          )}
                          {task.result.stderr && (
                            <div>
                              <div className="flex items-center justify-between mb-1.5">
                                <span className="text-micro text-destructive font-medium">stderr</span>
                                <div className="flex items-center gap-2">
                                  <span className="text-micro font-mono text-muted-foreground/50">{task.result.stderr.split("\n").length} lines</span>
                                  <Button
                                    variant="ghost" size="icon" className="h-5 w-5"
                                    onClick={() => { navigator.clipboard.writeText(task.result!.stderr!); toast.success("stderr copied"); }}
                                  >
                                    <Copy className="h-3 w-3" />
                                  </Button>
                                </div>
                              </div>
                              <LargeTextBlock content={task.result.stderr} label="stderr" tone="error" />
                            </div>
                          )}
                        </div>
                      </CollapsibleContent>
                    </CardContent>
                  </Card>
                </Collapsible>
                );
              })()}

              {/* Where and with what it runs: engine, model, computer, egress, session, cost (and earlier runs) */}
              <RunContextCard runs={task.runs} cost={totalCost} computers={computers} />

              {/* Which of the agent's computers this task runs on (default: the agent's) */}
              <TaskComputerSelect
                sandbox={task.sandbox}
                agent={agentConfig}
                computers={computers}
                disabled={task.status === "done"}
                onSave={(sandbox) => updateTask({ sandbox })}
              />

              {/* Where its output files go once it finishes: inherit (default), the bucket, or this server */}
              <OutputStorageSelect
                level="task"
                value={task.outputStorage}
                effective={task.outputStorageEffective}
                onSave={(outputStorage) => updateTask({ outputStorage })}
              />

              {/* The reasoning effort and model its runs use: as the agent (default) or for this task only */}
              <TaskEngineControl
                key={`${task.id}:${JSON.stringify(task.engineOverride ?? null)}`}
                override={task.engineOverride}
                agent={agentConfig}
                profiles={engines.profiles}
                nextRun
                disabled={task.status === "done"}
                onSave={(engineOverride) => setEngineOverride(engineOverride)}
              />

              {/* Tools for this task: inherit from the agent (default) or a narrower scope */}
              <TaskToolScopeCard
                scope={task.toolScope}
                stale={task.toolScopeStale}
                agent={agentConfig}
                onSave={(toolScope) => updateTask({ toolScope })}
              />

              {/* ── Expectations ── */}
              {task.expectations.length > 0 && (
                <Card className="py-0 gap-0">
                  <CardContent className="pt-4 pb-4">
                    <p className="text-label text-muted-foreground mb-3 flex items-center gap-1">
                      <Wrench className="h-3 w-3" /> Expectations ({task.expectations.length})
                    </p>
                    <div className="space-y-2">
                      {task.expectations.map((exp, i) => {
                        // Per-expectation live status from assessment events
                        const checkStarted = assessmentChecks.find(c => c.index === i && c.phase === "started");
                        const checkComplete = assessmentChecks.find(c => c.index === i && c.phase === "complete");
                        const isRunning = !!checkStarted && !checkComplete;
                        const isDone = !!checkComplete;
                        const checkPassed = checkComplete?.passed;

                        return (
                        <div key={i} className={cn(
                          "rounded-md border p-3 space-y-2 transition-colors",
                          isRunning ? "border-info/60 bg-info/5" : isDone ? (checkPassed ? "border-success/40 bg-success/5" : "border-destructive/40 bg-destructive/5") : "border-border",
                        )}>
                          <div className="flex items-center gap-2 flex-wrap">
                            <Badge variant="outline" className="text-micro shrink-0">{exp.type}</Badge>
                            {exp.confidence && (
                              <Badge variant="secondary" className="text-micro shrink-0">{exp.confidence}</Badge>
                            )}
                            {/* Live status indicator */}
                            {isRunning && (
                              <span className="flex items-center gap-1 text-micro text-info">
                                <Loader2 className="h-3 w-3 animate-spin" /> Running...
                              </span>
                            )}
                            {isDone && (
                              <span className={cn("flex items-center gap-1 text-micro", checkPassed ? "text-success" : "text-destructive")}>
                                {checkPassed ? <CheckCircle2 className="h-3 w-3" /> : <XCircle className="h-3 w-3" />}
                                {checkPassed ? "Passed" : "Failed"}
                              </span>
                            )}
                            {exp.threshold != null && (
                              <span className="text-caption text-muted-foreground ml-auto shrink-0">
                                Threshold: {exp.threshold}
                              </span>
                            )}
                          </div>
                          {exp.command && (
                            <MemoMarkdown className="text-caption [&_pre]:my-0 [&_code]:text-caption">
                              {`\`\`\`bash\n${exp.command}\n\`\`\``}
                            </MemoMarkdown>
                          )}
                          {exp.paths && exp.paths.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {exp.paths.map((p, j) => {
                                const fileTarget = filesLinkForPath(p);
                                if (exp.type === "file_exists" && fileTarget) {
                                  return (
                                    <Link
                                      key={j}
                                      to={fileTarget}
                                      className="text-caption bg-muted/40 rounded-xs px-2 py-0.5 font-mono text-primary/90 break-all hover:bg-muted/70 hover:text-primary transition-colors"
                                      title="Open in file editor"
                                    >
                                      {p}
                                    </Link>
                                  );
                                }
                                return (
                                  <code key={j} className="text-caption bg-muted/40 rounded-xs px-2 py-0.5 font-mono text-muted-foreground break-all">{p}</code>
                                );
                              })}
                            </div>
                          )}
                          {exp.criteria && (
                            <p className="text-xs text-muted-foreground leading-relaxed">{exp.criteria}</p>
                          )}
                          {exp.dimensions && exp.dimensions.length > 0 && (
                            <Collapsible>
                              <CollapsibleTrigger className="flex items-center gap-1.5 text-micro text-muted-foreground hover:text-foreground transition-colors cursor-pointer group">
                                <ChevronDown className="h-2.5 w-2.5 transition-transform group-data-[state=open]:rotate-180" />
                                {exp.dimensions.length} dimensions
                              </CollapsibleTrigger>
                              <CollapsibleContent>
                                <div className="space-y-2.5 mt-2">
                                  {exp.dimensions.map((d: EvalDimension, k: number) => (
                                    <div key={k} className="pl-2 space-y-1">
                                      <div className="flex items-start gap-2 text-xs">
                                        <span className="font-medium capitalize shrink-0">{d.name}</span>
                                        <span className="text-muted-foreground shrink-0">(w: {d.weight})</span>
                                      </div>
                                      <p className="text-caption text-muted-foreground/80 leading-relaxed pl-0.5">{d.description}</p>
                                      {d.rubric && Object.keys(d.rubric).length > 0 && (
                                        <div className="ml-2 mt-1 space-y-1">
                                          {Object.entries(d.rubric)
                                            .sort(([a], [b]) => Number(a) - Number(b))
                                            .map(([level, desc]) => (
                                              <div key={level} className="flex items-start gap-2 text-micro">
                                                <Badge variant="outline" className="text-micro px-1 py-0 shrink-0 mt-0.5">{level}</Badge>
                                                <span className="text-muted-foreground leading-relaxed">{String(desc)}</span>
                                              </div>
                                            ))}
                                        </div>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              </CollapsibleContent>
                            </Collapsible>
                          )}
                        </div>
                        );
                      })}
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* ── Outcomes (produced artifacts — collapsible, open by default) ── */}
              {(task.outcomes?.length ?? 0) > 0 && (
                <Collapsible defaultOpen>
                <Card className="py-0 gap-0">
                  <CardContent className="pt-4 pb-4">
                    <CollapsibleTrigger className="flex items-center gap-1.5 text-label text-muted-foreground hover:text-foreground transition-colors cursor-pointer group w-full mb-3">
                      <Package className="h-3 w-3" /> Outcomes ({task.outcomes!.length})
                      <ChevronDown className="h-3 w-3 ml-auto transition-transform group-data-[state=open]:rotate-180" />
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                    <div className="space-y-2">
                      {task.outcomes!.map((o) => {
                        const OutcomeIcon = o.type === "media"
                          ? (o.mimeType?.startsWith("image/") ? Image : o.mimeType?.startsWith("audio/") ? FileAudio : File)
                          : o.type === "url" ? Link2
                          : o.type === "json" ? FileJson
                          : o.type === "text" ? FileText
                          : File;

                        const isImage = o.mimeType?.startsWith("image/");
                        const isAudio = o.mimeType?.startsWith("audio/");
                        const isVideo = o.mimeType?.startsWith("video/");
                        const category = previewCategory(o.mimeType, o.path ?? o.label);
                        const canPreview =
                          (o.path && category !== "binary") || // file on disk (non-binary)
                          !!o.text ||                          // inline text content
                          (o.type === "json" && o.data !== undefined) || // inline JSON
                          !!o.url;                             // external URL
                        const apiUrl = o.path ? fileReadUrl(o.path) : undefined;
                        const downloadHref = o.path ? fileReadUrl(o.path, true) : undefined;

                        return (
                          <div key={o.id} className="rounded-md border border-border/50 overflow-hidden">
                            {/* Header */}
                            <div className="flex items-center gap-2 px-3 py-2.5 bg-muted/20 flex-wrap">
                              <OutcomeIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                              {canPreview ? (
                                <button
                                  className="text-sm font-medium text-primary hover:underline text-left min-w-0 break-words"
                                  title={`Preview ${o.label}`}
                                  onClick={() => openPreview(o)}
                                >
                                  {o.label}
                                </button>
                              ) : o.url ? (
                                <a href={o.url} target="_blank" rel="noopener noreferrer" className="text-sm font-medium text-primary hover:underline min-w-0 break-words" title={`Open ${o.url}`}>
                                  {o.label}
                                </a>
                              ) : (
                                <span className="text-sm font-medium min-w-0 break-words">{o.label}</span>
                              )}
                              <Badge variant="outline" className="text-micro shrink-0">{o.type}</Badge>
                              {o.mimeType && (
                                <span className="text-micro text-muted-foreground font-mono">{o.mimeType}</span>
                              )}
                              <div className="flex items-center gap-1 ml-auto shrink-0">
                                {o.size != null && (
                                  <span className="text-micro text-muted-foreground mr-1">
                                    {o.size > 1024 * 1024
                                      ? `${(o.size / 1024 / 1024).toFixed(1)} MB`
                                      : `${(o.size / 1024).toFixed(1)} KB`}
                                  </span>
                                )}
                                {canPreview && (
                                  <Button
                                    variant="ghost" size="icon" className="h-6 w-6"
                                    onClick={() => openPreview(o)}
                                    title="Preview"
                                  >
                                    <Eye className="h-3 w-3" />
                                  </Button>
                                )}
                                {downloadHref && (
                                  <Button variant="ghost" size="icon" className="h-6 w-6" asChild>
                                    <a href={downloadHref} download title="Download">
                                      <Download className="h-3 w-3" />
                                    </a>
                                  </Button>
                                )}
                                {o.path && (
                                  <Button
                                    variant="ghost" size="icon" className="h-6 w-6"
                                    onClick={() => { navigator.clipboard.writeText(o.path!); toast.success("Path copied"); }}
                                    title="Copy path"
                                  >
                                    <Copy className="h-3 w-3" />
                                  </Button>
                                )}
                                {o.url && (
                                  <Button variant="ghost" size="icon" className="h-6 w-6" asChild>
                                    <a href={o.url} target="_blank" rel="noopener noreferrer" title="Open URL">
                                      <Link2 className="h-3 w-3" />
                                    </a>
                                  </Button>
                                )}
                              </div>
                            </div>

                            {/* Path display */}
                            {o.path && (
                              <div className="px-3 py-1.5 border-t border-border/30 bg-muted/10">
                                <span className="text-caption font-mono text-muted-foreground break-all">
                                  {o.path}
                                </span>
                              </div>
                            )}

                            {/* URL */}
                            {o.url && (
                              <div className="px-3 py-1.5 border-t border-border/30 bg-muted/10">
                                <a href={o.url} target="_blank" rel="noopener noreferrer" className="text-caption text-primary hover:underline break-all">
                                  {o.url}
                                </a>
                              </div>
                            )}

                            {/* Inline preview for images */}
                            {isImage && (o.url || apiUrl) && (
                              <div className="px-3 py-2 border-t border-border/30">
                                <button className="block cursor-pointer" onClick={() => openPreview(o)} title="Click to expand">
                                  <img
                                    src={o.url ?? apiUrl}
                                    alt={o.label}
                                    className="max-h-40 rounded-md object-contain hover:opacity-80 transition-opacity"
                                    onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
                                  />
                                </button>
                              </div>
                            )}

                            {/* Inline preview for audio */}
                            {isAudio && (o.url || apiUrl) && (
                              <div className="px-3 py-2 border-t border-border/30">
                                <audio controls src={o.url ?? apiUrl} className="w-full h-8" />
                              </div>
                            )}

                            {/* Inline preview for video */}
                            {isVideo && (o.url || apiUrl) && (
                              <div className="px-3 py-2 border-t border-border/30">
                                <video controls src={o.url ?? apiUrl} className="max-h-48 rounded-md" />
                              </div>
                            )}

                            {/* Inline text content — rendered as markdown */}
                            {o.text && (
                              <div className="border-t border-border/30 px-3 py-2">
                                <MemoMarkdown className="text-sm">{o.text}</MemoMarkdown>
                              </div>
                            )}

                            {/* JSON data — formatted code block */}
                            {o.type === "json" && o.data !== undefined && (
                              <div className="border-t border-border/30 px-3 py-2">
                                <MemoMarkdown className="text-sm">
                                  {"```json\n" + JSON.stringify(o.data, null, 2) + "\n```"}
                                </MemoMarkdown>
                              </div>
                            )}

                            {/* Meta footer */}
                            {(o.producedBy || (o.tags && o.tags.length > 0)) && (
                              <div className="flex items-center gap-2 px-3 py-1.5 border-t border-border/30 bg-muted/10">
                                {o.producedBy && (
                                  <span className="text-micro text-muted-foreground">
                                    via <code className="font-mono">{o.producedBy}</code>
                                    {o.producedAt && <> at {new Date(o.producedAt).toLocaleTimeString()}</>}
                                  </span>
                                )}
                                {o.tags && o.tags.length > 0 && (
                                  <div className="flex gap-1 ml-auto">
                                    {o.tags.map(t => (
                                      <Badge key={t} variant="secondary" className="text-micro">{t}</Badge>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    </CollapsibleContent>
                  </CardContent>
                </Card>
                </Collapsible>
              )}

              {/* ── Expected Outcomes (declared, not yet produced) ── */}
              {(task.expectedOutcomes?.length ?? 0) > 0 && !(task.outcomes?.length) && (
                <Card className="py-0 gap-0">
                  <CardContent className="pt-4 pb-4">
                    <p className="text-label text-muted-foreground mb-3 flex items-center gap-1">
                      <Package className="h-3 w-3" /> Expected Outcomes ({task.expectedOutcomes!.length})
                    </p>
                    <div className="space-y-2">
                      {task.expectedOutcomes!.map((o, i) => (
                        <div key={i} className="rounded-md border border-dashed border-border/50 p-2.5 space-y-1.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <Badge variant="outline" className="text-micro shrink-0">{o.type}</Badge>
                            <span className="text-xs font-medium">{o.label}</span>
                            {o.required && <Badge variant="secondary" className="text-micro shrink-0">required</Badge>}
                          </div>
                          {o.description && <p className="text-micro text-muted-foreground leading-relaxed">{o.description}</p>}
                          {o.path && <code className="block text-micro font-mono text-muted-foreground break-all">{o.path}</code>}
                        </div>
                      ))}
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* ── Metrics ── */}
              {task.metrics.length > 0 && (
                <Card className="py-0 gap-0">
                  <CardContent className="pt-4 pb-4">
                    <p className="text-label text-muted-foreground mb-3">
                      Metrics ({task.metrics.length})
                    </p>
                    <div className="space-y-2">
                      {task.metrics.map((m, i) => (
                        <div key={i} className="flex items-center gap-3 text-sm rounded-md bg-muted/30 px-3 py-2">
                          <span className="font-medium">{m.name}</span>
                          <code className="text-xs text-muted-foreground font-mono truncate">{m.command}</code>
                          <span className="text-xs text-muted-foreground shrink-0 ml-auto">threshold: {m.threshold}</span>
                        </div>
                      ))}
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* ── Details / metadata ── */}
              <Card className="py-0 gap-0">
                <CardContent className="pt-4 pb-4">
                  <p className="text-label text-muted-foreground mb-3">
                    Details
                  </p>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
                    <div>
                      <span className="text-xs text-muted-foreground block mb-0.5">Retries</span>
                      <span>{task.retries} / {task.maxRetries}</span>
                    </div>
                    {task.maxDuration != null && task.maxDuration > 0 && (
                      <div>
                        <span className="text-xs text-muted-foreground block mb-0.5">Timeout</span>
                        <span className="flex items-center gap-1">
                          <Timer className="h-3 w-3" /> {Math.round(task.maxDuration / 1000)}s
                        </span>
                      </div>
                    )}
                    {task.fixAttempts != null && task.fixAttempts > 0 && (
                      <div>
                        <span className="text-xs text-muted-foreground block mb-0.5">Fix Attempts</span>
                        <span>{task.fixAttempts}</span>
                      </div>
                    )}
                    {task.questionRounds != null && task.questionRounds > 0 && (
                      <div>
                        <span className="text-xs text-muted-foreground block mb-0.5">Question Rounds</span>
                        <span>{task.questionRounds}</span>
                      </div>
                    )}
                    {task.resolutionAttempts != null && task.resolutionAttempts > 0 && (
                      <div>
                        <span className="text-xs text-muted-foreground block mb-0.5">Deadlock Resolutions</span>
                        <span>{task.resolutionAttempts}</span>
                      </div>
                    )}
                    {(() => {
                      // both ways: its runs' working time, and creation → end (queue, waits and pauses included)
                      const timing = task.timing ?? computeTaskTiming(task);
                      if (!timing.runs) return null;
                      return (
                        <>
                          <div data-testid="task-work-time">
                            <span className="text-xs text-muted-foreground block mb-0.5">Working time</span>
                            <span title="All its runs (retries and continuations too); pauses, queue and waits on other tasks excluded">
                              {formatTimingMs(timing.workMs)}{timing.partial ? "+" : ""}{timing.runs > 1 ? ` · ${timing.runs} runs` : ""}
                            </span>
                          </div>
                          <div data-testid="task-total-time">
                            <span className="text-xs text-muted-foreground block mb-0.5">{timing.finished ? "Total time" : "Time so far"}</span>
                            <span title="From its creation to the end: queue, waits on other tasks, rate limits and pauses included">
                              {formatTimingMs(timing.totalMs)}{timing.waitMs >= 60_000 ? ` · ${formatTimingMs(timing.waitMs)} waiting or paused` : ""}
                            </span>
                          </div>
                        </>
                      );
                    })()}
                    {task.result && (
                      <>
                        <div>
                          <span className="text-xs text-muted-foreground block mb-0.5">Exit Code</span>
                          <span className={task.result.exitCode !== 0 ? "text-destructive" : ""}>{task.result.exitCode}</span>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Full-width sections below the grid */}
                  <div className="space-y-3 mt-3">
                    {task.dependsOn.length > 0 && (
                      <div>
                        <span className="text-xs text-muted-foreground flex items-center gap-1 mb-1.5">
                          <GitBranch className="h-3 w-3" /> Dependencies ({task.dependsOn.length})
                        </span>
                        <div className="flex flex-col gap-1">
                          {task.dependsOn.map((dep) => {
                            const depTitle = depTitleMap[dep];
                            const depTask = allTasks.find(t => t.id === dep);
                            return (
                              <button
                                key={dep}
                                onClick={() => navigate(`/tasks/${dep}`)}
                                className="flex items-center gap-2 text-left text-xs hover:bg-muted/50 rounded-xs px-2 py-1.5 transition-colors"
                              >
                                <GitBranch className="h-3 w-3 text-muted-foreground shrink-0" />
                                <span className="min-w-0 break-words">{depTitle || dep}</span>
                                {depTask && (
                                  <Badge variant="outline" className="text-micro px-1 py-0 shrink-0">
                                    {depTask.status}
                                  </Badge>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {task.retryPolicy && (
                      <div>
                        <span className="text-xs text-muted-foreground flex items-center gap-1 mb-1.5">
                          <ArrowUpCircle className="h-3 w-3" /> Retry Policy
                        </span>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                          {task.retryPolicy.escalateAfter != null && <span>Escalate after {task.retryPolicy.escalateAfter} failures</span>}
                          {task.retryPolicy.fallbackAgent && <span>Fallback: <code className="font-mono">{task.retryPolicy.fallbackAgent}</code></span>}
                          {task.retryPolicy.escalateModel && <span>Model: <code className="font-mono break-all">{task.retryPolicy.escalateModel}</code></span>}
                        </div>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
              </div>{/* end right column */}
              </div>{/* end description | runs grid */}
            </div>
          </ScrollArea>
        </TabsContent>

        {/* Execution tab — the run as a log or as a chat, and where to steer / continue it */}
        <TabsContent value="execution" className="mt-4 flex-1 min-h-0 overflow-hidden flex flex-col" data-testid="task-execution-tab">
          <TaskExecutionTab task={task} process={process} agent={agentConfig} activity={activity} />
        </TabsContent>

        {/* Rules tab — applied notification rules for this task */}
        <TabsContent value="rules" className="mt-4 flex-1 min-h-0">
          <ScrollArea className="h-full">
            <div className="pr-4 space-y-3 max-w-3xl">
              <p className="text-xs text-muted-foreground leading-relaxed">
                These are the notification rules that would fire for this task, resolved by scope.
                Task-scoped rules replace mission and global rules unless <code className="font-mono text-caption">inherit: true</code> is set.
              </p>
              <TaskAppliedRules task={task} missionGroup={task.group} />
            </div>
          </ScrollArea>
        </TabsContent>
      </Tabs>

      {/* File preview dialog */}
      <FilePreviewDialog preview={previewState} onClose={closePreview} />
    </div>
      {/* Computer and browser: the screen the run uses and its browser steps */}
      <ComputerSidePanel
        open={panel.open}
        onOpenChange={panel.setOpen}
        items={panelItems}
        computerId={panelComputerId}
        computerName={runComputer?.name}
        live={panelLive}
        className="ml-4 rounded-card border"
      />
    </PageFill>
  );
}

/**
 * Execution: the run as the event Log or as a Chat (the choice kept per person; ?view= wins), the
 * live activity of a running task, and the controls to steer or continue it (only here).
 */
function TaskExecutionTab({ task, process, agent, activity }: { task: Task; process?: AgentProcess; agent?: AgentConfig; activity: TaskActivity }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [savedView, setSavedView] = useState<TaskExecutionView>(readExecutionView);
  const view = parseExecutionView(searchParams.get("view")) ?? savedView;
  const setView = (next: TaskExecutionView) => {
    setSavedView(next);
    writeExecutionView(next);
    setSearchParams((current) => {
      const params = new URLSearchParams(current);
      params.set("tab", "execution");
      params.set("view", next);
      return params;
    }, { replace: true });
  };

  const steeringAvailable = taskSteering(task, process).isAvailable;
  const taskDirections = useTaskDirections(steeringAvailable || view === "chat" ? task.id : null, {
    pollIntervalMs: steeringAvailable ? 1_000 : 0,
  });

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-3">
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <SegmentedControl size="sm" aria-label="Execution view" value={view} onValueChange={setView}>
          <ToggleGroupItem value="log" data-testid="execution-view-log">
            <ListTree className="h-4 w-4" /> Log
          </ToggleGroupItem>
          <ToggleGroupItem value="chat" data-testid="execution-view-chat">
            <MessagesSquare className="h-4 w-4" /> Chat
          </ToggleGroupItem>
        </SegmentedControl>
        {/* Live activity for running tasks */}
        {process && <div className="min-w-0 flex-1"><LiveActivityStrip process={process} /></div>}
      </div>
      {view === "chat" ? (
        <TaskChatView
          task={task}
          process={process}
          agent={agent}
          entries={activity.entries}
          isLoading={activity.isLoading}
          directions={taskDirections}
        />
      ) : (
        <>
          <TaskDirectionComposer task={task} process={process} taskDirections={taskDirections} />
          <ActivityPanel activity={activity} isActive={task.status === "in_progress" || task.status === "assigned"} />
        </>
      )}
    </div>
  );
}

/**
 * Render applied notification rules for a task. Lives outside the
 * TaskDetailPage so the resolution is colocated with the wrapper that
 * fetches global + mission scope, keeping the main page lean.
 */
function TaskAppliedRules({ task, missionGroup }: { task: Task; missionGroup?: string }) {
  const { config } = useConfig();
  const { missions } = useMissions();
  const globalRules = ((config?.settings?.notifications as { rules?: AnyRule[] } | undefined)?.rules) ?? [];
  const taskScoped: ScopedRules | undefined = (task as Task & { notifications?: ScopedRules }).notifications;
  const parentMission = missionGroup
    ? missions.find(m => m.name === missionGroup)
    : undefined;
  const missionScoped: ScopedRules | undefined = parentMission
    ? (parentMission as typeof parentMission & { notifications?: ScopedRules }).notifications
    : undefined;
  return (
    <AppliedRulesPanel
      variant="task"
      taskScoped={taskScoped}
      missionScoped={missionScoped}
      globalRules={globalRules}
    />
  );
}

"use client";

import { useContext, useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from "@/components/ui/collapsible";
import { MessageResponse } from "@/components/ai-elements/message";
import { FilePreviewDialog } from "@/components/shared/file-preview";
import { useFilePreview } from "@/components/shared/use-file-preview";
import { mimeFromPath, previewCategory } from "@/components/shared/file-preview-utils";
import { cn } from "@/lib/utils";
import { useAgentFace } from "@/lib/agent-faces";
import { apiUrl, config } from "@/lib/config";
import { ToolResultArtifacts } from "@/components/shared/tool-result-artifacts";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "sonner";
import {
  Loader2,
  ChevronRight,
  Check,
  Copy,
  ExternalLink,
  PictureInPicture2,
} from "lucide-react";
import { ToolInputFields } from "./tool-input-fields";
import { useChatSandbox } from "@/components/sandbox/sandbox-context";
import { PLACEMENT_INFO, toolPlacement } from "@/lib/sandbox-api";
import { EnvFromVaultChips } from "@/components/ai-elements/env-from-vault-chips";
import { envFromVaultRefs } from "@/components/ai-elements/env-from-vault";
import { describeTool, groupSummary, isRunning, toolErrorReason, type ToolCallInfo } from "./tool-summary";
import { ToolKindDetails, ToolKindIcon, ToolLineBadges, ToolMediaImages, ToolPreview, ToolThumbStrip } from "./tool-cards";
import { fileInfoOf, planItemsOf, agentAnswerOf, agentQuestionOf, toolKind } from "./tool-kinds";
import { ToolBrowserContext, useToolBrowserContext } from "./tool-context";

// ── Types ──

export type { ToolState, ToolCallInfo, ToolSummary } from "./tool-summary";

// ── Helpers ──

/** Tools whose first argument is a file path that can be previewed */
const FILE_TOOLS = new Set(["write", "edit", "read"]);

/** Extract file path from tool arguments, only if the file type is previewable */
function extractFilePath(tool: ToolCallInfo): string | undefined {
  if (!FILE_TOOLS.has(tool.name)) return undefined;
  const args = tool.arguments;
  if (!args) return undefined;
  // write/read/edit all use "path" as the key
  const p = args.path ?? args.filePath ?? args.file;
  if (typeof p !== "string") return undefined;
  // Only return path if the file has a known previewable MIME type
  const mime = mimeFromPath(p);
  if (!mime) return undefined;
  const category = previewCategory(mime);
  if (category === "binary") return undefined;
  return p;
}

/** Friendly labels for client-side interactive tools (preparing state) */
const INTERACTIVE_LABELS: Record<string, string> = {
  ask_user: "Asking a question…",
  open_file: "Opening file…",
  create_mission: "Creating mission…",
  set_vault_entry: "Saving to vault…",
  update_vault_credentials: "Updating vault credentials…",
  navigate_to: "Navigating…",
  open_tab: "Opening tab…",
  set_design: "Updating design…",
};

function formatProgress(progress: NonNullable<ToolCallInfo["progress"]>): string {
  const elapsed = typeof progress.elapsedMs === "number"
    ? ` · ${Math.max(0, Math.floor(progress.elapsedMs / 1000))}s`
    : "";
  return `${progress.status ?? progress.message}${elapsed}`;
}

/** Output that reads best as monospace text (JSON, shell, files) rather than markdown. */
const MONO_RESULT_TOOLS = new Set([
  "bash", "read", "read_file", "write", "write_file", "edit", "edit_file", "glob", "grep", "grep_files", "ls",
]);

function looksLikeJson(text: string): boolean {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

function looksLikeDiff(text: string): boolean {
  return /^@@ .* @@/m.test(text) || (/^\+[^+]/m.test(text) && /^-[^-]/m.test(text) && /^(?:---|\+\+\+) /m.test(text));
}

function prettyJson(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}

/** Calls whose details read better as their own block (file, question and answer, plan) than as raw input. */
function kindDetailsOf(tool: ToolCallInfo): "file" | "agent" | "plan" | undefined {
  if (tool.diff) return undefined;
  const kind = toolKind(tool.name);
  if (kind === "file" && fileInfoOf(tool)) return "file";
  if (kind === "agent" && (agentQuestionOf(tool) || agentAnswerOf(tool))) return "agent";
  if (kind === "plan" && planItemsOf(tool).length > 0) return "plan";
  return undefined;
}

// ── Small pieces ──

/** Copy icon that shows on hover of its section. */
function CopyIcon({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }).catch(() => undefined);
      }}
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-control text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover/section:opacity-100 [@media(hover:none)]:opacity-100"
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
    </button>
  );
}

/** One part of an opened call (what it was given, what came back), a hairline above the next. */
function Section({ title, copyText, meta, children }: { title: string; copyText?: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <section className="group/section min-w-0 border-t border-border/50 px-3 py-2 first:border-t-0">
      <header className="mb-1 flex min-h-5 items-center gap-1.5 text-micro text-muted-foreground">
        <span className="font-medium">{title}</span>
        {meta ? <span className="text-muted-foreground/70">{meta}</span> : null}
        <span className="flex-1" />
        {copyText ? <CopyIcon text={copyText} label={`Copy ${title.toLowerCase()}`} /> : null}
      </header>
      {children}
    </section>
  );
}

const MONO = "max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-caption leading-relaxed";

function DiffText({ text }: { text: string }) {
  return (
    <pre className={cn(MONO, "text-muted-foreground")}>
      {text.split("\n").map((line, i) => (
        <span
          key={i}
          className={cn(
            "block",
            line.startsWith("+") && !line.startsWith("+++") && "bg-success/10 text-success",
            line.startsWith("-") && !line.startsWith("---") && "bg-destructive/10 text-destructive",
            line.startsWith("@@") && "text-info",
          )}
        >
          {line || " "}
        </span>
      ))}
    </pre>
  );
}

/** Where the tool ran: "Sandbox · Daytona" when the chat has a sandbox. */
function SandboxNote({ toolName }: { toolName: string }) {
  const sandbox = useChatSandbox();
  if (!sandbox || sandbox.provider === "local") return null;
  const placement = toolPlacement(toolName);
  if (placement === "host") return null;
  const where = sandbox.provider === "bwrap" ? "bubblewrap" : sandbox.provider === "e2b" ? "E2B" : sandbox.provider === "daytona" ? "Daytona" : sandbox.provider;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="shrink-0">Ran in sandbox · {where}</span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64 text-xs">{PLACEMENT_INFO[placement].description}</TooltipContent>
    </Tooltip>
  );
}

function linesOf(text: string): number {
  return text.replace(/\n$/, "").split("\n").length;
}

// ── Details (expanded) ──

function ToolDetails({ tool, onOpenFile }: { tool: ToolCallInfo; onOpenFile?: () => void }) {
  const draftRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (!tool.argumentsText || !draftRef.current) return;
    draftRef.current.scrollTop = draftRef.current.scrollHeight;
  }, [tool.argumentsText]);

  const args = tool.arguments && Object.keys(tool.arguments).length > 0 ? tool.arguments : undefined;
  const argsText = args ? JSON.stringify(args, null, 2) : undefined;
  // bash (Polpo), Bash (Claude Code), shell (Codex: the command may be a list)
  const lower = tool.name.toLowerCase();
  const rawCommand = lower === "bash" || lower === "shell" ? args?.command : undefined;
  const command = typeof rawCommand === "string" ? rawCommand : Array.isArray(rawCommand) ? rawCommand.map(String).join(" ") : undefined;
  // the command is shown on its own: the other arguments (timeout, cwd…) still listed under it
  const otherArgs = command !== undefined && args ? Object.fromEntries(Object.entries(args).filter(([k]) => k !== "command")) : undefined;
  const result = tool.result;
  const isError = tool.state === "error";
  const mono = !!result && (MONO_RESULT_TOOLS.has(lower) || looksLikeJson(result) || isError);
  // an edit with its diff: the change instead of the raw input
  const diff = tool.diff;
  // a file (name, path, content or change), a question and its answer, a plan: their own block
  const kindDetails = kindDetailsOf(tool);

  const hasAnything = !!tool.progress || !!args || !!tool.argumentsText || !!result || !!diff;
  if (!hasAnything) {
    return (
      <p className="mt-1 text-caption text-muted-foreground/70">
        {isRunning(tool.state) ? "Waiting for input…" : "No input or output."}
      </p>
    );
  }

  return (
    <div
      className="mt-1.5 min-w-0 overflow-hidden rounded-card border border-border/60 bg-muted/20"
      data-testid="tool-call-details"
    >
      {tool.state === "calling" && tool.progress && (
        <p className="border-b border-border/50 px-3 py-1.5 text-caption text-muted-foreground" title={tool.progress.message}>
          {formatProgress(tool.progress)}
        </p>
      )}

      {kindDetails ? (
        <section className="min-w-0 px-3 py-2">
          <ToolKindDetails tool={tool} renderDiff={(text) => <div data-testid="tool-call-diff"><DiffText text={text} /></div>} />
        </section>
      ) : command !== undefined ? (
        <Section title="Command" copyText={command}>
          <pre className={cn(MONO, "text-foreground")}>$ {command}</pre>
          {otherArgs && Object.keys(otherArgs).length > 0 && (
            <div className="mt-1.5"><ToolInputFields args={otherArgs} /></div>
          )}
        </Section>
      ) : diff ? (
        <Section title="Changes" copyText={diff}>
          <div data-testid="tool-call-diff"><DiffText text={diff} /></div>
        </Section>
      ) : args && argsText ? (
        <Section title="Input" copyText={argsText}>
          <ToolInputFields args={args} />
        </Section>
      ) : null}

      {!args && tool.argumentsText && (
        <Section title="Input draft" copyText={tool.argumentsText}>
          <pre ref={draftRef} className={cn(MONO, "text-muted-foreground")}>{tool.argumentsText}</pre>
        </Section>
      )}

      {result && ((kindDetails !== "agent" && kindDetails !== "plan") || isError) && (
        <Section
          title={isError ? "Error" : "Output"}
          copyText={result}
          meta={mono && !isError && linesOf(result) > 1 ? `${linesOf(result)} lines` : undefined}
        >
          {isError ? (
            <pre className={cn(MONO, "text-destructive")}>{result}</pre>
          ) : looksLikeDiff(result) ? (
            <DiffText text={result} />
          ) : mono ? (
            <pre className={cn(MONO, "text-muted-foreground")}>{looksLikeJson(result) ? prettyJson(result) : result}</pre>
          ) : (
            <div className="max-h-64 overflow-auto text-caption text-foreground">
              <MessageResponse>{result}</MessageResponse>
            </div>
          )}
          {!isError && <ToolResultArtifacts result={result} className="mt-1.5" />}
        </Section>
      )}

      {/* the technical side, kept but quiet: the tool's own name, where it ran, the file it touched */}
      <footer className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-border/50 px-3 py-1.5 text-micro text-muted-foreground/80">
        <span className="font-mono" title="Tool name">{tool.name}</span>
        <SandboxNote toolName={tool.name} />
        {onOpenFile && (
          <button type="button" onClick={onOpenFile} className="inline-flex items-center gap-1 hover:text-foreground">
            <ExternalLink className="h-3 w-3" aria-hidden />
            Open file
          </button>
        )}
      </footer>
    </div>
  );
}

/** "annunci/2026/" faded, "scheda.md" plain: a path reads by its file name. */
function TargetText({ target }: { target: string }) {
  const slash = target.lastIndexOf("/");
  if (slash > 0 && slash < target.length - 1 && !/\s/.test(target) && !/^https?:/i.test(target)) {
    return (
      <span className="text-muted-foreground">
        <span className="opacity-60">{target.slice(0, slash + 1)}</span>
        {target.slice(slash + 1)}
      </span>
    );
  }
  return <span className="text-muted-foreground">{target}</span>;
}

/** The round marker on the left of a call: its kind, a spinner while it runs, red when it failed. */
function StatusNode({ tool }: { tool: ToolCallInfo }) {
  const running = isRunning(tool.state);
  const isError = tool.state === "error";
  return (
    <span
      className={cn(
        "relative z-10 flex size-5 shrink-0 items-center justify-center rounded-pill border bg-background",
        isError ? "border-destructive/40 text-destructive" : tool.state === "interrupted" ? "border-warning/40 text-warning" : "border-border text-muted-foreground",
      )}
      aria-hidden
    >
      {running
        ? <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
        : <ToolKindIcon name={tool.name} className="opacity-100" />}
    </span>
  );
}

// ── One tool call: a muted line, details on click ──

export interface ToolInvocationProps extends HTMLAttributes<HTMLDivElement> {
  tool: ToolCallInfo;
  defaultOpen?: boolean;
  /** A step in a group's timeline: the rail runs down to the next step. */
  nested?: boolean;
  /** The group's last step: no rail below it. */
  last?: boolean;
}

export function ToolInvocation({
  tool,
  defaultOpen,
  nested = false,
  last = false,
  className,
  ...props
}: ToolInvocationProps) {
  // Closed unless the person opens it: a call never opens or closes by itself (running,
  // streaming its input or finishing), so the chat does not jump while the agent works.
  const [open, setOpen] = useState(defaultOpen ?? false);
  const [movingToBackground, setMovingToBackground] = useState(false);
  const face = useAgentFace();
  const browserCtx = useToolBrowserContext(tool.id);
  const filePath = extractFilePath(tool);
  const vaultEnv = tool.name === "bash" ? envFromVaultRefs(tool.arguments) : [];
  const { previewState, openPreview, closePreview } = useFilePreview();

  const handleFileClick = () => {
    if (!filePath) return;
    const basename = filePath.split("/").pop() ?? filePath;
    openPreview({
      label: basename,
      path: filePath,
      mimeType: mimeFromPath(filePath),
    });
  };

  const openImage = (path: string) => {
    openPreview({ label: path.split("/").pop() ?? path, path, mimeType: mimeFromPath(path) });
  };

  const moveToBackground = async () => {
    setMovingToBackground(true);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
      const response = await fetch(apiUrl("/api/v1/background-waits/from-active"), {
        method: "POST",
        headers,
        credentials: "include",
        body: JSON.stringify({ toolCallId: tool.id }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? "Could not move wait to background");
      window.dispatchEvent(new Event("polpo:background-waits-changed"));
      toast.success("Wait moved to background");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not move wait to background");
      setMovingToBackground(false);
    }
  };

  // Interactive / client-side tools: a muted "Asking a question…" line while preparing
  // with no input yet, nothing once executed (their own card takes over). When argument
  // deltas arrive, fall through to the regular line so the payload can be watched.
  const interactiveLabel = INTERACTIVE_LABELS[tool.name];
  if (interactiveLabel) {
    if (tool.state === "preparing" && !tool.argumentsText && !tool.arguments) {
      return (
        <div
          className={cn("flex items-center gap-2 py-0.5 text-small text-muted-foreground", className)}
          data-testid="tool-call"
          data-tool-state={tool.state}
          {...props}
        >
          <Loader2 className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" />
          <span className="text-shimmer">{interactiveLabel}</span>
        </div>
      );
    }
    if (tool.state !== "preparing") return null;
  }

  const described = describeTool(tool, browserCtx);
  // an agent is called by the name people know, not its technical one
  const summary = toolKind(tool.name) === "agent" && described.target
    ? { ...described, target: face(described.target).label, text: `${described.label} · ${face(described.target).label}` }
    : described;
  const running = isRunning(tool.state);
  const isError = tool.state === "error";
  const reason = isError ? toolErrorReason(tool) : undefined;
  // "Read file · a.md" or, for searches, "Searched the web for “x”"
  const dotted = !!summary.target && summary.text === `${summary.label} · ${summary.target}`;

  return (
    <>
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        className={cn("group/call relative flex min-w-0 gap-2.5 text-small", !nested && "my-1.5", className)}
        data-testid="tool-call"
        data-tool-state={tool.state}
        {...props}
      >
        {/* the rail: the marker, and in a group a hairline down to the next step */}
        <div className="relative flex w-5 shrink-0 justify-center">
          {nested && !last && (
            <span className="absolute bottom-0 left-1/2 top-5 w-px -translate-x-1/2 bg-border" aria-hidden />
          )}
          <StatusNode tool={tool} />
        </div>

        <div className={cn("min-w-0 flex-1", nested && !last && "pb-2")}>
          <div className="flex min-h-5 min-w-0 items-center gap-1.5">
            <CollapsibleTrigger
              className="group/line flex min-w-0 items-center gap-1.5 rounded-control text-left text-foreground/90 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              data-testid="tool-call-line"
              title={summary.text}
            >
              <span
                className={cn(
                  "min-w-0 truncate",
                  running && "text-shimmer",
                  isError && "text-destructive",
                  tool.state === "interrupted" && "text-warning",
                )}
              >
                <span className="font-medium">{summary.label}</span>
                {summary.target && (dotted ? <span className="text-muted-foreground/50"> · </span> : " ")}
                {summary.target && <TargetText target={summary.target} />}
              </span>
              {running && tool.state === "calling" && tool.progress && (
                <span className="min-w-0 shrink truncate text-caption text-muted-foreground/70" title={tool.progress.message}>
                  · {formatProgress(tool.progress)}
                </span>
              )}
              {isError && (
                <span className="min-w-0 shrink truncate text-caption text-destructive/80" data-testid="tool-call-reason">
                  · {reason ?? "failed"}
                </span>
              )}
              {tool.state === "interrupted" && <span className="shrink-0 text-caption text-warning/80">· waiting</span>}
              <ChevronRight
                className="h-3 w-3 shrink-0 text-muted-foreground opacity-0 transition-[transform,opacity] group-hover/call:opacity-100 group-focus-visible/line:opacity-100 group-data-[state=open]/line:rotate-90 group-data-[state=open]/line:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
                aria-hidden
              />
            </CollapsibleTrigger>
            <ToolLineBadges tool={tool} />
            {filePath && tool.state === "completed" && (
              <button
                type="button"
                onClick={handleFileClick}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded-control text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover/call:opacity-100 [@media(hover:none)]:opacity-100"
                title={`Open ${filePath}`}
                aria-label={`Open ${filePath.split("/").pop()}`}
              >
                <ExternalLink className="h-3 w-3" />
              </button>
            )}
            <EnvFromVaultChips refs={vaultEnv} />
            {tool.name === "wait_for_task" && tool.state === "calling" && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-control text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                    onClick={() => { void moveToBackground(); }}
                    disabled={movingToBackground}
                    aria-label="Move wait to background"
                  >
                    {movingToBackground
                      ? <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                      : <PictureInPicture2 className="h-3 w-3" />}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" className="text-xs">Move wait to background</TooltipContent>
              </Tooltip>
            )}
          </div>

          {/* the page, screenshot, images, answer or results: visible without opening the call */}
          <ToolPreview tool={tool} ctx={browserCtx} onOpenImage={openImage} expanded={open} />
          {/* images the tool returned (a connector's camera snapshot), kept in the media log */}
          {tool.images?.length ? <ToolMediaImages images={tool.images} label={summary.text} /> : null}

          <CollapsibleContent className="data-[state=open]:animate-in data-[state=open]:fade-in-0 motion-reduce:animate-none">
            <ToolDetails tool={tool} onOpenFile={filePath && tool.state === "completed" ? handleFileClick : undefined} />
          </CollapsibleContent>
        </div>
      </Collapsible>

      {/* File preview dialog (only mounts when active) */}
      <FilePreviewDialog preview={previewState} onClose={closePreview} />
    </>
  );
}

// ── Grouped tool calls (2+): "Searched the web, read 4 files ›", closed; opened, a timeline ──

export interface ToolCallGroupProps extends HTMLAttributes<HTMLDivElement> {
  tools: ToolCallInfo[];
}

/** Is this an interactive tool that has already been executed? (should be hidden) */
function isHiddenInteractive(t: ToolCallInfo): boolean {
  return t.name in INTERACTIVE_LABELS && t.state !== "preparing";
}

export function ToolCallGroup({ tools, className, ...props }: ToolCallGroupProps) {
  // Separate: interactive tools preparing (inline), hidden interactive (executed), visible tools
  const preparingInteractive = tools.filter((t) => t.name in INTERACTIVE_LABELS && t.state === "preparing");
  const visibleTools = tools.filter((t) => !isHiddenInteractive(t));

  // Only non-interactive tools go in the group
  const listTools = visibleTools.filter((t) => !(t.name in INTERACTIVE_LABELS));
  const active = listTools.filter((t) => isRunning(t.state));
  const errorCount = listTools.filter((t) => t.state === "error").length;
  const isCalling = active.length > 0;
  const hasError = errorCount > 0;
  // closed until the person opens it, never by itself
  const [open, setOpen] = useState(false);

  const browserContexts = useContext(ToolBrowserContext);
  const { previewState, openPreview, closePreview } = useFilePreview();
  const openImage = (path: string) => {
    openPreview({ label: path.split("/").pop() ?? path, path, mimeType: mimeFromPath(path) });
  };

  const n = listTools.length;
  const currentTool = isCalling ? active[active.length - 1] : undefined;
  const current = currentTool ? describeTool(currentTool, browserContexts?.get(currentTool.id)).text : undefined;
  // running: "Using 3 tools · Reading file · a.md"; done: what they did, in words
  const headline = isCalling ? `Using ${n} ${n === 1 ? "tool" : "tools"}` : groupSummary(listTools);

  return (
    <>
      {/* Interactive tools in preparing state — shown inline above the group */}
      {preparingInteractive.map((tool) => (
        <ToolInvocation key={tool.id} tool={tool} />
      ))}

      {n > 0 && (
        <Collapsible
          open={open}
          onOpenChange={setOpen}
          className={cn("my-1.5 min-w-0 text-small", className)}
          data-testid="tool-call-group"
          data-tool-state={isCalling ? "calling" : hasError ? "error" : "completed"}
          {...props}
        >
          <CollapsibleTrigger
            className="group/line flex min-w-0 max-w-full items-center gap-1.5 rounded-control text-left text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            data-testid="tool-call-group-line"
            title={`${n} ${n === 1 ? "tool" : "tools"}`}
          >
            {/* Plain text, no status icons: "Read 4 files, ran a command · 1 failed ›" */}
            <span className={cn("min-w-0 truncate", isCalling && "text-shimmer")}>
              {headline}
              {hasError && (
                <span className="text-destructive" data-testid="tool-call-group-errors">
                  {` · ${errorCount} failed`}
                </span>
              )}
            </span>
            {current && (
              <span className="min-w-0 truncate text-caption text-muted-foreground/70">· {current}</span>
            )}
            <ChevronRight
              className="h-3 w-3 shrink-0 transition-transform group-data-[state=open]/line:rotate-90 motion-reduce:transition-none"
              aria-hidden
            />
          </CollapsibleTrigger>

          {/* collapsed: the screenshots and images these calls made, as thumbnails */}
          {!open && <ToolThumbStrip tools={listTools} onOpen={openImage} />}
          {!open && <ToolMediaImages images={listTools.flatMap((t) => t.images ?? [])} />}

          <CollapsibleContent className="data-[state=open]:animate-in data-[state=open]:fade-in-0 motion-reduce:animate-none">
            <div className="mt-2 min-w-0">
              {listTools.map((tool, i) => (
                <ToolInvocation key={tool.id} tool={tool} nested last={i === listTools.length - 1} />
              ))}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
      <FilePreviewDialog preview={previewState} onClose={closePreview} />
    </>
  );
}

// ── Inline list of tool calls (messages without segments) ──

export interface ToolCallListProps extends HTMLAttributes<HTMLDivElement> {
  tools: ToolCallInfo[];
}

export function ToolCallList({ tools, className, ...props }: ToolCallListProps) {
  if (tools.length === 0) return null;
  if (tools.length > 1) return <ToolCallGroup tools={tools} className={className} {...props} />;

  return <ToolInvocation tool={tools[0]} className={className} {...props} />;
}

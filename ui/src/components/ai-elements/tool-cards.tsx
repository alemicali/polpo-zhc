/**
 * Per-tool pieces of a tool call in chat: the small icon on its line, the badges next to it
 * (exit code, rows, status, lines changed), the card under it when the call has something to
 * show (the page the browser opened, a screenshot, generated images, the other agent's answer,
 * search results, the plan) and friendlier details (a write's content, an edit's change, a
 * question and its answer). Monochrome, theme tokens only; thumbnails load lazily through the
 * files API (`?thumb=1`), and click to open full size in the file preview.
 */
import { memo, useMemo, useState, type ReactNode } from "react";
import {
  CheckCircle2,
  Circle,
  CircleDot,
  Database,
  Download,
  FilePen,
  FileText,
  Globe,
  Image as ImageIcon,
  ImageOff,
  ListTodo,
  MessagesSquare,
  PackageCheck,
  Search,
  Sparkles,
  Split,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";
import { MessageResponse } from "@/components/ai-elements/message";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { useAgentFace } from "@/lib/agent-faces";
import { useAgentColor } from "@/lib/agent-colors";
import { fileReadUrl } from "@/components/shared/file-preview-utils";
import { apiUrl } from "@/lib/config";
import { cn } from "@/lib/utils";
import type { ToolCallInfo } from "./tool-summary";
import {
  agentAnswerOf,
  agentQuestionOf,
  agentTargetOf,
  baseName,
  browserPageOf,
  dataRowsOf,
  fetchStatusOf,
  fileInfoOf,
  inputImagesOf,
  planItemsOf,
  screenshotPathOf,
  shellExitOf,
  thumbnailsOf,
  toolKind,
  webResultsOf,
  type BrowserContext,
  type ToolKind,
} from "./tool-kinds";

const KIND_ICON: Record<ToolKind, LucideIcon> = {
  browser: Globe,
  image: ImageIcon,
  file: FileText,
  shell: Terminal,
  search: Search,
  fetch: Download,
  agent: MessagesSquare,
  data: Database,
  decide: Split,
  outcome: PackageCheck,
  plan: ListTodo,
  skill: Sparkles,
  generic: Wrench,
};

/** The muted icon at the start of a tool line (an edit gets a pen). */
export function ToolKindIcon({ name, className }: { name: string; className?: string }) {
  const kind = toolKind(name);
  const Icon = kind === "file" && /write|edit|change|patch/i.test(name) ? FilePen : KIND_ICON[kind];
  return <Icon className={cn("h-3 w-3 shrink-0 opacity-70", className)} aria-hidden data-testid="tool-kind-icon" data-kind={kind} />;
}

const BADGE = "inline-flex h-4 shrink-0 items-center rounded-badge bg-muted/70 px-1.5 text-micro tabular-nums";

/** Exit code, rows, HTTP status, lines: the one fact worth seeing without opening the call. */
export function ToolLineBadges({ tool }: { tool: ToolCallInfo }) {
  if (tool.state !== "completed" && tool.state !== "error") return null;
  const kind = toolKind(tool.name);
  if (kind === "shell") {
    const exit = shellExitOf(tool);
    if (exit === undefined) return null;
    const ok = exit === 0;
    return (
      <span
        className={cn(BADGE, ok ? "text-muted-foreground" : "bg-destructive/10 text-destructive")}
        data-testid="tool-exit-code"
      >
        {exit === "timeout" ? "timed out" : `exit ${exit}`}
      </span>
    );
  }
  if (kind === "data") {
    const rows = dataRowsOf(tool);
    return rows === undefined ? null : <span className={cn(BADGE, "text-muted-foreground")} data-testid="tool-rows">{rows} {rows === 1 ? "row" : "rows"}</span>;
  }
  if (kind === "fetch") {
    const status = fetchStatusOf(tool);
    if (!status) return null;
    const bad = /^[45]\d\d$/.test(status);
    return <span className={cn(BADGE, bad ? "bg-destructive/10 text-destructive" : "text-muted-foreground")} data-testid="tool-status">{status}</span>;
  }
  if (kind === "file") {
    const info = fileInfoOf(tool);
    if (!info) return null;
    if (info.added !== undefined && info.removed !== undefined) {
      return (
        <span className={cn(BADGE, "gap-1 text-muted-foreground")} data-testid="tool-lines">
          {(info.added > 0 || info.removed === 0) && <span className="text-success">+{info.added}</span>}
          {info.removed > 0 && <span className="text-destructive">−{info.removed}</span>}
        </span>
      );
    }
    if (info.lines !== undefined) {
      return <span className={cn(BADGE, "text-muted-foreground")} data-testid="tool-lines">{info.lines} {info.lines === 1 ? "line" : "lines"}</span>;
    }
  }
  return null;
}

// ── Thumbnails ──

export const ToolThumb = memo(function ToolThumb({
  path,
  onOpen,
  variant = "square",
  caption,
}: {
  path: string;
  onOpen?: (path: string) => void;
  /** wide: a screenshot (16:10, top of the page); square: an image. */
  variant?: "wide" | "square" | "small";
  caption?: string;
}) {
  const [failed, setFailed] = useState(false);
  const name = baseName(path);
  const box = variant === "wide" ? "aspect-video w-48 sm:w-56" : variant === "small" ? "size-12" : "size-24 sm:size-28";
  if (failed) {
    return (
      <span
        className="inline-flex max-w-full items-center gap-1 rounded-control border border-border/60 px-1.5 py-0.5 text-micro text-muted-foreground"
        title={path}
        data-testid="tool-thumb-missing"
      >
        <ImageOff className="h-3 w-3 shrink-0" aria-hidden />
        <span className="truncate">{name}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpen?.(path)}
      className={cn(
        "group/thumb relative block max-w-full shrink-0 overflow-hidden rounded-control border border-border/60 bg-muted/30 text-left transition-colors hover:border-foreground/30",
        box,
      )}
      title={caption ? `${caption} — ${path}` : `Open ${name}`}
      aria-label={`Open ${name}`}
      data-testid="tool-thumb"
    >
      <img
        src={`${fileReadUrl(path)}&thumb=1`}
        alt={caption ?? name}
        loading="lazy"
        decoding="async"
        className={cn("h-full w-full object-cover", variant === "wide" && "object-top")}
        onError={() => setFailed(true)}
      />
    </button>
  );
});

/** A row of thumbnails that wraps (one column of them on narrow screens). */
function ThumbRow({ paths, onOpen, variant, caption }: { paths: string[]; onOpen?: (p: string) => void; variant?: "wide" | "square" | "small"; caption?: string }) {
  return (
    <div className="flex min-w-0 flex-wrap gap-1.5">
      {paths.map((p) => <ToolThumb key={p} path={p} onOpen={onOpen} variant={variant} caption={caption} />)}
    </div>
  );
}

/** The Media page with one entry open. */
const mediaHref = (mediaId: string) => `/media?image=${encodeURIComponent(mediaId)}`;

/**
 * Images a tool returned in the chat (a connector's camera snapshot), saved in the media log:
 * their previews, each opening its entry on the Media page.
 */
export function ToolMediaImages({ images, label }: { images: NonNullable<ToolCallInfo["images"]>; label?: string }) {
  const inRouter = useInRouterContext();
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  if (!images.length) return null;
  return (
    <div className="mt-1 flex min-w-0 flex-wrap gap-1.5" data-testid="tool-media-images">
      {images.map((img) => {
        const key = `${img.mediaId}#${img.index}`;
        const title = `${label ? `${label} — ` : ""}open in Media`;
        const className = "group/thumb relative block size-24 max-w-full shrink-0 overflow-hidden rounded-control border border-border/60 bg-muted/30 transition-colors hover:border-foreground/30 sm:size-28";
        const body = failed.has(key)
          ? <span className="flex h-full w-full items-center justify-center text-muted-foreground"><ImageOff className="h-4 w-4" aria-hidden /></span>
          : (
            <img
              src={apiUrl(`${img.url}${img.url.includes("?") ? "&" : "?"}thumb=1`)}
              alt={label ?? "Image from the tool"}
              loading="lazy"
              decoding="async"
              className="h-full w-full object-cover"
              onError={() => setFailed((prev) => new Set(prev).add(key))}
            />
          );
        return inRouter
          ? <Link key={key} to={mediaHref(img.mediaId)} className={className} title={title} aria-label={title} data-testid="tool-media-image">{body}</Link>
          : <a key={key} href={mediaHref(img.mediaId)} className={className} title={title} aria-label={title} data-testid="tool-media-image">{body}</a>;
      })}
    </div>
  );
}

/** The pictures a group of calls produced, shown under the collapsed "Used N tools" line. */
export function ToolThumbStrip({ tools, onOpen, max = 6 }: { tools: ToolCallInfo[]; onOpen?: (p: string) => void; max?: number }) {
  const shots = useMemo(() => {
    const all: Array<{ path: string; wide: boolean }> = [];
    for (const t of tools) for (const p of thumbnailsOf(t)) if (!all.some((x) => x.path === p)) all.push({ path: p, wide: !!screenshotPathOf(t) });
    return all;
  }, [tools]);
  if (shots.length === 0) return null;
  const shown = shots.slice(-max);
  const more = shots.length - shown.length;
  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5" data-testid="tool-thumb-strip">
      {shown.map((s) => <ToolThumb key={s.path} path={s.path} onOpen={onOpen} variant={s.wide ? "wide" : "square"} />)}
      {more > 0 && <span className="text-caption text-muted-foreground">+{more}</span>}
    </div>
  );
}

// ── The card under the line ──

const CARD = "mt-1.5 min-w-0 max-w-full rounded-card border border-border/50 bg-muted/20 px-3 py-2";

function PageCard({ title, host, url }: { title?: string; host?: string; url?: string }) {
  const body = (
    <>
      <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-small text-foreground">{title ?? host ?? url}</span>
        {host && <span className="block truncate text-micro text-muted-foreground">{host}</span>}
      </span>
    </>
  );
  return url && /^https?:\/\//i.test(url) ? (
    <a href={url} target="_blank" rel="noreferrer noopener" className={cn(CARD, "flex items-center gap-2 transition-colors hover:border-foreground/30 sm:max-w-md")} data-testid="tool-page-card">
      {body}
    </a>
  ) : (
    <div className={cn(CARD, "flex items-center gap-2 sm:max-w-md")} data-testid="tool-page-card">{body}</div>
  );
}

function Bubble({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("min-w-0 rounded-card rounded-tl-xs bg-muted/40 px-2.5 py-1.5 text-caption text-foreground", className)}>{children}</div>;
}

function PlanList({ tool, limit }: { tool: ToolCallInfo; limit?: number }) {
  const items = planItemsOf(tool);
  if (items.length === 0) return null;
  const shown = limit ? items.slice(0, limit) : items;
  return (
    <ul className="space-y-0.5" data-testid="tool-plan">
      {shown.map((item, i) => {
        const Icon = item.status === "completed" ? CheckCircle2 : item.status === "in_progress" ? CircleDot : Circle;
        return (
          <li key={i} className={cn("flex min-w-0 items-start gap-1.5 text-caption", item.status === "completed" ? "text-muted-foreground line-through" : "text-foreground")}>
            <Icon className={cn("mt-0.5 h-3 w-3 shrink-0", item.status === "completed" ? "text-success" : "text-muted-foreground")} aria-hidden />
            <span className="min-w-0 break-words">{item.content}</span>
          </li>
        );
      })}
      {limit && items.length > limit && <li className="text-micro text-muted-foreground">+{items.length - limit} more</li>}
    </ul>
  );
}

/**
 * What a finished call has to show under its line: the page, the screenshot, the images, the
 * answer, the results. Nothing for calls whose line says it all.
 */
export function ToolPreview({ tool, ctx, onOpenImage, expanded = false }: {
  tool: ToolCallInfo;
  ctx?: BrowserContext;
  onOpenImage?: (path: string) => void;
  /** The call is open: an answer or a plan its details show in full is not repeated. */
  expanded?: boolean;
}) {
  const kind = toolKind(tool.name);
  if (tool.state !== "completed") return null;
  if (expanded && (kind === "agent" || kind === "plan")) return null;
  const name = tool.name.toLowerCase();

  if (kind === "browser") {
    const shot = screenshotPathOf(tool);
    if (shot) {
      return (
        <div className="mt-1 min-w-0" data-testid="tool-preview" data-kind="browser">
          <ToolThumb path={shot} onOpen={onOpenImage} variant="wide" caption={ctx?.page?.title ?? ctx?.page?.host} />
        </div>
      );
    }
    if (name === "browser_navigate") {
      const page = browserPageOf(tool);
      if (!page) return null;
      return <div data-testid="tool-preview" data-kind="browser"><PageCard {...page} /></div>;
    }
    return null;
  }

  if (kind === "image") {
    const thumbs = thumbnailsOf(tool);
    const prompt = typeof tool.arguments?.prompt === "string" ? tool.arguments.prompt : undefined;
    if (/analy[sz]e/.test(name)) {
      const img = inputImagesOf(tool)[0];
      if (!img && !tool.result) return null;
      return (
        <div className={cn(CARD, "flex items-start gap-2")} data-testid="tool-preview" data-kind="image">
          {img && <ToolThumb path={img} onOpen={onOpenImage} variant="small" />}
          {tool.result && <p className="line-clamp-3 min-w-0 flex-1 text-caption text-muted-foreground">{tool.result}</p>}
        </div>
      );
    }
    if (thumbs.length === 0) return null;
    return (
      <figure className="mt-1 min-w-0 space-y-1" data-testid="tool-preview" data-kind="image">
        <ThumbRow paths={thumbs} onOpen={onOpenImage} caption={prompt} />
        {prompt && <figcaption className="line-clamp-2 max-w-prose text-caption text-muted-foreground">{prompt}</figcaption>}
      </figure>
    );
  }

  if (kind === "outcome") {
    const thumbs = thumbnailsOf(tool);
    if (thumbs.length === 0) return null;
    return <div className="mt-1" data-testid="tool-preview" data-kind="outcome"><ThumbRow paths={thumbs} onOpen={onOpenImage} /></div>;
  }

  if (kind === "agent") {
    const answer = name === "ask_agent" ? agentAnswerOf(tool) : undefined;
    const who = agentTargetOf(tool);
    if (!answer) return null;
    return (
      <div className="mt-1 flex min-w-0 items-start gap-1.5 sm:max-w-2xl" data-testid="tool-preview" data-kind="agent">
        <TalkAvatar name={who} />
        <Bubble className="line-clamp-3 whitespace-pre-line">{answer}</Bubble>
      </div>
    );
  }

  if (kind === "search") {
    const results = webResultsOf(tool, 3);
    if (results.length === 0) return null;
    return (
      <ul className={cn(CARD, "space-y-1 sm:max-w-xl")} data-testid="tool-preview" data-kind="search">
        {results.map((r) => (
          <li key={r.url} className="min-w-0">
            <a href={r.url} target="_blank" rel="noreferrer noopener" className="group/result flex min-w-0 items-baseline gap-2 text-caption">
              <span className="min-w-0 truncate text-foreground group-hover/result:underline">{r.title}</span>
              {r.host && <span className="ml-auto shrink-0 text-micro text-muted-foreground">{r.host}</span>}
            </a>
          </li>
        ))}
      </ul>
    );
  }

  if (kind === "plan") {
    if (planItemsOf(tool).length === 0) return null;
    return <div className={cn(CARD, "sm:max-w-xl")} data-kind="plan"><PlanList tool={tool} limit={6} /></div>;
  }

  return null;
}

/** The picture of the agent a call talks to, known by its technical name. */
function TalkAvatar({ name }: { name?: string }) {
  const face = useAgentFace();
  const who = name ? face(name) : undefined;
  const tone = useAgentColor(who?.name);
  return <AgentAvatar name={who?.label} color={who ? tone.token : undefined} avatar={who?.avatar} size="xs" fallbackVariant="circle" shape="circle" />;
}

// ── Friendlier details ──

const MONO = "max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-caption";

/**
 * Details that read better than the raw input, for the kinds that have them; undefined: the
 * generic Input / Output sections.
 */
export function ToolKindDetails({ tool, renderDiff }: { tool: ToolCallInfo; renderDiff: (text: string) => ReactNode }) {
  const kind = toolKind(tool.name);
  if (kind === "file") {
    const info = fileInfoOf(tool);
    if (!info) return null;
    return (
      <div className="min-w-0 space-y-1" data-testid="tool-file-details">
        <p className="truncate text-micro text-muted-foreground" title={info.path}>
          <span className="text-foreground">{info.name}</span>
          {info.path !== info.name && <span> · {info.path}</span>}
        </p>
        {info.diff ? renderDiff(info.diff) : info.content !== undefined ? (
          <pre className={cn(MONO, "text-muted-foreground")}>{info.content.split("\n").slice(0, 60).join("\n")}{info.content.split("\n").length > 60 ? "\n…" : ""}</pre>
        ) : null}
      </div>
    );
  }
  if (kind === "agent") {
    const question = agentQuestionOf(tool);
    const answer = agentAnswerOf(tool);
    const who = agentTargetOf(tool);
    if (!question && !answer) return null;
    return (
      <div className="min-w-0 space-y-1.5" data-testid="tool-agent-details">
        {question && (
          <div className="ml-auto max-w-[90%] rounded-card rounded-tr-xs bg-primary/10 px-2.5 py-1.5 text-caption text-foreground">
            <div className="max-h-48 overflow-auto"><MessageResponse>{question}</MessageResponse></div>
          </div>
        )}
        {answer && (
          <div className="flex min-w-0 items-start gap-1.5">
            <TalkAvatar name={who} />
            <Bubble className="max-h-72 overflow-auto"><MessageResponse>{answer}</MessageResponse></Bubble>
          </div>
        )}
        {!answer && tool.result && <p className="text-caption text-muted-foreground">{tool.result}</p>}
      </div>
    );
  }
  if (kind === "plan" && planItemsOf(tool).length > 0) {
    return <PlanList tool={tool} />;
  }
  return null;
}

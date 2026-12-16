/**
 * The computer and browser side panel (chat and task detail): what the agent sees and does.
 *
 * - Computer in use: its live view (the computer page's ComputerLivePanel: Take control, Give
 *   back, Full screen), its name and state, a link to the full computer page.
 * - Without a live view: the latest screenshot the conversation or run took.
 * - Browser activity: the browser calls (and the computer calls) in order, newest at the bottom,
 *   following new ones while live; a thumbnail when a call made a picture. A click opens the call:
 *   the screenshot full size, the page (new tab), the arguments and the result as the server sent
 *   them (secrets are masked there).
 *
 * On wide screens a resizable column at the right of the view; on narrow ones (and in the compact
 * chat) a full-height sheet over the content. Theme tokens only.
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { format } from "date-fns";
import {
  ArrowLeft,
  CheckCircle2,
  CircleSlash,
  ExternalLink,
  Globe,
  ImageOff,
  Loader2,
  Monitor,
  MonitorSmartphone,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { ComputerLivePanel } from "@/components/computers/computer-live-panel";
import { StatusBadge } from "@/components/computers/status-badge";
import { fileReadUrl } from "@/components/shared/file-preview-utils";
import { useComputers } from "@/hooks/use-computers";
import { apiUrl } from "@/lib/config";
import { kindLabel } from "@/lib/computers-api";
import {
  latestPicture,
  NOT_A_REMOTE_COMPUTER,
  type PanelActivityItem,
} from "@/lib/computer-activity";
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH, setPanelWidth, usePanelWidth } from "@/lib/computer-panel-store";
import { cn } from "@/lib/utils";

// ── Pictures ──

/** The picture of a call: its screenshot file, else the first image it returned. */
function pictureOf(item: PanelActivityItem, thumb: boolean): string | undefined {
  if (item.screenshotPath) return `${fileReadUrl(item.screenshotPath)}${thumb ? "&thumb=1" : ""}`;
  const img = item.images[0];
  if (!img) return undefined;
  return apiUrl(thumb ? `${img.url}${img.url.includes("?") ? "&" : "?"}thumb=1` : img.url);
}

function Picture({ item, thumb, className, alt }: { item: PanelActivityItem; thumb: boolean; className?: string; alt?: string }) {
  const src = pictureOf(item, thumb);
  const [failed, setFailed] = useState(false);
  if (!src) return null;
  if (failed) {
    return (
      <span className={cn("flex items-center justify-center bg-muted/40 text-muted-foreground", className)} data-testid="computer-panel-picture-missing">
        <ImageOff className="h-4 w-4" aria-hidden />
      </span>
    );
  }
  return <img src={src} alt={alt ?? item.label} loading="lazy" decoding="async" className={className} onError={() => setFailed(true)} data-testid="computer-panel-picture" />;
}

// ── One call ──

const timeOf = (ts?: string) => {
  if (!ts) return undefined;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? undefined : format(d, "HH:mm:ss");
};

function StateIcon({ state }: { state: PanelActivityItem["state"] }) {
  if (state === "running") return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" aria-label="Running" />;
  if (state === "error") return <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" aria-label="Failed" />;
  if (state === "interrupted") return <CircleSlash className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label="Interrupted" />;
  return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" aria-label="Done" />;
}

function KindIcon({ item }: { item: PanelActivityItem }) {
  const Icon = item.kind === "browser" ? Globe : item.name === "computer_exec" ? Terminal : Monitor;
  return <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden data-kind={item.kind} />;
}

function ActivityRow({ item, onOpen }: { item: PanelActivityItem; onOpen: () => void }) {
  const time = timeOf(item.ts);
  const hasPicture = !!pictureOf(item, true);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full min-w-0 items-start gap-2 rounded-control px-2 py-1.5 text-left transition-colors hover:bg-accent/50"
        data-testid="computer-panel-item"
        data-state={item.state}
        data-tool={item.name}
      >
        <KindIcon item={item} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-small text-foreground">
            {item.label}{item.target ? <span className="text-muted-foreground"> · {item.target}</span> : null}
          </span>
          {(item.page?.host || item.page?.title || time) && (
            <span className="block truncate text-micro text-muted-foreground">
              {[time, item.page?.title ?? item.page?.host].filter(Boolean).join(" · ")}
            </span>
          )}
          {hasPicture && (
            <span className="mt-1 block aspect-video w-full max-w-60 overflow-hidden rounded-control border border-border/60 bg-muted/30">
              <Picture item={item} thumb className="h-full w-full object-cover object-top" />
            </span>
          )}
        </span>
        <StateIcon state={item.state} />
      </button>
    </li>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1">
      <h4 className="text-micro font-medium uppercase tracking-label text-muted-foreground">{title}</h4>
      {children}
    </section>
  );
}

const RESULT_MAX = 20_000;

function ActivityDetail({ item, onBack }: { item: PanelActivityItem; onBack: () => void }) {
  const full = pictureOf(item, false);
  const url = item.page?.url && /^https?:\/\//i.test(item.page.url) ? item.page.url : undefined;
  const args = item.args && Object.keys(item.args).length ? JSON.stringify(item.args, null, 2) : undefined;
  const result = item.result ? (item.result.length > RESULT_MAX ? `${item.result.slice(0, RESULT_MAX)}\n…` : item.result) : undefined;
  const time = timeOf(item.ts);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="computer-panel-detail">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/50 px-2 py-1.5">
        <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={onBack} aria-label="Back to the list">
          <ArrowLeft className="h-3.5 w-3.5" /> Back
        </Button>
        <span className="min-w-0 flex-1 truncate text-small font-medium">{item.label}{item.target ? ` · ${item.target}` : ""}</span>
        <StateIcon state={item.state} />
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        <p className="text-micro text-muted-foreground">
          <code className="font-mono">{item.tool}</code>{time ? ` · ${time}` : ""}
          {item.state === "error" ? " · failed" : item.state === "interrupted" ? " · interrupted" : item.state === "running" ? " · running" : ""}
        </p>
        {full && (
          <a href={full} target="_blank" rel="noreferrer noopener" className="block overflow-hidden rounded-control border border-border/60 bg-muted/30" title="Open the picture in a new tab">
            <Picture item={item} thumb={false} className="h-auto w-full" alt={`${item.label} (full size)`} />
          </a>
        )}
        {item.images.length > 1 && <p className="text-micro text-muted-foreground">+{item.images.length - 1} more {item.images.length === 2 ? "image" : "images"} in Media</p>}
        {(url || item.page?.title) && (
          <Block title="Page">
            {item.page?.title && <p className="break-words text-small">{item.page.title}</p>}
            {url && (
              <a href={url} target="_blank" rel="noreferrer noopener" className="flex min-w-0 items-center gap-1 text-small text-primary hover:underline" data-testid="computer-panel-url">
                <span className="truncate">{url}</span>
                <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
              </a>
            )}
          </Block>
        )}
        {args && (
          <Block title="Arguments">
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-control bg-muted/40 p-2 font-mono text-micro" data-testid="computer-panel-args">{args}</pre>
          </Block>
        )}
        {result !== undefined && (
          <Block title={item.state === "error" ? "Error" : "Result"}>
            <pre className={cn("max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-control bg-muted/40 p-2 font-mono text-micro", item.state === "error" && "text-destructive")} data-testid="computer-panel-result">{result}</pre>
          </Block>
        )}
        {item.state === "running" && !result && <p className="text-small text-muted-foreground">Still running…</p>}
      </div>
    </div>
  );
}

// ── The computer ──

function ComputerSection({ computerId, runLabel }: { computerId: string; runLabel?: string }) {
  const inRouter = useInRouterContext();
  const { computers, loading } = useComputers({ live: false });
  const computer = computers.find((c) => c.id === computerId);
  const href = `/computers/${encodeURIComponent(computerId)}`;
  const linkClass = "inline-flex shrink-0 items-center gap-1 text-micro text-muted-foreground hover:text-foreground";
  return (
    <section className="space-y-2 border-b border-border/50 p-3" data-testid="computer-panel-computer" data-computer={computerId}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Monitor className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate text-small font-semibold">{computer?.name ?? runLabel ?? computerId}</span>
        {computer && <StatusBadge computer={computer} short live className="text-micro" />}
        {computer && <span className="text-micro text-muted-foreground">{kindLabel(computer)}</span>}
        {inRouter
          ? <Link to={href} className={cn(linkClass, "ml-auto")} data-testid="computer-panel-open-computer">Open computer <ExternalLink className="h-3 w-3" aria-hidden /></Link>
          : <a href={href} className={cn(linkClass, "ml-auto")}>Open computer <ExternalLink className="h-3 w-3" aria-hidden /></a>}
      </div>
      {!computer && !loading
        ? <p className="text-micro text-muted-foreground">This computer is not in the list any more (deleted, or you cannot see it).</p>
        : <ComputerLivePanel computerId={computerId} />}
    </section>
  );
}

// ── The list ──

function ActivityList({ items, live, onOpen }: { items: PanelActivityItem[]; live: boolean; onOpen: (id: string) => void }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const last = items.at(-1);
  // follow new calls (and a running one finishing) while the reader is at the bottom
  useEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [items.length, last?.state, live]);
  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto px-1 py-2"
      onScroll={(e) => {
        const el = e.currentTarget;
        atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      data-testid="computer-panel-list"
    >
      <p className="px-2 pb-1 text-micro font-medium uppercase tracking-label text-muted-foreground">
        Activity · {items.length}
      </p>
      <ol className="space-y-0.5">
        {items.map((item) => <ActivityRow key={item.id} item={item} onOpen={() => onOpen(item.id)} />)}
      </ol>
    </div>
  );
}

export interface ComputerPanelContentProps {
  items: PanelActivityItem[];
  /** The computer the conversation or run uses ("host" / "ephemeral" / none: no live view). */
  computerId?: string;
  /** A name for it when the computers list does not have it (the run record's). */
  computerName?: string;
  /** A call is running. */
  live: boolean;
  onClose: () => void;
}

/** What the panel shows: the computer, the latest screenshot, the activity, one call opened. */
export function ComputerPanelContent({ items, computerId, computerName, live, onClose }: ComputerPanelContentProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const opened = openId ? items.find((i) => i.id === openId) : undefined;
  const remote = computerId && !NOT_A_REMOTE_COMPUTER.has(computerId) ? computerId : undefined;
  const picture = useMemo(() => (remote ? undefined : latestPicture(items)), [items, remote]);
  const empty = !remote && items.length === 0;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="computer-panel">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/50 px-3 py-2">
        <MonitorSmartphone className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <h3 className="min-w-0 flex-1 truncate text-small font-semibold">Computer and browser</h3>
        {live && <span className="flex items-center gap-1 text-micro text-success"><span className="h-1.5 w-1.5 animate-pulse rounded-pill bg-success" aria-hidden />Live</span>}
        <Button type="button" variant="ghost" size="icon" className="h-7 w-7" onClick={onClose} aria-label="Close the panel" data-testid="computer-panel-close">
          <X className="h-4 w-4" />
        </Button>
      </div>
      {opened ? (
        <ActivityDetail item={opened} onBack={() => setOpenId(null)} />
      ) : empty ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center" data-testid="computer-panel-empty">
          <MonitorSmartphone className="h-8 w-8 text-muted-foreground/50" aria-hidden />
          <p className="text-small font-medium">No computer or browser in use</p>
          <p className="text-caption text-muted-foreground">When the agent opens a browser or works on a computer, you see its screen and every step here.</p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {remote && <ComputerSection computerId={remote} runLabel={computerName} />}
          {picture && (
            <section className="space-y-1 border-b border-border/50 p-3" data-testid="computer-panel-latest">
              <h4 className="text-micro font-medium uppercase tracking-label text-muted-foreground">Latest screenshot</h4>
              <button type="button" onClick={() => setOpenId(picture.id)} className="block w-full overflow-hidden rounded-control border border-border/60 bg-muted/30 transition-colors hover:border-foreground/30" aria-label="Open the latest screenshot">
                <Picture item={picture} thumb className="aspect-video h-auto w-full object-cover object-top" />
              </button>
            </section>
          )}
          {items.length > 0
            ? <ActivityList items={items} live={live} onOpen={setOpenId} />
            : <p className="p-3 text-caption text-muted-foreground">No browser steps yet.</p>}
        </div>
      )}
    </div>
  );
}

// ── The frame: a column or a sheet ──

const NARROW = "(max-width: 1023px)";

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => {
    try { return window.matchMedia(NARROW).matches; } catch { return false; }
  });
  useEffect(() => {
    let media: MediaQueryList;
    try { media = window.matchMedia(NARROW); } catch { return; }
    const update = () => setNarrow(media.matches);
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);
  return narrow;
}

export function ComputerSidePanel({ open, onOpenChange, overlay: forceOverlay, className, ...content }: Omit<ComputerPanelContentProps, "onClose"> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Always a sheet over the content (the compact chat). */
  overlay?: boolean;
  /** The column's frame (wide screens). */
  className?: string;
}) {
  const narrow = useNarrow();
  const width = usePanelWidth();
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const overlay = forceOverlay || narrow;
  const close = () => onOpenChange(false);

  if (overlay) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" showCloseButton={false} className="w-full gap-0 p-0 sm:max-w-md" data-testid="computer-panel-sheet">
          <SheetTitle className="sr-only">Computer and browser</SheetTitle>
          <SheetDescription className="sr-only">The computer the agent uses and its browser steps</SheetDescription>
          <ComputerPanelContent {...content} onClose={close} />
        </SheetContent>
      </Sheet>
    );
  }
  if (!open) return null;

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    let latest = startWidth;
    const move = (ev: PointerEvent) => {
      latest = Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, startWidth + (startX - ev.clientX)));
      setDragWidth(latest);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setPanelWidth(latest);
      setDragWidth(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <aside
      className={cn("relative flex h-full min-h-0 shrink-0 flex-col overflow-hidden border-l border-border/50", className)}
      style={{ width: dragWidth ?? width }}
      aria-label="Computer and browser"
      data-testid="computer-panel-column"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the panel"
        className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-primary/20"
        onPointerDown={startResize}
      />
      <ComputerPanelContent {...content} onClose={close} />
    </aside>
  );
}

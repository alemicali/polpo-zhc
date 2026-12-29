/**
 * Agent conversations — how agents talk to each other, live.
 *
 * Left: who talks with whom, one row for two agents whichever of them starts, the latest first, with
 * what is going on now. Right: their conversation, each agent on its own side with its picture and
 * colour, and on every message who asks whom; an answer is shown while it is being written.
 * On phones the two are shown one at a time.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { AlertCircle, ArrowLeft, ArrowUpRight, Loader2, MessagesSquare, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { AgentBubble, Elapsed, FoldedText, LiveAnswer, WhoLine } from "@/components/agent-talk/agent-exchange";
import { useChatActions } from "@/hooks/chat-context";
import { setActiveChatRoom } from "@/hooks/use-chat-room";
import { useLayoutMode } from "@/hooks/use-layout-mode";
import { useAgentTalk } from "@/hooks/use-agent-talk";
import { useAgentFace } from "@/lib/agent-faces";
import { chatTimeAgo } from "@/lib/chat-time";
import {
  agentTalkApi,
  groupCouples,
  talkItems,
  type AgentCouple,
  type AgentExchange,
  type TalkItem,
  type TranscriptMessage,
} from "@/lib/agent-talk-api";
import { cn } from "@/lib/utils";
import { PageFill } from "@/components/layout/page-scroll";

// ── Helpers ─────────────────────────────────────────────────────────────────

function ago(iso: string | undefined): string {
  const date = iso ? new Date(iso) : undefined;
  return !date || Number.isNaN(date.getTime()) ? "" : chatTimeAgo(date);
}

function fullDate(iso: string | undefined): string | undefined {
  const date = iso ? new Date(iso) : undefined;
  return !date || Number.isNaN(date.getTime()) ? undefined : date.toLocaleString();
}

function took(start: string | undefined, end: string | undefined): string | null {
  if (!start || !end) return null;
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
}

const firstLine = (text: string) => text.replace(/[*_`#>]/g, "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";

/** Opens a chat session in the app's chat. */
function useOpenChat() {
  const { loadSession } = useChatActions();
  const navigate = useNavigate();
  const layoutMode = useLayoutMode();
  return useCallback((sessionId: string) => {
    setActiveChatRoom(null);
    void loadSession(sessionId);
    // Chat-first on desktop: the chat is the left panel already, stay on this page.
    const mobile = typeof window !== "undefined" && window.matchMedia?.("(max-width: 1023px)").matches;
    if (layoutMode === "chat-first" && !mobile) return;
    navigate("/chat");
  }, [loadSession, navigate, layoutMode]);
}

const VERBS: Record<AgentExchange["kind"], string> = { question: "asks", handoff: "hands work to", escalation: "escalates to" };

// ── The list ────────────────────────────────────────────────────────────────

function CouplePictures({ couple }: { couple: AgentCouple }) {
  const busy = couple.exchanges.filter((x) => x.status === "working").map((x) => x.to);
  return (
    <span className="flex shrink-0 gap-0.5">
      {[couple.a, couple.b].map((name) => <AgentAvatar key={name} name={name} size="md" working={busy.includes(name)} />)}
    </span>
  );
}

function CoupleRow({ couple, active, onSelect }: { couple: AgentCouple; active: boolean; onSelect: () => void }) {
  const face = useAgentFace();
  const latest = couple.exchanges[0];
  const working = couple.exchanges.find((x) => x.status === "working");
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-3 rounded-card border border-transparent px-3 py-2.5 text-left transition-colors hover:bg-accent/40",
        active && "border-border bg-accent/50",
      )}
      aria-current={active ? "true" : undefined}
      data-testid="agent-couple"
    >
      <CouplePictures couple={couple} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 truncate text-sm font-medium">{face(couple.a).label} & {face(couple.b).label}</span>
          <span className="ml-auto shrink-0 text-caption text-muted-foreground" title={fullDate(couple.lastAt)}>{ago(couple.lastAt)}</span>
        </span>
        {working ? (
          <span className="flex items-center gap-1.5 text-caption text-primary">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" />
            <span className="truncate">{face(working.to).label} is {working.kind === "handoff" ? "working for" : "answering"} {face(working.from).label}</span>
          </span>
        ) : latest?.status === "failed" ? (
          <span className="flex items-center gap-1.5 text-caption text-destructive">
            <AlertCircle className="h-3 w-3 shrink-0" /><span className="truncate">{face(latest.to).label} did not answer {face(latest.from).label}</span>
          </span>
        ) : latest ? (
          <span className="block truncate text-caption text-muted-foreground">
            <span className="text-foreground/80">{face(latest.answer ? latest.to : latest.from).label}:</span> {firstLine(latest.answer ?? latest.message)}
          </span>
        ) : null}
      </span>
    </button>
  );
}

// ── The conversation ────────────────────────────────────────────────────────

function TalkMessage({ item, right, onOpenChat }: { item: TalkItem; right: boolean; onOpenChat: (sessionId: string) => void }) {
  const duration = item.kind ? null : took(item.exchange?.startedAt, item.exchange?.answeredAt);
  const origin = item.kind ? item.exchange : undefined;
  return (
    <li className={cn("flex flex-col gap-1.5", right ? "items-end" : "items-start")} data-testid="agent-talk-message">
      <WhoLine from={item.from} verb={item.kind ? VERBS[item.kind] : "answers"} to={item.to}>
        <span className="shrink-0 text-micro text-muted-foreground" title={fullDate(item.ts)}>
          {ago(item.ts)}{duration && ` · after ${duration}`}
        </span>
      </WhoLine>
      <AgentBubble agent={item.from} className="max-w-[92%] sm:max-w-[80%]"><FoldedText text={item.text} /></AgentBubble>
      {origin?.fromSessionId ? (
        <button
          type="button"
          onClick={() => onOpenChat(origin.fromSessionId!)}
          className="inline-flex items-center gap-0.5 text-caption text-muted-foreground hover:text-foreground"
        >
          Open the chat it comes from<ArrowUpRight className="h-3 w-3" />
        </button>
      ) : origin?.fromTaskId ? (
        <span className="text-caption text-muted-foreground" data-testid="exchange-from-task">While working task {origin.fromTaskId}</span>
      ) : null}
      {origin?.status === "failed" && (
        <p className="max-w-[92%] text-caption break-words text-destructive sm:max-w-[80%]">No answer: {origin.error || "the exchange failed"}</p>
      )}
    </li>
  );
}

const PAGE = 40;

function Conversation({
  couple, versions, onBack, onOpenChat, onEnd,
}: {
  couple: AgentCouple;
  versions: Record<string, number>;
  onBack: () => void;
  onOpenChat: (sessionId: string) => void;
  onEnd: () => void;
}) {
  const face = useAgentFace();
  const [transcripts, setTranscripts] = useState<Record<string, TranscriptMessage[]>>({});
  const [more, setMore] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [error, setError] = useState<string | null>(null);
  // Loading until the messages for these conversations and versions have come back
  const requestKey = `${limit}|${couple.pairs.map((p) => `${p.sessionId}:${versions[p.sessionId] ?? 0}`).join("|")}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loading = loadedKey !== requestKey;

  useEffect(() => {
    let cancelled = false;
    const sessions = requestKey.split("|").slice(1).filter(Boolean).map((part) => part.slice(0, part.lastIndexOf(":")));
    Promise.all(sessions.map(async (id) => [id, await agentTalkApi.transcript(id, limit)] as const)).then((all) => {
      if (cancelled) return;
      setTranscripts(Object.fromEntries(all.map(([id, t]) => [id, t.messages])));
      setMore(all.some(([, t]) => t.more));
      setError(null);
    }).catch((reason) => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (!cancelled) setLoadedKey(requestKey); });
    return () => { cancelled = true; };
  }, [requestKey, limit]);

  const items = useMemo(() => talkItems(couple, transcripts), [couple, transcripts]);
  const working = couple.exchanges.filter((x) => x.status === "working").reverse();
  const shown = new Set(items.flatMap((i) => (i.kind && i.exchange ? [i.exchange.id] : [])));

  // Open at the latest message, and stay there while an answer grows unless one scrolled up
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useEffect(() => {
    const box = scroller.current;
    const inner = content.current;
    if (!box || !inner) return;
    const follow = () => { if (atEnd.current) box.scrollTop = box.scrollHeight; };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-card border bg-card" data-testid="agent-transcript">
      <div className="flex shrink-0 items-center gap-2.5 border-b px-3 py-2.5">
        <Button variant="ghost" size="icon-sm" className="lg:hidden" onClick={onBack} aria-label="Back to the list">
          <ArrowLeft />
        </Button>
        <CouplePictures couple={couple} />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{face(couple.a).label} & {face(couple.b).label}</h2>
        {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground motion-reduce:animate-none" aria-label="Loading" />}
      </div>
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto p-4 max-lg:pb-[calc(var(--mobile-nav-reserve)+1rem)]"
        onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
      >
        <div ref={content}>
          {error && <p className="mb-3 text-sm text-destructive">{error}</p>}
          {more && (
            <div className="mb-4 text-center">
              <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => { atEnd.current = false; setLimit((n) => Math.min(200, n + PAGE)); }} disabled={loading || limit >= 200}>
                Show earlier messages
              </Button>
            </div>
          )}
          {!loading && !error && items.length === 0 && working.length === 0 && (
            <p className="text-sm text-muted-foreground">No messages in this conversation yet.</p>
          )}
          <ol className="flex flex-col gap-5">
            {items.map((item) => <TalkMessage key={item.id} item={item} right={item.from === couple.b} onOpenChat={onOpenChat} />)}
            {working.map((x) => (
              <li key={x.id} className="flex flex-col gap-5">
                {/* not in the conversation yet: the other agent is still busy with something else */}
                {!shown.has(x.id) && !loading && (
                  <ul><TalkMessage item={{ id: `${x.id}-ask`, from: x.from, to: x.to, ts: x.startedAt, text: x.message, kind: x.kind, exchange: x }} right={x.from === couple.b} onOpenChat={onOpenChat} /></ul>
                )}
                <div className={cn("flex flex-col gap-1.5", x.to === couple.b ? "items-end" : "items-start")}>
                  <WhoLine from={x.to} verb={x.kind === "handoff" ? "is working for" : "is answering"} to={x.from} working><Elapsed since={x.startedAt} /></WhoLine>
                  <AgentBubble agent={x.to} className="w-full sm:w-[80%]"><LiveAnswer exchange={x} onEnd={onEnd} /></AgentBubble>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center">
      <MessagesSquare className="h-10 w-10 text-muted-foreground/60" />
      <div className="text-base font-medium">No agent conversations yet</div>
      <p className="max-w-md text-sm text-muted-foreground">
        When an agent asks another one something, or hands it work, you see it here while it happens:
        who asks, what, and the answer as it is written.
      </p>
    </div>
  );
}

// ── Page ────────────────────────────────────────────────────────────────────

export function AgentTalkPage() {
  const { pairs, recent, loading, error, refresh, versions } = useAgentTalk();
  const [params] = useSearchParams();
  const openChat = useOpenChat();
  const couples = useMemo(() => groupCouples(pairs, recent), [pairs, recent]);

  // A link names the two agents (?with=…&and=…); else the latest conversation, open on wide screens
  const [selected, setSelected] = useState<string | null>(null);
  const [left, setLeft] = useState(false);
  const linked = couples.find((c) => {
    const [x, y] = [params.get("with"), params.get("and")];
    return (c.a === x && c.b === y) || (c.a === y && c.b === x);
  })?.key;
  const chosen = left ? null : selected ?? linked ?? null;
  const current = couples.find((c) => c.key === chosen) ?? couples[0];

  if (loading) {
    return (
      <div className="flex h-full flex-1 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <PageFill className="gap-3">
      <div className="flex shrink-0 items-start justify-between gap-3">
        <p className="text-sm text-muted-foreground">What your agents ask each other and hand over, while it happens.</p>
        <Button variant="outline" size="sm" onClick={() => void refresh()} className="shrink-0">
          <RefreshCw />Refresh
        </Button>
      </div>
      {error && (
        <div className="shrink-0 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
      )}

      {!current ? (
        <EmptyState />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-4 lg:grid lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
          {/* hidden on phones while a conversation is open */}
          <ul className={cn("min-h-0 flex-1 flex-col gap-1 overflow-y-auto lg:flex", chosen ? "hidden" : "flex")}>
            {couples.map((couple) => (
              <li key={couple.key}>
                <CoupleRow couple={couple} active={couple.key === current.key} onSelect={() => { setLeft(false); setSelected(couple.key); }} />
              </li>
            ))}
          </ul>
          <div className={cn("min-h-0 flex-1 flex-col lg:flex", chosen ? "flex" : "hidden")}>
            <Conversation
              key={current.key}
              couple={current}
              versions={versions}
              onBack={() => setLeft(true)}
              onOpenChat={openChat}
              onEnd={() => void refresh()}
            />
          </div>
        </div>
      )}
    </PageFill>
  );
}

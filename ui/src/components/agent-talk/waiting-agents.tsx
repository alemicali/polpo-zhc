/**
 * Above the message box: the agents that are doing something for this chat (ask_agent,
 * message_agent, escalate), one small chip each. A click opens what was asked and the answer as it
 * is written; another click closes it. The finished answer arrives in the chat as a message.
 */
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, ChevronUp } from "lucide-react";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { AgentBubble, Elapsed, FoldedText, LiveAnswer, WhoLine } from "@/components/agent-talk/agent-exchange";
import { useAgentFace } from "@/lib/agent-faces";
import type { AgentExchange } from "@/lib/agent-talk-api";
import { cn } from "@/lib/utils";

const ASKED: Record<AgentExchange["kind"], string> = { question: "asked", handoff: "handed work to", escalation: "escalated to" };

function doing(exchange: AgentExchange): string {
  if (!exchange.turnId) return "is about to start";
  return exchange.kind === "handoff" ? "is working on it" : "is answering";
}

/** What was asked and the answer being written: scrolls inside, and stays at the end while it grows. */
function ExchangePanel({ id, exchange, onEnd }: { id: string; exchange: AgentExchange; onEnd?: () => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useEffect(() => {
    const box = scroller.current;
    if (!box || !content.current) return;
    const observer = new ResizeObserver(() => { if (atEnd.current) box.scrollTop = box.scrollHeight; });
    observer.observe(content.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      id={id}
      ref={scroller}
      onScroll={(e) => { const b = e.currentTarget; atEnd.current = b.scrollHeight - b.scrollTop - b.clientHeight < 40; }}
      className="mb-2 max-h-[45dvh] overflow-y-auto overscroll-contain rounded-card border border-border bg-card p-3 shadow-raised"
      data-testid="agent-waiting-panel"
    >
      <div ref={content} className="space-y-2.5">
        <WhoLine from={exchange.from} verb={ASKED[exchange.kind]} to={exchange.to}>
          <Link
            to={`/agent-talk?with=${encodeURIComponent(exchange.from)}&and=${encodeURIComponent(exchange.to)}`}
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-caption text-muted-foreground hover:text-foreground"
          >
            Their conversation<ArrowUpRight className="h-3 w-3" />
          </Link>
        </WhoLine>
        <AgentBubble agent={exchange.from}><FoldedText text={exchange.message} /></AgentBubble>
        <AgentBubble agent={exchange.to}><LiveAnswer exchange={exchange} onEnd={onEnd} /></AgentBubble>
      </div>
    </div>
  );
}

export function WaitingAgents({ waiting, onEnd, className }: {
  waiting: AgentExchange[];
  /** An open answer ended: time to look again at who is still working. */
  onEnd?: () => void;
  className?: string;
}) {
  const face = useAgentFace();
  const panelId = useId();
  const [openId, setOpenId] = useState<string | null>(null);
  const open = waiting.find((x) => x.id === openId);
  if (waiting.length === 0) return null;
  return (
    <div className={className} data-testid="agent-waiting">
      {open && <ExchangePanel key={open.id} id={panelId} exchange={open} onEnd={onEnd} />}
      <div className="flex flex-wrap gap-1.5" role="status">
        {waiting.map((x) => {
          const isOpen = x.id === open?.id;
          return (
            <button
              key={x.id}
              type="button"
              onClick={() => setOpenId(isOpen ? null : x.id)}
              aria-expanded={isOpen}
              aria-controls={isOpen ? panelId : undefined}
              title={isOpen ? "Hide" : "See what it is doing"}
              className={cn(
                "inline-flex min-w-0 max-w-full items-center gap-2 rounded-pill border border-border bg-card py-1 pl-1 pr-2.5 text-small transition-colors hover:bg-accent",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isOpen && "bg-accent",
              )}
              data-testid="agent-waiting-chip"
            >
              <AgentAvatar name={x.to} size="sm" working />
              <span className="min-w-0 truncate">
                <span className="font-medium text-foreground">{face(x.to).label}</span>
                <span className="text-muted-foreground"> {doing(x)}</span>
              </span>
              {/* the seconds are for the eyes: a screen reader would read them out every second */}
              <span aria-hidden className="contents"><Elapsed since={x.startedAt} /></span>
              <ChevronUp className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-180")} />
            </button>
          );
        })}
      </div>
    </div>
  );
}

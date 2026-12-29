/**
 * How agents talk to each other, drawn so it is clear at a glance who writes to whom: the agent's
 * picture, its name, what it does (asks, hands work, escalates, answers) and to whom, in its colour.
 * Used in the chats (what the agent asked, the answer being written, the answer that came back) and
 * in the Agent conversations page.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { AssistantSegments } from "@/components/chat/chat-message-parts";
import { WorkingIndicator } from "@/components/chat/working-indicator";
import { MessageResponse } from "@/components/ai-elements/message";
import { useAgentFace } from "@/lib/agent-faces";
import { useLiveTurn } from "@/hooks/use-live-turn";
import { useAgentColor } from "@/lib/agent-colors";
import { chatTimeAgo } from "@/lib/chat-time";
import type { AgentAsk, AgentExchange, AgentReply } from "@/lib/agent-talk-api";
import { cn } from "@/lib/utils";

const ASKS: Record<AgentExchange["kind"], string> = { question: "asks", handoff: "hands work to", escalation: "escalates to" };
const ASKED: Record<AgentExchange["kind"], string> = { question: "asked", handoff: "handed work to", escalation: "escalated to" };

/** An agent's picture, or the initials of the name people know, in its colour. */
export function FaceAvatar({ agent, size = "sm", className }: { agent: string; size?: "sm" | "md"; className?: string }) {
  const { name, label, avatar } = useAgentFace()(agent);
  const tone = useAgentColor(name);
  return <AgentAvatar name={label} color={tone.token} avatar={avatar} size={size} fallbackVariant="circle" shape="circle" className={className} />;
}

/** "Atlas asks WhatsApp" with Atlas's picture: the first name is who writes. */
export function WhoLine({ from, verb, to, children }: { from: string; verb: string; to: string; children?: ReactNode }) {
  const face = useAgentFace();
  const writer = face(from);
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-small" data-testid="agent-who">
      <FaceAvatar agent={from} />
      <span className="min-w-0 truncate">
        <span className="font-semibold text-foreground">{writer.label}</span>
        <span className="text-muted-foreground"> {verb} </span>
        <span className="font-medium text-foreground">{face(to).label}</span>
      </span>
      {children}
    </div>
  );
}

/** A message of an agent, in its colour. */
export function AgentBubble({ agent, children, className }: { agent: string; children: ReactNode; className?: string }) {
  const tone = useAgentColor(useAgentFace()(agent).name);
  return (
    <div className={cn("min-w-0 max-w-full rounded-card border px-3.5 py-2.5 text-sm break-words", tone.bg, tone.border, className)}>
      {children}
    </div>
  );
}

/** Long texts start short: these conversations are read at a glance. */
const LONG = 420;
export function FoldedText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > LONG || text.split("\n").length > 8;
  return (
    <>
      <div className={cn(long && !open && "line-clamp-5")}><MessageResponse mode="static">{text}</MessageResponse></div>
      {long && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
          className="mt-1 inline-flex items-center gap-1 text-caption font-medium text-muted-foreground hover:text-foreground"
          aria-expanded={open}
        >
          {open ? "Show less" : "Show all"}
          <ChevronDown className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
        </button>
      )}
    </>
  );
}

export function Elapsed({ since }: { since: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const s = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  if (!Number.isFinite(s) || s < 1) return null;
  return <span className="shrink-0 text-caption tabular-nums text-muted-foreground">{s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`}</span>;
}

/** The answer while the agent writes it: its tool calls and its text, as in its own chat. */
export function LiveAnswer({ exchange, onEnd }: { exchange: AgentExchange; onEnd?: () => void }) {
  const { segments, live } = useLiveTurn(exchange.turnId, onEnd);
  if (!exchange.turnId) return <WorkingIndicator label="Waiting for its turn…" />;
  return (
    <div className="min-w-0 space-y-1.5" data-testid="agent-live-answer">
      {segments.length > 0 && <AssistantSegments segments={segments} isStreaming={live} />}
      {live && <WorkingIndicator label={segments.length > 0 ? "Writing…" : "Reading the message…"} />}
    </div>
  );
}

/** In the chat of who asked: what it asked, and the other agent's answer as it is written. */
export function WaitingExchange({ exchange, onEnd, onGrow }: {
  exchange: AgentExchange;
  onEnd?: () => void;
  /** It got taller: a chat at its end stays there. */
  onGrow?: () => void;
}) {
  const face = useAgentFace();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!box.current || !onGrow) return;
    const observer = new ResizeObserver(() => onGrow());
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [onGrow]);
  return (
    <div ref={box} className="space-y-2.5" data-testid="agent-waiting">
      <div className="space-y-1.5">
        <WhoLine from={exchange.from} verb={ASKED[exchange.kind]} to={exchange.to}>
          <Link
            to={`/agent-talk?with=${encodeURIComponent(exchange.from)}&and=${encodeURIComponent(exchange.to)}`}
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-caption text-muted-foreground hover:text-foreground"
          >
            Their conversation<ArrowUpRight className="h-3 w-3" />
          </Link>
        </WhoLine>
        <AgentBubble agent={exchange.from}><FoldedText text={exchange.message} /></AgentBubble>
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5 text-small">
          <FaceAvatar agent={exchange.to} />
          <span className="min-w-0 truncate">
            <span className="font-semibold text-foreground">{face(exchange.to).label}</span>
            <span className="text-muted-foreground">{exchange.kind === "handoff" ? " is working on it" : " is answering"}</span>
          </span>
          <Elapsed since={exchange.startedAt} />
        </div>
        <AgentBubble agent={exchange.to}><LiveAnswer exchange={exchange} onEnd={onEnd} /></AgentBubble>
      </div>
    </div>
  );
}

/** In the chat of who asked: the answer that came back. `asker`: the agent of this chat. */
export function AgentReplyCard({ reply, asker, ts }: { reply: AgentReply; asker?: string; ts?: string }) {
  const face = useAgentFace();
  const writer = face(reply.agent);
  return (
    <div className="group w-full px-4 py-3" data-testid="agent-reply">
      <div className="mx-auto max-w-3xl space-y-1.5">
        <div className="flex items-center gap-1.5 text-small">
          <FaceAvatar agent={reply.agent} />
          <span className="min-w-0 truncate">
            <span className="font-semibold text-foreground">{writer.label}</span>
            <span className="text-muted-foreground">
              {reply.kind === "handoff" ? " reports back" : " answers"}{asker ? <> {reply.kind === "handoff" ? "to " : ""}<span className="font-medium text-foreground">{asker}</span></> : ""}
              {reply.kind === "escalation" ? " on the escalation" : ""}
            </span>
          </span>
          {ts && <span className="ml-auto shrink-0 text-micro text-muted-foreground">{chatTimeAgo(new Date(ts))}</span>}
        </div>
        <AgentBubble agent={reply.agent}><FoldedText text={reply.text} /></AgentBubble>
      </div>
    </div>
  );
}

/** In the conversation of the agent that is asked: the other agent's message (not the person's). */
export function AgentAskCard({ ask, to, ts }: { ask: AgentAsk; to: string; ts?: string }) {
  return (
    <div className="group w-full px-4 py-4" data-testid="agent-ask">
      <div className="mx-auto flex max-w-3xl flex-col items-end gap-1.5">
        <WhoLine from={ask.from} verb={ASKS[ask.kind]} to={to}>
          {ts && <span className="shrink-0 text-micro text-muted-foreground">{chatTimeAgo(new Date(ts))}</span>}
        </WhoLine>
        <AgentBubble agent={ask.from} className="max-w-[85%]"><FoldedText text={ask.text} /></AgentBubble>
      </div>
    </div>
  );
}

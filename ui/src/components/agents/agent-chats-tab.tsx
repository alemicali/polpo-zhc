/**
 * AgentChatsTab — the agent's chats (threads with this agent, from the dashboard and channels),
 * latest first, each a link to it in the chat; plus a way to start a new one.
 */

import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { formatDistanceToNow } from "date-fns";
import { MessageSquare, Search, Star, GitBranch } from "lucide-react";
import { useSessions } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { chatSessionPath } from "@/hooks/use-chat-room";
import { agentChatSessions } from "@/lib/agent-chats";
import { useAgentDetail } from "./agent-detail-context";

export function AgentChatsTab() {
  const { state: { agent } } = useAgentDetail();
  const { sessions, isLoading, error } = useSessions();
  const [query, setQuery] = useState("");
  const chats = useMemo(() => agentChatSessions(sessions, agent.name, query), [sessions, agent.name, query]);
  const total = useMemo(() => agentChatSessions(sessions, agent.name, "").length, [sessions, agent.name]);

  return (
    <div className="space-y-3 pr-4 pb-bottom-nav lg:pb-4" data-testid="agent-chats-tab">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-caption text-muted-foreground">
          Conversations with {agent.identity?.displayName ?? agent.name}, latest first. Open one to continue it in the chat.
        </p>
        {total > 5 && (
          <div className="relative ml-auto w-full sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search chats" className="h-8 pl-8 text-xs" aria-label="Search chats" />
          </div>
        )}
      </div>
      {isLoading && total === 0 && <p className="text-caption text-muted-foreground">Loading chats…</p>}
      {error && total === 0 && <p className="text-caption text-destructive">{error.message}</p>}
      {!isLoading && !error && total === 0 && (
        <p className="text-caption text-muted-foreground">No chats with this agent yet: pick it in the chat to start one.</p>
      )}
      {total > 0 && chats.length === 0 && <p className="text-caption text-muted-foreground">Nothing matches.</p>}
      <div className="space-y-0.5">
        {chats.map((s) => (
          <Link key={s.id} to={chatSessionPath(s.id)} data-testid={`agent-chat-${s.id}`}
            className="flex items-center gap-3 rounded-md px-3 py-2.5 transition-colors hover:bg-accent/10">
            <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium">{s.title?.trim() || "Untitled chat"}</p>
              <p className="mt-0.5 truncate text-micro text-muted-foreground">
                {formatDistanceToNow(new Date(s.updatedAt), { addSuffix: true })} · {s.messageCount} message{s.messageCount === 1 ? "" : "s"}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {s.starred && <Star className="h-3 w-3 fill-warning text-warning" aria-label="Starred" />}
              {s.parentSessionId && <GitBranch className="h-3 w-3 text-muted-foreground" aria-label="Branch" />}
              {s.scope && <Badge variant="outline" className="text-micro font-normal" title="Channel conversation">{s.scope.split(":")[0]}</Badge>}
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}

/** The number next to the tab's name. */
export function AgentChatsCount({ agent }: { agent: string }) {
  const { sessions } = useSessions();
  const n = useMemo(() => agentChatSessions(sessions, agent, "").length, [sessions, agent]);
  return n > 0 ? <span className="text-muted-foreground font-normal ml-0.5">({n})</span> : null;
}

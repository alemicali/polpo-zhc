/**
 * The agents a chat is waiting on (ask_agent, message_agent, escalate): the exchanges started from
 * this conversation that are not answered yet. Live from `agent:message` events; those already going
 * on when the chat opens (or the page reloads) come from GET /agent-talk?working=1.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEvents } from "@polpo-ai/react";
import { agentTalkApi, isAgentExchange, type AgentExchange } from "@/lib/agent-talk-api";

const RECHECK_MS = 30_000;

export function useWaitingAgents(sessionId: string | null | undefined): { waiting: AgentExchange[]; refresh: () => void } {
  const { events } = useEvents(["agent:message"], 100);
  const [fetched, setFetched] = useState<{ after?: string; list: AgentExchange[] }>({ list: [] });
  const eventsRef = useRef(events);
  useEffect(() => { eventsRef.current = events; }, [events]);
  const [reloads, setReloads] = useState(0);
  const refresh = useCallback(() => setReloads((n) => n + 1), []);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    // the answer covers every event received before the question
    const after = eventsRef.current.at(-1)?.id;
    agentTalkApi.working().then((list) => { if (!cancelled) setFetched({ after, list }); }).catch(() => { /* the events still tell */ });
    return () => { cancelled = true; };
  }, [sessionId, reloads]);

  const waiting = useMemo(() => {
    const latest = new Map<string, AgentExchange>();
    for (const x of fetched.list) latest.set(x.id, x);
    const covered = fetched.after ? events.findIndex((e) => e.id === fetched.after) : -1;
    events.forEach((e, i) => {
      const x = e.data;
      if (!isAgentExchange(x)) return;
      const known = latest.get(x.id);
      // an exchange the server no longer lists as going on is over, even if its last event was missed
      if (!known && x.status === "working" && i <= covered) return;
      latest.set(x.id, { ...known, ...x });
    });
    return [...latest.values()].filter((x) => x.fromSessionId === sessionId && x.status === "working");
  }, [events, fetched, sessionId]);
  // the event that says it is over may be missed (a dropped connection): look again now and then
  const busy = waiting.length > 0;
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(refresh, RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [busy, refresh]);
  return { waiting, refresh };
}

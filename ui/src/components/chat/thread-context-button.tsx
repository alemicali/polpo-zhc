import { useState } from "react";
import { Compass, X } from "lucide-react";
import { useThreadState } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const STATUS_LABEL: Record<string, string> = { active: "current", paused: "paused", closed: "closed" };

/**
 * The conversation's context (thread state: docs/autonomy.md §8): its goal, the topics touched,
 * the settled facts and what waits for a person. The agent keeps it with thread_update; here the
 * person reads it and can close a topic, drop a fact or clear the goal.
 */
export function ThreadContextButton({ sessionId, className }: { sessionId: string | null | undefined; className?: string }) {
  const [open, setOpen] = useState(false);
  const { view, update } = useThreadState("session", sessionId);
  const state = view?.state;
  const has = !!state && (!!state.goal || state.topics.length > 0 || state.facts.length > 0 || state.pending.length > 0 || state.intents.length > 0);
  if (!sessionId) return null;
  const current = state?.topics.find((t) => t.id === state.currentTopicId);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon" data-testid="thread-context-button"
              className={cn("relative text-muted-foreground", className)} aria-label="Conversation context">
              <Compass className="h-4 w-4" />
              {has && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-pill bg-primary" />}
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>Context{current ? `: ${current.title}` : ""}</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-80 max-w-[calc(100vw-2rem)] p-0" data-testid="thread-context-panel">
        <div className="border-b border-border px-3 py-2 text-sm font-semibold">Context</div>
        <div className="max-h-[60vh] space-y-3 overflow-y-auto px-3 py-2 text-xs">
          {!has && <p className="text-muted-foreground">Nothing yet: the agent records the goal, topics and settled facts as the conversation goes.</p>}
          {state?.goal && (
            <section>
              <div className="mb-1 flex items-center justify-between font-medium text-muted-foreground">
                <span>Goal{state.goal.status !== "open" ? ` (${state.goal.status})` : ""}</span>
                <button type="button" className="hover:text-foreground" aria-label="Clear goal" onClick={() => void update({ update: { goal: null } })}><X className="h-3 w-3" /></button>
              </div>
              <p className="text-foreground">{state.goal.text}</p>
              {state.goal.criteria && <p className="mt-0.5 text-muted-foreground">Done when: {state.goal.criteria}</p>}
            </section>
          )}
          {!!state?.topics.length && (
            <section>
              <div className="mb-1 font-medium text-muted-foreground">Topics</div>
              <ul className="space-y-1.5">
                {[...state.topics].sort((a, b) => (a.id === state.currentTopicId ? -1 : b.id === state.currentTopicId ? 1 : 0)).map((t) => (
                  <li key={t.id} className={cn("rounded-md px-2 py-1", t.id === state.currentTopicId ? "bg-primary/10" : "bg-muted/50")}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-foreground">{t.title}</span>
                      <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                        {STATUS_LABEL[t.status] ?? t.status}
                        {t.status !== "closed" && (
                          <button type="button" className="hover:text-foreground" aria-label={`Close ${t.title}`} onClick={() => void update({ update: { close_topic: t.id } })}><X className="h-3 w-3" /></button>
                        )}
                      </span>
                    </div>
                    {t.goal && <p className="text-muted-foreground">Goal: {t.goal}</p>}
                    {t.summary && <p className="text-muted-foreground">{t.summary}</p>}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!!state?.intents.length && (
            <section>
              <div className="mb-1 font-medium text-muted-foreground">Intents</div>
              <ul className="space-y-0.5">
                {state.intents.map((i) => (
                  <li key={i.intentId} className="text-foreground">{i.title ?? i.intentId} <span className="text-muted-foreground">({i.status}{i.of ? `, ${i.step ?? 0}/${i.of}` : ""})</span></li>
                ))}
              </ul>
            </section>
          )}
          {!!state?.pending.length && (
            <section>
              <div className="mb-1 font-medium text-muted-foreground">Waiting for you</div>
              <ul className="space-y-0.5">{state.pending.map((p) => <li key={p.approvalId} className="text-foreground">{p.title || p.approvalId}</li>)}</ul>
            </section>
          )}
          {!!state?.facts.length && (
            <section>
              <div className="mb-1 font-medium text-muted-foreground">Settled</div>
              <ul className="space-y-0.5">
                {state.facts.map((f) => (
                  <li key={f.key} className="flex items-start justify-between gap-2">
                    <span><span className="text-muted-foreground">{f.key}:</span> <span className="text-foreground">{f.value}</span></span>
                    <button type="button" className="mt-0.5 shrink-0 text-muted-foreground hover:text-foreground" aria-label={`Drop ${f.key}`} onClick={() => void update({ update: { unset_facts: [f.key] } })}><X className="h-3 w-3" /></button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

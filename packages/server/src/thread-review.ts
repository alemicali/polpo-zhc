/**
 * Post-turn review (docs/autonomy.md §8): after a chat turn in which the model did not call
 * thread_update, a cheap model reads the exchange and fills in a missed topic switch, the topic's
 * summary and settled facts. Best effort: never fails or delays the turn.
 */
import {
  buildThreadReviewPrompt,
  parseThreadReview,
  threadUpdateToEvents,
  type NewThreadEvent,
  type ThreadRef,
  type ThreadState,
} from "@polpo-ai/core/thread-state";

export interface ThreadReviewOptions {
  threadState: { get(t: ThreadRef): Promise<ThreadState>; append(t: ThreadRef, e: NewThreadEvent[], meta?: { agentName?: string }): Promise<unknown> };
  thread: ThreadRef;
  userText: string;
  assistantText: string;
  /** One-shot completion. */
  completeLLM: (model: any, context: { systemPrompt: string; messages: any[] }, options?: any) => Promise<any>;
  /** The model that runs the review (a cheap one). */
  model: any;
  agentName?: string;
  messageId?: string;
}

/** Runs the review; returns the events it applied (empty when nothing changed or it failed). */
export async function reviewThreadTurn(o: ThreadReviewOptions): Promise<NewThreadEvent[]> {
  if (!o.userText.trim() || !o.assistantText.trim() || !o.model) return [];
  try {
    const before = await o.threadState.get(o.thread);
    const { systemPrompt, prompt } = buildThreadReviewPrompt(before, o.userText, o.assistantText);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    const response = await o.completeLLM(o.model, {
      systemPrompt,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
    }, { signal: controller.signal, maxTokens: 600 }).finally(() => clearTimeout(timer));
    if (response?.stopReason === "error") return [];
    const text = (response?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
    const args = parseThreadReview(text);
    if (!args) return [];
    // the review never replaces a goal already set
    if (before.goal?.text) delete args.goal;
    const events = threadUpdateToEvents(args, before, o.messageId).map((e) => ({ ...e, source: "review" as const }));
    if (!events.length) return [];
    await o.threadState.append(o.thread, events, o.agentName ? { agentName: o.agentName } : {});
    return events;
  } catch {
    return [];
  }
}

/**
 * Compaction for a chat session: the shared ContextCompactor, restored from and saved to the
 * session's durable checkpoint, with model summaries, durable facts and the context:compacted
 * event. Used by every conversational path (web chat completions, Polpo on messaging channels).
 */
import {
  buildSummaryPrompt,
  checkpointSummaryText,
  ContextCompactor,
  contextBudgetForModel,
  estimateContextTokens,
  parseSummary,
  parseTopicSummaries,
  type CompactionInfo,
  type SummaryTopic,
  type CompactionSettings,
} from "@polpo-ai/core";
import type { NewThreadEvent, ThreadRef, ThreadState } from "@polpo-ai/core/thread-state";
import { redactSecrets } from "@polpo-ai/core/secret-redaction";
import { inspectContextCheckpoint, saveContextCheckpoint, type ContextCheckpointStore } from "./context-checkpoint.js";

export interface SessionCompactorOptions {
  /** The conversation's model (window, provider). */
  model: any;
  settings: CompactionSettings;
  systemPrompt: () => string;
  tools: () => unknown[];
  /** Caller-visible history at the start of the turn: the durable checkpoint covers a prefix of it. */
  original: any[];
  sessionId: string | null;
  /** Identifies what the checkpoint is valid for (session creation, agent, model…). */
  scope: string;
  store?: ContextCheckpointStore;
  /** One-shot completion; without it the deterministic extract is used. */
  completeLLM?: (model: any, context: { systemPrompt: string; messages: any[] }, options?: any) => Promise<any>;
  /** Model that writes a summary of `promptTokens` tokens (default: the conversation's model). */
  summaryModel?: (promptTokens: number) => any;
  /** Where durable facts go (agent scope for agent chats, shared for Polpo). */
  memory?: { store: { get(scope?: string): Promise<string>; append(line: string, scope?: string): Promise<void> }; scope?: string };
  /** The conversation's topics (thread state): the summary keeps one section per topic. */
  topics?: () => Promise<SummaryTopic[]>;
  /** Each topic's part of a new summary (by id when the model kept it, else by title). */
  onTopicSummaries?: (list: Array<{ id?: string; title: string; text: string }>) => Promise<void> | void;
  /** Emits context:compacted (the caller adds who/where). */
  onCompacted?: (info: CompactionInfo & { savedFacts?: number }) => void;
}

export interface SessionCompaction {
  prepare(full: any[], force?: "overflow" | "manual", focus?: string): Promise<{ messages: any[]; info: CompactionInfo | null }>;
  /** Provider usage of the last call (input + cache read + cache write). */
  noteUsage(inputTokens: number): void;
}

export async function createSessionCompaction(opts: SessionCompactorOptions): Promise<SessionCompaction> {
  const inspection = await inspectContextCheckpoint(opts.store, opts.sessionId, opts.scope, opts.original)
    .catch(() => ({ checkpoint: null, storedRevision: null, rejected: undefined }));
  const checkpoint = inspection.checkpoint;
  if (inspection.rejected) console.warn(`[polpo/compaction] session ${opts.sessionId}: checkpoint not reused, ${inspection.rejected}; the next compaction replaces it`);
  // A stored checkpoint that no longer fits is replaced, not kept: saving against "none" would be
  // refused forever (compare-and-swap) and every turn would compact the whole conversation again.
  let revision = checkpoint?.revision ?? inspection.storedRevision;
  let savedFacts = 0;
  let lastProjectedCount = 0;

  const compactor = new ContextCompactor({
    budget: contextBudgetForModel(opts.model ?? {}, opts.settings),
    settings: opts.settings,
    pinned: () => 0,
    baseTokens: () => estimateContextTokens({ systemPrompt: opts.systemPrompt(), messages: [], tools: opts.tools() }),
    summarize: opts.completeLLM ? async ({ messages, previousSummary, focus, signal, kind }) => {
      const topics = kind === "turn" ? undefined : await opts.topics?.().catch(() => undefined);
      const { systemPrompt, prompt } = buildSummaryPrompt({ messages, previousSummary, focus, kind, ...(topics?.length ? { topics } : {}) });
      const model = opts.summaryModel?.(Math.ceil((systemPrompt.length + prompt.length) / 3)) ?? opts.model;
      const response = await opts.completeLLM!(model, {
        systemPrompt,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
      }, { signal, maxTokens: 8_000 });
      if (response?.stopReason === "error") throw new Error(response.errorMessage ?? "summary failed");
      const text = (response?.content ?? []).filter((block: any) => block.type === "text").map((block: any) => block.text).join("\n");
      const parsed = parseSummary(text);
      if (topics?.length && opts.onTopicSummaries) {
        const sections = parseTopicSummaries(parsed.summary);
        if (sections.length) await Promise.resolve(opts.onTopicSummaries(sections)).catch(() => undefined);
      }
      return { summary: parsed.summary, durableFacts: parsed.durableFacts, model: `${model?.provider}:${model?.id}` };
    } : undefined,
    onDurableFacts: async (facts) => {
      const memory = opts.memory;
      if (!memory) return;
      // incremental summaries repeat earlier facts: only new ones, a few per compaction
      const known = String((await memory.store.get(memory.scope).catch(() => "")) ?? "").toLowerCase();
      for (const fact of facts.slice(0, 10)) {
        const line = redactSecrets(fact.length > 300 ? `${fact.slice(0, 297)}...` : fact);
        if (known.includes(line.toLowerCase())) continue;
        try { await memory.store.append(line, memory.scope); savedFacts += 1; } catch { /* memory is best effort */ }
      }
    },
  });
  if (checkpoint) compactor.restoreState({ covered: checkpoint.covered, summary: checkpoint.summary, pruned: [], count: checkpoint.count });

  return {
    async prepare(full, force, focus) {
      savedFacts = 0;
      const { messages, info } = await compactor.prepare(full, { force, focus });
      lastProjectedCount = messages.length;
      if (!info) return { messages, info: null };
      // Persist the summary for the caller-visible history it covers (redacted). A storage
      // failure must not fail the conversation.
      // The saved text is the whole checkpoint (history, file lists, the turn in progress): when it
      // is restored the turn has ended and belongs to the history; the file lists are read back.
      const state = compactor.getState();
      if ((state.summary || state.turnSummary) && state.covered > 0) {
        await saveContextCheckpoint(opts.store, opts.sessionId, opts.scope, opts.original,
          Math.min(state.covered, opts.original.length), redactSecrets(checkpointSummaryText(state)), state.count, revision)
          .then((next) => { if (next) revision = next; })
          .catch((error) => console.warn("[context-checkpoint] save failed:", error instanceof Error ? error.name : "unknown"));
      }
      opts.onCompacted?.({ ...info, ...(savedFacts ? { savedFacts } : {}) });
      return { messages, info };
    },
    noteUsage(inputTokens) {
      compactor.noteUsage(inputTokens, lastProjectedCount);
    },
  };
}

/**
 * Per-topic compaction for a conversation with a thread state (docs/autonomy.md §8): the summary
 * keeps one section per open topic, and each section is saved as its topic's summary (shown in the
 * header when the conversation comes back to that topic).
 */
export function threadTopicCompaction(
  threadState: { get(t: ThreadRef): Promise<ThreadState>; append(t: ThreadRef, e: NewThreadEvent[], meta?: { agentName?: string }): Promise<unknown> },
  thread: ThreadRef,
  agentName?: string,
): Pick<SessionCompactorOptions, "topics" | "onTopicSummaries"> {
  return {
    topics: async () => {
      const st = await threadState.get(thread);
      return st.topics.filter((t) => t.status !== "closed").slice(-12)
        .map((t) => ({ id: t.id, title: t.title, ...(t.id === st.currentTopicId ? { current: true } : {}) }));
    },
    onTopicSummaries: async (sections) => {
      const st = await threadState.get(thread);
      const events: NewThreadEvent[] = sections.flatMap((x) => {
        const topic = st.topics.find((t) => t.id === x.id) ?? st.topics.find((t) => t.title.toLowerCase() === x.title.toLowerCase());
        return topic && topic.summary !== x.text ? [{ source: "review" as const, type: "topic.update" as const, payload: { id: topic.id, summary: x.text.slice(0, 4000) } }] : [];
      });
      if (events.length) await threadState.append(thread, events, agentName ? { agentName } : {});
    },
  };
}


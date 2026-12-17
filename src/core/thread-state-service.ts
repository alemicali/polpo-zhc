import {
  applyThreadEvent, emptyThreadState, foldThreadEvents,
  type NewThreadEvent, type ThreadEvent, type ThreadRef, type ThreadState, type ThreadStateStore,
} from "@polpo-ai/core/thread-state";

type Emit = (event: "thread:updated", payload: { kind: ThreadRef["kind"]; id: string; seq: number; types: string[]; source: string; agentName?: string }) => void;

const CACHE_MAX = 500;

/**
 * Reads and writes conversations' thread state (docs/autonomy.md §8). Keeps the folded state of
 * recently used threads in memory and only reads the events after it from the store.
 */
export class ThreadStateService {
  private cache = new Map<string, ThreadState>();
  constructor(private store: ThreadStateStore, private emit: Emit) {}

  private key(t: ThreadRef) { return `${t.kind}:${t.id}`; }

  private remember(t: ThreadRef, s: ThreadState) {
    const k = this.key(t);
    this.cache.delete(k);
    this.cache.set(k, s);
    if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
  }

  async get(thread: ThreadRef): Promise<ThreadState> {
    const cached = this.cache.get(this.key(thread));
    const base = cached ? structuredClone(cached) : emptyThreadState();
    const fresh = await this.store.events(thread, base.seq || undefined);
    const state = fresh.length ? foldThreadEvents(fresh, base) : base;
    this.remember(thread, state);
    return structuredClone(state);
  }

  events(thread: ThreadRef, afterSeq?: number): Promise<ThreadEvent[]> {
    return this.store.events(thread, afterSeq);
  }

  /** Appends events and returns the new state; emits thread:updated. */
  async append(thread: ThreadRef, events: NewThreadEvent[], meta: { agentName?: string } = {}): Promise<{ state: ThreadState; events: ThreadEvent[] }> {
    if (!events.length) return { state: await this.get(thread), events: [] };
    const state = await this.get(thread);
    const stored = await this.store.append(thread, events);
    for (const e of stored) applyThreadEvent(state, e);
    // a concurrent writer may have appended in between: re-read to stay exact
    if (stored.length && stored[0]!.seq !== (state.seq - stored.length + 1)) this.cache.delete(this.key(thread));
    else this.remember(thread, state);
    const last = stored[stored.length - 1];
    if (last) {
      this.emit("thread:updated", {
        kind: thread.kind, id: thread.id, seq: last.seq, types: [...new Set(stored.map((e) => e.type))], source: stored[0]!.source,
        ...(meta.agentName ? { agentName: meta.agentName } : {}),
      });
    }
    return { state: structuredClone(state), events: stored };
  }

  async copy(from: ThreadRef, to: ThreadRef, opts: { untilTs?: string } = {}): Promise<number> {
    this.cache.delete(this.key(to));
    return this.store.copy(from, to, opts);
  }

  async remove(thread: ThreadRef): Promise<void> {
    this.cache.delete(this.key(thread));
    await this.store.remove(thread);
  }
}

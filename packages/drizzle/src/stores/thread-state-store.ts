import { and, asc, desc, eq, gt } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { NewThreadEvent, ThreadEvent, ThreadRef, ThreadStateStore } from "@polpo-ai/core/thread-state";
import { deserializeJson, serializeJson, type Dialect } from "../utils.js";

type AnyTable = any;

/** Thread state events, numbered per thread (unique on kind + id + seq; a clash retries). */
export class DrizzleThreadStateStore implements ThreadStateStore {
  constructor(private db: any, private t: AnyTable, private dialect: Dialect) {}

  private where(thread: ThreadRef) {
    return and(eq(this.t.threadKind, thread.kind), eq(this.t.threadId, thread.id));
  }

  private toEvent(r: any): ThreadEvent {
    return {
      id: r.id, thread: { kind: r.threadKind, id: r.threadId }, seq: Number(r.seq), ts: r.ts,
      source: r.source, type: r.type, payload: deserializeJson<Record<string, unknown>>(r.payload, {}, this.dialect) ?? {},
    };
  }

  async events(thread: ThreadRef, afterSeq?: number): Promise<ThreadEvent[]> {
    const cond = afterSeq ? and(this.where(thread), gt(this.t.seq, afterSeq)) : this.where(thread);
    const rows: any[] = await this.db.select().from(this.t).where(cond).orderBy(asc(this.t.seq));
    return rows.map((r) => this.toEvent(r));
  }

  async append(thread: ThreadRef, events: NewThreadEvent[]): Promise<ThreadEvent[]> {
    if (!events.length) return [];
    for (let attempt = 0; ; attempt++) {
      const last: any[] = await this.db.select({ seq: this.t.seq }).from(this.t).where(this.where(thread)).orderBy(desc(this.t.seq)).limit(1);
      let seq = last.length ? Number(last[0].seq) : 0;
      const ts = new Date().toISOString();
      const stored: ThreadEvent[] = events.map((e) => ({ id: nanoid(), thread, seq: ++seq, ts, source: e.source, type: e.type, payload: e.payload ?? {} }));
      try {
        await this.db.insert(this.t).values(stored.map((e) => ({
          id: e.id, threadKind: thread.kind, threadId: thread.id, seq: e.seq, ts: e.ts, source: e.source, type: e.type,
          payload: serializeJson(e.payload, this.dialect),
        })));
        return stored;
      } catch (err) {
        if (attempt >= 4) throw err;
      }
    }
  }

  async copy(from: ThreadRef, to: ThreadRef, opts: { untilTs?: string } = {}): Promise<number> {
    const src = (await this.events(from)).filter((e) => !opts.untilTs || e.ts <= opts.untilTs);
    if (!src.length) return 0;
    await this.remove(to);
    await this.db.insert(this.t).values(src.map((e) => ({
      id: nanoid(), threadKind: to.kind, threadId: to.id, seq: e.seq, ts: e.ts, source: e.source, type: e.type,
      payload: serializeJson(e.payload, this.dialect),
    })));
    return src.length;
  }

  async remove(thread: ThreadRef): Promise<void> {
    await this.db.delete(this.t).where(this.where(thread));
  }
}

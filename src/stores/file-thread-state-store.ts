import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isValidThreadEvent, type NewThreadEvent, type ThreadEvent, type ThreadRef, type ThreadStateStore } from "@polpo-ai/core/thread-state";

/** Thread state events as JSONL, one file per thread: .polpo/thread-state/<kind>-<id>.jsonl. */
export class FileThreadStateStore implements ThreadStateStore {
  private readonly directory: string;
  constructor(polpoDir: string) { this.directory = join(polpoDir, "thread-state"); }

  private file(thread: ThreadRef): string {
    if (!/^[\w.-]{1,160}$/.test(thread.id) || (thread.kind !== "session" && thread.kind !== "task")) throw new Error("Invalid thread id");
    return join(this.directory, `${thread.kind}-${thread.id}.jsonl`);
  }

  private read(thread: ThreadRef): ThreadEvent[] {
    let text: string;
    try { text = readFileSync(this.file(thread), "utf8"); } catch { return []; }
    const out: ThreadEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try { const e: unknown = JSON.parse(line); if (isValidThreadEvent(e)) out.push(e); } catch { /* a torn line */ }
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  async events(thread: ThreadRef, afterSeq?: number): Promise<ThreadEvent[]> {
    const all = this.read(thread);
    return afterSeq ? all.filter((e) => e.seq > afterSeq) : all;
  }

  async append(thread: ThreadRef, events: NewThreadEvent[]): Promise<ThreadEvent[]> {
    if (!events.length) return [];
    // synchronous read + append: no interleaving within this process
    const existing = this.read(thread);
    let seq = existing.length ? existing[existing.length - 1]!.seq : 0;
    const ts = new Date().toISOString();
    const stored = events.map((e) => ({ id: randomUUID(), thread, seq: ++seq, ts, source: e.source, type: e.type, payload: e.payload ?? {} }));
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    appendFileSync(this.file(thread), stored.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600 });
    return stored;
  }

  async copy(from: ThreadRef, to: ThreadRef, opts: { untilTs?: string } = {}): Promise<number> {
    const src = this.read(from).filter((e) => !opts.untilTs || e.ts <= opts.untilTs);
    if (!src.length) return 0;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    writeFileSync(this.file(to), src.map((e) => JSON.stringify({ ...e, id: randomUUID(), thread: to })).join("\n") + "\n", { mode: 0o600 });
    return src.length;
  }

  async remove(thread: ThreadRef): Promise<void> {
    const f = this.file(thread);
    if (existsSync(f)) rmSync(f, { force: true });
  }
}

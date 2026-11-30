/**
 * The change log of model gateways and engine profiles (who changed what, when, before / after):
 * one JSON file next to polpo.json (.polpo/engine-changes.json), written atomically (tmp + rename),
 * newest last, capped at MAX_ENGINE_CHANGES. Gateways and profiles hold vault references only, so
 * the log never holds a secret.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendEngineChanges, type EngineConfigChange } from "@polpo-ai/core";

export interface EngineChangeQuery {
  kind?: EngineConfigChange["kind"];
  id?: string;
  /** Newest first, at most this many (default 100). */
  limit?: number;
}

export class FileEngineChangeStore {
  private cache: EngineConfigChange[] | undefined;
  constructor(private readonly polpoDir: () => string) {}

  private file(): string { return join(this.polpoDir(), "engine-changes.json"); }

  private read(): EngineConfigChange[] {
    if (this.cache) return this.cache;
    let list: EngineConfigChange[] = [];
    try {
      if (existsSync(this.file())) {
        const raw = JSON.parse(readFileSync(this.file(), "utf-8")) as { changes?: EngineConfigChange[] };
        if (Array.isArray(raw?.changes)) list = raw.changes;
      }
    } catch { /* unreadable: start over (the objects themselves are in polpo.json) */ }
    this.cache = list;
    return list;
  }

  append(...entries: EngineConfigChange[]): void {
    if (!entries.length) return;
    const next = appendEngineChanges(this.read(), ...entries);
    const file = this.file();
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, changes: next }, null, 2));
    renameSync(tmp, file);
    this.cache = next;
  }

  list(q: EngineChangeQuery = {}): EngineConfigChange[] {
    const limit = Math.max(1, Math.min(q.limit ?? 100, 500));
    return this.read().filter((c) => (!q.kind || c.kind === q.kind) && (!q.id || c.id === q.id)).slice().reverse().slice(0, limit);
  }
}

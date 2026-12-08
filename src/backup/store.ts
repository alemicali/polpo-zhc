/**
 * The backup history: the latest runs (files, database, verify, test), newest first, in
 * .polpo/backup/history.json — operator data next to the media log and the sync history, shared by
 * the server and the `polpo backup` CLI (atomic writes). Never a key.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BackupRun } from "@polpo-ai/core";

/** Runs kept. */
export const BACKUP_HISTORY_LIMIT = 200;

export class BackupHistoryStore {
  constructor(private readonly polpoDir: () => string) {}

  get dir(): string {
    return join(this.polpoDir(), "backup");
  }

  private get file(): string {
    return join(this.dir, "history.json");
  }

  /** Newest first. */
  list(limit = BACKUP_HISTORY_LIMIT): BackupRun[] {
    if (!existsSync(this.file)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf-8")) as { runs?: BackupRun[] };
      return (Array.isArray(raw.runs) ? raw.runs : []).filter((r) => r && typeof r.id === "string").slice(0, limit);
    } catch { return []; }
  }

  add(run: BackupRun): void {
    const runs = [run, ...this.list().filter((r) => r.id !== run.id)].slice(0, BACKUP_HISTORY_LIMIT);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ runs }, null, 2), { encoding: "utf-8", mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

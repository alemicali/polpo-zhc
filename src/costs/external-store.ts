/**
 * External costs (docs/costs.md): what agents, scripts and people report themselves — an API call,
 * a Places lookup, a generated video — under `.polpo/costs/external.jsonl`, one record a line.
 *
 * Per-instance files whatever the instance's store, like the media and decision logs: the task
 * runner (a separate process on this machine, the report_cost tool) appends to the same file the
 * server reads. Appends are single writes of one line; a removal rewrites the file through a
 * temporary file and a rename.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateExternalCost, type ExternalCostInput, type ExternalCostRecord } from "@polpo-ai/core/costs";

export const EXTERNAL_COST_ID = /^cost_[a-z0-9]{8,40}$/;

export class FileExternalCostStore {
  constructor(private readonly polpoDir: () => string) {}

  private file(): string { return join(this.polpoDir(), "costs", "external.jsonl"); }

  /** Every record, oldest first (a broken line is skipped). */
  list(): ExternalCostRecord[] {
    let text: string;
    try { text = readFileSync(this.file(), "utf-8"); } catch { return []; }
    const out: ExternalCostRecord[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as ExternalCostRecord;
        if (r && typeof r.id === "string" && typeof r.amountUsd === "number" && typeof r.at === "string") out.push(r);
      } catch { /* a partial line never hides the others */ }
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }

  get(id: string): ExternalCostRecord | undefined {
    return this.list().find((r) => r.id === id);
  }

  /** Validate and record a report; throws an Error with `problems` when it is invalid. */
  add(input: ExternalCostInput, reportedBy?: string, now = new Date()): ExternalCostRecord {
    const valid = validateExternalCost(input);
    const { at, ...rest } = valid;
    const record: ExternalCostRecord = {
      id: `cost_${randomBytes(6).toString("hex")}`,
      at: at ?? now.toISOString(),
      ...rest,
      ...(reportedBy ? { reportedBy } : {}),
    };
    mkdirSync(join(this.polpoDir(), "costs"), { recursive: true });
    appendFileSync(this.file(), `${JSON.stringify(record)}\n`, "utf-8");
    return record;
  }

  /** Remove a record (a mistaken report); false when there is none. */
  remove(id: string): boolean {
    if (!EXTERNAL_COST_ID.test(id) || !existsSync(this.file())) return false;
    const all = this.list();
    const keep = all.filter((r) => r.id !== id);
    if (keep.length === all.length) return false;
    const tmp = `${this.file()}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, keep.map((r) => JSON.stringify(r)).join("\n") + (keep.length ? "\n" : ""), "utf-8");
    renameSync(tmp, this.file());
    return true;
  }
}

import { appendFile, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  inTokenUsageWindow,
  tokenUsageWindow,
  type TokenUsageRange,
  type TokenUsageRecord,
  type TokenUsageStore,
  type TokenUsageWindow,
} from "@polpo-ai/core/token-usage";

export type { TokenUsageRange } from "@polpo-ai/core/token-usage";

export interface TaskTokenEvent {
  timestamp: string;
  totalTokens: number;
  /** The task of the run (from the log's header line). */
  taskId?: string;
}

interface CachedTaskLog {
  fingerprint: string;
  events: TaskTokenEvent[];
}

const taskLogCache = new Map<string, Map<string, CachedTaskLog>>();

export class FileTokenUsageStore implements TokenUsageStore {
  private readonly usageDir: string;

  constructor(polpoDir: string) {
    this.usageDir = join(polpoDir, "usage");
  }

  async record(record: TokenUsageRecord): Promise<void> {
    await mkdir(this.usageDir, { recursive: true });
    const day = record.timestamp.slice(0, 10);
    await appendFile(join(this.usageDir, `${day}.jsonl`), `${JSON.stringify(record)}\n`, "utf8");
  }

  async list(range: TokenUsageRange | TokenUsageWindow): Promise<TokenUsageRecord[]> {
    const window = tokenUsageWindow(range);
    let files: string[];
    try {
      files = (await readdir(this.usageDir)).filter((file) => file.endsWith(".jsonl"));
    } catch {
      return [];
    }

    const records: TokenUsageRecord[] = [];
    for (const file of files) {
      const content = await readFile(join(this.usageDir, file), "utf8").catch(() => "");
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as TokenUsageRecord;
          if (inTokenUsageWindow(Date.parse(record.timestamp), window)) records.push(record);
        } catch {
          // A partial final line must not hide valid metrics from other records.
        }
      }
    }
    return records.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }
}

function parseTaskTokenEvents(content: string): TaskTokenEvent[] {
  const events: TaskTokenEvent[] = [];
  let previousTotal = 0;
  let taskId: string | undefined;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as { _run?: boolean; taskId?: string; ts?: string; event?: string; data?: { totalTokens?: number } };
      if (record._run && typeof record.taskId === "string") { taskId = record.taskId; continue; }
      if (record.event !== "activity" || !record.ts) continue;
      const currentTotal = Number(record.data?.totalTokens) || 0;
      if (currentTotal <= 0 || currentTotal === previousTotal) continue;
      const delta = currentTotal > previousTotal ? currentTotal - previousTotal : currentTotal;
      previousTotal = currentTotal;
      if (delta > 0) events.push({ timestamp: record.ts, totalTokens: delta, ...(taskId ? { taskId } : {}) });
    } catch {
      // Ignore partial or unrelated log records.
    }
  }
  return events;
}

/** How many run logs are read at once (a project has thousands: all at once ran the server out of heap). */
const LOG_READ_CONCURRENCY = 4;

/** One scan per logs directory at a time: concurrent requests share it instead of each reading every log. */
const inFlight = new Map<string, Promise<TaskTokenEvent[]>>();

/** Read cumulative task activity logs as timestamped token deltas. */
export function readTaskTokenEvents(polpoDir: string): Promise<TaskTokenEvent[]> {
  const logsDir = join(polpoDir, "logs");
  const running = inFlight.get(logsDir);
  if (running) return running;
  const scan = scanTaskTokenEvents(logsDir).finally(() => inFlight.delete(logsDir));
  inFlight.set(logsDir, scan);
  return scan;
}

async function scanTaskTokenEvents(logsDir: string): Promise<TaskTokenEvent[]> {
  let files: string[];
  try {
    files = (await readdir(logsDir)).filter((file) => file.startsWith("run-") && file.endsWith(".jsonl"));
  } catch {
    return [];
  }

  const cache = taskLogCache.get(logsDir) ?? new Map<string, CachedTaskLog>();
  taskLogCache.set(logsDir, cache);
  const present = new Set(files);
  for (const cachedFile of cache.keys()) {
    if (!present.has(cachedFile)) cache.delete(cachedFile);
  }

  // a bounded pool: only a few logs' contents are in memory at a time
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++]!;
      const path = join(logsDir, file);
      const metadata = await stat(path).catch(() => null);
      if (!metadata) continue;
      const fingerprint = `${metadata.size}:${metadata.mtimeMs}`;
      if (cache.get(file)?.fingerprint === fingerprint) continue;
      const content = await readFile(path, "utf8").catch(() => "");
      cache.set(file, { fingerprint, events: parseTaskTokenEvents(content) });
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOG_READ_CONCURRENCY, files.length) }, worker));

  return [...cache.values()].flatMap((entry) => entry.events);
}

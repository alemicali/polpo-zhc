/**
 * Task outputs storage (settings.outputs): outputs on this server's disk (default) or moved to a
 * bucket of the storage registry once their task finished. Moved files keep their path: the files
 * API (fileUrl / GET /files/read?path=) answers from the bucket.
 */

/** `settings.outputs`. */
export interface OutputsSettings {
  /** "local" (default): on this server's disk. "bucket": finished tasks' outputs move to `bucket`. */
  storage: "local" | "bucket";
  /** The storage entry (id or slug) of an S3/R2 bucket. */
  bucket?: string;
  /** Key prefix (default "polpo-outputs"): keys are <prefix>/<instance>/<taskId>/<file>. */
  prefix?: string;
  /** Instance segment of the keys (default: the project name). */
  instance?: string;
  /** Minutes a finished task's outputs stay on disk before they move (default 30). */
  keepLocalMinutes?: number;
}

/** Where an outcome's file lives once it left this server's disk. */
export interface OutcomeStorageLocation {
  kind: "bucket";
  /** Storage entry id. */
  bucket: string;
  key: string;
  movedAt: string;
}

export interface OutputsQueueItem {
  /** The output folder (task id). */
  top: string;
  enqueuedAt: string;
  readyAt: string;
  /** > 0: a move failed (files kept on disk), retried with a backoff. */
  attempts: number;
  lastError?: string;
}

export interface OutputsMigration {
  id: string;
  state: "running" | "done" | "failed" | "cancelled";
  bucket: { id: string; name: string };
  startedAt: string;
  finishedAt?: string;
  totalFiles: number;
  totalBytes: number;
  movedFiles: number;
  movedBytes: number;
  skippedFiles: number;
  failedFiles: number;
  current?: string;
  errors: Array<{ path: string; error: string }>;
  error?: string;
}

export interface OutputsStatus {
  storage: "local" | "bucket";
  settings?: OutputsSettings;
  bucket?: { id: string; name: string; error?: string };
  queue: OutputsQueueItem[];
  migration?: OutputsMigration;
}

/** The migration's dry run. */
export interface OutputsScan {
  storage: "local" | "bucket";
  bucket?: { id: string; name: string };
  /** On disk, movable now. */
  local: { dirs: number; files: number; bytes: number };
  /** On disk, in folders of running tasks (not moved). */
  inUse: { dirs: number; files: number; bytes: number };
  /** Already moved. */
  inBucket: { files: number; bytes: number };
}

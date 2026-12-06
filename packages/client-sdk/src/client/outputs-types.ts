/**
 * Task outputs storage (settings.outputs): outputs on this server's disk (default) or moved to a
 * bucket of the storage registry once their task finished. Moved files keep their path: the files
 * API (fileUrl / GET /files/read?path=) answers from the bucket.
 */

/** An agent's, mission's or task's level of the outputs cascade (absent: inherit). */
export type OutputStorageChoice = "bucket" | "local";

/** Where a task's outputs go through the cascade (instance → agent → mission → task) and which level decided. */
export interface EffectiveOutputStorage {
  storage: "bucket" | "local";
  source: "instance" | "agent" | "mission" | "task";
  bucket?: string;
  /** A level asked for a bucket but the instance has none configured: kept local. */
  problem?: string;
}

/** `settings.outputs`. */
export interface OutputsSettings {
  /** The instance level of the cascade: "local" (default) or "bucket"; agents, missions and tasks can override it. */
  storage: "local" | "bucket";
  /** The storage entry (id or slug) of an S3/R2 bucket. */
  bucket?: string;
  /** Key prefix (default "polpo-outputs"): keys are <prefix>/<instance>/<taskId>/<file>. */
  prefix?: string;
  /** Instance segment of the keys (default: the project name). */
  instance?: string;
  /** Optional delay in minutes before a finished task's outputs move (default 0). */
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
  /** true: every finished folder; false: only those whose effective storage is "bucket". */
  all?: boolean;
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
  /** Runs holding files restored from the bucket (task id → output folders). */
  held?: Array<{ taskId: string; tops: string[] }>;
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
  /** On disk, in folders whose effective storage is "local" (moved only with all: true). */
  keptLocal?: { dirs: number; files: number; bytes: number };
  /** Already moved. */
  inBucket: { files: number; bytes: number };
}

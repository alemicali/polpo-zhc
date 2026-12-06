/**
 * Where task outputs live: `settings.outputs` in polpo.json.
 *
 * Default ("local", or the setting absent): the files agents produce stay under
 * `<polpoDir>/output/<taskId>/…` on this server, exactly as before.
 *
 * "bucket": once a task is finished (and the tasks that depend on it are too), its output files are
 * uploaded to a bucket of the storage registry (Storage page: an S3/R2 entry with vault-referenced
 * keys) under `<prefix>/<instance>/<taskId>/<file>` and the local copy is removed after the upload
 * is verified. Readers (files API, outcome screens, MCP, SDKs) keep addressing the files by their
 * original path: the server answers from the bucket when the file is no longer on disk.
 *
 * Pure: no Node API. The server (src/outputs) and the config routes share it.
 */

/** `settings.outputs` in polpo.json. */
export interface OutputsSettings {
  /** "local" (default): outputs stay on this server's disk. "bucket": moved to `bucket` once finished. */
  storage: "local" | "bucket";
  /** The storage registry entry (id or slug) of the bucket: an S3/R2 entry, not a local folder. */
  bucket?: string;
  /** Key prefix in the bucket (default "polpo-outputs"); the instance name and the task id follow. */
  prefix?: string;
  /** The instance name in keys (default: the project name). */
  instance?: string;
  /**
   * Minutes a finished task's outputs stay on disk before they are moved (default 30): notifications,
   * the review and the tasks that depend on it read them there first.
   */
  keepLocalMinutes?: number;
}

export const DEFAULT_OUTPUTS_PREFIX = "polpo-outputs";
export const DEFAULT_OUTPUTS_KEEP_LOCAL_MINUTES = 30;
/** At most a week on disk before the move (a larger value is capped). */
export const MAX_OUTPUTS_KEEP_LOCAL_MINUTES = 7 * 24 * 60;

/** Where an outcome's file lives once it left this server's disk. */
export interface OutcomeStorageLocation {
  kind: "bucket";
  /** The storage registry entry id. */
  bucket: string;
  /** The object key (full, prefix of the entry included). */
  key: string;
  /** When the upload was verified (ISO). */
  movedAt: string;
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** A key segment or prefix: letters, digits, ".", "_", "-" and "/" between segments (no "..", no leading "/"). */
export function isValidOutputsPrefix(value: string): boolean {
  const parts = value.split("/");
  return parts.length > 0 && parts.every((p) => p.length > 0 && p !== "." && p !== ".." && SEGMENT.test(p));
}

/** A name usable as one key segment (the instance name): anything else becomes "-". */
export function outputsInstanceSegment(name: string | undefined): string {
  const cleaned = (name ?? "").trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80);
  return cleaned || "polpo";
}

/** What is wrong with a settings value (a message), or undefined when it is valid. */
export function outputsSettingsProblem(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) return "outputs must be an object { storage, bucket?, prefix?, instance?, keepLocalMinutes? }";
  const r = raw as Record<string, unknown>;
  const known = new Set(["storage", "bucket", "prefix", "instance", "keepLocalMinutes"]);
  const unknown = Object.keys(r).filter((k) => !known.has(k));
  if (unknown.length) return `outputs: unknown field${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}`;
  if (r.storage !== "local" && r.storage !== "bucket") return 'outputs.storage must be "local" or "bucket"';
  if (r.bucket !== undefined && (typeof r.bucket !== "string" || !r.bucket.trim())) return "outputs.bucket must be a storage entry id or slug";
  if (r.storage === "bucket" && !r.bucket) return 'outputs.bucket is required when outputs.storage is "bucket" (a bucket of the Storage page)';
  if (r.prefix !== undefined && (typeof r.prefix !== "string" || !isValidOutputsPrefix(r.prefix.replace(/^\/+|\/+$/g, "")))) {
    return 'outputs.prefix: letters, digits, ".", "_", "-" and "/" between parts (e.g. "polpo-outputs")';
  }
  if (r.instance !== undefined && (typeof r.instance !== "string" || !SEGMENT.test(r.instance) || r.instance === "." || r.instance === "..")) {
    return 'outputs.instance: one key segment (letters, digits, ".", "_", "-")';
  }
  if (r.keepLocalMinutes !== undefined && (typeof r.keepLocalMinutes !== "number" || !Number.isFinite(r.keepLocalMinutes) || r.keepLocalMinutes < 0)) {
    return "outputs.keepLocalMinutes must be a number of minutes (0 or more)";
  }
  return undefined;
}

/** The settings as stored (well-formed values only), or undefined for the default (local). */
export function normalizeOutputsSettings(raw: unknown): OutputsSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.storage !== "bucket" && r.storage !== "local") return undefined;
  const out: OutputsSettings = { storage: r.storage };
  if (typeof r.bucket === "string" && r.bucket.trim()) out.bucket = r.bucket.trim();
  if (typeof r.prefix === "string") {
    const prefix = r.prefix.replace(/^\/+|\/+$/g, "");
    if (prefix && isValidOutputsPrefix(prefix)) out.prefix = prefix;
  }
  if (typeof r.instance === "string" && SEGMENT.test(r.instance) && r.instance !== "." && r.instance !== "..") out.instance = r.instance;
  if (typeof r.keepLocalMinutes === "number" && Number.isFinite(r.keepLocalMinutes) && r.keepLocalMinutes >= 0) {
    out.keepLocalMinutes = Math.min(Math.floor(r.keepLocalMinutes), MAX_OUTPUTS_KEEP_LOCAL_MINUTES);
  }
  // "bucket" without a bucket cannot work: treated as local (the API refuses it before it is saved)
  if (out.storage === "bucket" && !out.bucket) return { ...out, storage: "local" };
  return out;
}

/** Is the bucket mode on (and usable as configured)? */
export function outputsInBucket(settings: OutputsSettings | undefined): settings is OutputsSettings & { storage: "bucket"; bucket: string } {
  return settings?.storage === "bucket" && !!settings.bucket;
}

/**
 * The object key of an output file, from its path relative to the output directory
 * ("<taskId>/report.pdf"): `<prefix>/<instance>/<relPath>`.
 */
export function outputObjectKey(settings: Pick<OutputsSettings, "prefix">, instance: string, relPath: string): string {
  const prefix = (settings.prefix ?? DEFAULT_OUTPUTS_PREFIX).replace(/^\/+|\/+$/g, "");
  const rel = relPath.split(/[\\/]+/).filter(Boolean).join("/");
  return [prefix, outputsInstanceSegment(instance), rel].filter(Boolean).join("/");
}

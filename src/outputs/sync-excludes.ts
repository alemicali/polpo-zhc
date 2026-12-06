/**
 * Cloud Sync and task outputs on a bucket.
 *
 * Cloud Sync (src/server/routes/sync.ts) copies the project directory to its own R2 target with
 * rclone. When task outputs are kept on a bucket (settings.outputs.storage = "bucket"), the output
 * folder is left out of every push and pull:
 *   - the outputs already live in an object store: copying them again doubles the storage and the
 *     transfer (what is still on disk is moved soon anyway);
 *   - a pull would bring moved outputs back onto the disk this mode is there to keep free.
 * The index of moved files (`<polpoDir>/output-index/`) is NOT excluded: a project restored from a
 * sync still knows where its outputs are.
 */
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { normalizeOutputsSettings, outputsInBucket } from "@polpo-ai/core";

/** The rclone --exclude patterns (relative to workDir) Cloud Sync adds for the outputs mode. */
export function outputsSyncExcludes(polpoDir: string, workDir: string): string[] {
  let raw: unknown;
  try {
    raw = (JSON.parse(readFileSync(join(polpoDir, "polpo.json"), "utf8")) as { settings?: { outputs?: unknown } })?.settings?.outputs;
  } catch {
    return [];
  }
  if (!outputsInBucket(normalizeOutputsSettings(raw))) return [];
  const rel = relative(workDir, join(polpoDir, "output"));
  if (!rel || rel.startsWith("..")) return []; // the output folder is not inside what is synced
  return [`${rel.split(sep).join("/")}/**`];
}

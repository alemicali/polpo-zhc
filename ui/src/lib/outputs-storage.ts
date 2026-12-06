/** Settings → Outputs: the form of settings.outputs and back. */
import type { OutputsSettings } from "@polpo-ai/react";

export interface OutputsForm {
  enabled: boolean;
  bucket: string;
  prefix: string;
  instance: string;
  keepLocalMinutes: string;
}

export function outputsFormFrom(s: OutputsSettings | undefined): OutputsForm {
  return {
    enabled: s?.storage === "bucket",
    bucket: s?.bucket ?? "",
    prefix: s?.prefix ?? "",
    instance: s?.instance ?? "",
    keepLocalMinutes: s?.keepLocalMinutes !== undefined ? String(s.keepLocalMinutes) : "",
  };
}

/** The PATCH value: null when off and nothing else is set (back to the default). */
export function outputsPatchFrom(f: OutputsForm): OutputsSettings | null {
  const minutes = f.keepLocalMinutes.trim() === "" ? undefined : Number(f.keepLocalMinutes);
  const out: OutputsSettings = {
    storage: f.enabled ? "bucket" : "local",
    ...(f.bucket ? { bucket: f.bucket } : {}),
    ...(f.prefix.trim() ? { prefix: f.prefix.trim() } : {}),
    ...(f.instance.trim() ? { instance: f.instance.trim() } : {}),
    ...(minutes !== undefined && Number.isFinite(minutes) && minutes >= 0 ? { keepLocalMinutes: Math.floor(minutes) } : {}),
  };
  if (!f.enabled && Object.keys(out).length === 1) return null;
  return out;
}

export function formatOutputBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** "Moved to the bucket · from the agent" — a task's effective outputs storage and the level that decided. */
export function outputStorageEffectiveText(e: { storage: "bucket" | "local"; source: string; problem?: string }): string {
  const where = e.storage === "bucket" ? "moved to the bucket when it finishes" : "kept on this server";
  return `${where} · from the ${e.source}${e.problem ? ` (${e.problem})` : ""}`;
}

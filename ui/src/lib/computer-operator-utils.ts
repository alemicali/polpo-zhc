/**
 * Helpers the operator panel's tabs share (computer-operator-*.tsx): whether an agent is working
 * on the computer, Italian relative times, file sizes, error messages.
 */
import { formatBytes, type ComputerDetail } from "@/lib/computers-api";

/** An agent works on it now: a live harness session or a running task run. */
export function agentWorking(c: Pick<ComputerDetail, "sessions" | "runs">): boolean {
  return c.sessions.some((s) => s.live) || c.runs.some((r) => r.status === "running");
}

/** "adesso", "5 min fa", "3 h fa", "2 g fa". */
export function relativeIt(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  const minutes = Math.max(0, Math.round((now - t) / 60_000));
  if (minutes < 1) return "adesso";
  if (minutes < 60) return `${minutes} min fa`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h fa`;
  return `${Math.round(minutes / (24 * 60))} g fa`;
}

/** "512 B", "14 KB", "230 MB", "1.4 GB". */
export function humanSize(bytes: number | undefined): string {
  if (bytes === undefined || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  return formatBytes(bytes);
}

/** The message of an error (a ComputerRequestError, a thrown value). */
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

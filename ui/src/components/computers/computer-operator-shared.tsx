/**
 * Small pieces the operator panel's tabs share: whether an agent is working on the computer,
 * Italian relative times, file sizes, the notice and error lines.
 */
import type { ReactNode } from "react";
import { formatBytes, type ComputerDetail } from "@/lib/computers-api";
import { cn } from "@/lib/utils";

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

export function Notice({ tone = "warning", children, className, testId }: { tone?: "warning" | "info" | "destructive"; children: ReactNode; className?: string; testId?: string }) {
  return (
    <div
      className={cn(
        "rounded-control border p-3 text-xs",
        tone === "warning" && "border-warning/30 bg-warning/5 text-warning",
        tone === "info" && "border-info/30 bg-info/5 text-info",
        tone === "destructive" && "border-destructive/30 bg-destructive/5 text-destructive",
        className,
      )}
      role={tone === "destructive" ? "alert" : "status"}
      data-testid={testId}
    >
      {children}
    </div>
  );
}

export function ErrorLine({ error, testId }: { error: string | null | undefined; testId?: string }) {
  if (!error) return null;
  return <p className="break-words text-xs text-destructive" role="alert" data-testid={testId}>{error}</p>;
}

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

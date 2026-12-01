/**
 * Small pieces the operator panel's tabs share: whether an agent is working on the computer,
 * Italian relative times, file sizes, the notice and error lines.
 */
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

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

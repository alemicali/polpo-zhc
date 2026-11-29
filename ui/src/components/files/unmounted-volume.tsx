import { CloudOff, RotateCw, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Shown in Files in place of the listing when a bucket volume cannot be browsed here: "Browse in
 * Files" is off, or it is browsed directly (not mounted on this server) and that failed too. What it
 * means, the error, and the way to its settings.
 */
export function UnmountedVolumeNotice({
  name,
  state,
  error,
  directError,
  reason,
  onRetry,
  onOpenSettings,
}: {
  name: string;
  /** The mount state from the storage status (GET /storage), when known. */
  state?: "unmounted" | "mounting" | "mounted" | "error" | "direct";
  /** The mount error from the storage status, when known. */
  error?: string;
  /** Browsed directly (no mount) and listing it failed: the error. */
  directError?: string;
  /** Why it is not mounted here (e.g. this server cannot mount). */
  reason?: string;
  onRetry?: () => void;
  onOpenSettings?: () => void;
}) {
  if (directError) {
    return (
      <div role="status" className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center text-muted-foreground">
        <CloudOff className="h-8 w-8 opacity-40" />
        <div className="max-w-md space-y-1.5">
          <p className="text-sm font-medium text-foreground">{name} could not be browsed</p>
          <p className="text-sm">
            It is not mounted on this server{reason ? ` (${reason.replace(/^This server cannot mount buckets: /, "")})` : ""}, so Files reads it directly from the
            bucket, and that failed. Check the bucket, its keys and its endpoint in its storage settings.
          </p>
          <p className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-left font-mono text-xs break-words text-destructive">
            {directError}
          </p>
        </div>
        <div className="flex gap-2">
          {onRetry && (
            <Button variant="outline" size="sm" className="gap-1.5" onClick={onRetry}>
              <RotateCw className="h-3.5 w-3.5" />
              Retry
            </Button>
          )}
          {onOpenSettings && (
            <Button variant="outline" size="sm" className="gap-1.5" onClick={onOpenSettings}>
              <Settings2 className="h-3.5 w-3.5" />
              Open storage settings
            </Button>
          )}
        </div>
      </div>
    );
  }
  const hint = state === "mounting"
    ? "It is being mounted now: its files will show here in a moment."
    : error
      ? "Mounting it failed. Check the bucket, its keys and the driver in its storage settings, then save to try again."
      : "Its files are shown here only with “Browse in Files” on: open its storage settings and turn it on.";
  return (
    <div role="status" className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center text-muted-foreground">
      <CloudOff className="h-8 w-8 opacity-40" />
      <div className="max-w-md space-y-1.5">
        <p className="text-sm font-medium text-foreground">{name} is not browsed on this server</p>
        <p className="text-sm">{hint}</p>
        {error && (
          <p className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-left font-mono text-xs break-words text-destructive">
            Mount error: {error}
          </p>
        )}
      </div>
      {onOpenSettings && (
        <Button variant="outline" size="sm" className="gap-1.5" onClick={onOpenSettings}>
          <Settings2 className="h-3.5 w-3.5" />
          Open storage settings
        </Button>
      )}
    </div>
  );
}

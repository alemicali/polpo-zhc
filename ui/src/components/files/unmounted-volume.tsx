import { CloudOff, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Shown in Files in place of the listing when a bucket volume is not mounted on this server: what
 * it means, the mount error from the storage status when there is one, and the way to its settings.
 */
export function UnmountedVolumeNotice({
  name,
  state,
  error,
  onOpenSettings,
}: {
  name: string;
  /** The mount state from the storage status (GET /storage), when known. */
  state?: "unmounted" | "mounting" | "mounted" | "error";
  /** The mount error from the storage status, when known. */
  error?: string;
  onOpenSettings?: () => void;
}) {
  const hint = state === "mounting"
    ? "It is being mounted now: its files will show here in a moment."
    : error
      ? "Mounting it failed. Check the bucket, its keys and the driver in its storage settings, then save to try again."
      : "Its files can only be browsed here once it is mounted: open its storage settings and turn on “Browse in Files”.";
  return (
    <div role="status" className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center text-muted-foreground">
      <CloudOff className="h-8 w-8 opacity-40" />
      <div className="max-w-md space-y-1.5">
        <p className="text-sm font-medium text-foreground">{name} is not mounted on this server</p>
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

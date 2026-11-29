/**
 * A computer image's builds: for a published version (production by default), one row per
 * provider — Daytona v2 (an image), Daytona v0 (a snapshot), E2B (a template) — with its status,
 * the provider-side name, when, the error and the last log lines, and Build / Rebuild where this
 * instance can build. Live through computer-image:changed (the page's hook refetches).
 */
import { useState } from "react";
import { toast } from "sonner";
import { ChevronDown, ChevronRight, Hammer, Loader2 } from "lucide-react";
import type { ComputerImage, ComputerImageTarget, ComputerImageTargetInfo } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { BUILD_STATUS_LABELS, TARGET_LABELS, buildTone } from "@/lib/computer-images";
import { versionAuthor } from "@/lib/skill-versions";
import { cn } from "@/lib/utils";

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

export function ComputerImageBuildsPanel({ image, targets, onBuild }: {
  image: ComputerImage;
  targets: ComputerImageTargetInfo[];
  onBuild: (target: ComputerImageTarget, o: { version: string; force?: boolean }) => Promise<unknown>;
}) {
  const production = image.state.production?.semver;
  const [version, setVersion] = useState<string | undefined>(undefined);
  const shown = version ?? production;
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  if (!image.versions.length || !shown) {
    return <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">Publish a version first: builds are of published versions.</p>;
  }
  const build = async (target: ComputerImageTarget, force: boolean) => {
    setBusy(target);
    try {
      await onBuild(target, { version: shown, ...(force ? { force: true } : {}) });
      toast.success(`Building ${image.id} ${shown} on ${TARGET_LABELS[target]}: it takes a few minutes`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "The build could not start");
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="space-y-3" data-testid="image-builds">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium">Version</span>
        <select className="h-8 rounded-md border bg-transparent px-2 font-mono text-xs" value={shown} onChange={(e) => setVersion(e.target.value)} aria-label="Version to build">
          {image.versions.map((v) => <option key={v.semver} value={v.semver}>{v.semver}{v.semver === production ? " (production)" : ""}</option>)}
        </select>
        <span className="text-caption text-muted-foreground">The same name on every provider; a computer uses the build on its own provider.</span>
      </div>
      <ul className="divide-y divide-border/40 rounded-lg border border-border/40 bg-card/80">
        {targets.map((t) => {
          const b = image.builds.find((x) => x.version === shown && x.target === t.target);
          const status = b?.status ?? "none";
          const running = status === "queued" || status === "building";
          const key = `${shown}:${t.target}`;
          return (
            <li key={t.target} className="px-4 py-3" data-target={t.target} data-status={status}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-sm font-medium">{t.label}</span>
                <span className="text-caption text-muted-foreground">{t.field}</span>
                <Badge variant="outline" className={cn("text-micro", buildTone(status))} data-testid="build-status">
                  {running && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}{BUILD_STATUS_LABELS[status]}
                </Badge>
                <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">
                  {b ? `${b.providerName} · ${when(b.finishedAt ?? b.startedAt ?? b.queuedAt)} · ${versionAuthor(b.by)}${b.durationMs !== undefined ? ` · ${Math.round(b.durationMs / 1000)} s` : ""}` : ""}
                  {!t.available && t.reason ? t.reason : ""}
                </span>
                {t.available && !running && (
                  <Button size="sm" variant={status === "ready" ? "outline" : "default"} className="h-7" disabled={busy !== null}
                    onClick={() => void build(t.target, status === "ready")} aria-label={`${status === "ready" ? "Rebuild" : "Build"} ${shown} on ${t.label}`}>
                    {busy === t.target ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Hammer className="h-3.5 w-3.5" />} {status === "ready" ? "Rebuild" : "Build"}
                  </Button>
                )}
              </div>
              {b?.error && <p className="mt-1 text-caption text-destructive">{b.error}</p>}
              {b && b.log.length > 0 && (
                <div className="mt-2">
                  <button type="button" className="flex items-center gap-1 text-caption text-muted-foreground hover:text-foreground" aria-expanded={open === key} onClick={() => setOpen(open === key ? null : key)}>
                    {open === key ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />} Log ({b.log.length} lines)
                  </button>
                  {open === key && <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-micro" data-testid="build-log">{b.log.join("\n")}</pre>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

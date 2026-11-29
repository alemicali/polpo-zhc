/**
 * A computer image's lifecycle, modelled on the skill versions panel: the draft (its changes against
 * production, the diff, publish, discard), production (rollback), the versions (compare two, roll
 * back to one, restore one into the draft) and the history.
 */
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, ArchiveRestore, History, Loader2, Rocket, RotateCcw, Trash2, Upload } from "lucide-react";
import type { ComputerImage, ComputerImageBump, ComputerImageDiff, UseComputerImageReturn } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SegmentedControl, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { ComputerImageDiffView } from "@/components/computer-images/image-diff-view";
import { bumpVersion, isSemver } from "@/lib/agent-versions";
import { versionAuthor } from "@/lib/skill-versions";
import { cn } from "@/lib/utils";

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

const errorText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

const EVENT_LABEL: Record<string, string> = { created: "Created", publish: "Published", rollback: "Rollback", restore: "Restored into draft", discard: "Draft discarded" };

export function PublishImageDialog({ open, onOpenChange, latest, suggested, onPublish }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  latest?: string;
  suggested: ComputerImageBump;
  onPublish: (req: { bump?: ComputerImageBump; version?: string; note?: string }) => Promise<void>;
}) {
  const [bump, setBump] = useState<ComputerImageBump>(suggested);
  const [custom, setCustom] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (open) { setBump(suggested); setCustom(""); setNote(""); setError(null); } }, [open, suggested]);
  const base = latest && isSemver(latest) ? latest : undefined;
  const next = custom.trim() || (base ? bumpVersion(base, bump) : "1.0.0");
  const invalid = !!custom.trim() && !isSemver(custom.trim());
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onPublish({ ...(custom.trim() ? { version: custom.trim() } : base ? { bump } : {}), ...(note.trim() ? { note: note.trim() } : {}) });
      onOpenChange(false);
    } catch (e) {
      setError(errorText(e, "The publish failed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-testid="publish-image-dialog">
        <DialogHeader>
          <DialogTitle>Publish version {next}</DialogTitle>
          <DialogDescription>
            The draft becomes version {next} (immutable) and goes to production: computers that follow the latest version get it on their next
            new machine. Build it on your computers' provider next.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {base && (
            <div className="flex flex-wrap items-center gap-3">
              <SegmentedControl value={bump} onValueChange={(b) => { setBump(b); setCustom(""); }} size="sm" aria-label="Version bump">
                {(["patch", "minor", "major"] as const).map((b) => (
                  <ToggleGroupItem key={b} value={b} aria-label={`${b} (${bumpVersion(base, b)})`}>
                    {b}{b === suggested ? " · suggested" : ""}
                  </ToggleGroupItem>
                ))}
              </SegmentedControl>
              <Input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder={`or a version, e.g. ${bumpVersion(base, "major")}`}
                className="h-8 w-48 font-mono text-xs" aria-label="Explicit version" aria-invalid={invalid} />
            </div>
          )}
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Release note: what changed and why" rows={2} aria-label="Release note" />
          {error && <p className="text-caption text-destructive" role="alert">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
          <Button onClick={() => void submit()} disabled={busy || invalid} data-testid="publish-confirm">
            {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Upload className="mr-1 h-3.5 w-3.5" />} Publish
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type Confirm = { kind: "rollback"; to?: string; label: string; forward?: boolean } | { kind: "restore"; version: string } | { kind: "discard" };

export function ComputerImageVersionsPanel({ image, actions, onPublish }: {
  image: ComputerImage;
  actions: Pick<UseComputerImageReturn, "diff" | "rollback" | "restore" | "discardDraft">;
  onPublish: () => void;
}) {
  const { state, versions, events } = image;
  const production = state.production?.semver;
  const [selected, setSelected] = useState<string[]>([]);
  const [pairDiff, setPairDiff] = useState<{ key: string; diff?: ComputerImageDiff; error?: string } | null>(null);
  const [draftDiff, setDraftDiff] = useState<{ key: string; diff?: ComputerImageDiff; error?: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const order = useMemo(() => new Map(versions.map((v, i) => [v.semver, i])), [versions]);
  const { diff: loadDiff } = actions;

  // production → draft
  const draftKey = state.hasChanges && production ? `${production}:${state.draft.updatedAt}` : "";
  useEffect(() => {
    if (!draftKey) return;
    let cancelled = false;
    loadDiff("production", "draft")
      .then((d) => { if (!cancelled) setDraftDiff({ key: draftKey, diff: d }); })
      .catch((err: unknown) => { if (!cancelled) setDraftDiff({ key: draftKey, error: errorText(err, "Could not compare the draft") }); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  // two selected versions, older first
  const pair = selected.length === 2 ? [...selected].sort((a, b) => (order.get(b) ?? 0) - (order.get(a) ?? 0)) as [string, string] : null;
  const pairKey = pair ? pair.join("→") : "";
  useEffect(() => {
    if (!pair) return;
    let cancelled = false;
    loadDiff(pair[0], pair[1])
      .then((d) => { if (!cancelled) setPairDiff({ key: pairKey, diff: d }); })
      .catch((err: unknown) => { if (!cancelled) setPairDiff({ key: pairKey, error: errorText(err, "Could not compare the versions") }); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairKey]);

  const toggle = (v: string, on: boolean) => setSelected((prev) => (on ? [...prev.filter((x) => x !== v), v].slice(-2) : prev.filter((x) => x !== v)));
  const ask = (c: Confirm) => { setConfirmError(null); setConfirm(c); };

  const run = async () => {
    if (!confirm) return;
    setBusy(true);
    setConfirmError(null);
    try {
      if (confirm.kind === "rollback") {
        const to = await actions.rollback(confirm.to ? { to: confirm.to } : {});
        toast.success(`Production ${production ?? "?"} → ${to.semver}`);
      } else if (confirm.kind === "restore") {
        await actions.restore(confirm.version);
        toast.success(`${confirm.version} restored into the draft: publish it to put it in production`);
        setSelected([]);
      } else {
        await actions.discardDraft();
        toast.success("Draft discarded: it is production's recipe again");
      }
      setConfirm(null);
    } catch (e) {
      setConfirmError(errorText(e, "The action failed"));
    } finally {
      setBusy(false);
    }
  };

  const previous = [...events].reverse().find((e) => (e.action === "publish" || e.action === "rollback") && e.to === production && e.from && e.from !== production);
  const shownPair = pairDiff?.key === pairKey ? pairDiff : null;
  const shownDraft = draftKey && draftDiff?.key === draftKey ? draftDiff : null;

  return (
    <div className="space-y-4" data-testid="image-versions">
      <section aria-label="Draft" className="rounded-lg border border-border/40 bg-card/80" data-testid="image-draft">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium">Draft</span>
              {state.hasChanges
                ? <Badge variant="outline" className="text-micro text-warning border-warning/30 bg-warning/10">Draft has changes</Badge>
                : <span className="text-caption text-muted-foreground">· no changes</span>}
            </div>
            <p className="text-caption text-muted-foreground">
              {state.hasChanges
                ? <>{state.summary ?? "Not published yet"} · by {versionAuthor(state.draft.updatedBy)} · {when(state.draft.updatedAt)}
                    {state.draft.restoredFrom ? ` · restored from ${state.draft.restoredFrom}` : ""}
                    {state.nextVersion ? ` · next ${state.nextVersion}${state.suggestedBump ? ` (${state.suggestedBump})` : ""}` : ""}</>
                : "Changes to the recipe stay in the draft until you publish them. Computers use published versions."}
            </p>
          </div>
          {state.hasChanges && (
            <div className="flex shrink-0 items-center gap-2">
              {production && (
                <Button variant="ghost" size="sm" onClick={() => ask({ kind: "discard" })} aria-label="Discard the draft">
                  <Trash2 className="mr-1 h-3.5 w-3.5" /> Discard
                </Button>
              )}
              <Button size="sm" onClick={onPublish} data-testid="versions-publish"><Upload className="mr-1 h-3.5 w-3.5" /> Publish…</Button>
            </div>
          )}
        </header>
        {state.stale && (
          <p className="flex items-center gap-2 border-t border-warning/30 bg-warning/10 px-4 py-2 text-caption text-warning" role="alert">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> Production was rolled back after this draft started: check the diff before publishing.
          </p>
        )}
        {state.hasChanges && production && (
          <div className="border-t border-border/40 p-3">
            {shownDraft?.diff ? <ComputerImageDiffView diff={shownDraft.diff} />
              : shownDraft?.error ? <p className="text-caption text-destructive">{shownDraft.error}</p>
              : <div className="flex justify-center py-4"><Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /></div>}
          </div>
        )}
      </section>

      <section aria-label="Production" className="rounded-lg border border-border/40 bg-card/80" data-testid="image-production">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <Rocket className="h-3.5 w-3.5 text-muted-foreground" />
          <span className="text-xs font-medium">Production</span>
          <Badge variant="outline" className="font-mono text-micro text-success border-success/30" data-testid="image-production-version">{production ?? "—"}</Badge>
          <span className="min-w-0 flex-1 text-caption text-muted-foreground">
            Computers that follow the latest version get it on their next new machine.
            {state.production ? ` Published ${when(state.production.createdAt)} by ${versionAuthor(state.production.author)}` : ""}
            {state.production?.note ? ` · “${state.production.note}”` : ""}
          </span>
          <Button variant="outline" size="sm" disabled={!production || versions.length < 2} data-testid="image-rollback"
            onClick={() => ask({ kind: "rollback", ...(previous?.from ? { to: previous.from } : {}), label: previous?.from ?? "the previous version" })}>
            <RotateCcw className="mr-1 h-3.5 w-3.5" /> Rollback{previous?.from ? ` to ${previous.from}` : ""}
          </Button>
        </header>
      </section>

      <section aria-label="Versions" className="rounded-lg border border-border/40 bg-card/80">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/40 px-4 py-2">
          <History className="h-3.5 w-3.5 text-muted-foreground" />
          <span className="text-xs font-medium">{versions.length} version{versions.length === 1 ? "" : "s"}</span>
          <span className="min-w-0 flex-1 text-caption text-muted-foreground">{pair ? `Comparing ${pair[0]} and ${pair[1]}` : "Select two versions to compare them"}</span>
        </header>
        {versions.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">No versions yet: publishing the draft records one</p>
        ) : (
          <ul aria-label="Image versions">
            {versions.map((v) => {
              const isProd = v.semver === production;
              const checked = selected.includes(v.semver);
              const older = production ? (order.get(v.semver) ?? 0) > (order.get(production) ?? 0) : false;
              return (
                <li key={v.version} data-testid="image-version-row" data-version={v.semver}
                  className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/40 px-4 py-2 last:border-b-0", checked && "bg-primary/5")}>
                  <Checkbox checked={checked} onCheckedChange={(on) => toggle(v.semver, on === true)} aria-label={`Select version ${v.semver} to compare`} />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-medium">{v.semver}</span>
                      {isProd && <Badge variant="outline" className="text-micro text-success border-success/30">Production</Badge>}
                      {v.restoredFrom && <Badge variant="secondary" className="text-micro">Restore of {v.restoredFrom}</Badge>}
                    </div>
                    <span className="truncate text-caption text-muted-foreground">
                      {when(v.createdAt)} · {versionAuthor(v.author)} · apt {v.counts.apt} · pip {v.counts.pip} · npm {v.counts.npm} · steps {v.counts.rootSteps + v.counts.userSteps} · base {v.base}
                      {v.note ? ` · “${v.note}”` : ""}
                    </span>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <Button variant="ghost" size="sm" className="h-7" onClick={() => ask({ kind: "restore", version: v.semver })} aria-label={`Restore version ${v.semver} into the draft`}>
                      <ArchiveRestore className="mr-1 h-3.5 w-3.5" /> Restore into draft
                    </Button>
                    {!isProd && (
                      <Button variant="outline" size="sm" className="h-7" onClick={() => ask({ kind: "rollback", to: v.semver, label: v.semver, forward: !older })} aria-label={`Put version ${v.semver} in production`}>
                        <RotateCcw className="mr-1 h-3.5 w-3.5" /> {older ? "Rollback" : "Use in production"}
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {pair && (shownPair?.diff ? <ComputerImageDiffView diff={shownPair.diff} />
        : shownPair?.error ? <p className="rounded-lg border border-border/40 bg-card/80 p-6 text-center text-sm text-destructive">{shownPair.error}</p>
        : <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>)}

      {events.length > 0 && (
        <section aria-label="History" className="rounded-lg border border-border/40 bg-card/80" data-testid="image-history">
          <header className="flex items-center gap-2 border-b border-border/40 px-4 py-2">
            <History className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="text-xs font-medium">History</span>
          </header>
          <ul>
            {[...events].reverse().map((e) => (
              <li key={e.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/40 px-4 py-2 last:border-b-0" data-action={e.action}>
                <Badge variant="outline" className={cn("text-micro",
                  e.action === "rollback" ? "text-warning border-warning/30 bg-warning/10"
                    : e.action === "publish" ? "text-success border-success/30 bg-success/10"
                    : e.action === "discard" ? "text-destructive border-destructive/30 bg-destructive/10"
                    : "text-muted-foreground")}>
                  {EVENT_LABEL[e.action] ?? e.action}
                </Badge>
                {(e.from || e.to) && <span className="font-mono text-xs">{e.from ? `${e.from} → ` : ""}{e.to ?? ""}</span>}
                <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{when(e.at)} · {versionAuthor(e.actor)}{e.note ? ` · “${e.note}”` : ""}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => { if (!open) setConfirm(null); }}
        title={confirm?.kind === "rollback" ? (confirm.forward ? `Put ${confirm.label} in production?` : `Roll production back to ${confirm.label}?`)
          : confirm?.kind === "restore" ? `Restore ${confirm.version} into the draft?` : "Discard the draft?"}
        description={(
          <>
            {confirm?.kind === "rollback"
              ? <>Production {confirm.forward ? "moves" : "goes back"} from {production ?? "—"} to {confirm.label}. Computers that follow the latest version get it on their next new machine (running machines keep theirs).</>
              : confirm?.kind === "restore"
                ? <>The draft's recipe becomes that of {confirm.version}. Production does not change: publish the draft to make it a new version.{state.hasChanges && <span className="mt-2 block">The draft's unpublished changes are replaced.</span>}</>
                : <>The unpublished changes are thrown away: the recipe goes back to production's ({production ?? "—"}).</>}
            {confirmError && <span className="mt-2 block text-destructive">{confirmError}</span>}
          </>
        )}
        confirmLabel={confirm?.kind === "rollback" ? (confirm.forward ? "Put in production" : "Roll back") : confirm?.kind === "restore" ? "Restore" : "Discard"}
        destructive={confirm?.kind === "discard"}
        loading={busy}
        onConfirm={() => void run()}
      />
    </div>
  );
}

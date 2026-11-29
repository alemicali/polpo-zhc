/**
 * Computers → Images (/computers/images): the registry of ready-made, versioned machine images a
 * computer can be created from, so agents do not reinstall the same tools on every new machine.
 * Each image: what it is for, production, draft changes, and production's build per provider
 * (Daytona v2, Daytona v0, E2B); a row opens its page (/computers/images/:id). Live through
 * computer-image:changed (useComputerImages).
 */
import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { Layers, Loader2, Monitor, Plus } from "lucide-react";
import { useComputerImages } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { PageHeader } from "@/components/shared/page-header";
import { BUILD_STATUS_LABELS, IMAGE_ID_PATTERN, RUNNER_BASE_NOTE, TARGET_LABELS, buildTone } from "@/lib/computer-images";
import { cn } from "@/lib/utils";
import { PageScroll } from "@/components/layout/page-scroll";

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium">{label}</span>
      {children}
      {error ? <span className="block text-xs text-destructive">{error}</span> : hint ? <span className="block text-xs text-muted-foreground">{hint}</span> : null}
    </label>
  );
}

function NewImageDialog({ open, onOpenChange, existing, onCreate }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existing: string[];
  onCreate: (input: { id: string; name: string; description: string }) => Promise<void>;
}) {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const errors = {
    ...(!IMAGE_ID_PATTERN.test(id) ? { id: "Lowercase letters, digits and -, up to 32 (e.g. python-data)" } : existing.includes(id) ? { id: "An image with this id exists" } : {}),
    ...(!name.trim() ? { name: "A name" } : {}),
    ...(!description.trim() ? { description: "Say what the image is for" } : {}),
  } as Record<string, string>;
  const visible = show ? errors : {};
  const submit = async () => {
    if (Object.keys(errors).length) { setShow(true); return; }
    setBusy(true);
    try {
      await onCreate({ id, name: name.trim(), description: description.trim() });
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not create the image");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New computer image</DialogTitle>
          <DialogDescription>{RUNNER_BASE_NOTE} Add its packages and steps on the next page, then publish and build it.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <form className="space-y-4" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            <Field label="Id" hint="Lowercase letters, digits and -" error={visible.id}>
              <Input value={id} onChange={(e) => setId(e.target.value.toLowerCase())} placeholder="python-data" aria-label="Image id" aria-invalid={!!visible.id} />
            </Field>
            <Field label="Name" error={visible.name}>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Python data" aria-label="Image name" aria-invalid={!!visible.name} />
            </Field>
            <Field label="What it is for" error={visible.description}>
              <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Data analysis: pandas and DuckDB preinstalled" aria-label="What the image is for" aria-invalid={!!visible.description} />
            </Field>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="submit" disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} Create</Button>
            </DialogFooter>
          </form>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

export function ComputerImagesPage() {
  const { images, targets, isLoading, error, refetch, createImage } = useComputerImages();
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  return (
    <PageScroll className="mx-auto max-w-6xl gap-4 p-4 pb-bottom-nav sm:p-6 lg:pb-6">
      <PageHeader
        title="Computer images"
        icon={Layers}
        description="Ready-made, versioned machine images: what agents need is already installed on every new machine, on every provider."
        actions={<>
          <Button variant="outline" asChild><Link to="/computers"><Monitor className="h-4 w-4" /> <span className="hidden sm:inline">Computers</span></Link></Button>
          <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" /> New image</Button>
        </>}
      />
      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">
          {error.message}
          <Button size="sm" variant="outline" className="ml-auto h-7" onClick={() => void refetch()}>Retry</Button>
        </div>
      )}
      {targets.some((t) => !t.available) && (
        <p className="text-caption text-muted-foreground" data-testid="image-targets">
          Builds on this instance: {targets.map((t) => `${t.label} ${t.available ? "available" : `not available (${t.reason ?? "no key"})`}`).join(" · ")}
        </p>
      )}
      {isLoading ? (
        <p className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading images…</p>
      ) : images.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed p-6 text-center">
          <p className="font-medium">No computer images yet</p>
          <p className="text-sm text-muted-foreground">Make one with the tools your agents install every time: they are there on every new machine.</p>
          <Button size="sm" onClick={() => setCreating(true)}><Plus className="h-4 w-4" /> New image</Button>
        </div>
      ) : (
        <ul className="divide-y divide-border/40 rounded-lg border border-border/40 bg-card/80" aria-label="Computer images">
          {images.map((i) => (
            <li key={i.id} data-image={i.id}>
              <button type="button" className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left hover:bg-accent/40" onClick={() => navigate(`/computers/images/${encodeURIComponent(i.id)}`)}>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{i.name}</span>
                    <span className="font-mono text-caption text-muted-foreground">{i.id}</span>
                    <Badge variant="outline" className={cn("font-mono text-micro", i.production ? "text-success border-success/30" : "text-muted-foreground")}>{i.production ?? "not published"}</Badge>
                    {i.hasChanges && i.production && <Badge variant="outline" className="text-micro text-warning border-warning/30 bg-warning/10">Draft has changes</Badge>}
                  </span>
                  <span className="truncate text-caption text-muted-foreground">{i.description}</span>
                </span>
                {i.production && (
                  <span className="flex flex-wrap gap-1">
                    {targets.filter((t) => t.available || i.builds[t.target]).map((t) => (
                      <Badge key={t.target} variant="outline" className={cn("text-micro", buildTone(i.builds[t.target] ?? "none"))} data-build={t.target}>
                        {TARGET_LABELS[t.target]} · {BUILD_STATUS_LABELS[i.builds[t.target] ?? "none"]}
                      </Badge>
                    ))}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
      {creating && (
        <NewImageDialog open onOpenChange={setCreating} existing={images.map((i) => i.id)}
          onCreate={async (input) => {
            await createImage(input);
            toast.success(`Created ${input.name}: add its packages, then publish it`);
            navigate(`/computers/images/${encodeURIComponent(input.id)}`);
          }} />
      )}
    </PageScroll>
  );
}

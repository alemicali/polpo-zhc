/**
 * A computer image's page (/computers/images/:id): what it is for and production; tabs for its
 * recipe (the draft: packages and steps, each with why), its versions (draft diff, publish,
 * rollback, compare two, restore, history — like a skill's) and its builds per provider (status,
 * provider-side name, log, Build). Delete is refused while a computer uses it. Live through
 * computer-image:changed (useComputerImage).
 */
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import { ArrowLeft, Layers, Loader2, Trash2 } from "lucide-react";
import { useComputerImage, useComputerImages } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { PageHeader } from "@/components/shared/page-header";
import { ComputerImageRecipeEditor } from "@/components/computer-images/image-recipe-editor";
import { ComputerImageVersionsPanel, PublishImageDialog } from "@/components/computer-images/image-versions-panel";
import { ComputerImageBuildsPanel } from "@/components/computer-images/image-builds-panel";
import { PageScroll } from "@/components/layout/page-scroll";

export function ComputerImageDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const img = useComputerImage(id);
  const { targets, deleteImage } = useComputerImages();
  const [tab, setTab] = useState("recipe");
  const [publishOpen, setPublishOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const image = img.image;

  if (img.isLoading) return <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading the image…</p>;
  if (!image) {
    return (
      <div className="mx-auto max-w-3xl space-y-3 p-6">
        <p className="text-sm text-destructive" role="alert">{img.error?.message ?? `There is no computer image "${id}"`}</p>
        <Button variant="outline" asChild><Link to="/computers/images"><ArrowLeft className="h-4 w-4" /> All images</Link></Button>
      </div>
    );
  }
  const production = image.state.production?.semver;

  return (
    <PageScroll className="mx-auto max-w-5xl gap-4 p-4 pb-bottom-nav sm:p-6 lg:pb-6" data-testid="computer-image-page">
      <PageHeader
        title={image.draft.name}
        icon={Layers}
        eyebrow={<Link to="/computers/images" className="hover:underline">Computer images</Link>}
        description={image.draft.description}
        actions={<>
          <Badge variant="outline" className="font-mono text-micro text-success border-success/30" data-testid="image-header-production">{production ? `Production ${production}` : "Not published"}</Badge>
          <Button variant="outline" size="sm" onClick={() => setDeleting(true)} aria-label="Delete the image"><Trash2 className="h-4 w-4" /></Button>
        </>}
      />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="recipe">Recipe{image.state.hasChanges && production ? " ·" : ""}</TabsTrigger>
          <TabsTrigger value="versions">Versions ({image.versions.length})</TabsTrigger>
          <TabsTrigger value="builds">Builds</TabsTrigger>
        </TabsList>
        <TabsContent value="recipe" className="pt-3">
          <ComputerImageRecipeEditor draft={image.draft} hasChanges={image.state.hasChanges}
            onSave={async (spec) => {
              try {
                await img.saveDraft(spec);
                toast.success("Draft saved: publish it to make a version");
              } catch (e) {
                toast.error(e instanceof Error ? e.message : "Could not save the draft");
              }
            }}
            onPublish={() => setPublishOpen(true)} />
        </TabsContent>
        <TabsContent value="versions" className="pt-3">
          <ComputerImageVersionsPanel image={image} actions={img} onPublish={() => setPublishOpen(true)} />
        </TabsContent>
        <TabsContent value="builds" className="pt-3">
          <ComputerImageBuildsPanel image={image} targets={targets} onBuild={(target, o) => img.build(target, o)} />
        </TabsContent>
      </Tabs>

      <PublishImageDialog open={publishOpen} onOpenChange={setPublishOpen} latest={image.state.latest} suggested={image.state.suggestedBump ?? "patch"}
        onPublish={async (req) => {
          const v = await img.publish(req);
          toast.success(`Published ${v.semver}: build it on your computers' provider`);
          setTab("builds");
        }} />

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${image.draft.name}?`}
        description="Its versions and history are deleted. It is refused while a computer uses it. Images already built at the providers stay there."
        confirmLabel="Delete"
        destructive
        loading={busy}
        onConfirm={() => void (async () => {
          setBusy(true);
          try {
            await deleteImage(image.id);
            toast.success(`Deleted ${image.draft.name}`);
            navigate("/computers/images");
          } catch (e) {
            toast.error(e instanceof Error ? e.message : "Could not delete the image");
          } finally {
            setBusy(false);
            setDeleting(false);
          }
        })()}
      />
    </PageScroll>
  );
}

import { Loader2 } from "lucide-react";
import { useSkillGuide } from "@polpo-ai/react";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MessageResponse } from "@/components/ai-elements/message";

/** How to write a skill: the skill-creator guide every agent follows (Anthropic's, adapted for Polpo). */
export function SkillGuideDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { data, isLoading, error } = useSkillGuide(open);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>How to write a skill</DialogTitle>
          <DialogDescription>
            The guide agents follow when they create or rewrite a skill: Anthropic's official skill-creator, adapted for Polpo.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="max-h-[70vh] overflow-y-auto">
          {isLoading && <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>}
          {error && <p className="text-sm text-destructive">{error.message}</p>}
          {data && <MessageResponse className="text-sm">{data.guide}</MessageResponse>}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

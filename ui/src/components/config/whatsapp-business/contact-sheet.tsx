/**
 * A contact's sheet: who they are (window, opt-in / opt-out, marketing preference, blocked, call
 * permission), the operator's actions (opt-in / opt-out, block / unblock, erase), the conversation
 * (WaTranscript) with reply / react / mark read, and the composer. Live over channel:message-status
 * and channel:wabiz-event.
 */
import { MessageSquare } from "lucide-react";
import type { WaBusinessContact } from "@polpo-ai/react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useWaContactModel } from "@/hooks/use-wa-contact";
import { WaContactActions, WaContactBadges, WaContactComposer, WaContactTranscript, WaHandoverSummary } from "./contact-parts";

export interface WaContactSheetProps {
  /** The channel has Direct Send on. */
  directSend?: boolean;
  channel: string;
  contact: WaBusinessContact | null;
  onOpenChange: (open: boolean) => void;
  setOptIn: (waId: string, optIn: boolean, source?: string) => Promise<void>;
  setBlocked: (waId: string, blocked: boolean) => Promise<{ done: string[]; failed: Array<{ user: string; error: string }> }>;
  erase: (waId: string) => Promise<void>;
}

export function WaContactSheet({ channel, contact, onOpenChange, setOptIn, setBlocked, erase, directSend }: WaContactSheetProps) {
  return (
    <Sheet open={!!contact} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-2xl" data-testid="wabiz-contact-sheet">
        {contact && <ContactBody channel={channel} contact={contact} onClose={() => onOpenChange(false)} setOptIn={setOptIn} setBlocked={setBlocked} erase={erase} directSend={directSend} />}
      </SheetContent>
    </Sheet>
  );
}

export function ContactBody({ channel, contact, onClose, setOptIn, setBlocked, erase, directSend }: Omit<WaContactSheetProps, "contact" | "onOpenChange"> & { contact: WaBusinessContact; onClose: () => void }) {
  const m = useWaContactModel(channel, contact, { setOptIn, setBlocked, erase });
  return (
    <>
      <SheetHeader>
        <SheetTitle className="flex items-center gap-2"><MessageSquare className="h-4 w-4" /> {m.c.name ?? m.c.waId}</SheetTitle>
        <SheetDescription asChild>
          <div><WaContactBadges m={m} /></div>
        </SheetDescription>
      </SheetHeader>
      <div className="space-y-4 px-4 pb-4">
        <WaContactActions m={m} onErased={onClose} />
        <WaHandoverSummary m={m} />
        <WaContactTranscript m={m} />
        <div className="border-t pt-3">
          <WaContactComposer m={m} directSend={directSend} />
        </div>
      </div>
    </>
  );
}

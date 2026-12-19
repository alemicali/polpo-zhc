/**
 * The inbox's «New conversation»: the operator types a number (international format, normalised to
 * Meta's wa_id) that may not be in the inbox yet. A number that is already a contact opens its
 * conversation (an opted-out or blocked one too: its composer refuses to write). A new number has no
 * 24-hour window, so only an approved template can go: the composer's own template mode, which asks
 * to confirm the recipient's consent (required for marketing) and records the opt-in before sending.
 * After the send the conversation opens.
 */
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Loader2, MessageSquarePlus } from "lucide-react";
import { toast } from "sonner";
import { useWaConversation, useWaTemplates, type WaBusinessContact } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { WaComposer } from "@/components/config/whatsapp-business/composer";
import { findContactByNumber, isKnownConversation, parseWaNumber } from "@/lib/whatsapp-inbox";

/** Where the opt-in recorded from here says it came from. */
export const NEW_CONVERSATION_OPT_IN_SOURCE = "operator (new conversation)";

export function WaNewConversation({ channel, contacts, initial, setOptIn, onOpen, onBack }: {
  channel: string;
  contacts: WaBusinessContact[];
  /** A number to start with (a deep link to a chat that is not in the inbox). */
  initial?: string;
  setOptIn: (waId: string, optIn: boolean, source?: string) => Promise<void>;
  /** Open the conversation with this contact: after a send, or when the number already is one. */
  onOpen: (waId: string) => void;
  onBack: () => void;
}) {
  const start = initial ? parseWaNumber(initial, { bareWaId: true }) : undefined;
  const [value, setValue] = useState(start?.ok ? start.display : initial ?? "");
  const [touched, setTouched] = useState(!!initial);
  const [target, setTarget] = useState<string | null>(start?.ok ? start.waId : null);
  const parsed = parseWaNumber(value);
  const submit = () => {
    setTouched(true);
    if (!parsed.ok) return;
    const existing = findContactByNumber(contacts, parsed.waId);
    if (existing) {
      toast.info(`${parsed.display} is already in the inbox: its conversation is open`);
      onOpen(existing.waId);
      return;
    }
    setTarget(parsed.waId);
  };
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="wa-new-conversation">
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <Button size="icon" variant="ghost" className="h-8 w-8 lg:hidden" onClick={onBack} aria-label="Back to the conversations"><ArrowLeft className="h-4 w-4" /></Button>
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-pill bg-wa-accent/15 text-wa-accent"><MessageSquarePlus className="h-4 w-4" /></span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">New conversation</p>
          <p className="truncate text-caption text-muted-foreground">Write first to a number: with an approved template</p>
        </div>
        <Button size="sm" variant="ghost" className="hidden h-8 text-xs lg:inline-flex" onClick={onBack}>Cancel</Button>
      </header>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 sm:p-4">
        <form className="space-y-1.5" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <label htmlFor="wa-new-number" className="text-xs font-medium">Phone number</label>
          <div className="flex gap-2">
            <Input id="wa-new-number" type="tel" inputMode="tel" autoComplete="tel" placeholder="+39 333 123 4567" autoFocus={!initial}
              className="h-9 min-w-0 flex-1 font-mono text-small" value={value} aria-invalid={touched && !parsed.ok ? true : undefined} data-testid="wa-new-number"
              onChange={(e) => { setValue(e.target.value); setTarget(null); }} />
            <Button type="submit" size="sm" className="h-9 shrink-0 text-xs" disabled={!value.trim()} data-testid="wa-new-continue">Continue</Button>
          </div>
          <p className="text-caption text-muted-foreground" data-testid="wa-new-number-hint">
            {touched && !parsed.ok
              ? <span className="text-destructive" data-testid="wa-new-number-error">{parsed.error}</span>
              : parsed.ok
                ? <>WhatsApp id <span className="font-mono">{parsed.waId}</span></>
                : "International format, with the country code (+39 for Italy)."}
          </p>
        </form>
        {target && <Compose key={target} channel={channel} waId={target} setOptIn={setOptIn} onOpen={onOpen} />}
      </div>
    </section>
  );
}

/** The number checked with the server (a contact beyond the list opens too), then the template composer. */
function Compose({ channel, waId, setOptIn, onOpen }: { channel: string; waId: string; setOptIn: (waId: string, optIn: boolean, source?: string) => Promise<void>; onOpen: (waId: string) => void }) {
  const { conversation, isLoading, error, sendTemplate } = useWaConversation(channel, waId, 1);
  const { templates } = useWaTemplates(channel);
  // decided once, on the first answer: a send makes the conversation "known" too
  // (adjusted while rendering, not in an effect)
  const [decided, setDecided] = useState<"new" | "known" | null>(null);
  if (decided === null && !isLoading && conversation) setDecided(isKnownConversation(conversation) ? "known" : "new");
  const state = decided ?? "checking";
  const open = useRef(onOpen);
  useEffect(() => { open.current = onOpen; }, [onOpen]);
  // a known number: say so once and open its conversation
  const announced = useRef(false);
  useEffect(() => {
    if (decided !== "known" || !conversation || announced.current) return;
    announced.current = true;
    const c = conversation.contact;
    toast.info(`+${waId} is already a contact${c.blocked ? " (blocked)" : c.optOut ? " (opted out: nothing can be sent)" : ""}: its conversation is open`);
    open.current(waId);
  }, [decided, conversation, waId]);
  if (error && !conversation) return <p className="text-caption text-destructive">{error.message}</p>;
  if (state !== "new") {
    return <p className="flex items-center gap-2 text-caption text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {state === "known" ? "Opening the conversation…" : "Checking the number…"}</p>;
  }
  return (
    <div className="space-y-3" data-testid="wa-new-compose">
      <p className="rounded-md border border-info/30 bg-info/10 px-3 py-2 text-caption text-info">
        +{waId} has not written to the number: until they do, only an approved template can be sent (Meta charges it). When they answer, the 24-hour window opens.
      </p>
      <WaComposer windowOpen={false} templates={templates} sendTemplate={sendTemplate}
        send={() => Promise.reject(new Error("Only a template can start a conversation"))}
        recordOptIn={() => setOptIn(waId, true, NEW_CONVERSATION_OPT_IN_SOURCE)}
        onTemplateSent={() => open.current(waId)} />
    </div>
  );
}

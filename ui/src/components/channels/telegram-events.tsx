/**
 * What people sent on a Telegram channel besides text and files, live: places, contact cards,
 * polls, dice, stickers, edits, reactions, votes (channel:telegram-event, GET /telegram/events).
 */
import { useState } from "react";
import { useTelegram, type TelegramEvent } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";

const KIND_LABEL: Record<string, string> = {
  location: "Location", live_location: "Live location", venue: "Place", contact: "Contact", poll: "Poll",
  dice: "Dice", sticker: "Sticker", edited: "Edited", reaction: "Reaction", poll_answer: "Vote",
  payment: "Payment", refund: "Refund", app_data: "From the app",
};

/** A Stars payment goes back to the person: asks once more before doing it. */
function RefundButton({ event, refund }: { event: TelegramEvent; refund: (req: { channel: string; userId: string; chargeId: string }) => Promise<unknown> }) {
  const [step, setStep] = useState<"idle" | "ask" | "busy" | "done" | "error">("idle");
  const [error, setError] = useState("");
  const chargeId = typeof event.data.chargeId === "string" ? event.data.chargeId : undefined;
  if (!chargeId || !event.from?.id) return null;
  if (step === "done") return <span className="text-muted-foreground">refunded</span>;
  if (step === "ask" || step === "busy") {
    return (
      <span className="inline-flex items-center gap-1">
        <span className="text-muted-foreground">Give the stars back?</span>
        <Button size="sm" variant="destructive" className="h-6 px-2 text-xs" disabled={step === "busy"} onClick={() => {
          setStep("busy");
          refund({ channel: event.channel, userId: event.from!.id, chargeId })
            .then(() => setStep("done"))
            .catch((err: unknown) => { setError(err instanceof Error ? err.message : String(err)); setStep("error"); });
        }}>Refund</Button>
        <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" disabled={step === "busy"} onClick={() => setStep("idle")}>Cancel</Button>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1">
      <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => setStep("ask")}>Refund</Button>
      {step === "error" && <span className="text-destructive">{error}</span>}
    </span>
  );
}

export function TelegramEvents({ channel }: { channel: string }) {
  const { events, isLoading, refund } = useTelegram({ channel });
  if (isLoading) return null;
  if (!events.length) return <p className="text-caption text-muted-foreground">Nothing yet: places, contacts, polls, reactions, edits, votes and payments appear here as they arrive.</p>;
  return (
    <ul className="space-y-1 text-xs" data-testid="telegram-events">
      {events.slice(0, 20).map((e, i) => {
        const url = typeof e.data.latitude === "number" && typeof e.data.longitude === "number"
          ? `https://maps.google.com/?q=${e.data.latitude},${e.data.longitude}` : undefined;
        return (
          <li key={`${e.at}-${i}`} className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-muted-foreground tabular-nums">{new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            <span className="font-medium">{KIND_LABEL[e.kind] ?? e.kind}</span>
            <span className="text-muted-foreground">{e.from?.name ?? e.from?.id ?? e.chatId}</span>
            <span className="min-w-0 break-words">{e.text.replace(/https:\/\/maps\.google\.com\/\S+/, "").replace(/^\[|\]$/g, "")}</span>
            {url && <a href={url} target="_blank" rel="noreferrer" className="text-primary underline">map</a>}
            {e.kind === "payment" && <RefundButton event={e} refund={refund} />}
          </li>
        );
      })}
    </ul>
  );
}

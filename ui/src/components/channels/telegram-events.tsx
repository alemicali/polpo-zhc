/**
 * What people sent on a Telegram channel besides text and files, live: places, contact cards,
 * polls, dice, stickers, edits, reactions, votes (channel:telegram-event, GET /telegram/events).
 */
import { useTelegram } from "@polpo-ai/react";

const KIND_LABEL: Record<string, string> = {
  location: "Location", live_location: "Live location", venue: "Place", contact: "Contact", poll: "Poll",
  dice: "Dice", sticker: "Sticker", edited: "Edited", reaction: "Reaction", poll_answer: "Vote",
};

export function TelegramEvents({ channel }: { channel: string }) {
  const { events, isLoading } = useTelegram({ channel });
  if (isLoading) return null;
  if (!events.length) return <p className="text-caption text-muted-foreground">Nothing yet: places, contacts, polls, reactions, edits and votes appear here as they arrive.</p>;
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
          </li>
        );
      })}
    </ul>
  );
}

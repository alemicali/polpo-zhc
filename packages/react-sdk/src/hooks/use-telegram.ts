import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type { TelegramChats, TelegramEvent, TelegramManageAction, TelegramSendRequest, TelegramSendResult } from "@polpo-ai/sdk";

const TELEGRAM_EVENTS = ["channel:telegram-event"];

export interface UseTelegramReturn {
  /** The bots and the groups, topics and people they can write to. */
  chats: TelegramChats | undefined;
  /** Places, contacts, polls, dice, stickers, edits, reactions, votes received (newest first, live). */
  events: TelegramEvent[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Text and files, or one rich message (media, album, place, contact, poll, link buttons, dice). */
  send: (req: TelegramSendRequest) => Promise<TelegramSendResult>;
  /** Give back a Stars payment (a payment event's channel, payer id and charge id). */
  refund: (req: { channel: string; userId: string; chargeId: string }) => Promise<{ refunded: boolean }>;
  /** Edit, delete, pin or unpin a message, or create, rename, close, reopen or delete a forum topic. */
  manage: (req: { to: string; agent?: string; action: TelegramManageAction }) => Promise<{ done: boolean; bot: string; topic?: number; chatId: string }>;
}

/** Telegram: where the bots can write, what people sent besides text, and sending there. */
export function useTelegram(opts: { channel?: string } = {}): UseTelegramReturn {
  const { client } = usePolpoContext();
  const [chats, setChats] = useState<TelegramChats | undefined>(undefined);
  const [events, setEvents] = useState<TelegramEvent[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      const [c, e] = await Promise.all([
        client.getTelegramChats(),
        client.getTelegramEvents({ ...(opts.channel ? { channel: opts.channel } : {}), limit: 50 }).catch(() => [] as TelegramEvent[]),
      ]);
      setChats(c);
      setEvents(e);
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client, opts.channel]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  // live: each channel:telegram-event goes on top
  const { events: live } = useEvents(TELEGRAM_EVENTS, 1);
  const last = live.at(-1);
  const handled = useRef(last?.id);
  useEffect(() => {
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    const e = last.data as TelegramEvent | undefined;
    if (!e || (opts.channel && e.channel !== opts.channel)) return;
    setEvents((list) => [e, ...list].slice(0, 50));
  }, [last, opts.channel]);
  const send = useCallback((req: TelegramSendRequest) => client.sendTelegram(req), [client]);
  const refund = useCallback((req: { channel: string; userId: string; chargeId: string }) => client.refundTelegramStars(req), [client]);
  const manage = useCallback((req: { to: string; agent?: string; action: TelegramManageAction }) => client.manageTelegram(req), [client]);
  return { chats, events, isLoading, error, refetch, send, refund, manage };
}

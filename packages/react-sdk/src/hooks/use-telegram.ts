import { useCallback, useEffect, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import type { TelegramChats, TelegramSendRequest, TelegramSendResult } from "@polpo-ai/sdk";

export interface UseTelegramReturn {
  /** The bots and the groups, topics and people they can write to. */
  chats: TelegramChats | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Text and files, or one rich message (media, album, place, contact, poll, link buttons, dice). */
  send: (req: TelegramSendRequest) => Promise<TelegramSendResult>;
}

/** Telegram: where the bots can write, and sending there. */
export function useTelegram(): UseTelegramReturn {
  const { client } = usePolpoContext();
  const [chats, setChats] = useState<TelegramChats | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      setChats(await client.getTelegramChats());
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  const send = useCallback((req: TelegramSendRequest) => client.sendTelegram(req), [client]);
  return { chats, isLoading, error, refetch, send };
}

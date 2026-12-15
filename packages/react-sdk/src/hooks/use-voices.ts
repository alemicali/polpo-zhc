import { useCallback, useEffect, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import type { SpeechProvider, SpeechVoices, SpeechVoicePreview } from "@polpo-ai/sdk";

export interface UseVoicesReturn {
  /** The services available for this agent and their voices. */
  voices: SpeechVoices | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** A short sample in a voice (base64 audio). */
  preview: (provider: SpeechProvider, voice: string, text?: string, model?: string) => Promise<SpeechVoicePreview>;
}

/** The voices an agent can speak with (its vault's keys, then the server's), narrowed by language. */
export function useVoices(agent?: string, language?: string): UseVoicesReturn {
  const { client } = usePolpoContext();
  const [voices, setVoices] = useState<SpeechVoices | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      setVoices(await client.listVoices({ ...(agent ? { agent } : {}), ...(language ? { language } : {}) }));
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client, agent, language]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  const preview = useCallback((provider: SpeechProvider, voice: string, text?: string, model?: string) =>
    client.previewVoice({ provider, voice, ...(agent ? { agent } : {}), ...(text ? { text } : {}), ...(language ? { language } : {}), ...(model ? { model } : {}) }), [client, agent, language]);
  return { voices, isLoading, error, refetch, preview };
}

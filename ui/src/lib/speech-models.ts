/** The speech models an agent's voice can use, by service (voice.model; empty: the service's default). */
export const SPEECH_MODELS: Record<"elevenlabs" | "openai", Array<[string, string]>> = {
  elevenlabs: [
    ["eleven_v4", "Eleven v4"], ["eleven_v4_turbo", "Eleven v4 Turbo"], ["eleven_v3", "Eleven v3"],
    ["eleven_multilingual_v2", "Multilingual v2 (default)"], ["eleven_flash_v2_5", "Flash v2.5 (fast)"],
  ],
  openai: [["tts-1", "tts-1 (default)"], ["tts-1-hd", "tts-1-hd"], ["gpt-4o-mini-tts", "gpt-4o-mini-tts"]],
};

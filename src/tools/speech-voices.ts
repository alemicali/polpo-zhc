/**
 * The voices an agent can speak with, per text-to-speech service: OpenAI's (fixed), the ElevenLabs
 * account's (its key: the agent's vault "elevenlabs", or ELEVENLABS_API_KEY), Edge's (free, the
 * edge-tts program). And a short sample in one of them, to choose by ear. Keys are used, never shown.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { EDGE_VOICES, resolveEdgeTtsBin, synthesizeSpeech } from "./audio-tools.js";

export type SpeechProvider = "openai" | "elevenlabs" | "edge";

export interface SpeechVoice {
  provider: SpeechProvider;
  /** What goes in the agent's voice.name. */
  id: string;
  name: string;
  gender?: "male" | "female" | "neutral";
  /** "it", "en-US"… when known. */
  language?: string;
  description?: string;
  /** A sample the service hosts (ElevenLabs). */
  previewUrl?: string;
}

export interface SpeechVoices {
  /** Which services can speak here (a key, or edge-tts installed). */
  providers: Record<SpeechProvider, boolean>;
  voices: SpeechVoice[];
  errors?: string[];
}

interface KeyVault { getKey(service: string, field: string): string | undefined }

/** OpenAI tts-1's voices. */
const OPENAI: Array<[string, "male" | "female" | "neutral", string]> = [
  ["alloy", "neutral", "balanced"], ["ash", "male", "clear"], ["coral", "female", "warm"], ["echo", "male", "soft"],
  ["fable", "male", "storyteller"], ["nova", "female", "bright"], ["onyx", "male", "deep"], ["sage", "female", "calm"], ["shimmer", "female", "light"],
];

const execFileAsync = promisify(execFile);
let edgeCache: Array<{ id: string; gender?: "male" | "female" }> | undefined;

/** Every Edge voice (edge-tts --list-voices), read once. */
async function edgeVoices(bin: string): Promise<Array<{ id: string; gender?: "male" | "female" }>> {
  if (edgeCache) return edgeCache;
  const { stdout } = await execFileAsync(bin, ["--list-voices"], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
  const voices: Array<{ id: string; gender?: "male" | "female" }> = [];
  for (const line of stdout.split("\n")) {
    const m = /^([a-z]{2,3}-[A-Z]{2}(?:-\w+)?-\w+Neural)\s+(Male|Female)\b/.exec(line.trim()) ?? /^Name:\s*(\S+Neural)/.exec(line.trim());
    if (m) voices.push({ id: m[1]!, ...(m[2] ? { gender: m[2].toLowerCase() as "male" | "female" } : {}) });
  }
  edgeCache = voices;
  return voices;
}

const edgeName = (id: string) => id.replace(/^[a-z]{2,3}-[A-Z]{2}-/, "").replace(/Neural$/, "").replace(/Multilingual$/, " (multilingual)");

/** The voices of every service that can speak here; `language` ("it") narrows Edge and ElevenLabs. */
export async function listSpeechVoices(vault: KeyVault | undefined, opts: { provider?: SpeechProvider; language?: string } = {}): Promise<SpeechVoices> {
  const openaiKey = vault?.getKey("openai", "key") ?? process.env.OPENAI_API_KEY;
  const elevenKey = vault?.getKey("elevenlabs", "key") ?? process.env.ELEVENLABS_API_KEY;
  const edgeBin = resolveEdgeTtsBin();
  const providers = { openai: !!openaiKey, elevenlabs: !!elevenKey, edge: !!edgeBin };
  const want = (p: SpeechProvider) => !opts.provider || opts.provider === p;
  const lang = opts.language?.toLowerCase();
  const voices: SpeechVoice[] = [];
  const errors: string[] = [];

  if (want("elevenlabs") && elevenKey) {
    try {
      const res = await fetch("https://api.elevenlabs.io/v2/voices?page_size=100", { headers: { "xi-api-key": elevenKey }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`ElevenLabs answered ${res.status}`);
      const data = await res.json() as { voices?: Array<{ voice_id: string; name: string; preview_url?: string; labels?: Record<string, string>; description?: string }> };
      for (const v of data.voices ?? []) {
        const g = v.labels?.gender?.toLowerCase();
        const language = v.labels?.language;
        if (lang && language && !language.toLowerCase().startsWith(lang)) continue;
        voices.push({
          provider: "elevenlabs", id: v.voice_id, name: v.name,
          ...(g === "male" || g === "female" ? { gender: g } : {}),
          ...(language ? { language } : {}),
          ...(v.labels?.accent || v.labels?.description || v.description ? { description: [v.labels?.accent, v.labels?.description ?? v.description].filter(Boolean).join(", ") } : {}),
          ...(v.preview_url ? { previewUrl: v.preview_url } : {}),
        });
      }
    } catch (err) {
      errors.push(`ElevenLabs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (want("openai") && openaiKey) {
    for (const [id, gender, description] of OPENAI) voices.push({ provider: "openai", id, name: id[0]!.toUpperCase() + id.slice(1), gender, description });
  }
  if (want("edge") && edgeBin) {
    let list: Array<{ id: string; gender?: "male" | "female" }> = [];
    if (lang) list = await edgeVoices(edgeBin).catch((err) => { errors.push(`Edge: ${err instanceof Error ? err.message : String(err)}`); return []; });
    // without a language (or when listing failed): each language's female and male voice
    if (!list.length) list = Object.values(EDGE_VOICES).flatMap(([f, m]) => [{ id: f, gender: "female" as const }, { id: m, gender: "male" as const }]);
    for (const v of list) {
      const language = v.id.split("-").slice(0, 2).join("-");
      if (lang && !language.toLowerCase().startsWith(lang)) continue;
      voices.push({ provider: "edge", id: v.id, name: edgeName(v.id), ...(v.gender ? { gender: v.gender } : {}), language });
    }
  }
  return { providers, voices, ...(errors.length ? { errors } : {}) };
}

/** A short sample in a voice, to choose by ear (the service must be available here). */
export async function previewSpeechVoice(
  vault: KeyVault | undefined,
  req: { provider: SpeechProvider; voice: string; text?: string; language?: string; model?: string },
): Promise<{ data: Buffer; mimeType: string; provider: string }> {
  const available = (await listSpeechVoices(vault, { provider: req.provider })).providers[req.provider];
  if (!available) {
    throw new Error(req.provider === "edge" ? "Edge voices need edge-tts on the server (pip install edge-tts)"
      : `No ${req.provider === "openai" ? "OpenAI" : "ElevenLabs"} key: add it to the agent's vault (service ${req.provider}, field key)`);
  }
  const text = req.text?.trim().slice(0, 300) || (req.language?.startsWith("it") || /^it-/.test(req.voice) ? "Ciao! Questa è la mia voce: ti piace?" : "Hi! This is my voice: do you like it?");
  const speech = await synthesizeSpeech(text, vault as never, undefined, req.language, { name: req.voice, provider: req.provider, ...(req.model ? { model: req.model } : {}) });
  if (!speech || speech.provider !== req.provider) throw new Error(`${req.provider} could not speak in this voice`);
  return { data: speech.data, mimeType: speech.mimeType, provider: speech.provider };
}

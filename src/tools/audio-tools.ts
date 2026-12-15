/**
 * Audio tools for speech-to-text (STT) and text-to-speech (TTS).
 *
 * Provides agent capabilities to:
 * - Transcribe audio files to text (audio_transcribe)
 * - Generate speech audio from text (audio_speak)
 *
 * Architecture: direct fetch() to provider REST APIs — zero vendor SDK dependencies.
 *
 * Supported providers:
 *   STT: openai (Whisper), deepgram (Nova)
 *   TTS: openai (gpt-4o-mini-tts / tts-1), deepgram (Aura), elevenlabs, edge (free, local)
 *
 * Edge TTS: Uses Microsoft Edge's neural TTS engine via the `edge-tts` CLI.
 * Free, no API key, ~400 voices in 60+ languages. Auto-selects voice from
 * language + gender params. Also used as automatic fallback when cloud providers fail.
 * Install: `pip install edge-tts`
 *
 * Credential resolution order (same as email/image tools):
 *   1. Agent vault (per-agent credentials — e.g. service "openai" key "key")
 *   2. Environment variables (global fallback)
 *   3. Edge TTS (automatic fallback — no credentials needed)
 *
 * Environment variables (fallback):
 *   OPENAI_API_KEY    — openai provider (STT + TTS)
 *   DEEPGRAM_API_KEY  — deepgram provider (STT + TTS)
 *   ELEVENLABS_API_KEY — elevenlabs provider (TTS)
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve, extname, join } from "node:path";
import type { FileSystem } from "@polpo-ai/core/filesystem";
import { execFile, execFileSync } from "node:child_process";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

// Re-export with concrete generic to avoid "requires 1 type argument" errors
type ToolResult = AgentToolResult<any>;
import { resolveAllowedPaths, assertPathAllowed } from "./path-sandbox.js";
import { readBytes, toolFs, withHostTempDir, writeBytes } from "./tool-fs.js";
import type { ResolvedVault } from "../vault/index.js";

// ─── Constants ───

const MAX_AUDIO_SIZE = 25 * 1024 * 1024; // 25 MB (OpenAI Whisper limit)
const DEFAULT_TIMEOUT = 120_000; // 2 min for audio processing

// ─── Helpers ───

function requireEnv(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing environment variable: ${key}. Set it before using this tool.`);
  return val;
}

/** Build a FormData-like multipart body for fetch (Node 18+). */
function audioFormData(
  fileBuffer: Buffer,
  filename: string,
  fields: Record<string, string>,
): { body: FormData; } {
  const form = new FormData();
  const blob = new Blob([new Uint8Array(fileBuffer)], { type: mimeFromExt(extname(filename)) });
  form.append("file", blob, filename);
  for (const [k, v] of Object.entries(fields)) {
    form.append(k, v);
  }
  return { body: form };
}

function mimeFromExt(ext: string): string {
  const map: Record<string, string> = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".webm": "audio/webm",
    ".mp4": "audio/mp4",
    ".mpeg": "audio/mpeg",
    ".mpga": "audio/mpeg",
  };
  return map[ext.toLowerCase()] ?? "application/octet-stream";
}

// ─── Tool: audio_transcribe ───

const AudioTranscribeSchema = Type.Object({
  path: Type.String({ description: "Path to the audio file to transcribe (mp3, wav, flac, ogg, m4a, webm)" }),
  provider: Type.Optional(Type.Union([
    Type.Literal("openai"),
    Type.Literal("deepgram"),
  ], { description: "STT provider (default: openai)" })),
  model: Type.Optional(Type.String({ description: "Model name. OpenAI: 'whisper-1' (default). Deepgram: 'nova-3' (default)." })),
  language: Type.Optional(Type.String({ description: "ISO 639-1 language code (e.g. 'en', 'it', 'es'). Helps accuracy." })),
  prompt: Type.Optional(Type.String({ description: "Optional context/prompt to guide transcription (OpenAI only)" })),
});

function createTranscribeTool(cwd: string, sandbox: string[], fs: FileSystem, vault?: ResolvedVault): AgentTool<typeof AudioTranscribeSchema> {
  return {
    name: "audio_transcribe",
    label: "Transcribe Audio",
    description: "Transcribe an audio file to text using speech-to-text AI. " +
      "Supports mp3, wav, flac, ogg, m4a, webm formats. Max file size: 25 MB. " +
      "Providers: openai (Whisper, default), deepgram (Nova). " +
      "Credentials resolved from: agent vault > OPENAI_API_KEY or DEEPGRAM_API_KEY env var.",
    parameters: AudioTranscribeSchema,
    async execute(_id, params, signal) {
      const filePath = resolve(cwd, params.path);
      assertPathAllowed(filePath, sandbox, "audio_transcribe");

      const provider = params.provider ?? "openai";
      let fileBuffer: Buffer;
      try {
        fileBuffer = await readBytes(fs, filePath);
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Error reading audio file: ${err.message}` }],
          details: { error: "file_read_error" },
        };
      }

      if (fileBuffer.byteLength > MAX_AUDIO_SIZE) {
        return {
          content: [{ type: "text", text: `Audio file too large: ${(fileBuffer.byteLength / 1024 / 1024).toFixed(1)} MB (max ${MAX_AUDIO_SIZE / 1024 / 1024} MB)` }],
          details: { error: "file_too_large", size: fileBuffer.byteLength },
        };
      }

      try {
        if (provider === "openai") {
          return await transcribeOpenAI(filePath, fileBuffer, params, vault, signal);
        } else {
          return await transcribeDeepgram(filePath, fileBuffer, params, vault, signal);
        }
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Transcription error (${provider}): ${err.message}` }],
          details: { provider, error: err.message },
        };
      }
    },
  };
}

async function transcribeOpenAI(
  filePath: string,
  fileBuffer: Buffer,
  params: { model?: string; language?: string; prompt?: string },
  vault?: ResolvedVault,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const apiKey = vault?.getKey("openai", "key") ?? requireEnv("OPENAI_API_KEY");
  const model = params.model ?? "whisper-1";
  const data = await openAITranscription(fileBuffer, filePath.split("/").pop()!, apiKey, { ...params, model }, signal);

  const info = [
    `Language: ${data.language ?? "unknown"}`,
    `Duration: ${data.duration ? `${data.duration.toFixed(1)}s` : "unknown"}`,
    `Model: ${model}`,
  ].join(" | ");

  return {
    content: [{ type: "text", text: `${info}\n\n${data.text}` }],
    details: {
      provider: "openai",
      model,
      language: data.language,
      duration: data.duration,
      textLength: data.text.length,
    },
  };
}

async function openAITranscription(
  fileBuffer: Buffer,
  filename: string,
  apiKey: string,
  params: { model: string; language?: string; prompt?: string },
  signal?: AbortSignal,
): Promise<{ text: string; language?: string; duration?: number }> {
  const { model } = params;
  const fields: Record<string, string> = { model };
  if (params.language) fields.language = params.language;
  if (params.prompt) fields.prompt = params.prompt;
  fields.response_format = "verbose_json";

  const { body } = audioFormData(fileBuffer, filename, fields);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT);
  if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });

  const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body,
    signal: controller.signal,
  });

  clearTimeout(timer);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`OpenAI API ${response.status}: ${errText}`);
  }

  return await response.json() as { text: string; language?: string; duration?: number };
}

async function transcribeDeepgram(
  filePath: string,
  fileBuffer: Buffer,
  params: { model?: string; language?: string },
  vault?: ResolvedVault,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const apiKey = vault?.getKey("deepgram", "key") ?? requireEnv("DEEPGRAM_API_KEY");
  const model = params.model ?? "nova-3";
  const { transcript, confidence, duration } = await deepgramTranscription(fileBuffer, filePath, apiKey, { ...params, model }, signal);

  const info = [
    `Confidence: ${confidence ? `${(confidence * 100).toFixed(1)}%` : "unknown"}`,
    `Duration: ${duration ? `${duration.toFixed(1)}s` : "unknown"}`,
    `Model: ${model}`,
  ].join(" | ");

  return {
    content: [{ type: "text", text: `${info}\n\n${transcript}` }],
    details: {
      provider: "deepgram",
      model,
      confidence,
      duration,
      textLength: transcript.length,
    },
  };
}

async function deepgramTranscription(
  fileBuffer: Buffer,
  filePath: string,
  apiKey: string,
  params: { model: string; language?: string },
  signal?: AbortSignal,
): Promise<{ transcript: string; confidence?: number; duration?: number }> {
  const { model } = params;
  const queryParams = new URLSearchParams({
    model,
    smart_format: "true",
    punctuate: "true",
  });
  // Without a language Deepgram transcribes as English: an Italian voice note came back as "Okay.".
  // Nova-3 takes "multi" (multilingual, code-switching); older models detect the language.
  if (params.language) queryParams.set("language", params.language);
  else if (model.startsWith("nova-3")) queryParams.set("language", "multi");
  else queryParams.set("detect_language", "true");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT);
  if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });

  const ext = extname(filePath).toLowerCase();
  const mime = mimeFromExt(ext);

  const response = await fetch(`https://api.deepgram.com/v1/listen?${queryParams}`, {
    method: "POST",
    headers: {
      Authorization: `Token ${apiKey}`,
      "Content-Type": mime,
    },
    body: new Uint8Array(fileBuffer),
    signal: controller.signal,
  });

  clearTimeout(timer);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Deepgram API ${response.status}: ${errText}`);
  }

  const data = await response.json() as {
    results?: {
      channels?: {
        alternatives?: { transcript?: string; confidence?: number }[];
      }[];
    };
    metadata?: { duration?: number; models?: string[] };
  };

  return {
    transcript: data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "",
    confidence: data.results?.channels?.[0]?.alternatives?.[0]?.confidence,
    duration: data.metadata?.duration,
  };
}

/**
 * Speech to text outside the tool (voice notes arriving in a group): the first provider with a
 * key (agent vault, then OPENAI_API_KEY / DEEPGRAM_API_KEY), or null when none has one.
 */
export async function transcribeSpeech(
  audio: Buffer,
  filename: string,
  vault?: ResolvedVault,
  signal?: AbortSignal,
): Promise<{ text: string; provider: "openai" | "deepgram" } | null> {
  if (audio.byteLength > MAX_AUDIO_SIZE) return null;
  const openai = vault?.getKey("openai", "key") ?? process.env.OPENAI_API_KEY;
  if (openai) return { text: (await openAITranscription(audio, filename, openai, { model: "whisper-1" }, signal)).text.trim(), provider: "openai" };
  const deepgram = vault?.getKey("deepgram", "key") ?? process.env.DEEPGRAM_API_KEY;
  if (deepgram) return { text: (await deepgramTranscription(audio, filename, deepgram, { model: "nova-3" }, signal)).transcript.trim(), provider: "deepgram" };
  return null;
}

// ─── Tool: audio_speak ───

const AudioSpeakSchema = Type.Object({
  text: Type.String({ description: "Text to convert to speech" }),
  path: Type.String({ description: "Output file path (e.g. 'output.mp3'). Format inferred from extension." }),
  provider: Type.Optional(Type.Union([
    Type.Literal("openai"),
    Type.Literal("deepgram"),
    Type.Literal("elevenlabs"),
    Type.Literal("edge"),
  ], { description: "TTS provider. 'openai' (default), 'deepgram', 'elevenlabs', or 'edge' (free, local Microsoft Edge TTS — no API key needed). If the chosen provider fails, edge-tts is tried as automatic fallback." })),
  model: Type.Optional(Type.String({ description: "Model name. OpenAI: 'tts-1' (default), 'tts-1-hd', 'gpt-4o-mini-tts'. Deepgram: 'aura-2-en' (default). ElevenLabs: 'eleven_multilingual_v2' (default)." })),
  voice: Type.Optional(Type.String({ description: "Voice name/ID. OpenAI: alloy, echo, fable, onyx, nova, shimmer (default: alloy). ElevenLabs: voice ID. Edge: full voice name like 'it-IT-DiegoNeural' (auto-selected from language+gender if omitted)." })),
  language: Type.Optional(Type.String({ description: "ISO 639-1 language code (e.g. 'it', 'en', 'es'). Used by edge provider to select the right voice. Also useful for other providers with multilingual models." })),
  gender: Type.Optional(Type.Union([
    Type.Literal("male"),
    Type.Literal("female"),
  ], { description: "Voice gender preference. Used by edge provider to pick the right voice when no explicit voice is given. For other providers, choose the voice directly." })),
  speed: Type.Optional(Type.Number({ description: "Playback speed 0.25-4.0 (OpenAI only, default: 1.0)" })),
  instructions: Type.Optional(Type.String({ description: "Voice style instructions (OpenAI gpt-4o-mini-tts only, e.g. 'Speak in a cheerful tone')" })),
});

function createSpeakTool(cwd: string, sandbox: string[], fs: FileSystem, vault?: ResolvedVault): AgentTool<typeof AudioSpeakSchema> {
  return {
    name: "audio_speak",
    label: "Text to Speech",
    description: "Generate speech audio from text using text-to-speech AI. " +
      "Output format is inferred from file extension (mp3, wav, flac, opus, aac, pcm). " +
      "Providers: openai (default), deepgram (Aura), elevenlabs, edge (free, no API key — Microsoft Edge neural voices). " +
      "If the chosen provider fails (quota, auth, billing), edge-tts is tried automatically as fallback. " +
      "Use 'language' (ISO 639-1) and 'gender' params to help select the right voice, especially for edge provider. " +
      "Credentials resolved from: agent vault > OPENAI_API_KEY, DEEPGRAM_API_KEY, or ELEVENLABS_API_KEY env var.",
    parameters: AudioSpeakSchema,
    async execute(_id, params, signal) {
      const filePath = resolve(cwd, params.path);
      assertPathAllowed(filePath, sandbox, "audio_speak");

      const provider = params.provider ?? "openai";

      // Direct edge-tts request — no fallback needed
      if (provider === "edge") {
        try {
          return await speakEdgeTts(fs, filePath, params, signal);
        } catch (err: any) {
          return {
            content: [{ type: "text", text: `TTS error (edge): ${err.message}` }],
            details: { provider: "edge", error: err.message },
          };
        }
      }

      // Cloud provider with edge-tts fallback
      try {
        if (provider === "openai") {
          return await speakOpenAI(fs, filePath, params, vault, signal);
        } else if (provider === "deepgram") {
          return await speakDeepgram(fs, filePath, params, vault, signal);
        } else {
          return await speakElevenLabs(fs, filePath, params, vault, signal);
        }
      } catch (err: any) {
        // Automatic fallback to edge-tts if available
        if (edgeTtsAvailable()) {
          try {
            const result = await speakEdgeTts(fs, filePath, params, signal);
            // Prepend fallback notice
            const notice = `[Fallback] ${provider} failed (${err.message}), used edge-tts instead.\n`;
            return {
              content: [{ type: "text", text: notice + (result.content[0] as any).text }],
              details: { ...result.details as Record<string, unknown>, fallbackFrom: provider, fallbackReason: err.message },
            };
          } catch (edgeErr: any) {
            return {
              content: [{ type: "text", text: `TTS error (${provider}): ${err.message}\nEdge-tts fallback also failed: ${edgeErr.message}` }],
              details: { provider, error: err.message, edgeError: edgeErr.message },
            };
          }
        }

        return {
          content: [{ type: "text", text: `TTS error (${provider}): ${err.message}` }],
          details: { provider, error: err.message },
        };
      }
    },
  };
}

async function speakOpenAI(
  fs: FileSystem,
  filePath: string,
  params: { text: string; model?: string; voice?: string; speed?: number; instructions?: string },
  vault?: ResolvedVault,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const apiKey = vault?.getKey("openai", "key") ?? requireEnv("OPENAI_API_KEY");
  const model = params.model ?? "tts-1";
  const voice = params.voice ?? "alloy";

  const ext = extname(filePath).toLowerCase().replace(".", "");
  const formatMap: Record<string, string> = {
    mp3: "mp3", wav: "wav", flac: "flac", opus: "opus", aac: "aac", pcm: "pcm",
  };
  const responseFormat = formatMap[ext] ?? "mp3";

  const buffer = await openAISpeech(params.text, apiKey, { ...params, model, voice, format: responseFormat }, signal);
  await writeBytes(fs, filePath, buffer);

  return {
    content: [{ type: "text", text: `Speech audio saved: ${filePath} (${(buffer.byteLength / 1024).toFixed(1)} KB, ${responseFormat}, voice: ${voice}, model: ${model})` }],
    details: {
      provider: "openai",
      model,
      voice,
      format: responseFormat,
      path: filePath,
      bytes: buffer.byteLength,
      textLength: params.text.length,
    },
  };
}

async function openAISpeech(
  text: string,
  apiKey: string,
  params: { model: string; voice: string; format: string; speed?: number; instructions?: string },
  signal?: AbortSignal,
): Promise<Buffer> {
  const body: Record<string, unknown> = {
    model: params.model,
    input: text,
    voice: params.voice,
    response_format: params.format,
  };
  if (params.speed !== undefined) body.speed = params.speed;
  if (params.instructions) body.instructions = params.instructions;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT);
  if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });

  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: controller.signal,
  });

  clearTimeout(timer);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`OpenAI TTS API ${response.status}: ${errText}`);
  }

  return Buffer.from(await response.arrayBuffer());
}

async function speakDeepgram(
  fs: FileSystem,
  filePath: string,
  params: { text: string; model?: string },
  vault?: ResolvedVault,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const apiKey = vault?.getKey("deepgram", "key") ?? requireEnv("DEEPGRAM_API_KEY");
  const model = params.model ?? "aura-2-en";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT);
  if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });

  const response = await fetch(
    `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}`,
    {
      method: "POST",
      headers: {
        Authorization: `Token ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: params.text }),
      signal: controller.signal,
    },
  );

  clearTimeout(timer);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Deepgram TTS API ${response.status}: ${errText}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  await writeBytes(fs, filePath, buffer);

  return {
    content: [{ type: "text", text: `Speech audio saved: ${filePath} (${(buffer.byteLength / 1024).toFixed(1)} KB, model: ${model})` }],
    details: {
      provider: "deepgram",
      model,
      format: "mp3",
      path: filePath,
      bytes: buffer.byteLength,
      textLength: params.text.length,
    },
  };
}

async function speakElevenLabs(
  fs: FileSystem,
  filePath: string,
  params: { text: string; model?: string; voice?: string },
  vault?: ResolvedVault,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const apiKey = vault?.getKey("elevenlabs", "key") ?? requireEnv("ELEVENLABS_API_KEY");
  const model = params.model ?? "eleven_multilingual_v2";
  // ElevenLabs default voice: "Rachel" (21m00Tcm4TlvDq8ikWAM)
  const voiceId = params.voice ?? "21m00Tcm4TlvDq8ikWAM";

  const ext = extname(filePath).toLowerCase().replace(".", "");
  const formatMap: Record<string, string> = {
    mp3: "mp3_44100_128", wav: "pcm_44100", flac: "flac",
  };
  const outputFormat = formatMap[ext] ?? "mp3_44100_128";
  const buffer = await elevenLabsSpeech(params.text, apiKey, { model, voiceId, outputFormat }, signal);
  await writeBytes(fs, filePath, buffer);

  return {
    content: [{ type: "text", text: `Speech audio saved: ${filePath} (${(buffer.byteLength / 1024).toFixed(1)} KB, voice: ${voiceId}, model: ${model})` }],
    details: {
      provider: "elevenlabs",
      model,
      voiceId,
      format: outputFormat,
      path: filePath,
      bytes: buffer.byteLength,
      textLength: params.text.length,
    },
  };
}

async function elevenLabsSpeech(
  text: string,
  apiKey: string,
  params: { model: string; voiceId: string; outputFormat: string },
  signal?: AbortSignal,
): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT);
  if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });

  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${params.voiceId}?output_format=${params.outputFormat}`,
    {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        model_id: params.model,
      }),
      signal: controller.signal,
    },
  );

  clearTimeout(timer);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`ElevenLabs API ${response.status}: ${errText}`);
  }

  return Buffer.from(await response.arrayBuffer());
}

// ─── Edge TTS (free, local CLI, automatic fallback) ───

/**
 * Default Edge TTS voices per language+gender.
 * Format: `${lang}-${region}-${name}Neural`
 * Each entry: [female, male]. First match wins.
 */
const EDGE_VOICES: Record<string, [female: string, male: string]> = {
  "it": ["it-IT-ElsaNeural", "it-IT-DiegoNeural"],
  "en": ["en-US-EmmaMultilingualNeural", "en-US-AndrewMultilingualNeural"],
  "es": ["es-ES-ElviraNeural", "es-ES-AlvaroNeural"],
  "fr": ["fr-FR-DeniseNeural", "fr-FR-HenriNeural"],
  "de": ["de-DE-KatjaNeural", "de-DE-ConradNeural"],
  "pt": ["pt-BR-FranciscaNeural", "pt-BR-AntonioNeural"],
  "ja": ["ja-JP-NanamiNeural", "ja-JP-KeitaNeural"],
  "zh": ["zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural"],
  "ko": ["ko-KR-SunHiNeural", "ko-KR-InJoonNeural"],
  "ar": ["ar-SA-ZariyahNeural", "ar-SA-HamedNeural"],
  "hi": ["hi-IN-SwaraNeural", "hi-IN-MadhurNeural"],
  "ru": ["ru-RU-SvetlanaNeural", "ru-RU-DmitryNeural"],
  "nl": ["nl-NL-ColetteNeural", "nl-NL-MaartenNeural"],
  "pl": ["pl-PL-AgnieszkaNeural", "pl-PL-MarekNeural"],
  "tr": ["tr-TR-EmelNeural", "tr-TR-AhmetNeural"],
  "sv": ["sv-SE-SofieNeural", "sv-SE-MattiasNeural"],
};

/**
 * Resolve the best Edge TTS voice for a given language and gender hint.
 * Falls back to en-US if the language is unknown.
 */
function resolveEdgeVoice(voice?: string, language?: string, gender?: "male" | "female"): string {
  // If the agent passed an explicit voice name like "it-IT-DiegoNeural", use it directly
  if (voice && voice.includes("-") && voice.endsWith("Neural")) return voice;

  const lang = (language ?? "en").toLowerCase().split("-")[0]; // "it-IT" → "it"
  const pair = EDGE_VOICES[lang] ?? EDGE_VOICES["en"]!;
  return gender === "male" ? pair[1] : pair[0]; // default female if no gender hint
}

/**
 * Resolve the edge-tts binary path. Tries PATH first, then common pip-install
 * locations that may not be on the server process PATH (e.g. ~/.local/bin
 * when the server is launched from a context without user shell init).
 *
 * Returns the absolute path (or "edge-tts" if PATH lookup worked) or null.
 */
function resolveEdgeTtsBinUncached(): string | null {
  // Allow override via env var
  const override = process.env.POLPO_EDGE_TTS_BIN;
  if (override && existsSync(override)) {
    try {
      execFileSync(override, ["--version"], { stdio: "pipe", timeout: 5000 });
      return override;
    } catch { /* fall through */ }
  }

  // 1. PATH lookup
  try {
    execFileSync("edge-tts", ["--version"], { stdio: "pipe", timeout: 5000 });
    return "edge-tts";
  } catch { /* fall through */ }

  // 2. Common pip install locations not always on the server's PATH
  const home = process.env.HOME ?? "";
  const candidates = [
    home && `${home}/.local/bin/edge-tts`,
    home && `${home}/.local/share/pipx/venvs/edge-tts/bin/edge-tts`,
    "/usr/local/bin/edge-tts",
    "/opt/homebrew/bin/edge-tts",
  ].filter((p): p is string => !!p);

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ["--version"], { stdio: "pipe", timeout: 5000 });
      return candidate;
    } catch { /* try next */ }
  }

  return null;
}

let _edgeTtsBin: string | null | undefined;
export function resolveEdgeTtsBin(): string | null {
  if (_edgeTtsBin === undefined) _edgeTtsBin = resolveEdgeTtsBinUncached();
  return _edgeTtsBin;
}

export function edgeTtsAvailable(): boolean {
  return resolveEdgeTtsBin() !== null;
}

export { resolveEdgeVoice, EDGE_VOICES };

async function speakEdgeTts(
  fs: FileSystem,
  filePath: string,
  params: { text: string; voice?: string; language?: string; gender?: "male" | "female" },
  signal?: AbortSignal,
): Promise<ToolResult> {
  const bin = resolveEdgeTtsBin();
  if (!bin) {
    throw new Error("edge-tts CLI is not installed. Install it with: pip install edge-tts");
  }

  const voice = resolveEdgeVoice(params.voice, params.language, params.gender);

  // edge-tts writes to a path on this machine, then the bytes go through the tools' FileSystem
  // (the agent's files may live in a remote sandbox).
  const data = await edgeTtsSpeech(bin, params.text, voice, extname(filePath) || ".mp3", signal);
  await writeBytes(fs, filePath, data);
  const bytes = data.byteLength;

  return {
    content: [{ type: "text", text: `Speech audio saved: ${filePath} (${(bytes / 1024).toFixed(1)} KB, voice: ${voice}, provider: edge-tts)` }],
    details: {
      provider: "edge",
      voice,
      path: filePath,
      bytes,
      textLength: params.text.length,
    },
  };
}

/** edge-tts into a private temporary file on this machine; returns the bytes. */
async function edgeTtsSpeech(bin: string, text: string, voice: string, ext: string, signal?: AbortSignal): Promise<Buffer> {
  return withHostTempDir(async (dir) => {
    const hostPath = join(dir, `speech${ext}`);
    const args = [
      "--text", text,
      "--voice", voice,
      "--write-media", hostPath,
    ];
    await new Promise<void>((resolvePromise, reject) => {
      const child = execFile(bin, args, { timeout: DEFAULT_TIMEOUT }, (err, _stdout, stderr) => {
        if (err) reject(new Error(`edge-tts failed: ${err.message}${stderr ? ` — ${stderr}` : ""}`));
        else resolvePromise();
      });
      if (signal) {
        signal.addEventListener("abort", () => child.kill(), { once: true });
      }
    });
    return readFile(hostPath);
  });
}

/**
 * Text to speech outside the tool (voice replies in chats): OpenAI (Ogg/Opus, what Telegram voice
 * messages use), else ElevenLabs, else the free edge-tts when installed (MP3); null when none works.
 */
/** Each provider's voice for an agent's voice: its own name when it is that provider's, else by gender. */
const OPENAI_VOICES = new Set(["alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer"]);
export function speechVoice(provider: "openai" | "elevenlabs", voice?: { gender?: "male" | "female"; name?: string }): string {
  const name = voice?.name?.trim();
  if (provider === "openai") {
    if (name && OPENAI_VOICES.has(name.toLowerCase())) return name.toLowerCase();
    return voice?.gender === "male" ? "onyx" : voice?.gender === "female" ? "nova" : "alloy";
  }
  // ElevenLabs voice ids are 20 characters (Adam: male, Rachel: female and the default)
  if (name && /^[A-Za-z0-9]{20}$/.test(name)) return name;
  return voice?.gender === "male" ? "pNInz6obpgDQGcFmaJgB" : "21m00Tcm4TlvDq8ikWAM";
}

/**
 * Which TTS provider to try first: the agent's own choice (voice.provider), else the one its voice
 * name belongs to (an ElevenLabs voice id, an Edge "xx-XX-NameNeural"), else OpenAI, ElevenLabs, Edge.
 * A provider without a key is skipped; Edge (no key) is always last.
 */
export function speechProviderOrder(voice?: { name?: string; provider?: "openai" | "elevenlabs" | "edge" }): Array<"openai" | "elevenlabs" | "edge"> {
  const name = voice?.name?.trim() ?? "";
  const first = voice?.provider
    ?? (/^[A-Za-z0-9]{20}$/.test(name) ? "elevenlabs" : /^[a-z]{2,3}-[A-Z]{2}-\w+Neural$/.test(name) ? "edge" : OPENAI_VOICES.has(name.toLowerCase()) ? "openai" : undefined);
  const order: Array<"openai" | "elevenlabs" | "edge"> = ["openai", "elevenlabs", "edge"];
  return first ? [first, ...order.filter((p) => p !== first)] : order;
}

export async function synthesizeSpeech(
  text: string,
  vault?: ResolvedVault,
  signal?: AbortSignal,
  /** The text's language ("it", "en"…): edge-tts picks that language's native voice. */
  language?: string,
  /** The agent's voice: a gender or a provider's voice name. */
  voice?: { gender?: "male" | "female"; name?: string; provider?: "openai" | "elevenlabs" | "edge"; model?: string },
): Promise<{ data: Buffer; mimeType: string; filename: string; provider: string } | null> {
  const openai = vault?.getKey("openai", "key") ?? process.env.OPENAI_API_KEY;
  const elevenlabs = vault?.getKey("elevenlabs", "key") ?? process.env.ELEVENLABS_API_KEY;
  const order = speechProviderOrder(voice);
  // the chosen model belongs to the first service: a fallback service uses its own default
  const modelFor = (p: "openai" | "elevenlabs") => (voice?.model && order[0] === p ? voice.model : undefined);
  for (const provider of order) {
    if (provider === "openai" && openai) {
      const data = await openAISpeech(text, openai, { model: modelFor("openai") ?? "tts-1", voice: speechVoice("openai", voice), format: "opus" }, signal);
      return { data, mimeType: "audio/ogg", filename: "voice.ogg", provider: "openai" };
    }
    if (provider === "elevenlabs" && elevenlabs) {
      const data = await elevenLabsSpeech(text, elevenlabs, { model: modelFor("elevenlabs") ?? "eleven_multilingual_v2", voiceId: speechVoice("elevenlabs", voice), outputFormat: "mp3_44100_128" }, signal);
      return { data, mimeType: "audio/mpeg", filename: "voice.mp3", provider: "elevenlabs" };
    }
    if (provider === "edge") break;
  }
  const edge = resolveEdgeTtsBin();
  if (edge) {
    const data = await edgeTtsSpeech(edge, text, resolveEdgeVoice(voice?.name, language, voice?.gender), ".mp3", signal);
    return { data, mimeType: "audio/mpeg", filename: "voice.mp3", provider: "edge" };
  }
  return null;
}

// ─── Factory ───

export type AudioToolName = "audio_transcribe" | "audio_speak";

export const ALL_AUDIO_TOOL_NAMES: AudioToolName[] = ["audio_transcribe", "audio_speak"];

/**
 * Create audio tools for speech-to-text and text-to-speech.
 *
 * @param cwd - Working directory for resolving file paths
 * @param allowedPaths - Sandbox paths for file validation
 * @param allowedTools - Optional filter
 * @param vault - Resolved vault credentials for credential resolution
 * @param fs - Where audio files are read and saved (default: this machine's disk)
 */
export function createAudioTools(
  cwd: string,
  allowedPaths?: string[],
  allowedTools?: string[],
  vault?: ResolvedVault,
  fs?: FileSystem,
): AgentTool<any>[] {
  const sandbox = resolveAllowedPaths(cwd, allowedPaths);
  const _fs = toolFs(fs);

  const factories: Record<AudioToolName, () => AgentTool<any>> = {
    audio_transcribe: () => createTranscribeTool(cwd, sandbox, _fs, vault),
    audio_speak: () => createSpeakTool(cwd, sandbox, _fs, vault),
  };

  const names = allowedTools
    ? ALL_AUDIO_TOOL_NAMES.filter(n => allowedTools.some(a => a.toLowerCase() === n))
    : ALL_AUDIO_TOOL_NAMES;

  return names.map(n => factories[n]());
}

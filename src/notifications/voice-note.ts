/**
 * Spoken replies as WhatsApp voice notes: Meta shows an audio as a voice note (play bar, transcription)
 * only when it is OGG/Opus mono and at most 512 KB. Text-to-speech gives MP3 or OGG; ffmpeg turns it
 * into a voice note. Without ffmpeg, or when the speech is too long, the caller sends a plain audio.
 */
import { spawn } from "node:child_process";

export const VOICE_NOTE_MAX_BYTES = 512 * 1024;

/** The audio as an OGG/Opus mono voice note, or null (no ffmpeg, a failure, or over 512 KB). */
export async function toVoiceNote(data: Buffer, opts: { ffmpeg?: string; timeoutMs?: number } = {}): Promise<Buffer | null> {
  const out = await new Promise<Buffer | null>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(opts.ffmpeg ?? "ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-i", "pipe:0",
        "-vn", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "24k", "-application", "voip",
        "-f", "ogg", "pipe:1",
      ], { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return resolve(null);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, opts.timeoutMs ?? 30_000);
    child.stdout!.on("data", (c: Buffer) => { size += c.length; if (size <= VOICE_NOTE_MAX_BYTES) chunks.push(c); });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 && size > 0 && size <= VOICE_NOTE_MAX_BYTES ? Buffer.concat(chunks) : null);
    });
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(data);
  });
  return out;
}

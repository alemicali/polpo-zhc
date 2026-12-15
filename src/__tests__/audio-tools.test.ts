import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { createAudioTools } from "../tools/audio-tools.js";

const TEST_DIR = join("/tmp", "polpo-audio-tools-test");

describe("Audio Tools — sandbox enforcement", () => {
  const tools = createAudioTools(TEST_DIR, [TEST_DIR]);
  const speakTool = tools.find(t => t.name === "audio_speak")!;
  const transcribeTool = tools.find(t => t.name === "audio_transcribe")!;

  it("rejects audio_speak outside sandbox", async () => {
    await expect(
      speakTool.execute("t3", {
        text: "nope",
        path: "/etc/evil.mp3",
      }),
    ).rejects.toThrow("sandbox");
  });

  it("rejects audio_transcribe outside sandbox", async () => {
    await expect(
      transcribeTool.execute("t4", {
        path: "/etc/passwd",
      }),
    ).rejects.toThrow("sandbox");
  });
});

describe("transcribeSpeech — Deepgram language", () => {
  it("asks Nova-3 for multilingual speech when no language is given (not English by default)", async () => {
    const { transcribeSpeech } = await import("../tools/audio-tools.js");
    const urls: string[] = [];
    const realFetch = globalThis.fetch;
    const prevOpenAI = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: "ciao" }] }] } }), { status: 200 });
    }) as typeof fetch;
    try {
      const vault = { getKey: (service: string) => (service === "deepgram" ? "dg-test" : undefined) } as never;
      const out = await transcribeSpeech(Buffer.from("x"), "voice.ogg", vault);
      expect(out).toEqual({ text: "ciao", provider: "deepgram" });
      expect(new URL(urls[0]!).searchParams.get("language")).toBe("multi");
    } finally {
      globalThis.fetch = realFetch;
      if (prevOpenAI !== undefined) process.env.OPENAI_API_KEY = prevOpenAI;
    }
  });
});

/** An agent's voice model (voice.model): used by its first speech service, checked, previewed. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentVoiceProblem } from "@polpo-ai/core";
import { synthesizeSpeech } from "../tools/audio-tools.js";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function recordTts() {
  const bodies: Array<{ url: string; body: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    bodies.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "audio/mpeg" } });
  }));
  return bodies;
}

describe("the agent's voice model", () => {
  it("ElevenLabs speaks with the chosen model and voice, else its default", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
    const calls = recordTts();
    await synthesizeSpeech("Ciao", undefined, undefined, "it", { name: "JfznbVXrGXYh0gZo9Lcp", provider: "elevenlabs", model: "eleven_v4" });
    expect(calls[0]!.url).toContain("/text-to-speech/JfznbVXrGXYh0gZo9Lcp");
    expect(calls[0]!.body.model_id).toBe("eleven_v4");
    await synthesizeSpeech("Ciao", undefined, undefined, "it", { name: "JfznbVXrGXYh0gZo9Lcp", provider: "elevenlabs" });
    expect(calls[1]!.body.model_id).toBe("eleven_multilingual_v2");
  });

  it("a fallback service does not get the first one's model", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
    const calls = recordTts();
    await synthesizeSpeech("Ciao", undefined, undefined, "it", { provider: "openai", model: "tts-1-hd" });
    expect(calls[0]!.body.model_id).toBe("eleven_multilingual_v2");
  });

  it("is checked", () => {
    expect(agentVoiceProblem({ model: "eleven_v4" })).toBeUndefined();
    expect(agentVoiceProblem({ model: "eleven v4" })).toMatch(/voice.model/);
  });
});

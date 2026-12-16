import { describe, expect, test, vi } from "vitest";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { AgentConfig } from "@polpo-ai/core";
import { VOICE_CALL_DEFAULTS, callVoiceId, startVoiceCall } from "../voice-call/session.js";
import { voiceCallRoutes } from "../server/routes/voice-calls.js";

const tokenFetch = () => vi.fn(async (url: string) => new Response(JSON.stringify({ token: url.endsWith("realtime_scribe") ? "stt-1" : "tts-1" }), { status: 200 }));
const agent = (over: Partial<AgentConfig> = {}): AgentConfig => ({ name: "atlas", role: "r", voiceCall: { enabled: true }, ...over } as AgentConfig);

describe("voice call session", () => {
  test("mints both single-use tokens with the agent's key and returns the call's settings", async () => {
    const fetchFn = tokenFetch();
    const s = await startVoiceCall({ agent: agent({ voiceCall: { enabled: true, language: "en", silenceSecs: 1 } }), name: "atlas", apiKey: async () => "xi-key", fetchFn });
    expect(s).toMatchObject({ agent: "atlas", sttToken: "stt-1", ttsToken: "tts-1", language: "en", silenceSecs: 1, ttsModel: VOICE_CALL_DEFAULTS.ttsModel, sttModel: "scribe_v2_realtime" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const [url, init] = fetchFn.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toMatch(/^https:\/\/api\.elevenlabs\.io\/v1\/single-use-token\/(realtime_scribe|tts_websocket)$/);
    expect((init.headers as Record<string, string>)["xi-api-key"]).toBe("xi-key");
    // the key itself is never in the answer
    expect(JSON.stringify(s)).not.toContain("xi-key");
  });

  test("refuses when calls are off, there is no key, or ElevenLabs says no", async () => {
    await expect(startVoiceCall({ agent: agent({ voiceCall: { enabled: false } }), name: "atlas", apiKey: async () => "k", fetchFn: tokenFetch() })).rejects.toMatchObject({ status: 409, code: "voice_call_off" });
    await expect(startVoiceCall({ agent: agent(), name: "atlas", apiKey: async () => undefined, fetchFn: tokenFetch() })).rejects.toMatchObject({ status: 400, code: "no_voice_key" });
    await expect(startVoiceCall({ agent: undefined, name: "nobody", apiKey: async () => "k", fetchFn: tokenFetch() })).rejects.toMatchObject({ status: 404 });
    const refused = vi.fn(async () => new Response(JSON.stringify({ detail: { message: "quota" } }), { status: 401 }));
    await expect(startVoiceCall({ agent: agent(), name: "atlas", apiKey: async () => "k", fetchFn: refused })).rejects.toMatchObject({ status: 502, code: "voice_token_failed" });
  });

  test("the voice: its own, else the agent's ElevenLabs voice, else the default", () => {
    expect(callVoiceId(agent({ voiceCall: { enabled: true, voiceId: "own" } }))).toBe("own");
    expect(callVoiceId(agent({ voice: { name: "pNInz6obpgDQGcFmaJgB" } }))).toBe("pNInz6obpgDQGcFmaJgB");
    expect(callVoiceId(agent({ voice: { name: "voiceX", provider: "elevenlabs" } }))).toBe("voiceX");
    expect(callVoiceId(agent({ voice: { name: "onyx" } }))).toBe(VOICE_CALL_DEFAULTS.voiceId);
  });

  test("routes: session and one more TTS token", async () => {
    const app = new OpenAPIHono();
    app.route("/voice-calls", voiceCallRoutes(() => ({ agent: async (n) => (n === "atlas" ? agent() : undefined), apiKey: async () => "k", fetchFn: tokenFetch() })));
    const s = await app.request("/voice-calls/atlas/session", { method: "POST" });
    expect(s.status).toBe(200);
    expect(((await s.json()) as { data: { sttToken: string } }).data.sttToken).toBe("stt-1");
    const t = await app.request("/voice-calls/atlas/tts-token", { method: "POST" });
    expect(((await t.json()) as { data: { ttsToken: string } }).data.ttsToken).toBe("tts-1");
    expect((await app.request("/voice-calls/nobody/session", { method: "POST" })).status).toBe(404);
  });
});

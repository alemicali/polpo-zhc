/**
 * Realtime voice calls with an agent from the chat (docs/chat-voice.md):
 * POST /voice-calls/{agent}/session mints the call's single-use ElevenLabs tokens.
 */
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { AgentConfig } from "@polpo-ai/core";
import { VoiceCallError, startVoiceCall, voiceCallTtsToken } from "../../voice-call/session.js";

export interface VoiceCallRoutesDeps {
  agent: (name: string) => Promise<AgentConfig | undefined>;
  /** The agent's ElevenLabs key (its vault, service elevenlabs), else the instance's. */
  apiKey: (agent: string) => Promise<string | undefined>;
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
}

const SessionSchema = z.object({
  agent: z.string(),
  sttToken: z.string().openapi({ description: "Single-use ElevenLabs token for Scribe realtime (15 minutes)" }),
  sttModel: z.string(),
  ttsToken: z.string().openapi({ description: "Single-use ElevenLabs token for the TTS WebSocket (stream-input, 15 minutes)" }),
  voiceId: z.string(),
  ttsModel: z.string(),
  language: z.string(),
  silenceSecs: z.number(),
});
const ErrorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string() });

export function voiceCallRoutes(getDeps: () => VoiceCallRoutesDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  app.openapi(createRoute({
    method: "post", path: "/{agent}/session", tags: ["Voice calls"], summary: "Start a voice call with an agent",
    description: "Single-use ElevenLabs tokens for a realtime voice call from the chat: the browser hears with Scribe realtime and speaks with the TTS WebSocket; the turns are chat turns sent with `voice: true`. The agent's voiceCall must be enabled; the ElevenLabs key is its vault's (service elevenlabs) or ELEVENLABS_API_KEY and never leaves the server.",
    request: { params: z.object({ agent: z.string().min(1) }) },
    responses: {
      200: { content: { "application/json": { schema: z.object({ ok: z.literal(true), data: SessionSchema }) } }, description: "The call's tokens and settings" },
      400: { content: { "application/json": { schema: ErrorSchema } }, description: "No ElevenLabs key" },
      404: { content: { "application/json": { schema: ErrorSchema } }, description: "No such agent" },
      409: { content: { "application/json": { schema: ErrorSchema } }, description: "Voice calls are off for the agent" },
      502: { content: { "application/json": { schema: ErrorSchema } }, description: "ElevenLabs refused a token" },
    },
  }), async (c) => {
    const { agent } = c.req.valid("param");
    const deps = getDeps();
    try {
      const data = await startVoiceCall({ agent: await deps.agent(agent), name: agent, apiKey: deps.apiKey, ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) });
      return c.json({ ok: true as const, data }, 200);
    } catch (err) {
      if (err instanceof VoiceCallError) return c.json({ ok: false as const, error: err.message, code: err.code }, err.status as 400);
      throw err;
    }
  });
  app.openapi(createRoute({
    method: "post", path: "/{agent}/tts-token", tags: ["Voice calls"], summary: "Another TTS token for a voice call",
    description: "A single-use ElevenLabs token for one more TTS WebSocket of a running call (each spoken reply opens its own; a token serves one connection, 15 minutes).",
    request: { params: z.object({ agent: z.string().min(1) }) },
    responses: {
      200: { content: { "application/json": { schema: z.object({ ok: z.literal(true), data: z.object({ ttsToken: z.string() }) }) } }, description: "The token" },
      400: { content: { "application/json": { schema: ErrorSchema } }, description: "No ElevenLabs key" },
      404: { content: { "application/json": { schema: ErrorSchema } }, description: "No such agent" },
      409: { content: { "application/json": { schema: ErrorSchema } }, description: "Voice calls are off for the agent" },
      502: { content: { "application/json": { schema: ErrorSchema } }, description: "ElevenLabs refused the token" },
    },
  }), async (c) => {
    const { agent } = c.req.valid("param");
    const deps = getDeps();
    try {
      const ttsToken = await voiceCallTtsToken({ agent: await deps.agent(agent), name: agent, apiKey: deps.apiKey, ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) });
      return c.json({ ok: true as const, data: { ttsToken } }, 200);
    } catch (err) {
      if (err instanceof VoiceCallError) return c.json({ ok: false as const, error: err.message, code: err.code }, err.status as 400);
      throw err;
    }
  });
  return app;
}

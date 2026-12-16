/**
 * The voice protocol's ElevenLabs side (docs/agent-endpoints.md, "Voice"): an ElevenLabs agent
 * whose "custom LLM" is the endpoint's OpenAI-compatible address. ElevenLabs does speech
 * recognition, turn-taking, interruptions and the voice; the endpoint's agent answers.
 *
 * Who is speaking never comes from the browser: Polpo mints a user token for each call and hands it
 * to the conversation as the `polpo_token` dynamic variable; ElevenLabs sends it back on every turn
 * in the `x-polpo-token` header, and the endpoint authenticates the turn with it. The ElevenLabs
 * agent requires a signed URL (or a WebRTC token) that only Polpo can ask for, with its API key.
 */
import type { EndpointVoice } from "./types.js";

export const ELEVENLABS_API = "https://api.elevenlabs.io";
/** The dynamic variable carrying the call's user token, and the header it comes back in. */
export const VOICE_TOKEN_VARIABLE = "polpo_token";
export const VOICE_TOKEN_HEADER = "x-polpo-token";
/** Marks a turn as spoken: the reply is said aloud (short, no markdown) and slow tools get the filler. */
export const VOICE_TURN_HEADER = "x-polpo-voice";

export class ElevenLabsError extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = "ElevenLabsError"; }
}

export interface ElevenLabsAgentSpec {
  name: string;
  /** Base URL of the custom LLM: ElevenLabs posts to <llmUrl>/chat/completions. */
  llmUrl: string;
  /** The endpoint id, as the model id ElevenLabs sends. */
  model: string;
  voice: EndpointVoice;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The ElevenLabs agent definition for an endpoint (create and update send the same). */
export function agentBody(spec: ElevenLabsAgentSpec): Record<string, unknown> {
  const v = spec.voice;
  return {
    name: spec.name,
    tags: ["polpo", "agent-endpoint"],
    conversation_config: {
      agent: {
        first_message: v.firstMessage ?? "",
        language: v.language,
        dynamic_variables: { dynamic_variable_placeholders: { [VOICE_TOKEN_VARIABLE]: "" } },
        prompt: {
          // the brain is the endpoint's agent: ElevenLabs' own prompt is not used
          prompt: "",
          llm: "custom-llm",
          custom_llm: {
            url: spec.llmUrl,
            model_id: spec.model,
            api_type: "chat_completions",
            request_headers: {
              [VOICE_TOKEN_HEADER]: { variable_name: VOICE_TOKEN_VARIABLE },
              [VOICE_TURN_HEADER]: "1",
            },
          },
        },
      },
      tts: {
        ...(v.voiceId ? { voice_id: v.voiceId } : {}),
        ...(v.ttsModel ? { model_id: v.ttsModel } : {}),
      },
      conversation: { max_duration_seconds: v.maxDurationSeconds },
    },
    platform_settings: {
      // a conversation starts only from a signed URL or token Polpo asks for
      auth: { enable_auth: true },
    },
  };
}

async function call(fetchFn: FetchLike, apiKey: string, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchFn(`${ELEVENLABS_API}${path}`, {
      method,
      headers: { "xi-api-key": apiKey, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new ElevenLabsError(`ElevenLabs is unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as { detail?: unknown };
      if (j.detail) detail = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail).slice(0, 300);
    } catch { /* raw text */ }
    const why = res.status === 401 ? "the ElevenLabs API key is not valid" : `HTTP ${res.status}${detail ? `: ${detail}` : ""}`;
    throw new ElevenLabsError(`ElevenLabs refused ${method} ${path.split("?")[0]}: ${why}`, res.status);
  }
  if (!text) return {};
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
}

/** Create the endpoint's ElevenLabs agent, or update it in place (recreated when it was deleted there). */
export async function upsertAgent(fetchFn: FetchLike, apiKey: string, spec: ElevenLabsAgentSpec): Promise<string> {
  const body = agentBody(spec);
  if (spec.voice.agentId) {
    try {
      await call(fetchFn, apiKey, "PATCH", `/v1/convai/agents/${encodeURIComponent(spec.voice.agentId)}`, body);
      return spec.voice.agentId;
    } catch (err) {
      if (!(err instanceof ElevenLabsError) || err.status !== 404) throw err;
    }
  }
  const created = await call(fetchFn, apiKey, "POST", "/v1/convai/agents/create", body);
  const id = created.agent_id;
  if (typeof id !== "string" || !id) throw new ElevenLabsError("ElevenLabs created the agent but returned no agent_id");
  return id;
}

export async function deleteAgent(fetchFn: FetchLike, apiKey: string, agentId: string): Promise<void> {
  try {
    await call(fetchFn, apiKey, "DELETE", `/v1/convai/agents/${encodeURIComponent(agentId)}`);
  } catch (err) {
    if (err instanceof ElevenLabsError && err.status === 404) return;
    throw err;
  }
}

/** What a client needs to start the call: a WebSocket signed URL and a WebRTC token (both short-lived). */
export async function startCredentials(fetchFn: FetchLike, apiKey: string, agentId: string, participant?: string): Promise<{ signedUrl: string; conversationToken: string; conversationId?: string }> {
  const q = `agent_id=${encodeURIComponent(agentId)}`;
  const [signed, token] = await Promise.all([
    call(fetchFn, apiKey, "GET", `/v1/convai/conversation/get-signed-url?${q}`),
    call(fetchFn, apiKey, "GET", `/v1/convai/conversation/token?${q}${participant ? `&participant_name=${encodeURIComponent(participant)}` : ""}`),
  ]);
  if (typeof signed.signed_url !== "string" || typeof token.token !== "string") throw new ElevenLabsError("ElevenLabs returned no signed URL or conversation token");
  return {
    signedUrl: signed.signed_url,
    conversationToken: token.token,
    ...(typeof token.conversation_id === "string" ? { conversationId: token.conversation_id } : {}),
  };
}

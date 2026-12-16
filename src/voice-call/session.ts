/**
 * A realtime voice call with an agent from the chat (docs/chat-voice.md): the browser hears with
 * ElevenLabs Scribe realtime and speaks with ElevenLabs' TTS WebSocket, each with a single-use
 * token minted here from the agent's ElevenLabs key (never sent to the browser). The turns are
 * ordinary chat turns of the conversation, marked spoken (`voice: true` on /v1/chat/completions).
 */
import type { AgentConfig, AgentVoiceCall } from "@polpo-ai/core";

export const VOICE_CALL_DEFAULTS = {
  language: "it",
  ttsModel: "eleven_flash_v2_5",
  sttModel: "scribe_v2_realtime",
  silenceSecs: 0.6,
  /** ElevenLabs' default multilingual voice. */
  voiceId: "cjVigY5qzO86Huf0OWal",
} as const;

/** What the browser needs for a call: the tokens (15 minutes, one use each) and the call's settings. */
export interface VoiceCallSession {
  agent: string;
  sttToken: string;
  sttModel: string;
  ttsToken: string;
  voiceId: string;
  ttsModel: string;
  language: string;
  silenceSecs: number;
}

export class VoiceCallError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const ELEVENLABS_ID = /^[A-Za-z0-9]{20}$/;

/** The voice a call speaks with: its own, else the agent's when it is an ElevenLabs one, else the default. */
export function callVoiceId(agent: Pick<AgentConfig, "voice" | "voiceCall">): string {
  if (agent.voiceCall?.voiceId) return agent.voiceCall.voiceId;
  const v = agent.voice;
  if (v?.name && (v.provider === "elevenlabs" || (!v.provider && ELEVENLABS_ID.test(v.name)))) return v.name;
  return VOICE_CALL_DEFAULTS.voiceId;
}

async function singleUseToken(fetchFn: FetchLike, apiKey: string, kind: "realtime_scribe" | "tts_websocket"): Promise<string> {
  const res = await fetchFn(`https://api.elevenlabs.io/v1/single-use-token/${kind}`, {
    method: "POST",
    headers: { "xi-api-key": apiKey },
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({})) as { token?: unknown; detail?: { message?: string } | string };
  if (!res.ok || typeof body.token !== "string") {
    const why = typeof body.detail === "string" ? body.detail : body.detail?.message;
    throw new VoiceCallError(`ElevenLabs refused a ${kind} token (HTTP ${res.status}${why ? `: ${why}` : ""})`, 502, "voice_token_failed");
  }
  return body.token;
}

interface CallDeps {
  agent: AgentConfig | undefined;
  name: string;
  apiKey: (agent: string) => Promise<string | undefined>;
  fetchFn?: FetchLike;
}

/** The agent's call settings and ElevenLabs key: its voice call must be on and a key reachable. */
async function callKey(o: CallDeps): Promise<{ a: AgentConfig; call: AgentVoiceCall; key: string }> {
  const a = o.agent;
  if (!a) throw new VoiceCallError(`No agent "${o.name}"`, 404, "agent_not_found");
  const call: AgentVoiceCall | undefined = a.voiceCall;
  if (!call?.enabled) throw new VoiceCallError(`Voice calls are off for "${a.name}": turn them on in its Voice settings (voiceCall.enabled)`, 409, "voice_call_off");
  const key = await o.apiKey(a.name).catch(() => undefined);
  if (!key) throw new VoiceCallError(`No ElevenLabs API key: put it in the vault of "${a.name}" (service elevenlabs, field key) or set ELEVENLABS_API_KEY`, 400, "no_voice_key");
  return { a, call, key };
}

/** Another TTS token for the call (each reply opens its own TTS WebSocket; a token serves one). */
export async function voiceCallTtsToken(o: CallDeps): Promise<string> {
  const { key } = await callKey(o);
  return singleUseToken(o.fetchFn ?? fetch, key, "tts_websocket");
}

/** Start a call with an agent: its voice call must be on and an ElevenLabs key reachable. */
export async function startVoiceCall(o: CallDeps): Promise<VoiceCallSession> {
  const { a, call, key } = await callKey(o);
  const fetchFn = o.fetchFn ?? fetch;
  const [sttToken, ttsToken] = await Promise.all([singleUseToken(fetchFn, key, "realtime_scribe"), singleUseToken(fetchFn, key, "tts_websocket")]);
  return {
    agent: a.name,
    sttToken,
    sttModel: VOICE_CALL_DEFAULTS.sttModel,
    ttsToken,
    voiceId: callVoiceId(a),
    ttsModel: call.ttsModel ?? VOICE_CALL_DEFAULTS.ttsModel,
    language: call.language ?? VOICE_CALL_DEFAULTS.language,
    silenceSecs: call.silenceSecs ?? VOICE_CALL_DEFAULTS.silenceSecs,
  };
}

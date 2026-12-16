# Voice calls from the chat

Talk with an agent live from the dashboard's chat. While the call is on, what you say becomes a turn of the open conversation and the agent's reply is spoken as it is written. Text and voice share one conversation: you can type, call, and type again.

## How it works

The browser only hears and speaks; the turns run on the Polpo server like any chat turn, with the agent's tools, memory and vault.

1. **Start**: the call button in the composer calls `POST /api/v1/voice-calls/{agent}/session`. The server takes the ElevenLabs key (the agent's vault, service `elevenlabs`, field `key`, else `ELEVENLABS_API_KEY`) and returns two single-use tokens (15 minutes): one for Scribe realtime (speech to text), one for the TTS WebSocket (text to speech), with the call's settings. The key never reaches the browser.
2. **You speak**: Scribe realtime transcribes the microphone; when you stop for `silenceSecs` it commits the utterance, which is sent to `/v1/chat/completions` with `agent` and `voice: true`.
3. **The agent answers**: a spoken turn tells the agent its reply is read aloud (short, plain speech, no markdown) and runs on the call's engine when it has one. The reply's text streams to ElevenLabs' TTS WebSocket a sentence at a time and its audio plays as it arrives. Each reply opens its own TTS connection with a fresh token (`POST /api/v1/voice-calls/{agent}/tts-token`, fetched ahead).
4. **Interrupting**: when you speak over the reply, the voice stops and the turn is stopped (the chat's abort). What you say becomes the next turn.

The call bar shows the state (listening, thinking, speaking), what you are saying, and the delay from the end of what you said to the first word of the reply.

## Settings

Per agent, `voiceCall` (Agent → Tools → Voice calls; REST `PATCH /api/v1/agents/{name}`; MCP `polpo_agent_update`; Polpo chat `update_agent`):

| Field | Default | |
|---|---|---|
| `enabled` | `false` | Shows the call button in its chats. |
| `voiceId` | its voice | An ElevenLabs voice id; default: the agent's voice when it is an ElevenLabs one, else ElevenLabs' default. |
| `language` | `it` | ISO 639-1, for transcription and speech. |
| `ttsModel` | `eleven_flash_v2_5` | ElevenLabs speech model (Flash is the fastest). |
| `silenceSecs` | `0.6` | Silence that ends what you say (0.3–3). |
| `engine` | the agent's | The engine of spoken turns over the agent's, a profile id or `{ profile?, gateway?, model?, params? }`, e.g. `{ "model": "openai-codex:gpt-6-luna", "params": { "effort": "minimal" } }`. It must run on Polpo's engine; checked on save. |

`null` turns voice calls off and clears the settings.

## API

- `POST /api/v1/voice-calls/{agent}/session` → `{ sttToken, sttModel, ttsToken, voiceId, ttsModel, language, silenceSecs }`. `409 voice_call_off` when the agent's calls are off, `400 no_voice_key` without an ElevenLabs key, `502 voice_token_failed` when ElevenLabs refuses.
- `POST /api/v1/voice-calls/{agent}/tts-token` → `{ ttsToken }`, one more TTS connection.
- `POST /v1/chat/completions` with `voice: true` (agent mode): a spoken turn. Spoken turns wait up to 8 s for an interrupted turn of the same chat to let go (`x-polpo-lease-wait`).
- SDK: `client.startVoiceCall(agent)`, `client.voiceCallTtsToken(agent)`, `chatCompletionsStream({ agent, voice: true, … })`; types `AgentVoiceCall`, `VoiceCallSession` (also from `@polpo-ai/react`).

## Calls from outside

For phone numbers, apps and websites, an [agent endpoint](agent-endpoints.md#protocols) with the `voice` protocol runs the call through ElevenLabs Agents instead. The chat's voice call needs no public address: the browser talks to ElevenLabs and to your Polpo server directly.

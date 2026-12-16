/**
 * A realtime voice call with an agent from the chat (docs/chat-voice.md). The browser only hears
 * and speaks: ElevenLabs Scribe realtime turns the microphone into text (a committed utterance is
 * sent as a chat turn marked spoken), and each reply is streamed to ElevenLabs' TTS WebSocket as
 * it is written and played as it arrives. Both use single-use tokens minted by the Polpo server;
 * the ElevenLabs key never reaches the browser. Speaking over the agent stops it (barge-in).
 */
import { CommitStrategy, RealtimeEvents, Scribe } from "@elevenlabs/client";
import type { VoiceCallSession } from "@polpo-ai/react";

export type VoiceCallState = "connecting" | "listening" | "thinking" | "speaking" | "ended" | "error";

export interface VoiceCallCallbacks {
  onState: (state: VoiceCallState, detail?: string) => void;
  /** What the user is saying, live (empty when they stop). */
  onPartial: (text: string) => void;
  /** A finished utterance: send it as a spoken chat turn. */
  onUtterance: (text: string) => void;
  /** The user spoke over a reply: stop the running turn. */
  onBargeIn: () => void;
  /** Milliseconds from the end of an utterance to the first audio of the reply. */
  onLatency?: (ms: number) => void;
  /** A fresh single-use TTS token (each reply opens its own TTS WebSocket). */
  ttsToken: () => Promise<string>;
}

type ScribeConnection = ReturnType<typeof Scribe.connect>;

const PCM_RATE = 24_000;
/** Characters of live transcript that count as the user speaking over a reply (echo stays below). */
const BARGE_IN_CHARS = 3;

/** Text fit to be spoken: markdown, links and code removed. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_~#>|]/g, "")
    .replace(/[ \t]+/g, " ");
}

/**
 * The part of `pending` ready to be spoken now: up to the last sentence end, or a comma once it
 * is long enough. "" when nothing is complete yet.
 */
export function readyChunk(pending: string): string {
  let end = -1;
  const sentence = /[.!?…;:\n](?=\s|$)/g;
  for (let m = sentence.exec(pending); m; m = sentence.exec(pending)) end = m.index + 1;
  if (end < 0 && pending.length >= 60) {
    const comma = pending.lastIndexOf(", ");
    if (comma > 20) end = comma + 1;
  }
  return end > 0 ? pending.slice(0, end) : "";
}

/** One reply: its TTS WebSocket, the text sent so far, the audio scheduled. */
class Reply {
  sent = 0;
  ended = false;
  final = false;
  private ws: WebSocket | undefined;
  private queue: string[] = [];
  private open = false;

  private readonly call: VoiceCallController;

  constructor(call: VoiceCallController, token: Promise<string>) {
    this.call = call;
    void token.then((t) => this.connect(t)).catch((err) => call.fail(`voice: ${err instanceof Error ? err.message : String(err)}`));
  }

  private connect(token: string): void {
    if (this.ended && this.queue.length === 0 && this.sent === 0) return;
    const s = this.call.session;
    const q = new URLSearchParams({
      model_id: s.ttsModel,
      output_format: `pcm_${PCM_RATE}`,
      single_use_token: token,
      inactivity_timeout: "60",
      ...(s.ttsModel.includes("flash") || s.ttsModel.includes("turbo") ? { language_code: s.language } : {}),
    });
    const ws = new WebSocket(`wss://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(s.voiceId)}/stream-input?${q}`);
    this.ws = ws;
    ws.onopen = () => {
      this.open = true;
      ws.send(JSON.stringify({ text: " ", generation_config: { chunk_length_schedule: [50, 90, 120, 150] } }));
      for (const m of this.queue.splice(0)) ws.send(m);
    };
    ws.onmessage = (ev) => {
      let msg: { audio?: string | null; isFinal?: boolean | null };
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.audio) this.call.play(msg.audio);
      if (msg.isFinal) { this.final = true; this.call.replyDone(this); }
    };
    ws.onclose = () => { this.final = true; this.call.replyDone(this); };
  }

  private send(payload: Record<string, unknown>): void {
    const m = JSON.stringify(payload);
    if (this.open && this.ws?.readyState === WebSocket.OPEN) this.ws.send(m);
    else this.queue.push(m);
  }

  /** The reply's whole text so far: what is new and complete goes to the voice. */
  push(full: string): void {
    if (this.ended) return;
    if (full.length < this.sent) this.sent = 0;
    const chunk = readyChunk(full.slice(this.sent));
    if (!chunk) return;
    this.sent += chunk.length;
    const text = speakable(chunk);
    if (text.trim()) this.send({ text: `${text.trim()} `, flush: true });
  }

  /** The reply is written: speak the rest and let the voice finish. */
  end(full: string): void {
    if (this.ended) return;
    const rest = speakable(full.slice(Math.min(this.sent, full.length))).trim();
    this.sent = full.length;
    if (rest) this.send({ text: `${rest} `, flush: true });
    this.ended = true;
    this.send({ text: "" });
  }

  close(): void {
    this.ended = true;
    this.final = true;
    try { this.ws?.close(); } catch { /* already closed */ }
  }
}

export class VoiceCallController {
  private scribe: ScribeConnection | undefined;
  private audio: AudioContext | undefined;
  private sources = new Set<AudioBufferSourceNode>();
  private playUntil = 0;
  private reply: Reply | undefined;
  private spareToken: Promise<string> | undefined;
  private state: VoiceCallState = "connecting";
  private committedAt = 0;
  private stopped = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  readonly session: VoiceCallSession;
  private readonly cb: VoiceCallCallbacks;

  constructor(session: VoiceCallSession, cb: VoiceCallCallbacks) {
    this.session = session;
    this.cb = cb;
  }

  /** Open the microphone and the transcriber. Call from a click (the browser's audio needs it). */
  async start(): Promise<void> {
    this.audio = new AudioContext();
    await this.audio.resume().catch(() => undefined);
    this.spareToken = Promise.resolve(this.session.ttsToken);
    const s = this.session;
    const scribe = Scribe.connect({
      token: s.sttToken,
      modelId: s.sttModel,
      commitStrategy: CommitStrategy.VAD,
      vadSilenceThresholdSecs: s.silenceSecs,
      languageCode: s.language,
      microphone: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.scribe = scribe;
    scribe.on(RealtimeEvents.SESSION_STARTED, () => this.setState("listening"));
    scribe.on(RealtimeEvents.PARTIAL_TRANSCRIPT, (m) => {
      const text = m.text?.trim() ?? "";
      this.cb.onPartial(text);
      if (text.length >= BARGE_IN_CHARS && (this.state === "speaking" || this.state === "thinking")) this.bargeIn();
    });
    scribe.on(RealtimeEvents.COMMITTED_TRANSCRIPT, (m) => {
      const text = m.text?.trim() ?? "";
      this.cb.onPartial("");
      if (!text) return;
      if (this.state === "speaking" || this.state === "thinking") this.bargeIn();
      this.committedAt = performance.now();
      this.setState("thinking");
      this.cb.onUtterance(text);
    });
    const failed = (m: { error?: string; message?: string } | undefined) => this.fail(m?.error ?? m?.message ?? "the transcriber stopped");
    scribe.on(RealtimeEvents.AUTH_ERROR, failed);
    scribe.on(RealtimeEvents.ERROR, failed);
    scribe.on(RealtimeEvents.CLOSE, () => { if (!this.stopped) this.fail("the transcriber closed"); });
  }

  /** A spoken turn was sent: its reply starts (its voice connection opens now, ready for the text). */
  beginReply(): void {
    this.reply?.close();
    const token = this.spareToken ?? this.cb.ttsToken();
    // the next reply's token, fetched while this one plays
    this.spareToken = this.cb.ttsToken();
    this.spareToken.catch(() => undefined);
    this.reply = new Reply(this, token);
  }

  pushReply(full: string): void { this.reply?.push(full); }

  endReply(full: string): void {
    const r = this.reply;
    if (!r) return;
    r.end(full);
    // nothing was said at all (an empty or tool-only answer): back to listening
    if (!full.trim()) { r.close(); this.replyDone(r); }
  }

  /** Base64 PCM (16-bit, 24 kHz mono) scheduled right after what is already playing. */
  play(b64: string): void {
    const ctx = this.audio;
    if (!ctx || this.stopped) return;
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const samples = new Int16Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 2));
    if (!samples.length) return;
    const buffer = ctx.createBuffer(1, samples.length, PCM_RATE);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) ch[i] = samples[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const at = Math.max(ctx.currentTime + 0.02, this.playUntil);
    src.start(at);
    this.playUntil = at + buffer.duration;
    this.sources.add(src);
    src.onended = () => { this.sources.delete(src); this.checkIdle(); };
    if (this.state !== "speaking") {
      if (this.committedAt) this.cb.onLatency?.(Math.round(performance.now() - this.committedAt));
      this.committedAt = 0;
      this.setState("speaking");
    }
  }

  /** The reply's voice has all its audio: back to listening once it has played. */
  replyDone(r: Reply): void {
    if (r !== this.reply) return;
    this.checkIdle();
  }

  private checkIdle(): void {
    if (this.stopped || !this.reply?.final || this.sources.size > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.sources.size === 0 && this.reply?.final && this.state !== "listening") this.setState("listening");
    }, 150);
  }

  /** Stop the voice now (the user spoke, or the call ended). */
  silence(): void {
    this.reply?.close();
    this.reply = undefined;
    for (const s of this.sources) { try { s.stop(); } catch { /* not started */ } }
    this.sources.clear();
    this.playUntil = 0;
  }

  private bargeIn(): void {
    this.silence();
    this.setState("listening");
    this.cb.onBargeIn();
  }

  fail(detail: string): void {
    if (this.stopped) return;
    this.stop();
    this.state = "error";
    this.cb.onState("error", detail);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.idleTimer);
    this.silence();
    try { this.scribe?.close(); } catch { /* already closed */ }
    void this.audio?.close().catch(() => undefined);
    this.setState("ended");
  }

  private setState(state: VoiceCallState): void {
    if (this.state === state || (this.stopped && state !== "ended")) return;
    this.state = state;
    this.cb.onState(state);
  }
}

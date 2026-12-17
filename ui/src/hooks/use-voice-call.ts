/**
 * The voice call of the chat (docs/chat-voice.md): spoken turns are ordinary turns of this chat,
 * sent with `voice: true`; their replies are spoken as they are written.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { usePolpo } from "@polpo-ai/react";
import { useChatActions, useChatState } from "@/hooks/chat-context";
import { VoiceCallController, type VoiceCallState } from "@/lib/voice-call";

export interface VoiceCall {
  active: boolean;
  state: VoiceCallState;
  partial: string;
  latencyMs: number | null;
  start: () => Promise<void>;
  end: () => void;
}


/** A voice call with `agent` in the open chat; null agent: no call. */
export function useVoiceCall(agent: string | null): VoiceCall {
  const { client } = usePolpo();
  const { send, stop } = useChatActions();
  const { messages, isLoading } = useChatState();
  const [state, setState] = useState<VoiceCallState>("ended");
  const [partial, setPartial] = useState("");
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  /** A call is open (the controller exists). */
  const [inCall, setInCall] = useState(false);
  const ctrl = useRef<VoiceCallController | null>(null);
  /** A spoken turn's reply is being voiced. */
  const replying = useRef(false);
  /** The chat's length when that turn was sent: its reply is a message after it. */
  const sentAt = useRef(0);
  const messageCount = useRef(0);
  const loadingRef = useRef(isLoading);
  useEffect(() => {
    loadingRef.current = isLoading;
  }, [isLoading]);
  const lastAssistant = useRef("");

  const end = useCallback(() => {
    ctrl.current?.stop();
    ctrl.current = null;
    replying.current = false;
    setInCall(false);
    setPartial("");
  }, []);

  const start = useCallback(async () => {
    if (!agent || ctrl.current) return;
    setState("connecting");
    setLatencyMs(null);
    try {
      const session = await client.startVoiceCall(agent);
      const c = new VoiceCallController(session, {
        onState: (s, detail) => {
          setState(s);
          if (s === "error") {
            toast.error("Voice call stopped", { description: detail });
            ctrl.current = null;
            setInCall(false);
          }
        },
        onPartial: setPartial,
        onLatency: setLatencyMs,
        onBargeIn: () => {
          replying.current = false;
          if (loadingRef.current) stop();
        },
        onUtterance: (text) => {
          replying.current = true;
          sentAt.current = messageCount.current;
          lastAssistant.current = "";
          c.beginReply();
          void send(text, undefined, undefined, { voice: true }).finally(() => {
            if (!replying.current || ctrl.current !== c) return;
            replying.current = false;
            c.endReply(lastAssistant.current);
          });
        },
        ttsToken: async () => (await client.voiceCallTtsToken(agent)).ttsToken,
      });
      ctrl.current = c;
      setInCall(true);
      await c.start();
    } catch (err) {
      ctrl.current?.stop();
      ctrl.current = null;
      setInCall(false);
      setState("error");
      toast.error("Could not start the voice call", { description: err instanceof Error ? err.message : String(err) });
    }
  }, [agent, client, send, stop]);

  // the reply being written goes to the voice as it grows
  useEffect(() => {
    messageCount.current = messages.length;
    if (!replying.current || messages.length <= sentAt.current) return;
    const last = messages[messages.length - 1];
    if (!last || last.role !== "assistant") return;
    lastAssistant.current = last.content;
    ctrl.current?.pushReply(last.content);
  }, [messages]);

  // another agent or chat: the call ends; and when leaving the page
  useEffect(() => end, [agent, end]);

  const active = inCall && state !== "ended" && state !== "error";
  return { active, state, partial, latencyMs, start, end };
}

/**
 * Follow a chat turn while it is written, without being in its conversation: the text and the tool
 * calls so far, from the start of the turn (GET /v1/chat/completions/resume/<turnId> replays it and
 * goes on live). Used for an agent answering another one.
 */
import { useEffect, useRef, useState } from "react";
import type { MessageSegment } from "@/hooks/use-polpo";
import type { ToolCallInfo } from "@/components/ai-elements/tool-summary";
import { apiUrl, config } from "@/lib/config";

interface LiveChunk {
  choices?: Array<{
    delta?: { content?: string };
    thinking?: string;
    tool_call?: ToolCallInfo;
    turn?: unknown;
    steer_applied?: unknown;
  }>;
}

/** Add one chunk of a turn to the segments so far (a new array when something changed). */
export function applyLiveChunk(segments: MessageSegment[], chunk: LiveChunk): MessageSegment[] {
  const choice = chunk.choices?.[0];
  if (!choice) return segments;
  let next = segments;
  const append = (type: "text" | "thinking", content: string) => {
    const last = next.at(-1);
    next = last?.type === type
      ? [...next.slice(0, -1), { ...last, content: last.content + content }]
      : [...next, { type, content }];
  };
  if (choice.thinking) append("thinking", choice.thinking);
  if (choice.delta?.content) append("text", choice.delta.content);
  const call = choice.tool_call;
  if (call?.id) {
    const at = next.findIndex((s) => s.type === "tool" && s.tool.id === call.id);
    if (at < 0) next = [...next, { type: "tool", tool: { ...call } }];
    else {
      const known = (next[at] as { type: "tool"; tool: ToolCallInfo }).tool;
      const given = Object.fromEntries(Object.entries(call).filter(([, v]) => v !== undefined));
      next = next.map((s, i) => (i === at ? { type: "tool", tool: { ...known, ...given } as ToolCallInfo } : s));
    }
  }
  return next;
}

/** How often the text on screen moves on: a turn writes faster than that. */
const PAINT_MS = 80;

export function useLiveTurn(turnId: string | undefined, onEnd?: () => void): { segments: MessageSegment[]; live: boolean } {
  const [state, setState] = useState<{ turnId?: string; segments: MessageSegment[]; ended: boolean }>({ segments: [], ended: false });
  const onEndRef = useRef(onEnd);
  useEffect(() => { onEndRef.current = onEnd; }, [onEnd]);

  useEffect(() => {
    if (!turnId) return;
    const abort = new AbortController();
    let segments: MessageSegment[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const paint = () => { timer = undefined; setState({ turnId, segments, ended: false }); };
    const read = async () => {
      const headers = new Headers();
      if (config.apiKey) headers.set("authorization", `Bearer ${config.apiKey}`);
      const response = await fetch(apiUrl(`/v1/chat/completions/resume/${encodeURIComponent(turnId)}`), {
        headers, credentials: "include", signal: abort.signal,
      });
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const data = line.startsWith("data:") ? line.slice(5).trim() : "";
          if (!data || data === "[DONE]") continue;
          try { segments = applyLiveChunk(segments, JSON.parse(data) as LiveChunk); } catch { /* not a chunk */ }
        }
        timer ??= setTimeout(paint, PAINT_MS);
      }
    };
    void read().catch(() => { /* gone: the finished answer comes with the conversation */ }).finally(() => {
      if (timer) clearTimeout(timer);
      if (abort.signal.aborted) return;
      setState({ turnId, segments, ended: true });
      onEndRef.current?.();
    });
    return () => { abort.abort(); if (timer) clearTimeout(timer); };
  }, [turnId]);

  const current = state.turnId === turnId;
  return { segments: current ? state.segments : [], live: !!turnId && !(current && state.ended) };
}

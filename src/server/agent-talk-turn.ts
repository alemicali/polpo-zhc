/**
 * One turn of an agent answering another agent, streamed: whoever opens the conversation (or the
 * asker's chat) follows it while it is written, tool calls included, through the turn registry
 * (GET /v1/chat/completions/resume/<turnId>), as any other chat turn.
 */
import { AGENT_CHAIN_HEADER, internalCallHeaders } from "@polpo-ai/server";
import { readCompletionStream } from "./completion-stream.js";

export interface AgentTurnInput {
  /** undefined: Polpo */
  agent?: string;
  /** "new" for a new conversation */
  sessionId: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  /** The agents already in the exchange. */
  chain: string[];
  signal?: AbortSignal;
  /** The turn is running: where it can be followed. */
  onStart?: (turn: { sessionId: string; turnId?: string }) => void;
}

export interface AgentTurnDeps {
  /** The completions pipeline, in process. */
  request: (request: Request) => Response | Promise<Response>;
  /** Extra headers: the API key, where the conversation came from. */
  headers?: Record<string, string>;
  /** The turn started: an open chat on this session follows it. */
  announce?: (turn: { sessionId: string; turnId: string }) => void;
}

export async function streamAgentTurn(input: AgentTurnInput, deps: AgentTurnDeps): Promise<{ text: string; sessionId: string }> {
  const response = await deps.request(new Request("http://polpo.internal/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-session-id": input.sessionId,
      [AGENT_CHAIN_HEADER]: input.chain.join(","),
      "x-polpo-lease-wait": String(10 * 60 * 1000),
      ...deps.headers,
      ...internalCallHeaders(),
    },
    ...(input.signal ? { signal: input.signal } : {}),
    body: JSON.stringify({ stream: true, ...(input.agent ? { agent: input.agent } : {}), messages: input.messages }),
  }));
  if (!response.ok || !response.body) {
    const payload = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(payload?.error?.message ?? `turn failed (${response.status})`);
  }
  const sessionId = response.headers.get("x-session-id") ?? input.sessionId;
  const turnId = response.headers.get("x-turn-id") ?? undefined;
  input.onStart?.({ sessionId, ...(turnId ? { turnId } : {}) });
  if (turnId) deps.announce?.({ sessionId, turnId });
  const result = await readCompletionStream(response.body, () => {}, { paragraphs: true });
  if (result.error) throw new Error(result.error.message ?? "the turn failed");
  const choice = result.choices[0]!;
  // every turn that ends by itself says how: without it somebody pressed Stop
  if (!choice.finish_reason) throw new Error("the answer was stopped before it was finished");
  return { text: choice.message.content, sessionId };
}

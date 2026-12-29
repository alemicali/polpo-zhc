/**
 * An agent answering another one is a streamed turn (src/server/agent-talk-turn.ts): it can be
 * followed while it runs, and what the asker gets is the same as with the non-streamed answer.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { completionRoutes, streamRegistry } from "@polpo-ai/server";
import { FileSessionStore } from "../stores/file-session-store.js";
import { streamAgentTurn } from "../server/agent-talk-turn.js";
import { mockModel, mockStream, mockTextAndToolCallResponse, mockTextResponse, mockTextStreamEvents, mockToolCallResponse, mockToolCallStreamEvents, mockTurnSequence } from "./helpers/mock-llm.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "polpo-talk-live-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function pipeline(responses: unknown[], extra: Record<string, unknown> = {}) {
  const sessions = new FileSessionStore(dir);
  const seq = mockTurnSequence(responses as never);
  const prompts: any[][] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const app = completionRoutes(() => ({
    getAgents: async () => [{ name: "whatsapp", maxTurns: 3 }],
    getConfig: () => ({ settings: {} }),
    getMemoryStore: () => undefined, getSessionStore: () => sessions, getStore: () => undefined, emit: () => {},
    resolveAgentModel: async () => ({ model: mockModel(), streamOpts: {} }),
    buildAgentPrompt: () => "You are WhatsApp.",
    resolveAgentTools: async () => ({
      tools: [{ name: "find", description: "d", parameters: { type: "object", properties: {} } }],
      executor: async (_n: string, _a: unknown, ctx: { signal?: AbortSignal }) => { signals.push(ctx.signal); return "found"; },
    }),
    streamLLM: (_m: unknown, ctx: { messages: any[] }) => { prompts.push([...ctx.messages]); return seq() as any; },
    ...extra,
  } as any));
  return { app, sessions, prompts, signals };
}
const ask = { agent: "whatsapp", sessionId: "new", chain: ["casa"], messages: [{ role: "user" as const, content: "[casa asks you]\nphotos?" }] };

it("says which turn runs at once; the turn replays tools and text; the answer keeps its paragraphs", async () => {
  const first = mockTextAndToolCallResponse("Let me look.", "find", {});
  const last = mockTextResponse("Three photos.");
  const streams = [
    mockStream([...mockTextStreamEvents("Let me look.", first).filter((e) => e.type === "text_delta"), ...mockToolCallStreamEvents(first)], first),
    mockStream(mockTextStreamEvents("Three photos.", last), last),
  ];
  const { app, sessions, signals } = pipeline([], { streamLLM: () => streams.shift() });
  const started: Array<{ sessionId: string; turnId?: string }> = [];
  const announced: unknown[] = [];
  const caller = new AbortController();
  const r = await streamAgentTurn({ ...ask, signal: caller.signal, onStart: (t) => started.push(t) }, { request: (q) => app.request(q), announce: (t) => announced.push(t) });
  expect(r.text).toBe("Let me look.\n\nThree photos.");
  expect(started).toEqual([{ sessionId: r.sessionId, turnId: expect.stringMatching(/^turn-/) }]);
  expect(announced).toEqual(started);
  const replay = await (await app.request(`/resume/${started[0]!.turnId}`)).text();
  expect(replay).toContain('"name":"find"');
  expect(replay).toContain('"content":"Three"');
  expect((await sessions.getMessages(r.sessionId)).map((m) => m.role)).toEqual(["user", "assistant"]);
  // the asker's time limit reaches the tools
  expect(signals[0]!.aborted).toBe(false);
  caller.abort();
  expect(signals[0]!.aborted).toBe(true);
});

it("a turn that ends without a word is asked once for the answer; at the step limit it still answers", async () => {
  const silent = pipeline([mockToolCallResponse("find", {}), mockTextResponse(""), mockTextResponse("Nothing new.")]);
  expect((await streamAgentTurn(ask, { request: (q) => silent.app.request(q) })).text).toBe("Nothing new.");
  const busy = pipeline([mockToolCallResponse("find", {}), mockToolCallResponse("find", {}), mockToolCallResponse("find", {}), mockTextResponse("What I have so far.")]);
  expect((await streamAgentTurn(ask, { request: (q) => busy.app.request(q) })).text).toBe("What I have so far.");
});

it("a model that fails, or somebody pressing Stop: the asker is told, never an error as an answer", async () => {
  const broken = pipeline([], { streamLLM: () => { throw new Error("quota exceeded"); } });
  await expect(streamAgentTurn(ask, { request: (q) => broken.app.request(q) })).rejects.toThrow("quota exceeded");
  const stopped = pipeline([mockToolCallResponse("find", {}), mockTextResponse("late")]);
  await expect(streamAgentTurn({ ...ask, onStart: (t) => { streamRegistry.abort(t.turnId!); } }, { request: (q) => stopped.app.request(q) }))
    .rejects.toThrow("the answer was stopped before it was finished");
});

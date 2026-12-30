import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// ── SDK mock: a controllable SSE event buffer ───────────────────────────────
type FakeEvent = { id: string; event: string; data: unknown; timestamp: string };
const sse = vi.hoisted(() => ({
  events: [] as FakeEvent[],
  listeners: new Set<() => void>(),
  push(event: string, data: unknown) {
    sse.events = [...sse.events, { id: String(sse.events.length + 1), event, data, timestamp: new Date().toISOString() }];
    sse.listeners.forEach((l) => l());
  },
}));
vi.mock("@polpo-ai/react", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useEvents: (filter?: string[]) => {
      const all = useSyncExternalStore(
        (cb) => { sse.listeners.add(cb); return () => sse.listeners.delete(cb); },
        () => sse.events,
      );
      return { events: filter?.length ? all.filter((e) => filter.includes(e.event)) : all };
    },
    useAgents: () => ({ agents: [], isLoading: false }),
  };
});
const chat = vi.hoisted(() => ({ loadSession: vi.fn(async () => {}) }));
vi.mock("../src/hooks/chat-context", () => ({ useChatActions: () => chat }));
// The markdown renderer loads lazily; plain text is enough here.
vi.mock("../src/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => <div>{children}</div>,
  MessageContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { MemoryRouter, Route, Routes } from "react-router-dom";
import { groupCouples, mergeExchanges, mergePairs, parseAgentAsk, parseAgentReply, talkItems, type AgentExchange } from "../src/lib/agent-talk-api";
import { applyLiveChunk } from "../src/hooks/use-live-turn";
import { setAgentFaces } from "../src/lib/agent-faces";
import { AgentTalkPage } from "../src/pages/agent-talk";
import { WaitingAgents } from "../src/components/agent-talk/waiting-agents";
import { useWaitingAgents } from "../src/hooks/use-waiting-agents";

const exchange = (id: string, startedAt: string, extra: Partial<AgentExchange> = {}): AgentExchange => ({
  id, from: "health-coach", to: "wealth-coach", kind: "question", message: `q ${id}`, status: "working", startedAt, ...extra,
});

test("mergeExchanges merges status updates by id, newest first", () => {
  const a = exchange("a", "2026-11-19T10:00:00Z");
  const b = exchange("b", "2026-11-19T10:05:00Z");
  const merged = mergeExchanges([a], [b]);
  expect(merged.map((x) => x.id)).toEqual(["b", "a"]);
  const answered = mergeExchanges(merged, [{ ...a, status: "answered", answer: "yes" }]);
  expect(answered.map((x) => [x.id, x.status])).toEqual([["b", "working"], ["a", "answered"]]);
  // Nothing new → same array
  expect(mergeExchanges(answered, [answered[0]])).toBe(answered);
});

test("messages between agents: who writes and why", () => {
  expect(parseAgentAsk("[health-coach asks you, in the middle of their work: answer briefly and to the point]\nHow much?"))
    .toEqual({ from: "health-coach", kind: "question", text: "How much?" });
  expect(parseAgentAsk("[Polpo hands this to you: work on it, and your answer goes back to them]\nDo it")).toMatchObject({ from: "Polpo", kind: "handoff" });
  expect(parseAgentAsk("[qa, who reports to you, escalates this to you: decide or unblock them, your answer goes back to them]\nRed")).toMatchObject({ from: "qa", kind: "escalation", text: "Red" });
  expect(parseAgentAsk("[1] a person's list")).toBeNull();
  expect(parseAgentReply("[whatsapp answered your question]\nHere")).toEqual({ agent: "whatsapp", kind: "question", text: "Here" });
  expect(parseAgentReply("plain")).toBeNull();
  const pairs = mergePairs([], exchange("a", "2026-11-19T10:00:00Z", { dmSessionId: "s1" }));
  expect(pairs).toEqual([{ from: "health-coach", to: "wealth-coach", sessionId: "s1" }]);
  expect(mergePairs(pairs, exchange("b", "2026-11-19T10:01:00Z", { dmSessionId: "s1" }))).toBe(pairs);
});

test("both directions are one conversation, latest first, with who writes on every message", () => {
  const couples = groupCouples(
    [
      { from: "ops", to: "qa", sessionId: "s3", lastAt: "2026-11-19T09:00:00Z" },
      { from: "casa", to: "whatsapp", sessionId: "s1", lastAt: "2026-11-19T10:00:00Z" },
      { from: "whatsapp", to: "casa", sessionId: "s2", lastAt: "2026-11-19T11:00:00Z" },
    ],
    [exchange("x", "2026-11-19T10:00:00Z", { from: "casa", to: "whatsapp", dmSessionId: "s1", message: "photos?", status: "answered", fromSessionId: "chat-1" })],
  );
  expect(couples.map((c) => [c.a, c.b, c.pairs.length])).toEqual([["casa", "whatsapp", 2], ["ops", "qa", 1]]);
  const items = talkItems(couples[0]!, {
    s1: [
      { id: "m1", role: "user", content: "[casa asks you, in the middle of their work: be brief]\nphotos?", ts: "2026-11-19T10:00:01Z" },
      { id: "m2", role: "assistant", content: "three", ts: "2026-11-19T10:00:02Z" },
      { id: "m5", role: "user", content: "and the fourth?", ts: "2026-11-19T12:00:00Z" },
      { id: "m6", role: "assistant", content: "", ts: "2026-11-19T12:00:01Z" },
    ],
    s2: [{ id: "m3", role: "user", content: "[whatsapp hands this to you: work on it]\nfile", ts: "2026-11-19T11:00:00Z" }],
  });
  expect(items.map((i) => [i.id, i.from, i.to, i.kind])).toEqual([
    ["m1", "casa", "whatsapp", "question"], ["m2", "whatsapp", "casa", undefined],
    ["m3", "whatsapp", "casa", "handoff"], ["m5", "You", "whatsapp", "question"],
  ]);
  expect(items[0]!.exchange?.fromSessionId).toBe("chat-1");
});

test("a live turn: text, thinking and tool calls in the order they happen", () => {
  const chunk = (c: Record<string, unknown>) => ({ choices: [c] }) as Parameters<typeof applyLiveChunk>[1];
  let s: ReturnType<typeof applyLiveChunk> = [];
  s = applyLiveChunk(s, chunk({ delta: { content: "Let me " } }));
  s = applyLiveChunk(s, chunk({ delta: { content: "look." } }));
  s = applyLiveChunk(s, chunk({ tool_call: { id: "t1", name: "read", arguments: { path: "a.md" }, state: "calling" } }));
  s = applyLiveChunk(s, chunk({ tool_call: { id: "t1", name: "read", result: "ok", state: "completed" } }));
  s = applyLiveChunk(s, chunk({ delta: { content: "Done" } }));
  expect(s).toEqual([
    { type: "text", content: "Let me look." },
    { type: "tool", tool: { id: "t1", name: "read", arguments: { path: "a.md" }, result: "ok", state: "completed" } },
    { type: "text", content: "Done" },
  ]);
  expect(applyLiveChunk(s, chunk({}))).toBe(s);
});

// ── DOM ─────────────────────────────────────────────────────────────────────
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  sse.events = [];
  chat.loadSession.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function respond(data: unknown) {
  return Promise.resolve(new Response(JSON.stringify({ ok: true, data }), { status: 200 }));
}
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

function renderPage() {
  return act(async () => root.render(
    <MemoryRouter initialEntries={["/agent-talk"]}>
      <Routes>
        <Route path="/agent-talk" element={<AgentTalkPage />} />
        <Route path="/chat" element={<div data-testid="chat-page" />} />
      </Routes>
    </MemoryRouter>,
  ));
}

test("shows the empty state when agents have not talked yet", async () => {
  vi.stubGlobal("fetch", vi.fn(() => respond({ conversations: [], recent: [] })));
  await renderPage();
  await flush();
  expect(container.textContent).toContain("No agent conversations yet");
  expect(container.textContent).toContain("who asks");
});

test("the conversation: names people know, who asks whom, the answer while it is written, then the final one", async () => {
  setAgentFaces([{ name: "casa", identity: { displayName: "Atlas" } }, { name: "whatsapp", identity: { displayName: "WhatsApp" } }]);
  const working = exchange("x1", "2026-11-19T10:00:00Z", { from: "casa", to: "whatsapp", message: "which photos?", dmSessionId: "dm-1", fromSessionId: "chat-1", turnId: "turn-1" });
  let transcript = [
    { id: "u1", role: "user", content: "[casa asks you, in the middle of their work: be brief]\nwhich photos?", ts: "2026-11-19T10:00:00Z" },
    { id: "a1", role: "assistant", content: "", ts: "2026-11-19T10:00:00Z" },
  ];
  const live = new TransformStream<Uint8Array, Uint8Array>();
  const writer = live.writable.getWriter();
  const say = (content: string) => writer.write(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    expect(url).not.toContain("key");
    if (url.endsWith("/api/v1/agent-talk")) return respond({ conversations: [{ from: "casa", to: "whatsapp", sessionId: "dm-1" }], recent: [working] });
    if (url.includes("/chat/sessions/dm-1/messages")) return respond({ messages: transcript });
    if (url.endsWith("/resume/turn-1")) return Promise.resolve(new Response(live.readable, { status: 200 }));
    return respond(null);
  });
  vi.stubGlobal("fetch", fetchMock);
  await renderPage();
  await flush();

  const row = () => container.querySelector("[data-testid=agent-couple]")!;
  expect(row().textContent).toContain("Atlas & WhatsApp");
  expect(row().textContent).toContain("WhatsApp is answering Atlas");
  const panel = () => container.querySelector("[data-testid=agent-transcript]")!;
  expect(panel().textContent).toContain("Atlas asks WhatsApp");
  expect(panel().textContent).toContain("which photos?");
  expect(panel().textContent).not.toContain("casa");
  expect(panel().textContent).not.toContain("in the middle of their work");

  await act(async () => { await say("Three of "); await say("the chair"); await new Promise((r) => setTimeout(r, 150)); });
  expect(container.querySelector("[data-testid=agent-live-answer]")!.textContent).toContain("Three of the chair");

  transcript = [transcript[0]!, { ...transcript[1]!, content: "Three of the chair, today." }];
  await act(async () => {
    await writer.close();
    sse.push("agent:message", { ...working, turnId: undefined, status: "answered", answer: "Three of the chair, today.", answeredAt: "2026-11-19T10:00:30Z" });
  });
  await flush();
  expect(container.querySelector("[data-testid=agent-live-answer]")).toBeNull();
  expect(panel().textContent).toContain("WhatsApp answers Atlas");
  expect(panel().textContent).toContain("after 30s");
  expect(panel().textContent).toContain("Three of the chair, today.");

  // "Open the chat it comes from" loads the writer's session in the chat
  const open = [...panel().querySelectorAll("button")].find((b) => b.textContent?.includes("Open the chat"))!;
  await act(async () => { open.click(); });
  expect(chat.loadSession).toHaveBeenCalledWith("chat-1");
  expect(container.querySelector("[data-testid=chat-page]")).not.toBeNull();
  setAgentFaces([]);
});

test("an exchange that failed says so, in the list and in the conversation", async () => {
  const failed = exchange("x1", "2026-11-19T10:00:00Z", { dmSessionId: "dm-1", status: "failed", error: "no computer" });
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => String(input).includes("/messages")
    ? respond({ messages: [{ id: "u1", role: "user", content: "[health-coach asks you, in the middle of their work: x]\nq x1", ts: "2026-11-19T10:00:00Z" }] })
    : respond({ conversations: [{ from: "health-coach", to: "wealth-coach", sessionId: "dm-1" }], recent: [failed] })));
  await renderPage();
  await flush();
  expect(container.querySelector("[data-testid=agent-couple]")!.textContent).toContain("wealth-coach did not answer health-coach");
  expect(container.querySelector("[data-testid=agent-transcript]")!.textContent).toContain("No answer: no computer");
});

test("in the chat, one chip per agent at work: a click shows what it is writing, and it goes away when done", async () => {
  setAgentFaces([{ name: "casa", identity: { displayName: "Atlas" } }, { name: "whatsapp", identity: { displayName: "WhatsApp" } }]);
  const asked = exchange("x1", "2026-11-19T10:00:00Z", { from: "casa", to: "whatsapp", message: "which photos?", fromSessionId: "chat-1", turnId: "turn-1" });
  const handed = exchange("x2", "2026-11-19T10:00:01Z", { from: "casa", to: "qa", kind: "handoff", message: "check the site", fromSessionId: "chat-1", turnId: "turn-2" });
  const elsewhere = exchange("x3", "2026-11-19T10:00:02Z", { to: "ops", fromSessionId: "chat-2" });
  const live = new TransformStream<Uint8Array, Uint8Array>();
  const writer = live.writable.getWriter();
  const fetchMock = vi.fn((input: RequestInfo | URL) => String(input).includes("/resume/")
    ? Promise.resolve(new Response(live.readable, { status: 200 }))
    : respond({ conversations: [], recent: [asked, handed, elsewhere] }));
  vi.stubGlobal("fetch", fetchMock);
  function Chat() {
    const { waiting, refresh } = useWaitingAgents("chat-1");
    return <WaitingAgents waiting={waiting} onEnd={refresh} />;
  }
  await act(async () => root.render(<MemoryRouter><Chat /></MemoryRouter>));
  await flush();

  const chips = () => [...container.querySelectorAll<HTMLButtonElement>("[data-testid=agent-waiting-chip]")];
  const panel = () => container.querySelector("[data-testid=agent-waiting-panel]");
  expect(chips().map((c) => c.textContent)).toEqual([expect.stringContaining("WhatsApp is answering"), expect.stringContaining("qa is working on it")]);
  // closed: nothing of the answer is shown, nor read from the server
  expect(panel()).toBeNull();
  expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/resume/"))).toBe(false);

  await act(async () => { chips()[0]!.click(); });
  expect(chips()[0]!.getAttribute("aria-expanded")).toBe("true");
  expect(panel()!.textContent).toContain("Atlas asked WhatsApp");
  expect(panel()!.textContent).toContain("which photos?");
  await act(async () => {
    await writer.write(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "Three of the chair" } }] })}\n\n`));
    await new Promise((r) => setTimeout(r, 150));
  });
  expect(panel()!.textContent).toContain("Three of the chair");

  await act(async () => { chips()[0]!.click(); });
  expect(panel()).toBeNull();

  await act(async () => { sse.push("agent:message", { ...asked, turnId: undefined, status: "answered", answer: "Three" }); });
  expect(chips()).toHaveLength(1);
  await act(async () => { sse.push("agent:message", { ...handed, turnId: undefined, status: "failed", error: "x" }); });
  expect(container.querySelector("[data-testid=agent-waiting]")).toBeNull();
  setAgentFaces([]);
});

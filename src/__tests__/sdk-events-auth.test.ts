/**
 * The SDK's live events (SSE) never put the API key in the URL: the server accepts it only in a
 * header (Authorization / X-API-Key) or a session cookie, and refuses ?apiKey= (leaks in logs,
 * history, referrers). With a key the stream is read over fetch with the header; without, a
 * native EventSource authenticates with the cookie.
 */
import { afterEach, expect, test, vi } from "vitest";
import { EventSourceManager, PolpoClient, type ConnectionStatus, type SSEEvent } from "@polpo-ai/sdk";

afterEach(() => vi.unstubAllGlobals());

const KEY = "sk-polpo-secret-123";

/** A fetch answering an SSE stream with `chunks`, then ending (or failing with `status`). */
function sseFetch(responses: Array<{ chunks: string[] } | { status: number }>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
    const next = responses.shift() ?? { status: 503 };
    if ("status" in next) return new Response("{}", { status: next.status });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of next.chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  return { fn: fn as unknown as typeof globalThis.fetch, calls };
}

test("the events URL never carries the API key; the connection carries it as a header", () => {
  const fetchFn = vi.fn() as unknown as typeof globalThis.fetch;
  const client = new PolpoClient({ baseUrl: "https://polpo.example.com", apiKey: KEY, fetch: fetchFn });
  const url = client.getEventsUrl(["task:*", "mission:*"]);
  expect(url).toBe("https://polpo.example.com/api/v1/events?filter=task%3A*%2Cmission%3A*");
  expect(url).not.toContain(KEY);
  expect(url).not.toMatch(/apiKey/i);

  const conn = client.getEventsConnection(["task:*"]);
  expect(conn.url).not.toContain(KEY);
  expect(conn.headers).toEqual({ Authorization: `Bearer ${KEY}` });
  expect(conn.fetch).toBe(fetchFn);

  // without a key: no headers, the session cookie authenticates
  expect(new PolpoClient({ baseUrl: "https://polpo.example.com", fetch: fetchFn }).getEventsConnection().headers).toBeUndefined();
});

test("with an API key the stream is read over fetch with the header, events parsed, Last-Event-ID on reconnect", async () => {
  const EventSourceSpy = vi.fn();
  vi.stubGlobal("EventSource", EventSourceSpy);
  const { fn, calls } = sseFetch([
    { chunks: [
      "event: task:created\nid: 7\ndata: {\"task\":{\"id\":\"t1\"}}\n\n",
      // split across chunks, CRLF line ends, a heartbeat (not a bus event) in between
      "event: heartbeat\ndata: \n\nevent: task:transition\r\nid: 8\r\n",
      "data: {\"taskId\":\"t1\",\"to\":\"done\"}\r\n\r\n",
    ] },
    { chunks: [] },
  ]);
  const client = new PolpoClient({ baseUrl: "https://polpo.example.com", apiKey: KEY, fetch: fn });
  const events: SSEEvent[] = [];
  const statuses: ConnectionStatus[] = [];
  const manager = new EventSourceManager({
    ...client.getEventsConnection(),
    onEvent: (e) => events.push(e),
    onStatusChange: (s) => statuses.push(s),
    reconnectDelay: 5,
  });
  manager.connect();
  await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2));
  manager.disconnect();

  expect(EventSourceSpy).not.toHaveBeenCalled();
  for (const c of calls) {
    expect(c.url).toBe("https://polpo.example.com/api/v1/events");
    expect(c.url).not.toContain(KEY);
    expect(c.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(c.headers.accept).toBe("text/event-stream");
  }
  expect(calls[0]!.headers["last-event-id"]).toBeUndefined();
  // the reconnect replays from the last event seen
  expect(calls[1]!.headers["last-event-id"]).toBe("8");
  expect(events.map((e) => [e.event, e.id])).toEqual([["task:created", "7"], ["task:transition", "8"]]);
  expect(events[1]!.data).toEqual({ taskId: "t1", to: "done" });
  expect(statuses).toContain("connected");
  expect(statuses).toContain("reconnecting");
  expect(statuses.at(-1)).toBe("disconnected");
});

test("a refused stream (401) is retried, still with the header and never with the key in the URL", async () => {
  const { fn, calls } = sseFetch([{ status: 401 }, { status: 401 }]);
  const statuses: ConnectionStatus[] = [];
  const manager = new EventSourceManager({
    url: "http://localhost:3000/api/v1/events",
    headers: { Authorization: `Bearer ${KEY}` },
    fetch: fn,
    onEvent: () => {},
    onStatusChange: (s) => statuses.push(s),
    reconnectDelay: 5,
  });
  manager.connect();
  await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2));
  manager.disconnect();
  expect(statuses).not.toContain("connected");
  expect(statuses).toContain("reconnecting");
  expect(calls.every((c) => !c.url.includes(KEY))).toBe(true);
});

test("without an API key a native EventSource is used, with credentials (the session cookie)", () => {
  const opened: Array<{ url: string; init?: EventSourceInit }> = [];
  class MockEventSource extends EventTarget {
    constructor(url: string, init?: EventSourceInit) { super(); opened.push({ url, init }); }
    close() {}
  }
  vi.stubGlobal("EventSource", MockEventSource);
  const client = new PolpoClient({ baseUrl: "http://localhost:3000", fetch: vi.fn() as never });
  const manager = new EventSourceManager({ ...client.getEventsConnection(), onEvent: () => {}, onStatusChange: () => {} });
  manager.connect();
  manager.disconnect();
  expect(opened).toEqual([{ url: "http://localhost:3000/api/v1/events", init: { withCredentials: true } }]);
});

import { describe, it, expect, vi } from "vitest";
import { applyPatch, reduceLive, initialLiveState, SSEParser, liveMessageOf, watchLive, JsonPatchError } from "@polpo-ai/sdk";
import type { LiveState, LiveMessage, JsonPatchOp } from "@polpo-ai/sdk";

type Doc = { status: string; text: string; steps: Array<{ label: string; state?: string }>; output?: unknown; "a/b"?: number; "m~n"?: number };

const doc = (): Doc => ({ status: "running", text: "Hel", steps: [{ label: "search", state: "running" }] });

describe("applyPatch", () => {
  it("adds, replaces and removes object members", () => {
    const d = doc();
    const out = applyPatch(d, [
      { op: "replace", path: "/text", value: "Hello" },
      { op: "add", path: "/output", value: { ok: true } },
      { op: "remove", path: "/status" },
    ]);
    expect(out).toEqual({ text: "Hello", output: { ok: true }, steps: [{ label: "search", state: "running" }] });
  });

  it("appends with /- and inserts / replaces / removes array items", () => {
    const out = applyPatch(doc(), [
      { op: "add", path: "/steps/-", value: { label: "write" } },
      { op: "replace", path: "/steps/0/state", value: "done" },
      { op: "add", path: "/steps/0", value: { label: "first" } },
      { op: "remove", path: "/steps/2" },
    ]);
    expect(out.steps).toEqual([{ label: "first" }, { label: "search", state: "done" }]);
  });

  it("never changes the document it is given, and shares what did not change", () => {
    const d = { ...doc(), output: { deep: { x: 1 } } };
    const before = JSON.stringify(d);
    const out = applyPatch(d, [{ op: "replace", path: "/steps/0/state", value: "done" }]);
    expect(JSON.stringify(d)).toBe(before);
    expect(out.steps).not.toBe(d.steps);
    expect(out.output).toBe(d.output);
  });

  it("decodes ~1 and ~0 in paths and replaces the root with an empty path", () => {
    const d = { ...doc(), "a/b": 1, "m~n": 2 };
    const out = applyPatch(d, [{ op: "replace", path: "/a~1b", value: 3 }, { op: "replace", path: "/m~0n", value: 4 }]);
    expect(out["a/b"]).toBe(3);
    expect(out["m~n"]).toBe(4);
    expect(applyPatch(d, [{ op: "replace", path: "", value: [1, 2] }])).toEqual([1, 2]);
  });

  it("throws on what does not apply (a missing member, an index out of range)", () => {
    expect(() => applyPatch(doc(), [{ op: "replace", path: "/missing", value: 1 }])).toThrow(JsonPatchError);
    expect(() => applyPatch(doc(), [{ op: "remove", path: "/steps/5" }])).toThrow(JsonPatchError);
    expect(() => applyPatch(doc(), [{ op: "add", path: "/nope/x", value: 1 }])).toThrow(JsonPatchError);
    expect(() => applyPatch(doc(), [{ op: "add", path: "text", value: 1 } as JsonPatchOp])).toThrow(JsonPatchError);
  });

  it("works on an array root (a conversation's runs)", () => {
    const out = applyPatch([{ id: "r1", status: "running" }], [{ op: "replace", path: "/0/status", value: "completed" }, { op: "add", path: "/-", value: { id: "r2", status: "queued" } }]);
    expect(out).toEqual([{ id: "r1", status: "completed" }, { id: "r2", status: "queued" }]);
  });
});

describe("reduceLive", () => {
  const snap: LiveMessage = { type: "snapshot", version: 3, data: doc() };

  it("takes a snapshot, then patches on their base version", () => {
    let s: LiveState<Doc> = reduceLive(initialLiveState<Doc>(), snap);
    expect(s.version).toBe(3);
    s = reduceLive(s, { type: "patch", version: 4, base: 3, ops: [{ op: "replace", path: "/text", value: "Hello" }] });
    expect(s.data?.text).toBe("Hello");
    expect(s.version).toBe(4);
    expect(s.stale).toBe(false);
    s = reduceLive(s, { type: "end", version: 4 });
    expect(s.ended).toBe(true);
    expect(s.stale).toBe(false);
  });

  it("marks the state stale on a gap or a patch that does not apply, and a snapshot heals it", () => {
    const s0 = reduceLive(initialLiveState<Doc>(), snap);
    const gap = reduceLive(s0, { type: "patch", version: 6, base: 5, ops: [] });
    expect(gap.stale).toBe(true);
    expect(gap.data).toBe(s0.data);
    // a later patch is ignored while stale
    expect(reduceLive(gap, { type: "patch", version: 7, base: 6, ops: [] })).toBe(gap);
    const bad = reduceLive(s0, { type: "patch", version: 4, base: 3, ops: [{ op: "remove", path: "/missing" }] });
    expect(bad.stale).toBe(true);
    const healed = reduceLive(bad, { type: "snapshot", version: 9, data: { ...doc(), text: "done" } });
    expect(healed).toMatchObject({ stale: false, version: 9, data: { text: "done" } });
    // a patch before any snapshot
    expect(reduceLive(initialLiveState<Doc>(), { type: "patch", version: 2, base: 1, ops: [] }).stale).toBe(true);
    // an end on a version we do not have
    expect(reduceLive(s0, { type: "end", version: 8 })).toMatchObject({ ended: true, stale: true });
  });
});

describe("SSE frames", () => {
  it("splits chunks anywhere into snapshot / patch / end messages, skipping keepalives", () => {
    const p = new SSEParser();
    const text = `event: snapshot\nid: 1\ndata: {"text":"a"}\n\n: keepalive\n\nevent: patch\r\nid: 2\r\ndata: {"base":1,"ops":[{"op":"replace","path":"/text","value":"ab"}]}\r\n\r\nevent: end\nid: 2\ndata: {}\n\n`;
    const frames = [...p.push(text.slice(0, 17)), ...p.push(text.slice(17, 60)), ...p.push(text.slice(60))];
    expect(frames.map((f) => f.event)).toEqual(["snapshot", "patch", "end"]);
    const msgs = frames.map(liveMessageOf);
    expect(msgs[0]).toEqual({ type: "snapshot", version: 1, data: { text: "a" } });
    expect(msgs[1]).toEqual({ type: "patch", version: 2, base: 1, ops: [{ op: "replace", path: "/text", value: "ab" }] });
    expect(msgs[2]).toEqual({ type: "end", version: 2 });
    expect(liveMessageOf({ event: "snapshot", data: "{bad", id: "1" })).toBeUndefined();
    expect(liveMessageOf({ event: "patch", data: "{}" })).toBeUndefined();
  });
});

// ── watchLive over a fake fetch ──

function sse(...blocks: string[]): { res: Response; push: (b: string) => void; close: () => void } {
  const enc = new TextEncoder();
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c; for (const b of blocks) c.enqueue(enc.encode(b)); } });
  return {
    res: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    push: (b) => ctl.enqueue(enc.encode(b)),
    close: () => ctl.close(),
  };
}
const frame = (event: string, id: number, data: unknown) => `event: ${event}\nid: ${id}\ndata: ${JSON.stringify(data)}\n\n`;
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("watchLive", () => {
  it("applies snapshot and patches, sends the token, and stops at end", async () => {
    const s = sse(frame("snapshot", 1, doc()));
    const fetch = vi.fn().mockResolvedValue(s.res);
    const states: Array<LiveState<Doc>> = [];
    const statuses: string[] = [];
    const w = watchLive<Doc>({ url: "https://x/a/e/runs/r/watch", headers: { Authorization: "Bearer put_t" }, fetch, onState: (st) => states.push(st), onStatus: (st) => statuses.push(st) });
    await flush(); await flush();
    expect(fetch.mock.calls[0]![1].headers).toMatchObject({ Authorization: "Bearer put_t", accept: "text/event-stream" });
    expect(fetch.mock.calls[0]![1].headers["last-event-id"]).toBeUndefined();
    s.push(frame("patch", 2, { base: 1, ops: [{ op: "replace", path: "/text", value: "Hello" }] }));
    s.push(frame("end", 2, {}));
    await flush(); await flush();
    expect(states.at(-1)).toMatchObject({ version: 2, ended: true, data: { text: "Hello" } });
    expect(statuses).toEqual(["open", "ended"]);
    expect(w.status).toBe("ended");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reconnects with Last-Event-ID when the stream drops, and without it on a gap", async () => {
    const first = sse(frame("snapshot", 1, doc()));
    const second = sse(frame("patch", 5, { base: 4, ops: [] })); // a gap: we are at 1
    const third = sse(frame("snapshot", 5, { ...doc(), text: "fresh" }));
    const fetch = vi.fn().mockResolvedValueOnce(first.res).mockResolvedValueOnce(second.res).mockResolvedValueOnce(third.res);
    const states: Array<LiveState<Doc>> = [];
    const w = watchLive<Doc>({ url: "u", fetch, reconnectDelay: 1, onState: (st) => states.push(st) });
    await flush(); await flush();
    first.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetch.mock.calls[1]![1].headers["last-event-id"]).toBe("1");
    await new Promise((r) => setTimeout(r, 20));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2]![1].headers["last-event-id"]).toBeUndefined();
    expect(states.at(-1)).toMatchObject({ version: 5, stale: false, data: { text: "fresh" } });
    w.close();
    expect(w.status).toBe("closed");
  });

  it("stops on a permanent error (401) with its message", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: "Invalid token", code: "unauthorized" } }), { status: 401, headers: { "content-type": "application/json" } }));
    const errors: Array<Error | undefined> = [];
    const w = watchLive({ url: "u", fetch, reconnectDelay: 1, onState: () => {}, onStatus: (_s, e) => errors.push(e) });
    await new Promise((r) => setTimeout(r, 20));
    expect(w.status).toBe("error");
    expect(errors.at(-1)?.message).toBe("Invalid token");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

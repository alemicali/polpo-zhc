import React from "react";
import { describe, it, expect, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useRun, useRuns } from "../hooks/use-run.js";
import { useEndpoint, useEndpoints } from "../hooks/use-endpoints.js";
import { createMockClient, createMockStore, createWrapper } from "./helpers.js";
import type { AgentEndpoint, EndpointRun } from "@polpo-ai/sdk";

const run = (over: Partial<EndpointRun> = {}): EndpointRun => ({
  id: "run_1", endpointId: "support-ab12", keyId: "k1", user: "u1", session: "default", mode: "turn", status: "running", input: null,
  text: "Hel", steps: [], files: [], version: 1, createdAt: "2026-12-14T10:00:00Z", ...over,
});

/** A fake SSE response we can push frames into. */
function stream() {
  const enc = new TextEncoder();
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
  return {
    res: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    send: (event: string, id: number, data: unknown) => ctl.enqueue(enc.encode(`event: ${event}\nid: ${id}\ndata: ${JSON.stringify(data)}\n\n`)),
  };
}

describe("useRun (public API, user token)", () => {
  it("follows a run from its snapshot through patches to the end, and cancels it", async () => {
    const s = stream();
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/watch")) return s.res;
      if (url.endsWith("/cancel") && init?.method === "POST") return new Response(JSON.stringify(run({ status: "cancelled" })), { status: 200, headers: { "content-type": "application/json" } });
      return new Response("{}", { status: 404 });
    });
    const { result, unmount } = renderHook(() => useRun({ url: "https://polpo.example/a/support-ab12/runs/run_1", token: "put_abc", fetch: fetch as unknown as typeof globalThis.fetch }));
    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(fetch.mock.calls[0]![0]).toBe("https://polpo.example/a/support-ab12/runs/run_1/watch");
    expect((fetch.mock.calls[0]![1]!.headers as Record<string, string>).Authorization).toBe("Bearer put_abc");

    act(() => s.send("snapshot", 1, run()));
    await waitFor(() => expect(result.current.text).toBe("Hel"));
    expect(result.current.status).toBe("running");
    act(() => s.send("patch", 2, { base: 1, ops: [{ op: "replace", path: "/text", value: "Hello" }, { op: "add", path: "/steps/-", value: { at: "t", kind: "tool", label: "web_search", state: "running" } }] }));
    await waitFor(() => expect(result.current.text).toBe("Hello"));
    expect(result.current.steps).toHaveLength(1);
    act(() => s.send("patch", 3, { base: 2, ops: [{ op: "replace", path: "/status", value: "completed" }, { op: "add", path: "/output", value: { answer: 42 } }] }));
    act(() => s.send("end", 3, {}));
    await waitFor(() => expect(result.current.ended).toBe(true));
    expect(result.current.output).toEqual({ answer: 42 });
    expect(result.current.connection).toBe("ended");

    let cancelled: EndpointRun | undefined;
    await act(async () => { cancelled = await result.current.cancel(); });
    expect(cancelled?.status).toBe("cancelled");
    expect(fetch.mock.calls.at(-1)![0]).toBe("https://polpo.example/a/support-ab12/runs/run_1/cancel");
    unmount();
  });

  it("reports why it cannot watch (a revoked token)", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: "The token was revoked", code: "unauthorized" } }), { status: 401, headers: { "content-type": "application/json" } }));
    const { result } = renderHook(() => useRun({ endpointId: "support-ab12", runId: "run_1", baseUrl: "https://polpo.example", token: "put_old", fetch: fetch as unknown as typeof globalThis.fetch }));
    await waitFor(() => expect(result.current.error).toBe("The token was revoked"));
    expect(fetch.mock.calls[0]![0]).toBe("https://polpo.example/a/support-ab12/runs/run_1/watch");
    expect(result.current.connection).toBe("error");
    expect(result.current.isLoading).toBe(false);
  });

  it("does nothing until enabled", () => {
    const fetch = vi.fn();
    const { result } = renderHook(() => useRun({ url: "https://polpo.example/a/e/runs/r", token: "t", enabled: false, fetch }));
    expect(fetch).not.toHaveBeenCalled();
    expect(result.current.run).toBeUndefined();
    expect(result.current.isLoading).toBe(false);
  });
});

describe("useRun (dashboard, admin API)", () => {
  it("watches through the provider's client without a token", async () => {
    let handlers: { onState: (s: unknown) => void } | undefined;
    const close = vi.fn();
    const client = createMockClient({
      watchEndpointRun: vi.fn((_id: string, _run: string, h: { onState: (s: unknown) => void }) => { handlers = h; return { close, resync: vi.fn(), state: {}, status: "open" }; }),
      cancelEndpointRun: vi.fn().mockResolvedValue(run({ status: "cancelled" })),
    });
    const wrapper = createWrapper(client, createMockStore());
    const { result, unmount } = renderHook(() => useRun({ endpointId: "support-ab12", runId: "run_1" }), { wrapper });
    expect(client.watchEndpointRun).toHaveBeenCalledWith("support-ab12", "run_1", expect.any(Object));
    act(() => handlers!.onState({ data: run({ text: "Hi", errorDetail: "trace" }), version: 1, ended: false, stale: false }));
    expect(result.current.text).toBe("Hi");
    expect(result.current.run?.errorDetail).toBe("trace");
    await act(async () => { await result.current.cancel(); });
    expect(client.cancelEndpointRun).toHaveBeenCalledWith("support-ab12", "run_1");
    await expect(result.current.sendMessage("more")).rejects.toThrow(/public API/);
    unmount();
    expect(close).toHaveBeenCalled();
  });
});

describe("useRuns", () => {
  it("watches a conversation's runs with user and session", async () => {
    const s = stream();
    const fetch = vi.fn(async () => s.res);
    const { result } = renderHook(() => useRuns({ url: "https://polpo.example/a/support-ab12", token: "pak_x", user: "u1", session: "help", fetch: fetch as unknown as typeof globalThis.fetch }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect((fetch.mock.calls[0] as unknown[])[0]).toBe("https://polpo.example/a/support-ab12/watch?user=u1&session=help");
    act(() => s.send("snapshot", 1, [{ id: "run_1", status: "running", files: 0 }]));
    await waitFor(() => expect(result.current.runs).toHaveLength(1));
    act(() => s.send("patch", 2, { base: 1, ops: [{ op: "replace", path: "", value: [{ id: "run_2", status: "queued", files: 0 }, { id: "run_1", status: "completed", files: 0 }] }] }));
    await waitFor(() => expect(result.current.runs.map((r) => r.id)).toEqual(["run_2", "run_1"]));
  });
});

describe("useEndpoints / useEndpoint", () => {
  const endpoint = { id: "support-ab12", name: "Support", agent: "helper", mode: "turn", keys: [], tools: [], allowedOrigins: [], url: "https://polpo.example/a/support-ab12" } as unknown as AgentEndpoint;

  it("lists endpoints and refetches after creating one", async () => {
    const client = createMockClient({
      getEndpoints: vi.fn().mockResolvedValue([endpoint]),
      createEndpoint: vi.fn().mockResolvedValue(endpoint),
    });
    const { result } = renderHook(() => useEndpoints(), { wrapper: createWrapper(client, createMockStore()) });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.endpoints).toHaveLength(1);
    await act(async () => { await result.current.createEndpoint({ name: "Support", agent: "helper" }); });
    expect(client.createEndpoint).toHaveBeenCalledWith({ name: "Support", agent: "helper" });
    expect(client.getEndpoints).toHaveBeenCalledTimes(2);
  });

  it("runs an endpoint's actions with its id", async () => {
    const client = createMockClient({
      getEndpoint: vi.fn().mockResolvedValue(endpoint),
      createEndpointKey: vi.fn().mockResolvedValue({ key: { id: "k1" }, secret: "pak_secret" }),
      rotateEndpointKey: vi.fn().mockResolvedValue({ key: { id: "k1" }, secret: "pak_new" }),
      revokeEndpointTokens: vi.fn().mockResolvedValue({ revoked: true }),
      eraseEndpointUser: vi.fn().mockResolvedValue({ runs: 2, sessions: 1 }),
      testEndpoint: vi.fn().mockResolvedValue(run({ status: "completed", test: true })),
    });
    const { result } = renderHook(() => useEndpoint("support-ab12"), { wrapper: createWrapper(client, createMockStore()) });
    await waitFor(() => expect(result.current.endpoint?.id).toBe("support-ab12"));
    await act(async () => {
      expect((await result.current.createKey({ name: "Acme" })).secret).toBe("pak_secret");
      expect((await result.current.rotateKey("k1", 3600)).secret).toBe("pak_new");
      await result.current.revokeTokens();
      expect(await result.current.eraseUser("u1", "k1")).toEqual({ runs: 2, sessions: 1 });
      expect((await result.current.test({ message: "hi" })).test).toBe(true);
    });
    expect(client.createEndpointKey).toHaveBeenCalledWith("support-ab12", { name: "Acme" });
    expect(client.rotateEndpointKey).toHaveBeenCalledWith("support-ab12", "k1", 3600);
    expect(client.eraseEndpointUser).toHaveBeenCalledWith("support-ab12", "u1", "k1");
    expect(client.testEndpoint).toHaveBeenCalledWith("support-ab12", { message: "hi" });
  });
});

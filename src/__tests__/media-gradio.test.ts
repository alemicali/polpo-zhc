/**
 * The experimental "gradio" image backend (src/media/gradio-image.ts): upload, submit, SSE result,
 * authenticated download on the app's own origin, and the media service routing to it.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PolpoSettings, VaultStore } from "@polpo-ai/core";
import { normalizeMediaSettings } from "@polpo-ai/core";
import { parseGradioEvents, rapidShape, runGradioImage, type GradioConnection } from "../media/gradio-image.js";
import { MediaService } from "../media/service.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const BASE = "https://7860-abc.daytonaproxy01.net";
const TOKEN = "preview-token-123456";

interface Call { url: string; method: string; headers: Record<string, string>; body?: unknown }

/** A fake Gradio app: upload → path, submit → event id, SSE → complete (or error), file → PNG. */
function fakeGradio(opts: { error?: string; foreignUrl?: boolean } = {}) {
  const calls: Call[] = [];
  let jobs = 0;
  const f = (async (input: any, init: RequestInit = {}) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ url, method: init.method ?? "GET", headers, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
    if (headers["x-daytona-preview-token"] !== TOKEN) return new Response("unauthorized", { status: 401 });
    if (url.endsWith("/gradio_api/upload")) return Response.json(["/tmp/gradio/ref.png"]);
    if (url.endsWith("/gradio_api/call/v2/generate")) return Response.json({ event_id: `ev${++jobs}` });
    if (url.includes("/gradio_api/call/generate/")) {
      if (opts.error) return new Response(`event: heartbeat\ndata: null\n\nevent: error\ndata: ${JSON.stringify(opts.error)}\n\n`);
      const file = opts.foreignUrl ? "https://evil.example/x.png" : `${BASE}/gradio_api/file=/tmp/out.png`;
      return new Response(`event: heartbeat\ndata: null\n\nevent: complete\ndata: ${JSON.stringify([{ url: file, path: "/tmp/out.png" }, { seed: 7, ms: 900 }])}\n\n`);
    }
    if (url.includes("/gradio_api/file=")) return new Response(PNG);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

const conn = (): GradioConnection => ({ id: "rapid", label: "Rapid", baseUrl: BASE, token: TOKEN, tokenHeader: "x-daytona-preview-token", backend: {} });

describe("gradio image backend", () => {
  test("shapes and events", () => {
    expect(rapidShape(undefined)).toEqual({ aspect: "Quadrato", resolution: 1024 });
    expect(rapidShape("1536x1024")).toEqual({ aspect: "Orizzontale", resolution: 1024 });
    expect(rapidShape("512x768")).toEqual({ aspect: "Verticale", resolution: 768 });
    expect(rapidShape("512x512")).toEqual({ aspect: "Quadrato", resolution: 512 });
    expect(parseGradioEvents("event: complete\ndata: [1]\n").complete).toEqual([1]);
    expect(parseGradioEvents("event: error\ndata: null\n").error).toMatch(/no detail/);
  });

  test("generates n images, one job each, token on every call", async () => {
    const { f, calls } = fakeGradio();
    const r = await runGradioImage(conn(), { prompt: "a teapot", n: 2, size: "1536x1024", seed: 5, images: [] }, { fetch: f });
    expect(r.images).toHaveLength(2);
    expect(r.images[0].mimeType).toBe("image/png");
    const submits = calls.filter((c) => c.url.endsWith("/call/v2/generate"));
    expect(submits).toHaveLength(2);
    expect(submits[0].body).toMatchObject({ prompt: "a teapot", image1: null, resolution: 1024, aspect: "Orizzontale", steps: 8, seed: 5, preserve: false });
    expect((submits[1].body as { seed: number }).seed).toBe(6);
    expect(calls.every((c) => c.headers["x-daytona-preview-token"] === TOKEN)).toBe(true);
  });

  test("edits: uploads the references and passes them as FileData", async () => {
    const { f, calls } = fakeGradio();
    await runGradioImage(conn(), { prompt: "make it blue", n: 1, images: [`data:image/png;base64,${PNG.toString("base64")}`] }, { fetch: f });
    expect(calls[0].url).toBe(`${BASE}/gradio_api/upload`);
    const submit = calls.find((c) => c.url.endsWith("/call/v2/generate"))!;
    expect(submit.body).toMatchObject({ image1: { path: "/tmp/gradio/ref.png", meta: { _type: "gradio.FileData" } }, image2: null, preserve: true, seed: -1 });
  });

  test("an error event and a foreign file URL fail without leaking the token", async () => {
    await expect(runGradioImage(conn(), { prompt: "x", n: 1, images: [] }, { fetch: fakeGradio({ error: "CUDA out of memory" }).f })).rejects.toThrow(/CUDA out of memory/);
    const foreign = fakeGradio({ foreignUrl: true });
    await expect(runGradioImage(conn(), { prompt: "x", n: 1, images: [] }, { fetch: foreign.f })).rejects.toThrow(/another host/);
    expect(foreign.calls.some((c) => c.url.includes("evil.example"))).toBe(false);
  });
});

describe("media service → gradio", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "polpo-gradio-test-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const vault = (creds: Record<string, string> | undefined): VaultStore => ({ get: async () => (creds ? { credentials: creds } : undefined) } as unknown as VaultStore);
  const settings = { imageModel: "gradio:rapid", media: { gradio: { rapid: { label: "Rapid 19", credentialRef: { owner: "polpo-infra", service: "rapid" } } } } } as unknown as PolpoSettings;

  test("reads token and base URL from the vault, generates at 0 USD; status reports it", async () => {
    const { f } = fakeGradio();
    const s = new MediaService({ polpoDir: () => join(dir, ".polpo"), settings: () => settings, vault: () => vault({ token: TOKEN, baseUrl: BASE }), fetch: f, inspect: async () => ({ width: 1, height: 1 }) });
    const r = await s.generateImage({ prompt: "a lighthouse" }, { kind: "api" });
    expect(r).toMatchObject({ model: "gradio:rapid", costUsd: 0 });
    expect(existsSync(r.images[0].file)).toBe(true);
    const st = await s.status();
    expect(st.gateway).toEqual({ id: "gradio", label: "Rapid 19" });
    expect(st.key).toMatchObject({ ok: true, source: "vault" });
    expect(JSON.stringify(st)).not.toContain(TOKEN);
    expect(st.gateways.some((g) => g.id === "gradio:rapid" && g.experimental)).toBe(true);
  });

  test("a missing vault entry is NOT_CONFIGURED", async () => {
    const s = new MediaService({ polpoDir: () => join(dir, ".polpo"), settings: () => settings, vault: () => vault(undefined), fetch: fakeGradio().f });
    await expect(s.generateImage({ prompt: "x" }, { kind: "api" })).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
  });

  test("settings normalization keeps well-formed backends only", () => {
    const m = normalizeMediaSettings({ gradio: { rapid: { baseUrl: "http://insecure", tokenHeader: "X-Token", profile: "rapid-aio", steps: 6 }, "Bad Id": {} } });
    expect(m?.gradio).toEqual({ rapid: { tokenHeader: "x-token", profile: "rapid-aio", steps: 6 } });
  });
});

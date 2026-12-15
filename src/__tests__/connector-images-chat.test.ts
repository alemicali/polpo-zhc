/**
 * Images a connector tool returns in a chat (a 3D printer's camera snapshot): saved in the media log
 * as a "capture" (MediaService.saveCapture), named in the text the model gets (chatToolResultText),
 * handed to the turn (onImages), shown on the tool call (SSE + stored message) and given to the
 * model only when it takes images. Channel tools send them by media ref.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completionRoutes, modelAcceptsImages, shownToolImages, toolResultContent, type CompletionRouteDeps, type ToolResultImage } from "@polpo-ai/server";
import type { PolpoSettings } from "@polpo-ai/core";
import { MediaService, isMediaRef, registerMediaService, resolveMediaRef } from "../media/service.js";
import { chatToolResultText, connectorSource, type ChatToolImage } from "../mcp/chat-images.js";
import { toolResultText } from "../mcp/tools.js";
import { FileSessionStore } from "../stores/file-session-store.js";
import { mockModel, mockTextResponse, mockToolCallResponse, mockTurnSequence } from "./helpers/mock-llm.js";

/** A 1×1 PNG and a tiny JPEG header. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

let dir: string;
let media: MediaService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "polpo-capture-"));
  media = new MediaService({ polpoDir: () => dir, settings: () => ({} as PolpoSettings), vault: () => undefined, inspect: async () => undefined });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** What a bridged MCP tool returns: a caption and a camera snapshot. */
const snapshot = () => ({
  content: [{ type: "text" as const, text: "Camera 1, 21:04" }, { type: "image" as const, data: JPEG.toString("base64"), mimeType: "image/jpeg" }],
  details: { connector: "printer", tool: "camera_snapshot", isError: false },
});

describe("MediaService.saveCapture", () => {
  it("saves the images as a capture entry: files, hash, no cost, the caller and the source", async () => {
    const r = await media.saveCapture([{ base64: JPEG.toString("base64"), mimeType: "image/jpeg" }, { bytes: new Uint8Array(PNG) }],
      { kind: "chat", id: "polpo", sessionId: "s1" }, "connector:printer/camera_snapshot");
    expect(r).toMatchObject({ kind: "capture", model: "connector:printer/camera_snapshot" });
    expect(r.id).toMatch(/^img_/);
    expect(r.images.map((i) => [i.index, i.mimeType, i.url])).toEqual([
      [0, "image/jpeg", `/api/v1/media/images/${r.id}/0`], [1, "image/png", `/api/v1/media/images/${r.id}/1`],
    ]);
    expect(r.images[0].path).toBe(`media/images/${r.id}/0.jpg`);
    expect(readFileSync(r.images[0].file)).toEqual(JPEG);
    expect(r.images[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    const entry = media.store.get(r.id)!;
    expect(entry).toMatchObject({ kind: "capture", status: "ok", costUsd: 0, n: 2, caller: { kind: "chat", id: "polpo", sessionId: "s1" }, prompt: "Returned by connector:printer/camera_snapshot" });
    expect(media.store.list({ kind: "capture" }).total).toBe(1);
    expect(media.store.list({ kind: "generate" }).total).toBe(0);
    // a chat's captures go with the chat
    expect(media.store.removeBySession("s1")).toEqual([r.id]);
  });

  it("refuses nothing to save and what is not an image", async () => {
    await expect(media.saveCapture([], { kind: "chat" }, "x")).rejects.toThrow(/no image/);
    await expect(media.saveCapture([{ base64: Buffer.from("hello").toString("base64"), mimeType: "text/plain" }], { kind: "chat" }, "x")).rejects.toThrow(/not a PNG/);
  });

  it("a capture is sent by its media ref (channel tools never read .polpo)", async () => {
    registerMediaService(dir, media);
    const r = await media.saveCapture([{ bytes: new Uint8Array(JPEG) }], { kind: "chat" }, "connector:printer/camera_snapshot");
    expect(isMediaRef(`${r.id}#0`)).toBe(true);
    expect(isMediaRef("photos/a.jpg")).toBe(false);
    expect(resolveMediaRef(dir, `${r.id}#0`)).toEqual({ file: join(dir, "media", "images", r.id, "0.jpg"), filename: `${r.id}-0.jpg`, mimeType: "image/jpeg" });
    expect(resolveMediaRef(dir, `media ${r.id}`)?.filename).toBe(`${r.id}-0.jpg`);
    expect(resolveMediaRef(dir, `${r.id}#3`)).toBeUndefined();
    expect(resolveMediaRef(dir, "img_000000000000000000#0")).toBeUndefined();
  });
});

describe("chatToolResultText", () => {
  it("saves the images, names them in the text and hands them to the turn", async () => {
    const seen: ChatToolImage[] = [];
    const text = await chatToolResultText(snapshot(), { media, caller: { kind: "agent", id: "maker", sessionId: "s1" }, onImages: (i) => seen.push(...i) });
    const entry = media.store.list({ kind: "capture" }).entries[0]!;
    expect(entry).toMatchObject({ model: "connector:printer/camera_snapshot", caller: { kind: "agent", id: "maker", sessionId: "s1" } });
    expect(text).toBe(`Camera 1, 21:04\n[image 1 (image/jpeg): media ${entry.id}#0 — shown to the person in this chat; file .polpo/media/images/${entry.id}/0.jpg]`);
    expect(seen).toEqual([{ data: JPEG.toString("base64"), mimeType: "image/jpeg", mediaId: entry.id, index: 0, url: `/api/v1/media/images/${entry.id}/0` }]);
  });

  it("in a channel chat the text says how to send the image there", async () => {
    const tg = await chatToolResultText(snapshot(), { media, caller: { kind: "chat" }, channel: "telegram" });
    expect(tg).toMatch(/not sent yet: to show it to the person, send it with telegram_send_media \(kind photo, file "img_[a-z0-9]+#0"\)/);
    const wa = await chatToolResultText(snapshot(), { media, caller: { kind: "chat" }, channel: "whatsapp-business" });
    expect(wa).toMatch(/wabiz_send_media \(path "img_[a-z0-9]+#0"\)/);
    const locked = await chatToolResultText(snapshot(), { media, caller: { kind: "chat" }, channel: "unsendable" });
    expect(locked).toContain("the person in this chat does not see it");
  });

  it("without a media service: the old text, the bytes still reach the turn", async () => {
    const seen: ChatToolImage[] = [];
    const text = await chatToolResultText(snapshot(), { caller: { kind: "chat" }, onImages: (i) => seen.push(...i) });
    expect(text).toBe(toolResultText(snapshot()));
    expect(text).toContain("[image image/jpeg]");
    expect(seen).toEqual([{ data: JPEG.toString("base64"), mimeType: "image/jpeg" }]);
  });

  it("a result without images is unchanged and nothing is saved", async () => {
    let called = false;
    const r = { content: [{ type: "text" as const, text: "ok" }], details: {} };
    expect(await chatToolResultText(r, { media, caller: { kind: "chat" }, onImages: () => { called = true; } })).toBe("ok");
    expect(called).toBe(false);
    expect(media.store.list().total).toBe(0);
    expect(connectorSource(r, "fallback")).toBe("fallback");
    expect(connectorSource(snapshot(), "x")).toBe("connector:printer/camera_snapshot");
  });
});

describe("the completions loop", () => {
  const img: ToolResultImage = { data: "AAAA", mimeType: "image/jpeg", mediaId: "img_abcdef123", index: 0, url: "/api/v1/media/images/img_abcdef123/0" };

  it("helpers: image parts only for a model that takes images; the person sees saved ones", () => {
    const vision = { ...mockModel(), input: ["text", "image"] };
    expect(modelAcceptsImages(vision)).toBe(true);
    expect(modelAcceptsImages(mockModel())).toBe(false);
    expect(toolResultContent("r", [img], vision)).toEqual([{ type: "text", text: "r" }, { type: "image", data: "AAAA", mimeType: "image/jpeg" }]);
    expect(toolResultContent("r", [img], mockModel())).toEqual([{ type: "text", text: "r" }]);
    expect(shownToolImages([img, { data: "BBBB", mimeType: "image/png" }])).toEqual([{ mediaId: "img_abcdef123", index: 0, url: img.url, mimeType: "image/jpeg" }]);
  });

  let sessions: FileSessionStore;
  let calls: Array<{ messages: any[] }>;
  let model: any;
  beforeEach(() => {
    sessions = new FileSessionStore(dir);
    calls = [];
  });

  function deps(): CompletionRouteDeps {
    const script = mockTurnSequence([mockToolCallResponse("mcp__printer__camera_snapshot", {}), mockTextResponse("The print looks fine.")]);
    return {
      getAgents: async () => [{ name: "maker" }],
      getConfig: () => ({ settings: {} }),
      getMemoryStore: () => undefined,
      getSessionStore: () => sessions,
      getStore: () => undefined,
      emit: () => {},
      resolveAgentModel: async () => ({ model, streamOpts: {} }),
      buildAgentPrompt: () => "You are the maker.",
      resolveAgentTools: async () => ({
        tools: [{ name: "mcp__printer__camera_snapshot", label: "snapshot", description: "A camera snapshot.", parameters: { type: "object", properties: {} } }],
        executor: async (_name: string, _args: Record<string, unknown>, context) => {
          context?.onImages?.([img]);
          return `[image 1 (image/jpeg): media ${img.mediaId}#0 — shown to the person in this chat; file .polpo/media/images/${img.mediaId}/0.jpg]`;
        },
      }),
      streamLLM: (_m: unknown, context: { messages: any[] }) => {
        calls.push({ messages: [...context.messages] });
        return script() as any;
      },
    };
  }

  async function run(stream: boolean) {
    const app = completionRoutes(deps);
    const res = await app.request("/", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "maker", stream, messages: [{ role: "user", content: "How is the print going?" }] }),
    });
    expect(res.status).toBe(200);
    return { body: await res.text(), sessionId: res.headers.get("x-session-id")! };
  }

  const toolResultOf = () => calls[1]!.messages.find((m) => m.role === "toolResult");

  it("streaming, vision model: the model sees the image, the SSE result and the stored call carry it", async () => {
    model = { ...mockModel(), input: ["text", "image"] };
    const { body, sessionId } = await run(true);
    expect(toolResultOf().content).toEqual([{ type: "text", text: expect.stringContaining("media img_abcdef123#0") }, { type: "image", data: "AAAA", mimeType: "image/jpeg" }]);
    const chunks = body.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
    const done = chunks.map((c) => c.choices?.[0]?.tool_call).find((t) => t?.state === "completed");
    expect(done.images).toEqual([{ mediaId: "img_abcdef123", index: 0, url: img.url, mimeType: "image/jpeg" }]);
    const stored = (await sessions.getMessages(sessionId)).find((m) => m.role === "assistant")!;
    expect(stored.toolCalls?.[0]?.images).toEqual([{ mediaId: "img_abcdef123", index: 0, url: img.url, mimeType: "image/jpeg" }]);
  });

  it("non-streaming, text-only model: the text only, the stored call still carries the image", async () => {
    model = mockModel();
    const { sessionId } = await run(false);
    expect(toolResultOf().content).toEqual([{ type: "text", text: expect.stringContaining("media img_abcdef123#0") }]);
    const stored = (await sessions.getMessages(sessionId)).find((m) => m.role === "assistant")!;
    expect(stored.toolCalls?.[0]?.images?.[0]?.mediaId).toBe("img_abcdef123");
  });

  it("the capture's files are where the hint says", async () => {
    const r = await media.saveCapture([{ bytes: new Uint8Array(JPEG) }], { kind: "chat" }, "connector:printer/camera_snapshot");
    expect(existsSync(join(dir, `media/images/${r.id}/0.jpg`))).toBe(true);
  });
});

/**
 * image_analyze must put the image in front of a model that sees it:
 *  - reproduction of the "[image]" bug: a photo of a few MB counted as text tokens made the
 *    compactor "shorten" the only message, and the model got the text "[image]";
 *  - Claude on Bedrock receives the image as bytes (pi-ai's Converse mapping);
 *  - the vision model: the agent's own when it sees images, settings.visionModel, Polpo's, else
 *    the first connected vision model (Bedrock: global.* only), else an error naming the setting;
 *  - /volumes/<name>/… read through the volume layer when the file system cannot, never an empty image.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig, PolpoSettings } from "@polpo-ai/core";
import { ContextCompactor } from "../../packages/core/src/context-compactor.js";
import { IMAGE_TOKEN_ESTIMATE, contextBudgetForModel, estimateContextTokens, estimateMessageTokens } from "../../packages/core/src/context-compaction.js";
import { resolveVisionModel, preferGlobalBedrock, type VisionModelDeps, type VisionModelInfo } from "../media/vision-model.js";
import { MediaService, registerMediaService } from "../media/service.js";
import { createImageTools, visionModelSpec } from "../tools/image-tools.js";

/** A JPEG of `bytes` bytes (valid magic, then filler): its base64 is what the chat carries. */
function bigJpeg(bytes: number): Buffer {
  const b = Buffer.alloc(bytes, 0x41);
  b.set([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1], 0);
  return b;
}
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe("the image reaches the model (compaction)", () => {
  // gm-05.jpg on sitoinchat: 2,826,583 bytes → 3.77 M base64 characters → ~1.26 M "tokens" as text
  const photo = bigJpeg(2_826_583).toString("base64");
  const message = { role: "user", content: [{ type: "text", text: "Describe the photo." }, { type: "image", data: photo, mimeType: "image/jpeg" }] };

  test("an image counts as a fixed number of tokens, not as its base64", () => {
    expect(estimateMessageTokens(message)).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 100);
    expect(estimateContextTokens({ messages: [message] })).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 100);
    // the OpenAI shape too (the chat pipeline's input)
    const openai = { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${photo}` } }] };
    expect(estimateMessageTokens(openai)).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 100);
  });

  test("a single message with a 2.8 MB photo goes to a 1M-window model untouched (it used to become \"[image]\")", async () => {
    const budget = contextBudgetForModel({ contextWindow: 1_000_000, maxTokens: 64_000 });
    const compactor = new ContextCompactor({ budget, baseTokens: () => 2_000 });
    const out = await compactor.prepare([message]);
    expect(out.info).toBeNull();
    expect(out.messages[0]).toBe(message);
    expect(JSON.stringify(out.messages)).not.toContain("[image]");
  });

  test("even with a 200K window (Haiku 4.5) the photo is not dropped", async () => {
    const compactor = new ContextCompactor({ budget: contextBudgetForModel({ contextWindow: 200_000, maxTokens: 8_000 }), baseTokens: () => 2_000 });
    const out = await compactor.prepare([message]);
    expect(out.info).toBeNull();
    expect((out.messages[0].content as any[])[1]).toMatchObject({ type: "image", data: photo });
  });

  test("a shortened message keeps its images (only the text is cut)", async () => {
    const budget = contextBudgetForModel({ contextWindow: 100_000, maxTokens: 8_000 });
    const compactor = new ContextCompactor({ budget, baseTokens: () => 1_000 });
    const huge = { role: "user", content: [{ type: "text", text: "x".repeat(400_000) }, { type: "image", data: photo, mimeType: "image/jpeg" }] };
    const out = await compactor.prepare([huge]);
    expect(out.info?.mode).toBe("truncate");
    const parts = out.messages[0].content as any[];
    expect(parts.find((p) => p.type === "image")).toMatchObject({ data: photo, mimeType: "image/jpeg" });
    expect(parts[0].text).toContain("[Message shortened to fit the context window]");
  });
});

describe("Claude on Bedrock receives the image (pi-ai Converse request mapping)", () => {
  test("an image part becomes an image block with the bytes and the format", async () => {
    const { getBuiltinModel } = await import("@earendil-works/pi-ai/providers/all");
    const { stream } = await import("@earendil-works/pi-ai/api/bedrock-converse-stream" as string) as { stream: (...a: any[]) => AsyncIterable<any> };
    const model = getBuiltinModel("amazon-bedrock" as never, "global.anthropic.claude-sonnet-5-5" as never) as any;
    expect(model?.input).toContain("image");
    const jpeg = bigJpeg(64 * 1024);
    let payload: any;
    const events = stream(model, {
      systemPrompt: "Look.",
      messages: [{ role: "user", content: [{ type: "text", text: "What is it?" }, { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }], timestamp: Date.now() }],
    }, {
      env: { AWS_BEDROCK_SKIP_AUTH: "1", AWS_REGION: "us-east-1" },
      // capture the request and stop before anything is sent
      onPayload: (input: unknown) => { payload = input; throw new Error("captured"); },
    });
    for await (const _ of events) { /* drain until the error event */ }
    expect(payload?.modelId).toBe("global.anthropic.claude-sonnet-5-5");
    const blocks = payload.messages[0].content as any[];
    const image = blocks.find((b) => b.image)?.image;
    expect(image?.format).toBe("jpeg");
    expect(Buffer.from(image.source.bytes).equals(jpeg)).toBe(true);
    expect(JSON.stringify(blocks.filter((b) => b.text))).not.toContain("[image]");
  });
});

// ── the vision model ──

const CATALOG: Record<string, VisionModelInfo[]> = {
  "amazon-bedrock": [
    { provider: "amazon-bedrock", id: "us.anthropic.claude-sonnet-5-5", input: ["text", "image"] },
    { provider: "amazon-bedrock", id: "global.anthropic.claude-sonnet-5-5", input: ["text", "image"] },
    { provider: "amazon-bedrock", id: "global.anthropic.claude-haiku-5-5", input: ["text", "image"] },
    { provider: "amazon-bedrock", id: "global.zai.glm-text", input: ["text"] },
  ],
  anthropic: [{ provider: "anthropic", id: "claude-sonnet-5-5", input: ["text", "image"] }],
  openai: [{ provider: "openai", id: "gpt-5.4-mini", input: ["text", "image"] }, { provider: "openai", id: "gpt-text", input: ["text"] }],
  zai: [{ provider: "zai", id: "glm-5.3", input: ["text"] }],
};

function deps(o: { settings?: PolpoSettings; agents?: AgentConfig[]; connected?: string[] } = {}): VisionModelDeps {
  const connected = o.connected ?? ["amazon-bedrock"];
  return {
    settings: () => o.settings,
    agents: () => o.agents ?? [],
    resolveModel: (spec) => {
      const i = spec.indexOf(":");
      const provider = spec.slice(0, i);
      const m = (CATALOG[provider] ?? []).find((x) => x.id === spec.slice(i + 1));
      if (!m) throw new Error(`Model "${spec.slice(i + 1)}" not found for provider "${provider}"`);
      return m;
    },
    hasCredentials: (p) => connected.includes(p),
    connectedProviders: () => connected,
    providerModels: (p) => CATALOG[p] ?? [],
  };
}

const kimi = { name: "kimi", engine: { harness: "opencode", model: "@cf/zai-org/glm-5.3" } } as unknown as AgentConfig;

describe("resolveVisionModel", () => {
  const prevEnv = process.env.POLPO_MODEL;
  beforeEach(() => { delete process.env.POLPO_MODEL; });
  afterEach(() => { if (prevEnv === undefined) delete process.env.POLPO_MODEL; else process.env.POLPO_MODEL = prevEnv; });

  test("a harness agent (no Polpo model): the first connected vision model, a Bedrock global profile", async () => {
    expect(await resolveVisionModel({ agent: "kimi" }, deps({ agents: [kimi] }))).toEqual({ model: "amazon-bedrock:global.anthropic.claude-sonnet-5-5", source: "auto" });
  });

  test("settings.visionModel comes before the automatic choice", async () => {
    const d = deps({ agents: [kimi], settings: { visionModel: "amazon-bedrock:global.anthropic.claude-haiku-5-5" } as PolpoSettings });
    expect(await resolveVisionModel({ agent: "kimi" }, d)).toEqual({ model: "amazon-bedrock:global.anthropic.claude-haiku-5-5", source: "setting" });
  });

  test("a native agent whose model sees images answers itself", async () => {
    const reader = { name: "reader", model: "openai:gpt-5.4-mini" } as AgentConfig;
    expect(await resolveVisionModel({ agent: "reader" }, deps({ agents: [reader], connected: ["openai"] }))).toEqual({ agent: "reader", source: "agent" });
  });

  test("a text-only agent model falls back (to the setting, then the connected providers)", async () => {
    const writer = { name: "writer", model: "zai:glm-5.3" } as AgentConfig;
    expect(await resolveVisionModel({ agent: "writer" }, deps({ agents: [writer], connected: ["zai", "openai"] }))).toEqual({ model: "openai:gpt-5.4-mini", source: "auto" });
  });

  test("an agent model whose provider is not connected (anthropic without a key) falls back", async () => {
    const a = { name: "a", model: "anthropic:claude-sonnet-5-5" } as AgentConfig;
    expect((await resolveVisionModel({ agent: "a" }, deps({ agents: [a], connected: ["amazon-bedrock"] }))).model).toBe("amazon-bedrock:global.anthropic.claude-sonnet-5-5");
  });

  test("keyed providers before OAuth-only ones (an expired login must not be picked first)", async () => {
    const d = { ...deps({ connected: ["anthropic", "openai"] }), oauthOnly: (p: string) => p === "anthropic" };
    expect(await resolveVisionModel({}, d)).toEqual({ model: "openai:gpt-5.4-mini", source: "auto" });
  });

  test("Bedrock: regional profiles become global (never us.*)", async () => {
    expect(preferGlobalBedrock("amazon-bedrock:us.anthropic.claude-sonnet-5-5", deps())).toBe("amazon-bedrock:global.anthropic.claude-sonnet-5-5");
    expect(preferGlobalBedrock("amazon-bedrock:anthropic.claude-haiku-5-5", deps())).toBe("amazon-bedrock:global.anthropic.claude-haiku-5-5");
    expect(await resolveVisionModel({ model: "amazon-bedrock:us.anthropic.claude-sonnet-5-5" }, deps())).toEqual({ model: "amazon-bedrock:global.anthropic.claude-sonnet-5-5", source: "request" });
    // the automatic choice never picks a regional profile
    const d = deps();
    d.providerModels = () => CATALOG["amazon-bedrock"].filter((m) => !m.id.startsWith("global.anthropic"));
    await expect(resolveVisionModel({}, d)).rejects.toThrow(/settings\.visionModel/);
  });

  test("a model asked for that cannot be used is a clear error (not a silent fallback)", async () => {
    await expect(resolveVisionModel({ model: "openai:gpt-5.4-mini" }, deps())).rejects.toThrow(/no credentials for provider openai/);
    await expect(resolveVisionModel({ model: "openai:gpt-text" }, deps({ connected: ["openai"] }))).rejects.toThrow(/does not take images/);
  });

  test("nothing usable: the error names settings.visionModel and why the agent's model did not work", async () => {
    const err = await resolveVisionModel({ agent: "kimi" }, deps({ agents: [kimi], connected: ["zai"] })).catch((e) => e);
    expect(err.message).toMatch(/settings\.visionModel/);
    expect(err.message).toMatch(/kimi runs on a harness/);
    expect(err.status).toBe(400);
  });

  test("model specs written by agents", () => {
    expect(visionModelSpec("global.anthropic.claude-sonnet-5-5", undefined)).toBe("amazon-bedrock:global.anthropic.claude-sonnet-5-5");
    expect(visionModelSpec("global.anthropic.claude-haiku-4-5-20251001-v1:0", undefined)).toBe("amazon-bedrock:global.anthropic.claude-haiku-4-5-20251001-v1:0");
    expect(visionModelSpec("amazon-bedrock:global.anthropic.claude-sonnet-5-5", undefined)).toBe("amazon-bedrock:global.anthropic.claude-sonnet-5-5");
    expect(visionModelSpec("claude-sonnet-5-5", "anthropic")).toBe("anthropic:claude-sonnet-5-5");
    expect(visionModelSpec("gpt-5.4-mini", undefined)).toBe("openai:gpt-5.4-mini");
    expect(visionModelSpec("  ", "openai")).toBeUndefined();
  });
});

// ── the tool: reading the image ──

describe("image_analyze reads the image or says why", () => {
  let dir: string;
  let polpoDir: string;
  const visionTurn = vi.fn(async (req: { image: { data: string; mimeType: string } }) => ({ text: `saw ${req.image.mimeType} ${Buffer.from(req.image.data, "base64").byteLength}`, model: "m" }));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "polpo-vision-"));
    polpoDir = join(dir, ".polpo");
    registerMediaService(polpoDir, new MediaService({ polpoDir: () => polpoDir, settings: () => undefined, vault: () => undefined, visionTurn }));
    visionTurn.mockClear();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const analyze = (ctx: Record<string, unknown> = {}) => createImageTools(dir, ["/volumes", dir], ["image_analyze"], undefined, undefined, { polpoDir, agent: "kimi", ...ctx })[0];
  const text = (r: any) => r.content[0].text as string;

  test("a /volumes path this server cannot read goes through the volume layer (bucket)", async () => {
    const readVolumeFile = vi.fn(async () => PNG);
    const out = await analyze({ readVolumeFile }).execute("1", { path: "/volumes/research/lead/foto/gm-05.png" });
    expect(readVolumeFile).toHaveBeenCalledWith("research", "lead/foto/gm-05.png");
    expect(text(out)).toBe(`saw image/png ${PNG.byteLength}`);
  });

  test("unreadable everywhere: an error naming the path, no model call with an empty image", async () => {
    const readVolumeFile = vi.fn(async () => { throw new Error('"lead/x.jpg" not found in storage "research"'); });
    const out = await analyze({ readVolumeFile }).execute("1", { path: "/volumes/research/lead/x.jpg" });
    expect(text(out)).toMatch(/Error reading image file: cannot read \/volumes\/research\/lead\/x\.jpg/);
    expect(text(out)).toContain("not found in storage");
    expect(visionTurn).not.toHaveBeenCalled();
  });

  test("an empty file or a file that is not an image is an error", async () => {
    writeFileSync(join(dir, "empty.jpg"), Buffer.alloc(0));
    expect(text(await analyze().execute("1", { path: "empty.jpg" }))).toMatch(/is empty \(0 bytes\)/);
    writeFileSync(join(dir, "notes.txt"), "hello");
    expect(text(await analyze().execute("2", { path: "notes.txt" }))).toMatch(/is not a PNG, JPEG, GIF or WebP image/);
    expect(visionTurn).not.toHaveBeenCalled();
  });

  test("a large photo is sent whole (2.8 MB)", async () => {
    writeFileSync(join(dir, "gm-05.jpg"), bigJpeg(2_826_583));
    expect(text(await analyze().execute("1", { path: "gm-05.jpg" }))).toBe("saw image/jpeg 2826583");
  });
});

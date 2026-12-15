/**
 * The agents' image tools: thin wrappers over the media primitive (src/media/service.ts).
 *
 *   image_generate  a prompt (and reference images) → images, saved as instance assets with their
 *                   provenance in the media log and copied to the agent's `path`
 *   image_edit      change an image of the workspace (optionally inside a mask) → the same
 *   image_analyze   look at an image of the workspace: a turn of the chat pipeline with the image
 *                   attached (the one asked for, the agent's own when it sees images, settings.visionModel,
 *                   else the first connected vision model: src/media/vision-model.ts), without tools
 *   video_generate  unchanged (video-tools.ts): the next media type, same shape later
 *
 * No provider is called from here: the model, the gateway and its key are the instance's
 * (settings.imageModel through the shared gateway resolver), every call is in the media log with the
 * agent (and its task) as caller and its cost recorded as model usage. Given with the tool's name in
 * the agent's allowedTools (or image_*), as before.
 */

import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { parseModelSpec } from "@polpo-ai/core";
import type { FileSystem } from "@polpo-ai/core/filesystem";
import { sniffImageMime, type ImageInput, type MediaCaller } from "@polpo-ai/core/media";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { resolveAllowedPaths, assertPathAllowed, TOOL_PATH_HINT } from "./path-sandbox.js";
import { readBytes, toolFs, writeBytes } from "./tool-fs.js";
import type { ResolvedVault } from "../vault/index.js";
import { mediaServiceFor, type MediaResult } from "../media/service.js";
import type { MediaAccess } from "../core/media-bridge.js";
import { createVideoGenerateTool } from "./video-tools.js";

type ToolResult = AgentToolResult<any>;

const MAX_IMAGE_SIZE = 20 * 1024 * 1024; // 20 MB

const EXT_MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
};

/** Where the agent's image tools reach the media service and who they act for. */
export interface ImageToolsContext {
  polpoDir?: string;
  agent?: string;
  taskId?: string;
  missionId?: string;
  sessionId?: string;
  /**
   * A file of a volume ("/volumes/<name>/<key>") that the tools' file system cannot read (a bucket
   * this server does not mount): its bytes through the volume layer. Default: the instance's
   * storage runtime (src/storage/runtime.ts).
   */
  readVolumeFile?: (volume: string, key: string) => Promise<Buffer>;
  /**
   * A task run's way to the server's media service (core/media-bridge.ts: over the notification
   * socket, as the run's agent). The runner is a separate process: the service is registered only in
   * the server process, where it is used directly.
   */
  media?: MediaAccess;
  /** The agent's own image model (agent.imageModel): used when a call names none. */
  defaultModel?: string;
}

const VOLUME_PATH = /^\/volumes\/([^/]+)\/(.+)$/;

/**
 * A volume's file read through the instance's storage runtime (the bucket's API: no mount needed):
 * in the server process directly, from a task run through the server (the media bridge, as the
 * run's agent).
 */
async function storageVolumeFile(ctx: ImageToolsContext, volume: string, key: string): Promise<Buffer> {
  const { existingStorageRuntime } = await import("../storage/runtime.js");
  const runtime = ctx.polpoDir ? existingStorageRuntime(ctx.polpoDir) : undefined;
  if (!runtime) {
    if (ctx.media?.readVolumeFile) return ctx.media.readVolumeFile(volume, key);
    throw new Error(ctx.polpoDir ? "the volume layer is not available on this server" : "the volume layer is not available here");
  }
  const dir = await mkdtemp(join(tmpdir(), "polpo-volume-"));
  try {
    const r = await runtime.readObject(ctx.agent, volume, key, { saveDir: dir, maxBytes: 1 });
    return r.kind === "file" ? await readFile(r.savedTo) : Buffer.from(r.text, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * An image file's bytes: through the tools' file system (this machine, or the remote computer
 * where volumes are attached at /volumes/<name>), else, for a volume path, through the volume
 * layer. Never an empty image: a file that cannot be read is an error naming the path.
 */
async function imageBytes(fs: FileSystem, file: string, ctx: ImageToolsContext): Promise<Buffer> {
  let bytes: Buffer | undefined;
  let firstError: unknown;
  try {
    bytes = await readBytes(fs, file);
  } catch (err) {
    firstError = err;
  }
  const volume = VOLUME_PATH.exec(file);
  if ((!bytes || bytes.byteLength === 0) && volume) {
    try {
      bytes = await (ctx.readVolumeFile ?? ((v, k) => storageVolumeFile(ctx, v, k)))(volume[1], volume[2]);
    } catch (err) {
      const first = firstError instanceof Error ? firstError.message : firstError ? String(firstError) : "empty file";
      throw new Error(`cannot read ${file}: ${first}; through the volume "${volume[1]}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!bytes) throw firstError instanceof Error ? firstError : new Error(`cannot read ${file}`);
  if (bytes.byteLength === 0) throw new Error(`${file} is empty (0 bytes): no image to look at`);
  return bytes;
}

const errorResult = (text: string, details: Record<string, unknown> = {}): ToolResult => ({ content: [{ type: "text", text }], details: { error: true, ...details } });

/** The instance's media service in the server process, else the task run's bridge to it. */
function serviceOf(ctx: ImageToolsContext): MediaAccess | undefined {
  return (ctx.polpoDir ? mediaServiceFor(ctx.polpoDir) : undefined) ?? ctx.media;
}

function callerOf(ctx: ImageToolsContext): MediaCaller {
  return {
    kind: "agent", ...(ctx.agent ? { id: ctx.agent } : {}), ...(ctx.taskId ? { taskId: ctx.taskId, label: `task ${ctx.taskId}` } : {}),
    ...(ctx.missionId ? { missionId: ctx.missionId } : {}), ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
  };
}

/**
 * The model asked for: "gateway:provider/model" or "provider/model" go to the media service; the old
 * fal.ai ids ("fal-ai/flux/dev"…) are no longer called directly: the instance's image model answers.
 */
function modelParam(model: string | undefined): { model?: string; note?: string } {
  if (!model?.trim()) return {};
  if (/^fal-ai\//.test(model.trim())) return { note: `The fal.ai model "${model}" is no longer called directly: the instance's image model was used (Settings → Media).` };
  return { model: model.trim() };
}

/** An image of the workspace as inline bytes for the media service. */
async function workspaceImage(fs: FileSystem, file: string, ctx: ImageToolsContext = {}): Promise<{ base64: string; mimeType: string }> {
  const bytes = await imageBytes(fs, file, ctx);
  if (bytes.byteLength > MAX_IMAGE_SIZE) throw new Error(`Image file too large: ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB (max ${MAX_IMAGE_SIZE / 1024 / 1024} MB)`);
  const sniffed = sniffImageMime(new Uint8Array(bytes));
  const byExt = EXT_MIME[extname(file).toLowerCase()];
  if (!sniffed && !byExt) throw new Error(`${file} is not a PNG, JPEG, GIF or WebP image`);
  return { base64: Buffer.from(bytes).toString("base64"), mimeType: sniffed ?? byExt! };
}

/**
 * The model asked for image_analyze as "provider:model": `provider` + `model`, a full spec, or a bare
 * id whose provider is inferred (Bedrock profiles: global.…/us.…/anthropic.…; else the id's prefix).
 */
export function visionModelSpec(model: string | undefined, provider: string | undefined): string | undefined {
  const m = model?.trim();
  if (!m) return undefined;
  if (provider?.trim()) return m.startsWith(`${provider.trim()}:`) ? m : `${provider.trim()}:${m}`;
  // a Bedrock model id or inference profile (it may hold a colon itself: "…-v1:0")
  if (/^((global|us|us-gov|eu|apac|au|jp|ca)\.)?(anthropic|amazon|meta|mistral|cohere|deepseek|qwen|openai)\./.test(m)) return `amazon-bedrock:${m}`;
  if (/^[^\s:/]+:\S+$/.test(m)) return m;
  try {
    const parsed = parseModelSpec(m);
    return `${parsed.provider}:${parsed.modelId}`;
  } catch {
    return m;
  }
}

/** The output files: path for the first image, path-2, path-3… for the next (with each image's own extension). */
function outputPaths(filePath: string, result: MediaResult): string[] {
  const ext = extname(filePath);
  const stem = ext ? filePath.slice(0, -ext.length) : filePath;
  return result.images.map((img, i) => {
    const own = `.${img.path.split(".").pop() ?? "png"}`;
    const wanted = ext && (EXT_MIME[ext.toLowerCase()] === img.mimeType) ? ext : own;
    return i === 0 ? `${stem}${wanted}` : `${stem}-${i + 1}${wanted}`;
  });
}

/** Copy the result's images to the agent's workspace and describe them. */
async function deliver(fs: FileSystem, filePath: string, result: MediaResult, note?: string): Promise<ToolResult> {
  const paths = outputPaths(filePath, result);
  for (const [i, img] of result.images.entries()) {
    await writeBytes(fs, paths[i], readFileSync(img.file));
  }
  const lines = [
    ...result.images.map((img, i) => `Image saved: ${paths[i]} (${(img.bytes / 1024).toFixed(1)} KB${img.width && img.height ? `, ${img.width}x${img.height}` : ""})`),
    `Model: ${result.model}${result.usedFallback ? " (fallback)" : ""} · cost $${result.costUsd.toFixed(4)} · media ${result.id}`,
    ...(result.warnings.length ? [`Warnings: ${result.warnings.join("; ")}`] : []),
    ...(note ? [note] : []),
  ];
  const first = result.images[0];
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: {
      provider: "media", model: result.model, mediaId: result.id, path: paths[0], paths, bytes: first?.bytes,
      ...(first?.width && first?.height ? { size: `${first.width}x${first.height}` } : {}), costUsd: result.costUsd,
    },
  };
}

// ─── Tool: image_generate ───

const ImageGenerateSchema = Type.Object({
  prompt: Type.String({ description: "Text prompt describing the image to generate" }),
  path: Type.String({ description: "Output file path (e.g. 'output.png'). Several images: output.png, output-2.png…" }),
  model: Type.Optional(Type.String({ description: "Another image model than the instance's: 'gateway:provider/model' (e.g. 'vercel-ai-gateway:bfl/flux-2-pro'). Default: Settings → Media." })),
  size: Type.Optional(Type.String({ description: "Image size as 'WIDTHxHEIGHT' (e.g. '1024x1024', '1536x1024'). Default: the model's." })),
  n: Type.Optional(Type.Number({ description: "How many variants (default 1)." })),
  seed: Type.Optional(Type.Number({ description: "Random seed for reproducible results (models that support it)." })),
  reference_images: Type.Optional(Type.Array(Type.String(), { description: "Image files of the workspace the result should follow (style, subject)." })),
  num_inference_steps: Type.Optional(Type.Number({ description: "Deprecated (fal.ai only): ignored." })),
  guidance_scale: Type.Optional(Type.Number({ description: "Deprecated (fal.ai only): ignored." })),
});

function createGenerateTool(cwd: string, sandbox: string[], fs: FileSystem, ctx: ImageToolsContext): AgentTool<typeof ImageGenerateSchema> {
  return {
    name: "image_generate",
    label: "Generate Image",
    description: "Generate images from a text prompt with the instance's image model (Settings → Media). "
      + "The images are kept as assets with their provenance (Media page) and saved to `path` in your workspace. "
      + "Optional reference_images (workspace files) guide style or subject. " + TOOL_PATH_HINT,
    parameters: ImageGenerateSchema,
    async execute(_id, params) {
      const filePath = resolve(cwd, params.path);
      assertPathAllowed(filePath, sandbox, "image_generate");
      const service = serviceOf(ctx);
      if (!service) return errorResult("Image generation error: the media service is not available on this server");
      try {
        const refs: ImageInput[] = [];
        for (const p of params.reference_images ?? []) {
          const f = resolve(cwd, p);
          assertPathAllowed(f, sandbox, "image_generate");
          refs.push(await workspaceImage(fs, f, ctx));
        }
        const m = modelParam(params.model ?? ctx.defaultModel);
        const result = await service.generateImage({
          prompt: params.prompt, ...(params.size ? { size: params.size } : {}), ...(params.n ? { n: params.n } : {}),
          ...(params.seed !== undefined ? { seed: params.seed } : {}), ...(m.model ? { model: m.model } : {}), ...(refs.length ? { referenceImages: refs } : {}),
        }, callerOf(ctx));
        return await deliver(fs, filePath, result, m.note);
      } catch (err: any) {
        return errorResult(`Image generation error: ${err.message}`, { message: err.message });
      }
    },
  };
}

// ─── Tool: image_edit ───

const ImageEditSchema = Type.Object({
  image: Type.Union([Type.String(), Type.Array(Type.String())], { description: "The image file to change (or several to compose), in your workspace" }),
  prompt: Type.String({ description: "What to change, e.g. 'Add a watercolor effect'" }),
  path: Type.String({ description: "Output file path (e.g. 'edited.png')" }),
  mask: Type.Optional(Type.String({ description: "A mask image file: its transparent areas mark the region to replace (same size as the image)" })),
  model: Type.Optional(Type.String({ description: "Another image model than the instance's: 'gateway:provider/model' (it must take image inputs)." })),
  size: Type.Optional(Type.String({ description: "Output size 'WIDTHxHEIGHT'" })),
  n: Type.Optional(Type.Number({ description: "How many variants (default 1)." })),
});

function createEditTool(cwd: string, sandbox: string[], fs: FileSystem, ctx: ImageToolsContext): AgentTool<typeof ImageEditSchema> {
  return {
    name: "image_edit",
    label: "Edit Image",
    description: "Change an image of your workspace with a prompt (or compose several images), optionally inside a mask, with the instance's image model "
      + "(it must take image inputs, e.g. openai/gpt-image-2). The result is kept as an asset (Media page) and saved to `path`. " + TOOL_PATH_HINT,
    parameters: ImageEditSchema,
    async execute(_id, params) {
      const filePath = resolve(cwd, params.path);
      assertPathAllowed(filePath, sandbox, "image_edit");
      const service = serviceOf(ctx);
      if (!service) return errorResult("Image edit error: the media service is not available on this server");
      try {
        const read = async (p: string) => { const f = resolve(cwd, p); assertPathAllowed(f, sandbox, "image_edit"); return workspaceImage(fs, f, ctx); };
        const sources = await Promise.all((Array.isArray(params.image) ? params.image : [params.image]).map(read));
        const mask = params.mask ? await read(params.mask) : undefined;
        const m = modelParam(params.model ?? ctx.defaultModel);
        const result = await service.editImage({
          image: sources.length === 1 ? sources[0] : sources, prompt: params.prompt, ...(mask ? { mask } : {}),
          ...(params.size ? { size: params.size } : {}), ...(params.n ? { n: params.n } : {}), ...(m.model ? { model: m.model } : {}),
        }, callerOf(ctx));
        return await deliver(fs, filePath, result, m.note);
      } catch (err: any) {
        return errorResult(`Image edit error: ${err.message}`, { message: err.message });
      }
    },
  };
}

// ─── Tool: image_analyze ───

const ImageAnalyzeSchema = Type.Object({
  path: Type.String({ description: "Path to the image file to analyze (on a remote computer: a file of that computer, e.g. /home/…, /tmp/…, /volumes/<name>/…)" }),
  prompt: Type.Optional(Type.String({ description: "Question or instruction about the image (default: 'Describe this image in detail')" })),
  provider: Type.Optional(Type.String({ description: "With model: the model's provider (e.g. amazon-bedrock, anthropic, openai). Usually leave out." })),
  model: Type.Optional(Type.String({ description: "A vision-capable model to look with ('provider:model', e.g. 'amazon-bedrock:global.anthropic.claude-sonnet-5-5'). Usually leave out: the default sees images." })),
  max_tokens: Type.Optional(Type.Number({ description: "Deprecated: ignored (the chat's limits apply)." })),
});

function createAnalyzeTool(cwd: string, sandbox: string[], fs: FileSystem, ctx: ImageToolsContext): AgentTool<typeof ImageAnalyzeSchema> {
  return {
    name: "image_analyze",
    label: "Analyze Image",
    description: "Look at an image of your workspace and answer about it: describe it, read its text (OCR), answer questions, read charts. "
      + "It is a chat turn with the image attached: by default your own model when it sees images, else the instance's vision model "
      + "(Settings → Media), else the first connected vision model. Works even when your own model cannot see images. " + TOOL_PATH_HINT,
    parameters: ImageAnalyzeSchema,
    async execute(_id, params) {
      const filePath = resolve(cwd, params.path);
      assertPathAllowed(filePath, sandbox, "image_analyze");
      let image: { base64: string; mimeType: string };
      try {
        image = await workspaceImage(fs, filePath, ctx);
      } catch (err: any) {
        return errorResult(`Error reading image file: ${err.message}`, { message: "file_read_error" });
      }
      const service = serviceOf(ctx);
      if (!service) return errorResult("Image analysis error: the media service is not available on this server");
      const model = visionModelSpec(params.model, params.provider);
      try {
        const r = await service.analyzeImage({
          prompt: params.prompt ?? "Describe this image in detail.", image: { data: image.base64, mimeType: image.mimeType },
          ...(model ? { model } : {}), ...(ctx.agent && !model ? { agent: ctx.agent } : {}),
        });
        return {
          content: [{ type: "text", text: r.text }],
          details: { provider: "chat", ...(r.model ? { model: r.model } : {}), path: filePath, imageSize: Buffer.from(image.base64, "base64").byteLength, ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}) },
        };
      } catch (err: any) {
        return errorResult(`Image analysis error: ${err.message}`, { message: err.message });
      }
    },
  };
}

// ─── Factory ───

export type ImageToolName = "image_generate" | "image_edit" | "image_analyze" | "video_generate";

export const ALL_IMAGE_TOOL_NAMES: ImageToolName[] = ["image_generate", "image_edit", "image_analyze", "video_generate"];

/**
 * Create the image tools (and video_generate).
 *
 * @param cwd - Working directory for resolving file paths
 * @param allowedPaths - Sandbox paths for file validation
 * @param allowedTools - Optional filter — only include tools whose names appear here (wildcards expanded upstream).
 * @param vault - The agent's vault (video_generate's fal.ai key).
 * @param fs - Where images are read and saved (default: this machine's disk).
 * @param ctx - The media service's .polpo directory and who the tools act for (agent, task, mission, chat).
 */
export function createImageTools(
  cwd: string,
  allowedPaths?: string[],
  allowedTools?: string[],
  vault?: ResolvedVault,
  fs?: FileSystem,
  ctx: ImageToolsContext = {},
): AgentTool<any>[] {
  const sandbox = resolveAllowedPaths(cwd, allowedPaths);
  const _fs = toolFs(fs);

  const factories: Record<ImageToolName, () => AgentTool<any>> = {
    image_generate: () => createGenerateTool(cwd, sandbox, _fs, ctx),
    image_edit: () => createEditTool(cwd, sandbox, _fs, ctx),
    image_analyze: () => createAnalyzeTool(cwd, sandbox, _fs, ctx),
    video_generate: () => createVideoGenerateTool(cwd, sandbox, _fs, vault),
  };

  const names = allowedTools
    ? ALL_IMAGE_TOOL_NAMES.filter(n => allowedTools.some(a => a.toLowerCase() === n))
    : ALL_IMAGE_TOOL_NAMES;

  return names.map(n => factories[n]());
}


/**
 * The media primitive from a task run (runner.ts, any engine: Polpo's, a harness, a CLI): the runner
 * is a separate process without the instance's media service (registered by the server), so the
 * image tools (image_generate, image_edit, image_analyze) ask the orchestrator over the notification
 * socket. The server takes the agent, the task and the run from the run record (never from the
 * request), checks the agent has the tool, and runs the request with its own MediaService: the same
 * model, gateway key, fallback, assets, media log (the agent as caller, the task and its mission as
 * origin), costs and retention as a chat's.
 *
 * Payloads never travel on the socket line: the runner and the server share this machine and its
 * .polpo directory, so input images (references, the image to edit, its mask, the image to look at)
 * are staged as files under .polpo/tmp/media-bridge/<runId>/ and the server reads only from there;
 * the reply carries the result's asset files (.polpo/media/images/<id>/), which the tool copies to
 * the requested path through the run's file system (this machine or the run's remote computer).
 *
 * A volume file ("/volumes/<name>/<key>") that the run's file system cannot read (a bucket this
 * machine does not mount) is read by the server through its volume layer, as the run's agent, and
 * staged in the same folder for the runner to read (op "volume").
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { allowedToolsInclude, MEDIA_LIMITS, sniffImageMime, type AgentConfig, type ImageInput, type MediaCaller, type Task } from "@polpo-ai/core";
import type { RunRecord } from "./run-store.js";
import { requestOverSocket } from "./notification.js";
import type { MediaResult, MediaService, VisionTurnRequest } from "../media/service.js";

/**
 * The gateway waits up to 180 s per call (MediaService), and a failed call may be retried once with
 * settings.media.fallbackModel: a generation or an edit gets both, plus the saving.
 */
export const MEDIA_IMAGE_TIMEOUT_MS = 420_000;
/** An analysis is one chat turn with the image. */
export const MEDIA_ANALYZE_TIMEOUT_MS = 180_000;

/** The staged input images of a run, relative to .polpo. */
const STAGING = join("tmp", "media-bridge");

/** A staged image: a file of the run's staging folder (never bytes on the socket line). */
export interface StagedImage { file: string; mimeType?: string }

export type MediaToolName = "image_generate" | "image_edit" | "image_analyze";

export interface MediaWireRequest {
  type: "media";
  runId: string;
  op: "generate" | "edit" | "analyze" | "volume";
  prompt?: string;
  model?: string;
  size?: string;
  n?: number;
  seed?: number;
  /** generate: reference images; edit: the image(s) to change. */
  images?: StagedImage[];
  mask?: StagedImage;
  /** analyze: the image to look at. */
  image?: StagedImage;
  /** volume: the volume (name or id) and the file's key in it. */
  volume?: string;
  key?: string;
}

export type MediaWireReply =
  | { ok: true; result: MediaResult }
  | { ok: true; analysis: { text: string; model?: string; costUsd?: number } }
  | { ok: true; staged: StagedImage }
  | { ok: false; error: string };

/** How the image tools reach the media primitive: the server's MediaService, or a task run's way to it. */
export interface MediaAccess {
  generateImage(input: Record<string, unknown>, caller: MediaCaller): Promise<MediaResult>;
  editImage(input: Record<string, unknown>, caller: MediaCaller): Promise<MediaResult>;
  analyzeImage(req: VisionTurnRequest): Promise<{ text: string; model?: string; costUsd?: number }>;
  /** A task run only: a volume file through the server's volume layer, as the run's agent. */
  readVolumeFile?(volume: string, key: string): Promise<Buffer>;
}

/** The tool a request needs among the agent's tools. */
function toolOf(op: Exclude<MediaWireRequest["op"], "volume">): MediaToolName {
  return op === "generate" ? "image_generate" : op === "edit" ? "image_edit" : "image_analyze";
}

export function agentHasMediaTool(agent: { allowedTools?: string[] }, tool: MediaToolName): boolean {
  return allowedToolsInclude(agent.allowedTools, tool);
}

/** The staging folder of a run. */
export function mediaStagingDir(polpoDir: string, runId: string): string {
  return join(polpoDir, STAGING, runId.replace(/[^A-Za-z0-9_.-]/g, "_"));
}

/** An input as the runner has it (the tools read workspace images as base64). */
function inputBytes(i: ImageInput): { bytes: Buffer; mimeType?: string } {
  if ("base64" in i) {
    const raw = i.base64.startsWith("data:") ? i.base64.slice(i.base64.indexOf(",") + 1) : i.base64;
    return { bytes: Buffer.from(raw, "base64"), ...(i.mimeType ? { mimeType: i.mimeType } : {}) };
  }
  throw new Error("only image files of the workspace can be sent from a task run");
}

/**
 * Runner side: the media primitive over the notification socket. Input images are staged under
 * .polpo/tmp/media-bridge/<runId>/ for the time of the request; the caller the tool passes is
 * ignored (the server takes it from the run record).
 */
export function socketMedia(socketPath: string, runId: string, polpoDir: string): MediaAccess {
  const ask = async (
    op: MediaWireRequest["op"],
    build: (stage: (i: ImageInput) => StagedImage) => Omit<MediaWireRequest, "type" | "runId" | "op">,
    timeoutMs: number,
  ): Promise<MediaWireReply> => {
    const dir = join(mediaStagingDir(polpoDir, runId), `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`);
    let staged = 0;
    const stage = (i: ImageInput): StagedImage => {
      const { bytes, mimeType } = inputBytes(i);
      if (!staged) mkdirSync(dir, { recursive: true });
      const file = join(dir, `${staged++}.img`);
      writeFileSync(file, bytes);
      return { file, ...(mimeType ? { mimeType } : {}) };
    };
    try {
      const body = build(stage);
      const reply = await requestOverSocket(socketPath, { type: "media", runId, op, ...body }, timeoutMs);
      if (!reply.ok && reply.error === "no reply from Polpo in time") {
        return { ok: false, error: `the media service did not answer within ${Math.round(timeoutMs / 1000)} s (the image may still appear on the Media page)` };
      }
      return reply;
    } finally {
      if (staged) rmSync(dir, { recursive: true, force: true });
    }
  };
  const result = (reply: MediaWireReply): MediaResult => {
    if (!reply.ok) throw new Error(reply.error);
    if (!("result" in reply)) throw new Error("malformed reply from Polpo");
    // the asset files are the server's, in this .polpo: never read anything else
    const root = resolve(polpoDir);
    for (const img of reply.result.images) {
      const rel = relative(root, resolve(img.file));
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("the media service returned a file outside .polpo");
    }
    return reply.result;
  };
  const imageRequest = (input: Record<string, unknown>) => ({
    prompt: String(input.prompt ?? ""),
    ...(typeof input.model === "string" ? { model: input.model } : {}),
    ...(typeof input.size === "string" ? { size: input.size } : {}),
    ...(typeof input.n === "number" ? { n: input.n } : {}),
    ...(typeof input.seed === "number" ? { seed: input.seed } : {}),
  });
  return {
    generateImage: async (input) => result(await ask("generate", (stage) => ({
      ...imageRequest(input),
      ...(Array.isArray(input.referenceImages) && input.referenceImages.length ? { images: (input.referenceImages as ImageInput[]).map(stage) } : {}),
    }), MEDIA_IMAGE_TIMEOUT_MS)),
    editImage: async (input) => result(await ask("edit", (stage) => {
      const image = input.image as ImageInput | ImageInput[];
      return {
        ...imageRequest(input),
        images: (Array.isArray(image) ? image : [image]).map(stage),
        ...(input.mask ? { mask: stage(input.mask as ImageInput) } : {}),
      };
    }, MEDIA_IMAGE_TIMEOUT_MS)),
    analyzeImage: async (req) => {
      const reply = await ask("analyze", (stage) => ({
        prompt: req.prompt, image: stage({ base64: req.image.data, mimeType: req.image.mimeType }), ...(req.model ? { model: req.model } : {}),
      }), MEDIA_ANALYZE_TIMEOUT_MS);
      if (!reply.ok) throw new Error(reply.error);
      if (!("analysis" in reply)) throw new Error("malformed reply from Polpo");
      return reply.analysis;
    },
    readVolumeFile: async (volume, key) => {
      const reply: MediaWireReply = await requestOverSocket(socketPath, { type: "media", runId, op: "volume", volume, key }, MEDIA_ANALYZE_TIMEOUT_MS);
      if (!reply.ok) throw new Error(reply.error === "no reply from Polpo in time" ? "the volume layer did not answer in time" : reply.error);
      if (!("staged" in reply)) throw new Error("malformed reply from Polpo");
      const root = resolve(mediaStagingDir(polpoDir, runId));
      const rel = relative(root, resolve(reply.staged.file));
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("the volume layer returned a file outside this run's staging folder");
      try {
        return readFileSync(join(root, rel));
      } finally {
        // the server stages each read in a folder of its own
        rmSync(join(root, rel.split(sep)[0]), { recursive: true, force: true });
      }
    },
  };
}

/** Server side: a staged image of this run as inline bytes for the service (only from the run's staging folder). */
function readStaged(polpoDir: string, runId: string, s: unknown): { base64: string; mimeType: string } {
  const file = s && typeof s === "object" && typeof (s as StagedImage).file === "string" ? (s as StagedImage).file : undefined;
  if (!file || file.includes("\0")) throw new Error("an input image is missing");
  const root = resolve(mediaStagingDir(polpoDir, runId));
  const abs = resolve(file);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) throw new Error("an input image is not a file of this run");
  let st;
  try { st = lstatSync(abs); } catch { throw new Error("an input image could not be read"); }
  if (!st.isFile()) throw new Error("an input image is not a file");
  if (st.size > MEDIA_LIMITS.maxInputBytes) throw new Error(`An input image is larger than ${MEDIA_LIMITS.maxInputBytes / 1024 / 1024} MB`);
  const bytes = readFileSync(abs);
  const given = (s as StagedImage).mimeType;
  return { base64: bytes.toString("base64"), mimeType: sniffImageMime(new Uint8Array(bytes)) ?? (typeof given === "string" ? given : "image/png") };
}

/** A volume file read through the server's storage runtime, saved under saveDir. */
async function storageRuntimeRead(polpoDir: string, agent: string, volume: string, key: string, saveDir: string): Promise<string> {
  const { existingStorageRuntime } = await import("../storage/runtime.js");
  const runtime = existingStorageRuntime(polpoDir);
  if (!runtime) throw new Error("the volume layer is not available on this server");
  const r = await runtime.readObject(agent, volume, key, { saveDir, maxBytes: 1 });
  if (r.kind === "file") return r.savedTo;
  const file = join(saveDir, "text");
  writeFileSync(file, r.text, "utf8");
  return file;
}

/**
 * Server side: a volume file for a run's image tools (the agent must have one of them), read as the
 * run's agent (its volume grants apply) and staged in a folder of its own under the run's staging folder.
 */
async function volumeWire(
  msg: MediaWireRequest,
  deps: Pick<Parameters<typeof handleMediaWire>[1], "polpoDir" | "run" | "task" | "agentFor" | "readVolumeFile">,
): Promise<MediaWireReply> {
  if (typeof msg.volume !== "string" || !msg.volume || typeof msg.key !== "string" || !msg.key) return { ok: false, error: "a volume and a file are required" };
  const run = typeof msg.runId === "string" ? await deps.run(msg.runId) : undefined;
  if (!run || run.status !== "running") return { ok: false, error: "this run is not running" };
  const task = await deps.task(run.taskId).catch(() => undefined);
  const agent = await deps.agentFor(run, task);
  if (!agent || agent.name !== run.agentName) return { ok: false, error: `agent "${run.agentName}" not found` };
  if (!(["image_generate", "image_edit", "image_analyze"] as const).some((t) => agentHasMediaTool(agent, t))) {
    return { ok: false, error: "no image tool among this agent's tools" };
  }
  const dir = join(mediaStagingDir(deps.polpoDir, msg.runId), `v-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`);
  try {
    mkdirSync(dir, { recursive: true });
    const read = deps.readVolumeFile ?? ((a: string, v: string, k: string, d: string) => storageRuntimeRead(deps.polpoDir, a, v, k, d));
    const file = resolve(await read(run.agentName, msg.volume, msg.key, dir));
    const rel = relative(resolve(dir), file);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("the volume file was not saved in the staging folder");
    if (lstatSync(file).size > MEDIA_LIMITS.maxInputBytes) throw new Error(`The file is larger than ${MEDIA_LIMITS.maxInputBytes / 1024 / 1024} MB`);
    return { ok: true, staged: { file } };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Server side: one media request of a task run, as the run's agent. */
export async function handleMediaWire(
  msg: MediaWireRequest,
  deps: {
    service: Pick<MediaService, "generateImage" | "editImage" | "analyzeImage"> | undefined;
    polpoDir: string;
    run(runId: string): Promise<Pick<RunRecord, "agentName" | "taskId" | "status" | "config"> | undefined>;
    task(taskId: string): Promise<Task | undefined>;
    /** The agent config the run uses (its version and the task's tool scope). */
    agentFor(run: Pick<RunRecord, "agentName" | "config">, task: Task | undefined): Promise<AgentConfig | undefined>;
    /**
     * A volume file through the instance's volume layer, as `agent`, saved under `saveDir` (returns
     * the file). Default: the server's storage runtime (src/storage/runtime.ts).
     */
    readVolumeFile?(agent: string, volume: string, key: string, saveDir: string): Promise<string>;
  },
): Promise<MediaWireReply> {
  if (msg.op === "volume") return volumeWire(msg, deps);
  if (!deps.service) return { ok: false, error: "the media service is not available on this server" };
  if (msg.op !== "generate" && msg.op !== "edit" && msg.op !== "analyze") return { ok: false, error: "unknown media request" };
  const run = typeof msg.runId === "string" ? await deps.run(msg.runId) : undefined;
  if (!run || run.status !== "running") return { ok: false, error: "this run is not running" };
  const task = await deps.task(run.taskId).catch(() => undefined);
  const agent = await deps.agentFor(run, task);
  if (!agent || agent.name !== run.agentName) return { ok: false, error: `agent "${run.agentName}" not found` };
  const tool = toolOf(msg.op);
  if (!agentHasMediaTool(agent, tool)) return { ok: false, error: `${tool} is not among this agent's tools` };
  const caller: MediaCaller = {
    kind: "agent", id: run.agentName, taskId: run.taskId, label: `task ${run.taskId}`, ...(task?.missionId ? { missionId: task.missionId } : {}),
  };
  try {
    const staged = (s: unknown) => readStaged(deps.polpoDir, msg.runId, s);
    if (msg.op === "analyze") {
      const image = staged(msg.image);
      const model = typeof msg.model === "string" && msg.model.trim() ? msg.model.trim() : undefined;
      const analysis = await deps.service.analyzeImage({
        prompt: typeof msg.prompt === "string" && msg.prompt ? msg.prompt : "Describe this image in detail.",
        image: { data: image.base64, mimeType: image.mimeType }, ...(model ? { model } : { agent: run.agentName }),
      });
      return { ok: true, analysis };
    }
    const images = Array.isArray(msg.images) ? msg.images.map(staged) : [];
    const common = {
      prompt: msg.prompt,
      ...(typeof msg.model === "string" ? { model: msg.model } : {}),
      ...(typeof msg.size === "string" ? { size: msg.size } : {}),
      ...(typeof msg.n === "number" ? { n: msg.n } : {}),
      ...(typeof msg.seed === "number" ? { seed: msg.seed } : {}),
    };
    const result = msg.op === "generate"
      ? await deps.service.generateImage({ ...common, ...(images.length ? { referenceImages: images } : {}) }, caller)
      : await deps.service.editImage({
        ...common, image: images.length === 1 ? images[0] : images, ...(msg.mask ? { mask: staged(msg.mask) } : {}),
      }, caller);
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

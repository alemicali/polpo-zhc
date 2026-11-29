/**
 * The image tools in a task run (live 2026-11-28, "sitoinchat": image_generate answered "the media
 * service is not available on this server"). The runner is a separate process: the instance's media
 * service is registered only in the server process. The tools ask the orchestrator over the
 * notification socket (core/media-bridge.ts), which runs the request with its own service as the
 * run's agent (from the run record): same assets, media log, costs. Input images are staged as files
 * of the run (never on the socket line); the result's files are copied to the requested path through
 * the run's file system (this machine, or the run's remote computer). A harness gets the same tools
 * as host tools, run in the runner process.
 *
 * Fakes only: the gateway is a fetch mock, the remote computer an in-memory file system.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileSystem } from "@polpo-ai/core/filesystem";
import type { AgentConfig, PolpoSettings, Task } from "@polpo-ai/core";
import { MediaService, mediaServiceFor } from "../media/service.js";
import { handleMediaWire, mediaStagingDir, socketMedia } from "../core/media-bridge.js";
import { startNotificationServer } from "../core/notification.js";
import { buildAgentToolset } from "../adapters/engine.js";
import { toHarnessHostTools } from "../harness/host-tools.js";
import { createImageTools } from "../tools/image-tools.js";
import { setProtectedPaths } from "../tools/path-sandbox.js";
import { resolveVisionModel, type VisionModelDeps } from "../media/vision-model.js";

/** A 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); setProtectedPaths([]); });
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
const text = (r: any) => (r.content ?? []).map((c: any) => c.text).join("\n");

const ADA: AgentConfig = { name: "ada", allowedTools: ["read", "image_*"] };
const TASK = { id: "task-1", title: "Hero", description: "Make the hero image", assignTo: "ada", status: "in_progress", missionId: "m-1" } as unknown as Task;

/** The server's media service (not registered: the "runner" in this process has none), gateway mocked. */
function mediaService(polpoDir: string, opts: { fail?: boolean } = {}) {
  const calls: Array<{ url: string; body: any }> = [];
  const usage: any[] = [];
  const visionTurn = vi.fn(async (req: { prompt: string; image: { data: string; mimeType: string }; model?: string; agent?: string }) => ({ text: `saw ${req.image.mimeType}`, model: "m", costUsd: 0.002 }));
  const service = new MediaService({
    polpoDir: () => polpoDir, settings: () => ({ imageModel: "vercel-ai-gateway:openai/gpt-image-2" }) as PolpoSettings,
    vault: () => undefined, env: () => ({ AI_GATEWAY_API_KEY: "vck_media_bridge_secret" }), inspect: async () => undefined, visionTurn,
    recordUsage: async (u) => { usage.push(u); },
    fetch: (async (url: any, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), body });
      if (opts.fail) return new Response(JSON.stringify({ error: { message: "content policy" } }), { status: 400 });
      return new Response(JSON.stringify({
        data: Array.from({ length: body.n }, () => ({ b64_json: PNG.toString("base64") })), providerMetadata: { gateway: { cost: "0.04" } },
      }));
    }) as typeof fetch,
  });
  return { service, calls, usage, visionTurn };
}

/** The orchestrator's notification server with the media handler. */
async function orchestrator(polpoDir: string, service: MediaService | undefined, agent: AgentConfig = ADA, extra: Partial<Parameters<typeof handleMediaWire>[1]> = {}) {
  const runs: Record<string, unknown> = {
    "run-1": { agentName: "ada", taskId: "task-1", status: "running" },
    "run-old": { agentName: "ada", taskId: "task-1", status: "completed" },
  };
  const server = startNotificationServer(polpoDir, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    (msg) => handleMediaWire(msg, { service, polpoDir, run: async (id) => runs[id] as never, task: async () => TASK, agentFor: async () => agent, ...extra }));
  await new Promise((r) => server.once("listening", r));
  return { socket: join(polpoDir, "orchestrator.sock"), close: () => new Promise((r) => server.close(r)) };
}

/** The runner's toolset (Polpo's engine) for the task, on this machine or a remote computer. */
async function runnerTools(polpoDir: string, ctx: Record<string, unknown>, o: { cwd?: string; remoteFs?: FileSystem; harnessHost?: boolean } = {}) {
  const ts = await buildAgentToolset({
    agentConfig: ADA, cwd: o.cwd ?? join(polpoDir, ".."), sandboxProvider: o.remoteFs ? "daytona" : "local", browserProfileDir: join(polpoDir, "bp"),
    hasExtendedTools: true, task: TASK, ctx: { polpoDir, ...ctx } as never,
    ...(o.remoteFs ? { remoteFs: o.remoteFs } : {}), ...(o.harnessHost ? { harnessHost: true } : {}),
  });
  await ts.connectorManager?.closeAll();
  await ts.browserNetwork?.close();
  return ts.tools;
}

function instance() {
  const work = tmp("polpo-media-run-");
  const polpoDir = join(work, ".polpo");
  mkdirSync(polpoDir, { recursive: true });
  writeFileSync(join(polpoDir, "polpo.json"), JSON.stringify({ project: "t", team: { name: "t", agents: [{ name: "ada" }] }, settings: {} }));
  return { work, polpoDir };
}

describe("image tools in a task run (over the notification socket)", () => {
  it("image_generate: the server's service as the run's agent, the file at the path, the staged references removed, cost recorded", async () => {
    const { work, polpoDir } = instance();
    const m = mediaService(polpoDir);
    const orch = await orchestrator(polpoDir, m.service);
    try {
      expect(mediaServiceFor(polpoDir)).toBeUndefined(); // the runner has no service of its own
      writeFileSync(join(work, "ref.png"), PNG);
      const tools = await runnerTools(polpoDir, { media: socketMedia(orch.socket, "run-1", polpoDir), runId: "run-1" });
      const out = await tools.find((t) => t.name === "image_generate")!.execute("c1", { prompt: "a fox", path: "art/fox.png", n: 2, size: "1024x1024", reference_images: ["ref.png"] });
      expect(text(out)).toContain("Image saved:");
      expect(readFileSync(join(work, "art/fox.png"))).toEqual(PNG);
      expect(readFileSync(join(work, "art/fox-2.png"))).toEqual(PNG);
      expect(out.details).toMatchObject({ provider: "media", mediaId: expect.stringMatching(/^img_/), costUsd: 0.04 });
      // a reference image makes an edit call, its bytes inline for the gateway
      expect(m.calls[0].url).toBe("https://ai-gateway.vercel.sh/v1/images/edits");
      expect(m.calls[0].body).toMatchObject({ model: "openai/gpt-image-2", prompt: "a fox", n: 2, size: "1024x1024" });
      expect(m.calls[0].body.images[0].image_url).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
      // provenance: the run's agent, task and mission; the cost as model usage
      const entry = m.service.store.get(out.details.mediaId)!;
      expect(entry.caller).toEqual({ kind: "agent", id: "ada", taskId: "task-1", label: "task task-1", missionId: "m-1" });
      expect(entry.inputs?.[0]).toMatch(/^inline image/);
      expect(m.usage).toEqual([expect.objectContaining({ provider: "vercel-ai-gateway", cost: 0.04 })]);
      // the staged input is gone
      const staging = mediaStagingDir(polpoDir, "run-1");
      expect(existsSync(staging) ? readdirSync(staging) : []).toEqual([]);
    } finally {
      await orch.close();
    }
  });

  it("image_edit (with a mask) and image_analyze go through the server too", async () => {
    const { work, polpoDir } = instance();
    const m = mediaService(polpoDir);
    const orch = await orchestrator(polpoDir, m.service);
    try {
      writeFileSync(join(work, "in.png"), PNG);
      const tools = await runnerTools(polpoDir, { media: socketMedia(orch.socket, "run-1", polpoDir), runId: "run-1" });
      const edit = await tools.find((t) => t.name === "image_edit")!.execute("c1", { image: "in.png", mask: "in.png", prompt: "make it blue", path: "out.png" });
      expect(text(edit)).toContain("Image saved:");
      expect(existsSync(join(work, "out.png"))).toBe(true);
      expect(m.calls[0].body.mask.image_url.startsWith("data:image/png;base64,")).toBe(true);
      expect(m.service.store.get(edit.details.mediaId)!.kind).toBe("edit");

      const look = await tools.find((t) => t.name === "image_analyze")!.execute("c2", { path: "in.png", prompt: "What is it?" });
      expect(text(look)).toBe("saw image/png");
      expect(m.visionTurn).toHaveBeenLastCalledWith({ prompt: "What is it?", image: { data: PNG.toString("base64"), mimeType: "image/png" }, agent: "ada" });
      await tools.find((t) => t.name === "image_analyze")!.execute("c3", { path: "in.png", provider: "anthropic", model: "claude-sonnet-4-5" });
      expect(m.visionTurn.mock.calls[1][0]).toMatchObject({ model: "anthropic:claude-sonnet-4-5" });
      expect(m.visionTurn.mock.calls[1][0]).not.toHaveProperty("agent");
    } finally {
      await orch.close();
    }
  });

  it("a remote computer: inputs read from and results written to the computer's files, at its own paths", async () => {
    const { polpoDir } = instance();
    const m = mediaService(polpoDir);
    const orch = await orchestrator(polpoDir, m.service);
    const vm = memoryFs({ "/home/user/work/ref.png": PNG });
    try {
      const tools = await runnerTools(polpoDir, { media: socketMedia(orch.socket, "run-1", polpoDir), runId: "run-1" }, { cwd: "/home/user/work", remoteFs: vm.fs });
      const out = await tools.find((t) => t.name === "image_generate")!.execute("c1", { prompt: "a fox", path: "/home/user/work/out/fox.png", reference_images: ["ref.png"] });
      expect(text(out)).toContain("Image saved: /home/user/work/out/fox.png");
      expect(vm.files["/home/user/work/out/fox.png"]).toEqual(PNG);
      expect(existsSync("/home/user/work/out/fox.png")).toBe(false); // not on this machine
    } finally {
      await orch.close();
    }
  });

  it("errors come back to the agent: the gateway's refusal, no service, a run that is not running, an agent without the tool, Polpo unreachable", async () => {
    const { work, polpoDir } = instance();
    const failing = mediaService(polpoDir, { fail: true });
    const orch = await orchestrator(polpoDir, failing.service);
    try {
      const tools = await runnerTools(polpoDir, { media: socketMedia(orch.socket, "run-1", polpoDir), runId: "run-1" });
      const r = await tools.find((t) => t.name === "image_generate")!.execute("c1", { prompt: "x", path: "x.png" });
      expect(text(r)).toMatch(/^Image generation error: .*refused the image request \(HTTP 400\): content policy/);
      expect(r.details).toMatchObject({ error: true });
      expect(existsSync(join(work, "x.png"))).toBe(false);
      // the failure is in the media log with the run's agent
      expect(failing.service.store.list({ status: "error" }).entries[0]).toMatchObject({ caller: { kind: "agent", id: "ada", taskId: "task-1" } });

      await expect(socketMedia(orch.socket, "run-old", polpoDir).generateImage({ prompt: "x" }, { kind: "agent" })).rejects.toThrow("this run is not running");
    } finally {
      await orch.close();
    }
    const none = await orchestrator(polpoDir, undefined);
    try {
      await expect(socketMedia(none.socket, "run-1", polpoDir).generateImage({ prompt: "x" }, { kind: "agent" })).rejects.toThrow("the media service is not available on this server");
    } finally {
      await none.close();
    }
    const m = mediaService(polpoDir);
    const noTool = await orchestrator(polpoDir, m.service, { name: "ada", allowedTools: ["read", "image_analyze"] });
    try {
      await expect(socketMedia(noTool.socket, "run-1", polpoDir).generateImage({ prompt: "x" }, { kind: "agent" })).rejects.toThrow("image_generate is not among this agent's tools");
      expect(m.calls).toEqual([]);
    } finally {
      await noTool.close();
    }
    await expect(socketMedia(join(polpoDir, "nobody.sock"), "run-1", polpoDir).generateImage({ prompt: "x" }, { kind: "agent" })).rejects.toThrow(/Polpo cannot be reached/);
  });

  it("image_analyze of a /volumes file the run's computer cannot read: the server reads it through the volume layer as the run's agent", async () => {
    const { work, polpoDir } = instance();
    const m = mediaService(polpoDir);
    const reads: string[] = [];
    const readVolumeFile = vi.fn(async (agent: string, volume: string, key: string, saveDir: string) => {
      reads.push(`${agent}:${volume}:${key}`);
      const f = join(saveDir, "storage", "x.png");
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, PNG);
      return f;
    });
    const orch = await orchestrator(polpoDir, m.service, ADA, { readVolumeFile });
    try {
      const [look] = createImageTools(work, ["/volumes", work], ["image_analyze"], undefined, undefined,
        { polpoDir, agent: "ada", taskId: "task-1", media: socketMedia(orch.socket, "run-1", polpoDir) });
      const out = await look.execute("c1", { path: "/volumes/research/lead/gm-05.png", prompt: "What is it?" });
      expect(text(out)).toBe("saw image/png");
      expect(reads).toEqual(["ada:research:lead/gm-05.png"]);
      expect(m.visionTurn).toHaveBeenLastCalledWith({ prompt: "What is it?", image: { data: PNG.toString("base64"), mimeType: "image/png" }, agent: "ada" });
      // the staged copy is gone
      const staging = mediaStagingDir(polpoDir, "run-1");
      expect(existsSync(staging) ? readdirSync(staging) : []).toEqual([]);
      // a volume the agent cannot read: the error names the path and the volume
      readVolumeFile.mockRejectedValueOnce(new Error('volume "secret" is not granted to ada'));
      const denied = await look.execute("c2", { path: "/volumes/secret/x.png" });
      expect(text(denied)).toMatch(/Error reading image file: cannot read \/volumes\/secret\/x\.png: .*through the volume "secret": volume "secret" is not granted to ada/);
      expect(existsSync(staging) ? readdirSync(staging) : []).toEqual([]);
    } finally {
      await orch.close();
    }
    // an agent without image tools cannot read volumes over the bridge
    const deps = { service: m.service, polpoDir, run: async () => ({ agentName: "ada", taskId: "task-1", status: "running" }) as never, task: async () => TASK,
      agentFor: async () => ({ name: "ada", allowedTools: ["read"] }), readVolumeFile };
    expect(await handleMediaWire({ type: "media", runId: "run-1", op: "volume", volume: "research", key: "a.png" }, deps))
      .toEqual({ ok: false, error: "no image tool among this agent's tools" });
  });

  it("image_analyze from a harness agent's run: the server resolves the vision model with the run's agent (settings.visionModel)", async () => {
    const { work, polpoDir } = instance();
    const visionDeps: VisionModelDeps = {
      settings: () => ({ visionModel: "amazon-bedrock:global.anthropic.claude-sonnet-5-5" }) as PolpoSettings,
      agents: () => [{ name: "ada", engine: "claude-code", allowedTools: ["image_*"] } as AgentConfig],
      resolveModel: (spec) => ({ provider: spec.slice(0, spec.indexOf(":")), id: spec.slice(spec.indexOf(":") + 1), input: ["text", "image"] }),
      hasCredentials: () => true, connectedProviders: () => ["amazon-bedrock"], providerModels: () => [],
    };
    const turns: unknown[] = [];
    const service = new MediaService({
      polpoDir: () => polpoDir, settings: () => ({}) as PolpoSettings, vault: () => undefined, env: () => ({}), inspect: async () => undefined,
      visionTurn: async (req) => {
        const choice = await resolveVisionModel({ ...(req.model ? { model: req.model } : {}), ...(req.agent ? { agent: req.agent } : {}) }, visionDeps);
        turns.push(choice);
        return { text: "ok", model: choice.model };
      },
    });
    const orch = await orchestrator(polpoDir, service);
    try {
      writeFileSync(join(work, "in.png"), PNG);
      const tools = await runnerTools(polpoDir, { media: socketMedia(orch.socket, "run-1", polpoDir), runId: "run-1" });
      const out = await tools.find((t) => t.name === "image_analyze")!.execute("c1", { path: "in.png" });
      expect(text(out)).toBe("ok");
      expect(turns).toEqual([{ model: "amazon-bedrock:global.anthropic.claude-sonnet-5-5", source: "setting" }]);
    } finally {
      await orch.close();
    }
  });

  it("the server reads input images only from the run's staging folder", async () => {
    const { work, polpoDir } = instance();
    const m = mediaService(polpoDir);
    writeFileSync(join(work, "secret.png"), PNG);
    const deps = { service: m.service, polpoDir, run: async () => ({ agentName: "ada", taskId: "task-1", status: "running" }) as never, task: async () => TASK, agentFor: async () => ADA };
    const r = await handleMediaWire({ type: "media", runId: "run-1", op: "edit", prompt: "x", images: [{ file: join(work, "secret.png") }] }, deps);
    expect(r).toEqual({ ok: false, error: "an input image is not a file of this run" });
    const other = join(mediaStagingDir(polpoDir, "run-2"), "0.img");
    mkdirSync(join(other, ".."), { recursive: true });
    writeFileSync(other, PNG);
    expect(await handleMediaWire({ type: "media", runId: "run-1", op: "analyze", prompt: "x", image: { file: other } }, deps))
      .toEqual({ ok: false, error: "an input image is not a file of this run" });
    expect(m.calls).toEqual([]);
  });

  it("a harness (Claude Code, Codex, OpenCode) gets the image tools as host tools that go over the socket", async () => {
    const { work, polpoDir } = instance();
    const m = mediaService(polpoDir);
    const orch = await orchestrator(polpoDir, m.service);
    try {
      const tools = await runnerTools(polpoDir, { media: socketMedia(orch.socket, "run-1", polpoDir), runId: "run-1" }, { harnessHost: true });
      const host = toHarnessHostTools(tools);
      expect(host.map((t) => t.name)).toEqual(expect.arrayContaining(["image_generate", "image_edit", "image_analyze"]));
      const out = await host.find((t) => t.name === "image_generate")!.execute({ prompt: "a fox", path: "fox.png" }, { toolCallId: "h1" } as never);
      expect(out).toMatch(/Image saved: .*fox\.png/);
      expect(readFileSync(join(work, "fox.png"))).toEqual(PNG);
      expect(m.calls).toHaveLength(1);
    } finally {
      await orch.close();
    }
  });

  it("the server process (chats) keeps the instance's service directly, without the socket", async () => {
    const { work, polpoDir } = instance();
    const m = mediaService(polpoDir);
    const { registerMediaService } = await import("../media/service.js");
    registerMediaService(polpoDir, m.service);
    const media = { generateImage: vi.fn(), editImage: vi.fn(), analyzeImage: vi.fn() };
    const tools = createImageTools(work, undefined, ["image_generate"], undefined, undefined, { polpoDir, agent: "ada", sessionId: "s1", media });
    expect(text(await tools[0].execute("c1", { prompt: "x", path: "x.png" }))).toContain("Image saved:");
    expect(media.generateImage).not.toHaveBeenCalled();
    expect(m.calls).toHaveLength(1);
  });
});

/** A remote computer's files, keyed by absolute path. */
function memoryFs(initial: Record<string, Buffer>): { fs: FileSystem; files: Record<string, Buffer> } {
  const files: Record<string, Buffer> = { ...initial };
  const fs = {
    exists: async (p: string) => files[p] !== undefined,
    stat: async (p: string) => {
      const f = files[p];
      if (f === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return { size: f.byteLength, isFile: true, isDirectory: false, modifiedAt: new Date() };
    },
    readFile: async (p: string) => String(files[p]),
    readFileBuffer: async (p: string) => {
      const f = files[p];
      if (f === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return f;
    },
    writeFile: async (p: string, c: string) => { files[p] = Buffer.from(c); },
    writeFileBuffer: async (p: string, c: Uint8Array) => { files[p] = Buffer.from(c); },
    readdir: async () => [],
    mkdir: async () => {},
    remove: async () => {},
    rename: async () => {},
  } as unknown as FileSystem;
  return { fs, files };
}

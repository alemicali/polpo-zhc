/**
 * The experimental "codex-cli" image backend: a Codex CLI turn on the ChatGPT subscription
 * (src/media/codex-image.ts), driven by a fake codex binary, and the media service routing to it.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PolpoSettings } from "@polpo-ai/core";
import { codexImageInstructions, codexLoginStatus, runCodexImage } from "../media/codex-image.js";
import { MediaService } from "../media/service.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

let dir: string;
let home: string;
let bin: string;

/** A fake codex: `login status` prints the login; `exec` saves N images under generated_images/<thread>. */
function fakeCodex(opts: { images?: number; fail?: string; login?: string } = {}): void {
  const n = opts.images ?? 1;
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const args = process.argv.slice(2);
if (args[0] === "login") { process.stdout.write(${JSON.stringify(opts.login ?? "Logged in using ChatGPT")} + "\\n"); process.exit(0); }
let input = ""; process.stdin.on("data", (d) => input += d); process.stdin.on("end", () => {
  fs.writeFileSync(path.join(process.env.CODEX_HOME, "last-args.json"), JSON.stringify({ args, input }));
  ${opts.fail ? `process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t-1" }) + "\\n" + JSON.stringify({ type: "turn.failed", error: { message: ${JSON.stringify(opts.fail)} } }) + "\\n"); process.exit(1);` : ""}
  const out = path.join(process.env.CODEX_HOME, "generated_images", "t-1"); fs.mkdirSync(out, { recursive: true });
  for (let i = 0; i < ${n}; i++) fs.writeFileSync(path.join(out, "exec-" + i + ".png"), Buffer.from(${JSON.stringify(PNG.toString("base64"))}, "base64"));
  process.stdout.write([{ type: "thread.started", thread_id: "t-1" }, { type: "turn.started" }, { type: "turn.completed", usage: { input_tokens: 40000, output_tokens: 300 } }].map((e) => JSON.stringify(e)).join("\\n") + "\\n");
});
`);
  chmodSync(bin, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "polpo-codex-image-test-"));
  home = join(dir, "codex-home");
  mkdirSync(home, { recursive: true });
  bin = join(dir, "codex");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("runCodexImage", () => {
  test("one exec turn: read-only, ephemeral, instructions on stdin, inputs with -i; images read from generated_images/<thread>", async () => {
    fakeCodex({ images: 2 });
    const r = await runCodexImage({ prompt: "a red cup", n: 2, size: "1024x1024", images: [`data:image/png;base64,${PNG.toString("base64")}`], model: "gpt-image" },
      { bin, codexHome: home, workRoot: join(dir, "work") });
    expect(r.threadId).toBe("t-1");
    expect(r.images).toHaveLength(2);
    expect(r.images[0].mimeType).toBe("image/png");
    expect(r.usage).toEqual({ inputTokens: 40000, outputTokens: 300 });
    expect(r.warnings[0]).toMatch(/ChatGPT subscription/);
    const { args, input } = JSON.parse(readFileSync(join(home, "last-args.json"), "utf8"));
    expect(args.slice(0, 8)).toEqual(["exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "-s", "read-only"]);
    expect(args).toEqual(expect.arrayContaining(["features.apps=false", "features.plugins=false"]));
    expect(args).toContain("-i");
    expect(args[args.length - 1]).toBe("-");
    expect(input).toContain("edit the attached image");
    expect(input).toContain("Make exactly 2 images");
    expect(input).toContain("a red cup");
    // the generated files and the working folder are cleaned up
    expect(existsSync(join(home, "generated_images", "t-1"))).toBe(false);
  });

  test("a failed turn is an UPSTREAM error (429 on a usage limit); no image is BAD_ANSWER", async () => {
    fakeCodex({ fail: "You've hit your usage limit" });
    await expect(runCodexImage({ prompt: "x", n: 1, images: [], model: "gpt-image" }, { bin, codexHome: home })).rejects.toMatchObject({ status: 429, code: "UPSTREAM" });
    fakeCodex({ images: 0 });
    await expect(runCodexImage({ prompt: "x", n: 1, images: [], model: "gpt-image" }, { bin, codexHome: home })).rejects.toMatchObject({ code: "BAD_ANSWER" });
  });

  test("login status: ChatGPT ok, API key not, missing binary explained", async () => {
    fakeCodex();
    expect(await codexLoginStatus({ bin, codexHome: home })).toMatchObject({ ok: true });
    fakeCodex({ login: "Logged in using an API key" });
    expect(await codexLoginStatus({ bin, codexHome: home })).toMatchObject({ ok: false, detail: expect.stringContaining("not with a ChatGPT account") });
    expect(await codexLoginStatus({ bin: join(dir, "nope"), codexHome: home })).toMatchObject({ ok: false, detail: expect.stringContaining("not installed") });
  });

  test("instructions for a new image", () => {
    const t = codexImageInstructions({ prompt: "a lighthouse", n: 1, images: [], model: "gpt-image" });
    expect(t).toContain("create an image");
    expect(t).toContain("Make exactly 1 image.");
  });
});

describe("the media service with imageModel codex-cli", () => {
  const make = (settings: PolpoSettings, extra: Partial<ConstructorParameters<typeof MediaService>[0]> = {}) => new MediaService({
    polpoDir: () => join(dir, ".polpo"), settings: () => settings, vault: () => undefined, env: () => ({ POLPO_CODEX_BIN: bin, CODEX_HOME: home }),
    inspect: async () => ({ width: 1, height: 1 }), ...extra,
  });

  test("generates through Codex at 0 USD, no gateway key; status says subscription", async () => {
    fakeCodex();
    const fetchCalls: string[] = [];
    const s = make({ imageModel: "codex-cli:gpt-image" } as PolpoSettings, { fetch: (async (u: any) => { fetchCalls.push(String(u)); return new Response("{}"); }) as typeof fetch });
    const r = await s.generateImage({ prompt: "a lighthouse" }, { kind: "api" });
    expect(r).toMatchObject({ model: "codex-cli:gpt-image", costUsd: 0, usedFallback: false });
    expect(r.images).toHaveLength(1);
    expect(existsSync(r.images[0].file)).toBe(true);
    expect(fetchCalls).toEqual([]);
    expect(await s.status()).toMatchObject({ configured: true, gateway: { id: "codex-cli" }, key: { ok: true, source: "subscription" } });
  });

  test("when Codex fails, the fallback model on the gateway is tried once", async () => {
    fakeCodex({ fail: "image generation unavailable" });
    const s = make({ imageModel: "codex-cli:gpt-image", media: { fallbackModel: "vercel-ai-gateway:openai/gpt-image-2" } } as PolpoSettings, {
      env: () => ({ POLPO_CODEX_BIN: bin, CODEX_HOME: home, AI_GATEWAY_API_KEY: "vck_test_key_123" }),
      fetch: (async () => new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }], providerMetadata: { gateway: { cost: 0.04 } } }))) as typeof fetch,
    });
    const r = await s.generateImage({ prompt: "a lighthouse" }, { kind: "api" });
    expect(r).toMatchObject({ usedFallback: true, model: "vercel-ai-gateway:openai/gpt-image-2", costUsd: 0.04 });
  });
});

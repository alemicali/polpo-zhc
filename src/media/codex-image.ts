/**
 * Experimental image backend "codex-cli" (settings.imageModel "codex-cli:gpt-image"): images made by
 * the Codex CLI's built-in image generation tool, with the ChatGPT account this server's user is
 * logged in with (`codex login`). They count against the plan's usage limits and are not billed per
 * image, so the media log records them at 0 USD.
 *
 * The CLI has no "generate an image" command: the tool exists only inside an agent turn. One
 * request is one `codex exec --json --ephemeral` turn in an empty folder, read-only sandbox, user
 * config and rules ignored, the instructions on stdin and the input images attached with -i. The
 * tool saves what it makes under $CODEX_HOME/generated_images/<thread id>/; the thread id comes from
 * the first JSON event (thread.started).
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { codexAccountAppsOffArgs } from "../harness/codex-account-apps.js";
import { IMAGE_EXTENSIONS, MediaError, sniffImageMime } from "@polpo-ai/core";

/** The pseudo-gateway of settings.imageModel that selects this backend. */
export const CODEX_IMAGE_GATEWAY = "codex-cli";
export const CODEX_IMAGE_LABEL = "Codex CLI · ChatGPT subscription (experimental)";
export const CODEX_DOCS_URL = "https://developers.openai.com/codex/cli";

export interface CodexImageRequest {
  prompt: string;
  n: number;
  size?: string;
  /** Input images as data: URLs (edits and references). */
  images: string[];
  /** A mask cannot be passed to the tool: it is described in the instructions instead. */
  hasMask?: boolean;
  /** The model asked for after "codex-cli:" (informative: the tool picks its own image model). */
  model: string;
}

export interface CodexImageResult {
  images: Array<{ bytes: Uint8Array; mimeType: string }>;
  usage: { inputTokens?: number; outputTokens?: number };
  threadId: string;
  warnings: string[];
}

export interface CodexImageOptions {
  /** The codex binary (default: POLPO_CODEX_BIN, else "codex" on PATH). */
  bin?: string;
  /** Codex's home, where its login and generated images are (default: CODEX_HOME, else ~/.codex). */
  codexHome?: string;
  /** Where the turn's empty working folders go (default: the OS temp folder). */
  workRoot?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export function codexBin(env: Record<string, string | undefined> = process.env): string {
  return env.POLPO_CODEX_BIN?.trim() || "codex";
}

export function codexHome(env: Record<string, string | undefined> = process.env): string {
  return env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

/** What the agent turn is told: use the built-in tool, n images, nothing else. */
export function codexImageInstructions(req: CodexImageRequest): string {
  const edit = req.images.length > 0;
  return [
    edit
      ? `Use your built-in image generation tool to edit the attached image${req.images.length > 1 ? "s" : ""} as described below.`
      : "Use your built-in image generation tool to create an image as described below.",
    `Make exactly ${req.n} image${req.n > 1 ? "s" : ""}${req.n > 1 ? " (separate tool calls, variations of the same brief)" : ""}.`,
    ...(req.size ? [`Size or aspect ratio: ${req.size}.`] : []),
    ...(req.hasMask ? ["Change only the region the request names; keep everything else identical."] : []),
    "Do not run commands, write files, use scripts or any API fallback: only the built-in tool. When done, reply DONE.",
    "",
    "Request:",
    req.prompt,
  ].join("\n");
}

/** Run one turn; resolves with the images it made (throws MediaError UPSTREAM / BAD_ANSWER). */
export async function runCodexImage(req: CodexImageRequest, opts: CodexImageOptions = {}): Promise<CodexImageResult> {
  const env = opts.env ?? process.env;
  const bin = opts.bin ?? codexBin(env);
  const home = opts.codexHome ?? codexHome(env);
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const root = opts.workRoot ?? tmpdir();
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "polpo-codex-image-"));
  try {
    const args = ["exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "-s", "read-only", "-C", dir, ...codexAccountAppsOffArgs()];
    for (const [i, url] of req.images.entries()) {
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
      if (!m) throw new MediaError("The Codex image backend takes input images as data (an https URL is read first)", 400);
      const file = join(dir, `input-${i}.${IMAGE_EXTENSIONS[m[1]] ?? "png"}`);
      writeFileSync(file, Buffer.from(m[2], "base64"));
      args.push("-i", file);
    }
    args.push("-");
    const { stdout, stderr, code, timedOut } = await run(bin, args, codexImageInstructions(req), dir, { ...process.env, ...env, CODEX_HOME: home }, timeoutMs);
    if (timedOut) throw new MediaError(`Codex did not finish the image within ${Math.round(timeoutMs / 1000)} s`, 504, "UPSTREAM");
    const events = parseEvents(stdout);
    const threadId = events.find((e) => e.type === "thread.started")?.thread_id as string | undefined;
    const failure = events.find((e) => e.type === "error" || e.type === "turn.failed");
    if (code !== 0 || !threadId) {
      const why = failureText(failure) ?? (stderr.trim().split("\n").filter((l) => !/^Reading (prompt|additional input)/.test(l)).slice(-3).join(" ") || `exit code ${code}`);
      const limit = /usage limit|rate limit|quota/i.test(why);
      throw new MediaError(`Codex could not make the image: ${why.slice(0, 400)}`, limit ? 429 : 502, "UPSTREAM");
    }
    const usageEvent = events.filter((e) => e.type === "turn.completed").pop()?.usage as Record<string, number> | undefined;
    const outDir = join(home, "generated_images", threadId);
    let files: string[] = [];
    try { files = readdirSync(outDir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort((a, b) => statSync(join(outDir, a)).mtimeMs - statSync(join(outDir, b)).mtimeMs); } catch { /* none */ }
    if (!files.length) {
      throw new MediaError(`Codex finished without an image${failureText(failure) ? `: ${failureText(failure)}` : " (is image generation available on this ChatGPT plan?)"}`, 502, "BAD_ANSWER");
    }
    const images = files.slice(0, req.n).map((f) => {
      const bytes = new Uint8Array(readFileSync(join(outDir, f)));
      return { bytes, mimeType: sniffImageMime(bytes) ?? "image/png" };
    });
    // the copies stay only in Polpo's media log
    try { rmSync(outDir, { recursive: true, force: true }); } catch { /* best effort */ }
    const warnings = [
      "Made with the Codex CLI on the ChatGPT subscription (experimental): it counts against the plan's usage limits, not billed per image.",
      ...(images.length < req.n ? [`Codex made ${images.length} of the ${req.n} images asked for.`] : []),
      ...(req.hasMask ? ["The mask is not passed to Codex: the change is described in words."] : []),
    ];
    return {
      images, threadId, warnings,
      usage: { ...(usageEvent?.input_tokens !== undefined ? { inputTokens: usageEvent.input_tokens } : {}), ...(usageEvent?.output_tokens !== undefined ? { outputTokens: usageEvent.output_tokens } : {}) },
    };
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Whether Codex is installed and logged in with a ChatGPT account (`codex login status`). */
export async function codexLoginStatus(opts: CodexImageOptions = {}): Promise<{ ok: boolean; detail: string }> {
  const env = opts.env ?? process.env;
  try {
    const r = await run(opts.bin ?? codexBin(env), ["login", "status"], "", tmpdir(), { ...process.env, ...env, CODEX_HOME: opts.codexHome ?? codexHome(env) }, 15_000);
    const text = `${r.stdout}\n${r.stderr}`.trim();
    if (r.code === 0 && /chatgpt/i.test(text)) return { ok: true, detail: "the ChatGPT account Codex is logged in with (subscription, experimental)" };
    if (r.code === 0) return { ok: false, detail: `Codex is logged in, but not with a ChatGPT account (${text.split("\n")[0]}): run "codex login" on the server` };
    return { ok: false, detail: `Codex is not logged in on the server: run "codex login" (${text.split("\n")[0] || `exit code ${r.code}`})` };
  } catch (err) {
    return { ok: false, detail: `The Codex CLI is not installed on the server (${(err as Error).message}); set POLPO_CODEX_BIN if it is elsewhere` };
  }
}

function parseEvents(stdout: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of stdout.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("{")) continue;
    try { out.push(JSON.parse(l) as Record<string, unknown>); } catch { /* not an event */ }
  }
  return out;
}

function failureText(e: Record<string, unknown> | undefined): string | undefined {
  if (!e) return undefined;
  const err = e.error as { message?: string } | string | undefined;
  const msg = typeof err === "string" ? err : err?.message ?? (typeof e.message === "string" ? e.message : undefined);
  return msg?.trim() || undefined;
}

function run(bin: string, args: string[], input: string, cwd: string, env: Record<string, string | undefined>, timeoutMs: number):
  Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 5_000).unref(); }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { if (stderr.length < 64_000) stderr += d; });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ stdout, stderr, code, timedOut }); });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

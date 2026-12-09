/**
 * Experimental image backend "gradio" (settings.imageModel "gradio:<id>", settings.media.gradio[id]):
 * images made by a Gradio app, e.g. a private ComfyUI model on your own GPU behind a preview token.
 *
 * Gradio's HTTP API has two steps: POST /gradio_api/call/<submitPath> answers { event_id }, then
 * GET /gradio_api/call/<resultPath>/<event_id> streams SSE events until "complete" (the outputs) or
 * "error". Input images are uploaded first (POST /gradio_api/upload, multipart "files") and passed as
 * { path, meta: { _type: "gradio.FileData" } }. Every call (the PNG download too) carries the token,
 * and only to the app's own origin.
 *
 * Profile "rapid-aio" (Rapid AIO): { prompt, image1..3, resolution 512|768|1024, aspect Quadrato |
 * Orizzontale | Verticale, preserve, steps, seed }, one image per call: n images are n calls in a row.
 */
import { MediaError, sniffImageMime, type GradioImageBackend } from "@polpo-ai/core";

export const GRADIO_IMAGE_LABEL = "Gradio app (experimental)";
export const GRADIO_DOCS_URL = "https://www.gradio.app/guides/querying-gradio-apps-with-curl";
export const DEFAULT_GRADIO_TOKEN_HEADER = "x-daytona-preview-token";

export interface GradioImageRequest {
  prompt: string;
  n: number;
  size?: string;
  seed?: number;
  /** Input images as data: URLs (at most 3 are used). */
  images: string[];
  hasMask?: boolean;
}

export interface GradioConnection {
  id: string;
  label: string;
  baseUrl: string;
  token: string;
  tokenHeader: string;
  backend: GradioImageBackend;
}

export interface GradioImageResult {
  images: Array<{ bytes: Uint8Array; mimeType: string }>;
  warnings: string[];
  /** What the app reported per image (mode, size, seed, duration…), when it did. */
  info: unknown[];
}

/** WIDTHxHEIGHT → Rapid's aspect and resolution. */
export function rapidShape(size?: string): { aspect: "Quadrato" | "Orizzontale" | "Verticale"; resolution: 512 | 768 | 1024 } {
  const m = /^(\d+)x(\d+)$/i.exec(size ?? "");
  if (!m) return { aspect: "Quadrato", resolution: 1024 };
  const w = Number(m[1]);
  const h = Number(m[2]);
  const aspect = w > h * 1.15 ? "Orizzontale" : h > w * 1.15 ? "Verticale" : "Quadrato";
  const side = Math.max(w, h);
  return { aspect, resolution: side <= 640 ? 512 : side <= 896 ? 768 : 1024 };
}

function headers(c: GradioConnection, extra: Record<string, string> = {}): Record<string, string> {
  const auth = c.tokenHeader === "authorization" ? { authorization: `Bearer ${c.token}` } : { [c.tokenHeader]: c.token };
  return { ...auth, ...extra };
}

function scrub(text: string, token: string): string {
  return token && token.length >= 6 ? text.split(token).join("[redacted]") : text;
}

/** A URL on the app's own origin (the token never goes anywhere else). */
function sameOrigin(c: GradioConnection, url: string): string {
  const base = new URL(c.baseUrl);
  const u = new URL(url, `${c.baseUrl}/`);
  if (u.origin !== base.origin) throw new MediaError(`${c.label} pointed to another host (${u.host}): not followed`, 502, "BAD_ANSWER");
  return u.toString();
}

async function call(c: GradioConnection, doFetch: typeof fetch, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let res: Response;
  try {
    res = await doFetch(sameOrigin(c, url), { redirect: "error", signal: AbortSignal.timeout(timeoutMs), ...init });
  } catch (err) {
    if (err instanceof MediaError) throw err;
    const timedOut = (err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError";
    throw new MediaError(timedOut ? `${c.label} did not answer within ${Math.round(timeoutMs / 1000)} s` : `${c.label} could not be reached: ${scrub((err as Error).message, c.token)}`, timedOut ? 504 : 502, "UPSTREAM");
  }
  if (!res.ok) {
    const text = scrub((await res.text().catch(() => "")).slice(0, 300), c.token);
    const hint = res.status === 401 || res.status === 403 ? " (check the token in the vault entry)" : res.status === 404 ? " (is the app running at this URL?)" : "";
    throw new MediaError(`${c.label} refused the request (HTTP ${res.status})${hint}${text ? `: ${text}` : ""}`, res.status === 429 ? 429 : 502, "UPSTREAM");
  }
  return res;
}

/** Upload one data: URL; resolves with the server path Gradio gave it. */
async function upload(c: GradioConnection, doFetch: typeof fetch, dataUrl: string, i: number, timeoutMs: number): Promise<string> {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
  if (!m) throw new MediaError("The Gradio backend takes input images as data (an https URL is read first)", 400);
  const ext = m[1].split("/")[1]?.replace("jpeg", "jpg") ?? "png";
  const form = new FormData();
  form.append("files", new Blob([Buffer.from(m[2], "base64")], { type: m[1] }), `input-${i}.${ext}`);
  const res = await call(c, doFetch, `${c.baseUrl}/gradio_api/upload`, { method: "POST", headers: headers(c), body: form }, timeoutMs);
  const json = await res.json().catch(() => undefined) as unknown;
  const path = Array.isArray(json) && typeof json[0] === "string" ? json[0] : undefined;
  if (!path) throw new MediaError(`${c.label} did not return the uploaded file's path`, 502, "BAD_ANSWER");
  return path;
}

/** The SSE stream until "complete" (its data) or "error". */
export function parseGradioEvents(text: string): { complete?: unknown; error?: string } {
  let event = "";
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("event:")) { event = line.slice(6).trim(); continue; }
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (event === "complete") {
      try { return { complete: JSON.parse(data) }; } catch { return { error: "the complete event is not JSON" }; }
    }
    if (event === "error") {
      let msg = data;
      try { const j = JSON.parse(data) as unknown; msg = typeof j === "string" ? j : j && typeof j === "object" && "message" in j ? String((j as { message: unknown }).message) : data; } catch { /* raw */ }
      return { error: msg && msg !== "null" ? msg : "the app reported an error (no detail)" };
    }
  }
  return {};
}

/** Make the images: one Gradio job per image. Throws MediaError (UPSTREAM, BAD_ANSWER). */
export async function runGradioImage(c: GradioConnection, req: GradioImageRequest, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<GradioImageResult> {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const b = c.backend;
  const submitPath = b.submitPath ?? "v2/generate";
  const resultPath = b.resultPath ?? "generate";
  const warnings: string[] = [];
  const refs = req.images.slice(0, 3);
  if (req.images.length > 3) warnings.push(`${c.label} takes at most 3 reference images: the first 3 were used.`);
  if (req.hasMask) warnings.push("The mask is not passed to the Gradio app: the change is described in words.");
  const paths = [];
  for (const [i, u] of refs.entries()) paths.push(await upload(c, doFetch, u, i, 120_000));
  const file = (p: string | undefined) => (p ? { path: p, meta: { _type: "gradio.FileData" } } : null);
  const shape = rapidShape(req.size);
  const steps = Math.min(8, Math.max(4, b.steps ?? 8));
  const images: GradioImageResult["images"] = [];
  const info: unknown[] = [];
  for (let k = 0; k < req.n; k++) {
    const body = {
      prompt: req.prompt, image1: file(paths[0]), image2: file(paths[1]), image3: file(paths[2]),
      resolution: shape.resolution, aspect: shape.aspect, preserve: paths.length > 0 && !req.size, steps,
      seed: req.seed !== undefined ? req.seed + k : -1,
    };
    const sub = await call(c, doFetch, `${c.baseUrl}/gradio_api/call/${submitPath}`, {
      method: "POST", headers: headers(c, { "content-type": "application/json", accept: "application/json" }), body: JSON.stringify(body),
    }, 60_000);
    const eventId = ((await sub.json().catch(() => undefined)) as { event_id?: unknown } | undefined)?.event_id;
    if (typeof eventId !== "string" || !eventId) throw new MediaError(`${c.label} did not return a job id`, 502, "BAD_ANSWER");
    const stream = await call(c, doFetch, `${c.baseUrl}/gradio_api/call/${resultPath}/${encodeURIComponent(eventId)}`, { headers: headers(c, { accept: "text/event-stream" }) }, timeoutMs);
    const { complete, error } = parseGradioEvents(await stream.text());
    if (error) throw new MediaError(`${c.label} could not make the image: ${scrub(error, c.token).slice(0, 400)}`, 502, "UPSTREAM");
    const out = Array.isArray(complete) ? complete : undefined;
    const first = out?.[0] as { url?: unknown; path?: unknown } | undefined;
    const url = typeof first?.url === "string" ? first.url : typeof first?.path === "string" ? `${c.baseUrl}/gradio_api/file=${first.path}` : undefined;
    if (!url) throw new MediaError(`${c.label} finished without an image`, 502, "BAD_ANSWER");
    const res = await call(c, doFetch, url, { headers: headers(c) }, 120_000);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.byteLength) throw new MediaError(`${c.label} returned an empty image`, 502, "BAD_ANSWER");
    images.push({ bytes, mimeType: sniffImageMime(bytes) ?? "image/png" });
    if (out && out.length > 1) info.push(out[1]);
  }
  warnings.unshift(`Made by ${c.label} (experimental Gradio backend), not billed per image.`);
  return { images, warnings, info };
}

/**
 * HEIC / HEIF photos (iPhone) for the browser: Chrome and Firefox do not show them, and sharp's
 * prebuilt libvips does not decode them (HEVC). They are decoded by libheif (WebAssembly) in a
 * worker that ends with the photo — a 24 megapixel one takes about 2 s and 300 MB — one at a time,
 * and kept as WebP on disk (bounded, least recently used first out).
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

/** Longest side of the version shown in the viewer, and of a tile. */
export const HEIC_VIEW_SIZE = 2560;
export const HEIC_THUMB_SIZE = 320;
export const HEIC_MAX_BYTES = 60 * 1024 * 1024;
const MAX_PIXELS = 120_000_000;
const CACHE_MAX_BYTES = 256 * 1024 * 1024;
const DECODE_TIMEOUT_MS = 60_000;

export const isHeicPath = (path: string): boolean => /\.hei[cf]$/i.test(path);

const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const libheif = require(workerData.libheif);
  const sharp = require(workerData.sharp);
  const images = new libheif.HeifDecoder().decode(workerData.source);
  if (!images.length) throw new Error("no image in the file");
  const image = images.find((i) => i.is_primary && i.is_primary()) || images[0];
  const width = image.get_width(), height = image.get_height();
  if (!width || !height || width * height > workerData.maxPixels) throw new Error("the image is too large to show");
  const pixels = await new Promise((resolve, reject) => image.display({ data: new Uint8ClampedArray(width * height * 4), width, height }, (r) => (r ? resolve(r.data) : reject(new Error("could not decode the image")))));
  const out = await sharp(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength), { raw: { width, height, channels: 4 } })
    .resize({ width: workerData.size, height: workerData.size, fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
  parentPort.postMessage({ ok: true, bytes: new Uint8Array(out) });
})().catch((err) => parentPort.postMessage({ ok: false, error: String((err && err.message) || err) }));
`;

const require = createRequire(import.meta.url);

function decode(source: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER, {
      eval: true, env: {}, workerData: { source, size: HEIC_VIEW_SIZE, maxPixels: MAX_PIXELS, libheif: require.resolve("libheif-js/wasm-bundle"), sharp: require.resolve("sharp") },
    });
    const timer = setTimeout(() => done(new Error("the photo took too long to decode")), DECODE_TIMEOUT_MS);
    let over = false;
    function done(result: Buffer | Error): void {
      if (over) return;
      over = true;
      clearTimeout(timer);
      void worker.terminate();
      if (result instanceof Error) reject(result); else resolve(result);
    }
    worker.on("message", (m: { ok: true; bytes: Uint8Array } | { ok: false; error: string }) => done(m.ok ? Buffer.from(m.bytes) : new Error(m.error)));
    worker.on("error", (err) => done(err instanceof Error ? err : new Error(String(err))));
    worker.on("exit", () => done(new Error("the decoder stopped")));
  });
}

/** One decode at a time: each one holds the whole photo in memory. */
let queue: Promise<unknown> = Promise.resolve();
const inflight = new Map<string, Promise<Buffer>>();

/**
 * The photo as WebP: the viewer's size, or a tile. `key` says which file and which version of it
 * (path, size, modification time); `source` reads it only when it is not in the cache.
 */
export async function heicAsWebp(o: { key: string; thumb?: boolean; cacheDir: string; source: () => Promise<Uint8Array> }): Promise<Buffer> {
  const id = createHash("sha256").update(o.key).digest("hex");
  const once = (name: string, make: () => Promise<Buffer>): Promise<Buffer> => {
    const file = join(o.cacheDir, name);
    const running = inflight.get(file);
    if (running) return running;
    const work = (async () => {
      const cached = await readFile(file).catch(() => undefined);
      if (cached) {
        const now = new Date();
        await utimes(file, now, now).catch(() => undefined);
        return cached;
      }
      const bytes = await make();
      await save(o.cacheDir, name, bytes).catch(() => undefined);
      return bytes;
    })().finally(() => inflight.delete(file));
    inflight.set(file, work);
    return work;
  };
  const view = () => once(`${id}.webp`, () => {
    const run = queue.then(async () => decode(await o.source()));
    queue = run.catch(() => undefined);
    return run;
  });
  if (!o.thumb) return view();
  return once(`${id}.thumb.webp`, async () => {
    const sharp = (await import("sharp")).default;
    return sharp(await view()).resize({ width: HEIC_THUMB_SIZE, height: HEIC_THUMB_SIZE, fit: "inside", withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();
  });
}

async function save(dir: string, name: string, bytes: Buffer): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `${name}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temp, bytes, { mode: 0o600 });
  await rename(temp, join(dir, name));
  const files = (await Promise.all((await readdir(dir)).filter((n) => n.endsWith(".webp")).map(async (n) => {
    const s = await stat(join(dir, n)).catch(() => undefined);
    return s ? { n, size: s.size, at: s.mtimeMs } : undefined;
  }))).filter((x): x is { n: string; size: number; at: number } => !!x);
  let total = files.reduce((a, f) => a + f.size, 0);
  for (const f of files.sort((a, b) => a.at - b.at)) {
    if (total <= CACHE_MAX_BYTES) break;
    if (f.n === name) continue;
    total -= f.size;
    await rm(join(dir, f.n), { force: true }).catch(() => undefined);
  }
}

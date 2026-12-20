/**
 * ui/server.mjs makes the PWA's icons (manifest icons, apple-touch-icon, favicon) from the instance's
 * logo, on its manifest background colour; without a logo it serves the build's own files.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import sharp from "sharp";

const SERVER = fileURLToPath(new URL("../../ui/server.mjs", import.meta.url));
let root: string;
let api: Server;
let logo: Buffer;
let branding: Record<string, unknown> = { productName: "Acme", logoUrl: "/api/v1/config/branding/logo" };
let appearance: Record<string, unknown> = { theme: "dark", palette: "claude", custom: { enabled: true, dark: { background: "oklch(0.18 0.006 260)" } } };
const uis: ChildProcess[] = [];
const STATIC_ICON = Buffer.from("build icon");

async function startUi(): Promise<string> {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as AddressInfo;
      probe.close(() => resolve(free));
    });
  });
  const { port: apiPort } = api.address() as AddressInfo;
  const child = spawn(process.execPath, [SERVER, "--root", root, "--port", String(port), "--host", "127.0.0.1"], {
    env: { ...process.env, POLPO_API_URL: `http://127.0.0.1:${apiPort}`, POLPO_APPEARANCE_TTL_MS: "0", POLPO_ICON_TTL_MS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  uis.push(child);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the UI server did not start")), 10_000);
    child.stdout!.on("data", (d: Buffer) => { if (d.toString().includes("listening")) { clearTimeout(timer); resolve(); } });
    let stderr = "";
    child.stderr!.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`the UI server exited (${code}): ${stderr.slice(-500)}`)); });
  });
  return `http://127.0.0.1:${port}`;
}

async function pixel(png: Buffer, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [...data.subarray(i, i + info.channels)];
}

beforeAll(async () => {
  logo = await sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
  root = await mkdtemp(join(tmpdir(), "polpo-ui-icons-"));
  await mkdir(join(root, "icons"));
  await writeFile(join(root, "index.html"), "<!doctype html><title>Polpo</title>");
  await writeFile(join(root, "icons", "icon-192.png"), STATIC_ICON);
  await writeFile(join(root, "manifest.webmanifest"), JSON.stringify({
    name: "Polpo",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icons/icon-512-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  }));
  await writeFile(join(root, "theme-colors.json"), JSON.stringify({ claude: ["#f7f6f2", "#1f1e1b"] }));
  api = createServer((req, res) => {
    const json = (data: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, data })); };
    if (req.url === "/api/v1/config/appearance") return json(appearance);
    if (req.url === "/api/v1/config/branding") return json(branding);
    if (req.url === "/api/v1/config/orchestrator") return json({});
    if (req.url === "/api/v1/config/branding/logo") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(logo);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
});

afterAll(async () => {
  for (const ui of uis) ui.kill();
  await new Promise<void>((r) => api.close(() => r()));
  await rm(root, { recursive: true, force: true });
});

describe("PWA icons from the instance logo", () => {
  it("draws the logo centred on the manifest background, maskable inside its safe zone", async () => {
    const base = await startUi();
    const res = await fetch(`${base}/icons/icon-512.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const png = Buffer.from(await res.arrayBuffer());
    expect(await sharp(png).metadata()).toMatchObject({ width: 512, height: 512 });
    // the corner is the dark custom background (oklch converted), the centre the red logo
    const [r, g, b] = await pixel(png, 2, 2);
    expect(Math.max(r, g, b)).toBeLessThan(40);
    expect((await pixel(png, 256, 256)).slice(0, 3)).toEqual([255, 0, 0]);

    const maskable = Buffer.from(await (await fetch(`${base}/icons/icon-512-maskable.png`)).arrayBuffer());
    // 60% wide logo: x = 60 (12%) is outside it, x = 256 inside
    expect((await pixel(maskable, 60, 256))[0]).toBeLessThan(40);
    expect((await pixel(maskable, 256, 256)).slice(0, 3)).toEqual([255, 0, 0]);

    const apple = Buffer.from(await (await fetch(`${base}/icons/apple-touch-icon.png`)).arrayBuffer());
    expect(await sharp(apple).metadata()).toMatchObject({ width: 180, height: 180 });
  });

  it("versions the manifest's icons, answers 304 to a known ETag and wraps the favicon in SVG", async () => {
    const base = await startUi();
    const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json() as { name: string; icons: { src: string }[] };
    expect(manifest.name).toBe("Acme");
    expect(manifest.icons.map((i) => i.src)).toEqual([
      expect.stringMatching(/^\/icons\/icon-192\.png\?v=[0-9a-f]{10}$/),
      expect.stringMatching(/^\/icons\/icon-512-maskable\.png\?v=[0-9a-f]{10}$/),
    ]);
    const first = await fetch(`${base}${manifest.icons[0].src}`);
    const etag = first.headers.get("etag")!;
    expect(etag).toBeTruthy();
    expect((await fetch(`${base}/icons/icon-192.png`, { headers: { "if-none-match": etag } })).status).toBe(304);

    const favicon = await fetch(`${base}/favicon.svg`);
    expect(favicon.headers.get("content-type")).toBe("image/svg+xml");
    expect(await favicon.text()).toMatch(/^<svg [^>]*><image [^>]*href="data:image\/png;base64,/);
  });

  it("serves the build's icons when the instance has no logo", async () => {
    branding = { productName: "Acme" };
    try {
      const base = await startUi();
      const res = await fetch(`${base}/icons/icon-192.png`);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(STATIC_ICON);
      const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json() as { icons: { src: string }[] };
      expect(manifest.icons[0].src).toBe("/icons/icon-192.png");
    } finally {
      branding = { productName: "Acme", logoUrl: "/api/v1/config/branding/logo" };
    }
  });
});

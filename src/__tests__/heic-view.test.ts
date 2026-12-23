/** iPhone photos (HEIC) in the files API: WebP for the viewer and the tiles, the original otherwise. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { NodeFileSystem } from "../adapters/node-filesystem.js";
import { fileRoutes } from "../server/routes/files.js";

const fixture = join(import.meta.dirname, "fixtures", "photo.heic");
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "polpo-heic-"));
  dirs.push(root);
  const polpoDir = join(root, ".polpo");
  mkdirSync(polpoDir);
  cpSync(fixture, join(root, "IMG_1.HEIC"));
  const app = fileRoutes(() => ({ polpoDir, workDir: root, agentWorkDir: root, fs: new NodeFileSystem(), emit: () => undefined }));
  return { root, app, cache: () => readdirSync(join(polpoDir, "cache", "heic")) };
}

describe("HEIC photos", () => {
  it("view=1 and thumb=1 give WebP (kept in the cache); without them, or to download, the original", async () => {
    const { app, cache } = setup();
    const view = await app.request("/read?path=IMG_1.HEIC&view=1");
    expect(view.headers.get("content-type")).toBe("image/webp");
    expect(await sharp(Buffer.from(await view.arrayBuffer())).metadata()).toMatchObject({ format: "webp", width: 64, height: 48 });
    expect(cache()).toHaveLength(1);
    const thumb = await app.request("/read?path=IMG_1.HEIC&view=1&thumb=1");
    expect(thumb.headers.get("content-type")).toBe("image/webp");
    expect(cache()).toHaveLength(2);

    for (const query of ["", "&view=1&download=1"]) {
      const raw = await app.request(`/read?path=IMG_1.HEIC${query}`);
      expect(raw.headers.get("content-type")).toBe("image/heic");
      expect(Buffer.from(await raw.arrayBuffer()).equals(readFileSync(fixture))).toBe(true);
    }
  });

  it("a file that is not really a photo is served as it is", async () => {
    const { root, app } = setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    writeFileSync(join(root, "broken.heic"), "not a photo");
    const r = await app.request("/read?path=broken.heic&view=1");
    expect(r.headers.get("content-type")).toBe("image/heic");
    expect(await r.text()).toBe("not a photo");
  });
});

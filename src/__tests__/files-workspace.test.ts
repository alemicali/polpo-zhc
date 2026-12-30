/**
 * A new file with a relative path goes in the agents' workspace (what Files shows and agents reach),
 * not in the project folder above it, where nobody would see it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "../adapters/node-filesystem.js";
import { registerFileTools } from "../server/mcp-server/core-tools.js";
import { fileRoutes } from "../server/routes/files.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "polpo-files-ws-"));
  dirs.push(root);
  const polpoDir = join(root, ".polpo");
  const agentWorkDir = join(root, "workspace");
  for (const d of [polpoDir, agentWorkDir, join(root, "docs")]) mkdirSync(d);
  const app = fileRoutes(() => ({ polpoDir, workDir: root, agentWorkDir, fs: new NodeFileSystem(), emit: () => undefined }));
  const upload = async (relativePath: string, path?: string) => {
    const form = new FormData();
    if (path !== undefined) form.append("path", path);
    form.append("file", new File(["x"], relativePath.split("/").pop()!));
    form.append("relativePath", relativePath);
    const res = await app.request("/upload", { method: "POST", body: form });
    return { status: res.status, data: (await res.json() as any).data };
  };
  const mkdir = async (path: string) => (await app.request("/mkdir", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) })).status;
  return { root, app, upload, mkdir };
}

describe("new files with a relative path", () => {
  it("uploads without a destination land in the workspace; the project's own folders are kept", async () => {
    const { root, app, upload } = setup();
    expect((await upload("ring/photo.webp", ".")).data.uploaded[0].absolutePath).toBe(join(root, "workspace", "ring", "photo.webp"));
    await upload("note.txt");
    await upload("workspace/a/b.txt", ".");
    await upload("docs/c.txt", ".");
    for (const p of ["workspace/ring/photo.webp", "workspace/note.txt", "workspace/a/b.txt", "docs/c.txt"]) expect(existsSync(join(root, p)), p).toBe(true);
    for (const p of ["ring", "note.txt", "workspace/workspace", "workspace/docs"]) expect(existsSync(join(root, p)), p).toBe(false);
    // and it is read back with the same relative path
    expect((await app.request("/read?path=ring/photo.webp")).status).toBe(200);
    // a destination that is given stays as it is
    await upload("d.txt", "docs");
    expect(existsSync(join(root, "docs/d.txt"))).toBe(true);
    expect((await upload("../out.txt", ".")).status).toBe(400);
  });

  it("mkdir too, and an existing folder is not made twice", async () => {
    const { root, mkdir } = setup();
    expect(await mkdir("ring")).toBe(200);
    expect(existsSync(join(root, "workspace/ring"))).toBe(true);
    expect(await mkdir("ring")).toBe(400);
    expect(await mkdir("docs")).toBe(400);
    expect(await mkdir("..")).toBe(400);
    expect(await mkdir("workspace/ring/deep")).toBe(200);
  });

  it("polpo_file_write says where the file is and does not replace a workspace file silently", async () => {
    const { root, app } = setup();
    let write: ((args: any) => Promise<any>) | undefined;
    registerFileTools(((_area: string, name: string, _def: unknown, handler: any) => { if (name === "polpo_file_write") write = handler; }) as any, {
      api: async (method: string, path: string, body?: any) => {
        const res = await app.request(path.replace("/api/v1/files", ""), { method, ...(body ? { body } : {}) });
        return { status: res.status, headers: res.headers, body: await res.json() };
      },
    } as any);
    const text = (r: any) => r.content[0].text;
    expect(text(await write!({ path: "ring/a.txt", content: "one" }))).toContain(join(root, "workspace/ring/a.txt"));
    expect(text(await write!({ path: "top.txt", content: "one" }))).toContain(join(root, "workspace/top.txt"));
    expect((await write!({ path: "top.txt", content: "two" })).isError).toBe(true);
    await write!({ path: "ring/b.txt", content: "one" });
    await write!({ path: "top.txt", content: "two", overwrite: true });
    expect(readFileSync(join(root, "workspace/top.txt"), "utf8")).toBe("two");
    expect(existsSync(join(root, "ring"))).toBe(false);
  });
});

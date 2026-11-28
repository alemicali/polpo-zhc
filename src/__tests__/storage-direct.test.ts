/**
 * Direct browsing of buckets (no FUSE mount): Files and the file tools go through rclone remote
 * commands. A fake rclone (a Node script over a temp directory) stands in for the remote, so these
 * tests run everywhere; it logs every call (to check caching and that no secret is on a command line).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import type { CreateStorageEntry } from "@polpo-ai/core/storage-registry";
import type { VaultEntry } from "@polpo-ai/core";
import type { VaultStore } from "../core/vault-store.js";
import { StorageRuntime, getStorageRuntime, resetStorageRuntimes } from "../storage/runtime.js";
import { DIRECT_BY_SETTING } from "../storage/mount-manager.js";
import { fuseMountBlocker, isFuseNotPermitted } from "../storage/rclone.js";
import { parseByteRange } from "../server/routes/files.js";

const AK = "direct-access-key";
const SK = "direct-secret-key-0123456789";
const MAIN = { owner: "ops", service: "r2-main" };

class MemoryVault {
  data = new Map<string, VaultEntry>();
  async get(agent: string, service: string) { return this.data.get(`${agent}/${service}`); }
  async set(agent: string, service: string, entry: VaultEntry) { this.data.set(`${agent}/${service}`, entry); }
  async remove(agent: string, service: string) { return this.data.delete(`${agent}/${service}`); }
}

/**
 * A fake rclone: "polpo:<bucket>/<key>" maps to <bucketsDir>/<bucket>/<key>. It checks the keys
 * arrive through RCLONE_CONFIG_POLPO_* (AccessDenied otherwise), sleeps when <ctl>/delay-ms says so,
 * and appends each call to <ctl>/calls.jsonl.
 */
function fakeRclone(bucketsDir: string, ctl: string): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const BUCKETS = ${JSON.stringify(bucketsDir)};
const CTL = ${JSON.stringify(ctl)};
const argv = process.argv.slice(2);
const VALUE_FLAGS = new Set(["--offset", "--count", "--max-depth", "--config", "--low-level-retries", "--retries", "--contimeout", "--timeout", "--log-level", "--cache-dir", "--vfs-cache-mode", "--vfs-cache-max-size", "--vfs-cache-max-age", "--dir-cache-time", "--poll-interval"]);
const flags = {}; const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (VALUE_FLAGS.has(a)) { flags[a] = argv[++i]; continue; }
  if (a.startsWith("-")) { flags[a] = true; continue; }
  pos.push(a);
}
const cmd = pos.shift();
fs.appendFileSync(path.join(CTL, "calls.jsonl"), JSON.stringify({ cmd, argv, env: Object.keys(process.env).filter((k) => k.startsWith("RCLONE_")) }) + "\\n");
function die(msg, code) { process.stderr.write("2026/11/28 10:00:00 ERROR : " + msg + "\\n"); process.exit(code); }
function run() {
  if (cmd === "mount") { process.stderr.write("fusermount3: mount failed: Operation not permitted\\n"); process.exit(1); }
  if (process.env.RCLONE_CONFIG_POLPO_ACCESS_KEY_ID !== ${JSON.stringify(AK)} || process.env.RCLONE_CONFIG_POLPO_SECRET_ACCESS_KEY !== ${JSON.stringify(SK)}) {
    die("AccessDenied: Access Denied (key " + process.env.RCLONE_CONFIG_POLPO_ACCESS_KEY_ID + ")", 1);
  }
  const local = (remote) => {
    if (!remote || !remote.startsWith("polpo:")) die("bad remote " + remote, 1);
    return path.join(BUCKETS, remote.slice("polpo:".length));
  };
  const item = (full, rel) => {
    const s = fs.statSync(full);
    return { Path: rel, Name: path.basename(full), Size: s.isDirectory() ? -1 : s.size, ModTime: s.isDirectory() ? "2000-01-01T00:00:00Z" : s.mtime.toISOString(), IsDir: s.isDirectory() };
  };
  const target = local(pos[0]);
  switch (cmd) {
    case "lsjson": {
      if (flags["--stat"]) {
        if (!fs.existsSync(target)) die("object not found", 3);
        process.stdout.write(JSON.stringify(item(target, path.basename(target))) + "\\n");
        return;
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) die("error listing: directory not found", 3);
      const out = [];
      const depth = flags["-R"] ? Number(flags["--max-depth"] || 99) : 1;
      const walk = (dir, rel, level) => {
        for (const name of fs.readdirSync(dir).sort()) {
          const full = path.join(dir, name); const r = rel ? rel + "/" + name : name;
          out.push(item(full, r));
          if (level < depth && fs.statSync(full).isDirectory()) walk(full, r, level + 1);
        }
      };
      walk(target, "", 1);
      process.stdout.write("[\\n" + out.map((o) => JSON.stringify(o)).join(",\\n") + "\\n]\\n");
      return;
    }
    case "cat": {
      if (!fs.existsSync(target)) die("object not found", 3);
      let data = fs.readFileSync(target);
      const offset = Number(flags["--offset"] || 0);
      const count = flags["--count"] !== undefined ? Number(flags["--count"]) : data.length;
      process.stdout.write(data.subarray(offset, offset + count));
      return;
    }
    case "rcat": {
      const chunks = []; process.stdin.on("data", (c) => chunks.push(c));
      process.stdin.on("end", () => { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, Buffer.concat(chunks)); });
      return;
    }
    case "mkdir": fs.mkdirSync(target, { recursive: true }); return;
    case "moveto": {
      const dest = local(pos[1]);
      if (!fs.existsSync(target)) die("object not found", 4);
      fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.renameSync(target, dest); return;
    }
    case "deletefile": if (!fs.existsSync(target)) die("object not found", 4); fs.unlinkSync(target); return;
    case "rmdir": if (fs.readdirSync(target).length) die("directory not empty", 1); fs.rmdirSync(target); return;
    case "purge": fs.rmSync(target, { recursive: true, force: true }); return;
    default: die("unknown command " + cmd, 1);
  }
}
const delay = fs.existsSync(path.join(CTL, "delay-ms")) ? Number(fs.readFileSync(path.join(CTL, "delay-ms"), "utf8")) : 0;
if (delay) setTimeout(run, delay); else run();
`;
}

const temps: string[] = [];
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

interface Setup {
  runtime: StorageRuntime;
  workDir: string;
  polpoDir: string;
  bucket: string;
  ctl: string;
  rclone: string;
  vault: MemoryVault;
  events: Array<{ name: string; action: string; error?: string }>;
  calls(cmd?: string): Promise<Array<{ cmd: string; argv: string[]; env: string[] }>>;
  app: Awaited<ReturnType<typeof filesApp>>;
}

async function filesApp(runtime: StorageRuntime, workDir: string, polpoDir: string) {
  const { fileRoutes } = await import("../server/routes/files.js");
  const { NodeFileSystem } = await import("../adapters/node-filesystem.js");
  const emitted: Array<{ event: string; data: any }> = [];
  const app = fileRoutes(() => ({
    polpoDir, workDir, agentWorkDir: workDir, fs: new NodeFileSystem(), emit: (event, data) => { emitted.push({ event, data }); },
    storageRoots: async () => (await runtime.list()).map((entry) => ({
      id: entry.id, slug: entry.slug, name: entry.name, path: entry.mount.path, readOnly: entry.readOnly,
      kind: entry.provider === "local" ? "local" as const : "bucket" as const, mounted: entry.mount.state === "mounted",
      browsing: entry.browsing, ...(entry.mount.reason ? { reason: entry.mount.reason } : {}),
    })),
    directVolume: (absPath: string) => runtime.directVolume(absPath),
  }));
  return Object.assign(app, { emitted });
}

async function setup(entry: Partial<CreateStorageEntry> = {}, opts: { direct?: ConstructorParameters<typeof StorageRuntime>[4]; blocker?: string | undefined; mount?: boolean } = {}): Promise<Setup> {
  const workDir = await tempDir("polpo-direct-");
  const polpoDir = join(workDir, ".polpo");
  // the remote and the fake rclone live outside the project
  const outside = await tempDir("polpo-direct-remote-");
  const buckets = join(outside, "remote");
  const ctl = join(outside, "ctl");
  await mkdir(polpoDir, { recursive: true });
  await mkdir(ctl, { recursive: true });
  const bucket = join(buckets, "bucket1");
  await mkdir(join(bucket, "reports", "2026"), { recursive: true });
  await writeFile(join(bucket, "readme.md"), "# Research\nline 2\n");
  await writeFile(join(bucket, "reports", "q3.txt"), "quarter three\n");
  await writeFile(join(bucket, "reports", "2026", "plan.md"), "plan\n");
  await writeFile(join(bucket, ".hidden"), "x");
  const rclone = join(ctl, "rclone");
  await writeFile(rclone, fakeRclone(buckets, ctl));
  await chmod(rclone, 0o755);
  const vault = new MemoryVault();
  await vault.set("ops", "r2-main", { type: "custom", credentials: { accessKeyId: AK, secretAccessKey: SK } });
  const events: Setup["events"] = [];
  const runtime = new StorageRuntime(polpoDir, vault as unknown as VaultStore, (payload) => events.push(payload),
    { rcloneBinary: rclone, backoffMs: 50, maxBackoffMs: 100, fuseBlocker: () => ("blocker" in opts ? opts.blocker : "This server cannot mount buckets: test") },
    opts.direct ?? {});
  await runtime.create({
    name: "Research", slug: "research", provider: "s3", bucket: "bucket1", endpoint: "https://acct.r2.cloudflarestorage.com", region: "auto",
    driver: "rclone", readOnly: false, enabled: true, grants: [], credentials: MAIN, ...entry,
  });
  if (opts.mount !== false) await runtime.startMounts();
  const calls = async (cmd?: string) => {
    const text = await readFile(join(ctl, "calls.jsonl"), "utf8").catch(() => "");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((call) => !cmd || call.cmd === cmd);
  };
  return { runtime, workDir, polpoDir, bucket, ctl, rclone, vault, events, calls, app: await filesApp(runtime, workDir, polpoDir) };
}

const ROOT = ".polpo/mounts/research";

afterEach(async () => {
  resetStorageRuntimes();
});

afterAll(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("this server cannot mount", () => {
  it("detects no /dev/fuse, a missing fusermount and NoNewPrivileges once, and root as able", () => {
    expect(fuseMountBlocker({ platform: "darwin" })).toBeUndefined();
    expect(fuseMountBlocker({ platform: "linux", devFuse: false })).toMatch(/no \/dev\/fuse/);
    expect(fuseMountBlocker({ platform: "linux", devFuse: true, uid: 1000, fusermount: false })).toMatch(/fusermount is not installed/);
    expect(fuseMountBlocker({ platform: "linux", devFuse: true, uid: 1000, fusermount: true, procStatus: "Name:\tnode\nNoNewPrivs:\t1\n" })).toMatch(/NoNewPrivileges/);
    expect(fuseMountBlocker({ platform: "linux", devFuse: true, uid: 1000, fusermount: true, procStatus: "NoNewPrivs:\t0\n" })).toBeUndefined();
    expect(fuseMountBlocker({ platform: "linux", devFuse: true, uid: 0, fusermount: false, procStatus: "NoNewPrivs:\t1\n" })).toBeUndefined();
    expect(isFuseNotPermitted("2026/11/28 ERROR : mount helper error: fusermount3: mount failed: Operation not permitted")).toBe(true);
    expect(isFuseNotPermitted("fuse: device not found, try 'modprobe fuse' first")).toBe(true);
    expect(isFuseNotPermitted("AccessDenied: Access Denied")).toBe(false);
  });

  it("marks the entry as browsed directly instead of retrying a mount forever", async () => {
    const s = await setup();
    const status = s.runtime.mountStatus(await s.runtime.entry("research") as any);
    expect(status).toMatchObject({ state: "direct", reason: "This server cannot mount buckets: test" });
    expect(status.error).toBeUndefined();
    expect(await s.calls("mount")).toHaveLength(0);
    expect(s.events.filter((e) => e.action === "direct")).toHaveLength(1);
    expect((await s.runtime.get("research"))?.browsing).toBe("direct");
    await new Promise((r) => setTimeout(r, 300));
    expect(await s.calls("mount")).toHaveLength(0);
    expect(s.events.some((e) => e.action === "mount-failed")).toBe(false);
  });

  it("learns it from a mount that fails with \"not permitted\": no retries, until a person asks to mount again", async () => {
    const s = await setup({}, { blocker: undefined });
    const entry = (await s.runtime.entry("research"))!;
    expect(s.runtime.mountStatus(entry)).toMatchObject({ state: "direct" });
    expect(s.runtime.mountStatus(entry).reason).toMatch(/FUSE mounting is not permitted.*Operation not permitted/);
    expect(await s.calls("mount")).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 400)); // well past the backoff
    expect(await s.calls("mount")).toHaveLength(1);
    // another bucket is not even tried
    await s.runtime.create({ name: "Other", slug: "other", provider: "s3", bucket: "bucket1", driver: "rclone", readOnly: false, enabled: true, grants: [], credentials: MAIN });
    expect(s.runtime.mountStatus((await s.runtime.entry("other"))!).state).toBe("direct");
    expect(await s.calls("mount")).toHaveLength(1);
    // "Mount" from the settings tries once more
    expect((await s.runtime.mount("research")).state).toBe("direct");
    expect(await s.calls("mount")).toHaveLength(2);
  });

  it("an entry set to browse directly is never mounted, even where mounting works", async () => {
    const s = await setup({ browse: "direct" }, { blocker: undefined });
    expect(s.runtime.mountStatus((await s.runtime.entry("research"))!)).toMatchObject({ state: "direct", reason: DIRECT_BY_SETTING });
    expect(await s.calls("mount")).toHaveLength(0);
    // a disabled entry (Browse in Files off) is not browsed at all
    await s.runtime.update("research", { enabled: false });
    expect((await s.runtime.get("research"))?.browsing).toBe("off");
    expect(await s.runtime.directVolume(join(s.polpoDir, "mounts", "research"))).toBeNull();
  });

  it("refuses an unknown browse mode", async () => {
    const s = await setup();
    await expect(s.runtime.update("research", { browse: "fuse" as any })).rejects.toThrow(/Browse mode/);
  });
});

describe("Files on a bucket browsed directly", () => {
  let s: Setup;
  beforeEach(async () => { s = await setup(); });

  const json = async (res: Response | Promise<Response>) => (await res).json();
  const post = (path: string, body: unknown) => s.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("shows the volume as a root browsed directly, and lists folders like a mounted one", async () => {
    const roots = (await json(s.app.request("/roots"))).data.roots;
    expect(roots.find((r: any) => r.id === "storage:research")).toMatchObject({
      path: ROOT, browsable: true, browsing: "direct", browsingReason: "This server cannot mount buckets: test",
      description: "Bucket · browsed directly", volumeKind: "bucket",
    });
    const list = await json(s.app.request(`/list?path=${ROOT}`));
    expect(list.ok).toBe(true);
    expect(list.data.path).toBe(ROOT);
    expect(list.data.entries.map((e: any) => [e.name, e.type])).toEqual([["reports", "directory"], ["readme.md", "file"]]);
    expect(list.data.entries[1]).toMatchObject({ size: 18, mimeType: "text/markdown" });
    expect(list.data.entries[1].modifiedAt).toMatch(/^\d{4}-/);
    const sub = await json(s.app.request(`/list?path=${ROOT}/reports`));
    expect(sub.data.entries.map((e: any) => e.name)).toEqual(["2026", "q3.txt"]);
    // absolute paths work too
    const abs = await json(s.app.request(`/list?path=${encodeURIComponent(join(s.polpoDir, "mounts", "research", "reports"))}`));
    expect(abs.data.path).toBe(`${ROOT}/reports`);
    expect(await s.app.request(`/list?path=${ROOT}/missing`).then((r) => r.status)).toBe(404);
    expect(await s.app.request(`/list?path=${ROOT}/readme.md`).then((r) => r.status)).toBe(400);
    // keys go through the environment only
    for (const call of await s.calls()) {
      expect(call.argv.join(" ")).not.toContain(SK);
      expect(call.argv.join(" ")).not.toContain(AK);
      expect(call.env).toContain("RCLONE_CONFIG_POLPO_SECRET_ACCESS_KEY");
    }
  });

  it("reads, downloads, ranges and previews files", async () => {
    const res = await s.app.request(`/read?path=${ROOT}/readme.md`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(await res.text()).toBe("# Research\nline 2\n");
    const download = await s.app.request(`/read?path=${ROOT}/readme.md&download=1`);
    expect(download.headers.get("content-disposition")).toMatch(/^attachment/);
    await download.arrayBuffer();
    const ranged = await s.app.request(`/read?path=${ROOT}/readme.md`, { headers: { range: "bytes=2-9" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 2-9/18");
    expect(await ranged.text()).toBe("Research");
    expect((await s.app.request(`/read?path=${ROOT}/readme.md`, { headers: { range: "bytes=99-" } })).status).toBe(416);
    const preview = await json(s.app.request(`/preview?path=${ROOT}/readme.md&maxLines=1`));
    expect(preview.data).toMatchObject({ type: "text", size: 18, mimeType: "text/markdown", content: "# Research", truncated: true });
    expect((await s.app.request(`/read?path=${ROOT}/nope.txt`)).status).toBe(404);
    expect(parseByteRange("bytes=-4", 10)).toEqual({ start: 6, end: 9 });
    expect(parseByteRange("bytes=0-", 10)).toEqual({ start: 0, end: 9 });
    expect(parseByteRange("bytes=5-2", 10)).toBe("invalid");
  });

  it("uploads, makes folders, renames, moves and deletes through rclone, invalidating listings", async () => {
    await json(s.app.request(`/list?path=${ROOT}`));
    await json(s.app.request(`/list?path=${ROOT}`));
    expect(await s.calls("lsjson")).toHaveLength(1); // the second listing came from the cache

    const form = new FormData();
    form.append("path", ROOT);
    form.append("file", new File(["hello bucket"], "notes.txt"));
    const up = await json(s.app.request("/upload", { method: "POST", body: form }));
    expect(up.data).toMatchObject({ count: 1, uploaded: [{ path: "notes.txt", size: 12 }] });
    expect(await readFile(join(s.bucket, "notes.txt"), "utf8")).toBe("hello bucket");
    expect(s.app.emitted.at(-1)).toMatchObject({ event: "file:changed", data: { path: join(s.polpoDir, "mounts", "research", "notes.txt"), action: "created" } });
    expect((await json(s.app.request(`/list?path=${ROOT}`))).data.entries.map((e: any) => e.name)).toContain("notes.txt");

    // nested upload (a folder dropped in)
    const nested = new FormData();
    nested.append("path", `${ROOT}/reports`);
    nested.append("file", new File(["a"], "a.txt"));
    nested.append("relativePath", "drop/a.txt");
    expect((await json(s.app.request("/upload", { method: "POST", body: nested }))).data.count).toBe(1);
    expect(existsSync(join(s.bucket, "reports", "drop", "a.txt"))).toBe(true);

    expect((await json(post("/mkdir", { path: `${ROOT}/new-folder` }))).ok).toBe(true);
    expect(existsSync(join(s.bucket, "new-folder"))).toBe(true);
    expect((await post("/mkdir", { path: `${ROOT}/new-folder` })).status).toBe(400);

    expect((await json(post("/rename", { path: `${ROOT}/notes.txt`, newName: "renamed.txt" }))).ok).toBe(true);
    expect(existsSync(join(s.bucket, "renamed.txt"))).toBe(true);
    expect((await post("/rename", { path: `${ROOT}/renamed.txt`, newName: "readme.md" })).status).toBe(400);

    const moved = await json(post("/move", { path: `${ROOT}/renamed.txt`, to: `${ROOT}/new-folder` }));
    expect(moved.data.newPath).toBe(`${ROOT}/new-folder/renamed.txt`);
    expect(existsSync(join(s.bucket, "new-folder", "renamed.txt"))).toBe(true);
    expect((await post("/move", { path: `${ROOT}/reports`, to: `${ROOT}/reports/2026` })).status).toBe(400);
    expect((await post("/move", { path: `${ROOT}/readme.md`, to: "." })).status).toBe(400); // out of the bucket

    const info = await json(s.app.request(`/delete-info?path=${ROOT}/new-folder`));
    expect(info.data).toMatchObject({ type: "directory", empty: false, entryCount: 1 });
    expect((await post("/delete", { path: `${ROOT}/new-folder` })).status).toBe(409);
    expect((await json(post("/delete", { path: `${ROOT}/new-folder`, recursive: true }))).ok).toBe(true);
    expect(existsSync(join(s.bucket, "new-folder"))).toBe(false);
    expect((await json(post("/delete", { path: `${ROOT}/readme.md` }))).ok).toBe(true);
    expect(existsSync(join(s.bucket, "readme.md"))).toBe(false);
    expect((await post("/delete", { path: ROOT })).status).toBe(400);
    expect((await json(s.app.request(`/list?path=${ROOT}`))).data.entries.map((e: any) => e.name)).toEqual(["reports"]);
  });

  it("searches inside the bucket", async () => {
    const found = await json(s.app.request(`/search?root=${ROOT}&q=plan`));
    expect(found.data.files).toEqual([{ name: "plan.md", path: "reports/2026/plan.md", type: "file" }]);
    // searching the project never descends into the bucket
    expect((await json(s.app.request("/search?root=.&q=plan"))).data.files).toEqual([]);
  });

  it("caches listings briefly: changes made elsewhere show after the TTL", async () => {
    const t = await setup({}, { direct: { listTtlMs: 150 } });
    await json(t.app.request(`/list?path=${ROOT}`));
    await writeFile(join(t.bucket, "elsewhere.txt"), "x");
    expect((await json(t.app.request(`/list?path=${ROOT}`))).data.entries.map((e: any) => e.name)).not.toContain("elsewhere.txt");
    await new Promise((r) => setTimeout(r, 200));
    expect((await json(t.app.request(`/list?path=${ROOT}`))).data.entries.map((e: any) => e.name)).toContain("elsewhere.txt");
    // a change made through Polpo elsewhere (the storage_* tools) drops the cached listing at once
    await json(t.app.request(`/list?path=${ROOT}`));
    await writeFile(join(t.bucket, "from-tool.txt"), "x");
    t.runtime.direct.invalidate((await t.runtime.entry("research"))!, "from-tool.txt");
    expect((await json(t.app.request(`/list?path=${ROOT}`))).data.entries.map((e: any) => e.name)).toContain("from-tool.txt");
  });

  it("serves image thumbnails from a bounded on-disk cache", async () => {
    const t = await setup({}, { direct: { thumbCacheMaxBytes: 1 } });
    const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer();
    await writeFile(join(t.bucket, "photo.png"), png);
    await writeFile(join(t.bucket, "other.png"), png);
    const first = await t.app.request(`/read?path=${ROOT}/photo.png&thumb=1`);
    expect(first.headers.get("content-type")).toBe("image/webp");
    const meta = await sharp(Buffer.from(await first.arrayBuffer())).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(320);
    const cats = (await t.calls("cat")).length;
    // the cache is over its (tiny) bound: least recently used out, so only the newest stays
    await (await t.app.request(`/read?path=${ROOT}/other.png&thumb=1`)).arrayBuffer();
    const files = await readdir(t.runtime.direct.thumbDir);
    expect(files.filter((f) => f.endsWith(".webp"))).toHaveLength(1);
    // a generous cache serves the second request without reading the bucket again
    const u = await setup({}, { direct: { thumbCacheMaxBytes: 10 * 1024 * 1024 } });
    await writeFile(join(u.bucket, "photo.png"), png);
    await writeFile(join(u.bucket, "broken.png"), "not a png");
    await (await u.app.request(`/read?path=${ROOT}/photo.png&thumb=1`)).arrayBuffer();
    const before = (await u.calls("cat")).length;
    const again = await u.app.request(`/read?path=${ROOT}/photo.png&thumb=1`);
    expect(again.headers.get("content-type")).toBe("image/webp");
    expect((await u.calls("cat")).length).toBe(before);
    expect(cats).toBeGreaterThan(0);
    // not an image sharp reads: the original is served
    const broken = await u.app.request(`/read?path=${ROOT}/broken.png&thumb=1`);
    expect(broken.headers.get("content-type")).toBe("image/png");
    expect(await broken.text()).toBe("not a png");
  });
});

describe("POST /files/move on project folders", () => {
  it("moves a file or folder into another folder, never into itself or over an existing name", async () => {
    const s = await setup({}, { mount: false });
    await mkdir(join(s.workDir, "inbox", "sub"), { recursive: true });
    await mkdir(join(s.workDir, "archive"), { recursive: true });
    await writeFile(join(s.workDir, "inbox", "a.txt"), "a");
    await writeFile(join(s.workDir, "archive", "b.txt"), "old");
    await writeFile(join(s.workDir, "inbox", "b.txt"), "new");
    const move = (body: unknown) => s.app.request("/move", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const ok = await (await move({ path: "inbox/a.txt", to: "archive" })).json();
    expect(ok.data.newPath).toBe("archive/a.txt");
    expect(await readFile(join(s.workDir, "archive", "a.txt"), "utf8")).toBe("a");
    expect((await move({ path: "inbox/b.txt", to: "archive" })).status).toBe(400);
    expect((await move({ path: "inbox", to: "inbox/sub" })).status).toBe(400);
    expect((await move({ path: "inbox/sub", to: "inbox/b.txt" })).status).toBe(400);
    expect((await move({ path: "inbox/b.txt", to: ROOT })).status).toBe(400); // into a bucket: copy instead
    expect((await (await move({ path: "inbox/sub", to: "archive" })).json()).ok).toBe(true);
    expect(existsSync(join(s.workDir, "archive", "sub"))).toBe(true);
  });
});

describe("access rules on a bucket browsed directly", () => {
  const post = (app: Setup["app"], path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("enforces read-only: reads work, every write is refused", async () => {
    const s = await setup({ readOnly: true });
    expect((await s.app.request(`/read?path=${ROOT}/readme.md`)).status).toBe(200);
    const form = new FormData();
    form.append("path", ROOT);
    form.append("file", new File(["x"], "x.txt"));
    expect((await s.app.request("/upload", { method: "POST", body: form })).status).toBe(403);
    expect((await post(s.app, "/mkdir", { path: `${ROOT}/x` })).status).toBe(403);
    const rename = await post(s.app, "/rename", { path: `${ROOT}/readme.md`, newName: "y.md" });
    expect(rename.status).toBe(403);
    expect((await rename.json()).error).toMatch(/read-only/);
    expect((await post(s.app, "/delete", { path: `${ROOT}/readme.md` })).status).toBe(403);
    expect(existsSync(join(s.bucket, "readme.md"))).toBe(true);
    expect(await s.calls("rcat")).toHaveLength(0);
    expect(await s.calls("deletefile")).toHaveLength(0);
  });

  it("scopes everything to the entry prefix", async () => {
    const s = await setup({ prefix: "reports/" });
    const list = await (await s.app.request(`/list?path=${ROOT}`)).json();
    expect(list.data.entries.map((e: any) => e.name)).toEqual(["2026", "q3.txt"]);
    expect(await (await s.app.request(`/read?path=${ROOT}/q3.txt`)).text()).toBe("quarter three\n");
    expect((await s.app.request(`/read?path=${ROOT}/../readme.md`)).status).toBe(400);
    expect((await s.calls("lsjson"))[0]!.argv).toContain("polpo:bucket1/reports");
  });

  it("applies agents' grants (prefix, read-only grant, no grant)", async () => {
    const s = await setup({ grants: [{ id: "a", agent: "alice", access: "write", prefix: "reports/2026/" }, { id: "b", agent: "bob", access: "read" }] });
    const entry = (await s.runtime.entry("research"))!;
    const d = s.runtime.direct;
    expect(await d.list(entry, "", "alice")).toEqual([{ name: "reports", type: "directory" }]);
    expect(await d.list(entry, "reports", "alice")).toEqual([{ name: "2026", type: "directory" }]);
    expect((await d.list(entry, "reports/2026", "alice")).map((e) => e.name)).toEqual(["plan.md"]);
    await expect(d.readBuffer(entry, "readme.md", { maxBytes: 100 }, "alice")).rejects.toMatchObject({ status: 403 });
    await d.write(entry, "reports/2026/alice.txt", Buffer.from("ok"), "alice");
    expect(await readFile(join(s.bucket, "reports", "2026", "alice.txt"), "utf8")).toBe("ok");
    await expect(d.write(entry, "readme.md", Buffer.from("x"), "bob")).rejects.toMatchObject({ status: 403 });
    expect((await d.readBuffer(entry, "readme.md", { maxBytes: 100 }, "bob")).toString()).toBe("# Research\nline 2\n");
    await expect(d.list(entry, "", "eve")).rejects.toMatchObject({ status: 403 });
  });
});

describe("errors of direct browsing", () => {
  it("bad keys: a clear error, never the secret", async () => {
    const s = await setup();
    await s.vault.set("ops", "r2-main", { type: "custom", credentials: { accessKeyId: "wrong-key-id", secretAccessKey: "wrong-secret-value" } });
    const res = await s.app.request(`/list?path=${ROOT}`);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toMatch(/refused access \(check its keys\)/);
    expect(body.error).not.toContain("wrong-secret-value");
  });

  it("missing keys and a missing rclone", async () => {
    const s = await setup();
    await s.vault.remove("ops", "r2-main");
    const res = await s.app.request(`/list?path=${ROOT}`);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Credentials for storage "Research" are not set/);
    const t = await setup({}, { direct: { rcloneBinary: join(tmpdir(), "no-such-rclone-binary") } });
    const missing = await t.app.request(`/list?path=${ROOT}`);
    expect(missing.status).toBe(503);
  });

  it("times out a slow remote and refuses work beyond the concurrency limit", async () => {
    const s = await setup({}, { direct: { timeoutMs: 200, maxConcurrent: 1, queueTimeoutMs: 100 } });
    await writeFile(join(s.ctl, "delay-ms"), "1000");
    const entry = (await s.runtime.entry("research"))!;
    const [slow, busy] = await Promise.all([
      s.app.request(`/list?path=${ROOT}`),
      new Promise((r) => setTimeout(r, 30)).then(() => s.runtime.direct.readBuffer(entry, "readme.md", { maxBytes: 10 }).catch((error) => error)),
    ]);
    expect(slow.status).toBe(504);
    expect((await slow.json()).error).toMatch(/did not answer within/);
    expect(busy.status).toBe(503);
    expect(busy.message).toMatch(/busy/);
  });
});

describe("Polpo chat file tools on a bucket browsed directly", () => {
  const originalPath = process.env.PATH;
  afterEach(() => { process.env.PATH = originalPath; });

  it("list_directory, read_file, write_file and edit_file go through rclone", async () => {
    const s = await setup({}, { mount: false });
    // the chat tools use the project's shared runtime: rclone from PATH (the fake one)
    process.env.PATH = `${s.ctl}:${originalPath}`;
    const vault = s.vault as unknown as VaultStore;
    getStorageRuntime(s.polpoDir, vault);
    const { executeOrchestratorTool } = await import("../llm/orchestrator-tools.js");
    const polpo = { getPolpoDir: () => s.polpoDir, getAgentWorkDir: () => s.workDir, getWorkDir: () => s.workDir, getVaultStore: () => vault } as any;
    expect(await executeOrchestratorTool("list_directory", { path: ROOT }, polpo)).toBe(".hidden\nreadme.md\nreports/");
    expect(await executeOrchestratorTool("read_file", { path: `${ROOT}/readme.md` }, polpo)).toBe("1: # Research\n2: line 2\n3: ");
    expect(await executeOrchestratorTool("write_file", { path: `${ROOT}/reports/new.md`, content: "a\nb" }, polpo)).toBe(`Wrote 2 lines to ${ROOT}/reports/new.md`);
    expect(await readFile(join(s.bucket, "reports", "new.md"), "utf8")).toBe("a\nb");
    expect(await executeOrchestratorTool("edit_file", { path: `${ROOT}/reports/new.md`, oldString: "b", newString: "c" }, polpo)).toBe(`Edited ${ROOT}/reports/new.md`);
    expect(await readFile(join(s.bucket, "reports", "new.md"), "utf8")).toBe("a\nc");
    expect(await executeOrchestratorTool("read_file", { path: `${ROOT}/missing.md` }, polpo)).toMatch(/File not found/);
    // the local folder under .polpo/mounts is never written
    expect(existsSync(join(s.polpoDir, "mounts", "research", "reports"))).toBe(false);
  }, 60_000);
});

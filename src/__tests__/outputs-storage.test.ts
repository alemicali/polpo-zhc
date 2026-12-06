import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeOutputsSettings, outputObjectKey, outputsSettingsProblem, type OutputsSettings, type Task, type TaskOutcome } from "@polpo-ai/core";
import { OutputsStorage, type OutputBucket, type OutputObjectClient } from "../outputs/outputs-storage.js";
import { outputsSyncExcludes } from "../outputs/sync-excludes.js";
import { fileRoutes } from "../server/routes/files.js";
import { NodeFileSystem } from "../adapters/node-filesystem.js";

/** An in-memory S3: what the mover and the readers use. */
class MemoryBucket implements OutputObjectClient {
  objects = new Map<string, Buffer>();
  puts = 0;
  failPut: Error | undefined;
  /** Reports this size on HEAD instead of the real one (a broken upload). */
  lieAboutSize: number | undefined;
  async put(key: string, body: { stream: Readable; length: number }): Promise<{ etag?: string }> {
    this.puts++;
    const chunks: Buffer[] = [];
    for await (const c of body.stream) chunks.push(c as Buffer);
    if (this.failPut) throw this.failPut;
    const data = Buffer.concat(chunks);
    this.objects.set(key, data);
    return { etag: createHash("md5").update(data).digest("hex") };
  }
  async head(key: string) {
    const data = this.objects.get(key);
    if (!data) return null;
    return { size: this.lieAboutSize ?? data.length, etag: createHash("md5").update(data).digest("hex") };
  }
  async get(key: string, range?: { start: number; end: number }) {
    const data = this.objects.get(key);
    if (!data) throw Object.assign(new Error(`GET ${key} failed: NoSuchKey`), { status: 404 });
    const part = range ? data.subarray(range.start, range.end + 1) : data;
    return { body: Readable.from([part]), size: part.length, totalSize: data.length };
  }
  presignGet(key: string, expiresSeconds: number): string {
    return `https://bucket.example.com/${key}?X-Amz-Expires=${expiresSeconds}&X-Amz-Signature=sig`;
  }
}

let dir: string;
let polpoDir: string;
let bucket: MemoryBucket;
let settings: OutputsSettings | undefined;
let tasks: Map<string, Task>;

const task = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({
  id, title: id, description: "", assignTo: "a", dependsOn: [], status, retries: 0, maxRetries: 2, createdAt: "", updatedAt: "", ...extra,
} as Task);

function service(now?: () => number): OutputsStorage {
  return new OutputsStorage({
    ...(now ? { now } : {}),
    polpoDir: () => polpoDir,
    settings: () => settings,
    instance: () => "my-instance",
    bucket: async (id: string): Promise<OutputBucket> => {
      if (id !== "r2-outputs" && id !== "st_1") throw new Error(`Storage "${id}" not found`);
      return { id: "st_1", name: "R2 outputs", client: bucket, root: "team/" };
    },
    tasks: {
      get: async (id) => tasks.get(id),
      all: async () => [...tasks.values()],
      updateOutcomes: async (id, outcomes) => { tasks.set(id, { ...tasks.get(id)!, outcomes }); },
    },
  });
}

async function output(taskId: string, rel: string, content: string): Promise<string> {
  const file = join(polpoDir, "output", taskId, rel);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
  return file;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "polpo-outputs-"));
  polpoDir = join(dir, ".polpo");
  await mkdir(polpoDir, { recursive: true });
  bucket = new MemoryBucket();
  settings = { storage: "bucket", bucket: "r2-outputs", keepLocalMinutes: 0 };
  tasks = new Map();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("settings.outputs", () => {
  it("validates the shape and normalizes it", () => {
    expect(outputsSettingsProblem(undefined)).toBeUndefined();
    expect(outputsSettingsProblem({ storage: "local" })).toBeUndefined();
    expect(outputsSettingsProblem({ storage: "bucket", bucket: "r2" })).toBeUndefined();
    expect(outputsSettingsProblem({ storage: "bucket" })).toMatch(/bucket is required/);
    expect(outputsSettingsProblem({ storage: "s3" })).toMatch(/"local" or "bucket"/);
    expect(outputsSettingsProblem({ storage: "local", prefix: "../x" })).toMatch(/prefix/);
    expect(outputsSettingsProblem({ storage: "local", instance: "a/b" })).toMatch(/instance/);
    expect(outputsSettingsProblem({ storage: "local", keepLocalMinutes: -1 })).toMatch(/keepLocalMinutes/);
    expect(outputsSettingsProblem({ storage: "local", extra: 1 })).toMatch(/unknown field/);

    expect(normalizeOutputsSettings(undefined)).toBeUndefined();
    expect(normalizeOutputsSettings({ storage: "bucket", bucket: " r2 ", prefix: "/p/q/", keepLocalMinutes: 99_999_999 }))
      .toEqual({ storage: "bucket", bucket: "r2", prefix: "p/q", keepLocalMinutes: 7 * 24 * 60 });
    // bucket mode without a bucket cannot work: local
    expect(normalizeOutputsSettings({ storage: "bucket" })).toEqual({ storage: "local" });
  });

  it("builds keys as <prefix>/<instance>/<taskId>/<file>", () => {
    expect(outputObjectKey({}, "my instance!", "t1/sub/report.pdf")).toBe("polpo-outputs/my-instance/t1/sub/report.pdf");
    expect(outputObjectKey({ prefix: "x/y" }, "prod", "t1/a.txt")).toBe("x/y/prod/t1/a.txt");
  });
});

describe("moving outputs", () => {
  it("streams each file to the bucket, verifies it, indexes it, then deletes the local copy", async () => {
    const file = await output("t1", "sub/report.txt", "hello report");
    tasks.set("t1", task("t1", "done", { outcomes: [{ id: "o1", type: "file", label: "Report", path: file, producedAt: "" } as TaskOutcome] }));
    const s = service();
    const result = await s.moveDir("t1");
    expect(result).toMatchObject({ moved: 1, movedBytes: 12, failed: [] });
    expect(bucket.objects.get("team/polpo-outputs/my-instance/t1/sub/report.txt")?.toString()).toBe("hello report");
    expect(existsSync(file)).toBe(false);
    const index = JSON.parse(await readFile(join(polpoDir, "output-index", "t1.json"), "utf8"));
    expect(index.files["sub/report.txt"]).toMatchObject({ bucket: "st_1", key: "team/polpo-outputs/my-instance/t1/sub/report.txt", size: 12 });
    // the outcome records where it lives; its path stays
    expect(tasks.get("t1")!.outcomes![0]).toMatchObject({ path: file, storage: { kind: "bucket", bucket: "st_1", key: "team/polpo-outputs/my-instance/t1/sub/report.txt" } });
    expect(await s.locate(file)).toMatchObject({ size: 12, path: file });
  });

  it("keeps the file when the upload fails, and when the object does not match", async () => {
    const file = await output("t2", "a.txt", "abc");
    const s = service();
    bucket.failPut = new Error("Could not reach bucket.example.com: ECONNREFUSED");
    const failed = await s.moveDir("t2");
    expect(failed.moved).toBe(0);
    expect(failed.failed[0]!.error).toMatch(/ECONNREFUSED/);
    expect(await readFile(file, "utf8")).toBe("abc");
    expect(existsSync(join(polpoDir, "output-index", "t2.json"))).toBe(false);

    bucket.failPut = undefined;
    bucket.lieAboutSize = 1;
    const mismatch = await s.moveDir("t2");
    expect(mismatch.failed[0]!.error).toMatch(/has 1 bytes, the file 3/);
    expect(await readFile(file, "utf8")).toBe("abc");
  });

  it("queues finished tasks only in bucket mode, retries failures with a backoff, waits for dependents", async () => {
    const file = await output("t3", "out.txt", "data");
    tasks.set("t3", task("t3", "done"));
    tasks.set("t4", task("t4", "in_progress", { dependsOn: ["t3"] }));

    settings = undefined;
    const off = service();
    expect(await off.enqueue("t3")).toBe(false);
    expect(await off.queue()).toEqual([]);

    settings = { storage: "bucket", bucket: "r2-outputs", keepLocalMinutes: 0 };
    let now = Date.parse("2026-12-06T10:00:00Z");
    const s = service(() => now);
    expect(await s.enqueue("t3")).toBe(true);
    // a dependent is still running: not yet
    await s.tick();
    expect(existsSync(file)).toBe(true);
    expect(Date.parse((await s.queue())[0]!.readyAt)).toBeGreaterThan(now);

    tasks.set("t4", task("t4", "done", { dependsOn: ["t3"] }));
    now += 10 * 60_000;
    bucket.failPut = new Error("bucket unreachable");
    await s.tick();
    const [item] = await s.queue();
    expect(item).toMatchObject({ top: "t3", attempts: 1, lastError: "bucket unreachable" });
    expect(existsSync(file)).toBe(true);

    bucket.failPut = undefined;
    await s.retryNow();
    expect(await s.queue()).toEqual([]);
    expect(existsSync(file)).toBe(false);
    expect(bucket.objects.size).toBe(1);
  });

  it("drops a queued task that runs again", async () => {
    await output("t5", "x.txt", "x");
    tasks.set("t5", task("t5", "done"));
    const s = service();
    await s.enqueue("t5");
    tasks.set("t5", task("t5", "in_progress"));
    await s.tick();
    expect(await s.queue()).toEqual([]);
    expect(bucket.puts).toBe(0);
  });
});

describe("migration of existing outputs", () => {
  it("dry run counts, the move skips running tasks, and running it again moves nothing more", async () => {
    await output("done1", "a.bin", "aaaa");
    await output("done1", "deep/b.bin", "bb");
    await output("chat", "agent/c.png", "c");
    await output("running", "r.txt", "rrr");
    tasks.set("done1", task("done1", "done"));
    tasks.set("running", task("running", "in_progress"));
    const s = service();

    const scan = await s.scan();
    expect(scan).toMatchObject({ storage: "bucket", bucket: { id: "st_1", name: "R2 outputs" }, local: { dirs: 2, files: 3, bytes: 7 }, inUse: { dirs: 1, files: 1, bytes: 3 }, inBucket: { files: 0 } });
    expect(bucket.puts).toBe(0);

    const job = await s.startMigration();
    expect(job).toMatchObject({ state: "running", totalFiles: 3, totalBytes: 7 });
    await s.idle();
    expect(await s.migrationStatus()).toMatchObject({ state: "done", movedFiles: 3, movedBytes: 7, failedFiles: 0 });
    expect(existsSync(join(polpoDir, "output", "running", "r.txt"))).toBe(true);
    expect((await s.scan()).inBucket).toEqual({ files: 3, bytes: 7 });

    await s.startMigration();
    await s.idle();
    expect(await s.migrationStatus()).toMatchObject({ state: "done", movedFiles: 0, totalFiles: 0 });
    expect(bucket.puts).toBe(3);
  });

  it("refuses to start without bucket mode", async () => {
    settings = { storage: "local" };
    await expect(service().startMigration()).rejects.toThrow(/kept on this server/);
  });
});

describe("files API for moved outputs", () => {
  async function app(s: OutputsStorage) {
    return fileRoutes(() => ({ polpoDir, workDir: dir, agentWorkDir: dir, fs: new NodeFileSystem(), emit: () => {}, outputs: s }));
  }

  it("streams a moved file (Range too), redirects to a signed URL on ?redirect=1, lists it, and still serves local files from disk", async () => {
    const moved = await output("t9", "report.txt", "0123456789");
    const local = await output("t9", "notes.txt", "still here");
    const s = service();
    // move only the report
    await s.moveDir("t9");
    await writeFile(local, "still here");
    const files = await app(s);

    const full = await files.request(`/read?path=${encodeURIComponent(moved)}`);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("text/plain");
    expect(await full.text()).toBe("0123456789");

    const part = await files.request(`/read?path=${encodeURIComponent(moved)}`, { headers: { range: "bytes=2-4" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await part.text()).toBe("234");

    const rel = ".polpo/output/t9/report.txt";
    const redirect = await files.request(`/read?path=${encodeURIComponent(rel)}&redirect=1`);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toMatch(/^https:\/\/bucket\.example\.com\/team\/polpo-outputs\/my-instance\/t9\/report\.txt\?X-Amz-Expires=300/);

    const preview = await (await files.request(`/preview?path=${encodeURIComponent(moved)}`)).json() as { data: Record<string, unknown> };
    expect(preview.data).toMatchObject({ type: "text", content: "0123456789", inBucket: true, size: 10 });

    const listing = await (await files.request(`/list?path=${encodeURIComponent(".polpo/output/t9")}`)).json() as { data: { entries: Array<Record<string, unknown>> } };
    expect(listing.data.entries.map((e) => e.name).sort()).toEqual(["notes.txt", "report.txt"]);
    expect(listing.data.entries.find((e) => e.name === "report.txt")).toMatchObject({ inBucket: true, size: 10 });

    const disk = await files.request(`/read?path=${encodeURIComponent(local)}`);
    expect(await disk.text()).toBe("still here");

    // an unknown path is still refused as before
    expect((await files.request(`/read?path=${encodeURIComponent(".polpo/output/t9/nope.txt")}`)).status).toBe(400);
  });

  it("without the outputs dependency nothing changes: a missing file is refused", async () => {
    const moved = await output("t10", "r.txt", "r");
    await service().moveDir("t10");
    const files = fileRoutes(() => ({ polpoDir, workDir: dir, agentWorkDir: dir, fs: new NodeFileSystem(), emit: () => {} }));
    expect((await files.request(`/read?path=${encodeURIComponent(moved)}`)).status).toBe(400);
  });
});

describe("Cloud Sync excludes", () => {
  it("leaves the output folder out only in bucket mode", async () => {
    await writeFile(join(polpoDir, "polpo.json"), JSON.stringify({ project: "p", settings: {} }));
    expect(outputsSyncExcludes(polpoDir, dir)).toEqual([]);
    await writeFile(join(polpoDir, "polpo.json"), JSON.stringify({ project: "p", settings: { outputs: { storage: "bucket", bucket: "r2" } } }));
    expect(outputsSyncExcludes(polpoDir, dir)).toEqual([".polpo/output/**"]);
  });
});

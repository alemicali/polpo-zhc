import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  normalizeOutputsSettings, outputObjectKey, outputsSettingsProblem, resolveOutputStorage,
  type AgentConfig, type Mission, type OutputsSettings, type Task, type TaskOutcome,
} from "@polpo-ai/core";
import { OutputsStorage, type OutputBucket, type OutputObjectClient } from "../outputs/outputs-storage.js";
import { outputsSyncExcludes } from "../outputs/sync-excludes.js";
import { fileRoutes } from "../server/routes/files.js";
import { NodeFileSystem } from "../adapters/node-filesystem.js";

/** An in-memory S3: what the mover and the readers use. */
class MemoryBucket implements OutputObjectClient {
  objects = new Map<string, Buffer>();
  puts = 0;
  deletes: string[] = [];
  failPut: Error | undefined;
  failDelete: Error | undefined;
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
  async delete(key: string) {
    if (this.failDelete) throw this.failDelete;
    this.deletes.push(key);
    this.objects.delete(key);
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
let missions: Map<string, Mission>;
let agents: Map<string, AgentConfig>;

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
      setUpdatedAt: async (id, updatedAt) => { tasks.set(id, { ...tasks.get(id)!, updatedAt }); },
    },
    missions: { get: async (id) => missions.get(id) },
    agents: { get: async (name) => agents.get(name) },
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
  settings = { storage: "bucket", bucket: "r2-outputs" };
  tasks = new Map();
  missions = new Map();
  agents = new Map();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("settings.outputs", () => {
  it("validates the shape and normalizes it", () => {
    expect(outputsSettingsProblem(undefined)).toBeUndefined();
    expect(outputsSettingsProblem({ storage: "local" })).toBeUndefined();
    expect(outputsSettingsProblem({ storage: "local", bucket: "r2" })).toBeUndefined();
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

describe("the outputs cascade (instance → agent → mission → task)", () => {
  const off: OutputsSettings = { storage: "local", bucket: "r2" };
  const on: OutputsSettings = { storage: "bucket", bucket: "r2" };
  it("the most specific level that says something wins; nothing set is the instance's", () => {
    expect(resolveOutputStorage({})).toEqual({ storage: "local", source: "instance" });
    expect(resolveOutputStorage({ instance: on })).toEqual({ storage: "bucket", source: "instance", bucket: "r2" });
    expect(resolveOutputStorage({ instance: off, agent: "bucket" })).toEqual({ storage: "bucket", source: "agent", bucket: "r2" });
    expect(resolveOutputStorage({ instance: off, agent: "bucket", mission: "local" })).toEqual({ storage: "local", source: "mission" });
    expect(resolveOutputStorage({ instance: on, agent: "local", mission: null, task: "bucket" })).toEqual({ storage: "bucket", source: "task", bucket: "r2" });
    expect(resolveOutputStorage({ instance: on, agent: "bucket", mission: "bucket", task: "local" })).toEqual({ storage: "local", source: "task" });
    // inherit at every lower level
    expect(resolveOutputStorage({ instance: on, agent: undefined, mission: undefined, task: undefined })).toMatchObject({ storage: "bucket", source: "instance" });
  });
  it("asks for a bucket without one configured: local, with the problem", () => {
    expect(resolveOutputStorage({ instance: { storage: "local" }, task: "bucket" })).toMatchObject({ storage: "local", source: "task", problem: expect.stringMatching(/settings\.outputs\.bucket/) });
  });
  it("the service resolves a task from its agent and mission", async () => {
    settings = { storage: "local", bucket: "r2-outputs" };
    agents.set("a", { name: "a", outputStorage: "bucket" } as AgentConfig);
    missions.set("m1", { id: "m1", outputStorage: "local" } as Mission);
    const s = service();
    expect(await s.effectiveFor(task("x", "done"))).toMatchObject({ storage: "bucket", source: "agent" });
    expect(await s.effectiveFor(task("y", "done", { missionId: "m1" }))).toMatchObject({ storage: "local", source: "mission" });
    expect(await s.effectiveFor(task("z", "done", { missionId: "m1", outputStorage: "bucket" }))).toMatchObject({ storage: "bucket", source: "task" });
  });
});

describe("moving outputs", () => {
  it("streams each file to the bucket, verifies it, indexes it, then deletes the local copy", async () => {
    const file = await output("t1", "sub/report.txt", "hello report");
    tasks.set("t1", task("t1", "done", { outcomes: [{ id: "o1", type: "file", label: "Report", path: file, producedAt: "" } as TaskOutcome] }));
    const s = service();
    const result = await s.moveDir("t1");
    expect(result).toMatchObject({ moved: 1, movedBytes: 12, reused: 0, failed: [] });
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

  it("moves a finished task at the next pass (no wait for dependents), retries failures with a backoff", async () => {
    const file = await output("t3", "out.txt", "data");
    tasks.set("t3", task("t3", "done"));
    // a dependent still running does not hold the move: its run gets the file restored
    tasks.set("t4", task("t4", "in_progress", { dependsOn: ["t3"] }));
    const now = Date.parse("2026-12-06T10:00:00Z");
    const s = service(() => now);
    expect(await s.enqueue("t3")).toBe(true);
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

  it("a task set to bucket under an instance set to local is moved", async () => {
    settings = { storage: "local", bucket: "r2-outputs" };
    const file = await output("t5", "x.txt", "x");
    tasks.set("t5", task("t5", "done", { outputStorage: "bucket" }));
    const s = service();
    expect(await s.enqueue("t5")).toBe(true);
    await s.tick();
    expect(existsSync(file)).toBe(false);
    expect(bucket.puts).toBe(1);
  });

  it("a task set to local under an agent set to bucket is not moved", async () => {
    agents.set("a", { name: "a", outputStorage: "bucket" } as AgentConfig);
    settings = { storage: "local", bucket: "r2-outputs" };
    const file = await output("t6", "x.txt", "x");
    tasks.set("t6", task("t6", "done", { outputStorage: "local" }));
    tasks.set("t7", task("t7", "done"));
    const kept = await output("t7", "y.txt", "y");
    const s = service();
    expect(await s.enqueue("t6")).toBe(false);
    // the agent's bucket applies to its other tasks
    expect(await s.enqueue("t7")).toBe(true);
    await s.tick();
    expect(existsSync(file)).toBe(true);
    expect(existsSync(kept)).toBe(false);
    // decided again at move time: switched to local while queued, it stays
    await output("t7", "z.txt", "z");
    await s.enqueue("t7");
    tasks.set("t7", task("t7", "done", { outputStorage: "local" }));
    await s.tick();
    expect(existsSync(join(polpoDir, "output", "t7", "z.txt"))).toBe(true);
    // files already moved stay in the bucket, readable through the index
    expect(await s.locate(kept)).toMatchObject({ size: 1 });
  });

  it("drops a queued task that runs again", async () => {
    await output("t8", "x.txt", "x");
    tasks.set("t8", task("t8", "done"));
    const s = service();
    await s.enqueue("t8");
    tasks.set("t8", task("t8", "in_progress"));
    await s.tick();
    expect(await s.queue()).toEqual([]);
    expect(bucket.puts).toBe(0);
  });
});

describe("restoring inputs before runs", () => {
  it("a retried task whose files were moved has them on disk before its run", async () => {
    const file = await output("r1", "deep/report.txt", "first run");
    tasks.set("r1", task("r1", "done"));
    const s = service();
    await s.moveDir("r1");
    expect(existsSync(file)).toBe(false);

    tasks.set("r1", task("r1", "in_progress"));
    const restored = await s.restoreForRun("r1");
    expect(restored).toMatchObject({ restored: 1, restoredBytes: 9, failed: [] });
    expect(await readFile(file, "utf8")).toBe("first run");
    // held while the run lasts
    expect((await s.status()).held).toEqual([{ taskId: "r1", tops: ["r1"] }]);
  });

  it("a dependent starting days later finds its upstream files, and the mission's outcome files", async () => {
    const upstream = await output("up", "data.csv", "a,b");
    const sibling = await output("sib", "logo.svg", "<svg/>");
    await output("sib", "scratch.tmp", "not an outcome");
    tasks.set("up", task("up", "done"));
    tasks.set("sib", task("sib", "done", { missionId: "m1", group: "g", outcomes: [{ id: "o", type: "file", label: "Logo", path: sibling, producedAt: "" } as TaskOutcome] }));
    let now = Date.parse("2026-12-01T10:00:00Z");
    const s = service(() => now);
    await s.moveDir("up");
    await s.moveDir("sib");
    expect(existsSync(upstream)).toBe(false);

    now += 5 * 24 * 3600_000;
    tasks.set("down", task("down", "in_progress", { dependsOn: ["up"], missionId: "m1", group: "g" }));
    const restored = await s.restoreForRun("down");
    expect(restored.restored).toBe(2);
    expect(await readFile(upstream, "utf8")).toBe("a,b");
    expect(await readFile(sibling, "utf8")).toBe("<svg/>");
    // a sibling's files that are not outcomes are not brought back
    expect(existsSync(join(polpoDir, "output", "sib", "scratch.tmp"))).toBe(false);
    // the upstream folder is held while the dependent runs: not moved meanwhile
    await s.enqueue("up");
    await s.tick();
    expect(existsSync(upstream)).toBe(true);
  });

  it("a restored file unchanged after the run is not uploaded again (changed ones are)", async () => {
    const same = await output("u1", "same.txt", "same");
    const edited = await output("u1", "edited.txt", "v1");
    tasks.set("u1", task("u1", "done"));
    const s = service();
    await s.moveDir("u1");
    expect(bucket.puts).toBe(2);

    tasks.set("u2", task("u2", "in_progress", { dependsOn: ["u1"] }));
    await s.restoreForRun("u2");
    await writeFile(edited, "v2 changed");
    await s.releaseRun("u2");
    expect((await s.queue())[0]).toMatchObject({ top: "u1", restored: true });
    await s.tick();
    expect(existsSync(same)).toBe(false);
    expect(existsSync(edited)).toBe(false);
    expect(bucket.puts).toBe(3); // only the edited one
    expect(bucket.objects.get("team/polpo-outputs/my-instance/u1/edited.txt")?.toString()).toBe("v2 changed");
  });

  it("restores whatever the current setting: the index decides", async () => {
    const file = await output("w1", "a.txt", "a");
    tasks.set("w1", task("w1", "done"));
    const s = service();
    await s.moveDir("w1");
    settings = { storage: "local" };
    tasks.set("w1", task("w1", "in_progress", { outputStorage: "local" }));
    expect((await s.restoreForRun("w1")).restored).toBe(1);
    expect(existsSync(file)).toBe(true);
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

  it("follows the cascade by default; all: true moves every finished folder", async () => {
    settings = { storage: "local", bucket: "r2-outputs" };
    await output("opt", "a.txt", "a");
    await output("other", "b.txt", "bb");
    tasks.set("opt", task("opt", "done", { outputStorage: "bucket" }));
    tasks.set("other", task("other", "done"));
    const s = service();
    expect(await s.scan()).toMatchObject({ local: { files: 1, bytes: 1 }, keptLocal: { files: 1, bytes: 2 } });
    expect(await s.scan({ all: true })).toMatchObject({ local: { files: 2, bytes: 3 } });
    await s.startMigration();
    await s.idle();
    expect(existsSync(join(polpoDir, "output", "other", "b.txt"))).toBe(true);
    await s.startMigration({ all: true });
    await s.idle();
    expect(existsSync(join(polpoDir, "output", "other", "b.txt"))).toBe(false);
  });

  it("refuses to start without a bucket", async () => {
    settings = { storage: "local" };
    await expect(service().startMigration()).rejects.toThrow(/No bucket/);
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
    await s.moveDir("t9");
    // notes.txt is written again locally (a newer version): the disk wins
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

  it("deleting a moved file deletes its object and index entry; renaming it is refused; a local rename drops the stale bucket copy", async () => {
    const moved = await output("d1", "gone.txt", "bye");
    const restoredThenRenamed = await output("d1", "keep.txt", "keep");
    const s = service();
    await s.moveDir("d1");
    const files = await app(s);
    const post = (path: string, body: unknown) => files.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    // rename / move of a file that is only in the bucket: refused, nothing changes
    const rename = await post("/rename", { path: moved, newName: "other.txt" });
    expect(rename.status).toBe(409);
    expect(((await rename.json()) as { error: string }).error).toMatch(/in the bucket/);
    expect(await s.locate(moved)).not.toBeNull();

    // delete: object and index entry go
    bucket.failDelete = new Error("AccessDenied");
    expect((await post("/delete", { path: moved })).status).toBe(502);
    expect(await s.locate(moved)).not.toBeNull();
    bucket.failDelete = undefined;
    expect((await post("/delete", { path: moved })).status).toBe(200);
    expect(await s.locate(moved)).toBeNull();
    expect(bucket.objects.has("team/polpo-outputs/my-instance/d1/gone.txt")).toBe(false);
    expect((await files.request(`/read?path=${encodeURIComponent(moved)}`)).status).toBe(400);

    // a restored file renamed locally: the old path no longer answers from the bucket
    await s.restoreForRun("d1");
    expect((await post("/rename", { path: restoredThenRenamed, newName: "renamed.txt" })).status).toBe(200);
    expect(await s.locate(restoredThenRenamed)).toBeNull();
    expect((await files.request(`/read?path=${encodeURIComponent(restoredThenRenamed)}`)).status).toBe(400);
    expect(await readFile(join(polpoDir, "output", "d1", "renamed.txt"), "utf8")).toBe("keep");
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

describe("repairing the dates a move touched", () => {
  it("a finished task marked as updated by a move goes back to the end of its last run; the others stay", async () => {
    const run = (endedAt: string) => ({ runId: `r-${endedAt}`, startedAt: "2026-12-01T09:00:00.000Z", endedAt } as never);
    tasks.set("t-old", task("t-old", "done", { updatedAt: "2026-12-06T14:20:00.000Z", runs: [run("2026-12-01T10:00:00.000Z"), run("2026-12-02T11:00:00.000Z")] }));
    tasks.set("t-fine", task("t-fine", "done", { updatedAt: "2026-12-02T11:05:00.000Z", runs: [run("2026-12-02T11:00:00.000Z")] }));
    tasks.set("t-open", task("t-open", "in_progress", { updatedAt: "2026-12-06T14:20:00.000Z", runs: [run("2026-12-02T11:00:00.000Z")] }));
    await mkdir(join(polpoDir, "output-index"), { recursive: true });
    for (const id of ["t-old", "t-fine", "t-open"]) {
      await writeFile(join(polpoDir, "output-index", `${id}.json`), JSON.stringify({ version: 1, files: { "a.txt": { bucket: "st_1", key: `k/${id}`, size: 1, md5: "x", movedAt: "2026-12-06T14:15:00.000Z" } } }));
    }
    const svc = service();
    const dry = await svc.repairUpdatedAt();
    expect(dry.repaired).toEqual([{ id: "t-old", from: "2026-12-06T14:20:00.000Z", to: "2026-12-02T11:00:00.000Z" }]);
    expect(tasks.get("t-old")!.updatedAt).toBe("2026-12-06T14:20:00.000Z");
    await svc.repairUpdatedAt({ dryRun: false });
    expect(tasks.get("t-old")!.updatedAt).toBe("2026-12-02T11:00:00.000Z");
    expect(tasks.get("t-fine")!.updatedAt).toBe("2026-12-02T11:05:00.000Z");
    expect(tasks.get("t-open")!.updatedAt).toBe("2026-12-06T14:20:00.000Z");
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { Hono } from "hono";
import { createSqliteStores, migrateSqlite } from "@polpo-ai/drizzle";
import { compressJson, conditionalGet, pickEncoding, taskRoutes } from "@polpo-ai/server";
import { taskStampOf } from "@polpo-ai/core/task-store";

type AnyDeps<F extends (...args: any) => any> = Parameters<F>[0];
const json = async (res: Response) => (await res.json()) as any;

describe("GET /tasks: validators from the store stamps", () => {
  let sqlite: InstanceType<typeof Database> | undefined;
  afterEach(() => { sqlite?.close(); sqlite = undefined; });

  async function setup(n: number) {
    sqlite = new Database(":memory:");
    const db = drizzle(sqlite);
    migrateSqlite(db);
    const store = createSqliteStores(db).taskStore as any;
    for (let i = 0; i < n; i++) {
      await store.addTask({ title: `T${i}`, description: `d${i}`, assignTo: "a", dependsOn: [], expectations: i % 2 ? [{ type: "test", command: "true" }] : [], metrics: [], maxRetries: 1, ...(i === 0 ? { priority: 3 } : {}) });
    }
    const app = taskRoutes((() => ({ taskStore: store })) as unknown as AnyDeps<typeof taskRoutes>);
    return { store, app };
  }

  it("stamps the tasks the SQL store returns (never serialized)", async () => {
    const { store } = await setup(2);
    const page = await store.getTasksPage({ limit: 10 });
    expect(page.tasks.every((t: unknown) => typeof taskStampOf(t) === "string")).toBe(true);
    expect(JSON.stringify(page.tasks)).not.toContain("polpo.task.stamp");
    const all = await store.getAllTasks();
    expect(all.every((t: unknown) => typeof taskStampOf(t) === "string")).toBe(true);
  });

  it("answers 304 while nothing moved and 200 after any write (paged, counts and legacy)", async () => {
    const { store, app } = await setup(5);
    for (const url of ["/?limit=50", "/?limit=50&slim=true&counts=true", "/", "/?slim=true"]) {
      const first = await app.request(url);
      expect(first.status).toBe(200);
      const etag = first.headers.get("etag")!;
      expect(etag).toMatch(/^W\/"[0-9a-f]+"$/);
      expect((await app.request(url, { headers: { "if-none-match": etag } })).status).toBe(304);

      // a field that is not in the slim row, with no other change: the version still moves
      const victim = (await store.getAllTasks())[2];
      await store.updateTask(victim.id, { description: `${victim.description}!` });
      const changed = await app.request(url, { headers: { "if-none-match": etag } });
      expect(changed.status).toBe(200);
      expect(changed.headers.get("etag")).not.toBe(etag);
    }
  });

  it("moves the paged ETag when only the aggregates move", async () => {
    const { store, app } = await setup(3);
    // a page of the newest task only: a status change of an older task leaves the page as it is
    const url = "/?limit=1&slim=true&counts=true";
    const first = await app.request(url);
    const etag = first.headers.get("etag")!;
    const oldest = (await store.getAllTasks())[0];
    sqlite!.prepare("UPDATE tasks SET status = 'done', version = version + 1 WHERE id = ?").run(oldest.id);
    // the newest task is still the only row, but the counts changed
    const again = await app.request(url, { headers: { "if-none-match": etag } });
    expect(again.status).toBe(200);
    expect((await json(again)).data.counts.byStatus.done).toBe(1);
  });

  it("pages up to 500 tasks at once, slim rows with priority and expectationsCount", async () => {
    const { app } = await setup(260);
    const { data } = await json(await app.request("/?limit=500&slim=true"));
    expect(data.tasks).toHaveLength(260);
    expect(data.hasMore).toBe(false);
    const withPriority = data.tasks.find((t: any) => t.priority !== undefined);
    expect(withPriority.priority).toBe(3);
    expect(data.tasks.some((t: any) => t.expectationsCount === 1)).toBe(true);
    expect(data.tasks.every((t: any) => t.expectations === undefined && typeof t.expectationsCount === "number")).toBe(true);
    const capped = await json(await app.request("/?limit=9999&slim=true"));
    expect(capped.data.tasks).toHaveLength(260);
  });
});

describe("compressJson middleware", () => {
  const big = { ok: true, data: Array.from({ length: 400 }, (_, i) => ({ id: `t${i}`, title: "a repetitive title", status: "done" })) };
  const app = new Hono();
  app.use("*", compressJson({ skip: (p) => p.startsWith("/relay") }));
  app.use("*", conditionalGet({ match: (p) => p.startsWith("/api/") }));
  app.get("/api/big", (c) => c.json(big));
  app.get("/api/small", (c) => c.json({ ok: true }));
  app.get("/api/strong", (c) => { c.header("ETag", '"abc"'); return c.json(big); });
  app.get("/api/events", (c) => c.body("data: x\n\n".repeat(500), 200, { "content-type": "text/event-stream" }));
  app.get("/relay/big", (c) => c.json(big));

  it("brotli or gzip by Accept-Encoding, identical bytes once decoded, Vary set", async () => {
    const plain = JSON.stringify(big);
    const br = await app.request("/api/big", { headers: { "accept-encoding": "gzip, deflate, br" } });
    expect(br.headers.get("content-encoding")).toBe("br");
    expect(br.headers.get("vary")).toMatch(/accept-encoding/i);
    const brBytes = Buffer.from(await br.arrayBuffer());
    expect(brBytes.length).toBeLessThan(plain.length / 5);
    expect(brotliDecompressSync(brBytes).toString()).toBe(plain);

    const gz = await app.request("/api/big", { headers: { "accept-encoding": "gzip" } });
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString()).toBe(plain);

    const none = await app.request("/api/big");
    expect(none.headers.get("content-encoding")).toBeNull();
    expect(await none.text()).toBe(plain);
  });

  it("keeps revalidation working: weak tag on the compressed variant, 304 untouched", async () => {
    const first = await app.request("/api/big", { headers: { "accept-encoding": "br" } });
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^W\//);
    const again = await app.request("/api/big", { headers: { "accept-encoding": "br", "if-none-match": etag } });
    expect(again.status).toBe(304);
    expect(again.headers.get("content-encoding")).toBeNull();
    // a route's strong ETag becomes weak once compressed (the bytes differ)
    const strong = await app.request("/api/strong", { headers: { "accept-encoding": "br" } });
    expect(strong.headers.get("etag")).toBe('W/"abc"');
  });

  it("leaves small bodies, event streams and skipped paths alone", async () => {
    const ae = { headers: { "accept-encoding": "br, gzip" } };
    expect((await app.request("/api/small", ae)).headers.get("content-encoding")).toBeNull();
    expect((await app.request("/api/events", ae)).headers.get("content-encoding")).toBeNull();
    expect((await app.request("/relay/big", ae)).headers.get("content-encoding")).toBeNull();
  });

  it("picks the encoding from Accept-Encoding, honouring q=0", () => {
    expect(pickEncoding("gzip, deflate, br, zstd")).toBe("br");
    expect(pickEncoding("gzip;q=1, br;q=0")).toBe("gzip");
    expect(pickEncoding("identity")).toBeNull();
    expect(pickEncoding("*")).toBe("br");
    expect(pickEncoding(undefined)).toBeNull();
  });
});

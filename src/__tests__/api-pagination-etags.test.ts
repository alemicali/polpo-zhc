import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { Hono } from "hono";
import { createSqliteStores, migrateSqlite } from "@polpo-ai/drizzle";
import {
  agentRoutes, approvalRoutes, chatRoutes, conditionalGet, countsRoutes, decodeCursor, encodeCursor,
  ifNoneMatchMatches, missionRoutes, notificationRoutes, paginate, playbookRoutes, stateRoutes, taskRoutes,
} from "@polpo-ai/server";
import { NodeFileSystem } from "../adapters/node-filesystem.js";

type AnyDeps<F extends (...args: any) => any> = Parameters<F>[0];
const json = async (res: Response) => (await res.json()) as any;
const SAME = "2026-11-20T10:00:00.000Z";

/** Walk every page of a cursor list; returns the ids in order. */
async function walk(fetchPage: (cursor?: string) => Promise<{ items: any[]; nextCursor: string | null; hasMore: boolean }>, idOf = (r: any) => r.id) {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const page = await fetchPage(cursor);
    ids.push(...page.items.map(idOf));
    if (!page.hasMore) { expect(page.nextCursor).toBeNull(); break; }
    expect(page.nextCursor).toBeTruthy();
    cursor = page.nextCursor!;
  }
  return ids;
}

describe("paginate()", () => {
  it("never skips or repeats rows that share a timestamp across a page boundary", () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ id: `t${i}`, updatedAt: i < 5 ? SAME : `2026-11-2${i}T00:00:00.000Z` }));
    const ids: string[] = [];
    let cursor: string | null | undefined;
    do {
      const page = paginate(rows, { limit: 2, cursor, key: (r) => [r.updatedAt, r.id] });
      ids.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
    expect(ids.slice(0, 2)).toEqual(["t6", "t5"]);
  });

  it("round-trips opaque cursors and rejects foreign ones", () => {
    expect(decodeCursor(encodeCursor(["2026-01-01", "a"]))).toEqual(["2026-01-01", "a"]);
    expect(decodeCursor("not a cursor!")).toBeNull();
    expect(() => paginate([{ id: "a" }], { limit: 1, cursor: "%%%", key: (r) => [r.id] })).toThrow(/not a cursor/);
  });

  it("matches If-None-Match weakly, in lists and with *", () => {
    expect(ifNoneMatchMatches('W/"abc"', '"abc"')).toBe(true);
    expect(ifNoneMatchMatches('"x", W/"abc"', 'W/"abc"')).toBe(true);
    expect(ifNoneMatchMatches("*", '"abc"')).toBe(true);
    expect(ifNoneMatchMatches('"abd"', '"abc"')).toBe(false);
    expect(ifNoneMatchMatches(undefined, '"abc"')).toBe(false);
  });
});

describe("GET /tasks paging (in-memory store)", () => {
  const tasks = Array.from({ length: 9 }, (_, i) => ({
    id: `task-${String(i).padStart(2, "0")}`, title: `T${i}`, description: "", status: i % 2 ? "done" : "pending",
    assignTo: "a", retries: 0, createdAt: SAME, updatedAt: i < 6 ? SAME : `2026-11-2${i - 5}T00:00:00.000Z`,
  }));
  const app = taskRoutes((() => ({ taskStore: { getAllTasks: async () => tasks } })) as unknown as AnyDeps<typeof taskRoutes>);

  it("pages through tasks with identical updatedAt without skipping any", async () => {
    const ids = await walk(async (cursor) => {
      const res = await app.request(`/?limit=2&slim=true${cursor ? `&cursor=${cursor}` : ""}`);
      expect(res.status).toBe(200);
      const { data } = await json(res);
      return { items: data.tasks, nextCursor: data.nextCursor, hasMore: data.hasMore };
    });
    expect(ids).toHaveLength(9);
    expect(new Set(ids).size).toBe(9);
  });

  it("keeps accepting the older bare-timestamp cursor and rejects garbage", async () => {
    const legacy = await json(await app.request(`/?limit=50&cursor=${encodeURIComponent("2026-11-22T00:00:00.000Z")}`));
    expect(legacy.data.tasks.every((t: any) => t.updatedAt < "2026-11-22T00:00:00.000Z")).toBe(true);
    const bad = await app.request("/?limit=5&cursor=nope!");
    expect(bad.status).toBe(400);
    expect((await json(bad)).code).toBe("INVALID_CURSOR");
  });

  it("answers 304 for an unchanged page and the unpaged list keeps its array shape", async () => {
    const first = await app.request("/?limit=3");
    const etag = first.headers.get("etag")!;
    expect(etag).toBeTruthy();
    expect((await app.request("/?limit=3", { headers: { "if-none-match": etag } })).status).toBe(304);
    expect((await app.request("/?limit=4", { headers: { "if-none-match": etag } })).status).toBe(200);

    const legacy = await json(await app.request("/"));
    expect(Array.isArray(legacy.data)).toBe(true);
    expect(legacy.data).toHaveLength(9);
  });

  it("changes the ETag when a task changes without a new updatedAt", async () => {
    const first = await app.request("/");
    const etag = first.headers.get("etag")!;
    tasks[0].title = "Renamed";
    const next = await app.request("/", { headers: { "if-none-match": etag } });
    expect(next.status).toBe(200);
    expect(next.headers.get("etag")).not.toBe(etag);
  });
});

describe("SQLite task store: composite cursor and counts", () => {
  let sqlite: InstanceType<typeof Database> | undefined;
  afterEach(() => { sqlite?.close(); sqlite = undefined; });

  it("pages tasks that share updated_at, and counts per status in SQL", async () => {
    sqlite = new Database(":memory:");
    const db = drizzle(sqlite);
    migrateSqlite(db);
    const store = createSqliteStores(db).taskStore as any;
    for (let i = 0; i < 7; i++) await store.addTask({ title: `T${i}`, description: "d", assignTo: "a", dependsOn: [], expectations: [], metrics: [], maxRetries: 1 });
    sqlite.prepare("UPDATE tasks SET updated_at = ?").run(SAME);
    await store.unsafeSetStatus((await store.getAllTasks())[0].id, "done", "test");
    sqlite.prepare("UPDATE tasks SET updated_at = ? WHERE status = 'done'").run(SAME);

    const app = taskRoutes((() => ({ taskStore: store })) as unknown as AnyDeps<typeof taskRoutes>);
    const ids = await walk(async (cursor) => {
      const { data } = await json(await app.request(`/?limit=3${cursor ? `&cursor=${cursor}` : ""}`));
      return { items: data.tasks, nextCursor: data.nextCursor, hasMore: data.hasMore };
    });
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);

    expect(await store.countTasksByStatus()).toEqual({ pending: 6, done: 1 });
    const counts = countsRoutes(() => ({
      getAllTasks: () => store.getAllTasks(), countTasksByStatus: () => store.countTasksByStatus(),
      getAllMissions: async () => [], getAgents: async () => [{ name: "a" }],
    }));
    expect((await json(await counts.request("/"))).data).toEqual({ tasks: 7, missions: 0, agents: 1 });
    expect((await json(await counts.request("/?byStatus=true"))).data).toEqual({ tasks: 7, missions: 0, agents: 1, tasksByStatus: { pending: 6, done: 1 } });
  });

  it("counts per status from the list when the store cannot count", async () => {
    const counts = countsRoutes(() => ({
      getAllTasks: async () => [{ status: "done" }, { status: "done" }, { status: "failed" }],
      getAllMissions: async () => [], getAgents: async () => [],
    }));
    expect((await json(await counts.request("/"))).data).toEqual({ tasks: 3, missions: 0, agents: 0 });
    expect((await json(await counts.request("/?byStatus=true"))).data.tasksByStatus).toEqual({ done: 2, failed: 1 });
  });
});

describe("conditionalGet middleware", () => {
  let body: unknown = { ok: true, data: [1, 2, 3] };
  const app = new Hono();
  app.use("*", conditionalGet({ match: (p) => p.startsWith("/api/") }));
  app.get("/api/list", (c) => c.json(body as object));
  app.get("/api/own", (c) => { c.header("ETag", '"own"'); return c.json({ ok: true }); });
  app.get("/api/text", (c) => c.text("hello"));
  app.get("/api/missing", (c) => c.json({ ok: false }, 404));
  app.get("/other", (c) => c.json({ ok: true }));

  it("tags JSON with a weak ETag, answers 304 to it, and moves when the body does", async () => {
    const first = await app.request("/api/list");
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"[0-9a-f]+"$/);
    expect(await first.json()).toEqual(body);
    const again = await app.request("/api/list", { headers: { "if-none-match": etag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(again.headers.get("etag")).toBe(etag);
    // strong form of the same tag matches too (weak comparison)
    expect((await app.request("/api/list", { headers: { "if-none-match": etag.slice(2) } })).status).toBe(304);
    body = { ok: true, data: [1, 2, 4] };
    const changed = await app.request("/api/list", { headers: { "if-none-match": etag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
  });

  it("leaves route ETags, non-JSON, errors and unmatched paths alone", async () => {
    expect((await app.request("/api/own")).headers.get("etag")).toBe('"own"');
    expect((await app.request("/api/own", { headers: { "if-none-match": '"own"' } })).status).toBe(200);
    expect((await app.request("/api/text")).headers.get("etag")).toBeNull();
    expect((await app.request("/api/missing")).headers.get("etag")).toBeNull();
    expect((await app.request("/other")).headers.get("etag")).toBeNull();
  });
});

describe("list endpoints: limit/cursor, backward compatible", () => {
  const stamp = (i: number) => (i < 4 ? SAME : `2026-11-2${i}T00:00:00.000Z`);

  it("missions", async () => {
    const missions = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, name: `M${i}`, status: i % 2 ? "active" : "draft", createdAt: SAME, updatedAt: stamp(i) }));
    const app = missionRoutes((() => ({ getAllMissions: async () => missions })) as unknown as AnyDeps<typeof missionRoutes>);
    const legacy = await json(await app.request("/?slim=true"));
    expect(Array.isArray(legacy.data)).toBe(true);
    const ids = await walk(async (cursor) => {
      const { data } = await json(await app.request(`/?slim=true&limit=4${cursor ? `&cursor=${cursor}` : ""}`));
      return { items: data.missions, nextCursor: data.nextCursor, hasMore: data.hasMore };
    });
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    const active = await json(await app.request("/?limit=10&status=active"));
    expect(active.data.missions.map((m: any) => m.id).sort()).toEqual(["m1", "m3", "m5"]);
    expect((await app.request("/?limit=2&cursor=garbage!")).status).toBe(400);
  });

  it("approvals", async () => {
    const approvals = Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, gateId: "g", status: "pending", requestedAt: stamp(i) }));
    const app = approvalRoutes((() => ({ getAllApprovals: async () => approvals })) as unknown as AnyDeps<typeof approvalRoutes>);
    expect(Array.isArray((await json(await app.request("/"))).data)).toBe(true);
    const ids = await walk(async (cursor) => {
      const { data } = await json(await app.request(`/?limit=2${cursor ? `&cursor=${cursor}` : ""}`));
      return { items: data.approvals, nextCursor: data.nextCursor, hasMore: data.hasMore };
    });
    expect(ids).toEqual(["a4", "a3", "a2", "a1", "a0"]);
  });

  it("playbooks (by name)", async () => {
    const playbooks = ["delta", "alpha", "charlie", "bravo"].map((name) => ({ name, description: "", parameters: [] }));
    const app = playbookRoutes((() => ({ playbookStore: { list: async () => playbooks } })) as unknown as AnyDeps<typeof playbookRoutes>);
    expect((await json(await app.request("/"))).data).toHaveLength(4);
    const names = await walk(async (cursor) => {
      const { data } = await json(await app.request(`/?limit=3${cursor ? `&cursor=${cursor}` : ""}`));
      return { items: data.playbooks, nextCursor: data.nextCursor, hasMore: data.hasMore };
    }, (p) => p.name);
    expect(names).toEqual(["alpha", "bravo", "charlie", "delta"]);
  });

  it("notifications (cursor switches to pages; limit alone keeps the array)", async () => {
    const records = Array.from({ length: 5 }, (_, i) => ({ id: `n${i}`, timestamp: stamp(i), ruleId: "r", channel: "c", status: "sent" }));
    const store = { list: async (limit = 100) => [...records].reverse().slice(0, limit) };
    const app = notificationRoutes(() => ({ getNotificationRouter: () => ({ getStore: () => store }) }));
    const legacy = await json(await app.request("/?limit=2"));
    expect(Array.isArray(legacy.data)).toBe(true);
    expect(legacy.data).toHaveLength(2);
    const ids = await walk(async (cursor) => {
      const { data } = await json(await app.request(`/?limit=2&cursor=${cursor ?? ""}`));
      return { items: data.notifications, nextCursor: data.nextCursor, hasMore: data.hasMore };
    });
    expect(new Set(ids).size).toBe(5);
  });

  it("chat sessions and messages (newest window, scroll back with before)", async () => {
    const sessions = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, title: `S${i}`, createdAt: SAME, updatedAt: stamp(i) }));
    const messages = Array.from({ length: 7 }, (_, i) => ({ id: `msg${i}`, role: i % 2 ? "assistant" : "user", content: `c${i}`, ts: SAME }));
    const sessionStore = {
      listSessions: async () => sessions,
      getSession: async (id: string) => sessions.find((s) => s.id === id),
      getMessages: async () => messages,
    };
    const app = chatRoutes((() => ({ sessionStore })) as unknown as AnyDeps<typeof chatRoutes>);

    const legacy = await json(await app.request("/sessions"));
    expect(Object.keys(legacy.data)).toEqual(["sessions"]);
    const ids = await walk(async (cursor) => {
      const { data } = await json(await app.request(`/sessions?limit=2${cursor ? `&cursor=${cursor}` : ""}`));
      return { items: data.sessions, nextCursor: data.nextCursor, hasMore: data.hasMore };
    });
    expect(new Set(ids).size).toBe(5);

    const full = await json(await app.request("/sessions/s1/messages"));
    expect(full.data.messages).toHaveLength(7);
    expect(full.data.hasMore).toBeUndefined();

    const newest = (await json(await app.request("/sessions/s1/messages?limit=3"))).data;
    expect(newest.messages.map((m: any) => m.id)).toEqual(["msg4", "msg5", "msg6"]);
    expect(newest).toMatchObject({ hasMore: true, nextCursor: "msg4" });
    const older = (await json(await app.request(`/sessions/s1/messages?limit=3&before=${newest.nextCursor}`))).data;
    expect(older.messages.map((m: any) => m.id)).toEqual(["msg1", "msg2", "msg3"]);
    const oldest = (await json(await app.request(`/sessions/s1/messages?limit=3&before=${older.nextCursor}`))).data;
    expect(oldest).toMatchObject({ hasMore: false, nextCursor: null });
    expect(oldest.messages.map((m: any) => m.id)).toEqual(["msg0"]);

    const since = (await json(await app.request("/sessions/s1/messages?after=msg2&limit=2"))).data;
    expect(since).toMatchObject({ incremental: true, hasMore: true, nextCursor: "msg4" });
    expect(since.messages.map((m: any) => m.id)).toEqual(["msg3", "msg4"]);

    expect((await app.request("/sessions/s1/messages?limit=3&before=nope")).status).toBe(400);
  });
});

describe("teams summary, memory overview, log and activity tails", () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

  it("GET /agents/teams?summary=true returns slim agents", async () => {
    const agent = { name: "writer", role: "Writes", model: "m", systemPrompt: "long prompt", allowedTools: ["read", "write"], skills: ["s"], identity: { displayName: "W", bio: "long" } };
    const app = agentRoutes((() => ({ getTeams: async () => [{ name: "core", agents: [agent] }] })) as unknown as AnyDeps<typeof agentRoutes>);
    const full = (await json(await app.request("/teams"))).data;
    expect(full[0].agents[0].systemPrompt).toBe("long prompt");
    const slim = (await json(await app.request("/teams?summary=true"))).data;
    expect(slim[0].name).toBe("core");
    expect(slim[0].agents[0]).toEqual({ name: "writer", role: "Writes", model: "m", identity: { displayName: "W" }, capabilities: { tools: 2, skills: 1, mcpServers: 0 } });
  });

  it("GET /memory/agents previews every agent's memory in one call", async () => {
    const memories: Record<string, string> = { writer: "x".repeat(500) };
    const app = stateRoutes((() => ({
      hasMemory: async () => true, getMemory: async () => "shared notes",
      hasAgentMemory: async (n: string) => n in memories, getAgentMemory: async (n: string) => memories[n] ?? "",
      listAgentNames: async () => ["writer", "reviewer"],
    })) as unknown as AnyDeps<typeof stateRoutes>);
    const { data } = await json(await app.request("/memory/agents?previewChars=10"));
    expect(data.shared).toEqual({ exists: true, length: 12, preview: "shared not" });
    expect(data.agents).toEqual([
      { agent: "writer", exists: true, length: 500, preview: "xxxxxxxxxx" },
      { agent: "reviewer", exists: false, length: 0, preview: "" },
    ]);
  });

  it("GET /logs/:id: tail first, then only new entries after the cursor", async () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({ ts: i < 4 ? SAME : `2026-11-2${i}T00:00:00.000Z`, event: `e${i}`, data: {} }));
    const app = stateRoutes((() => ({ getLogStore: () => ({ getSessionEntries: async () => entries }) })) as unknown as AnyDeps<typeof stateRoutes>);
    expect(Array.isArray((await json(await app.request("/logs/s"))).data)).toBe(true);

    const tail = (await json(await app.request("/logs/s?tail=4"))).data;
    expect(tail.entries.map((e: any) => e.event)).toEqual(["e2", "e3", "e4", "e5"]);
    expect(tail).toMatchObject({ hasMore: false, total: 6 });
    const none = (await json(await app.request(`/logs/s?after=${tail.cursor}`))).data;
    expect(none.entries).toEqual([]);
    expect(none.cursor).toBe(tail.cursor);

    // cursor in the middle of entries sharing a timestamp
    const head = (await json(await app.request("/logs/s?limit=2"))).data;
    expect(head).toMatchObject({ hasMore: true });
    const rest = (await json(await app.request(`/logs/s?after=${head.cursor}`))).data;
    expect(rest.entries.map((e: any) => e.event)).toEqual(["e2", "e3", "e4", "e5"]);

    entries.push({ ts: "2026-11-29T00:00:00.000Z", event: "e6", data: {} });
    const fresh = (await json(await app.request(`/logs/s?after=${tail.cursor}`))).data;
    expect(fresh.entries.map((e: any) => e.event)).toEqual(["e6"]);
    expect((await app.request("/logs/s?after=bad!")).status).toBe(400);
  });

  it("GET /agents/processes/:taskId/activity: tail, then poll after the cursor across runs", async () => {
    dir = mkdtempSync(join(tmpdir(), "polpo-activity-"));
    const logs = join(dir, "logs");
    mkdirSync(logs);
    const line = (o: unknown) => `${JSON.stringify(o)}\n`;
    writeFileSync(join(logs, "run-r1.jsonl"), line({ _run: true, taskId: "t1", runId: "r1", startedAt: "2026-11-20T00:00:00Z" })
      + [0, 1, 2].map((i) => line({ type: "text", text: `r1-${i}` })).join(""));
    const app = agentRoutes((() => ({
      fs: new NodeFileSystem(), polpoDir: dir, runStore: { getRunByTaskId: async () => undefined },
    })) as unknown as AnyDeps<typeof agentRoutes>);
    const url = "/processes/t1/activity";

    const legacy = (await json(await app.request(url))).data;
    expect(legacy.map((e: any) => e.text ?? "header")).toEqual(["header", "r1-0", "r1-1", "r1-2"]);

    const tail = (await json(await app.request(`${url}?tail=2`))).data;
    expect(tail.entries.map((e: any) => e.text)).toEqual(["r1-1", "r1-2"]);
    expect(tail).toMatchObject({ hasMore: false, total: 4 });

    appendFileSync(join(logs, "run-r1.jsonl"), line({ type: "text", text: "r1-3" }));
    writeFileSync(join(logs, "run-r2.jsonl"), line({ _run: true, taskId: "t1", runId: "r2", startedAt: "2026-11-21T00:00:00Z" }) + line({ type: "text", text: "r2-0" }));
    const next = (await json(await app.request(`${url}?after=${tail.cursor}`))).data;
    expect(next.entries.map((e: any) => e.text ?? "header")).toEqual(["r1-3", "header", "r2-0"]);
    expect(next.reset).toBeUndefined();

    const idle = (await json(await app.request(`${url}?after=${next.cursor}`))).data;
    expect(idle.entries).toEqual([]);
    expect(idle.cursor).toBe(next.cursor);

    const paged = (await json(await app.request(`${url}?limit=2`))).data;
    expect(paged).toMatchObject({ hasMore: true });
    expect(paged.entries).toHaveLength(2);

    const stale = (await json(await app.request(`${url}?after=${encodeCursor(["gone", 3])}`))).data;
    expect(stale.reset).toBe(true);
    expect(stale.entries).toHaveLength(7);
  });
});
